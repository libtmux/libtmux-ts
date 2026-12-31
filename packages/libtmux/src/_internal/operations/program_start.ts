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
import { isPaneId, isSessionId, isWindowId } from "../runtime/ids.js";
import { originForHandle, requireOnServer } from "../runtime/live_handle.js";
import { tmuxVersionAtLeast } from "../runtime/tmux_version.js";
import { capabilitySince, hasCapability } from "../support/capabilities.js";
import { serverUpgradeRemedy } from "../support/versions.js";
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
  exists,
  isAborted,
  killProgram,
  MAX_STDERR_BYTES,
  MAX_TIMER_MS,
  PLACEHOLDER,
  programOutput,
  programStderr,
  readPane,
  registerProgram,
  removeOwned,
  requireCount,
  stopPane,
  waitProgram,
  watchExit,
  type Owned,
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

// Looking up sleep on the program's PATH can run that program a second time.
export const LINGER = "command -p sleep 0.05 2>/dev/null || command -p sleep 1; ";

/**
 * Runs argv unparsed, writes ST and the run's OSC 7 mark, lingers, and exits
 * with its status. Only a pane whose path is the mark was read to the end; a
 * program that never ran adds `:` and the reason to it.
 */
export const RUN: string =
  "trap : INT QUIT TERM; exec 3>&2 2>/dev/null; " +
  FIND +
  '([ -z "$ltx_e" ] || exit "$ltx_e"; exec "$0" "$@" 2>&3 3>&-); ltx_s=$?; ' +
  "printf '\\033\\\\\\033]7;%s\\007' \"$ltx_m${ltx_r:+:$ltx_r}\"; " +
  LINGER +
  'exit "$ltx_s"';
/**
 * Steps before `RUN`, each shifting its argument off `$1`. tmux's `-c` falls
 * back to `$HOME` for a directory it cannot enter, where this exits 126.
 */
export const MARK = "ltx_m=$1; ltx_e=; ltx_r=; shift; ";
// A directory it cannot enter still ends through the mark and the linger.
const ENTER = 'cd -- "$1" || { ltx_e=126 ltx_r=start-directory; }; shift; ';
const READ = 'exec <"$1"; shift; ';
// tmux gives a pane its client's PATH over the one `-e` passed, so a PATH asked for is set here.
const SETPATH = "PATH=$1; export PATH; shift; ";
const ERR = 'exec 2>"$1"; shift; ';
/** How long setup waits for tmux to start the program. */
const SETUP_MS = 10_000;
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
function requireSpawn(argv: readonly string[], spawn: SpawnOptions): ProgramPlacement {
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
  return placement;
}

/**
 * The pane's files and its first lease, sent in the list that creates the pane,
 * so a caller that dies before the program starts leaves nothing behind.
 */
function arming(
  target: string,
  kind: Owned["kind"],
  keep: boolean,
  files: RunFiles | undefined,
  lease: Lease | undefined,
  mark: string,
): string[][] {
  return [
    ...(files === undefined
      ? []
      : [["set-option", "-p", "-t", target, "@libtmux-files", files.directory]]),
    ...(lease === undefined
      ? []
      : leaseTimer(target, kind, keep, files !== undefined, 0, lease.ms / 1000, mark)),
  ];
}

interface ProgramSetup {
  readonly probe: readonly string[][];
  readonly arm: (target: string, kind: Owned["kind"]) => string[][];
}

interface CreatedPane {
  readonly daemon: DaemonIdentity;
  readonly owned: Owned;
  readonly paneId: string;
  readonly exitUnattached: string;
}

// The final dot distinguishes a complete ID from a prefix in partial stdout.
const CREATED_PANE = `#{pane_id} #{session_id} #{window_id} #{pid} #{start_time} ${EXIT_UNATTACHED_FORMAT} .`;

