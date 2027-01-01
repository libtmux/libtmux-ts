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
  ProgramStartError,
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxTransportError,
  WaitTimeoutError,
  type ProgramStartFailure,
} from "../../errors.js";
import type { Program } from "../../program.js";
import type { AbortLike, ProgramExit, ProgramOutput, ProgramWaitOptions } from "../../types.js";
import { decodeFormatValue } from "../codec/format_values.js";
import type { RuntimeContext } from "../runtime/context.js";
import { runCommand, runCommands, type PinnedCommandOptions } from "./command.js";
import type { Lease } from "./program_lease.js";

/** The pane's first process: it exits at once and stays, so the pane id exists before the program. */
export const PLACEHOLDER: readonly ["true", "libtmux-program-placeholder"] = [
  "true",
  "libtmux-program-placeholder",
];
/** A killed pane fires no event, so a wait also reads the pane this often. */
export const BACKSTOP_MS = 1000;
/** How often a wait reads the pane during a kill, whose watcher is stopped first. */
const KILL_POLL_MS = 50;
/** How long a killed program gets between SIGTERM and SIGKILL. */
const KILL_GRACE_MS = 2000;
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
  /** Settles when tmux reports the exit, or the waiter is stopped; never rejects. */
  readonly exited: Promise<void>;
  readonly files: RunFiles | undefined;
  /** Whether the pane outlives the program, for a person to read. */
  readonly keep: boolean;
  readonly lease: Lease | undefined;
  /** The OSC 7 path the wrapper writes after the program: tmux read to the end iff it shows. */
  readonly mark: string;
  /** `argv[0]`, for the error a program that never ran raises. */
  readonly program: string;
  exit: ProgramExit | undefined;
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
  void state.exited.then(() => {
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
  signal: AbortLike,
  message = "the wait for the program was cancelled",
  delivery: DeliveryStatus = "replied",
): TmuxTransportError {
  return new TmuxTransportError(message, { cause: signal.reason, delivery, kind: "cancelled" });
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
export type ProgramPane = Pick<ProgramState, "daemon" | "mark" | "paneId" | "runtime">;

/**
 * A format that is 1 while a pane holds the program of the run `mark` names. A respawn keeps
 * the pane's id, but only the run's own start command carries its mark; tmux still has that
 * command once the program has ended, when it names no process. A respawn with no command
 * runs the program's again, which reads as the same run.
 */
function holdsRun(mark: string): string {
  return `#{m:*${mark}*,#{pane_start_command}}`;
}

/**
 * A format that is 1 while `paneId` holds the run's program, or still its placeholder, so the
 * run may remove it. It compares the id because a `-t` naming a pane that is gone reads another.
 * With `##` for `hash`, tmux reads the pane only when the command it is in runs.
 */
export function isRunPane(paneId: string, mark: string, hash: "#" | "##" = "#"): string {
  return (
    `${hash}{&&:${hash}{==:${hash}{pane_id},${paneId}},` +
    `${hash}{m/r:(${PLACEHOLDER[1]}|${mark}),${hash}{pane_start_command}}}`
  );
}

/** A pane someone respawned: how its first program ended is not known. */
function paneReplaced(paneId: string): TmuxObjectNotFoundError {
  return new TmuxObjectNotFoundError({
    message: `${paneId}: the pane was respawned and holds another program`,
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
const END = "libtmux-end";
/**
 * From 3.7 tmux gives a format 100 ms, then leaves out the rest from the next `#{` on, and
 * reports success. So this comes last: it is there only if all before it was expanded.
 */
const END_FORMAT = `#{l:${END}}`;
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
      throw isServerGone(error) ? paneGone(paneId) : error;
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

/** How a pane's program ended, with the pane path that names a start failure. */
type PaneExit = ProgramExit & { readonly path: string };

/**
 * How a program's pane stands: running, ended, or holding what someone respawned it with.
 * `"ending"` is a pty that closed before tmux had the status.
 */
type PaneState = PaneExit | "ending" | "replaced" | "running";

async function readState(
  { daemon, mark, paneId, runtime }: ProgramPane,
  options: Pick<PinnedCommandOptions, "signal"> = {},
): Promise<PaneState> {
  const [held, dead, status = "", signal = "", path = ""] = await readPane(
    runtime,
    paneId,
    [holdsRun(mark), "#{pane_dead}", "#{pane_dead_status}", "#{pane_dead_signal}", "#{pane_path}"],
    { ...options, daemon },
  );
  if (held !== "1") return "replaced";
  if (dead !== "1") return "running";
  if (status === "" && signal === "") return "ending";
  // The wrapper exits with `$?`, which is 128 plus the number of a signal that ended the
  // program; reported as that signal, as a child process's would be.
  const killedBy = status === "" ? undefined : signalOf(Number(status) - 128);
  if (killedBy !== undefined) return { exitCode: null, path, signalCode: killedBy };
  return { exitCode: status === "" ? null : Number(status), path, signalCode: signalName(signal) };
}

/** Keep the first exit read of a program, and the start failure its pane path names. */
function keepExit(state: ProgramState, exit: PaneExit): void {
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

/** Resolve when the program exits. */
export async function waitProgram(
  state: ProgramState,
  options: ProgramWaitOptions = {},
): Promise<ProgramExit> {
  const known = keptExit(state);
  if (known !== undefined) return known;
  const { signal, timeoutMs } = options;
  requireCount("timeoutMs", timeoutMs, MAX_TIMER_MS);
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const [aborted, stopListening] = onAbort(signal);
  // An abort also stops a read already in flight.
  const read = options.signal === undefined ? {} : { signal: options.signal };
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
      // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
      const seen = await readState(state, read).catch((error: unknown) => {
        // A read the abort cut short leaves the program running, as any cancelled wait does.
        if (isAborted(signal)) throw cancelled(signal);
        // A kill keeps the exit it read before it removes the pane.
        if (state.exit !== undefined) return undefined;
        // tmux fires no event for a pane removed from outside, so its exit watch would wait on.
        if (error instanceof TmuxObjectNotFoundError) state.watcher.abort();
        throw error;
      });
      if (typeof seen === "object") keepExit(state, seen);
      const kept = keptExit(state);
      if (kept !== undefined) return kept;
      if (seen === "replaced") {
        state.replaced = true;
        state.watcher.abort();
        throw paneReplaced(state.paneId);
      }
      if (performance.now() >= deadline) {
        throw new WaitTimeoutError(
          `the program in ${state.paneId} was still running after ${String(timeoutMs)}ms`,
        );
      }
      // A watcher whose tmux client ended early leaves the program running, read each second.
      const killing = state.settled && state.killing !== undefined;
      // eslint-disable-next-line no-await-in-loop -- sleep until the exit, an abort, or the next read.
      await sleep(
        Math.min(killing ? KILL_POLL_MS : BACKSTOP_MS, Math.max(1, deadline - performance.now())),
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
  const { timeoutMs } = state.runtime;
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

async function readScreen(
  state: ProgramState,
  timeoutMs: number | undefined,
): Promise<ProgramOutput | undefined> {
  const { daemon, mark, paneId, runtime } = state;
  const historyCollectedField = "history_collected";
  // A program can print a plausible status row when the real one is missing.
  const boundary = randomUUID();
  const [read = "", ...lines] = await runCommands(
    runtime,
    [
      [
        "display-message",
        "-p",
        "-t",
        paneId,
        `#{${historyCollectedField}}\t#{pane_dead}\t${holdsRun(mark)}\t#{pane_path}\t#{pane_id}\t#{l:${boundary}}`,
      ],
      ["capture-pane", "-p", "-J", "-S", "-", "-E", "-", "-t", paneId],
      ["display-message", "-p", "-t", paneId, boundary],
    ],
    { daemon, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
  ).catch(async (error: unknown) => {
    if (isServerGone(error)) throw paneGone(paneId);
    // A failed capture can mean the pane is gone. A timeout ends the read.
    if (error instanceof TmuxCommandError) await readPane(runtime, paneId, [], { daemon });
    throw error;
  });
  const footer = lines.pop();
  const [rawCollected = "", dead = "", held, path, id, header] = read.split("\t");
  const collected = decodeFormatValue(historyCollectedField, rawCollected);
  const ended = decodeFormatValue("pane_dead", dead);
  if (
    id !== paneId ||
    header !== boundary ||
    path === undefined ||
    typeof collected !== "number" ||
    collected < 0 ||
    typeof ended !== "boolean" ||
    footer !== boundary ||
    lines.length === 0
  )
    return undefined;
  if (held !== "1") throw paneReplaced(paneId);

  let end = lines.length;
  while (end > 0 && lines[end - 1] === "") end -= 1;
  return {
    ended,
    lostEnd: ended && path !== mark && !path.startsWith(`${mark}:`),
    lostStart: collected > 0,
    text: lines.slice(0, end).join("\n"),
  };
}

/**
 * Signal a live program's process group on the tmux server's machine. tmux reads the
 * pane as it runs this, so a dead pane's reused pid is spared, and so is another pane's
 * program: a `-t` naming a pane that is gone reads another, which lacks the run's mark.
 */
async function signalPane(
  { daemon, mark, paneId, runtime }: ProgramPane,
  signal: "KILL" | "TERM",
): Promise<void> {
  // `-s NAME` is POSIX's form, and dash takes no other: it refuses `-NAME -- -PID`.
  await runCommand(
    runtime,
    [
      "run-shell",
      "-t",
      paneId,
      `#{?${holdsRun(mark)},#{?pane_dead,:,kill -s ${signal} -- -#{pane_pid} 2>/dev/null},:}; :`,
    ],
    { daemon },
  ).catch(() => undefined);
}

/**
 * How the pane stands once tmux has reaped its program, which it is given `ms` to do;
 * `"gone"` for a pane that vanished, which counts as ended.
 */
async function reaped(pane: ProgramPane, ms: number): Promise<PaneState | "gone"> {
  const deadline = performance.now() + ms;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- read until it is gone.
    const seen = await readState(pane).catch(() => "gone" as const);
    if ((seen !== "running" && seen !== "ending") || performance.now() >= deadline) return seen;
    // eslint-disable-next-line no-await-in-loop -- not yet.
    await delay(50);
  }
}

/**
 * End the program in a pane: SIGTERM, then SIGKILL after the grace, back once
 * tmux has reaped it, with the exit it then records. A program ignoring SIGHUP
 * outlives its pane's removal. A pane that holds another program is left alone.
 */
export async function stopPane(pane: ProgramPane): Promise<PaneState | "gone"> {
  let seen = await readState(pane).catch(() => "gone" as const);
  // A program that ended before the kill needs no signal; its status can be a moment behind.
  if (seen === "ending") seen = await reaped(pane, KILL_GRACE_MS);
  if (seen !== "running") return seen;
  await signalPane(pane, "TERM");
  seen = await reaped(pane, KILL_GRACE_MS);
  if (seen !== "running") return seen;
  await signalPane(pane, "KILL");
  return reaped(pane, KILL_GRACE_MS);
}

async function endProgram(state: ProgramState): Promise<void> {
  clearInterval(state.lease?.timer);
  try {
    state.watcher.abort();
    await state.exited;
    // A server that has restarted took the pane with it: each of these is refused there.
    const last = await stopPane(state);
    // The pane is removed next, so a wait after the kill finds the exit here.
    if (typeof last === "object") keepExit(state, last);
    // What someone respawned the pane with is theirs, and so is the pane.
    const left = state.keep || last === "replaced";
    if (!left) await removePane(state);
    // A pane left behind outlives its lease: retire the token, so no queued timer acts on it.
    else if (state.lease !== undefined) {
      await runCommand(
        state.runtime,
        ["set-option", "-p", "-t", state.paneId, "@libtmux-lease", "ended"],
        { daemon: state.daemon },
      ).catch(() => undefined);
    }
  } finally {
    if (state.files !== undefined) {
      await rm(state.files.directory, { force: true, recursive: true }).catch(() => undefined);
    }
  }
}

/**
 * Remove a program's pane wherever it is now. tmux closes the window with its last pane and
 * the session with its last window, so what anyone else put in them stays. An error stands
 * only while the pane still exists.
 */
export async function removePane(pane: ProgramPane): Promise<void> {
  const { daemon, mark, paneId, runtime } = pane;
  try {
    await runCommand(
      runtime,
      ["if-shell", "-F", "-t", paneId, isRunPane(paneId, mark), `kill-pane -t '${paneId}'`],
      { daemon },
    );
  } catch (error) {
    const exists = await readPane(runtime, paneId, [], { daemon }).then(
      () => true,
      () => false,
    );
    if (exists) throw error;
  }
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
