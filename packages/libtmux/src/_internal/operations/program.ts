// Program runs: the program's state once started, and waiting on, reading and ending it.
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { access, open, rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { DeliveryStatus } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import {
  isServerGone,
  LibTmuxError,
  ProgramStartError,
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
  TmuxTransportError,
  WaitTimeoutError,
  type ProgramStartFailure,
} from "../../errors.js";
import type { Program } from "../../program.js";
import type { AbortLike, ProgramExit, ProgramOutput, ProgramWaitOptions } from "../../types.js";
import { decodeFormatValue } from "../codec/format_values.js";
import type { RuntimeContext } from "../runtime/context.js";
import { quoteCommand } from "../transport/lexer.js";
import {
  literalFormat,
  runCommand,
  runCommands,
  stdoutAfterFailure,
  type PinnedCommandOptions,
} from "./command.js";
import type { Lease } from "./program_lease.js";
import { shellQuote } from "./shell_quote.js";

/** A killed pane fires no event, so a wait also reads the pane this often. */
export const BACKSTOP_MS = 1000;
/** How often a wait reads the pane when its answer is near: during a kill, or as output settles. */
const NEAR_POLL_MS = 50;
/** The pane option that keeps the height the program started with. */
export const HEIGHT_OPTION = "@libtmux-height";
/** How long output still in the terminal gets to reach tmux once tmux shows the exit. */
export const SETTLE_MS = 500;
/** How long past a wait's `timeoutMs` tmux may take to answer the read asked last. */
export const LAST_READ_MS = 500;
/** How long a run waits, once it ended by itself, for another client's `pipe-pane` to be read. */
const PIPE_MS = 30_000;
/** How often a kill tries again what tmux did not do or answer. */
const RETRY_MS = 50;
/** How long a killed program gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2000;
/** How long a kill waits for one answer from tmux if the server sets no `timeoutMs`. */
const KILL_ANSWER_MS = 30_000;
export const MAX_TIMER_MS: number = 2 ** 31 - 1;

export type DaemonCommandOption = { readonly daemon?: PinnedCommandOptions["daemon"] };

/** The run's private directory, holding its input, its stream copy and its stderr. */
export interface RunFiles {
  readonly directory: string;
  /** The program's stdin, from `input`. */
  readonly input: string | undefined;
  readonly stream: StreamFiles | undefined;
  /** Where the program's stderr goes, when kept apart from the terminal. */
  readonly stderr: string | undefined;
}

export interface StreamFiles {
  /** Written once the copy has ended. */
  readonly done: string;
  /** The bytes the program wrote, in order. */
  readonly out: string;
  /** Where the copy stops, from `maxStreamBytes`. */
  readonly limit: number | undefined;
}

export interface ProgramState {
  readonly runtime: RuntimeContext;
  /** The daemon that created this pane. A replacement can reuse the pane id. */
  readonly daemon: DaemonGuard;
  readonly paneId: string;
  /** Aborts the `wait-for` client when the program is killed first. */
  readonly watcher: AbortController;
  /** Settles when tmux reports the exit, then true, or the waiter is stopped; never rejects. */
  readonly exited: Promise<boolean>;
  readonly files: RunFiles | undefined;
  /** Whether the pane keeps what scrolls off its screen, so that a loss is counted. */
  readonly history: boolean;
  /** Whether the pane outlives the program, for a person to read. */
  readonly keep: boolean;
  readonly lease: Lease | undefined;
  /** The OSC 7 path the wrapper writes after the program: tmux read to the end iff it shows. */
  readonly mark: string;
  /** `argv[0]`, for the error a program that never ran raises. */
  readonly program: string;
  /** The longest the output or a kill waits for one answer, if less than it may otherwise. */
  answerMs?: number;
  /** Whether tmux reported the exit, whatever the pane shows by now. */
  died?: boolean;
  exit: ProgramExit | undefined;
  /** Set with `exit`: something still held the terminal open, so its copy may never end. */
  open: boolean;
  /** When an exit tmux shows is reported though the run's mark is missing; set as it first shows. */
  settleBy: number | undefined;
  /** Set with `exit` when the wrapper's mark said the program never ran. */
  startError: ProgramStartError | undefined;
  killing: Promise<void> | undefined;
  /** Whether a wait found the pane respawned, so its copy no longer ends with the program. */
  replaced: boolean;
  /** Whether `exited` has settled; then each wait in `wakes` was woken once. */
  settled: boolean;
  readonly wakes: Set<AbortController>;
}

// Kept off the object, so a `Program` carries no field a caller could read or set.
const states = new WeakMap<object, ProgramState>();

/** Attach a started program's state to its handle; `program_start.ts` calls it once. */
export function registerProgram(program: Program, state: ProgramState): void {
  states.set(program, state);
}

/** Wake all current waits when the exit watcher ends. */
export function watchExit(state: ProgramState): void {
  // One listener per program: one per wait would pile up on a long-lived exit.
  void state.exited.then((died) => {
    state.died = died;
    state.settled = true;
    for (const wake of state.wakes) wake.abort();
  });
}

export function stateOf(program: Program): ProgramState {
  const state = states.get(program);
  if (state === undefined) throw new TypeError("not a Program returned by Server.spawn");
  return state;
}

/** tmux names a signal by `sys_signame` where the platform has one (`term`), else by number (`15`). */
export function signalName(raw: string): string | null {
  if (raw === "") return null;
  if (/^[0-9]+$/u.test(raw)) {
    const number = Number(raw);
    const found = Object.entries(osConstants.signals).find(([, value]) => value === number);
    return found === undefined ? raw : found[0];
  }
  const upper = raw.toUpperCase();
  return upper.startsWith("SIG") ? upper : `SIG${upper}`;
}

export async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Read the flag afresh: a narrowed `signal.aborted` would hide an abort during an await. */
export function isAborted(signal: AbortLike | undefined): signal is AbortLike {
  return signal?.aborted === true;
}

/** `delivery` says how far the program got: a wait leaves it as it was. */
export function cancelled(
  signal: AbortLike | undefined,
  message = "the wait for the program was cancelled",
  delivery: DeliveryStatus = "replied",
): TmuxTransportError {
  return new TmuxTransportError(message, { cause: signal?.reason, delivery, kind: "cancelled" });
}

/** Resolve when `signal` fires; the returned function stops listening. */
function onAbort(signal: AbortLike | undefined): [Promise<void>, () => void] {
  if (signal === undefined) return [new Promise(() => undefined), () => undefined];
  let listener = (): void => undefined;
  const fired = new Promise<void>((resolve) => {
    listener = resolve;
    signal.addEventListener("abort", listener, { once: true });
  });
  return [fired, () => signal.removeEventListener("abort", listener)];
}

export function requireCount(name: string, value: number | undefined, maximum: number): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new TypeError(`${name} must be an integer from 1 to ${String(maximum)}`);
  }
}

