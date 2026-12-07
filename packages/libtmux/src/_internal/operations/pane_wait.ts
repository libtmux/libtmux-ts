// Waiting on any pane through tmux's own events: its program's exit, a shell command's end, or text.
import { randomUUID } from "node:crypto";
import type { PaneId } from "../../common.js";
import {
  LibTmuxError,
  PaneCaptureWaitError,
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
  VersionTooLowError,
  WaitTimeoutError,
} from "../../errors.js";
import type { Pane } from "../../pane.js";
import type {
  CommandWaitOptions,
  PaneCaptureObservation,
  PaneCapturePredicate,
  PaneCaptureWaitOptions,
  PaneStability,
  PaneStabilityMetric,
  PaneStabilityOptions,
  PaneStabilitySample,
  ProgramExit,
  ProgramWaitOptions,
  TmuxEventStream,
} from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import {
  logicalRefForHandle,
  originGraphForHandle,
  runtimeForHandle,
} from "../runtime/live_handle.js";
import { parseTmuxVersion } from "../runtime/tmux_version.js";
import { capabilitySince, hasCapability } from "../support/capabilities.js";
import { timerDuration } from "../timing.js";
import { isServerGone, runCommand, runCommands, type PinnedCommandOptions } from "./command.js";
import { capturePane, samplePaneScreen, sendKeys } from "./pane_io.js";
import {
  BACKSTOP_MS,
  cancelled,
  type DaemonCommandOption,
  drainChannel,
  isAborted,
  paneGone,
  MAX_TIMER_MS,
  readPane,
  requireCount,
  signalName,
  sleep,
} from "./program.js";

/** How long arming waits for tmux to register the waiter. */
const ARM_MS = 10_000;
/** How long a pane found gone may take to deliver the event its closing fired. */
const DELIVERY_MS = 1000;
/** The least time between two reads of a busy pane's screen. */
const TEXT_ROUND_MS = 50;
/** How often to read the screen on tmux without pane activity events. */
const TEXT_POLL_MS = 100;

type Payload = ReadonlyMap<string, string>;

interface ArmedPaneWait {
  readonly fired: Promise<Payload | undefined>;
}

/**
 * The last of the payloads a `wait-for -E -v` client printed, one per event it
 * checked, each with sorted keys: a key not after the one before starts the next.
 * tmux prints values raw, so only a session name holding a newline could split one.
 */
export function lastPayload(lines: readonly string[]): Payload {
  let block = new Map<string, string>();
  let previous = "";
  for (const line of lines) {
    const at = line.indexOf("=");
    if (at < 1) continue;
    const key = line.slice(0, at);
    if (key <= previous) block = new Map();
    block.set(key, line.slice(at + 1));
    previous = key;
  }
  return block;
}

async function requirePaneWait(runtime: RuntimeContext): Promise<void> {
  const { tmuxVersion } = await runtime.capabilities.bind();
  if (hasCapability("pane-wait", tmuxVersion)) return;
  throw new VersionTooLowError({
    criteriaName: "pane wait",
    delivery: "not_started",
    remedy: "Upgrade tmux to 3.8 or newer and restart the server",
    serverVersion: tmuxVersion.raw,
    since: capabilitySince("pane-wait").raw,
  });
}

/**
 * Register a waiter for `event` and return once tmux has it: one list signals a
 * channel, then waits. `fired` is wrapped, since awaiting it would await the event.
 */
async function arm(
  runtime: RuntimeContext,
  paneId: string,
  event: string,
  stop: AbortSignal,
  options: DaemonCommandOption = {},
): Promise<ArmedPaneWait> {
  const armed = `libtmux-wait-${randomUUID()}`;
  let failure: unknown;
  const fired = runCommands(
    runtime,
    [
      ["wait-for", "-S", armed],
      ["wait-for", "-E", "-v", "-F", `#{==:#{pane},${paneId}}`, event],
    ],
    { ...options, signal: stop, timeoutMs: null },
  ).then(lastPayload, (error: unknown) => {
    failure = error;
    return undefined;
  });
  // The arming wait stops only once the list can no longer signal, which a
  // failed list cannot: a waiter stopped first would leave the channel woken.
  const giveUp = new AbortController();
  void fired.then(() => {
    if (failure !== undefined) giveUp.abort();
  });
  try {
    await runCommand(runtime, ["wait-for", armed], {
      ...options,
      signal: giveUp.signal,
      timeoutMs: ARM_MS,
    });
  } catch (error) {
    // A server that exited with the pane, its last, took the pane with it.
    if (failure !== undefined && !stop.aborted) {
      throw isServerGone(failure) ? paneGone(paneId) : failure;
    }
    if (!stop.aborted) throw isServerGone(error) ? paneGone(paneId) : error;
    // Cancelled: a list that signalled left the channel woken, which one more wait consumes.
    drainChannel(runtime, armed, options);
  }
  return { fired };
}

