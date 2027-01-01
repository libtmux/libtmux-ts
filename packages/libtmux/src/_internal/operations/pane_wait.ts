// Waiting on any pane through tmux's own events: its program's exit, a shell command's end, or text.
import type { PaneId } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import {
  isServerGone,
  LibTmuxError,
  PaneCaptureWaitError,
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
  TmuxTransportError,
  WaitTimeoutError,
} from "../../errors.js";
import type { Pane } from "../../pane.js";
import type {
  AbortLike,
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
import { hasCapability } from "../support/capabilities.js";
import { timerDuration } from "../timing.js";
import { runCommands, type PinnedCommandOptions } from "./command.js";
import { armNativeEvent, eventFields, isUnlocked, requireEventCapability } from "./events.js";
import { capturePane, samplePaneScreen, sendKeys } from "./pane_io.js";
import {
  BACKSTOP_MS,
  cancelled,
  type DaemonCommandOption,
  isAborted,
  isPassing,
  LAST_READ_MS,
  MAX_TIMER_MS,
  paneGone,
  paneReplaced,
  readLimit,
  readPane,
  requireCount,
  SETTLE_MS,
  signalName,
  sleep,
} from "./program.js";

/** How long a pane found gone may take to deliver the event its closing fired. */
const DELIVERY_MS = 1000;
/** The least time between two reads of a busy pane's screen. */
const TEXT_ROUND_MS = 50;
/** How often to read the screen on tmux without pane activity events. */
const TEXT_POLL_MS = 100;

type Payload = ReadonlyMap<string, string>;
/** A pane's exit is its own capability; every other pane event is a native event. */
type PaneWaitCapability = "native-events" | "pane-exit-event";

function requirePaneWait(
  runtime: RuntimeContext,
  id: PaneWaitCapability,
  signal?: AbortLike,
): Promise<DaemonGuard> {
  return requireEventCapability(runtime, id, "pane wait", signal);
}

/** An event a waiter got, and whether none of those it shares an {@link Order} with came before. */
interface Fired {
  readonly first: boolean;
  readonly payload: Payload;
}

/** What an armed waiter gives: its event, or undefined if it ended without one. */
interface Waiter {
  readonly fired: Promise<Fired | undefined>;
}

/**
 * Tells which of several events tmux handled first: each waiter unlocks `lock` once it has its
 * event, and only the first finds it locked. tmux runs what follows two events of one pass of its
 * loop in the order the clients came, so the one that can lead to the other is armed first.
 */
interface Order {
  /** Held by the waiter that was armed first. */
  lock?: string | undefined;
  /** Whether that waiter ended without an event, which gives up the lock too. */
  lost?: boolean;
}

/** Arm a native event filtered to this pane. Pane waits also check current state. */
async function arm(
  runtime: RuntimeContext,
  daemon: DaemonGuard,
  paneId: string,
  event: string,
  signal: AbortSignal,
  order?: Order,
): Promise<Waiter> {
  const options = { filter: `#{==:#{pane},${paneId}}`, signal };
  const holds = order !== undefined && order.lock === undefined;
  const after = order?.lock === undefined ? undefined : ["wait-for", "-U", order.lock];
  const fired = (lines: readonly string[], first: boolean): Fired | undefined => {
    const payload = eventFields(event, lines);
    return payload === undefined ? undefined : { first, payload };
  };
  try {
    const armed = await armNativeEvent(runtime, daemon, event, options, holds, after);
    if (holds) order.lock = armed.lock;
    return {
      fired: armed.lines.then(
        (reply) => fired(reply, true),
        (error: unknown) => {
          if (order?.lock === undefined) return undefined;
          const failure = holds && error instanceof LibTmuxError ? error.cause : error;
          const passed =
            failure instanceof TmuxCommandError && isUnlocked(failure.stderr, order.lock);
          const late = passed ? fired(failure.stdout, !holds && order.lost === true) : undefined;
          if (holds && late === undefined) order.lost = true;
          return late;
        },
      ),
    };
  } catch (error) {
    if (signal.aborted) return { fired: Promise.resolve(undefined) };
    throw isServerGone(error) ? paneGone(paneId) : error;
  }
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

/** How a pane wait reads: on its daemon, and no longer than the wait itself may take. */
interface PaneReads {
  readonly options: () => PinnedCommandOptions & { readonly daemon: DaemonGuard };
  /** Waits for output to reach tmux. */
  readonly settle: () => Promise<void>;
}

/** Read a pane that still has a terminal: from 3.8a an emptied one has none, and reports no exit. */
async function readHeldPane(
  runtime: RuntimeContext,
  paneId: string,
  formats: readonly string[],
  { options }: PaneReads,
): Promise<string[]> {
  const [tty, ...values] = await readPane(runtime, paneId, ["#{pane_tty}", ...formats], options());
  if (tty !== "") return values;
  throw new TmuxObjectNotFoundError({
    message: `${paneId}: the pane was emptied and holds no process`,
    obj_id: paneId,
    obj_key: "pane_id",
  });
}

/**
 * The exit tmux shows for the pane; undefined while its program runs. tmux shows it before the
 * pane is dead while a child holds the terminal, and fires no event until the child lets go.
 * `program` keeps the pid first read, which tmux gives until the terminal closes.
 */
async function shownExit(
  runtime: RuntimeContext,
  paneId: string,
  program: { pid: string },
  reads: PaneReads,
  format = (name: string): string => `#{${name}}`,
): Promise<ProgramExit | undefined> {
  const [dead, status = "", signal = "", pid = ""] = await readHeldPane(
    runtime,
    paneId,
    ["#{pane_dead}", format("pane_dead_status"), format("pane_dead_signal"), "#{pane_pid}"],
    reads,
  );
  if (program.pid === "") program.pid = pid;
  else if (pid !== "" && pid !== program.pid) throw paneReplaced(paneId);
  if (status === "" && signal === "") return undefined;
  if (dead !== "1") await reads.settle();
  return { exitCode: status === "" ? null : Number(status), signalCode: signalName(signal) };
}

/** What a pane wait listens for and how it reads its answer. */
interface PaneWait<T> {
  readonly capability: PaneWaitCapability;
  /** The first is the one that can lead to the others, as a hook on a pane's death can. */
  readonly events: readonly [string, ...string[]];
  /** The answer a payload carries, if any. */
  readonly decide: (payload: Payload) => T | undefined;
  /** Whether the answer is for the process the pane holds as the wait starts, and no later one. */
  readonly ofProcess?: true;
  /** Read the pane for an answer the events may have come before. */
  readonly check: (reads: PaneReads) => Promise<T | undefined>;
  /**
   * Test that the pane is still there and not emptied, and read only an answer no event brings.
   * A wait that has one makes this its once-a-second read in place of `check`.
   */
  readonly present?: (reads: PaneReads) => Promise<T | undefined>;
  /** Run once the waiters are armed. */
  readonly act?: (reads: PaneReads) => Promise<void>;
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
  options: ProgramWaitOptions & DaemonCommandOption,
  wait: PaneWait<T>,
): Promise<T> {
  const { signal, timeoutMs } = options;
  requireCount("timeoutMs", timeoutMs, MAX_TIMER_MS);
  if (signal?.aborted === true) throw cancelled(signal);
  const deadline = timeoutMs === undefined ? Infinity : performance.now() + timeoutMs;
  const stop = new AbortController();
  const onAbort = (): void => stop.abort();
  // The cause tells a caller that tmux was silent, and not that the wait was in vain.
  const silence = { delivery: "indeterminate", kind: "timeout" } as const;
  const unanswered = (
    cause: unknown = new TmuxTransportError("command timed out", silence),
  ): WaitTimeoutError =>
    new WaitTimeoutError(`${paneId}: tmux did not answer within ${String(timeoutMs)}ms`, { cause });
  // A tmux that stops answering would hold up the steps before the reads too, and their cleanup.
  const expired = Promise.withResolvers<never>();
  const expiry =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => {
            expired.reject(unanswered());
            stop.abort();
          },
          Math.min(timeoutMs + LAST_READ_MS, MAX_TIMER_MS),
        );
  expired.promise.catch(() => undefined);
  const inTime = <R>(step: Promise<R>): Promise<R> => Promise.race([step, expired.promise]);
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const bound = await inTime(requirePaneWait(runtime, wait.capability, stop.signal)).catch(
      (error: unknown) => {
        throw isAborted(signal) ? cancelled(signal) : error;
      },
    );
    // A replacement daemon can give another pane this id, so every command names the handle's own.
    const daemon = options.daemon ?? bound;
    const order: Order | undefined = wait.ofProcess === true ? {} : undefined;
    const armed = (event: string): Promise<Waiter> =>
      arm(runtime, daemon, paneId, event, stop.signal, order);
    const [event, ...events] = wait.events;
    const first = await inTime(armed(event));
    const [respawn, ...others] = await inTime(
      Promise.all([order === undefined ? undefined : armed("pane-created"), ...events.map(armed)]),
    );
    const waiters = [first, ...others];
    if (isAborted(signal)) throw cancelled(signal);
    let found: T | undefined;
    let replaced: TmuxObjectNotFoundError | undefined;
    // A waiter that ended with no answer delivers none, so the reads must find it from then on.
    let ended = false;
    const wake = new AbortController();
    stop.signal.addEventListener("abort", () => wake.abort(), { once: true });
    for (const { fired } of waiters) {
      void fired.then((event) => {
        if (event?.first === false) {
          replaced ??= paneReplaced(paneId);
          wake.abort();
          return;
        }
        const value = event === undefined ? undefined : wait.decide(event.payload);
        if (value === undefined) ended = true;
        else if (found === undefined) {
          found = value;
          wake.abort();
        }
      });
    }
    void respawn?.fired.then((event) => {
      // One that came after the exit says nothing about it.
      if (event?.first !== true) return;
      replaced = paneReplaced(paneId);
      wake.abort();
    });
    const reads: PaneReads = {
      options: () => ({
        daemon,
        ...(signal === undefined ? {} : { signal }),
        ...readLimit(runtime, deadline),
      }),
      settle: () =>
        sleep(Math.min(SETTLE_MS, Math.max(1, deadline - performance.now())), wake.signal),
    };
    await wait.act?.(reads);
    // An end before the waiters armed shows in the pane, which the first read checks.
    let unread = true;
    for (;;) {
      if (found !== undefined) return found;
      if (replaced !== undefined) throw replaced;
      let seen: T | undefined;
      try {
        const read = unread || ended ? wait.check : (wait.present ?? wait.check);
        // eslint-disable-next-line no-await-in-loop -- a pane removed from outside fires no event.
        seen = await read(reads);
        unread = false;
      } catch (error) {
        if (isAborted(signal)) throw cancelled(signal);
        if (isPassing(error) && performance.now() >= deadline) throw unanswered(error);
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
        throw replaced ?? error;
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
    clearTimeout(expiry);
    options.signal?.removeEventListener("abort", onAbort);
    stop.abort();
  }
}

/**
 * Resolve with how the program in the pane ended: `pane-exited` for a pane that closes,
 * `pane-died` for one kept. Once the pane is respawned, what runs in it is another program.
 */
export async function waitForPaneExit(
  runtime: RuntimeContext,
  paneId: string,
  options: ProgramWaitOptions & DaemonCommandOption = {},
): Promise<ProgramExit> {
  const program = { pid: "" };
  return waitOnPane(runtime, paneId, options, {
    awaited: "its program was still running",
    capability: "pane-exit-event",
    check: (reads) => shownExit(runtime, paneId, program, reads),
    decide: exitOf,
    events: ["pane-died", "pane-exited"],
    ofProcess: true,
    // A dead pane's exit is the event's to bring.
    present: (reads) =>
      shownExit(runtime, paneId, program, reads, (name) => `#{?pane_dead,,#{${name}}}`),
  });
}

/** Resolve with the status of the next command the pane's shell marks as finished with OSC 133. */
export async function waitForPaneCommand(
  runtime: RuntimeContext,
  paneId: string,
  options: CommandWaitOptions & DaemonCommandOption = {},
): Promise<number> {
  return waitOnPane(runtime, paneId, options, {
    act: async (reads) => {
      if (options.send !== undefined) {
        await sendKeys(runtime, paneId, options.send, { ...reads.options(), literal: true });
      }
    },
    awaited:
      "no command had finished; only a shell that marks each command's end with OSC 133 D " +
      "reports one",
    capability: "native-events",
    check: async (reads) => {
      // A gone pane fails the read; a dead or an emptied one will finish no command.
      const [dead] = await readHeldPane(runtime, paneId, ["#{pane_dead}"], reads);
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

/** Read a pane's death flag and its joined screen in the same tmux queue. */
export async function samplePaneText(
  runtime: RuntimeContext,
  paneId: string,
  options: PinnedCommandOptions = {},
): Promise<{ readonly dead: boolean; readonly screen: readonly string[] }> {
  const [dead = "", ...screen] = await runCommands(
    runtime,
    [
      ["display-message", "-p", "-t", paneId, "#{pane_dead}"],
      ["capture-pane", "-p", "-J", "-t", paneId],
    ],
    options,
  ).catch(async (error: unknown) => {
    if (isServerGone(error)) throw paneGone(paneId);
    // A gone target's capture fails. Verify its identity before replacing the native error.
    if (error instanceof TmuxCommandError && !isAborted(options.signal)) {
      await readPane(runtime, paneId, [], options);
    }
    throw error;
  });
  return { dead: dead === "1", screen };
}

/** Observe a matching line with an event armed before each screen sample. */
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
  let fired: Waiter["fired"] | undefined;
  let wake = stop.signal;
  signal?.addEventListener("abort", onAbort, { once: true });
  if (isAborted(signal)) onAbort();
  try {
    const bound = await runtime.capabilities.bind(stop.signal);
    const wakeOnActivity = hasCapability("native-events", bound.tmuxVersion);
    for (;;) {
      checkDeadline();
      checkDaemon();
      if (wakeOnActivity && fired === undefined) {
        // eslint-disable-next-line no-await-in-loop -- armed before the read it follows.
        ({ fired } = await arm(
          runtime,
          daemon ?? bound.daemon,
          paneId,
          "pane-activity",
          stop.signal,
        ));
        const woken = new AbortController();
        wake = AbortSignal.any([stop.signal, woken.signal]);
        void fired.then(() => woken.abort());
      }
      checkDeadline();
      checkDaemon();
      // eslint-disable-next-line no-await-in-loop -- each read follows the last wake.
      const { dead, screen } = await samplePaneText(runtime, paneId, invocation);
      checkDeadline();
      checkDaemon();
      const found = screen.find(matches);
      if (found !== undefined) return found;
      if (dead) throw new LibTmuxError(`${paneId} has exited; its screen will not change`);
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
        // A pane can outlive its session; read its current placement in the same guarded read.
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
