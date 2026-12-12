import { describe, expect, test } from "bun:test";
import { createEventStream } from "../../src/_internal/control/stream.js";
import { parsePaneId } from "../../src/_internal/runtime/ids.js";
import { OutputLostError, WaitTimeoutError } from "../../src/errors.js";
import type { TmuxEvent, TmuxEventStream } from "../../src/types.js";

/**
 * What a closed subscriber costs the connection that fed it.
 *
 * Every notification is pushed to every registered sink and buffered there, so
 * a subscriber that is closed but still registered keeps filling for the life
 * of the connection. `waitFor` subscribes internally, which makes this the
 * difference between a long run costing nothing and costing one buffer per
 * wait.
 */

const event: TmuxEvent = { kind: "sessions-changed" };
const pane0 = parsePaneId("%0");

describe("armed pane text", () => {
  test("matches only post-arm decoded output from the target pane", async () => {
    const ready = Promise.withResolvers<void>();
    const sink = createEventStream(
      () => Promise.resolve(),
      2,
      () => ready.promise,
    );
    const pattern = "abab\uFFFD";
    sink.push({ data: pattern, kind: "output", paneId: pane0 });
    const arming = sink.stream.armTextMatch(pane0, pattern, { timeoutMs: 1_000 });
    sink.push({ data: pattern, kind: "output", paneId: pane0 });
    ready.resolve();
    const armed = await arming;

    sink.push({ data: "xababab", kind: "output", paneId: pane0 });
    sink.push({ data: pattern, kind: "output", paneId: parsePaneId("%1") });
    sink.push({ data: "\uFFFD", kind: "output", paneId: pane0 });

    expect(await armed.matched).toEqual({ data: "\uFFFD", kind: "output", paneId: pane0 });
    expect(sink.stream.dropped).toBeGreaterThan(0);
    await sink.stream.close();
  });

  test("ends a cancelled match and leaves the stream usable", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const controller = new AbortController();
    const reason = new Error("no reply needed");
    const { matched } = await sink.stream.armTextMatch(pane0, "ready", {
      signal: controller.signal,
      timeoutMs: 1_000,
    });
    controller.abort(reason);
    await expect(matched).rejects.toMatchObject({
      cause: reason,
      delivery: "not_started",
      kind: "cancelled",
    });

    const listening = sink.stream.find((item) => item.kind === "sessions-changed");
    sink.push(event);
    expect(await listening).toBe(event);
  });

  test("spends the deadline while waiting for the stream to attach", async () => {
    const ready = Promise.withResolvers<void>();
    const sink = createEventStream(
      () => Promise.resolve(),
      4,
      () => ready.promise,
    );
    await expect(
      sink.stream.armTextMatch(pane0, "ready", { timeoutMs: 15 }),
    ).rejects.toBeInstanceOf(WaitTimeoutError);
    ready.resolve();

    const { matched } = await sink.stream.armTextMatch(pane0, "ready", { timeoutMs: 1_000 });
    sink.push({ data: "ready", kind: "output", paneId: pane0 });
    expect(await matched).toMatchObject({ data: "ready" });
    await sink.stream.close();
  });

  test("bounds registrations during attachment and frees cancelled slots", async () => {
    const ready = Promise.withResolvers<void>();
    let readinessChecks = 0;
    const sink = createEventStream(
      () => Promise.resolve(),
      4,
      () => {
        readinessChecks += 1;
        return ready.promise;
      },
    );
    const controllers = Array.from({ length: 32 }, () => new AbortController());
    const pending = controllers.map((controller) =>
      sink.stream
        .armTextMatch(pane0, "ready", { signal: controller.signal, timeoutMs: 1_000 })
        .catch((error: unknown) => error),
    );
    try {
      await expect(sink.stream.armTextMatch(pane0, "ready", { timeoutMs: 50 })).rejects.toThrow(
        /32 pending/u,
      );
      for (const controller of controllers) controller.abort();
      expect(await Promise.all(pending)).toEqual(
        controllers.map(() => expect.objectContaining({ kind: "cancelled" })),
      );

      const replacement = sink.stream.armTextMatch(pane0, "ready");
      expect(readinessChecks).toBe(1);
      ready.resolve();
      const { matched } = await replacement;
      sink.push({ data: "ready", kind: "output", paneId: pane0 });
      expect(await matched).toMatchObject({ data: "ready" });
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(pending);
      await sink.stream.close();
    }
  });

  test("rejects gaps for the target pane and preserves the stream failure", async () => {
    const sink = createEventStream(() => Promise.resolve(), 8);
    const pane1 = parsePaneId("%1");
    const [lost, waiting] = await Promise.all([
      sink.stream.armTextMatch(pane0, "ready", { timeoutMs: 1_000 }),
      sink.stream.armTextMatch(pane1, "ready", { timeoutMs: 1_000 }),
    ]);

    sink.push({ kind: "pause", paneId: pane0 });
    await expect(lost.matched).rejects.toBeInstanceOf(OutputLostError);
    const failure = new Error("connection broke");
    sink.finish(failure);
    await expect(waiting.matched).rejects.toBe(failure);
    await sink.stream.close();
  });
});

