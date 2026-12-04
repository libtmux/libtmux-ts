import { setTimeout as delay } from "node:timers/promises";
import {
  LibTmuxError,
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
  WaitTimeoutError,
} from "../../errors.js";
import type { Pane } from "../../pane.js";
import type {
  AllPaneTextResult,
  PaneTextGroupOptions,
  PaneTextMatch,
  PaneTextOutcome,
  PaneTextUnfinished,
} from "../../types.js";
import { originGraphForHandle, runtimeForHandle } from "../runtime/live_handle.js";
import { timerDuration } from "../timing.js";
import { readPaneScreenState } from "./pane_wait.js";

type PaneTextSlot = Pick<PaneTextOutcome, "index" | "pane">;

interface GroupResult extends AllPaneTextResult {
  readonly match?: PaneTextMatch;
}

const POLL_MS = 60;

function matchesPattern(pattern: string | RegExp): (line: string) => boolean {
  if (typeof pattern === "string") return (line) => line.includes(pattern);
  const matcher = new RegExp(pattern.source, pattern.flags);
  return (line) => {
    matcher.lastIndex = 0;
    return matcher.test(line);
  };
}

function failure(slot: PaneTextSlot, error: unknown, stopped: boolean): PaneTextUnfinished {
  const delivery =
    error instanceof TmuxTransportError ||
    error instanceof TmuxServerRestartedError ||
    error instanceof VersionTooLowError
      ? (error.delivery ?? "not_started")
      : "replied";
  const status =
    delivery === "written" || delivery === "indeterminate"
      ? "unknown"
      : stopped &&
          delivery === "not_started" &&
          error instanceof TmuxTransportError &&
          (error.kind === "cancelled" || error.kind === "timeout")
        ? "skipped"
        : "failed";
  return { ...slot, delivery, error, status };
}

export async function waitForPaneTextGroup(
  panes: readonly Pane[],
  pattern: string | RegExp,
  options: PaneTextGroupOptions,
  any: boolean,
): Promise<GroupResult> {
  const concurrency = timerDuration("concurrency", options.concurrency ?? 4);
  const timeoutMs = timerDuration("timeoutMs", options.timeoutMs ?? 30_000);
  const { signal } = options;
  const matches = matchesPattern(pattern);
  const slots: PaneTextSlot[] = panes.map((pane, index) => ({ index, pane }));
  if (slots.length === 0) return { outcome: "settled", outcomes: [] };

  const outcomes: (PaneTextOutcome | undefined)[] = [];
  const sampled = new Set<number>();
  const stop = new AbortController();
  const deadline = performance.now() + timeoutMs;
  const stopState: { outcome: AllPaneTextResult["outcome"] } = { outcome: "settled" };
  let match: PaneTextMatch | undefined;
  const stopWith = (outcome: "cancelled" | "timed_out", cause?: unknown): void => {
    if (stop.signal.aborted) return;
    stopState.outcome = outcome;
    stop.abort(cause);
  };
  const onAbort = (): void => stopWith("cancelled", signal?.reason);
  const expire = (): void => stopWith("timed_out");
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted === true) onAbort();
  const timer = setTimeout(expire, timeoutMs);

  async function sample(slot: PaneTextSlot): Promise<void> {
    const { index, pane } = slot;
    try {
      const left = Math.ceil(deadline - performance.now());
      if (left < 1) {
        expire();
        return;
      }
      const runtime = runtimeForHandle(pane);
      const { daemon } = originGraphForHandle(pane).capture;
      const observed = await readPaneScreenState(runtime, pane.id, {
        daemon,
        signal: stop.signal,
        timeoutMs: left,
      });
      sampled.add(index);
      if (stop.signal.aborted) return;
      if (performance.now() >= deadline) {
        expire();
        return;
      }
      const observation = observed.screen.find(matches);
      if (observation !== undefined) {
        const hit: PaneTextMatch = {
          ...slot,
          delivery: "replied",
          observation,
          status: "complete",
        };
        outcomes[index] = hit;
        if (any) {
          match = hit;
          stop.abort();
        }
      } else if (observed.dead) {
        throw new LibTmuxError(`${pane.id} has exited and its screen will not change`);
      }
    } catch (error) {
      outcomes[index] = failure(slot, error, stop.signal.aborted);
    }
  }

  const queue = slots.map((slot) => ({ slot, nextSampleAt: 0 }));
  const worker = async (): Promise<void> => {
    while (!stop.signal.aborted) {
      const queued = queue.shift();
      if (queued === undefined) return;
      const { slot, nextSampleAt } = queued;
      const waitMs = Math.ceil(nextSampleAt - performance.now());
      if (waitMs > 0) {
        // eslint-disable-next-line no-await-in-loop -- samples for one pane keep their cadence.
        await delay(waitMs, undefined, { signal: stop.signal }).catch(() => undefined);
      }
      if (stop.signal.aborted) return;
      // eslint-disable-next-line no-await-in-loop -- hold one permit for one screen sample.
      await sample(slot);
      if (outcomes[slot.index] === undefined) {
        // Return a silent pane to the back even while another worker is stalled.
        queue.push({ slot, nextSampleAt: performance.now() + POLL_MS });
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, slots.length) }, worker));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }

  const { outcome } = stopState;
  const ordered = slots.map((slot): PaneTextOutcome => {
    const { index, pane } = slot;
    const result = outcomes[index];
    if (result !== undefined) return result;
    if (outcome === "timed_out" && sampled.has(index)) {
      return failure(
        slot,
        new WaitTimeoutError(`${pane.id}: no line matched within ${String(timeoutMs)}ms`),
        false,
      );
    }
    return {
      index,
      pane,
      delivery: "not_started",
      error: new TmuxTransportError(
        match !== undefined
          ? "another pane matched"
          : outcome === "timed_out"
            ? "the group deadline elapsed"
            : "the group wait was cancelled",
        {
          cause: outcome === "cancelled" ? stop.signal.reason : undefined,
          delivery: "not_started",
          kind: outcome === "timed_out" ? "timeout" : "cancelled",
        },
      ),
      status: "skipped",
    };
  });
  return { ...(match === undefined ? {} : { match }), outcome, outcomes: ordered };
}
