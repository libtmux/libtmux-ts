import { describe, expect, test } from "bun:test";
import { parsePaneId } from "../../src/_internal/runtime/ids.js";
import { TmuxTransportError } from "../../src/errors.js";
import { ActivityJournal, type TmuxInvocationReport } from "../../src/index.js";

const completed: TmuxInvocationReport = {
  commands: [["send-keys", "sensitive-input"]],
  delivery: "replied",
  durationMs: 2,
  queuedMs: 0,
  exitCode: 0,
};

describe("an activity journal", () => {
  test("records command outcomes without keeping input by default", async () => {
    const journal = new ActivityJournal({
      source: "worker",
      daemon: { pid: "12", startTime: "34" },
    });
    journal.onInvocation(completed);
    journal.onInvocation({ ...completed, delivery: "written", error: new Error("secret") });
    const snapshot = journal.read();
    expect(snapshot.source).toBe("worker");
    expect(snapshot.startingDaemon).toEqual({ pid: "12", startTime: "34" });
    expect(snapshot.entries).toMatchObject([
      { sequence: 1, epoch: 1, kind: "invocation", delivery: "replied", status: "complete" },
      {
        sequence: 2,
        epoch: 1,
        kind: "invocation",
        delivery: "written",
        status: "unknown",
        error: { name: "Error" },
      },
    ]);
    expect(JSON.stringify(snapshot)).not.toMatch(/sensitive-input|secret/u);
    await journal.close();
    journal.onInvocation(completed);
    expect(journal.read().sequence).toBe(2);
  });

  test("pages by sequence, bounds entries and UTF-8 allocation, and fails redaction closed", () => {
    const journal = new ActivityJournal({
      source: "test",
      maxEntries: 2,
      maxBytes: 600,
      capture: (kind, text) => {
        if (text === "fail") throw new Error("private");
        if (kind === "argument") return text === "sensitive-input" ? "[hidden]" : text;
        return undefined;
      },
    });
    for (let index = 0; index < 3; index += 1) journal.onInvocation(completed);
    const entries = journal.read({ after: 1, limit: 1 }).entries;
    expect(entries).toMatchObject([{ sequence: 2, commands: [["send-keys", "[hidden]"]] }]);
    journal.onInvocation({ ...completed, commands: [["send-keys", "🦀".repeat(300)]] });
    journal.onInvocation({ ...completed, commands: [["fail"]] });
    const snapshot = journal.read();
    expect(snapshot).toMatchObject({
      sequence: 5,
      discarded: { evicted: 1, oversized: 1, redaction: 1 },
    });
    expect(snapshot.entries.map((entry) => entry.sequence)).toEqual([2, 3]);
    expect(snapshot.retainedBytes).toBeLessThanOrEqual(600);
    expect(JSON.stringify(snapshot)).not.toMatch(/private|🦀/u);
    expect(Object.isFrozen(snapshot.entries[0])).toBe(true);
  });
});

test("loss starts a new epoch, copies decoded text and preserves the error that ended the source", async () => {
  const cause = new TypeError("private source message");
  let lost = 0;
  let closes = 0;
  const stream: import("../../src/types.js").TmuxEventStream = {
    get dropped() {
      return lost;
    },
    async ready() {},
    async close() {
      closes++;
    },
    async [Symbol.asyncDispose]() {},
    async find() {
      return undefined;
    },
    armTextMatch: () => Promise.reject(new Error("activity journal does not arm text matches")),
    async *[Symbol.asyncIterator]() {
      yield { kind: "output", paneId: parsePaneId("%1")!, data: "start" };
      lost = 2;
      yield { kind: "reconnected", attempts: 1 };
      yield { kind: "output", paneId: parsePaneId("%1")!, data: "private" };
      yield { kind: "pause", paneId: parsePaneId("%1")! };
      yield { kind: "continue", paneId: parsePaneId("%1")! };
      throw cause;
    },
  };
  const journal = new ActivityJournal({
    source: "observer",
    capture: (kind, text) =>
      kind === "output" ? text.replace(/private/gu, "[redacted]") : undefined,
  });
  await expect(journal.consume(stream)).rejects.toBe(cause);
  expect(journal.read().entries).toMatchObject([
    { kind: "output", text: "start", epoch: 1 },
    { kind: "gap", reason: "queue-overflow", count: 2, epoch: 2 },
    { kind: "gap", reason: "reconnected", epoch: 3 },
    { kind: "output", text: "[redacted]", epoch: 3 },
    { kind: "gap", reason: "pause", paneId: "%1", epoch: 4 },
    { kind: "gap", reason: "continue", paneId: "%1", epoch: 5 },
    { kind: "gap", reason: "source-end", error: { name: "TypeError" }, epoch: 5 },
  ]);
  expect(closes).toBe(1);
  expect(JSON.stringify(journal.read())).not.toContain("private");
  await journal.close();
  expect(closes).toBe(1);
});

test("classifies cancellation by actual delivery and evicts by encoded byte size", () => {
  const journal = new ActivityJournal({ source: "one-stream", maxEntries: 10, maxBytes: 650 });
  const cancelled = new TmuxTransportError("stop", { delivery: "not_started", kind: "cancelled" });
  journal.onInvocation({ ...completed, delivery: "not_started", error: cancelled });
  journal.onInvocation({ ...completed, delivery: "written", error: new Error("no reply") });
  expect(journal.read().entries).toMatchObject([{ status: "skipped" }, { status: "unknown" }]);
  for (let i = 0; i < 8; i++) journal.onInvocation(completed);
  const snapshot = journal.read();
  expect(snapshot.discarded.evicted).toBeGreaterThan(0);
  expect(snapshot.retainedBytes).toBeLessThanOrEqual(650);
  expect(snapshot.retainedBytes).toBe(
    snapshot.entries.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0),
  );
});

test("closing a subscription preserves its last reported queue loss", async () => {
  let closeSource: () => void = () => {};
  const stopped = new Promise<void>((resolve) => {
    closeSource = resolve;
  });
  const stream: import("../../src/types.js").TmuxEventStream = {
    dropped: 3,
    async ready() {},
    async close() {
      closeSource();
    },
    async [Symbol.asyncDispose]() {},
    async find() {
      return undefined;
    },
    armTextMatch: () => Promise.reject(new Error("activity journal does not arm text matches")),
    [Symbol.asyncIterator]() {
      return {
        async next() {
          await stopped;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const journal = new ActivityJournal({ source: "terminal" });
  const result = journal.consume(stream);
  await journal.close();
  await result;
  expect(journal.read().entries).toMatchObject([
    { kind: "gap", reason: "queue-overflow", count: 3, epoch: 2 },
    { kind: "gap", reason: "source-end", epoch: 2 },
  ]);
});