function creationReceipt(
  line: string | undefined,
  kind: Owned["kind"],
  expected: DaemonIdentity | undefined,
): CreatedPane | undefined {
  const [paneId, sessionId, windowId, pid = "", startTime = "", exitUnattached, end] =
    line?.split(" ") ?? [];
  if (
    !isPaneId(paneId) ||
    !isSessionId(sessionId) ||
    !isWindowId(windowId) ||
    !/^[1-9]\d*$/u.test(pid) ||
    !/^[1-9]\d*$/u.test(startTime) ||
    (exitUnattached !== "1" && exitUnattached !== "0") ||
    end !== "."
  ) {
    return undefined;
  }
  const daemon = Object.freeze({ pid, startTime });
  if (expected !== undefined && !sameDaemon(daemon, expected)) return undefined;
  const owned: Owned =
    kind === "session"
      ? { kind, target: sessionId }
      : kind === "window"
        ? { kind, target: windowId }
        : { kind, target: paneId };
  return { daemon, owned, paneId, exitUnattached };
}

/** Only tmux's reply tells us what we own. A name can already belong to someone else. */
async function createProgramPane(
  runtime: RuntimeContext,
  kind: Owned["kind"],
  commands: readonly (readonly string[])[],
  daemon?: DaemonIdentity,
): Promise<CreatedPane> {
  const [line] = await runCommands(runtime, commands, { daemon }).catch(async (error: unknown) => {
    const created = creationReceipt(stdoutAfterFailure(error)[0], kind, daemon);
    if (created !== undefined) {
      await removeOwned(runtime, created.owned, daemon ?? created.daemon).catch(() => undefined);
    }
    throw error;
  });
  const created = creationReceipt(line, kind, daemon);
  if (created === undefined) {
    throw new FormatProtocolError("tmux did not identify the new program pane");
  }
  return created;
}