/** How a pane's program ended, from a `pane-exited` or `pane-died` payload. */
function exitOf(payload: Payload): ProgramExit | undefined {
  const status = payload.get("exit_status");
  const signal = payload.get("exit_signal");
  if (status === undefined && signal === undefined) return undefined;
  return {
    exitCode: status === undefined ? null : Number(status),
    signalCode: signal === undefined ? null : signalName(signal),
  };
}

/** The pane's exit, if it is a dead one tmux kept; undefined while it runs. */
async function deadExit(runtime: RuntimeContext, paneId: string): Promise<ProgramExit | undefined> {
  const [dead, status = "", signal = ""] = await readPane(runtime, paneId, [
    "#{pane_dead}",
    "#{pane_dead_status}",
    "#{pane_dead_signal}",
  ]);
  if (dead !== "1" || (status === "" && signal === "")) return undefined;
  return { exitCode: status === "" ? null : Number(status), signalCode: signalName(signal) };
}

/** What a pane wait listens for and how it reads its answer. */
interface PaneWait<T> {
  readonly events: readonly string[];
  /** The answer a payload carries, if any. */
  readonly decide: (payload: Payload) => T | undefined;
  /** Read the pane for an answer the events may have come before. */
  readonly check: () => Promise<T | undefined>;
  /** Run once the waiters are armed. */
  readonly act?: () => Promise<void>;
  /** What a timeout says was still awaited, and the likely reason. */
  readonly awaited: string;
}

/**
 * Arm waiters for `wait.events`, run `wait.act`, then resolve with the first
 * payload `wait.decide` accepts, or what `wait.check` reads from the pane.
 */
async function waitOnPane<T>(
  runtime: RuntimeContext,
  paneId: string,
  options: ProgramWaitOptions,
  wait: PaneWait<T>,
): Promise<T> {
  const { signal, timeoutMs } = options;
  requireCount("timeoutMs", timeoutMs, MAX_TIMER_MS);
  if (isAborted(signal)) throw cancelled(signal);
  await requirePaneWait(runtime);
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const waiters = await Promise.all(
      wait.events.map((event) => arm(runtime, paneId, event, stop.signal)),
    );
    if (isAborted(signal)) throw cancelled(signal);
    let found: T | undefined;
    const wake = new AbortController();
    stop.signal.addEventListener("abort", () => wake.abort(), { once: true });
    for (const { fired } of waiters) {
      void fired.then((payload) => {
        const value = payload === undefined ? undefined : wait.decide(payload);
        if (value !== undefined && found === undefined) {
          found = value;
          wake.abort();
        }
      });
    }
    // An end before the waiters armed shows in the pane, which every read checks.
    await wait.act?.();
    for (;;) {
      if (found !== undefined) return found;
      let seen: T | undefined;
      try {
        // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
        seen = await wait.check();
      } catch (error) {
        if (!(error instanceof TmuxObjectNotFoundError)) throw error;
        // A pane that closed fired its event as it went; the payload may still be on its way.
        // An answer ends the grace at once, as does every waiter having had its say.
        const delivered = new AbortController();
        const answered = (): void => delivered.abort();
        wake.signal.addEventListener("abort", answered, { once: true });
        if (wake.signal.aborted) answered();
        // eslint-disable-next-line no-await-in-loop -- once, on the way out.
        await Promise.race([
          Promise.all(waiters.map(({ fired }) => fired)).finally(answered),
          sleep(DELIVERY_MS, delivered.signal),
        ]);
        wake.signal.removeEventListener("abort", answered);
        if (found !== undefined) return found;
        throw error;
      }
      if (seen !== undefined) return seen;
      if (found !== undefined) return found;
      if (isAborted(signal)) throw cancelled(signal);
      if (performance.now() >= deadline) {
        throw new WaitTimeoutError(`${paneId}: after ${String(timeoutMs)}ms, ${wait.awaited}`);
      }
      // eslint-disable-next-line no-await-in-loop -- sleep until an event, an abort, or the next read.
      await sleep(Math.min(BACKSTOP_MS, Math.max(1, deadline - performance.now())), wake.signal);
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    stop.abort();
  }
}

