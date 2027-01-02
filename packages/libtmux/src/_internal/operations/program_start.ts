import { sameDaemon } from "../transport/daemon_guard.js";
// Program runs: validating a request, making the pane, and starting the program in it.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isServerGone,
  LibTmuxError,
  ServerNotLocalError,
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
  WaitTimeoutError,
} from "../../errors.js";
import type { Pane } from "../../pane.js";
import { Program } from "../../program.js";
import type { Server } from "../../server.js";
import type {
  AbortLike,
  CapabilityId,
  ProgramExit,
  ProgramPlacement,
  ProgramResult,
  RunOptions,
  SpawnOptions,
} from "../../types.js";
import { FormatProtocolError } from "../codec/guard_codec.js";
import {
  beginDaemonObservation,
  recordDaemonIdentity,
  type DaemonIdentity,
  type RuntimeContext,
} from "../runtime/context.js";
import { isPaneId } from "../runtime/ids.js";
import { originForHandle, requireOnServer } from "../runtime/live_handle.js";
import { tmuxVersionAtLeast } from "../runtime/tmux_version.js";
import { capabilitySince, hasCapability } from "../support/capabilities.js";
import { serverUpgradeRemedy } from "../support/versions.js";
import { BoundedTransport, DEFAULT_MAX_IN_FLIGHT } from "../transport/bounded_transport.js";
import { uniqueUnknownCommand } from "../transport/refusal.js";
import type { CommandTransport } from "../transport/types.js";
import { acquireServerGraph } from "./acquire.js";
import {
  probeVersion,
  literalFormat,
  runCommand,
  runCommands,
  stdoutAfterFailure,
} from "./command.js";
import { detachedServerError, EXIT_UNATTACHED_FORMAT } from "./detached_session.js";
import { clearWaitChannel } from "./events.js";
import {
  cancelled,
  DEFAULT_STDERR_BYTES,
  drainPipe,
  END,
  END_FORMAT,
  endUnheld,
  exists,
  HEIGHT_OPTION,
  holdsCommand,
  holdsRun,
  isAborted,
  killProgram,
  MAX_STDERR_BYTES,
  MAX_TIMER_MS,
  programOutput,
  programStderr,
  readPane,
  registerProgram,
  removePane,
  requireCount,
  stopPane,
  waitProgram,
  watchExit,
  type ProgramPane,
  type ProgramState,
  type RunFiles,
} from "./program.js";
import { leaseTimer, startRenewal, type Lease } from "./program_lease.js";
import { markSequences } from "./program_stream.js";
import { shellQuote } from "./shell_quote.js";
import { buildSnapshotFromGraph } from "./snapshot.js";

/**
 * Finds `$0` as `exec` would, and names why it cannot run. `exec` searches
 * `PATH` past builtins, which `command -v` reports instead, so this walks it,
 * and a file it finds but cannot execute is 126 unless a later one can run.
 * The extra colon keeps the final field, even when `PATH` ends in an empty one.
 * What `exec` meets after that, such as a script's missing interpreter, it
 * reports itself as a status.
 */
const FIND =
  '[ -n "$ltx_e" ] || case $0 in ' +
  '*/*) if [ ! -e "$0" ]; then ltx_e=127 ltx_r=not-found; ' +
  'elif [ -d "$0" ] || [ ! -x "$0" ]; then ltx_e=126 ltx_r=not-executable; fi ;; ' +
  "*) ltx_e=127 ltx_r=not-found; ltx_p=$PATH:; ltx_i=$IFS; IFS=:; set -f; " +
  'for ltx_d in $ltx_p; do if [ -f "${ltx_d:-.}/$0" ]; then if [ -x "${ltx_d:-.}/$0" ]; ' +
  "then ltx_e= ltx_r=; break; fi; ltx_e=126 ltx_r=not-executable; fi; done; " +
  "set +f; IFS=$ltx_i ;; esac; " +
  "case $ltx_r in not-found) printf '%s: not found\\n' \"$0\" >&3 ;; " +
  "not-executable) printf '%s: not executable\\n' \"$0\" >&3 ;; esac; ";

/**
 * Catches every signal but HUP, so that one the program sends its own group does not end the
 * wrapper; the program starts with the defaults. HUP has to end it: tmux closing the pane hangs
 * up this `sh` alone, and the kernel then hangs up the program. `command` keeps a number the
 * platform has no signal for from ending dash. A caught CHLD would cut a `wait` short.
 */
const OUTLIVE =
  'ltx_i=2; while [ "$ltx_i" -lt 65 ]; do command trap : "$ltx_i"; ltx_i=$((ltx_i+1)); done; ' +
  "trap - CHLD; ";

// Looking up sleep on the program's PATH can run that program a second time.
export const LINGER = "command -p sleep 0.05 2>/dev/null || command -p sleep 1; ";

/**
 * Writes the run's mark. A terminal whose output is suspended, as Ctrl-S does, would hold that
 * write for ever, so a child does it, and gets 15 seconds: beside a child that writes without a
 * pause it took up to 13 on a busy machine. It ends the `sleep` once it is done.
 */
const WRITE_MARK =
  "command -p sleep 15 & ltx_t=$!; " +
  "{ printf '\\033\\\\\\033]7;%s\\007' \"$ltx_m${ltx_r:+:$ltx_r}\"; " +
  'kill -s KILL "$ltx_t"; } & ltx_w=$!; wait "$ltx_t"; ';

/**
 * Runs argv unparsed, writes ST and the run's OSC 7 mark, lingers, and exits
 * with its status. Only a pane whose path is the mark was read to the end; a
 * program that never ran adds `:` and the reason to it. `environment` names
 * the variables of the program's own, which the wrapper holds under other names.
 */
export function wrapper(environment: readonly string[] = [], program = ""): string {
  return (
    "exec 3>&2 2>/dev/null; " +
    OUTLIVE +
    FIND +
    `([ -z "$ltx_e" ] || exit "$ltx_e"; unset LC_ALL; ${launch(environment, program)} ` +
    "2>&3 3>&-); ltx_s=$?; " +
    WRITE_MARK +
    LINGER +
    'kill -s KILL "$ltx_w"; wait "$ltx_w"; exit "$ltx_s"'
  );
}

/** The name the wrapper holds the program's variable `index` under. */
const held = (index: number): string => `ltx_v${String(index)}`;

/**
 * Replaces the wrapper with the program, in its own environment. `env` sets that: a shell
 * refuses some names, and would act on others itself. It reads a program's name holding `=`
 * as one more variable, so a second shell runs those.
 */
