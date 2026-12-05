import type { PaneId } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import { LibTmuxError, TmuxTransportError } from "../../errors.js";
import type {
  PaneScreenFrame,
  PaneScreenResetReason,
  PaneScreenStream,
  WatchPaneScreenOptions,
} from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { timerDelay, timerDuration } from "../timing.js";
import { isServerGone } from "./command.js";
import { readPaneScreen, type PaneScreenSample } from "./pane_io.js";
import { sleep } from "./program.js";

type Next = IteratorResult<PaneScreenFrame, undefined>;

function changed(
  old: PaneScreenSample | undefined,
  fresh: PaneScreenSample,
  afterGap: PaneScreenResetReason | undefined,
): PaneScreenResetReason | undefined {
  if (old === undefined) return "initial";
  if (afterGap !== undefined) return afterGap;
  if (old.process !== fresh.process) return "pane-process";
  if (old.width !== fresh.width || old.height !== fresh.height) return "geometry";
  return undefined;
}

export function watchPaneScreen(
  runtime: RuntimeContext,
  daemon: DaemonGuard,
  paneId: PaneId,
  options: WatchPaneScreenOptions = {},
): PaneScreenStream {
  const interval = timerDuration("intervalMs", options.intervalMs ?? 250);
  const attempts = timerDelay("reconnectAttempts", options.reconnectAttempts ?? 3);
  const timeoutMs = timerDuration("timeoutMs", options.timeoutMs ?? runtime.timeoutMs ?? 5_000);
  const { signal } = options;
  const stop = new AbortController();
  const abort = (): void => stop.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted === true) abort();
  let previous: PaneScreenSample | undefined;
  let lastRead = -Infinity;
  let epoch = 0;
  let revision = 0;
  let pending: Promise<Next> | undefined;

  const finish = (): Next => ({ done: true, value: undefined });
  async function readNext(): Promise<Next> {
    let failures = 0;
    let unstable = 0;
    let afterGap: PaneScreenResetReason | undefined;
    while (!stop.signal.aborted) {
      const delay = Math.ceil(lastRead + interval - performance.now());
      // eslint-disable-next-line no-await-in-loop -- Only the caller's next keeps the sampler active.
      if (delay > 0) await sleep(delay, stop.signal);
      if (stop.signal.aborted) break;
      let sample: PaneScreenSample | undefined;
      try {
        // eslint-disable-next-line no-await-in-loop -- Never capture faster than the configured interval.
        sample = await readPaneScreen(runtime, paneId, { daemon, signal: stop.signal, timeoutMs });
      } catch (error) {
        if (stop.signal.aborted) break;
        const disconnected =
          isServerGone(error) ||
          (error instanceof TmuxTransportError &&
            (error.kind === "timeout" || error.kind === "pipe"));
        if (!disconnected || failures >= attempts) throw error;
        failures += 1;
        afterGap = "reconnect";
      } finally {
        lastRead = performance.now();
      }
      if (sample === undefined) continue;
      if (stop.signal.aborted) break;
      if (!sample.stable) {
        unstable += 1;
        if (unstable > attempts)
          throw new LibTmuxError(`could not sample a stable screen for pane ${paneId}`);
        afterGap ??= "sample-gap";
        continue;
      }
      const reset = changed(previous, sample, afterGap);
      if (
        reset === undefined &&
        previous?.lines.length === sample.lines.length &&
        previous.lines.every((line, index) => line === sample.lines[index])
      )
        continue;
      previous = sample;
      if (reset !== undefined) epoch += 1;
      revision += 1;
      return {
        done: false,
        value: Object.freeze({
          paneId,
          daemon: Object.freeze({ ...daemon }),
          epoch,
          revision,
          width: sample.width,
          height: sample.height,
          lines: sample.lines,
          ...(reset === undefined ? {} : { reset }),
        }),
      };
    }
    return finish();
  }

  const unlink = (): void => signal?.removeEventListener("abort", abort);
  const close = async (): Promise<void> => {
    abort();
    unlink();
    await pending?.catch(() => undefined);
  };
  const stream: PaneScreenStream = {
    [Symbol.asyncIterator]: () => stream,
    [Symbol.asyncDispose]: close,
    close,
    next() {
      if (stop.signal.aborted) {
        unlink();
        return Promise.resolve(finish());
      }
      if (pending !== undefined) {
        return Promise.reject(new LibTmuxError("a pane screen stream already has a pending read"));
      }
      pending = readNext()
        .catch((error: unknown) => {
          abort();
          unlink();
          throw error;
        })
        .finally(() => {
          if (stop.signal.aborted) unlink();
          pending = undefined;
        });
      return pending;
    },
    async return() {
      await close();
      return finish();
    },
  };
  return Object.freeze(stream);
}