/** Sleep `ms`, or until `wake` aborts, leaving no timer or listener behind. */
export async function sleep(ms: number, wake?: AbortSignal): Promise<void> {
  await delay(ms, undefined, wake === undefined ? undefined : { signal: wake }).catch(
    () => undefined,
  );
}

/** What finds a program's pane and tells it from one a respawn gave to something else. */
export type ProgramPane = Pick<
  ProgramState,
  "answerMs" | "daemon" | "died" | "mark" | "paneId" | "runtime"
> & {
  /** The format that is 1 while the pane is the run's, if not {@link holdsRun}'s. */
  readonly holds?: string;
};

/**
 * A format that is 1 while a pane holds the run `mark` names: only the run's wrapper sets `ltx_m`
 * and takes that mark, and tmux keeps a pane's command once it has ended. A respawn that gives no
 * command keeps it too, so a pane someone started again reads as the run's. One emptied with `-E`
 * has no terminal from 3.8a on, which a program that closed its own keeps; on 3.8 it reads as the
 * run's, and {@link isEmptied} tells once the program has ended.
 */
export function holdsRun(mark: string): string {
  return `#{&&:#{pane_tty},#{m:*ltx_m=*${mark}*,#{pane_start_command}}}`;
}

/**
 * A format that is 1 while a pane's command is `argv`, all of it: a hook of the user's can quote a
 * part in a command of its own. tmux quotes each argument there as {@link quoteCommand} does.
 */