function launch(environment: readonly string[], program: string): string {
  if (environment.length === 0) return 'exec "$0" "$@"';
  const values = environment.map((name, index) => `${shellQuote(`${name}=`)}"$${held(index)}"`);
  const direct = program.includes("=") ? ` /bin/sh -c 'exec "$0" "$@"'` : "";
  return (
    `set -- ${values.join(" ")}${direct} "$0" "$@"; ` +
    `unset ${values.map((_, index) => held(index)).join(" ")}; exec "$ltx_x" -- "$@"`
  );
}
/**
 * Steps before the wrapper, each shifting its argument off `$1`. tmux's `-c` falls
 * back to `$HOME` for a directory it cannot enter, where this exits 126.
 */
export const MARK = "ltx_m=$1; ltx_e=; ltx_r=; shift; ";
// A directory it cannot enter still ends through the mark and the linger.
const ENTER = 'cd -- "$1" || { ltx_e=126 ltx_r=start-directory; }; shift; ';
const READ = 'exec <"$1"; shift; ';
// tmux gives a pane its client's PATH over the one `-e` passed, so a PATH asked for is set here.
const SETPATH = "PATH=$1; export PATH; shift; ";
// Looked up before the program's PATH is set.
const FINDENV = "ltx_x=$(command -v env) || ltx_x=/usr/bin/env; ";
const ERR = 'exec 2>"$1"; shift; ';
/** How long setup waits for tmux to start the program. */
const SETUP_MS = 10_000;
/** How long a start that was cancelled or got no answer waits for what it takes to clean up. */
const CLEANUP_MS = 1000;
/** How long a run that is past its limit, or has its result, waits for each further answer. */
const LATE_ANSWER_MS = 5000;
/** How long tmux waits, after this process is gone, before ending the program. */
const DEFAULT_ORPHAN_MS = 60_000;
const MIN_ORPHAN_MS = 1000;
const DEFAULT_HISTORY_LIMIT = 100_000;
/** tmux's own ceiling on a window's width and height. */
const MAX_SIZE = 10_000;
/** tmux's own ceiling on `history-limit`, `INT_MAX`. */
const MAX_HISTORY_LIMIT = 2 ** 31 - 1;

/** A command as `pipe-pane` takes it: tmux expands it as a format and with strftime. */
function literalPipe(command: string): string {
  return literalFormat(command).replaceAll("%", "%%");
}

/**
 * Refuse text a tmux command cannot carry to the program unchanged: an argument
 * ends at a NUL, and a lone surrogate has no UTF-8 form, so U+FFFD would arrive.
 */
function requireCarried(name: string, value: string): void {
  if (value.includes("\0")) throw new TypeError(`${name} must not contain a NUL`);
  if (!value.isWellFormed()) throw new TypeError(`${name} must be well-formed Unicode`);
}

/** Where the program runs, refusing a placement its options do not fit. */
function requireSpawn(
  server: Server,
  argv: readonly string[],
  spawn: SpawnOptions,
): ProgramPlacement {
  // A caller without types can pass anything.
  const kind = (value: unknown): string => (value === null ? "null" : typeof value);
  if (!Array.isArray(argv)) throw new TypeError("argv must be an array of strings");
  for (const [index, value] of argv.entries()) {
    if (typeof value !== "string") {
      throw new TypeError(`argv[${String(index)}] must be a string, not ${kind(value)}`);
    }
    requireCarried(`argv[${String(index)}]`, value);
  }
  if (spawn.startDirectory !== undefined) {
    if (typeof spawn.startDirectory !== "string") {
      throw new TypeError(`startDirectory must be a string, not ${kind(spawn.startDirectory)}`);
    }
    requireCarried("startDirectory", spawn.startDirectory);
  }
  const [program = ""] = argv;
  if (program === "") throw new TypeError("argv must name a program");
  // bash, which is /bin/sh on some systems, reads `exec -l` as an option to exec itself.
  if (program.startsWith("-")) throw new TypeError("argv[0] must not start with -; name it ./-x");
  for (const [name, value] of Object.entries(spawn.environment ?? {})) {
    if (name === "" || name.includes("=") || name.includes("\0") || !name.isWellFormed()) {
      throw new TypeError(`environment variable name ${JSON.stringify(name)} is not valid`);
    }
    if (typeof value !== "string") {
      throw new TypeError(`environment variable ${name} must be a string, not ${kind(value)}`);
    }
    requireCarried(`environment variable ${name}`, value);
  }
  const placement = spawn.placement ?? (spawn.from === undefined ? "session" : "window");
  if (!["session", "split", "window"].includes(placement)) {
    throw new TypeError(`placement must be "session", "window" or "split"`);
  }
  if ((placement === "session") !== (spawn.from === undefined)) {
    throw new TypeError(
      `placement "${placement}" ${spawn.from === undefined ? "needs" : "takes no"} from`,
    );
  }
  if (placement !== "session") {
    // The pane joins that pane's session, whose size and scrollback are its owner's.
    for (const name of ["width", "height", "historyLimit"] as const) {
      if (spawn[name] !== undefined) throw new TypeError(`${name} cannot be set with from`);
    }
  }
  if (
    spawn.input !== undefined &&
    typeof spawn.input !== "string" &&
    !(spawn.input instanceof Uint8Array)
  ) {
    throw new TypeError("input must be a string or a Uint8Array");
  }
  if (spawn.maxStreamBytes !== undefined && spawn.stream !== true) {
    throw new TypeError("maxStreamBytes needs stream: true");
  }
  requireCount("width", spawn.width, MAX_SIZE);
  requireCount("height", spawn.height, MAX_SIZE);
  requireCount("historyLimit", spawn.historyLimit, MAX_HISTORY_LIMIT);
  requireCount("maxStreamBytes", spawn.maxStreamBytes, Number.MAX_SAFE_INTEGER - 1);
  requireCount("orphanAfterMs", spawn.orphanAfterMs ?? undefined, MAX_TIMER_MS);
  if (typeof spawn.orphanAfterMs === "number" && spawn.orphanAfterMs < MIN_ORPHAN_MS) {
    throw new TypeError(`orphanAfterMs must be at least ${String(MIN_ORPHAN_MS)}`);
  }
  if (spawn.from !== undefined) requireOnServer(spawn.from, server, "from");
  return placement;
}

/**
 * Holds the pane until the program takes its place, past any hook of the user's. Its mark finds
 * the pane. If the caller dies first, it ends by itself, and the pane and the run's files go.
 */
function placeholder(mark: string, files: RunFiles | undefined): string[] {
  const script = 'command -p sleep 60 || read -r ltx; [ -z "$1" ] || rm -rf -- "$1"';
  return ["sh", "-c", script, mark, files?.directory ?? ""];
}