/** Resolve with how the pane's program ended: `pane-exited` for a pane that closes, `pane-died` for one kept. */
export async function waitForPaneExit(
  runtime: RuntimeContext,
  paneId: string,
  options: ProgramWaitOptions = {},
): Promise<ProgramExit> {
  return waitOnPane(runtime, paneId, options, {
    awaited: "its program was still running",
    check: () => deadExit(runtime, paneId),
    decide: exitOf,
    events: ["pane-exited", "pane-died"],
  });
}

/** Resolve with the status of the next command the pane's shell marks as finished with OSC 133. */
export async function waitForPaneCommand(
  runtime: RuntimeContext,
  paneId: string,
  options: CommandWaitOptions = {},
): Promise<number> {
  return waitOnPane(runtime, paneId, options, {
    act: async () => {
      if (options.send !== undefined) {
        await sendKeys(runtime, paneId, options.send, { literal: true });
      }
    },
    awaited:
      "no command had finished; only a shell that marks each command's end with OSC 133 D " +
      "reports one",
    check: async () => {
      // A gone pane fails the read; a dead one will finish no command.
      const [dead] = await readPane(runtime, paneId, ["#{pane_dead}"]);
      if (dead === "1") throw new LibTmuxError(`${paneId} has exited; no command will finish`);
      return undefined;
    },
    decide: (payload) => {
      const status = Number(payload.get("command_status") ?? Number.NaN);
      return Number.isSafeInteger(status) ? status : undefined;
    },
    events: ["pane-command-finished"],
  });
}

/**
 * Resolve with the first line of the pane's screen that `pattern` matches.
 * On tmux 3.8 and newer, a waiter armed before the read wakes on pane output.
 */
