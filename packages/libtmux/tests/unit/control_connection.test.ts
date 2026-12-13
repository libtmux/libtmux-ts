import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ControlChild } from "../../src/_internal/control/child.js";
import { ControlConnection } from "../../src/_internal/control/connection.js";
import { TmuxConnection } from "../../src/_internal/runtime/connection.js";
import { parsePaneId } from "../../src/_internal/runtime/ids.js";
import { flattenInvocation } from "../../src/_internal/transport/invocation.js";
import type {
  CommandRequest,
  CommandTransport,
  RawCommandResult,
} from "../../src/_internal/transport/types.js";
import { TmuxTransportError } from "../../src/errors.js";

class FakeChild extends EventEmitter implements ControlChild {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: "SIGKILL" | "SIGTERM" | null = null;
  readonly kills: ("SIGKILL" | "SIGTERM")[] = [];
  readonly pid: number;
  readonly #closeOnKill: boolean;

  constructor(pid: number, closeOnKill = true) {
    super();
    this.pid = pid;
    this.#closeOnKill = closeOnKill;
  }

  kill(signal: "SIGKILL" | "SIGTERM"): boolean {
    this.kills.push(signal);
    this.signalCode = signal;
    if (this.#closeOnKill) this.emit("close", null);
    return true;
  }
}

function takeChild(children: FakeChild[]): FakeChild {
  const child = children.shift();
  if (child === undefined) throw new Error("no fake control child remains");
  return child;
}

class RecordingTransport implements CommandTransport {
  readonly requests: CommandRequest[] = [];
  #outcome: Error | number;

  constructor(outcome: Error | number = 0) {
    this.#outcome = outcome;
  }

  setOutcome(outcome: Error | number): void {
    this.#outcome = outcome;
  }

  async execute(request: CommandRequest): Promise<RawCommandResult> {
    this.requests.push(request);
    if (this.#outcome instanceof Error) throw this.#outcome;
    return {
      cmd: [request.executable, ...flattenInvocation(request)],
      exitCode: this.#outcome,
      signal: null,
      stderr: this.#outcome === 0 ? new Uint8Array() : new TextEncoder().encode("resume refused"),
      stdout: new Uint8Array(),
    };
  }
}

class GatedTransport implements CommandTransport {
  readonly requests: CommandRequest[] = [];
  readonly #replies: PromiseWithResolvers<RawCommandResult>[] = [];

  execute(request: CommandRequest): Promise<RawCommandResult> {
    this.requests.push(request);
    const reply = Promise.withResolvers<RawCommandResult>();
    this.#replies.push(reply);
    return reply.promise;
  }

  reply(index: number, exitCode = 0): void {
    const request = this.requests[index];
    const reply = this.#replies[index];
    if (request === undefined || reply === undefined) throw new Error("no gated request");
    reply.resolve({
      cmd: [request.executable, ...flattenInvocation(request)],
      exitCode,
      signal: null,
      stderr: new Uint8Array(),
      stdout: new Uint8Array(),
    });
  }