/** Variables bash, which is sh on some systems, acts on or prints about as it starts. */
const SHELL_VARIABLES = ["LC_ALL", "SHELLOPTS", "BASHOPTS", "BASH_COMPAT"] as const;

/** A name no other run has, which the run's pane carries in its command. */
function newMark(): string {
  return `libtmux-ran-${randomUUID()}`;
}

/** What can end a start before the program runs in the pane, and leaves the pane alone. */
function notHeld(paneId: string, mark: string, cause: unknown): LibTmuxError {
  return new LibTmuxError(
    `${paneId} does not hold what the start put in its own pane, so nothing was started or removed there; a tmux hook may have printed another pane's ID, or replaced the command. A pane made for the program may remain, whose pane_start_command holds ${mark}`,
    { cause },
  );
}

interface ProgramSetup {
  readonly files: RunFiles | undefined;
  readonly limit: StartLimit;
  readonly mark: string;
  readonly probe: readonly string[][];
}

/** The starts under way on a transport, and what gives each start that waits its turn. */
interface Starts {
  active: number;
  readonly waiting: Set<() => void>;
}

const starts = new WeakMap<CommandTransport, Starts>();

/**
 * Do `start` in its turn: as many run at once as commands may, so that one start's limit is not
 * spent waiting behind the commands of the others.
 */
async function inTurn<T>(
  runtime: RuntimeContext,
  signal: AbortLike | undefined,
  start: () => Promise<T>,
): Promise<T> {
  const transport = runtime.endpointTransport;
  const most = transport instanceof BoundedTransport ? transport.limit : DEFAULT_MAX_IN_FLIGHT;
  const turns = starts.get(transport) ?? { active: 0, waiting: new Set() };
  starts.set(transport, turns);
  if (signal?.aborted === true) throw startCancelled(signal);
  if (turns.active < most) {
    turns.active += 1;
  } else {
    // The start that ends hands its turn on, so the count stays.
    await new Promise<void>((resolve, reject) => {
      const leave = (settle: () => void) => (): void => {
        turns.waiting.delete(enter);
        signal?.removeEventListener("abort", refuse);
        settle();
      };
      const enter = leave(resolve);
      const refuse = leave(() => reject(startCancelled(signal)));
      turns.waiting.add(enter);
      signal?.addEventListener("abort", refuse, { once: true });
    });
  }
  try {
    return await start();
  } finally {
    const [next] = turns.waiting;
    if (next === undefined) turns.active -= 1;
    else next();
  }
}

/** One deadline over the steps of a start, which the server's `timeoutMs` sets. */
interface StartLimit {
  readonly signal: AbortLike | undefined;
  /** What one step's tmux command may take: what is left, if there is a deadline. */
  readonly step: () => { readonly timeoutMs?: number };
}

function startLimit(runtime: RuntimeContext, signal: AbortLike | undefined): StartLimit {
  const { timeoutMs } = runtime;
  const deadline = performance.now() + (timeoutMs ?? 0);
  const left = (): number => Math.max(1, Math.ceil(deadline - performance.now()));
  return { signal, step: () => (timeoutMs === undefined ? {} : { timeoutMs: left() }) };
}

/** The error of a start whose signal fired before tmux was asked to run the program. */
function startCancelled(signal: AbortLike | undefined): TmuxTransportError {
  return cancelled(signal, "the start was cancelled", "not_started");
}

interface CreatedPane {
  readonly daemon: DaemonIdentity;
  readonly exitUnattached: string;
  /** Whether tmux gave the pane a history, which it does not under a `history-limit` of 0. */
  readonly history: boolean;
  /** What the pane's session sets of {@link SHELL_VARIABLES}. */
  readonly inherited: Readonly<Record<string, string>>;
  /** What finds the pane, in its placeholder's command and then in the program's. */
  readonly mark: string;
  readonly paneId: string;
  /** The placeholder's command. */
  readonly placeholder: readonly string[];
  readonly sessionId: string;
}

/** How many fields follow the mark: six of the pane, the variables, the proof and the end. */
const RECEIPT_FIELDS = SHELL_VARIABLES.length + 8;

/**
 * What a creation reports. A hook of the user's can print too, and this same format for another
 * pane, even if tmux made none: so each line carries the mark, and whether its pane holds the
 * `placeholder`, which only the start's own does.
 */
function receiptFormat(mark: string, placeholder: readonly string[]): string {
  const variables = SHELL_VARIABLES.map((name) => `#{${name}}`);
  return [
    mark,
    "#{pane_id}",
    "#{pid}",
    "#{start_time}",
    EXIT_UNATTACHED_FORMAT,
    "#{history_limit}",
    "#{session_id}",
    ...variables,
    holdsCommand(placeholder),
    END_FORMAT,
  ].join("\t");
}

/** The lines of `reply` that start with `mark`, as fields; `held` is undefined if tmux cut one short. */
function markedLines(
  reply: readonly string[],
  mark: string,
): { readonly fields: readonly string[]; readonly held: boolean | undefined }[] {
  return reply
    .filter((line) => line.startsWith(mark))
    .map((line) => {
      const [first, ...rest] = line.split("\t");
      const whole = first === mark && rest.length === RECEIPT_FIELDS && rest.at(-1) === END;
      return { fields: rest, held: whole ? rest.at(-2) === "1" : undefined };
    });
}

function creationReceipt(
  reply: readonly string[],
  mark: string,
  placeholder: readonly string[],
  expected: DaemonIdentity | undefined,
): CreatedPane | undefined {
  const [
    paneId,
    pid = "",
    startTime = "",
    exitUnattached = "",
    history,
    sessionId = "",
    ...values
  ] = markedLines(reply, mark).find(({ held }) => held === true)?.fields ?? [];
  if (
    !isPaneId(paneId) ||
    !/^[1-9]\d*$/u.test(pid) ||
    !/^[1-9]\d*$/u.test(startTime) ||
    (exitUnattached !== "1" && exitUnattached !== "0")
  ) {
    return undefined;
  }
  const daemon = Object.freeze({ pid, startTime });
  if (expected !== undefined && !sameDaemon(daemon, expected)) return undefined;
  return {
    daemon,
    exitUnattached,
    history: history !== "0",
    inherited: Object.fromEntries(
      SHELL_VARIABLES.map((name, index) => [name, values[index] ?? ""] as const).filter(
        ([, value]) => value !== "",
      ),
    ),
    mark,
    paneId,
    placeholder,
    sessionId,
  };
}