export async function waitForPaneText(
  runtime: RuntimeContext,
  paneId: string,
  pattern: string | RegExp,
  options: ProgramWaitOptions & DaemonCommandOption = {},
): Promise<string> {
  const { daemon, signal, timeoutMs } = options;
  requireCount("timeoutMs", timeoutMs, MAX_TIMER_MS);
  if (signal?.aborted === true) throw cancelled(signal);
  const matches =
    typeof pattern === "string"
      ? (line: string): boolean => line.includes(pattern)
      : (line: string): boolean => {
          pattern.lastIndex = 0;
          return pattern.test(line);
        };
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const stop = new AbortController();
  const epoch = runtime.daemonEpoch;
  const invocation = { daemon, signal: stop.signal };
  const expired =
    timeoutMs === undefined
      ? undefined
      : new WaitTimeoutError(
          `${paneId}: after ${String(timeoutMs)}ms, no line matched ${String(pattern)}`,
        );
  const timer =
    timeoutMs === undefined ? undefined : setTimeout(() => stop.abort(expired), timeoutMs);
  const onAbort = (): void => {
    if (signal !== undefined) stop.abort(cancelled(signal));
  };
  const checkDeadline = (): void => {
    if (performance.now() >= deadline) stop.abort(expired);
    stop.signal.throwIfAborted();
  };
  const checkDaemon = (): void => {
    if (runtime.daemonEpoch !== epoch) {
      throw new TmuxServerRestartedError(`${paneId}: tmux restarted during the text wait`);
    }
  };
  let fired: Promise<Payload | undefined> | undefined;
  let wake = stop.signal;
  signal?.addEventListener("abort", onAbort, { once: true });
  if (isAborted(signal)) onAbort();
  try {
    const { tmuxVersion } = await runtime.capabilities.bind(stop.signal);
    const wakeOnActivity = hasCapability("pane-wait", tmuxVersion);
    for (;;) {
      checkDeadline();
      checkDaemon();
      if (wakeOnActivity && fired === undefined) {
        // eslint-disable-next-line no-await-in-loop -- armed before the read it follows.
        ({ fired } = await arm(runtime, paneId, "pane-activity", stop.signal, { daemon }));
        const woken = new AbortController();
        wake = AbortSignal.any([stop.signal, woken.signal]);
        void fired.then(() => woken.abort());
      }
      checkDeadline();
      checkDaemon();
      // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
      const [dead = "", ...screen] = await runCommands(
        runtime,
        [
          ["display-message", "-p", "-t", paneId, "#{pane_dead}"],
          ["capture-pane", "-p", "-J", "-t", paneId],
        ],
        invocation,
      ).catch(async (error: unknown) => {
        if (error instanceof TmuxCommandError && !stop.signal.aborted) {
          await readPane(runtime, paneId, [], invocation);
        }
        throw error;
      });
      checkDeadline();
      checkDaemon();
      const found = screen.find(matches);
      if (found !== undefined) return found;
      if (dead === "1") throw new LibTmuxError(`${paneId} has exited; its screen will not change`);
      // eslint-disable-next-line no-await-in-loop -- sleep until output, an abort, or the next read.
      await sleep(
        Math.min(
          wakeOnActivity ? BACKSTOP_MS : TEXT_POLL_MS,
          Math.max(1, deadline - performance.now()),
        ),
        wake,
      );
      checkDeadline();
      if (wake.aborted) {
        // That waiter is spent; the next round arms another before reading.
        fired = undefined;
        // eslint-disable-next-line no-await-in-loop -- a busy pane is read at most this often.
        await sleep(TEXT_ROUND_MS, stop.signal);
      }
    }
  } catch (error) {
    checkDeadline();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    stop.abort();
    await fired;
  }
}

interface StabilityRead {
  readonly completedMonotonicMs: number;
  readonly height: number;
  readonly lines: readonly string[];
  readonly process: string;
  readonly startedMonotonicMs: number;
  readonly width: number;
}

/** Accumulate a span only while adjacent reads agree and remain on schedule. */
export class SampledStability {
  readonly #metric: PaneStabilityMetric;
  readonly #pollIntervalMs: number;
  #previous: StabilityRead | undefined;
  #since = 0;

  constructor(metric: PaneStabilityMetric, pollIntervalMs: number) {
    this.#metric = metric;
    this.#pollIntervalMs = pollIntervalMs;
  }

  reset(): void {
    this.#previous = undefined;
  }

  observe(sample: StabilityRead): number {
    const maxGapMs = this.#pollIntervalMs * 2;
    if (sample.completedMonotonicMs - sample.startedMonotonicMs > maxGapMs) {
      this.reset();
      return 0;
    }
    const previous = this.#previous;
    this.#previous = sample;
    if (
      previous === undefined ||
      sample.startedMonotonicMs - previous.completedMonotonicMs > maxGapMs ||
      previous.process !== sample.process ||
      (this.#metric === "visible-text-and-geometry" &&
        (previous.width !== sample.width || previous.height !== sample.height)) ||
      previous.lines.length !== sample.lines.length ||
      previous.lines.some((line, index) => line !== sample.lines[index])
    ) {
      this.#since = sample.completedMonotonicMs;
      return 0;
    }
    return sample.startedMonotonicMs - this.#since;
  }
}