export function holdsCommand(argv: readonly string[]): string {
  const command = quoteCommand(argv).replaceAll(/[#,}]/gu, "#$&");
  return `#{==:#{pane_start_command_list},#{l:${command}}}`;
}

/** The format that is 1 while `pane` is the run's. */
function holding({ holds, mark }: Pick<ProgramPane, "holds" | "mark">): string {
  return holds ?? holdsRun(mark);
}

/**
 * Whether a pane shows no exit and holds no process, though tmux had reported its program's end
 * (`died`) before it was asked. Until then a closed terminal looks the same for a moment.
 */
function isEmptied(died: boolean | undefined, exit: string, pid: string): boolean {
  return died === true && exit === "" && pid === "";
}

/** A respawned pane: how the program in it ended is not known. */
export function paneReplaced(paneId: string): TmuxObjectNotFoundError {
  return new TmuxObjectNotFoundError({
    message: `${paneId}: the pane was respawned and no longer holds the program`,
    obj_id: paneId,
    obj_key: "pane_id",
  });
}

/** A pane that is gone, named as the caller knows it. */
export function paneGone(paneId: string): TmuxObjectNotFoundError {
  return new TmuxObjectNotFoundError({
    message: `${paneId}: the pane is gone`,
    obj_id: paneId,
    obj_key: "pane_id",
  });
}

/** What a complete reply ends with. */
export const END = "libtmux-end";
/**
 * From 3.7 tmux gives a format 100 ms, then leaves out the rest from the next `#{` on, and
 * reports success. So this comes last: it is there only if all before it was expanded.
 */
export const END_FORMAT: string = `#{l:${END}}`;
/** How often a cut reply is asked for before the read fails. */
const READ_TRIES = 3;

/**
 * Read `formats` from a pane that must exist: `display-message` on a gone
 * target expands against nothing and succeeds. The last value keeps its tabs.
 */
export async function readPane(
  runtime: RuntimeContext,
  paneId: string,
  formats: readonly string[],
  options: PinnedCommandOptions = {},
): Promise<string[]> {
  const format = ["#{pane_id}", ...formats, END_FORMAT].join("\t");
  for (let tries = 1; ; tries += 1) {
    // eslint-disable-next-line no-await-in-loop -- only a cut reply is asked for again.
    const lines = await runCommand(
      runtime,
      ["display-message", "-p", "-t", paneId, format],
      options,
    ).catch((error: unknown) => {
      // A server that exited with its last session took the pane with it.
      if (isServerGone(error)) throw paneGone(paneId);
      // A hook of the user's can fail a read that tmux has answered to the end.
      const answer = error instanceof TmuxCommandError ? stdoutAfterFailure(error) : [];
      if (answer.some((line) => line.includes(`\t${END}`))) return answer;
      throw error;
    });
    const reply = lines.join("\n");
    const end = reply.indexOf(`\t${END}`);
    if (end !== -1) {
      const [id, ...values] = reply.slice(0, end).split("\t");
      if (id !== paneId) throw paneGone(paneId);
      const last = Math.max(0, formats.length - 1);
      return [...values.slice(0, last), values.slice(last).join("\t")];
    }
    if (tries === READ_TRIES) {
      throw new TmuxTransportError(`tmux cut short ${String(READ_TRIES)} replies about ${paneId}`, {
        delivery: "replied",
        kind: "protocol",
        subcommand: "display-message",
      });
    }
  }
}

/**
 * How a pane's program ended, with the pane path that names a start failure. tmux shows it as it
 * reaps the program, and `open` is true until the terminal closes: a child can keep writing there.
 */
type PaneExit = ProgramExit & { readonly open: boolean; readonly path: string };

/**
 * How a program's pane stands: running, ended, or respawned by someone.
 * `"ending"` is a pty that closed before tmux had the status.
 */
type PaneState = PaneExit | "ending" | "replaced" | "running";

async function readState(
  pane: ProgramPane,
  options: Pick<PinnedCommandOptions, "signal" | "timeoutMs"> = {},
): Promise<PaneState> {
  const { daemon, died, paneId, runtime } = pane;
  const [held, dead, status = "", signal = "", path = "", pid = ""] = await readPane(
    runtime,
    paneId,
    [
      holding(pane),
      "#{pane_dead}",
      "#{pane_dead_status}",
      "#{pane_dead_signal}",
      "#{pane_path}",
      "#{pane_pid}",
    ],
    { ...options, daemon },
  );
  const open = dead !== "1";
  if (held !== "1" || (open && isEmptied(died, status + signal, pid))) return "replaced";
  if (status === "" && signal === "") return open ? "running" : "ending";
  // The wrapper exits with `$?`, which is 128 plus the number of a signal that ended the
  // program; reported as that signal, as a child process's would be.
  const killedBy = status === "" ? undefined : signalOf(Number(status) - 128);
  if (killedBy !== undefined) return { exitCode: null, open, path, signalCode: killedBy };
  const exitCode = status === "" ? null : Number(status);
  return { exitCode, open, path, signalCode: signalName(signal) };
}

/** Whether tmux has read a run's output to its end, which the wrapper marks with the pane's path. */
function isMarked(mark: string, path: string): boolean {
  return path === mark || path.startsWith(`${mark}:`);
}

/** Whether an exit that tmux shows can be reported: its output was read, or had its time. */
function isSettled(state: ProgramState, { open, path }: Pick<PaneExit, "open" | "path">): boolean {
  if (!open || isMarked(state.mark, path)) return true;
  state.settleBy ??= performance.now() + SETTLE_MS;
  return performance.now() >= state.settleBy;
}

/** Keep the first exit read of a program, and the start failure its pane path names. */
function keepExit(state: ProgramState, exit: PaneExit): void {
  if (state.exit === undefined) state.open = exit.open;
  state.exit ??= { exitCode: exit.exitCode, signalCode: exit.signalCode };
  state.startError ??= startError(state, exit.path);
}

/** The exit a wait or a kill has kept, if any; throws why for a program that never ran. */
function keptExit(state: ProgramState): ProgramExit | undefined {
  if (state.startError !== undefined) throw state.startError;
  return state.exit;
}

/** The name of signal `number` on this platform, if it has one. */
function signalOf(number: number): string | undefined {
  if (number < 1) return undefined;
  return Object.entries(osConstants.signals).find(([, value]) => value === number)?.[0];
}

const START_FAILURES: Readonly<Record<ProgramStartFailure, (program: string) => string>> = {
  "not-executable": (program) => `${program} is not an executable file`,
  "not-found": (program) => `${program} was not found on the program's PATH`,
  "start-directory": () => "the program's startDirectory could not be entered",
};

/** The error for a program the wrapper's mark says never ran, if it did not. */
function startError(state: ProgramState, path: string): ProgramStartError | undefined {
  if (!path.startsWith(`${state.mark}:`)) return undefined;
  const reason = path.slice(state.mark.length + 1);
  if (!Object.hasOwn(START_FAILURES, reason)) return undefined;
  const failure = reason as ProgramStartFailure;
  return new ProgramStartError(START_FAILURES[failure](state.program), failure);
}

/** The error of a wait whose time is up, which says so if tmux had stopped answering. */
function waitTimedOut(
  what: string,
  timeoutMs: number | undefined,
  silence: TmuxTransportError | undefined,
): WaitTimeoutError {
  const after = `after ${String(timeoutMs)}ms`;
  return silence === undefined
    ? new WaitTimeoutError(`${what} was still running ${after}`)
    : new WaitTimeoutError(`${what}: tmux did not say ${after} whether it had ended`, {
        cause: silence,
      });
}

/** The limit on one read of a wait, so that a tmux that stops answering cannot outlast it. */
export function readLimit(
  { timeoutMs }: RuntimeContext,
  deadline: number,
): { readonly timeoutMs?: number } {
  if (deadline === Infinity) return {};
  const left = Math.ceil(Math.max(0, deadline - performance.now())) + LAST_READ_MS;
  return { timeoutMs: Math.min(left, timeoutMs ?? MAX_TIMER_MS, MAX_TIMER_MS) };
}

/** Remember that the pane no longer holds this program, and stop waiting on its old watch. */
function markReplaced(state: ProgramState): void {
  state.replaced = true;
  state.watcher.abort();
}

/** Resolve when the program exits. */
export async function waitProgram(
  state: ProgramState,
  options: ProgramWaitOptions = {},
): Promise<ProgramExit> {
  if (state.replaced) throw paneReplaced(state.paneId);
  const known = keptExit(state);
  if (known !== undefined) return known;
  const { runtime } = state;
  const { signal, timeoutMs } = options;
  requireCount("timeoutMs", timeoutMs, MAX_TIMER_MS);
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const [aborted, stopListening] = onAbort(signal);
  // Once the watcher has settled, waking on it again would spin, so only an abort wakes the wait.
  const wake = new AbortController();
  const gaveUp = new AbortController();
  state.wakes.add(wake);
  void aborted.then(() => {
    wake.abort();
    gaveUp.abort();
  });
  try {
    for (;;) {
      // An abort wakes the loop; a read sent after it would be refused as unsent.
      if (isAborted(signal)) throw cancelled(signal);
      const watched = !state.settled;
      let silence: TmuxTransportError | undefined;
      // An abort also stops a read already in flight.
      const read = {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...readLimit(runtime, deadline),
      };
      // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
      const seen = await readState(state, read).catch((error: unknown) => {
        // A read the abort cut short leaves the program running, as any cancelled wait does.
        if (isAborted(signal)) throw cancelled(signal);
        // A kill keeps the exit it read before it removes the pane.
        if (state.exit !== undefined) return undefined;
        if (isPassing(error) && performance.now() >= deadline) {
          silence = error;
          return undefined;
        }
        // tmux fires no event for a pane removed from outside, so its exit watch would wait on.
        if (error instanceof TmuxObjectNotFoundError) state.watcher.abort();
        throw error;
      });
      const late = performance.now() >= deadline;
      if (typeof seen === "object" && (isSettled(state, seen) || late)) keepExit(state, seen);
      const kept = keptExit(state);
      if (kept !== undefined) return kept;
      if (seen === "replaced") {
        markReplaced(state);
        throw paneReplaced(state.paneId);
      }
      // The exit's event came during the read, which can have answered before it.
      if (watched && state.settled) continue;
      if (late) throw waitTimedOut(`the program in ${state.paneId}`, timeoutMs, silence);
      // A watcher whose tmux client ended early leaves the program running, read each second.
      const near = typeof seen === "object" || (state.settled && state.killing !== undefined);
      // eslint-disable-next-line no-await-in-loop -- sleep until the exit, an abort, or the next read.
      await sleep(
        Math.min(near ? NEAR_POLL_MS : BACKSTOP_MS, Math.max(1, deadline - performance.now())),
        state.settled ? gaveUp.signal : wake.signal,
      );
    }
  } finally {
    state.wakes.delete(wake);
    stopListening();
  }
}

/** The most stderr a run returns unless it asks for another amount. */
export const DEFAULT_STDERR_BYTES: number = 1024 * 1024;
/** Under the longest string either runtime builds, so the text read always fits one. */
export const MAX_STDERR_BYTES: number = 256 * 1024 * 1024;

/**
 * The last `limit` bytes the program wrote to stderr, for a run that kept it apart
 * from the terminal, and whether more came before them.
 */
export async function programStderr(
  state: ProgramState,
  limit: number,
): Promise<{ readonly lostStart: boolean; readonly text: string } | undefined> {
  const path = state.files?.stderr;
  if (path === undefined) return undefined;
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - limit);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    // A cut can land inside a character, whose remaining bytes would read as U+FFFD.
    let from = 0;
    while (start > 0 && from < bytesRead && from < 3 && (buffer[from]! & 0xc0) === 0x80) from += 1;
    return { lostStart: start > 0, text: buffer.toString("utf8", from, bytesRead) };
  } finally {
    await handle.close();
  }
}