/** Create the session whose dead placeholder pane the program will be respawned into. */
async function createSession(
  runtime: RuntimeContext,
  sessionName: string,
  spawn: SpawnOptions,
  setup: ProgramSetup,
): Promise<CreatedPane> {
  await requireProgramRun(runtime, true, spawn.signal);
  const target = `=${sessionName}:`;
  const observation = beginDaemonObservation(runtime);
  const created = await createProgramPane(runtime, "session", [
    ...setup.probe,
    [
      "new-session",
      "-d",
      "-P",
      "-F",
      CREATED_PANE,
      "-s",
      sessionName,
      ...(spawn.width === undefined ? [] : ["-x", String(spawn.width)]),
      ...(spawn.height === undefined ? [] : ["-y", String(spawn.height)]),
      "--",
      ...PLACEHOLDER,
    ],
    // In the creating list: set by a second invocation, it arrives after an
    // instant program's pane is already gone.
    ["set-option", "-w", "-t", target, "remain-on-exit", "on"],
    // destroy-unattached removes an unattached session as soon as the client
    // that made it exits, before the program could start in it.
    ["set-option", "-t", target, "destroy-unattached", "off"],
    ["set-option", "-w", "-t", target, "remain-on-exit-format", ""],
    [
      "set-option",
      "-t",
      target,
      "history-limit",
      String(spawn.historyLimit ?? DEFAULT_HISTORY_LIMIT),
    ],
    ...setup.arm(target, "session"),
  ]);
  recordDaemonIdentity(runtime, observation, created.daemon);
  return created;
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

/** The placeholder's pane beside `from`, in its session and directory, and what to remove. */
interface Beside {
  readonly owned: Owned;
  readonly paneId: string;
  readonly sessionName: string;
}

/**
 * A split of `from`, or a window in its session, holding the placeholder. A
 * window is named by its unique name; a split takes remain-on-exit with `-m`.
 */
async function createBeside(
  runtime: RuntimeContext,
  from: Pane,
  daemon: DaemonIdentity,
  placement: "split" | "window",
  setup: ProgramSetup,
): Promise<Beside> {
  const [sessionId = "", sessionName = "", path = ""] = await readPane(
    runtime,
    from.id,
    ["#{session_id}", "#{session_name}", "#{pane_current_path}"],
    { daemon },
  );
  const directory = path === "" ? [] : ["-c", literalFormat(path)];
  if (placement === "split") {
    const { paneId, owned } = await createProgramPane(
      runtime,
      "pane",
      [
        ...setup.probe,
        [
          "split-window",
          "-d",
          "-P",
          "-F",
          CREATED_PANE,
          "-m",
          "",
          "-t",
          from.id,
          ...directory,
          "--",
          ...PLACEHOLDER,
        ],
      ],
      daemon,
    );
    return { owned, paneId, sessionName };
  }
  const name = `libtmux-program-${randomUUID().slice(0, 12)}`;
  const window = `${sessionId}:=${name}`;
  const { paneId, owned } = await createProgramPane(
    runtime,
    "window",
    [
      ...setup.probe,
      [
        "new-window",
        "-d",
        "-P",
        "-F",
        CREATED_PANE,
        "-t",
        `${sessionId}:`,
        "-n",
        name,
        ...directory,
        "--",
        ...PLACEHOLDER,
      ],
      ["set-option", "-w", "-t", window, "remain-on-exit", "on"],
      ["set-option", "-w", "-t", window, "remain-on-exit-format", ""],
      ...setup.arm(window, "window"),
    ],
    daemon,
  );
  return { owned, paneId, sessionName };
}

/** The wrapper and its arguments: argv stays `$0 "$@"`, after what the steps take. */
function wrapped(
  argv: readonly string[],
  spawn: SpawnOptions,
  mark: string,
  input: string | undefined,
  stderr: string | undefined,
): string[] {
  const [program = "", ...rest] = argv;
  const steps: [string, string][] = [[MARK, mark]];
  const path = spawn.environment?.PATH;
  if (path !== undefined) steps.push([SETPATH, path]);
  // Before the directory, so a start directory the sh cannot enter says so there too.
  if (stderr !== undefined) steps.push([ERR, stderr]);
  if (spawn.startDirectory !== undefined) steps.push([ENTER, spawn.startDirectory]);
  if (input !== undefined) steps.push([READ, input]);
  return [
    "sh",
    "-c",
    `${steps.map(([step]) => step).join("")}${RUN}`,
    program,
    ...steps.map(([, value]) => value),
    ...rest,
  ];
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

/**
 * Starts the program and waits for its exit in one list, inside which tmux
 * handles no other event. `armed` is what the creating list could not send.
 */
function startList(
  paneId: string,
  argv: readonly string[],
  spawn: SpawnOptions,
  files: RunFiles | undefined,
  mark: string,
  armed: string[][],
  started: string,
): string[][] {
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
  return [
    [
      "respawn-pane",
      "-k",
      "-t",
      paneId,
      ...Object.entries(spawn.environment ?? {}).flatMap(([name, value]) => [
        "-e",
        `${name}=${value}`,
      ]),
      "--",
      ...wrapped(argv, spawn, mark, files?.input, files?.stderr),
    ],
    ...armed,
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
    ["wait-for", "-S", started],
    ["wait-for", "-E", "-F", `#{==:#{pane},${paneId}}`, "pane-died"],
  ];
}

/**
 * Wait until tmux has run the start list up to its `started` signal; a channel
 * signalled before its waiter arrives stays woken, so the order does not matter.
 */
async function confirmStarted(
  runtime: RuntimeContext,
  daemon: DaemonIdentity,
  paneId: string,
  failure: () => unknown,
  exited: Promise<void>,
  signal: AbortLike | undefined,
  started: string,
  watcher: AbortController,
): Promise<void> {
  // The waiter stops only once the list can no longer signal: a waiter stopped
  // first could miss a signal, which would then stay woken in tmux.
  const stop = new AbortController();
  let timedOut = false;
  const giveUp = (): void => {
    watcher.abort();
    void exited.then(() => stop.abort());
  };
  const timer = setTimeout(() => {
    timedOut = true;
    giveUp();
  }, SETUP_MS);
  signal?.addEventListener("abort", giveUp, { once: true });
  // An abort during the creating list came before the listener.
  if (isAborted(signal)) giveUp();
  void exited.then(() => {
    if (failure() !== undefined) stop.abort();
  });
  try {
    await runCommand(runtime, ["wait-for", started], {
      daemon,
      signal: stop.signal,
      timeoutMs: null,
    });
    if (isAborted(signal) || timedOut) {
      await exited;
      await clearWaitChannel(runtime, started, daemon);
    }
  } catch (error) {
    // Launch refusal proves the program never ran; for other failures, stop the client before clearing its signal.
    if (!(error instanceof TmuxServerRestartedError)) watcher.abort();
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
    throw cancelled(signal, "the start was cancelled and its pane removed", "indeterminate");
  }
  if (timedOut) throw new LibTmuxError(`tmux did not confirm the program launch in ${paneId}`);
}

/** Every claim that lists `Server.spawn` and `Server.run`; their refusal reads each one's release. */
export const PROGRAM_CLAIMS: readonly CapabilityId[] = ["program-argv", "program-owned"];

/** Refuse a tmux that lacks a program claim; on a cold socket, the executable that will start the server answers. */
async function requireProgramRun(
  runtime: RuntimeContext,
  mayStart: boolean,
  signal?: AbortLike,
): Promise<void> {
  const tmuxVersion =
    runtime.capabilities.bound()?.tmuxVersion ??
    (mayStart
      ? (await probeVersion(runtime, signal === undefined ? {} : { signal })).version
      : (await runtime.capabilities.bind(signal)).tmuxVersion);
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

/** Start the program and track its exit. Only spawn needs a public pane handle. */
async function startProgram(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  spawn: SpawnOptions & Pick<RunOptions, "separateStderr">,
): Promise<{ state: ProgramState; sessionName: string; exitUnattached: string }> {
  const { signal } = spawn;
  const placement = requireSpawn(argv, spawn);
  if (spawn.from !== undefined) requireOnServer(spawn.from, server, "from");
  if (isAborted(signal)) throw cancelled(signal, "the start was cancelled", "not_started");
  if (spawn.from !== undefined) await requireProgramRun(runtime, false, signal);
  let daemon: DaemonIdentity | undefined;
  const watcher = new AbortController();
  let files: RunFiles | undefined;
  let lease: Lease | undefined;
  let owned: Owned | undefined;
  let paneId: string | undefined;
  let exitUnattached = "";
  const mark = `libtmux-ran-${randomUUID()}`;
  try {
    files = await runFiles(spawn);
    const orphanAfterMs =
      spawn.orphanAfterMs === undefined ? DEFAULT_ORPHAN_MS : spawn.orphanAfterMs;
    lease =
      orphanAfterMs === null
        ? undefined
        : { ms: orphanAfterMs, renewing: false, timer: undefined, token: 0 };
    const keep = spawn.keep === true;
    const probe = files === undefined ? undefined : join(files.directory, "shared");
    const setup: ProgramSetup = {
      probe: probe === undefined ? [] : [sharedProbe(probe)],
      arm: (target, kind) => arming(target, kind, keep, files, lease, mark),
    };
    let sessionName: string;
    // A split is made by one command, so its files and lease wait for the start list.
    let armed: string[][] = [];
    if (spawn.from === undefined) {
      sessionName = `libtmux-program-${randomUUID().slice(0, 12)}`;
      // The last run can leave tmux exiting. Retry setup once if the version
      // check or new-session meets that daemon. The program has yet to run.
      ({ daemon, paneId, owned, exitUnattached } = await createSession(
        runtime,
        sessionName,
        spawn,
        setup,
      ).catch<CreatedPane>(async (error: unknown) => {
        if (!isServerGone(error)) throw error;
        // A file left by the previous daemon says nothing about its replacement.
        if (probe !== undefined) await rm(probe, { force: true });
        return createSession(runtime, sessionName, spawn, setup);
      }));
    } else {
      daemon = originForHandle(spawn.from).daemon ?? (await server.daemonIdentity());
      ({ owned, paneId, sessionName } = await createBeside(
        runtime,
        spawn.from,
        daemon,
        placement === "split" ? "split" : "window",
        setup,
      ));
      if (placement === "split") armed = setup.arm(paneId, owned.kind);
    }
    if (probe !== undefined) await requireShared(probe);
    if (lease !== undefined) {
      startRenewal(
        { daemon, files: files !== undefined, keep, mark, owned, paneId, runtime, watcher },
        lease,
      );
    }
    let failure: unknown;
    const started = `libtmux-program-started-${randomUUID()}`;
    const exited = runCommands(
      runtime,
      startList(paneId, argv, spawn, files, mark, armed, started),
      {
        daemon,
        signal: watcher.signal,
        timeoutMs: null,
      },
    ).then(
      () => undefined,
      (error: unknown) => {
        if (!(error instanceof TmuxTransportError && error.kind === "cancelled")) failure = error;
      },
    );
    await confirmStarted(runtime, daemon, paneId, () => failure, exited, signal, started, watcher);
    const state: ProgramState = {
      daemon,
      exit: undefined,
      exited,
      files,
      keep,
      killing: undefined,
      lease,
      mark,
      owned,
      paneId,
      program: argv[0] ?? "",
      replaced: false,
      runtime,
      settled: false,
      startError: undefined,
      wakes: new Set(),
      watcher,
    };
    watchExit(state);
    return { state, sessionName, exitUnattached };
  } catch (error) {
    // Nothing else would end a program whose setup failed, or remove what it ran in.
    watcher.abort();
    clearInterval(lease?.timer);
    if (daemon !== undefined) {
      if (paneId !== undefined) await stopPane({ daemon, mark, paneId, runtime });
      if (owned !== undefined && spawn.keep !== true) {
        await removeOwned(runtime, owned, daemon).catch(() => undefined);
      }
    }
    if (files !== undefined) {
      await rm(files.directory, { force: true, recursive: true }).catch(() => undefined);
    }
    throw detachedServerError(exitUnattached, error);
  }
}

/** Build the handle from a complete snapshot of the daemon that created its pane. */
export async function spawnProgram(
  server: Server,
  runtime: RuntimeContext,
  argv: readonly string[],
  options: SpawnOptions = {},
): Promise<Program> {
  const { state, sessionName, exitUnattached } = await startProgram(server, runtime, argv, options);
  try {
    const graph = await acquireServerGraph(runtime);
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
    await killProgram(state).catch(() => undefined);
    throw detachedServerError(exitUnattached, launchFailure(error, "replied"));
  }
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
  const { state } = await startProgram(server, runtime, argv, options);
  let failed = true;
  try {
    let exit: ProgramExit = { exitCode: null, signalCode: null };
    let timedOut = false;
    try {
      exit = await waitProgram(state, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
    } catch (error) {
      if (isAborted(options.signal)) {
        throw cancelled(options.signal, "the run was cancelled and its program ended", "written");
      }
      if (!(error instanceof WaitTimeoutError)) throw error;
      timedOut = true;
    }
    const { lostEnd, lostStart, text } = await programOutput(state);
    const stderr = await programStderr(state, options.maxStderrBytes ?? DEFAULT_STDERR_BYTES);
    failed = false;
    // A timed-out run is read before its end, so no mark is due yet.
    return {
      ...exit,
      lostEnd: lostEnd && !timedOut,
      lostStart,
      output: text,
      ...(stderr === undefined ? {} : { stderr: stderr.text, stderrLostStart: stderr.lostStart }),
      success: exit.exitCode === 0,
      timedOut,
    };
  } catch (error) {
    throw launchFailure(error, "replied");
  } finally {
    // Ending it must not hide the error the run failed with, as `await using` would.
    await killProgram(state).catch((error: unknown) => {
      if (!failed) throw launchFailure(error, "replied");
    });
  }
}