describe("live pane tails", () => {
  test("closes an owned source when opening rejects its arguments", async () => {
    let closes = 0;
    const source = (): TmuxEventStream =>
      createEventStream(() => {
        closes += 1;
        return Promise.resolve();
      }, 4).stream;
    const { PaneTail } = await import("../../src/index.js");
    await expect(PaneTail.open(source(), pane0, { maxBytes: -1 })).rejects.toBeInstanceOf(
      RangeError,
    );
    await expect(PaneTail.open(source(), "unknown")).rejects.toMatchObject({
      code: "QueryValidationError",
    });
    expect(closes).toBe(2);
  });

  test("invalidate a generation after reconnect and release its readers", async () => {
    const { PaneTail } = await import("../../src/index.js");
    let closes = 0;
    const sink = createEventStream(() => {
      closes += 1;
      return Promise.resolve();
    }, 4);
    await using tail = await PaneTail.open(sink.stream, pane0);
    const previous = tail.cursor;
    const pending = tail.changed(1_000);
    sink.push({ data: "from elsewhere", kind: "output", paneId: parsePaneId("%1") });
    sink.push({ kind: "reconnecting", attempts: 1 });

    expect(await pending).toBe("closed");
    expect(tail.endReason).toBe("connection_lost");
    expect(tail.read(previous).text).toBe("");
    await tail[Symbol.asyncDispose]();
    expect(closes).toBe(1);
    const next = createEventStream(() => Promise.resolve(), 4);
    await using replacement = await PaneTail.open(next.stream, pane0);
    expect(replacement.cursorProblem(previous)).toEqual({ kind: "different_stream" });
  });

  test("report observer drops even if the retained text buffer still has room", async () => {
    const { PaneTail } = await import("../../src/index.js");
    const sink = createEventStream(() => Promise.resolve(), 1);
    await using tail = await PaneTail.open(sink.stream, pane0);
    const waiting = tail.changed(1_000);
    sink.push({ data: "first", kind: "output", paneId: pane0 });
    sink.push({ data: "second", kind: "output", paneId: pane0 });
    expect(await waiting).toBe("closed");
    expect(tail.endReason).toBe("events_dropped");
  });
});