/** The pane's rendered text, and whether its start or end may be missing. */
export async function programOutput(state: ProgramState): Promise<ProgramOutput> {
  if (state.replaced) throw paneReplaced(state.paneId);
  const longest = Math.min(state.runtime.timeoutMs ?? Infinity, state.answerMs ?? Infinity);
  const timeoutMs = longest === Infinity ? undefined : longest;
  const deadline = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
  const screen = await readScreen(state, timeoutMs);
  if (screen !== undefined) return screen;

  // tmux can stop mid-format under load. Read the header and screen together
  // again, since the pane can change between captures.
  const remaining = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
  if (remaining !== undefined && remaining <= 0) {
    throw new TmuxTransportError("timed out reading the program screen", {
      delivery: "replied",
      kind: "timeout",
      subcommand: "capture-pane",
    });
  }
  const retry = await readScreen(state, remaining);
  if (retry !== undefined) return retry;
  throw new TmuxTransportError("tmux returned an incomplete program screen twice", {
    delivery: "replied",
    kind: "protocol",
    subcommand: "capture-pane",
  });
}

interface ScreenStatus {
  readonly alternate: string;
  readonly collected: number;
  readonly dead: boolean;
  readonly exit: string;
  readonly first: string;
  readonly height: string;
  readonly held: string;
  readonly path: string;
  readonly pid: string;
}

