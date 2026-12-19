import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  makeTestDirectory,
  runWithCleanup,
  TestServer,
  withOwnedRunRoot,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import type { TmuxInvocationRequest } from "../../src/engine.js";
import * as libtmux from "../../src/index.js";
import { testControl, tmuxReaches } from "../support/tmux_release.js";

async function withFixture(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  await withOwnedRunRoot("ltx-lifecycle-", async (runRoot) => {
    const fixture = await TestServer.create({ runRoot, sessionName: "borrowed" });
    await runWithCleanup(
      () => body(fixture),
      () => fixture.dispose(),
    );
  });
}

function fixtureServer(
  fixture: TestServer,
  options: Pick<libtmux.ServerOptions, "onInvocation"> = {},
): libtmux.Server {
  return new libtmux.Server({
    ...options,
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function checkGenerationGuard(
  endpoint: libtmux.Server,
  server: libtmux.Server,
): Promise<void> {
  const owner = await libtmux.ownSession(server, { name: "owned" });
  const identity = await endpoint.daemonIdentity();
  const option = "@libtmux_owner_generation";
  const { generation } = owner.receipt.daemon;
  const changed = (generation === "a".repeat(32) ? "b" : "a").repeat(32);
  await endpoint.setOption(option, changed);
  expect(await endpoint.daemonIdentity()).toEqual(identity);

  // Check the receipt on a read before asking it to authorize destruction.
  await expect(owner.value.server.snapshot()).rejects.toBeInstanceOf(
    libtmux.TmuxServerRestartedError,
  );
  const bodyError = new Error("the body failed");
  const failure = await libtmux
    .withOwned(owner, () => Promise.reject(bodyError))
    .catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  expect(failure.errors[0]).toBe(bodyError);
  expect(failure.errors[1]).toBeInstanceOf(libtmux.TmuxServerRestartedError);
  expect(failure.cause).toBe(failure.errors[1]);
  expect(owner.state).toMatchObject({ attempts: 1, status: "failed" });
  expect(await endpoint.hasSession("owned")).toBe(true);

  await endpoint.setOption(option, generation);
  await owner.dispose();
  expect(owner.state).toEqual({ attempts: 2, status: "cleaned" });
  expect(await endpoint.hasSession("owned")).toBe(false);
  expect(await endpoint.hasSession("borrowed")).toBe(true);
}

describe("resource ownership", () => {
  test("lets owned creation start tmux and caps no-start cleanup", async () => {
    const dir = await makeTestDirectory("ltx-lifecycle-");
    const transport = new NodeSpawnTransport();
    const requests: TmuxInvocationRequest[] = [];
    const server = new libtmux.Server({
      configFile: "/dev/null",
      socketPath: join(dir, "tmux.sock"),
      timeoutMs: 5_000,
      engine: {
        execute(request) {
          requests.push(request);
          return transport.execute(request);
        },
      },
    });
    const options = { name: "owned" };
    await runWithCleanup(
      async () => {
        // No public bag can ask for the cleanup's no-start flag.
        const smuggled = { ...options, noStart: true };
        await expect(libtmux.ownSession(server, smuggled)).rejects.toThrow(
          new TypeError('ownSession: unknown option "noStart"'),
        );
        expect(requests).toEqual([]);
        const acquired = await libtmux.ownSession(server, options).then(
          (owner) => ({ owner }),
          (cause: unknown) => ({ cause }),
        );
        const creation = requests.find((request) =>
          request.commands.some(([command]) => command === "start-server"),
        );
        expect(creation?.globalArgs[0]).toBe("-u");
        if ("cause" in acquired) throw acquired.cause;

        // Keep the fixture alive while disposing its owned session.
        await server.newSession({ name: "borrowed" });
        await server.version();
        requests.length = 0;
        await acquired.owner.dispose();
        expect(
          requests
            .filter((request) =>
              request.commands.some(
                ([command]) => command === "list-sessions" || command === "kill-session",
              ),
            )
            .map(({ globalArgs, timeoutMs }) => [globalArgs[0], timeoutMs]),
        ).toEqual([
          ["-N", 30_000],
          ["-N", 30_000],
        ]);
        expect(acquired.owner.state).toEqual({ attempts: 1, status: "cleaned" });
      },
      async () => {
        if (await server.isAlive()) await server.kill();
        await rm(dir, { recursive: true });
      },
    );
  }, 60_000);

  test("one concurrent caller owns creation and reuse leaves a borrowed session alive", async () => {
    await withFixture(async (fixture) => {
      const server = fixtureServer(fixture);
      const [one, two, borrowed] = await Promise.all([
        libtmux.findOrCreateSession(server, "owned"),
        libtmux.findOrCreateSession(server, "owned"),
        libtmux.findOrCreateSession(server, "borrowed"),
      ]);
      expect(one.created).toBe(true);
      expect(two.created).toBe(false);
      expect(borrowed.created).toBe(false);
      expect(two.value.id).toBe(one.value.id);
      expect("owner" in borrowed).toBe(false);
      if (!one.created) throw new Error("the first call did not create a session");
      const first = one.owner.dispose();
      expect(one.owner.dispose()).toBe(first);
      await first;
      await one.owner.dispose();
      expect(one.owner.state).toEqual({ attempts: 1, status: "cleaned" });
      expect(await server.hasSession("borrowed")).toBe(true);
      expect(await server.hasSession("owned")).toBe(false);
    });
  }, 60_000);

  test("cancellation after a creation reply cleans up only that creation", async () => {
    await withFixture(async (fixture) => {
      const controller = new AbortController();
      const server = fixtureServer(fixture, {
        onInvocation: (report) => {
          if (report.commands.some((command) => command.join(" ").includes("'new-session'"))) {
            controller.abort();
          }
        },
      });
      await expect(
        libtmux.ownSession(server, { name: "cancelled", signal: controller.signal }),
      ).rejects.toMatchObject({ code: "TmuxAcquisitionError", outcome: "rolled_back" });
      expect(controller.signal.aborted).toBe(true);
      expect(await server.hasSession("cancelled")).toBe(false);
      expect(await server.hasSession("borrowed")).toBe(true);
    });
  }, 60_000);

  test("a lost reply leaves a creation for inspection without an owner", async () => {
    await withFixture(async (fixture) => {
      const transport = new NodeSpawnTransport();
      const server = new libtmux.Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
        engine: {
          async execute(request) {
            const result = await transport.execute(request);
            if (
              result.exitCode === 0 &&
              request.commands.some((command) => command.join(" ").includes("'new-session'"))
            ) {
              throw new libtmux.TmuxTransportError("creation reply was lost", {
                delivery: "written",
                kind: "pipe",
              });
            }
            return result;
          },
        },
      });
      const error = await libtmux
        .ownSession(server, { name: "inspect" })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(libtmux.TmuxAcquisitionError);
      if (!(error instanceof libtmux.TmuxAcquisitionError)) throw error;
      expect(error).toMatchObject({ outcome: "unknown", receipt: undefined });
      await expect(error.retryCleanup()).rejects.toThrow("no known resource");
      const borrowed = fixtureServer(fixture);
      expect(await borrowed.hasSession("inspect")).toBe(true);
      expect(await borrowed.hasSession("borrowed")).toBe(true);
    });
  }, 60_000);

  test("pane identity reads every local value and excludes inherited matches", async () => {
    await withFixture(async (fixture) => {
      const reads: number[] = [];
      const server = fixtureServer(fixture, {
        onInvocation: ({ commands }) => {
          const count = commands.filter(([name]) => name === "show-options").length;
          if (count !== 0) reads.push(count);
        },
      });
      const window = (await server.windows()).one();
      await window.resize({ height: 120, width: 100 });
      const first = window.panes.one();
      const split = () => first.plan.split({ direction: libtmux.PaneDirection.Below, size: "10%" });
      const [empty, trimmed, prefixed, literal, worker] = await server.batch([
        split(),
        split(),
        split(),
        split(),
        split(),
      ]);
      const identity = { option: "@role", value: 'build "λ"\\n\n%0 worker\n' };
      await window.setOption(identity.option, identity.value);
      await empty.setOption(identity.option, "");
      await trimmed.setOption(identity.option, identity.value.trimEnd());
      await prefixed.setOption(identity.option, "other\n" + identity.value);
      await literal.setOption(identity.option, "#{pane_id}");
      await worker.setOption(identity.option, identity.value);
      const expected = tmuxReaches("3.8") ? [6] : [1, 1, 1, 1, 1, 1];

      const reused = await libtmux.findOrCreatePane(window, identity);
      expect(reused.created).toBe(false);
      expect(reused.value.id).toBe(worker.id);
      expect(reads.splice(0)).toEqual(expected);

      await first.setOption(identity.option, identity.value);
      await rejects(libtmux.findOrCreatePane(window, identity), libtmux.MultipleMatchesError);
      expect(reads.splice(0)).toEqual(expected);

      await first.unsetOption(identity.option);
      await worker.unsetOption(identity.option);
      const result = await libtmux.findOrCreatePane(window, identity);
      if (!result.created) throw new Error("an inherited value matched a pane");
      await using owner = result.owner;
      expect(reads).toEqual(expected);
      expect((await owner.value.showOptions()).get(identity.option)).toBe(identity.value);
    });
  }, 60_000);

  test("owns new panes at the linked placement they came from", async () => {
    await withFixture(async (fixture) => {
      const server = fixtureServer(fixture);
      const source = (await server.windows()).one();
      await source.link({ index: 9 });
      const linked = (await server.windows()).one({ index: 9 });
      await using split = await libtmux.ownPane(linked);
      const result = await libtmux.findOrCreatePane(linked, { option: "@role", value: "worker" });
      if (!result.created) throw new Error("expected a newly created worker");
      await using worker = result.owner;
      expect(split.value.window?.index).toBe(linked.index);
      expect(worker.value.window?.index).toBe(linked.index);
    });
  }, 40_000);

  test("cancelling a pane lookup after an option read prevents a split", async () => {
    await withFixture(async (fixture) => {
      const controller = new AbortController();
      const server = fixtureServer(fixture, {
        onInvocation: ({ commands }) => {
          if (commands.some(([name]) => name === "show-options")) controller.abort();
        },
      });
      const window = (await server.windows()).one();
      await window.split();
      const identity = { option: "@role", value: "worker" };
      await rejects(libtmux.findOrCreatePane(window, identity, { signal: controller.signal }), {
        kind: "cancelled",
        delivery: "not_started",
      });
      expect((await server.panes()).length).toBe(2);
    });
  }, 60_000);

  test("child ownership targets its resource and adopted windows survive release", async () => {
    await withFixture(async (fixture) => {
      const server = fixtureServer(fixture);
      const session = (await server.sessions()).one();
      const original = session.windows.one();
      await expect(
        libtmux.adoptSession(server, session.id, { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ kind: "cancelled", delivery: "not_started" });
      const window = await libtmux.ownWindow(session, { name: "build" });
      await libtmux.withOwned(window, async (value) => {
        const [created, reused] = await Promise.all([
          libtmux.findOrCreatePane(value, { option: "@role", value: "worker" }),
          libtmux.findOrCreatePane(value, { option: "@role", value: "worker" }),
        ]);
        expect(reused.created).toBe(false);
        expect(reused.value.id).toBe(created.value.id);
        if (!created.created) throw new Error("no pane was created");
        await created.owner.dispose();
        expect((await server.panes()).first({ id: reused.value.id })).toBeUndefined();
      });
      const adopted = await libtmux.adoptWindow(server, original.id);
      adopted.release();
      await adopted.dispose();
      expect((await server.windows()).one().id).toBe(original.id);
      expect(adopted.state.status).toBe("released");
    });
  }, 60_000);

  test("a changed generation refuses cleanup even while pid and start time match", async () => {
    await withFixture(async (fixture) => {
      const server = fixtureServer(fixture);
      await checkGenerationGuard(server, server);
    });
  }, 60_000);

  testControl(
    "a connected owner refuses cleanup after its generation changes",
    async () => {
      await withFixture(async (fixture) => {
        const server = fixtureServer(fixture);
        await server.withConnection((connected) => checkGenerationGuard(server, connected));
      });
    },
    60_000,
  );

  test("disposal refuses after the daemon is replaced and the id is reused", async () => {
    const dir = await makeTestDirectory("ltx-lifecycle-");
    const options = { socketPath: join(dir, "tmux.sock"), configFile: "/dev/null" };
    const original = new libtmux.Server(options);
    const replacement = new libtmux.Server(options);
    await runWithCleanup(
      async () => {
        const owner = await libtmux.ownSession(original, { name: "original" });
        await original.kill();
        const newSession = await replacement.newSession({ name: "replacement" });
        expect(newSession.id).toBe(owner.value.id);
        await expect(owner.dispose()).rejects.toBeInstanceOf(libtmux.TmuxServerRestartedError);
        expect(owner.state.status).toBe("failed");
        expect(await replacement.hasSession("replacement")).toBe(true);
      },
      async () => {
        if (await replacement.isAlive()) await replacement.kill();
        await rm(dir, { force: true, recursive: true });
      },
    );
  }, 60_000);
});
