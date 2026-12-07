import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { flattenInvocation, guardRequest, MAX_PACKED_ARGV_BYTES } from "../../src/engine.js";
import type {
  DaemonGuard,
  TmuxCommand,
  TmuxCommandResult,
  TmuxEngine,
  TmuxInvocationRequest,
} from "../../src/engine.js";
import {
  TmuxBatchError,
  TmuxCommandError,
  TmuxServerRestartedError,
  TmuxTransportError,
} from "../../src/errors.js";
import { waitForAllPaneText, waitForAnyPaneText } from "../../src/index.js";
import { Server } from "../../src/server.js";

/**
 * An engine that reaches tmux the long way round.
 *
 * `sh -c` is standing in for ssh or `docker exec`: what matters is that the
 * library never spawns tmux itself and everything above the seam — capability
 * binding, acquisition, the graph, queries, mutations — still works. If the
 * seam were at the graph instead, this would have to reimplement framing.
 */
function shellEngine(onInvocation: (argv: readonly string[]) => void): TmuxEngine {
  const run = async (
    executable: string,
    args: readonly string[],
    environment: Readonly<Record<string, string | undefined>> | undefined,
    stdin: Uint8Array | undefined,
  ): Promise<TmuxCommandResult> => {
    onInvocation([executable, ...args]);
    const quoted = [executable, ...args]
      .map((argument) => `'${argument.replaceAll("'", `'\\''`)}'`)
      .join(" ");
    const child = spawn("sh", ["-c", quoted], { env: { ...environment } });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdin.end(stdin === undefined ? undefined : Buffer.from(stdin));
    const code = await new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) => resolve(exitCode ?? -1));
    });
    return {
      cmd: [executable, ...args],
      exitCode: code,
      signal: null,
      stderr: new Uint8Array(Buffer.concat(stderr)),
      stdout: new Uint8Array(Buffer.concat(stdout)),
    };
  };

  return {
    async execute(request: TmuxInvocationRequest) {
      // The obligation an engine is least likely to meet by accident. Dropping
      // it costs nothing until a daemon restarts, and then a handle read before
      // the restart addresses whatever now holds its id. Both halves: the
      // wrapper that makes tmux refuse, and the reply that tells that refusal
      // from the command itself having failed.
      const guarded = guardRequest(request);
      const args = flattenInvocation(guarded.request);
      const packed = [guarded.request.executable, ...args].reduce(
        (total, argument) => total + Buffer.byteLength(argument, "utf8") + 1,
        0,
      );
      if (packed > MAX_PACKED_ARGV_BYTES) throw new Error("invocation is too long for tmux");
      const result = await run(
        guarded.request.executable,
        args,
        guarded.request.environment,
        guarded.request.stdin,
      );
      if (guarded.refusedBy(result.exitCode, result.stderr)) {
        throw new TmuxServerRestartedError("the daemon this handle was read from is gone");
      }
      return result;
    },
  };
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-engine-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "engine" });
        await runWithCleanup(
          () => body(fixture),
          () => fixture.dispose(),
        );
      },
      async () => {
        if (published === undefined) await reapOwnedRunRoot(runRoot);
        done = true;
      },
    );
  } finally {
    if (done) await rm(parent, { force: true, recursive: true });
  }
}

describe("a supplied engine", () => {
  test("group wait joins a losing submitted read and keeps its typed cause", async () => {
    await withServer(async (fixture) => {
      const transport = shellEngine(() => undefined);
      const sent = Promise.withResolvers<void>();
      const cause = new Error("the engine did not receive the losing reply");
      const lost = new TmuxTransportError(cause.message, {
        cause,
        delivery: "written",
        kind: "pipe",
      });
      const heldPane: { id?: string } = {};
      let active = 0;
      const server = new Server({
        engine: {
          async execute(request) {
            const hold = request.commands.some(([name, ...args]) => {
              return (
                name === "capture-pane" && heldPane.id !== undefined && args.includes(heldPane.id)
              );
            });
            if (!hold) return transport.execute(request);
            await transport.execute(request);
            sent.resolve();
            const signal = request.signal;
            if (signal === undefined) throw new Error("the group supplied no cancellation");
            active++;
            try {
              if (signal.aborted) throw lost;
              return await new Promise<never>((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(lost), { once: true });
              });
            } finally {
              active--;
            }
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const missing = (await server.newSession({ shellCommand: "sleep 30" })).panes.one();
      const hit = (
        await server.newSession({ shellCommand: "sleep 0.3; printf 'winner\\n'; exec sleep 30" })
      ).panes.one();
      heldPane.id = missing.id;
      const waiting = waitForAnyPaneText([missing, hit], "winner", {
        concurrency: 2,
        timeoutMs: 3000,
      });
      await sent.promise;
      const result = await waiting;
      expect(result.outcome).toBe("matched");
      expect(result.outcomes[0]).toMatchObject({ delivery: "written", status: "unknown" });
      const unfinished = result.outcomes[0];
      if (unfinished?.status !== "unknown") throw new Error("the losing read has no outcome");
      expect(unfinished.error).toBe(lost);
      expect(active).toBe(0);
    });
  }, 30_000);

  test("group wait keeps a native capture failure received during cancellation", async () => {
    await withServer(async (fixture) => {
      const transport = shellEngine(() => undefined);
      const caller = new AbortController();
      const connection = {
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      };
      const controller = new Server(connection);
      const live = (await controller.newSession({ shellCommand: "sleep 30" })).panes.one();
      let nativeStderr = "";
      const server = new Server({
        ...connection,
        engine: {
          async execute(request) {
            if (!request.commands.some(([name]) => name === "capture-pane")) {
              return transport.execute(request);
            }
            await live.kill();
            const reply = await transport.execute(request);
            expect(reply.exitCode).not.toBe(0);
            nativeStderr = new TextDecoder().decode(reply.stderr).trim();
            caller.abort(new Error("caller stopped while the native failure was returning"));
            return reply;
          },
        },
      });
      const pane = (await server.panes()).one({ id: live.id });

      const result = await waitForAllPaneText([pane], "never", { signal: caller.signal });
      expect(result.outcome).toBe("cancelled");
      const [slot] = result.outcomes;
      expect(slot).toMatchObject({ status: "failed", delivery: "replied" });
      if (slot?.status !== "failed" || !(slot.error instanceof TmuxCommandError)) {
        throw new Error("the native capture failure was discarded");
      }
      expect(nativeStderr).not.toBe("");
      expect(slot.error.stderr.join("\n")).toBe(nativeStderr);
    });
  }, 30_000);

  test.each(["cancelled", "timed_out"] as const)(
    "group wait keeps its first stop (%s) while an engine releases its read",
    async (first) => {
      await withServer(async (fixture) => {
        const transport = shellEngine(() => undefined);
        const entered = Promise.withResolvers<void>();
        const stopping = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const caller = new AbortController();
        const reason = new Error("the caller cancelled");
        const deadlineMs = 350;
        const server = new Server({
          engine: {
            async execute(request) {
              if (!request.commands.some(([name]) => name === "capture-pane")) {
                return transport.execute(request);
              }
              await transport.execute(request);
              entered.resolve();
              const signal = request.signal;
              if (signal === undefined) throw new Error("the group supplied no cancellation");
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
              stopping.resolve();
              await release.promise;
              throw new TmuxTransportError("the submitted capture was cancelled", {
                cause: signal.reason,
                delivery: "written",
                kind: "cancelled",
              });
            },
          },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const pane = (await server.newSession({ shellCommand: "sleep 30" })).panes.one();
        const waiting = waitForAllPaneText([pane, pane], "nothing", {
          concurrency: 1,
          signal: caller.signal,
          timeoutMs: deadlineMs,
        });
        try {
          await entered.promise;
          if (first === "cancelled") {
            caller.abort(reason);
            await delay(deadlineMs + 100);
          } else {
            await stopping.promise;
            caller.abort(reason);
          }
        } finally {
          release.resolve();
        }
        const result = await waiting;
        expect(result.outcome).toBe(first);
        expect(result.outcomes[0]).toMatchObject({ delivery: "written", status: "unknown" });
        const queued = result.outcomes[1];
        if (queued?.status !== "skipped" || !(queued.error instanceof TmuxTransportError)) {
          throw new Error("the queued read has no transport outcome");
        }
        expect(queued.error.kind).toBe(first === "cancelled" ? "cancelled" : "timeout");
        expect(queued.error.cause).toBe(first === "cancelled" ? reason : undefined);
      });
    },
    30_000,
  );

  test("keeps independent batch counts when a write loses its reply", async () => {
    await withServer(async (fixture) => {
      const interrupted = Object.freeze(
        new TmuxTransportError("lost the mutation reply", { delivery: "written", kind: "timeout" }),
      );
      const native = shellEngine(() => undefined);
      const server = new Server({
        engine: {
          async execute(request) {
            const result = await native.execute(request);
            const loseReply = request.commands.some(
              ([name, ...args]) =>
                name === "new-window" && args.some((argument) => argument.startsWith("lost-")),
            );
            if (loseReply && result.exitCode === 0) throw interrupted;
            return result;
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const session = (await server.snapshot()).sessions.one();
      const plan = (name: string) => session.plan.newWindow({ name });
      const first = await server
        .batch([plan("first"), plan("lost-first"), plan("unsent-first")])
        .catch((error: unknown) => error);
      const second = await server
        .batch([plan("second"), plan("third"), plan("lost-second"), plan("unsent-second")])
        .catch((error: unknown) => error);

      expect(first).not.toBe(second);
      for (const [error, applied] of [
        [first, 1],
        [second, 2],
      ] as const) {
        if (!(error instanceof TmuxBatchError)) throw new Error("expected a batch error");
        expect(error).toMatchObject({ applied, phase: "command" });
        expect(error.cause).toBe(interrupted);
      }
      const names = (await server.snapshot()).windows.toArray().map(({ name }) => name);
      expect(names).toContain("lost-first");
      expect(names).toContain("lost-second");
      expect(names).not.toContain("unsent-first");
      expect(names).not.toContain("unsent-second");
    });
  }, 40_000);

  test("frames a shell command over the supplied engine", async () => {
    await withServer(async (fixture) => {
      const requests: TmuxInvocationRequest[] = [];
      const transport = shellEngine(() => undefined);
      const server = new Server({
        engine: {
          async execute(request) {
            requests.push(request);
            return transport.execute(request);
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const session = await server.newSession({ shellCommand: "exec /bin/sh -i" });
      const pane = session.activePane;
      if (pane === undefined) throw new Error("the session has no pane");
      const result = await pane.runCommand("printf '%s' 'engine output'; exit 6", {
        timeoutMs: 5000,
      });
      expect(result).toMatchObject({
        exitStatus: 6,
        outcome: "completed",
        output: "engine output",
        outputComplete: false,
      });
      const dispatch = requests.find(({ commands }) =>
        commands.some(([name]) => name === "send-keys"),
      );
      expect(dispatch?.daemonGuard).toBeDefined();
      expect(dispatch?.timeoutMs).toBeGreaterThan(0);
      expect(dispatch?.timeoutMs).toBeLessThanOrEqual(5000);
      expect(dispatch?.signal).toBeDefined();

      const isGuardedCapture = ([name, ...args]: TmuxCommand): boolean =>
        name === "if-shell" && args.some((arg) => arg.startsWith("'capture-pane' "));
      const capture = requests.find(({ commands }) => commands.some(isGuardedCapture));
      const captureCommand = capture?.commands.find(isGuardedCapture);
      expect(captureCommand?.slice(0, 4)).toEqual(["if-shell", "-t", pane.id, "-F"]);
      expect(captureCommand?.[4]).toContain("#{pane_width}");
      expect(captureCommand?.[5]).toContain(`'capture-pane' '-p' '-t' '${pane.id}'`);
      expect(capture?.daemonGuard).toEqual(dispatch?.daemonGuard);
      expect(capture?.timeoutMs).toBeGreaterThan(0);
      expect(capture?.timeoutMs).toBeLessThanOrEqual(5000);
      expect(capture?.signal).toBeDefined();
    });
  }, 30_000);

  test.each(["cancelled", "timed_out"] as const)(
    "framed command keeps its first stop (%s) during dispatch cleanup",
    async (first) => {
      await withServer(async (fixture) => {
        const transport = shellEngine(() => undefined);
        const entered = Promise.withResolvers<void>();
        const stopping = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const caller = new AbortController();
        const cause = new Error("the caller stopped");
        const timeoutMs = 400;
        const server = new Server({
          engine: {
            async execute(request) {
              if (!request.commands.some(([name]) => name === "send-keys")) {
                return transport.execute(request);
              }
              await transport.execute(request);
              entered.resolve();
              const signal = request.signal;
              if (signal === undefined) throw new Error("the dispatch supplied no cancellation");
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                else signal.addEventListener("abort", () => resolve(), { once: true });
              });
              stopping.resolve();
              await release.promise;
              throw new TmuxTransportError("the submitted dispatch did not get a reply", {
                cause: signal.reason,
                delivery: "written",
                kind: "cancelled",
              });
            },
          },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const pane = (await server.newSession({ shellCommand: "exec /bin/sh -i" })).panes.one();
        const running = pane.runCommand("printf applied", { signal: caller.signal, timeoutMs });
        try {
          await entered.promise;
          if (first === "cancelled") {
            caller.abort(cause);
            await delay(timeoutMs + 100);
          } else {
            await stopping.promise;
            caller.abort(cause);
          }
        } finally {
          release.resolve();
        }
        expect(await running).toMatchObject({
          commandStarted: true,
          delivery: "written",
          outcome: first,
        });
      });
    },
    30_000,
  );

  test("carries the whole library, and the library spawns nothing itself", async () => {
    await withServer(async (fixture) => {
      const invocations: (readonly string[])[] = [];
      const server = new Server({
        engine: shellEngine((argv) => invocations.push(argv)),
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const window = await (await server.snapshot()).sessions.one().newWindow({ name: "remote" });
      expect(window.name).toBe("remote");

      // An engine sees the guard it is obliged to honour, and honouring it is
      // one published call rather than a reimplementation of `if-shell -F`,
      // the unique refusal command, and the stderr that tells a refusal from a
      // failure. What reaches tmux is what the built-in engine would have sent.
      const guards: (DaemonGuard | undefined)[] = [];
      const sent: (readonly string[])[] = [];
      const guarded = new Server({
        engine: {
          execute: (request) => {
            guards.push(request.daemonGuard);
            sent.push(flattenInvocation(guardRequest(request).request));
            return shellEngine(() => undefined).execute(request);
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      await (
        await guarded.snapshot()
      ).windows
        .one({ name: "remote" })
        .setOption("main-pane-width", "81");
      expect(guards.some((guard) => guard !== undefined)).toBe(true);

      // Every list also starts with the version fence, which is a different `if-shell`.
      const wrapped = sent.filter((argv) =>
        argv.some((argument) => argument.includes("libtmux-daemon-restarted")),
      );
      expect(wrapped).not.toBeEmpty();
      for (const argv of wrapped) {
        expect(argv).toContain("-F");
        // The else branch is what makes a refusal visible: tmux answers a false
        // condition with no output and status 0, which reads as a command that
        // printed nothing.
        expect(argv.at(-1)).toContain("libtmux-daemon-restarted");
      }

      const snapshot = await server.snapshot();
      expect(snapshot.windows.count({ name: "remote" })).toBe(1);
      expect(snapshot.panes.count()).toBeGreaterThan(0);

      // Everything reached tmux through the engine, including the version
      // probe and the acquisition — nothing bypassed it.
      expect(invocations.length).toBeGreaterThan(0);
      expect(invocations.every((argv) => argv[0] === fixture.tmuxExecutable)).toBe(true);

      // And acquisition still went as one invocation, which is what keeps a
      // snapshot one instant however far away tmux is.
      const listings = invocations.filter((argv) =>
        argv.some((argument) => argument.startsWith("list-")),
      );
      expect(listings).not.toBeEmpty();
      for (const argv of listings) {
        expect(argv.filter((argument) => argument.startsWith("list-"))).toHaveLength(4);
      }
    });
  }, 60_000);

  test("checks an abbreviated layout without probing the version again", async () => {
    await withServer(async (fixture) => {
      const invocations: (readonly string[])[] = [];
      const server = new Server({
        engine: shellEngine((argv) => invocations.push(argv)),
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      // Only an abbreviation the mirrored names made ambiguous needs the
      // daemon's version at all.
      const ambiguous = [
        { layout: (await server.versionAtLeast("3.5")) ? "main-horizontal-m" : "main-h", panes: 1 },
      ];
      await server.validateLayouts(ambiguous);
      const bound = invocations.length;
      await server.validateLayouts(ambiguous);
      await server.validateLayouts(ambiguous);
      expect(invocations.length).toBe(bound);
    });
  });

  test("refuses the two calls that can only drive a local tmux", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        engine: shellEngine(() => undefined),
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      // Both hold a `tmux -C attach` process open, which this process spawns.
      // An engine exists to put tmux somewhere this process cannot spawn it,
      // so quietly attaching to a local one would run the caller's commands
      // against the wrong machine and report success.
      expect(() => server.watch()).toThrow(/engine/u);
      await expect(server.connect()).rejects.toThrow(/engine/u);
    });
  }, 60_000);

  test("tells two engines apart when they say where they reach", async () => {
    await withServer(async (fixture) => {
      const at = (endpoint: string): Server =>
        new Server({
          engine: { ...shellEngine(() => undefined), endpoint },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

      // Same socket path, different machines. Comparing only the socket is
      // what made these look like one server.
      expect(at("ssh://build-01").equals(at("ssh://build-02"))).toBe(false);
      expect(at("ssh://build-01").equals(at("ssh://build-01"))).toBe(true);
    });
  }, 60_000);

  test("never calls an engine that cannot say where it reaches equal to another", async () => {
    await withServer(async (fixture) => {
      const anonymous = (): Server =>
        new Server({
          engine: shellEngine(() => undefined),
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

      // An engine that declares no endpoint knows something this does not.
      // Answering "same server" from the socket alone is the guess that was
      // wrong; answering "different" costs a caller a comparison they can make
      // themselves.
      expect(anonymous().equals(anonymous())).toBe(false);
    });
  }, 60_000);

  test("holds no permit while it issues another command, even at a ceiling of one", async () => {
    await withServer(async (fixture) => {
      // Every path that issues a command while another is in flight deadlocks
      // here if one exists, so a ceiling of one is the test rather than a
      // configuration nobody uses.
      const server = new Server({
        environment: fixture.controllerEnvironment,
        maxInFlight: 1,
        socketPath: fixture.socketPath,
        timeoutMs: 30_000,
        tmuxBin: fixture.tmuxExecutable,
      });

      expect((await server.version()).raw).not.toBe("");
      const session = (await server.snapshot()).sessions.one();
      const [first, second] = await server.batch([
        session.plan.newWindow({ name: "ceiling-one" }),
        session.plan.newWindow({ name: "ceiling-two" }),
      ]);
      expect([first.name, second.name]).toEqual(["ceiling-one", "ceiling-two"]);

      const captures = await Promise.all(
        (await server.snapshot()).panes.toArray().map(async (pane) => pane.capture()),
      );
      expect(captures.length).toBeGreaterThan(1);
    });
  }, 60_000);
});