function parseScreenStatus(
  row: string | undefined,
  paneId: string,
  boundary: string,
): ScreenStatus | undefined {
  if (row === undefined) return undefined;
  const [
    rawCollected = "",
    rawDead = "",
    exit,
    held,
    alternate,
    first,
    height,
    pid,
    path,
    id,
    marker,
  ] = row.split("\t");
  const collected = decodeFormatValue("history_collected", rawCollected);
  const dead = decodeFormatValue("pane_dead", rawDead);
  if (
    id !== paneId ||
    marker !== boundary ||
    exit === undefined ||
    held === undefined ||
    alternate === undefined ||
    first === undefined ||
    height === undefined ||
    pid === undefined ||
    path === undefined ||
    typeof collected !== "number" ||
    collected < 0 ||
    typeof dead !== "boolean"
  ) {
    return undefined;
  }
  return { alternate, collected, dead, exit, first, height, held, path, pid };
}

async function readScreen(
  state: ProgramState,
  timeoutMs: number | undefined,
): Promise<ProgramOutput | undefined> {
  const { daemon, died, mark, paneId, runtime } = state;
  // A program can print a plausible status row when the real one is missing.
  const boundary = randomUUID();
  const status =
    `#{history_collected}\t#{pane_dead}\t#{pane_dead_status}#{pane_dead_signal}\t` +
    `${holdsRun(mark)}\t#{alternate_on}\t#{${HEIGHT_OPTION}}\t#{pane_height}\t#{pane_pid}\t` +
    `#{pane_path}\t#{pane_id}\t#{l:${boundary}}`;
  const [read, ...lines] = await runCommands(
    runtime,
    [
      ["display-message", "-p", "-t", paneId, status],
      ["capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", paneId],
      ["display-message", "-p", "-t", paneId, status],
    ],
    { daemon, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
  ).catch(async (error: unknown) => {
    if (isServerGone(error)) throw paneGone(paneId);
    // A failed capture can mean the pane is gone. A timeout ends the read.
    if (error instanceof TmuxCommandError) await readPane(runtime, paneId, [], { daemon });
    throw error;
  });
  const before = parseScreenStatus(read, paneId, boundary);
  const after = parseScreenStatus(lines.pop(), paneId, boundary);
  if (before === undefined || after === undefined || lines.length === 0) return undefined;
  // A hook between display-message and capture-pane lets another client respawn or empty the pane.
  for (const side of [before, after]) {
    if (side.held !== "1" || (!side.dead && isEmptied(died, side.exit, side.pid))) {
      markReplaced(state);
      throw paneReplaced(paneId);
    }
  }
  if (
    before.dead !== after.dead ||
    before.exit !== after.exit ||
    before.alternate !== after.alternate ||
    before.first !== after.first ||
    before.height !== after.height ||
    before.pid !== after.pid ||
    before.path !== after.path
  ) {
    return undefined;
  }

  // An exit a wait has reported stays one, even if the time its output had was cut short.
  const reported = state.exit !== undefined;
  const ended =
    after.dead ||
    (after.exit !== "" && (reported || isSettled(state, { open: true, path: after.path })));
  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end -= 1;
  // tmux makes a pane lower by deleting the rows below the cursor, and counts none of them.
  const lowered = !(Number(after.height) >= Number(after.first || Infinity));
  return {
    ended,
    // A capture shows the alternate screen in place of the main one's last rows.
    lostEnd: ended && (after.alternate === "1" || lowered || !isMarked(mark, after.path)),
    // Without a history tmux counts nothing that scrolls off, so a loss cannot be ruled out.
    lostStart: !state.history || before.collected > 0 || after.collected > 0,
    text: lines.slice(0, end).join("\n"),
  };
}

/** A format that is 1 once tmux has reaped the pane's process, though the terminal may be open. */
const REAPED = "#{!=:#{pane_dead_status}#{pane_dead_signal},}";
/** A shell test for a process with the pane's pid. After {@link REAPED} it is another program's. */
const HAS_PID = "kill -s 0 #{pane_pid} 2>/dev/null";

/**
 * A shell script for tmux to expand and run, which signals a live run's process group, then each
 * other group on its terminal: `timeout` and a shell's jobs have their own. A group keeps its
 * number from being used again, so once the program has ended a process with its pid is a
 * stranger, and spared. tmux reads the pane as it runs this, and gives no pid once the terminal
 * has closed. It fails for a pane that does not hold the run, and does nothing at all if tmux cut
 * it short: its last word is a format's, like {@link END_FORMAT}, and `if` needs its `fi`.
 */
function signalScript(
  pane: Pick<ProgramPane, "holds" | "mark">,
  signal: "KILL" | "TERM",
  after = "",
): string {
  // `-s NAME` is POSIX's form, and dash takes no other: it refuses `-NAME -- -PID`.
  const each =
    "for g in #{pane_pid} $(ps -t #{pane_tty} -o pgid=); do " +
    `case "$s " in *" $g "*) ;; *) s="$s $g"; kill -s ${signal} -- "-$g" ;; esac; done 2>/dev/null;`;
  const kill = `#{?pane_pid,s=; #{?${REAPED},${HAS_PID} ||,} ${each},}`;
  return `if [ "${holding(pane)}" = 1 ]; then ${kill} ${after} :; else false; #{l:fi}`;
}

/** A shell test that holds once no process is left in the group of a program that has ended. */
function emptyGroupScript(pane: ProgramPane): string {
  const empty = `${HAS_PID} || ! kill -s 0 -- -#{pane_pid} 2>/dev/null`;
  return `if [ "${holding(pane)}" = 1 ]; then ${empty}; else false; #{l:fi}`;
}

/** What tmux prints once it has done what a kill asked for. */
const DONE = "libtmux-done";

/** Whether an error says the pane went with its server, or was not there. */
function isPaneGone(error: unknown): boolean {
  return (
    error instanceof TmuxObjectNotFoundError ||
    error instanceof TmuxServerRestartedError ||
    isServerGone(error)
  );
}

/** Whether tmux may do or answer the same thing if asked again. */
export function isPassing(error: unknown): error is TmuxTransportError {
  return (
    error instanceof TmuxTransportError && (error.kind === "timeout" || error.kind === "protocol")
  );
}

/** The limit on one answer to a kill, so that a server without one is not waited on for ever. */
function answerLimit({ answerMs, runtime }: ProgramPane): { readonly timeoutMs: number } {
  return { timeoutMs: Math.min(answerMs ?? Infinity, runtime.timeoutMs ?? KILL_ANSWER_MS) };
}

/** Whether tmux ran `command` to its `DONE`. A refusal means no; the pane's state says why. */
async function didRun(pane: ProgramPane, command: string[]): Promise<boolean> {
  const limit = { daemon: pane.daemon, ...answerLimit(pane) };
  const lines = await runCommand(pane.runtime, command, limit).catch((error: unknown) => {
    // A hook of the user's can fail a command that tmux did run.
    if (error instanceof TmuxCommandError) return stdoutAfterFailure(error);
    throw error;
  });
  return lines.includes(DONE);
}

/**
 * Repeat `step` until it gives a value, for `KILL_GRACE_MS`; `"gone"` once the pane is. An
 * answer that never came says nothing about the pane, so after that time it is an error.
 */
async function untilSettled<T>(
  { paneId }: ProgramPane,
  step: (last: boolean) => Promise<T | undefined>,
  withinMs = KILL_GRACE_MS,
): Promise<T | "gone"> {
  const deadline = performance.now() + withinMs;
  for (;;) {
    const last = performance.now() >= deadline;
    try {
      // eslint-disable-next-line no-await-in-loop -- each try follows the last one's answer.
      const value = await step(last);
      if (value !== undefined) return value;
    } catch (error) {
      if (isPaneGone(error)) return "gone";
      if (!isPassing(error) || performance.now() >= deadline) throw error;
    }
    if (last) throw new LibTmuxError(`tmux did not end the program in ${paneId}`);
    // eslint-disable-next-line no-await-in-loop -- not yet.
    await delay(RETRY_MS);
  }
}

/** The pane's state for a kill: an exit is `open` only while the program's group has a process. */
async function readGroup(pane: ProgramPane): Promise<PaneState> {
  const seen = await readState(pane, answerLimit(pane));
  if (typeof seen !== "object" || !seen.open) return seen;
  const test = [
    "if-shell",
    "-t",
    pane.paneId,
    emptyGroupScript(pane),
    `display-message -p ${DONE}`,
  ];
  return (await didRun(pane, test)) ? { ...seen, open: false } : seen;
}

/**
 * Wait, once a program has ended by itself, until tmux has written the last of its output to the
 * pipe another client or a hook gave the pane, as removing the pane would cut that short. tmux
 * closes the terminal only then. Ends at `deadline`, at `signal`, or after `PIPE_MS`.
 */
export async function drainPipe(
  state: ProgramState,
  deadline: number,
  signal: AbortLike | undefined,
): Promise<void> {
  // A pane has one pipe, which a stream needs for itself.
  if (!state.open || state.files?.stream !== undefined) return;
  const until = Math.min(deadline, performance.now() + PIPE_MS);
  const { daemon, paneId, runtime } = state;
  const limit = { daemon, ...answerLimit(state) };
  // What the program left behind can hold the terminal as well, and a kill ends that.
  const group = await readGroup(state);
  if (typeof group !== "object" || group.open) return;
  const [aborted, stopListening] = onAbort(signal);
  const wake = new AbortController();
  state.wakes.add(wake);
  void aborted.then(() => wake.abort());
  try {
    for (;;) {
      const { settled } = state;
      // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
      const [dead, pipe] = await readPane(runtime, paneId, ["#{pane_dead}", "#{pane_pipe}"], limit);
      const left = until - performance.now();
      if (dead === "1" || pipe !== "1" || left <= 0 || isAborted(signal)) return;
      // The event of the pane's death wakes this; without its watch the pane is read each second.
      // eslint-disable-next-line no-await-in-loop -- not yet.
      await sleep(Math.min(left, BACKSTOP_MS), settled ? undefined : wake.signal);
    }
  } finally {
    state.wakes.delete(wake);
    stopListening();
  }
}

/** Whether a kill has something left to signal. */
function isLive(seen: PaneState | "gone"): boolean {
  return seen === "running" || (typeof seen === "object" && seen.open);
}

/**
 * End the program in a pane: SIGTERM, then SIGKILL after the grace, back once
 * tmux has reaped it, with the exit it then records. A program ignoring SIGHUP
 * outlives its pane's removal. A pane that was respawned is left alone. If the program
 * has ended and a child of it holds the terminal, the signals are for what its group has left.
 */
export async function stopPane(pane: ProgramPane): Promise<PaneState | "gone"> {
  let seen: PaneState | "gone" = "running";
  for (const signal of ["TERM", "KILL"] as const) {
    const script = signalScript(pane, signal);
    const act = ["if-shell", "-t", pane.paneId, script, `display-message -p ${DONE}`];
    // eslint-disable-next-line no-await-in-loop -- SIGKILL only once SIGTERM did not do.
    const signalled = await untilSettled(
      pane,
      async () => {
        const found = await readGroup(pane);
        if (!isLive(found)) return found;
        // Without an answer tmux may still send the signal, and a program can act on a second one.
        const sent = await didRun(pane, act).catch((error: unknown) => {
          if (isPassing(error) && error.delivery !== "not_started") return true;
          throw error;
        });
        return sent ? found : undefined;
      },
      pane.answerMs,
    );
    if (!isLive(signalled) && signalled !== "ending") return signalled;
    // A program that ended before the kill needs no signal; its status can be a moment behind.
    // eslint-disable-next-line no-await-in-loop -- as above.
    seen = await untilSettled(pane, async (last) => {
      const found = await readGroup(pane);
      return (isLive(found) || found === "ending") && !last ? undefined : found;
    });
    if (!isLive(seen)) return seen;
  }
  return seen;
}

async function endProgram(state: ProgramState): Promise<void> {
  clearInterval(state.lease?.timer);
  try {
    state.watcher.abort();
    await state.exited;
    if (state.replaced) {
      await retireLease(state);
      return;
    }
    // A server that has restarted took the pane with it: each of these is refused there.
    const last = await stopPane(state);
    if (last === "replaced") markReplaced(state);
    // The pane is removed next, so a wait after the kill finds the exit here.
    if (typeof last === "object") keepExit(state, last);
    // What someone respawned the pane with is theirs, and so is the pane.
    if (last !== "gone") {
      if (state.keep || state.replaced) await retireLease(state);
      else await removePane(state);
    }
  } finally {
    if (state.files !== undefined) {
      await rm(state.files.directory, { force: true, recursive: true }).catch(() => undefined);
    }
  }
}

/** A pane left behind outlives its lease: no queued timer may act on what runs there next. */
async function retireLease(state: ProgramState): Promise<void> {
  const { daemon, lease, paneId, runtime } = state;
  if (lease === undefined) return;
  await runCommand(runtime, ["set-option", "-p", "-t", paneId, "@libtmux-lease", "ended"], {
    daemon,
    ...answerLimit(state),
  }).catch(() => undefined);
}

/**
 * The tmux command that removes a run's pane wherever it is now, and nothing else: what is beside
 * it can be another client's, or what a hook of the user's brought there. tmux closes the window
 * with its last pane and the session with its last window. It checks that the pane is the run's
 * and removes it with nothing in between, then does `after`.
 */
function removal(pane: Pick<ProgramPane, "holds" | "mark" | "paneId">, after = ""): string[] {
  const { paneId } = pane;
  const remove = quoteCommand(["kill-pane", "-t", paneId]);
  return ["if-shell", "-F", "-t", paneId, holding(pane), `${remove}${after}`];
}

/** Remove the run's pane, if it still holds the run; see {@link removal}. */
export async function removePane(pane: ProgramPane): Promise<void> {
  const act = removal(pane, ` ; display-message -p ${DONE}`);
  await untilSettled(
    pane,
    async () => {
      if (await didRun(pane, act)) return true;
      // tmux can cut the condition short too, which reads as a pane that is not the run's.
      return (await readState(pane, answerLimit(pane))) === "replaced" ? true : undefined;
    },
    pane.answerMs,
  );
}

/** What names the tmux that this process runs. */
type TmuxBinary = { readonly connection: Pick<RuntimeContext["connection"], "executable"> };

/**
 * A shell command for a job of tmux's, which does a tmux `command` from a client of its own. tmux
 * puts what follows a `-b` job or a timer into the queue of an attached client: it waits there
 * while that client has a prompt, menu or popup open, and is lost with it. The job's parent is
 * the server, whose binary Linux names. `TMUX` has the socket, which can hold a comma itself, and
 * two more fields. This does nothing where the shell finds no tmux.
 */
export function fromOwnClient({ connection }: TmuxBinary, command: readonly string[]): string {
  const binaries = `/proc/$PPID/exe ${literalFormat(shellQuote(connection.executable))}`;
  const args = literalFormat(command.map(shellQuote).join(" "));
  return (
    `for t in ${binaries}; do command -v "$t" && { "$t" -S "\${TMUX%,*,*}" ${args}; break; }; ` +
    "done </dev/null >/dev/null 2>&1;"
  );
}

/**
 * The tmux command that ends a run with no one left to see to it: SIGKILL, and once that is sent,
 * the pane's removal unless `keep`. A hook of the user's can respawn the pane as the program ends,
 * so the removal checks for the run again. Once tmux has read it, it needs no client.
 */
export function endCommand(pane: PaneEnd): string[] {
  const { keep, paneId, runtime } = pane;
  const remove = removal(pane);
  const end = signalScript(pane, "KILL", keep ? "" : fromOwnClient(runtime, remove));
  // A `-t` naming a pane that is gone can read another, whose start command lacks this mark.
  return ["if-shell", "-b", "-t", paneId, end, keep ? "" : quoteCommand(remove)];
}

/** What {@link endCommand} needs to know of a run. */
export type PaneEnd = Pick<ProgramState, "keep" | "mark" | "paneId"> &
  Pick<ProgramPane, "holds"> & { readonly runtime: TmuxBinary };

/**
 * The last try at a program that no caller holds, after `error` and a kill that failed too. tmux
 * runs the command once it gets to it, this process gone or not. Without an answer the program
 * may still run, so the error then names its pane.
 */
export async function endUnheld(pane: PaneEnd & ProgramPane, error: unknown): Promise<unknown> {
  const { daemon, paneId, runtime } = pane;
  const timeoutMs = Math.min(answerLimit(pane).timeoutMs, KILL_GRACE_MS);
  try {
    await runCommand(runtime, endCommand(pane), { daemon, timeoutMs });
  } catch (failure) {
    if (!isPaneGone(failure) && error instanceof LibTmuxError) {
      error.message += `; tmux did not confirm the end of the program in ${paneId}`;
    }
  }
  return error;
}

/** End the program, then remove its pane unless kept, and its files. Every call waits for the same end. */
export function killProgram(state: ProgramState): Promise<void> {
  // Concurrent kills share one end; a kill that failed can be tried again.
  state.killing ??= endProgram(state).catch((error: unknown) => {
    state.killing = undefined;
    throw error;
  });
  return state.killing;
}