  reject(index: number, error: Error): void {
    const reply = this.#replies[index];
    if (reply === undefined) throw new Error("no gated request");
    reply.reject(error);
  }
}

function connection(): TmuxConnection {
  return new TmuxConnection({ executable: "tmux", socketPath: "/tmp/libtmux-control-test" });
}

function attach(child: FakeChild): void {
  child.stdout.write("%begin 1 2 0\n%end 1 2 0\n");
}

async function nextTurn(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function promiseState(
  promise: Promise<unknown>,
): Promise<"pending" | "rejected" | "resolved"> {
  let state: "pending" | "rejected" | "resolved" = "pending";
  void promise.then(
    () => {
      state = "resolved";
    },
    () => {
      state = "rejected";
    },
  );
  await Promise.resolve();
  return state;
}

function reconnectingFixture(firstPid: number, outputBytes = false) {
  const first = new FakeChild(firstPid);
  const replacement = new FakeChild(firstPid + 1);
  const children = [first, replacement];
  const replacementOpened = Promise.withResolvers<void>();
  let spawns = 0;
  const control = new ControlConnection(
    connection(),
    {
      ...(outputBytes ? { bufferSize: 1 } : {}),
      outputBytes,
      reconnect: { attempts: 1, delayMs: 0 },
    },
    false,
    undefined,
    () => {
      const child = takeChild(children);
      spawns += 1;
      if (spawns === 2) replacementOpened.resolve();
      return child;
    },
  );
  return { control, first, replacement, replacementOpened: replacementOpened.promise };
}

describe("ControlConnection child ownership", () => {
  test("marks raw output from a replacement attachment even when its notice was dropped", async () => {
    const { control, first, replacement, replacementOpened } = reconnectingFixture(98, true);
    await using events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(first);
    await control.ready();
    first.stdout.write("%output %1 first\n");
    expect((await iterator.next()).value).toMatchObject({
      kind: "output",
      outputEpoch: 1,
      outputSequence: 1,
    });

    first.emit("close", 1);
    await replacementOpened;
    attach(replacement);
    await control.ready();
    replacement.stdout.write("%output %1 second\n");
    expect(events.dropped).toBeGreaterThan(0);
    expect((await iterator.next()).value).toMatchObject({
      kind: "output",
      outputEpoch: 2,
      outputSequence: 2,
    });
    await control.close();
  });

  test("the retained bytes identify where this subscriber missed another pane's output", async () => {
    const { control, first } = reconnectingFixture(101, true);
    await using events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(first);
    await control.ready();
    first.stdout.write("%output %1 A\n");
    expect((await iterator.next()).value).toMatchObject({ outputEpoch: 1, outputSequence: 1 });
    first.stdout.write("%output %2 omitted\n%output %1 B\n");
    expect((await iterator.next()).value).toMatchObject({
      data: "B",
      outputEpoch: 1,
      outputSequence: 3,
    });
    expect(events.dropped).toBeGreaterThan(0);
    await control.close();
  });

  test("waits for a replacement attach during reconnect", async () => {
    const { control, first, replacement, replacementOpened } = reconnectingFixture(98);
    const events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(first);
    await control.ready();

    const reconnecting = iterator.next();
    first.emit("close", 1);
    expect((await reconnecting).value).toEqual({ attempts: 1, kind: "reconnecting" });

    const readiness = control.ready();
    expect(await promiseState(readiness)).toBe("pending");
    await replacementOpened;
    expect(await promiseState(readiness)).toBe("pending");

    const reconnected = iterator.next();
    attach(replacement);
    await readiness;
    expect((await reconnected).value).toEqual({ attempts: 1, kind: "reconnected" });
    expect(await promiseState(control.ready())).toBe("resolved");
    await iterator.return();
    await control.close();
  });

  test("keeps the initial readiness waiter across an attach retry", async () => {
    const { control, first, replacement, replacementOpened } = reconnectingFixture(96);
    const events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    const readiness = control.ready();

    const reconnecting = iterator.next();
    first.emit("close", 1);
    expect((await reconnecting).value).toEqual({ attempts: 1, kind: "reconnecting" });
    expect(await promiseState(readiness)).toBe("pending");
    await replacementOpened;
    const retryReadiness = control.ready();
    expect(await promiseState(readiness)).toBe("pending");
    expect(await promiseState(retryReadiness)).toBe("pending");

    const reconnected = iterator.next();
    attach(replacement);
    await Promise.all([readiness, retryReadiness]);
    expect((await reconnected).value).toEqual({ attempts: 1, kind: "reconnected" });
    expect(await promiseState(control.ready())).toBe("resolved");
    await iterator.return();
    await control.close();
  });

  test("rejects readiness when reconnect attempts are exhausted", async () => {
    const { control, first, replacement, replacementOpened } = reconnectingFixture(94);
    const events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(first);
    await control.ready();

    const reconnecting = iterator.next();
    first.emit("close", 1);
    expect((await reconnecting).value).toEqual({ attempts: 1, kind: "reconnecting" });
    const duringOutage = control.ready();
    expect(await promiseState(duringOutage)).toBe("pending");
    await replacementOpened;
    const ended = iterator.next();
    replacement.stderr.write("terminal replacement failed");
    replacement.emit("close", 1);

    await expect(duringOutage).rejects.toThrow("terminal replacement failed");
    await expect(control.ready()).rejects.toThrow("terminal replacement failed");
    await expect(ended).rejects.toThrow("terminal replacement failed");
    await control.close();
  });

  // tmux frames a hook's own commands, and anything it runs for itself, the
  // same way it frames the attach: a block whose end carries `fromClient`
  // false. Each one used to re-run the whole attach sequence against a client
  // that already carried it — `refresh-client -f`, then every subscription.
  test("configures a client once, however many server blocks arrive", async () => {
    const child = new FakeChild(101);
    const fallback = new RecordingTransport();
    const control = new ControlConnection(
      connection(),
      {
        subscriptions: [{ format: "#{pane_current_command}", name: "cmd", scope: "all-panes" }],
      },
      false,
      fallback,
      () => child,
    );
    const events = control.subscribe();
    attach(child);
    await events.ready();

    const configuring = (): string[] =>
      fallback.requests
        .map((request) => request.commands[0]?.join(" ") ?? "")
        .filter((command) => command.includes("refresh-client"));
    const afterAttach = configuring();
    expect(afterAttach.length).toBeGreaterThan(0);

    // Two more server-side blocks, the shape a hook run produces.
    child.stdout.write("%begin 50 51 0\n%end 50 51 0\n");
    child.stdout.write("%begin 52 53 0\n%end 52 53 0\n");
    await nextTurn();

    expect(configuring()).toEqual(afterAttach);

    await control.close();
  });

  test("retires a stale child before configuring its replacement", async () => {
    const old = new FakeChild(101);
    const replacement = new FakeChild(102);
    const children = [old, replacement];
    const fallback = new RecordingTransport();
    const reconnect = { attempts: 1, delayMs: 1 };
    const control = new ControlConnection(
      connection(),
      { pauseAfterSeconds: 3, reconnect },
      false,
      fallback,
      () => takeChild(children),
    );
    reconnect.attempts = 0;
    reconnect.delayMs = 0;
    const reconnectingEvents = control.subscribe();
    const reconnectedEvents = control.subscribe();
    const staleEvents = control.subscribe();
    attach(old);
    await Promise.all([reconnectingEvents.ready(), reconnectedEvents.ready(), staleEvents.ready()]);
    expect(fallback.requests).toHaveLength(1);
    expect(fallback.requests[0]?.commands[0]).toContain("client-101");

    const reconnecting = reconnectingEvents.find((event) => event.kind === "reconnecting", {
      timeoutMs: 1_000,
    });
    old.emit("error", new Error("broken pipe"));
    old.emit("close", 1);
    expect(await reconnecting).toEqual({ attempts: 1, kind: "reconnecting" });
    expect(old.kills).toEqual(["SIGTERM"]);
    await nextTurn();
    await nextTurn();

    const reconnected = reconnectedEvents.find((event) => event.kind === "reconnected", {
      timeoutMs: 1_000,
    });
    // Retired output must not become an observer event on the replacement.
    old.stdout.write("%pause %1\n");
    attach(replacement);
    expect(await reconnected).toEqual({ attempts: 1, kind: "reconnected" });
    expect(fallback.requests).toHaveLength(2);
    expect(fallback.requests[1]?.commands[0]).toContain("client-102");
    expect(
      await staleEvents.find((event) => event.kind === "pause", { timeoutMs: 10 }),
    ).toBeUndefined();

    await control.close();
    expect(replacement.kills).toEqual(["SIGTERM"]);
  });

  test("re-issues its subscriptions to a replacement client", async () => {
    // tmux keeps a subscription on the control client, and a reconnect replaces
    // that client with one holding none. Without the re-issue the stream
    // recovers and silently stops reporting, which is the failure this feature
    // exists to prevent.
    const old = new FakeChild(101);
    const replacement = new FakeChild(102);
    const children = [old, replacement];
    const fallback = new RecordingTransport();
    const reconnect = { attempts: 1, delayMs: 1 };
    const control = new ControlConnection(
      connection(),
      {
        reconnect,
        subscriptions: [{ format: "#{pane_current_command}", name: "cmd", scope: "all-panes" }],
      },
      false,
      fallback,
      () => takeChild(children),
    );
    reconnect.attempts = 0;
    reconnect.delayMs = 0;
    const events = control.subscribe();
    attach(old);
    await events.ready();
    const first = fallback.requests.map((request) => request.commands[0]?.join(" ") ?? "");
    expect(first.some((command) => command.includes("client-101") && command.includes("-B"))).toBe(
      true,
    );

    const reconnected = events.find((event) => event.kind === "reconnected", { timeoutMs: 1_000 });
    old.emit("error", new Error("broken pipe"));
    old.emit("close", 1);
    await nextTurn();
    await nextTurn();
    attach(replacement);
    expect(await reconnected).toEqual({ attempts: 1, kind: "reconnected" });

    const reissued = fallback.requests
      .map((request) => request.commands[0]?.join(" ") ?? "")
      .filter((command) => command.includes("client-102") && command.includes("-B"));
    expect(reissued).toEqual(["refresh-client -t client-102 -B cmd:%*:#{pane_current_command}"]);

    await control.close();
  });

  test("does not retain a refused subscription for reconnect", async () => {
    const old = new FakeChild(103);
    const replacement = new FakeChild(104);
    const children = [old, replacement];
    const fallback = new RecordingTransport(1);
    const control = new ControlConnection(
      connection(),
      { reconnect: { attempts: 1, delayMs: 0 } },
      false,
      fallback,
      () => takeChild(children),
    );
    attach(old);
    await control.ready();

    await expect(
      control.subscribeFormat({ format: "#{pane_current_command}", name: "cmd" }),
    ).rejects.toThrow("refused");
    expect(fallback.requests).toHaveLength(1);
    fallback.setOutcome(0);

    old.emit("close", 1);
    await nextTurn();
    attach(replacement);
    await control.ready();
    expect(fallback.requests).toHaveLength(1);

    await control.close();
  });

  test("does not accept a subscription before a pending attach", async () => {
    const child = new FakeChild(108);
    const fallback = new GatedTransport();
    const control = new ControlConnection(connection(), {}, false, fallback, () => child);

    const subscription = control.subscribeFormat({
      format: "#{pane_current_command}",
      name: "cmd",
    });
    expect(await promiseState(subscription)).toBe("pending");

    attach(child);
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);
    expect(await promiseState(subscription)).toBe("pending");
    fallback.reply(0, 1);
    await expect(subscription).rejects.toThrow("refused");

    await control.close();
  });

  test("rejects an active subscription when the connection closes", async () => {
    const child = new FakeChild(109);
    const fallback = new GatedTransport();
    const control = new ControlConnection(connection(), {}, false, fallback, () => child);
    attach(child);
    await control.ready();

    const subscription = control.subscribeFormat({
      format: "#{pane_current_command}",
      name: "cmd",
    });
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);
    const settlement = subscription.then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    const closing = control.close();
    const stateAtClose = await Promise.race([
      settlement,
      nextTurn().then(() => "pending" as const),
    ]);

    fallback.reply(0);
    await Promise.allSettled([subscription, closing]);
    expect(stateAtClose).toBe("rejected");
  });

  test("retries uncertain subscription delivery on the replacement child", async () => {
    const old = new FakeChild(110);
    const replacement = new FakeChild(111);
    const children = [old, replacement];
    const replacementOpened = Promise.withResolvers<void>();
    let spawns = 0;
    const fallback = new GatedTransport();
    const control = new ControlConnection(
      connection(),
      { reconnect: { attempts: 1, delayMs: 0 } },
      false,
      fallback,
      () => {
        const child = takeChild(children);
        spawns += 1;
        if (spawns === 2) replacementOpened.resolve();
        return child;
      },
    );
    attach(old);
    await control.ready();

    const subscription = control.subscribeFormat({
      format: "#{pane_current_command}",
      name: "cmd",
    });
    await nextTurn();
    fallback.reject(
      0,
      new TmuxTransportError("subscription delivery became uncertain", {
        delivery: "written",
        kind: "pipe",
      }),
    );
    await replacementOpened.promise;
    attach(replacement);
    await nextTurn();
    expect(fallback.requests).toHaveLength(2);
    expect(await promiseState(subscription)).toBe("pending");
    fallback.reply(1);
    await subscription;

    await control.close();
  });

  test("keeps a same-state change pending across a reconnect microtask", async () => {
    const old = new FakeChild(112);
    const replacement = new FakeChild(113);
    const children = [old, replacement];
    const replacementOpened = Promise.withResolvers<void>();
    let spawns = 0;
    const subscription = { format: "#{pane_current_command}", name: "cmd" } as const;
    const control = new ControlConnection(
      connection(),
      { reconnect: { attempts: 1, delayMs: 0 }, subscriptions: [subscription] },
      false,
      new RecordingTransport(),
      () => {
        const child = takeChild(children);
        spawns += 1;
        if (spawns === 2) replacementOpened.resolve();
        return child;
      },
    );
    attach(old);
    await control.ready();

    const unchanged = control.subscribeFormat(subscription);
    queueMicrotask(() => old.emit("close", 1));
    await replacementOpened.promise;
    const stateDuringReconnect = await promiseState(unchanged);
    attach(replacement);
    await Promise.all([control.ready(), unchanged]);
    await control.close();

    expect(stateDuringReconnect).toBe("pending");
  });

  test("serializes changes to the same subscription name", async () => {
    const child = new FakeChild(106);
    const fallback = new GatedTransport();
    const control = new ControlConnection(connection(), {}, false, fallback, () => child);
    attach(child);
    await control.ready();

    const subscribe = control.subscribeFormat({
      format: "#{pane_current_command}",
      name: "cmd",
    });
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);
    const unsubscribe = control.unsubscribeFormat("cmd");
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);

    fallback.reply(0);
    await subscribe;
    await nextTurn();
    expect(fallback.requests).toHaveLength(2);
    expect(fallback.requests[0]?.commands[0]?.at(-1)).toBe("cmd::#{pane_current_command}");
    expect(fallback.requests[1]?.commands[0]?.at(-1)).toBe("cmd");
    fallback.reply(1);
    await unsubscribe;

    await control.close();
  });