/** Wait for agreeing samples with the pane's daemon pinned for the entire observation. */
export async function waitForPaneStability(
  pane: Pane,
  options: PaneStabilityOptions,
): Promise<PaneStability> {
  const { metric, signal } = options;
  if (metric !== "visible-text" && metric !== "visible-text-and-geometry") {
    throw new TypeError("metric must be visible-text or visible-text-and-geometry");
  }
  const stableForMs = timerDuration("stableForMs", options.stableForMs);
  const timeoutMs = timerDuration("timeoutMs", options.timeoutMs ?? 30_000);
  const pollIntervalMs = timerDuration("pollIntervalMs", options.pollIntervalMs ?? 100);
  if (signal?.aborted === true)
    throw cancelled(signal, "pane stability wait cancelled", "not_started");
  const runtime = runtimeForHandle(pane);
  const { daemon, tmuxVersion } = originGraphForHandle(pane).capture;
  const target = logicalRefForHandle(pane);
  if (target.kind !== "pane") throw new TypeError("stability requires a pane handle");
  const stop = new AbortController();
  const deadline = performance.now() + timeoutMs;
  const expired = new WaitTimeoutError(
    `${target.id}: visible samples did not stabilize within ${String(timeoutMs)} ms`,
  );
  const timer = setTimeout(() => stop.abort(expired), timeoutMs);
  const onAbort = (): void => {
    if (signal !== undefined) stop.abort(cancelled(signal, "pane stability wait cancelled"));
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  let events: TmuxEventStream | undefined;
  let observing: Promise<void> | undefined;
  let wake: AbortController | undefined;
  let dirty = false;
  let lost = 0;
  let reportedLoss = 0;
  const stability = new SampledStability(metric, pollIntervalMs);
  const wakeRead = (): void => {
    dirty = true;
    wake?.abort();
  };
  const canWatch =
    runtime.engine === undefined &&
    tmuxVersion !== undefined &&
    hasCapability("control-mode", parseTmuxVersion(tmuxVersion));
  let watchedSession: string | undefined;
  let observationError: unknown;
  const stopWatching = async (): Promise<void> => {
    const source = events;
    events = undefined;
    await source?.close();
    await observing;
  };
  const watchSession = (sessionId: string): void => {
    watchedSession = sessionId;
    observationError = undefined;
    events = pane.server.watch({
      bufferSize: 64,
      reconnect: { attempts: 2 },
      signal: stop.signal,
      target: sessionId,
    });
    const source = events;
    observing = (async () => {
      for await (const event of source) {
        const paneEvent = "paneId" in event && event.paneId === target.id;
        if (
          event.kind === "reconnecting" ||
          event.kind === "reconnected" ||
          (paneEvent && (event.kind === "pause" || event.kind === "continue"))
        ) {
          lost += 1;
          wakeRead();
        } else if (paneEvent && event.kind === "output") {
          wakeRead();
        }
      }
      if (events === source && !stop.signal.aborted) {
        observationError = new LibTmuxError(`${target.id}: observation ended`);
        wakeRead();
      }
    })().catch((error: unknown) => {
      if (events === source) {
        observationError = error;
        wakeRead();
      }
    });
  };
  try {
    while (!stop.signal.aborted) {
      const continuity = lost + (events?.dropped ?? 0);
      if (continuity !== reportedLoss) stability.reset();
      reportedLoss = continuity;
      dirty = false;
      const startedMonotonicMs = performance.now();
      // eslint-disable-next-line no-await-in-loop -- Keep at most one sample in flight.
      const screen = await samplePaneScreen(runtime, target.id, { daemon, signal: stop.signal });
      const completedMonotonicMs = performance.now();
      if (completedMonotonicMs >= deadline) stop.abort(expired);
      if (stop.signal.aborted) break;
      const { process, sessionId, ...geometryAndLines } = screen;
      if (canWatch && watchedSession !== sessionId) {
        // A pane can outlive the session it was captured in. Its current placement
        // is part of the same guarded read as its screen.
        // eslint-disable-next-line no-await-in-loop -- Retire the previous session attachment.
        await stopWatching();
        stability.reset();
        watchSession(sessionId);
        try {
          // eslint-disable-next-line no-await-in-loop -- The first counted sample must follow attach.
          await events?.ready();
        } catch (error) {
          observationError = error;
        }
        continue;
      }
      if (observationError !== undefined) throw observationError;
      if (events) {
        try {
          // eslint-disable-next-line no-await-in-loop -- A reconnect may span a sample.
          await events.ready();
        } catch (error) {
          // Read placement once more before attributing a failed attach to this pane.
          observationError = error;
          continue;
        }
      }
      const observation = Object.freeze<PaneStabilitySample>({
        ...geometryAndLines,
        target,
        startedMonotonicMs,
        completedMonotonicMs,
      });
      if (continuity === lost + (events?.dropped ?? 0)) {
        const observedStableMs = stability.observe({ ...observation, process });
        if (observedStableMs >= stableForMs) {
          return Object.freeze<PaneStability>({ metric, observation, observedStableMs });
        }
      }
      wake = new AbortController();
      const cancelSleep = (): void => wake?.abort();
      stop.signal.addEventListener("abort", cancelSleep, { once: true });
      try {
        // eslint-disable-next-line no-await-in-loop -- An output hint only wakes this read.
        if (!dirty) await sleep(pollIntervalMs, wake.signal);
      } finally {
        stop.signal.removeEventListener("abort", cancelSleep);
        wake = undefined;
      }
      const throttle = Math.min(25, pollIntervalMs) - (performance.now() - completedMonotonicMs);
      // eslint-disable-next-line no-await-in-loop -- Bound the read rate on a busy pane.
      if (throttle > 1) await sleep(throttle, stop.signal);
    }
    throw stop.signal.reason;
  } catch (error) {
    throw stop.signal.aborted ? stop.signal.reason : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    stop.abort();
    await stopWatching();
  }
}

/** Poll the current screen with one deadline for every read and sleep. */
export async function waitForPaneCapture(
  runtime: RuntimeContext,
  paneId: PaneId,
  predicate: PaneCapturePredicate,
  options: PaneCaptureWaitOptions & Pick<PinnedCommandOptions, "daemon"> = {},
): Promise<PaneCaptureObservation> {
  const { present, absent } = predicate;
  const text = present ?? absent;
  if (
    (present === undefined) === (absent === undefined) ||
    typeof text !== "string" ||
    text.length === 0
  ) {
    throw new TypeError("specify one nonempty literal in present or absent");
  }

  const timeoutMs = timerDuration("timeoutMs", options.timeoutMs ?? 30_000);
  const pollIntervalMs = timerDuration("pollIntervalMs", options.pollIntervalMs ?? 100);
  const capture = Object.freeze({ ...options.capture });
  const { daemon, signal } = options;
  const epoch = runtime.daemonEpoch;
  const checkDaemon = (): void => {
    if (runtime.daemonEpoch !== epoch) {
      throw new TmuxServerRestartedError(`${paneId}: tmux restarted during the capture wait`);
    }
  };
  const stop = new AbortController();
  const pinned = { daemon, signal: stop.signal };
  const deadline = performance.now() + timeoutMs;
  const expired = new WaitTimeoutError(`${paneId}: no capture matched within ${timeoutMs} ms`);
  const timer = setTimeout(() => stop.abort(expired), timeoutMs);
  const onAbort = (): void => stop.abort(cancelled(signal!, "pane capture wait cancelled"));
  let lastObservation: PaneCaptureObservation | undefined;
  if (signal?.aborted === true) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (!stop.signal.aborted) {
      checkDaemon();
      const startedAt = Date.now();
      // eslint-disable-next-line no-await-in-loop -- each read follows the previous sample.
      const lines = await capturePane(runtime, paneId, { ...capture, ...pinned }).catch(
        async (error: unknown) => {
          if (error instanceof TmuxCommandError && !stop.signal.aborted) {
            await readPane(runtime, paneId, [], pinned);
          }
          throw error;
        },
      );
      lastObservation = Object.freeze<PaneCaptureObservation>({
        capture,
        lines: Object.freeze(lines),
        observedAt: Date.now(),
        paneId,
        startedAt,
      });
      checkDaemon();
      if (performance.now() >= deadline) stop.abort(expired);
      if (stop.signal.aborted) break;
      if (lines.some((line) => line.includes(text)) === (present !== undefined)) {
        return lastObservation;
      }
      // eslint-disable-next-line no-await-in-loop -- delay after each sample.
      await sleep(pollIntervalMs, stop.signal);
    }
    throw stop.signal.reason;
  } catch (error) {
    const cause: unknown = stop.signal.aborted ? stop.signal.reason : error;
    throw new PaneCaptureWaitError(`${paneId}: pane capture wait failed`, cause, lastObservation);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