describe("event stream lifetime", () => {
  test("bounds raw bytes and counts both byte and event overflow", async () => {
    const sink = createEventStream(() => Promise.resolve(), 2, undefined, 4);
    for (const bytes of [[1, 2, 3], [4, 5], [6], [7, 8, 9, 10, 11], [12]]) {
      sink.push({ bytes: new Uint8Array(bytes), data: "", kind: "output", paneId: pane0 });
    }
    sink.finish(undefined);
    const seen: number[][] = [];
    for await (const item of sink.stream) {
      if (item.kind === "output") seen.push(Array.from(item.bytes ?? []));
    }
    expect(seen).toEqual([[6], [12]]);
    expect(sink.stream.dropped).toBe(3);
    expect(sink.stream.droppedOutputBytes).toBe(10);
  });

  test("gives each subscriber an owned byte buffer", async () => {
    const left = createEventStream(() => Promise.resolve());
    const right = createEventStream(() => Promise.resolve());
    const bytes = new Uint8Array([0xff, 0, 0xfe]);
    const item = { bytes, data: "\ufffd\0\ufffd", kind: "output" as const, paneId: pane0 };
    left.push(item);
    right.push(item);
    bytes.fill(1);
    left.finish(undefined);
    right.finish(undefined);
    for await (const observed of left.stream) {
      if (observed.kind === "output") {
        expect(observed.bytes).toEqual(new Uint8Array([0xff, 0, 0xfe]));
        observed.bytes?.fill(2);
      }
    }
    for await (const observed of right.stream) {
      if (observed.kind === "output") {
        expect(observed.bytes).toEqual(new Uint8Array([0xff, 0, 0xfe]));
      }
    }
  });

  test("rejects invalid deadlines without consuming the stream", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);

    await Promise.all(
      [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648].map((timeoutMs) =>
        expect(sink.stream.find(() => false, { timeoutMs })).rejects.toThrow(/timeoutMs/u),
      ),
    );

    const armed = sink.stream.find((candidate) => candidate.kind === "sessions-changed", {
      timeoutMs: 1_000,
    });
    sink.push(event);
    expect(await armed).toEqual(event);
  });

  test("throw interrupts idle reads and rejects with the caller's reason after cleanup", async () => {
    let closes = 0;
    const sink = createEventStream(() => {
      closes += 1;
      return Promise.resolve();
    });
    const iterator = sink.stream[Symbol.asyncIterator]();
    const reason = new Error("stop reading");
    const read = iterator.next();
    await sink.stream[Symbol.asyncIterator]().return();
    expect(closes).toBe(0);
    const thrown = iterator.throw(reason).catch((error: unknown) => error);
    expect(await thrown).toBe(reason);
    expect(closes).toBe(1);
    expect(await read).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  }, 2_000);

  test("return preserves queued duplicate events and a source failure", async () => {
    const sink = createEventStream(() => Promise.resolve(), 2);
    const iterator = sink.stream[Symbol.asyncIterator]();
    const reads = Promise.allSettled([iterator.next(), iterator.next(), iterator.next()]);
    sink.push(event);
    sink.push(event);
    const reason = new Error("connection lost");
    sink.finish(reason);
    await iterator.return();
    const received = { status: "fulfilled", value: { done: false, value: event } } as const;
    expect(await reads).toEqual([received, received, { reason, status: "rejected" }]);
  });

  test("disposing a reader waits for its close hook", async () => {
    const closed = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const sink = createEventStream(() => {
      ready.resolve();
      return closed.promise;
    });
    const iterator = sink.stream[Symbol.asyncIterator]();
    const read = iterator.next();
    let finished = false;
    const dispose = iterator[Symbol.asyncDispose]().then(() => {
      finished = true;
    });
    await ready.promise;
    expect(finished).toBe(false);
    closed.resolve();
    await dispose;
    expect(finished).toBe(true);
    expect((await read).done).toBe(true);
  });

  test("runs its close hook exactly once, however it is ended", async () => {
    let closes = 0;
    const sink = createEventStream(() => {
      closes += 1;
      return Promise.resolve();
    }, 8);

    await sink.stream.close();
    await sink.stream.close();
    await sink.stream[Symbol.asyncDispose]();

    // The hook is what deregisters the subscriber, so a second call must not
    // deregister something else that has since taken its place.
    expect(closes).toBe(1);
  });

  test("runs the close hook when iteration ends on its own", async () => {
    let closed = false;
    const sink = createEventStream(() => {
      closed = true;
      return Promise.resolve();
    }, 8);
    sink.push(event);
    sink.finish(undefined);

    const seen: TmuxEvent[] = [];
    for await (const received of sink.stream) seen.push(received);

    expect(seen).toEqual([event]);
    expect(closed).toBe(true);
  });

  test("drops the oldest event and counts it when the consumer falls behind", async () => {
    const sink = createEventStream(() => Promise.resolve(), 2);

    for (const data of ["1", "2", "3", "4", "5"]) {
      sink.push({ data, kind: "output", paneId: pane0 });
    }
    sink.finish(undefined);

    const seen: string[] = [];
    for await (const event of sink.stream) if (event.kind === "output") seen.push(event.data);

    // The bound keeps the newest in order; anything else is a ring that lost
    // its head, which a count alone cannot tell apart.
    expect(seen).toEqual(["4", "5"]);
    expect(sink.stream.dropped).toBe(3);
  });

  test("keeps order when it grows after the head has moved", async () => {
    // Capacity leaves room for a second growth step, and the drain before it
    // moves the head off zero — the only arrangement where relaying the slots
    // in place rather than from the head reorders them.
    const sink = createEventStream(() => Promise.resolve(), 8);
    const push = (data: string): void => {
      sink.push({ data, kind: "output", paneId: pane0 });
    };
    for (const data of ["1", "2", "3", "4"]) push(data);
    const iterator = sink.stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ value: { data: "1" } });
    for (const data of ["5", "6"]) push(data);
    sink.finish(undefined);

    const seen: string[] = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- draining one at a time is the point.
      const step = await iterator.next();
      if (step.done === true) break;
      if (step.value.kind === "output") seen.push(step.value.data);
    }
    expect(seen).toEqual(["2", "3", "4", "5", "6"]);
    expect(sink.stream.dropped).toBe(0);
  });

  test("keeps order across the wrap after a partial drain", async () => {
    const sink = createEventStream(() => Promise.resolve(), 3);
    const push = (data: string): void => {
      sink.push({ data, kind: "output", paneId: pane0 });
    };
    push("1");
    push("2");
    const iterator = sink.stream[Symbol.asyncIterator]();
    expect(await iterator.next()).toMatchObject({ value: { data: "1" } });
    for (const data of ["3", "4", "5", "6"]) push(data);
    sink.finish(undefined);

    const seen: string[] = [];
    for (;;) {
      // eslint-disable-next-line no-await-in-loop -- draining one at a time is the point.
      const step = await iterator.next();
      if (step.done === true) break;
      if (step.value.kind === "output") seen.push(step.value.data);
    }
    expect(seen).toEqual(["4", "5", "6"]);
    expect(sink.stream.dropped).toBe(2);
  });

  test("refuses a second iteration rather than splitting the events", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    sink.finish(undefined);
    for await (const _event of sink.stream) break;

    await expect(
      (async () => {
        for await (const _event of sink.stream) break;
      })(),
    ).rejects.toThrow(/only be iterated once/u);
  });

  /**
   * Waiting out a deadline and losing the stream are different outcomes.
   *
   * Answering undefined for both is how a caller comes to report that its
   * command never printed a marker when what actually happened is that the
   * tmux server went away underneath it — a diagnosis that sends someone to
   * read their own workload for a transport failure.
   */
  test("answers undefined when the deadline passes", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    expect(await sink.stream.find(() => false, { timeoutMs: 10 })).toBeUndefined();
  });

  test("raises when the stream ends before a match", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find(() => false, { timeoutMs: 30_000 });
    sink.finish(undefined);
    await expect(armed).rejects.toThrow(/ended before a match/u);
  });

  test("raises the stream's own failure rather than one of its own", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find(() => false, { timeoutMs: 30_000 });
    sink.finish(new Error("tmux control connection broke (EPIPE)"));
    await expect(armed).rejects.toThrow(/EPIPE/u);
  });

  test("answers the match when one arrives before either", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find((event) => event.kind === "output", { timeoutMs: 30_000 });
    sink.push({ data: "hello", kind: "output", paneId: pane0 });
    expect(await armed).toEqual({ data: "hello", kind: "output", paneId: pane0 });
  });

  test("answers undefined when a caller stops waiting", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find(() => false, { timeoutMs: 30_000 });

    // Closing is a decision, the way the deadline is. Raising here would make
    // the loser of a `Promise.race` reject after nobody is holding it, which
    // is an unhandled rejection rather than a diagnosis.
    await sink.stream.close();

    expect(await armed).toBeUndefined();
  });

  test("keeps a deliberate close deliberate when the connection then ends", async () => {
    // Closing a stream is what makes the connection behind it let go, so the
    // teardown that follows arrives as `finish`. Read as the source going away,
    // it would turn the caller's own cancellation into a raised error.
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find(() => false, { timeoutMs: 30_000 });

    await sink.stream.close();
    sink.finish(undefined);

    expect(await armed).toBeUndefined();
  });

  test("answers undefined when the scope holding the stream ends", async () => {
    const sink = createEventStream(() => Promise.resolve(), 4);
    const armed = sink.stream.find(() => false, { timeoutMs: 30_000 });

    // `await using` disposes rather than closing, and the two must agree.
    await sink.stream[Symbol.asyncDispose]();

    expect(await armed).toBeUndefined();
  });
});