/** A signal that fires `CLEANUP_MS` after `signal`, and what stops waiting for it. */
function lateSignal(signal: AbortLike | undefined): [AbortSignal, () => void] {
  const late = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = (): void => {
    timer = setTimeout(() => late.abort(), CLEANUP_MS);
  };
  signal?.addEventListener("abort", start, { once: true });
  return [
    late.signal,
    () => {
      signal?.removeEventListener("abort", start);
      clearTimeout(timer);
    },
  ];
}

/** Ask tmux, for `CLEANUP_MS` at most, which pane holds `placeholder`; "unanswered" if it did not say. */
async function findProgramPane(
  runtime: RuntimeContext,
  mark: string,
  placeholder: readonly string[],
  daemon: DaemonIdentity | undefined,
): Promise<CreatedPane | "none" | "unanswered"> {
  const until = performance.now() + CLEANUP_MS;
  const find = [
    "list-panes",
    "-a",
    "-f",
    holdsCommand(placeholder),
    "-F",
    receiptFormat(mark, placeholder),
  ];
  let answer: "none" | "unanswered" = "unanswered";
  for (let tries = 0; tries < 3; tries += 1) {
    const timeoutMs = Math.ceil(until - performance.now());
    if (timeoutMs <= 0) break;
    try {
      // eslint-disable-next-line no-await-in-loop -- tmux can cut this reply short as well.
      const found = await runCommand(runtime, find, { daemon, timeoutMs });
      const created = creationReceipt(found, mark, placeholder, daemon);
      if (created !== undefined) return created;
      const cut = markedLines(found, mark).some(({ held }) => held !== false);
      answer = cut ? "unanswered" : "none";
    } catch (error) {
      if (isServerGone(error) || error instanceof TmuxServerRestartedError) return "none";
    }
  }
  return answer;
}

/**
 * Make the run's pane. A receipt is enough to go on with: tmux made the pane, and what failed
 * after it is a hook of the user's, or a command that one got in the way of. Without a receipt
 * the mark finds the pane, so that one tmux made is removed; if tmux does not say, the error
 * names the mark. A cancelled start still waits a moment for the receipt, which names the pane.
 */
async function createProgramPane(
  runtime: RuntimeContext,
  mark: string,
  placeholder: readonly string[],
  create: readonly (readonly string[])[],
  limit: StartLimit,
  daemon?: DaemonIdentity,
): Promise<CreatedPane> {
  const stopped = (): boolean => isAborted(limit.signal);
  if (stopped()) throw startCancelled(limit.signal);
  let failure: unknown;
  const [late, forget] = lateSignal(limit.signal);
  const reply = await runCommands(runtime, create, { daemon, ...limit.step(), signal: late })
    .catch((error: unknown) => {
      failure = error;
      return stdoutAfterFailure(error);
    })
    .finally(forget);
  const refused =
    isServerGone(failure) ||
    failure instanceof TmuxServerRestartedError ||
    (failure instanceof TmuxTransportError && failure.delivery === "not_started");
  const created =
    creationReceipt(reply, mark, placeholder, daemon) ??
    (refused ? "none" : await findProgramPane(runtime, mark, placeholder, daemon));
  const found = typeof created === "object";
  const usable =
    failure === undefined ||
    (failure instanceof TmuxCommandError && reply.some((line) => line.startsWith(mark)));
  let error = failure;
  if (stopped()) {
    error = startCancelled(limit.signal);
  } else if (found && usable) {
    return created;
  }
  error ??= new FormatProtocolError("tmux did not identify the new program pane");
  if (found) throw await discardPane(runtime, created, error);
  if (created === "unanswered" && error instanceof LibTmuxError) {
    error.message += `; tmux may still have made a pane for it, whose pane_start_command holds ${mark}`;
  }
  throw error;
}

/** A pane for as long as it holds its placeholder, as a command to clean it up needs it. */
function emptyPane(
  runtime: RuntimeContext,
  { daemon, mark, paneId, placeholder }: CreatedPane,
): ProgramPane {
  const holds = holdsCommand(placeholder);
  return { answerMs: CLEANUP_MS, daemon, holds, mark, paneId, runtime };
}

/** Remove a pane that holds no program yet, and give `error`, naming the pane if it may remain. */
async function discardPane(
  runtime: RuntimeContext,
  created: CreatedPane,
  error: unknown,
): Promise<unknown> {
  const pane = { ...emptyPane(runtime, created), keep: false };
  return removePane(pane).then(
    () => error,
    () => endUnheld(pane, error),
  );
}

/** Create the session whose placeholder pane the program will be respawned into. */
async function createSession(
  runtime: RuntimeContext,
  sessionName: string,
  spawn: SpawnOptions,
  { files, limit, mark, probe }: ProgramSetup,
): Promise<CreatedPane> {
  await requireProgramRun(runtime, true, limit);
  const observation = beginDaemonObservation(runtime);
  const holder = placeholder(mark, files);
  const create = [
    ...probe,
    [
      "new-session",
      "-d",
      "-P",
      "-F",
      receiptFormat(mark, holder),
      "-s",
      sessionName,
      ...(spawn.width === undefined ? [] : ["-x", String(spawn.width)]),
      ...(spawn.height === undefined ? [] : ["-y", String(spawn.height)]),
      "--",
      ...holder,
    ],
    // destroy-unattached removes an unattached session as soon as the client
    // that made it exits, before the program could start in it.
    ["set-option", "-t", `=${sessionName}:`, "destroy-unattached", "off"],
  ];
  const created = await createProgramPane(runtime, mark, holder, create, limit);
  recordDaemonIdentity(runtime, observation, created.daemon);
  return created.history ? created : createWithHistory(runtime, created, spawn, limit);
}

/**
 * A pane made under a `history-limit` of 0 gets no history, whatever the limit is set to later.
 * So with the limit set on the run's own session, make the pane again there and drop the `first`.
 */
async function createWithHistory(
  runtime: RuntimeContext,
  first: CreatedPane,
  spawn: SpawnOptions,
  limit: StartLimit,
): Promise<CreatedPane> {
  const { daemon, paneId, sessionId } = first;
  // A mark of its own, so that a search for this pane never finds the first.
  const mark = newMark();
  const holder = placeholder(mark, undefined);
  const receipt = receiptFormat(mark, holder);
  const window = ["new-window", "-d", "-P", "-F", receipt, "-t", `${sessionId}:`];
  const check = requireHeld(first);
  const create = [check.command, historyOption(paneId, spawn), [...window, "--", ...holder]];
  let created: CreatedPane | undefined;
  try {
    created = await createProgramPane(runtime, mark, holder, create, limit, daemon);
    await removePane(emptyPane(runtime, first));
    return created;
  } catch (error) {
    const reason = check.failed(error) ? notHeld(paneId, first.mark, error) : error;
    const cause = isAborted(limit.signal) ? startCancelled(limit.signal) : reason;
    const failure = await discardPane(runtime, first, cause);
    throw created === undefined ? failure : await discardPane(runtime, created, failure);
  }
}