  test("reconciles a replacement queued during attach", async () => {
    const child = new FakeChild(107);
    const fallback = new GatedTransport();
    const control = new ControlConnection(
      connection(),
      { subscriptions: [{ format: "#{session_name}", name: "scope" }] },
      false,
      fallback,
      () => child,
    );
    const ready = control.ready();
    attach(child);
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);

    const replacement = control.subscribeFormat({
      format: "#{pane_current_command}",
      name: "scope",
    });
    await nextTurn();
    expect(fallback.requests).toHaveLength(1);
    fallback.reply(0);
    await nextTurn();
    expect(fallback.requests).toHaveLength(2);
    expect(fallback.requests[0]?.commands[0]?.at(-1)).toBe("scope::#{session_name}");
    expect(fallback.requests[1]?.commands[0]?.at(-1)).toBe("scope::#{pane_current_command}");
    fallback.reply(1);
    await Promise.all([ready, replacement]);

    await control.close();
  });

  test("drops an incomplete pane character across a pause gap", async () => {
    const child = new FakeChild(105);
    const control = new ControlConnection(
      connection(),
      {},
      false,
      new RecordingTransport(),
      () => child,
    );
    const events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(child);
    await events.ready();

    child.stdout.write(Buffer.concat([Buffer.from("%output %1 "), Buffer.from([0xc3, 0x0a])]));
    expect((await iterator.next()).value).toEqual({
      data: "",
      kind: "output",
      paneId: parsePaneId("%1"),
    });
    child.stdout.write("%pause %1\n%continue %1\n%output %1 x\n");
    expect((await iterator.next()).value).toEqual({ kind: "pause", paneId: parsePaneId("%1") });
    expect((await iterator.next()).value).toEqual({ kind: "continue", paneId: parsePaneId("%1") });
    expect((await iterator.next()).value).toEqual({
      data: "x",
      kind: "output",
      paneId: parsePaneId("%1"),
    });

    await iterator.return();
    await control.close();
  });

  test("keeps raw notification boundaries beside UTF-8 carry and bounds subscriber bytes", async () => {
    const child = new FakeChild(115);
    const control = new ControlConnection(
      connection(),
      { maxBufferedOutputBytes: 2, outputBytes: true },
      false,
      new RecordingTransport(),
      () => child,
    );
    const events = control.subscribe();
    const iterator = events[Symbol.asyncIterator]();
    attach(child);
    await events.ready();
    for (const [payload, text] of [
      [[0xc3], ""],
      [[0xa9], "é"],
      [[0xef], ""],
      [[0xbb, 0xbf], "\ufeff"],
    ] as const) {
      child.stdout.write(
        Buffer.concat([Buffer.from("%output %1 "), Buffer.from(payload), Buffer.from("\n")]),
      );
      // eslint-disable-next-line no-await-in-loop -- carry is exercised in notification order.
      expect((await iterator.next()).value).toMatchObject({
        bytes: new Uint8Array(payload),
        data: text,
      });
    }
    child.stdout.write("%output %1 abc\n%output %1 x\n");
    expect((await iterator.next()).value).toMatchObject({
      bytes: new Uint8Array([120]),
      data: "x",
    });
    expect(events.dropped).toBe(1);
    expect(events.droppedOutputBytes).toBe(3);
    const pending = iterator.next();
    await events.close();
    expect(await pending).toMatchObject({ done: true });
    expect(child.kills).toEqual([]);
    await control.close();
  });

  test("rejects invalid raw-byte observation options before spawning", () => {
    let spawns = 0;
    const spawn = (): FakeChild => {
      spawns += 1;
      return new FakeChild(116);
    };
    for (const maxBufferedOutputBytes of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        () =>
          new ControlConnection(
            connection(),
            { maxBufferedOutputBytes, outputBytes: true },
            false,
            undefined,
            spawn,
          ),
      ).toThrow(/maxBufferedOutputBytes/u);
    }
    expect(
      () =>
        new ControlConnection(connection(), { maxBufferedOutputBytes: 4 }, false, undefined, spawn),
    ).toThrow(/requires outputBytes/u);
    expect(spawns).toBe(0);
  });

  test("fails the stream when pane resume fails", async () => {
    await Promise.all(
      [1, new Error("resume transport failed")].map(async (outcome, index) => {
        const child = new FakeChild(106 + index);
        const fallback = new RecordingTransport(outcome);
        const control = new ControlConnection(connection(), {}, false, fallback, () => child);
        const events = control.subscribe();
        attach(child);
        await events.ready();

        const ended = events.find(() => false, { timeoutMs: 1_000 });
        child.stdout.write("%pause %1\n");
        await expect(ended).rejects.toThrow();
        expect(fallback.requests[0]?.commands[0]).toContain("%1:continue");
        await control.close();
      }),
    );
  });

  test("bounds one oversized stderr chunk to its diagnostic tail", async () => {
    const child = new FakeChild(108);
    const control = new ControlConnection(connection(), {}, false, undefined, () => child);
    const ready = control.ready();
    child.stderr.write(Buffer.concat([Buffer.alloc(256 * 1_024, "x"), Buffer.from("tail-marker")]));
    child.emit("close", 1);

    try {
      await ready;
      throw new Error("expected control attachment to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw error;
      expect(error.message.length).toBeLessThanOrEqual(64 * 1_024 + 64);
      expect(error.message).toEndWith("tail-marker");
    }
    await control.close();
  });

  test("bounds one oversized attach diagnostic line", async () => {
    const child = new FakeChild(109);
    const control = new ControlConnection(connection(), {}, false, undefined, () => child);
    const ready = control.ready();
    child.stdout.write(
      Buffer.concat([
        Buffer.from("%begin 1 2 0\n"),
        Buffer.alloc(256 * 1_024, "x"),
        Buffer.from("\n%error 1 2 0\n"),
      ]),
    );
    child.emit("close", 1);

    try {
      await ready;
      throw new Error("expected control attachment to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      if (!(error instanceof Error)) throw error;
      expect(error.message.length).toBeLessThanOrEqual(64 * 1_024 + 64);
    }
    await control.close();
  });

  test("makes concurrent close callers await child retirement", async () => {
    const child = new FakeChild(110, false);
    const control = new ControlConnection(connection(), {}, false, undefined, () => child);
    attach(child);
    await control.ready();

    const first = control.close();
    const second = control.close();
    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);

    child.exitCode = 0;
    child.emit("close", 0);
    await Promise.all([first, second]);
  });

  test("rejects invalid reconnect timing before spawning", () => {
    for (const [field, reconnect] of [
      ["attempts", { attempts: 0 }],
      ["attempts", { attempts: Number.NaN }],
      ["attempts", { attempts: 1.5 }],
      ["delayMs", { attempts: 1, delayMs: -1 }],
      ["delayMs", { attempts: 1, delayMs: Number.POSITIVE_INFINITY }],
      ["delayMs", { attempts: 1, delayMs: 1.5 }],
      ["delayMs", { attempts: 2, delayMs: 1_073_741_824 }],
    ] as const) {
      let spawns = 0;
      expect(
        () =>
          new ControlConnection(connection(), { reconnect }, false, undefined, () => {
            spawns += 1;
            return new FakeChild(110);
          }),
      ).toThrow(field);
      expect(spawns).toBe(0);
    }
  });
});
