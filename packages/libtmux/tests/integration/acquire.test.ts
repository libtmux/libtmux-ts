import { describe, expect, test } from "bun:test";
import { access, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { executeGuardedListGroup } from "../../src/_internal/codec/guarded_listing.js";
import {
  acquireServerCapabilities,
  acquireServerGraph,
  daemonIdentityOf,
} from "../../src/_internal/operations/acquire.js";
import { prepareInvocationRequest } from "../../src/_internal/operations/request.js";
import { TmuxConnection } from "../../src/_internal/runtime/connection.js";
import { createRuntimeContext, lastObservedDaemon } from "../../src/_internal/runtime/context.js";
import type { RuntimeContext } from "../../src/_internal/runtime/context.js";
import { parseSessionId, parseWindowId } from "../../src/_internal/runtime/ids.js";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import type { CommandRequest, CommandTransport } from "../../src/_internal/transport/types.js";
import type { ConnectionAlias, DaemonEpoch, WindowId } from "../../src/common.js";
import { Server } from "../../src/server.js";
import { probeMarker } from "../support/version_probe.js";

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class GatedTransport implements CommandTransport {
  readonly #raw = new NodeSpawnTransport({ terminationGraceMs: 100 });
  #afterCapabilityProbe: ((probe: number) => Promise<void>) | undefined;
  #holdNext:
    | {
        readonly captured: ReturnType<typeof deferred>;
        readonly release: ReturnType<typeof deferred>;
      }
    | undefined;
  capabilityProbes = 0;
  invocations = 0;

  async execute(request: CommandRequest) {
    if (probeMarker(request) !== undefined) {
      const result = await this.#raw.execute(request);
      this.capabilityProbes += 1;
      await this.#afterCapabilityProbe?.(this.capabilityProbes);
      return result;
    }
    this.invocations += 1;
    const result = await this.#raw.execute(request);
    const hold = this.#holdNext;
    if (hold !== undefined) {
      this.#holdNext = undefined;
      hold.captured.resolve();
      await hold.release.promise;
    }
    return result;
  }

  afterCapabilityProbe(callback: (probe: number) => Promise<void>): void {
    this.#afterCapabilityProbe = callback;
  }

  holdNextInvocation(): { readonly captured: Promise<void>; readonly release: () => void } {
    const captured = deferred();
    const release = deferred();
    this.#holdNext = { captured, release };
    return { captured: captured.promise, release: release.resolve };
  }
}

async function restartServer(controller: Server, sessionName: string): Promise<void> {
  await controller.cmd("kill-server").catch(() => undefined);
  const deadline = Date.now() + 5_000;
  // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature.
  while (await controller.isAlive()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for tmux to exit");
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  await controller.cmd("new-session", ["-d", "-s", sessionName], { target: null });
}

async function withRestartableServer(
  body: (fixture: {
    readonly controller: Server;
    readonly runtime: RuntimeContext;
    readonly transport: GatedTransport;
  }) => Promise<void>,
): Promise<void> {
  const directory = await makeTestDirectory("ltx-acquire-order-");
  const socketPath = join(directory, "s");
  const tmuxBin = process.env.LIBTMUX_TMUX_BIN ?? "tmux";
  const environment = Object.freeze({ ...process.env });
  const controller = new Server({
    engine: new NodeSpawnTransport(),
    environment,
    socketPath,
    tmuxBin,
  });
  const transport = new GatedTransport();
  const runtime = createRuntimeContext({
    connection: new TmuxConnection({ environment, executable: tmuxBin, socketPath }),
    connectionAlias: "acquisition-order" as ConnectionAlias,
    daemonEpoch: 0 as DaemonEpoch,
    transport,
  });
  try {
    await controller.cmd("new-session", ["-d", "-s", "before"], { target: null });
    await body({ controller, runtime, transport });
  } finally {
    await controller.cmd("kill-server").catch(() => undefined);
    await rm(directory, { force: true, recursive: true });
  }
}

function runtimeFor(
  server: TestServer,
  observe: (request: CommandRequest) => void = () => undefined,
): RuntimeContext {
  const raw = new NodeSpawnTransport({ terminationGraceMs: 100 });
  const transport: CommandTransport = {
    execute(request) {
      observe(request);
      return raw.execute(request);
    },
  };
  return createRuntimeContext({
    connection: new TmuxConnection({
      environment: server.controllerEnvironment,
      executable: server.tmuxExecutable,
      socketPath: server.socketPath,
    }),
    connectionAlias: server.logicalSocketName as ConnectionAlias,
    daemonEpoch: 0 as DaemonEpoch,
    transport,
  });
}

async function withServer(body: (server: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-acquire-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const server = await TestServer.create({ runRoot, sessionName: "acquire" });
        await runWithCleanup(
          () => body(server),
          () => server.dispose(),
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

describe("server graph acquisition", () => {
  test("requires one complete daemon identity across every captured row", () => {
    const daemon = { pid: "101", start_time: "202" };

    expect(daemonIdentityOf(daemon, [[], []])).toEqual({ pid: "101", startTime: "202" });
    expect(daemonIdentityOf(daemon, [[daemon], [daemon]])).toEqual({
      pid: "101",
      startTime: "202",
    });
    expect(() => daemonIdentityOf({ pid: null, start_time: null }, [[]])).toThrow(
      "incomplete daemon identity",
    );
    for (const rows of [
      [[{ pid: "101", start_time: null }]],
      [[{ pid: null, start_time: "202" }]],
      [[{ pid: null, start_time: null }]],
      [[daemon], [{ pid: "303", start_time: "202" }]],
      [[daemon, { pid: "101", start_time: "404" }]],
    ]) {
      expect(() => daemonIdentityOf(daemon, rows)).toThrow(/daemon identity/u);
    }
  });

  test("builds the whole session, window, and pane graph", async () => {
    await withServer(async (server) => {
      await server.executeText(["new-window", "-d", "-t", server.sessionName, "-n", "editor"]);
      await server.executeText(["split-window", "-d", "-t", `${server.sessionName}:editor`]);

      const graph = await acquireServerGraph(runtimeFor(server));

      expect(graph.sessions.map(({ ref }) => ref.id)).toEqual([parseSessionId(server.sessionId)]);
      expect(graph.windows.length).toBe(2);
      expect(graph.panes.length).toBe(3);
    });
  }, 30_000);

  test("captures a live daemon whose complete graph has no rows", async () => {
    await withServer(async (server) => {
      await server.executeText(["set-option", "-s", "exit-empty", "off"]);
      await server.executeText(["kill-session", "-t", server.sessionName]);

      const graph = await acquireServerGraph(runtimeFor(server));
      const daemon = graph.capture.daemon;
      const publicServer = new Server({
        environment: server.controllerEnvironment,
        socketPath: server.socketPath,
        tmuxBin: server.tmuxExecutable,
      });
      const publicIdentity = await publicServer.daemonIdentity();
      const snapshot = await publicServer.snapshot();
      const capabilities = await publicServer.capabilities();

      expect(daemon).toBeDefined();
      if (daemon === undefined) throw new Error("zero-row capture omitted its daemon identity");
      expect(daemon.pid).toBe(String(server.daemonIdentity.pid));
      expect(daemon.startTime).toMatch(/^\d+$/u);
      expect(publicIdentity).toEqual(daemon);
      expect(snapshot.daemonIdentity).toEqual(daemon);
      expect(snapshot.capabilities.daemonIdentity).toEqual(daemon);
      expect(capabilities).toEqual(snapshot.capabilities);
      expect(snapshot.sessions.length).toBe(0);
      expect(graph.records).toEqual([]);
    });
  }, 30_000);

  test("gives every model its own records so selections have members", async () => {
    await withServer(async (server) => {
      await server.executeText(["new-window", "-d", "-t", server.sessionName, "-n", "editor"]);

      const graph = await acquireServerGraph(runtimeFor(server));
      const models = graph.records.map(({ model }) => model);

      expect(models.filter((model) => model === "session")).toHaveLength(1);
      expect(models.filter((model) => model === "window")).toHaveLength(2);
      expect(models.filter((model) => model === "pane")).toHaveLength(2);
    });
  }, 30_000);

  test("daemonIdentity sees a restart without listing server objects", async () => {
    await withRestartableServer(async ({ controller }) => {
      const listed: string[] = [];
      const server = new Server({
        onInvocation: ({ commands }) => {
          for (const [name] of commands) {
            if (name?.startsWith("list-")) listed.push(name);
          }
        },
        socketPath: controller.socketPath!,
        tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux",
      });

      const before = await server.daemonIdentity();
      expect(before).toEqual((await controller.snapshot()).daemonIdentity);
      await restartServer(controller, "after");
      const after = await server.daemonIdentity();
      expect(after).not.toEqual(before);
      expect(after).toEqual((await controller.snapshot()).daemonIdentity);
      expect(Object.isFrozen(after)).toBe(true);
      expect(listed).toEqual([]);
    });
  }, 30_000);

  test("issues one listing per model regardless of topology", async () => {
    await withServer(async (server) => {
      for (const name of ["editor", "shell", "logs"]) {
        // eslint-disable-next-line no-await-in-loop -- tmux assigns window indexes in creation order, so these cannot race.
        await server.executeText(["new-window", "-d", "-t", server.sessionName, "-n", name]);
      }

      const listed: string[] = [];
      const graph = await acquireServerGraph(
        runtimeFor(server, (request) => {
          for (const command of request.commands) {
            if (command[0].startsWith("list-")) listed.push(command[0]);
          }
        }),
      );

      expect(listed.toSorted()).toEqual([
        "list-clients",
        "list-panes",
        "list-sessions",
        "list-windows",
      ]);
      expect(graph.windows.length).toBe(4);
    });
  }, 30_000);

  test("reads every listing in one tmux invocation", async () => {
    await withServer(async (server) => {
      let singles = 0;
      let groups = 0;
      const raw = new NodeSpawnTransport({ terminationGraceMs: 100 });
      const runtime = createRuntimeContext({
        connection: new TmuxConnection({
          environment: server.controllerEnvironment,
          executable: server.tmuxExecutable,
          socketPath: server.socketPath,
        }),
        connectionAlias: server.logicalSocketName as ConnectionAlias,
        daemonEpoch: 0 as DaemonEpoch,
        transport: {
          execute(request) {
            if (request.commands.length === 1) singles += 1;
            else groups += 1;
            return raw.execute(request);
          },
        },
      });

      await acquireServerGraph(runtime);

      // One acquisition invocation, and the only single is the version probe. Four
      // separate listings would be four clients with four command queues, which
      // is what let a capture hold rows from two different topologies.
      expect({ groups, singles }).toEqual({ groups: 1, singles: 1 });
    });
  }, 30_000);

  for (const [fault, stdout, reads] of [
    ["empty", "", 2],
    ["prefix", "ltx", 2],
    ["before pid", "ltxI\n", 2],
    ["before start time", "ltxI12;\n", 2],
    ["no newline", "ltxI12;34", 2],
    ["repeated", "ltxI12;", 2],
    ["cancelled", "ltxI\n", 1],
    ["no target", "", 1],
    ["wrong tag", "other", 1],
    ["leading byte order mark", "\uFEFFltxI12;", 1],
    ["bad pid", "ltxI0;", 1],
    ["wrong separator", "ltxI12:34\n", 1],
    ["missing separator", "ltxI12\n", 1],
  ] as const) {
    test(`snapshot after a short daemon identity (${fault})`, async () => {
      await withServer(async (fixture) => {
        const raw = new NodeSpawnTransport();
        const controller = new AbortController();
        let captures = 0;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            async execute(request) {
              const result = await raw.execute(request);
              if (!request.commands.some(([name]) => name === "list-sessions")) return result;
              captures++;
              if (captures > 1 && fault !== "repeated") return result;
              if (fault === "cancelled") controller.abort();
              const encoder = new TextEncoder();
              if (fault === "no target") {
                return {
                  ...result,
                  exitCode: 1,
                  stdout: encoder.encode(stdout),
                  stderr: encoder.encode("no current target\n"),
                };
              }
              return { ...result, stdout: encoder.encode(stdout) };
            },
          },
        });

        const snapshot = server.snapshot({ signal: controller.signal });
        if (fault === "no target") {
          await expect(snapshot).rejects.toThrow("no current target");
        } else if (reads === 2 && fault !== "repeated") {
          expect((await snapshot).sessions.count()).toBe(1);
        } else {
          await expect(snapshot).rejects.toMatchObject({ code: "FormatProtocolError" });
        }
        expect(captures).toBe(reads);
      });
    }, 30_000);
  }

  for (const [fault, expectedCaptures] of [
    ["empty", 2],
    ["first", 2],
    ["last", 2],
    ["repeated", 2],
    ["aborted", 1],
    ["corrupt", 1],
    ["escaped", 1],
    ["missing newline", 1],
  ] as const) {
    test(`snapshot after a short listing row (${fault})`, async () => {
      await withServer(async (fixture) => {
        const connection = {
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        };
        const live = new Server(connection);
        if (fault === "first") await live.newSession({ name: "second" });
        const raw = new NodeSpawnTransport();
        const controller = new AbortController();
        let captures = 0;
        const server = new Server({
          ...connection,
          engine: {
            async execute(request) {
              const result = await raw.execute(request);
              if (!request.commands.some(([name]) => name === "list-sessions")) return result;
              captures += 1;
              if (captures > 1 && fault !== "repeated") return result;

              // tmux stops expanding at a field boundary but still writes the newline.
              const bytes = result.stdout;
              const start = bytes.indexOf(0x0a) + 1;
              const end = bytes.indexOf(0x0a, start);
              const cut = fault === "empty" ? start : bytes.indexOf(0x3b, start) + 1;
              const suffix = bytes.subarray(fault === "missing newline" ? end + 1 : end);
              const stdout = new Uint8Array(cut + suffix.length);
              stdout.set(bytes.subarray(0, cut));
              stdout.set(suffix, cut);
              if (fault === "corrupt") stdout[cut - 1] = 0x78;
              if (fault === "escaped") stdout[cut - 2] = 0x5c;
              if (fault === "aborted") controller.abort();
              if (fault === "empty" || fault === "first" || fault === "last") {
                await live.newSession({ name: "later" });
              }
              return { ...result, stdout };
            },
          },
        });

        const result = server.snapshot({ signal: controller.signal });
        if (fault === "empty" || fault === "first" || fault === "last") {
          const snapshot = await result;
          expect(snapshot.sessions.exists({ name: "later" })).toBe(true);
          const count = fault === "first" ? 3 : 2;
          expect(snapshot.sessions.count()).toBe(count);
          expect(snapshot.windows.count()).toBe(count);
          expect(snapshot.panes.count()).toBe(count);
        } else {
          await expect(result).rejects.toMatchObject({ code: "FormatProtocolError" });
        }
        expect(captures).toBe(expectedCaptures);
      });
    }, 30_000);
  }

  test("carries cancellation through snapshot and daemon acquisition", async () => {
    await withServer(async (fixture) => {
      const requests: CommandRequest[] = [];
      const raw = new NodeSpawnTransport({ terminationGraceMs: 100 });
      const controller = new AbortController();
      const server = new Server({
        colors: 256,
        engine: {
          execute(request) {
            requests.push(request);
            return raw.execute(request);
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const snapshot = await server.snapshot({ signal: controller.signal });

      expect(snapshot.daemonIdentity.pid).toBe(String(fixture.daemonIdentity.pid));
      expect(snapshot.daemonIdentity.startTime).toMatch(/^\d+$/u);
      expect(Object.isFrozen(snapshot.daemonIdentity)).toBe(true);
      // The version probe, then the version fence, the identity read and four listings.
      expect(requests.map(({ commands }) => commands.length)).toEqual([1, 6]);
      expect(requests.every(({ globalArgs }) => globalArgs?.includes("-2"))).toBe(true);
      expect(requests[0]?.signal).toBeDefined();
      expect(requests[0]?.signal).not.toBe(controller.signal);
      expect(requests[1]?.signal).toBe(controller.signal);
      controller.abort();
      await expect(server.daemonIdentity({ signal: controller.signal })).rejects.toThrow();
      expect(requests).toHaveLength(2);
    });
  }, 30_000);

  test("demultiplexes a later listing after an empty middle listing", async () => {
    await withServer(async (server) => {
      const runtime = runtimeFor(server);
      const { listings } = await executeGuardedListGroup({
        capabilities: runtime.capabilities,
        connection: runtime.connection,
        listings: [
          { listCommand: "list-sessions" },
          { listCommand: "list-clients" },
          { listCommand: "list-windows", listExtraArgs: ["-a"] },
        ],
        transport: runtime.transport,
      });
      const [sessions, clients, windows] = listings;

      expect(sessions).toHaveLength(1);
      expect(clients).toEqual([]);
      expect(windows).toHaveLength(1);
    });
  }, 30_000);

  test("returns one result for structural and literal semicolons", async () => {
    await withServer(async (server) => {
      const runtime = runtimeFor(server);
      const result = await runtime.transport.execute(
        prepareInvocationRequest(runtime.connection, [
          ["display-message", "-p", "literal;"],
          ["display-message", "-p", "second"],
        ]),
      );

      expect(result.exitCode).toBe(0);
      expect(new TextDecoder().decode(result.stdout)).toBe("literal;\nsecond\n");
    });
  }, 30_000);

  test("discards a delayed observation from the previous daemon", async () => {
    await withRestartableServer(async ({ controller, runtime, transport }) => {
      const baseline = await acquireServerGraph(runtime);
      const oldDaemon = baseline.capture.daemon;
      const held = transport.holdNextInvocation();
      const older = acquireServerGraph(runtime).then((graph) => ({
        graph,
        runtimeEpoch: runtime.daemonEpoch,
      }));
      await held.captured;

      await restartServer(controller, "after");
      const newer = acquireServerGraph(runtime).then((graph) => ({
        graph,
        runtimeEpoch: runtime.daemonEpoch,
      }));
      const newerResult = await newer.finally(held.release);

      const olderResult = await older;
      expect(olderResult.graph.capture.epoch).toBe(olderResult.runtimeEpoch);
      expect(newerResult.graph.capture.epoch).toBe(newerResult.runtimeEpoch);
      expect(olderResult.graph.capture.daemon).toEqual(lastObservedDaemon(runtime));
      expect(newerResult.graph.capture.daemon).toEqual(lastObservedDaemon(runtime));
      expect(newerResult.graph.capture.daemon).not.toEqual(oldDaemon);
      expect(runtime.daemonEpoch).toBe(1 as DaemonEpoch);
      expect(newerResult.graph).not.toBe(olderResult.graph);
    });
  }, 30_000);

  test("rebinds first capabilities when their daemon differs from the capture", async () => {
    await withRestartableServer(async ({ controller, runtime, transport }) => {
      transport.afterCapabilityProbe(async (probe) => {
        if (probe === 1) await restartServer(controller, "after-probe");
      });

      const graph = await acquireServerGraph(runtime);

      expect(transport.capabilityProbes).toBe(2);
      expect(transport.invocations).toBe(2);
      expect(graph.capture.daemon).toEqual(lastObservedDaemon(runtime));
      expect(graph.capture.epoch).toBe(1 as DaemonEpoch);
      expect(runtime.daemonEpoch).toBe(1 as DaemonEpoch);
    });
  }, 30_000);

  test("does not return a delayed capability report from a replaced daemon", async () => {
    await withRestartableServer(async ({ controller, runtime, transport }) => {
      const baseline = await acquireServerCapabilities(runtime);
      const held = transport.holdNextInvocation();
      const delayed = acquireServerCapabilities(runtime);
      try {
        await held.captured;
        await restartServer(controller, "capabilities-after");
        const current = await acquireServerCapabilities(runtime).finally(held.release);
        const retried = await delayed;
        expect(current.daemonIdentity).not.toEqual(baseline.daemonIdentity);
        expect(retried.daemonIdentity).toEqual(current.daemonIdentity);
        expect(retried.daemonEpoch).toBe(current.daemonEpoch);
        expect(retried.fingerprint).toBe(current.fingerprint);
      } finally {
        held.release();
        await delayed.catch(() => undefined);
      }
    });
  }, 30_000);

  test("stops after two capability and capture conflicts", async () => {
    await withRestartableServer(async ({ controller, runtime, transport }) => {
      transport.afterCapabilityProbe((probe) => restartServer(controller, `after-probe-${probe}`));

      await expect(acquireServerGraph(runtime)).rejects.toThrow(
        "daemon changed repeatedly during acquisition",
      );
      expect(transport.capabilityProbes).toBe(2);
      expect(transport.invocations).toBe(2);
      expect(lastObservedDaemon(runtime)).toBeUndefined();
      expect(runtime.daemonEpoch).toBe(2 as DaemonEpoch);
    });
  }, 30_000);

  test("holds one topology while the server changes under it", async () => {
    await withServer(async (server) => {
      const runtime = runtimeFor(server);
      const churnServer = new Server({
        environment: server.controllerEnvironment,
        socketPath: server.socketPath,
        tmuxBin: server.tmuxExecutable,
      });
      for (let sample = 0; sample < 24; sample += 1) {
        // Each read races one change. Either side of it is a valid graph.
        // eslint-disable-next-line no-await-in-loop -- finish the pair before reversing the change.
        const [graph] = await Promise.all([
          acquireServerGraph(runtime),
          sample % 2 === 0
            ? churnServer.cmd("new-window", ["-d", "-t", `${server.sessionName}:`])
            : churnServer.cmd("kill-window", ["-t", `${server.sessionName}:$`]),
        ]);
        const windows = new Set(graph.windows.map(({ ref }) => ref.id));
        const paned = new Set(
          graph.records
            .filter((record) => record.model === "pane")
            .map((record) => record.scalars.window_id)
            .filter((id): id is WindowId => id !== null && id !== ""),
        );
        expect(paned).toEqual(windows);
      }
    });
  }, 30_000);

  test("keeps one window entity with two winlinks when a window is linked twice", async () => {
    await withServer(async (server) => {
      await server.executeText(["new-session", "-d", "-s", "other"]);
      const created = await server.executeText([
        "new-window",
        "-d",
        "-P",
        "-F",
        "#{window_id}",
        "-t",
        server.sessionName,
        "-n",
        "shared",
      ]);
      const rawWindowId = created.stdout[0];
      if (rawWindowId === undefined) throw new Error("tmux did not return the created window id");
      const windowId = parseWindowId(rawWindowId);
      await server.executeText(["link-window", "-s", windowId, "-t", "other:9"]);

      const graph = await acquireServerGraph(runtimeFor(server));

      expect(graph.windows.filter(({ ref }) => ref.id === windowId)).toHaveLength(1);
      expect(graph.winlinks.filter(({ ref }) => ref.windowId === windowId)).toHaveLength(2);
    });
  }, 30_000);
});

test("a private server uses the supplied environment and owns its socket", async () => {
  await Server.withPrivate(async (outer) => {
    await outer.newSession({ name: "work", shellCommand: "cat" });
    await Server.withPrivate(
      async (inner) => {
        expect(inner.socketPath).not.toBe(outer.socketPath);
        await inner.newSession({ name: "work", shellCommand: "cat" });
        expect(await inner.getEnvironment("LTX_PRIVATE_INPUT")).toBe("a b");
      },
      {
        environment: {
          ...process.env,
          LIBTMUX_SOCKET_PATH: outer.socketPath,
          LTX_PRIVATE_INPUT: "a b",
        },
      },
    );
    expect(await outer.hasSession("work")).toBe(true);
  });
}, 10_000);

test("concurrent private scopes can reuse session names and remove only their own sockets", async () => {
  let outerSocket = "";
  let innerSocket = "";
  const failure = new Error("inner workload");
  await Server.withPrivate(async (outer) => {
    outerSocket = outer.socketPath!;
    await outer.newSession({ name: "work", shellCommand: "cat" });
    const result = Server.withPrivate(async (inner) => {
      innerSocket = inner.socketPath!;
      expect(innerSocket).not.toBe(outerSocket);
      await inner.newSession({ name: "work", shellCommand: "cat" });
      throw failure;
    });
    await expect(result).rejects.toBe(failure);
    await expect(access(dirname(innerSocket))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await outer.hasSession("work")).toBe(true);
  });
  await expect(access(dirname(outerSocket))).rejects.toMatchObject({ code: "ENOENT" });
}, 10_000);