/**
 * A command that ends the list it is in unless the pane still holds its placeholder, for before
 * what acts on the pane: a creation's reply can name a pane that a hook of the user's printed.
 */
function requireHeld({ paneId, placeholder }: CreatedPane): {
  readonly command: string[];
  /** Whether `error` is this command's refusal. */
  readonly failed: (error: unknown) => boolean;
} {
  const refusal = uniqueUnknownCommand("pane-not-held");
  return {
    command: ["if-shell", "-F", "-t", paneId, holdsCommand(placeholder), "", refusal],
    failed: (error) =>
      error instanceof TmuxCommandError && error.stderr.includes(`unknown command: ${refusal}`),
  };
}

/** Sets how many rows the panes of the run's own session keep. */
function historyOption(paneId: string, spawn: SpawnOptions): string[] {
  const limit = String(spawn.historyLimit ?? DEFAULT_HISTORY_LIMIT);
  return ["set-option", "-t", paneId, "history-limit", limit];
}

function programRestarted(
  delivery: "indeterminate" | "replied",
  cause?: TmuxServerRestartedError,
): TmuxServerRestartedError {
  const message =
    delivery === "replied"
      ? "tmux restarted after starting the program"
      : "tmux restarted before confirming the program launch";
  return new TmuxServerRestartedError(message, { cause, delivery });
}

/** A refusal to wait, read or clean up says nothing about dispatch of the program. */
function launchFailure(error: unknown, delivery: "indeterminate" | "replied"): unknown {
  if (error instanceof TmuxServerRestartedError) {
    return error.delivery === delivery ? error : programRestarted(delivery, error);
  }
  if (error instanceof TmuxTransportError && error.delivery === "not_started") {
    return new TmuxTransportError(error.message, {
      cause: error,
      delivery,
      ...(error.endpointFailure === undefined ? {} : { endpointFailure: error.endpointFailure }),
      kind: error.kind,
      ...(error.signal === undefined ? {} : { signal: error.signal }),
      stderr: error.stderr,
      stdout: error.stdout,
      ...(error.subcommand === undefined ? {} : { subcommand: error.subcommand }),
    });
  }
  if (
    error instanceof VersionTooLowError &&
    error.delivery === "not_started" &&
    error.criteriaName !== undefined &&
    error.serverVersion !== undefined &&
    error.since !== undefined
  ) {
    return new VersionTooLowError({
      criteriaName: error.criteriaName,
      delivery,
      recognized: error.recognized,
      ...(error.remedy === undefined ? {} : { remedy: error.remedy }),
      serverVersion: error.serverVersion,
      since: error.since,
    });
  }
  return error;
}

/**
 * A split of `from`, or a window in its session, holding the placeholder, in the
 * directory `from` is in.
 */
async function createBeside(
  runtime: RuntimeContext,
  from: Pane,
  daemon: DaemonIdentity,
  placement: "split" | "window",
  { files, limit, mark, probe }: ProgramSetup,
): Promise<CreatedPane & { readonly sessionName: string }> {
  const [sessionId = "", sessionName = "", path = ""] = await readPane(
    runtime,
    from.id,
    ["#{session_id}", "#{session_name}", "#{pane_current_path}"],
    { daemon, ...limit.step(), ...(limit.signal === undefined ? {} : { signal: limit.signal }) },
  );
  const split = placement === "split";
  const holder = placeholder(mark, files);
  const name = `libtmux-program-${randomUUID().slice(0, 12)}`;
  const create = [
    ...(split
      ? ["split-window", "-t", from.id]
      : ["new-window", "-t", `${sessionId}:`, "-n", name]),
    "-d",
    "-P",
    "-F",
    receiptFormat(mark, holder),
    ...(path === "" ? [] : ["-c", literalFormat(path)]),
    "--",
    ...holder,
  ];
  const list = [...probe, create];
  const created = await createProgramPane(runtime, mark, holder, list, limit, daemon);
  return { ...created, sessionName };
}

/** The wrapper with its arguments, and what tmux sets in its environment. */
interface Wrapped {
  readonly command: readonly string[];
  readonly environment: readonly string[];
}

/** argv stays `$0 "$@"`, after what the steps take. */
function wrapped(
  argv: readonly string[],
  spawn: SpawnOptions,
  mark: string,
  files: RunFiles | undefined,
  inherited: Readonly<Record<string, string>>,
): Wrapped {
  const [program = "", ...rest] = argv;
  const variables = Object.entries({ ...inherited, ...spawn.environment });
  const steps: [string, string][] = [[MARK + (variables.length === 0 ? "" : FINDENV), mark]];
  const path = spawn.environment?.PATH;
  if (path !== undefined) steps.push([SETPATH, path]);
  // Before the directory, so a start directory the sh cannot enter says so there too.
  if (files?.stderr !== undefined) steps.push([ERR, files.stderr]);
  if (spawn.startDirectory !== undefined) steps.push([ENTER, spawn.startDirectory]);
  if (files?.input !== undefined) steps.push([READ, files.input]);
  const script = wrapper(
    variables.map(([name]) => name),
    program,
  );
  return {
    command: [
      "sh",
      "-c",
      `${steps.map(([step]) => step).join("")}${script}`,
      program,
      ...steps.map(([, value]) => value),
      ...rest,
    ],
    environment: [
      ...Object.keys(inherited).map((name) => `${name}=`),
      "LC_ALL=C",
      ...variables.map(([, value], index) => `${held(index)}=${value}`),
    ],
  };
}

/**
 * Ask tmux to write a file before creating the pane, in the same command list.
 * A cold socket needs the new-session in that list to start the server. Only
 * the file this process can read proves the directory is shared.
 */
function sharedProbe(probe: string): string[] {
  return ["if-shell", "--", literalFormat(`: > ${shellQuote(probe)}`), "", ""];
}

async function requireShared(probe: string): Promise<void> {
  if (!(await exists(probe))) {
    throw new ServerNotLocalError(
      "stream, input and separateStderr need a tmux server that shares this process's temporary directory: a file its shell wrote there never arrived",
    );
  }
}

/** Sets up the run's pane, by its ID, then what copies the program's output. */
interface Start {
  /** The pane's options and its first lease, set before the program can end. */
  readonly before: readonly string[][];
  /** Ends the list unless the pane is still the run's; see {@link requireHeld}. */
  readonly check: readonly string[];
  readonly created: CreatedPane;
  readonly files: RunFiles | undefined;
  readonly mark: string;
  readonly started: string;
}

/**
 * Starts the program and waits for its exit in one list, inside which tmux
 * handles no other event unless a hook of the user's waits on a shell.
 */
function startList(
  argv: readonly string[],
  spawn: SpawnOptions,
  { before, check, created, files, mark, started }: Start,
): string[][] {
  const { inherited, paneId } = created;
  const stream = files?.stream;
  // One byte past the limit and the longest mark, so a cut copy can be told from one that fit.
  const room =
    stream?.limit === undefined
      ? undefined
      : stream.limit + Math.max(...markSequences(mark).map((sequence) => sequence.length)) + 1;
  // Use stdbuf to flush head writes live; isolate uutils stdbuf temp dirs inside the run dir.
  const copy =
    room === undefined || files === undefined
      ? "cat"
      : `if command -v stdbuf >/dev/null 2>&1; then ` +
        `TMPDIR=${shellQuote(files.directory)} stdbuf -o0 head -c ${String(room)}; ` +
        `else head -c ${String(room)}; fi`;
  const { command, environment } = wrapped(argv, spawn, mark, files, inherited);
  return [
    [...check],
    ...before,
    // A hook on one of those can have changed the pane.
    [...check],
    [
      "respawn-pane",
      "-k",
      "-t",
      paneId,
      ...environment.flatMap((variable) => ["-e", variable]),
      "--",
      ...command,
    ],
    ...(stream === undefined
      ? []
      : [
          [
            "pipe-pane",
            "-O",
            "-t",
            paneId,
            literalPipe(`${copy} >> ${shellQuote(stream.out)}; : > ${shellQuote(stream.done)}`),
          ],
        ]),
    // A hook of the user's can fail this list after the program has started, which this shows.
    ["display-message", "-p", started],
    ["wait-for", "-S", started],
    ["wait-for", "-E", "-F", `#{==:#{pane},${paneId}}`, "pane-died"],
  ];
}

/**
 * The options of the program's pane, set by its ID: a hook of the user's can have made another
 * pane the active one. Kept once the program ends, with no line of tmux's in it; a split closes
 * at the next key pressed in it. The history is the run's to set only in a session of its own.
 * The height is for telling later whether the pane was made lower.
 */
function paneOptions(paneId: string, placement: ProgramPlacement, spawn: SpawnOptions): string[][] {
  const remain = placement === "split" ? "key" : "on";
  return [
    ["set-option", "-p", "-t", paneId, "remain-on-exit", remain],
    ["set-option", "-p", "-t", paneId, "remain-on-exit-format", ""],
    ["set-option", "-p", "-F", "-t", paneId, HEIGHT_OPTION, "#{pane_height}"],
    ...(placement === "session" ? [historyOption(paneId, spawn)] : []),
  ];
}

/** Whether tmux says that the program has taken its pane from the placeholder. */
async function isLaunched(
  runtime: RuntimeContext,
  { daemon, mark, paneId }: CreatedPane,
): Promise<boolean> {
  const limit = { daemon, timeoutMs: CLEANUP_MS };
  return readPane(runtime, paneId, [holdsRun(mark)], limit).then(
    ([launched]) => launched === "1",
    () => false,
  );
}

/**
 * Wait until tmux has run the start list up to its `started` signal; a channel
 * signalled before its waiter arrives stays woken, so the order does not matter. A start whose
 * time is up first looks at the pane: a program that is there has been launched.
 */
async function confirmStarted(
  runtime: RuntimeContext,
  created: CreatedPane,
  failure: () => unknown,
  exited: Promise<unknown>,
  { signal, step }: StartLimit,
  started: string,
  watcher: AbortController,
): Promise<void> {
  const { daemon, paneId } = created;
  // The waiter stops only once the list can no longer signal: a waiter stopped
  // first could miss a signal, which would then stay woken in tmux.
  const stop = new AbortController();
  let timedOut = false;
  const giveUp = (): void => {
    watcher.abort();
    void exited.then(() => stop.abort());
  };
  const launched = Promise.withResolvers<void>();
  const look = async (): Promise<void> => {
    if (await isLaunched(runtime, created)) {
      launched.resolve();
    } else {
      timedOut = true;
      giveUp();
    }
  };
  const timer = setTimeout(() => void look(), Math.min(SETUP_MS, step().timeoutMs ?? SETUP_MS));
  signal?.addEventListener("abort", giveUp, { once: true });
  // An abort during the creating list came before the listener.
  if (isAborted(signal)) giveUp();
  void exited.then(() => {
    if (failure() !== undefined) stop.abort();
  });
  try {
    const signalled = runCommand(runtime, ["wait-for", started], {
      daemon,
      signal: stop.signal,
      timeoutMs: null,
    });
    // One that is found launched leaves its waiter to end with the signal, which then is gone.
    void signalled.catch(() => undefined);
    await Promise.race([signalled, launched.promise]);
    if (isAborted(signal) || timedOut) {
      await exited;
      await clearWaitChannel(runtime, started, daemon);
    }
  } catch (error) {
    // A list that failed has ended; for other failures, stop its client before clearing its signal.
    if (failure() === undefined && !(error instanceof TmuxServerRestartedError)) watcher.abort();
    await exited;
    await clearWaitChannel(runtime, started, daemon);
    const failed = failure();
    if (failed !== undefined) throw failed;
    if (error instanceof TmuxServerRestartedError || (!isAborted(signal) && !timedOut)) {
      throw launchFailure(error, "indeterminate");
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", giveUp);
  }
  if (isAborted(signal)) {
    throw cancelled(signal, "the start was cancelled", "indeterminate");
  }
  if (timedOut) {
    throw new TmuxTransportError(`tmux did not confirm the program launch in ${paneId}`, {
      delivery: "indeterminate",
      kind: "timeout",
      subcommand: "respawn-pane",
    });
  }
}

/** Every claim that lists `Server.spawn` and `Server.run`; their refusal reads each one's release. */
export const PROGRAM_CLAIMS: readonly CapabilityId[] = ["program-argv", "program-owned"];

/** Refuse a tmux that lacks a program claim; on a cold socket, the executable that will start the server answers. */
async function requireProgramRun(
  runtime: RuntimeContext,
  mayStart: boolean,
  { signal, step }: StartLimit,
): Promise<void> {
  // A start that may meet another daemon asks the one there now, not what an earlier call read.
  const tmuxVersion = mayStart
    ? (await probeVersion(runtime, { ...step(), ...(signal === undefined ? {} : { signal }) }))
        .version
    : (await runtime.capabilities.bind(signal)).tmuxVersion;
  const missing = PROGRAM_CLAIMS.filter((id) => !hasCapability(id, tmuxVersion));
  if (missing.length === 0) return;
  // The first release with all of them is the newest that any of them starts at.
  const since = missing
    .map((id) => capabilitySince(id))
    .reduce((newest, next) => (tmuxVersionAtLeast(next, newest) ? next : newest)).raw;
  throw new VersionTooLowError({
    criteriaName: "program run",
    delivery: "not_started",
    remedy: serverUpgradeRemedy(since),
    serverVersion: tmuxVersion.raw,
    since,
  });
}

/** The run's private files, for an input, a stream or a separate stderr; none without them. */
async function runFiles(
  spawn: SpawnOptions & Pick<RunOptions, "separateStderr">,
): Promise<RunFiles | undefined> {
  if (spawn.stream !== true && spawn.input === undefined && spawn.separateStderr !== true) {
    return undefined;
  }
  // mkdtemp makes the directory 0700 whatever the umask, which keeps its files private.
  const directory = await mkdtemp(join(tmpdir(), "ltx-program-"));
  const files: RunFiles = {
    directory,
    input: spawn.input === undefined ? undefined : join(directory, "in"),
    stderr: spawn.separateStderr === true ? join(directory, "err") : undefined,
    stream:
      spawn.stream === true
        ? {
            done: join(directory, "done"),
            limit: spawn.maxStreamBytes,
            out: join(directory, "out"),
          }
        : undefined,
  };
  try {
    if (files.stream !== undefined) await writeFile(files.stream.out, "", { mode: 0o600 });
    if (files.stderr !== undefined) await writeFile(files.stderr, "", { mode: 0o600 });
    if (files.input !== undefined) await writeFile(files.input, spawn.input ?? "", { mode: 0o600 });
  } catch (error) {
    await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  }
  return files;
}

/** What a refused start failed with, or, if the pane is gone, what probably took it. */
async function closedEarly(pane: ProgramPane, refusal: TmuxCommandError): Promise<unknown> {
  const { daemon, paneId, runtime } = pane;
  const gone = await readPane(runtime, paneId, [], { daemon }).then(
    () => false,
    (error: unknown) => error instanceof TmuxObjectNotFoundError,
  );
  if (!gone || isServerGone(refusal)) return refusal;
  return new LibTmuxError(
    `${paneId}: the pane made for the program closed before the program started; a tmux hook, such as after-new-session or after-new-window, may have closed it`,
    { cause: refusal },
  );
}

interface Started {
  readonly exitUnattached: string;
  readonly sessionName: string;
  readonly state: ProgramState;
}

/** How often a start asks again whether the pane is its own, where tmux cut the check short. */
const CHECK_TRIES = 3;

/**
 * Put the program into its pane, and give what settles at its exit, as {@link ProgramState}'s does.
 * tmux starts nothing in a pane that no longer holds the placeholder.
 */
async function launchProgram(
  runtime: RuntimeContext,
  argv: readonly string[],
  spawn: SpawnOptions,
  start: Omit<Start, "check" | "started">,
  limit: StartLimit,
  watcher: AbortController,
): Promise<{ readonly exited: Promise<boolean> }> {
  const { created, mark } = start;
  const { daemon, paneId, placeholder: holder } = created;
  const check = requireHeld(created);
  for (let tries = 1; ; tries += 1) {
    let failure: unknown;
    const started = `libtmux-program-started-${randomUUID()}`;
    const list = startList(argv, spawn, { ...start, check: check.command, started });
    const watch = { daemon, signal: watcher.signal, timeoutMs: null };
    const exited = runCommands(runtime, list, watch).then(
      () => true,
      (error: unknown) => {
        const stopped = error instanceof TmuxTransportError && error.kind === "cancelled";
        if (!stopped && !stdoutAfterFailure(error).includes(started)) failure = error;
        return false;
      },
    );
    try {
      // eslint-disable-next-line no-await-in-loop -- again only after a check that tmux cut short.
      await confirmStarted(runtime, created, () => failure, exited, limit, started, watcher);
      return { exited };
    } catch (error) {
      if (!check.failed(error)) throw error;
      // eslint-disable-next-line no-await-in-loop -- as above.
      const [held] = await readPane(runtime, paneId, [holdsCommand(holder)], {
        daemon,
        timeoutMs: CLEANUP_MS,
      }).catch(() => {
        throw error;
      });
      if (held !== "1") throw notHeld(paneId, mark, error);
      if (tries === CHECK_TRIES) throw error;
    }
  }
}

/** Start the program and track its exit. Only spawn needs a public pane handle. */
async function startProgram(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  spawn: SpawnOptions & Pick<RunOptions, "separateStderr">,
  placement: ProgramPlacement,
): Promise<Started> {
  const { signal } = spawn;
  const limit = startLimit(runtime, signal);
  if (isAborted(signal)) throw startCancelled(limit.signal);
  if (spawn.from !== undefined) await requireProgramRun(runtime, false, limit);
  let daemon: DaemonIdentity | undefined;
  const watcher = new AbortController();
  let files: RunFiles | undefined;
  let lease: Lease | undefined;
  let created: CreatedPane | undefined;
  const keep = spawn.keep === true;
  try {
    files = await runFiles(spawn);
    const orphanAfterMs =
      spawn.orphanAfterMs === undefined ? DEFAULT_ORPHAN_MS : spawn.orphanAfterMs;
    lease =
      orphanAfterMs === null
        ? undefined
        : { ms: orphanAfterMs, renewing: false, timer: undefined, token: 0 };
    const probe = files === undefined ? undefined : join(files.directory, "shared");
    const probes = probe === undefined ? [] : [sharedProbe(probe)];
    const setup = { files, limit, mark: newMark(), probe: probes };
    let sessionName: string;
    if (spawn.from === undefined) {
      sessionName = `libtmux-program-${randomUUID().slice(0, 12)}`;
      // The last run can leave tmux exiting. Retry setup once if the version
      // check or new-session meets that daemon. The program has yet to run.
      created = await createSession(runtime, sessionName, spawn, setup).catch<CreatedPane>(
        async (error: unknown) => {
          if (!isServerGone(error)) throw error;
          // A file left by the previous daemon says nothing about its replacement.
          if (probe !== undefined) await rm(probe, { force: true });
          return createSession(runtime, sessionName, spawn, setup);
        },
      );
      ({ daemon } = created);
    } else {
      daemon =
        originForHandle(spawn.from).daemon ??
        (await server.daemonIdentity(signal === undefined ? {} : { signal }));
      const beside = placement === "split" ? "split" : "window";
      const besides = await createBeside(runtime, spawn.from, daemon, beside, setup);
      created = besides;
      ({ sessionName } = besides);
    }
    if (probe !== undefined) await requireShared(probe);
    if (isAborted(signal)) throw startCancelled(limit.signal);
    const { exitUnattached, mark, paneId } = created;
    const leased = { daemon, directory: files?.directory, keep, mark, paneId, runtime };
    if (lease !== undefined) startRenewal({ ...leased, watcher }, lease);
    const before = [
      ...paneOptions(paneId, placement, spawn),
      ...(lease === undefined ? [] : leaseTimer(leased, 0, lease.ms / 1000)),
    ];
    const ready = { before, created, files, mark };
    const { exited } = await launchProgram(runtime, argv, spawn, ready, limit, watcher);
    const state: ProgramState = {
      daemon,
      exit: undefined,
      exited,
      files,
      history: created.history,
      keep,
      killing: undefined,
      lease,
      mark,
      open: false,
      paneId,
      program: argv[0] ?? "",
      replaced: false,
      runtime,
      settleBy: undefined,
      settled: false,
      startError: undefined,
      wakes: new Set(),
      watcher,
    };
    watchExit(state);
    return { exitUnattached, sessionName, state };
  } catch (error) {
    // Nothing else would end a program whose setup failed, or remove what it ran in.
    watcher.abort();
    clearInterval(lease?.timer);
    let reason = error;
    if (daemon !== undefined && created !== undefined) {
      const holds = `#{||:${holdsCommand(created.placeholder)},${holdsRun(created.mark)}}`;
      const pane = { ...emptyPane(runtime, created), holds, keep };
      if (error instanceof TmuxCommandError) reason = await closedEarly(pane, error);
      try {
        await stopPane(pane);
        if (!keep) await removePane(pane);
      } catch {
        reason = await endUnheld(pane, reason);
      }
    }
    if (files !== undefined) {
      await rm(files.directory, { force: true, recursive: true }).catch(() => undefined);
    }
    throw detachedServerError(created?.exitUnattached ?? "", reason);
  }
}

/** Build the handle from a complete snapshot of the daemon that created its pane. */
export async function spawnProgram(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  options: SpawnOptions = {},
): Promise<Program> {
  const placement = requireSpawn(server, argv, options);
  return inTurn(runtime, options.signal, async () =>
    programHandle(
      server,
      runtime,
      await startProgram(server, runtime, argv, options, placement),
      options.signal,
    ),
  );
}

async function programHandle(
  server: Server,
  runtime: RuntimeContext,
  { exitUnattached, sessionName, state }: Started,
  signal: AbortLike | undefined,
): Promise<Program> {
  try {
    const graph = await acquireServerGraph(runtime, signal);
    const { daemon } = graph.capture;
    if (daemon === undefined || !sameDaemon(daemon, state.daemon)) {
      throw programRestarted("replied");
    }
    const { panes } = await buildSnapshotFromGraph(server, graph);
    const pane = panes.toArray().find((candidate) => candidate.id === state.paneId);
    if (pane === undefined) {
      throw new TmuxObjectNotFoundError({ obj_id: state.paneId, obj_key: "pane_id" });
    }
    const program = Object.create(Program.prototype) as Program;
    Object.defineProperties(program, {
      pane: { enumerable: true, value: pane },
      sessionName: { enumerable: true, value: sessionName },
    });
    registerProgram(program, state);
    return program;
  } catch (error) {
    const failure = isAborted(signal)
      ? cancelled(signal, "the start was cancelled", "replied")
      : launchFailure(error, "replied");
    state.answerMs = CLEANUP_MS;
    throw detachedServerError(exitUnattached, await endAfter(state, failure));
  }
}

/** End a program whose caller gets `failure` and no handle. A failed kill does not hide it. */
async function endAfter(state: ProgramState, failure: unknown): Promise<unknown> {
  return killProgram(state).then(
    () => failure,
    () => endUnheld(state, failure),
  );
}

/** Run `argv` to completion in a pane of its own and report what it printed. */
export async function runProgram(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  options: RunOptions = {},
): Promise<ProgramResult> {
  requireCount("timeoutMs", options.timeoutMs, MAX_TIMER_MS);
  requireCount("maxStderrBytes", options.maxStderrBytes, MAX_STDERR_BYTES);
  if (options.maxStderrBytes !== undefined && options.separateStderr !== true) {
    throw new TypeError("maxStderrBytes needs separateStderr: true");
  }
  // Bun before 1.4 stops an AbortSignal.timeout once its last listener goes, and setup removes
  // its own: https://github.com/oven-sh/bun/pull/37666
  const hold = (): void => undefined;
  options.signal?.addEventListener("abort", hold);
  try {
    return await runSpawned(server, runtime, argv, options);
  } finally {
    options.signal?.removeEventListener("abort", hold);
  }
}

async function runSpawned(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  options: RunOptions,
): Promise<ProgramResult> {
  const placement = requireSpawn(server, argv, options);
  const { state } = await inTurn(runtime, options.signal, () =>
    startProgram(server, runtime, argv, options, placement),
  );
  const { signal, timeoutMs } = options;
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  let result: ProgramResult;
  try {
    let exit: ProgramExit = { exitCode: null, signalCode: null };
    let timedOut = false;
    try {
      exit = await waitProgram(state, {
        ...(signal === undefined ? {} : { signal }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    } catch (error) {
      if (isAborted(signal)) throw cancelled(signal, "the run was cancelled", "written");
      if (!(error instanceof WaitTimeoutError)) throw error;
      timedOut = true;
      // It has a cause where tmux did not answer the last read, and then it may be gone.
      state.answerMs = error.cause === undefined ? LATE_ANSWER_MS : CLEANUP_MS;
    }
    const { lostEnd, lostStart, text } = await programOutput(state);
    const stderr = await programStderr(state, options.maxStderrBytes ?? DEFAULT_STDERR_BYTES);
    // A timed-out run is read before its end, so no mark is due yet.
    result = {
      ...exit,
      lostEnd: lostEnd && !timedOut,
      lostStart,
      output: text,
      ...(stderr === undefined ? {} : { stderr: stderr.text, stderrLostStart: stderr.lostStart }),
      success: exit.exitCode === 0,
      timedOut,
    };
  } catch (error) {
    state.answerMs = CLEANUP_MS;
    throw await endAfter(state, launchFailure(error, "replied"));
  }
  state.answerMs = LATE_ANSWER_MS;
  // Removing the pane reports what fails here.
  if (!result.timedOut) await drainPipe(state, deadline, signal).catch(() => undefined);
  await killProgram(state).catch(async (error: unknown) => {
    const failure = await endUnheld(state, launchFailure(error, "replied"));
    // A program that has ended has its result, whatever became of its pane.
    if (result.timedOut) throw failure;
  });
  return result;
}
