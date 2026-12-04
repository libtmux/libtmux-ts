import { describe, expect, test } from "bun:test";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { parsePaneId } from "../../src/_internal/runtime/ids.js";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  assertOwnedSocketPath,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { TmuxServerRestartedError } from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { testControl } from "../support/tmux_release.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServers(
  count: number,
  body: (fixtures: readonly TestServer[]) => Promise<void>,
): Promise<void> {
  const parent = await makeTestDirectory("ltx-contract-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixtures: TestServer[] = [];
        const open = async (remaining: number): Promise<void> => {
          if (remaining === 0) {
            await body(fixtures);
            return;
          }
          const fixture = await TestServer.create({
            runRoot,
            sessionName: `c${String(remaining)}`,
          });
          fixtures.push(fixture);
          await runWithCleanup(
            () => open(remaining - 1),
            () => fixture.dispose(),
          );
        };
        await open(count);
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

async function waitForServerExit(server: Server): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature.
    if (!(await server.isAlive())) return;
    if (Date.now() > deadline) throw new Error("timed out waiting for tmux to exit");
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("snapshot immutability", () => {
  test("a handle reached from a snapshot never changes", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      const snapshot = await server.snapshot();
      const window = snapshot.windows.one({ session: { is: { name: fixture!.sessionName } } });
      const before = window.name;

      await server.cmd("rename-window", ["-t", window.id, "renamed"]);
      const refreshed = await window.refreshed();

      expect(window.name).toBe(before);
      expect(refreshed.name).toBe("renamed");
      expect(refreshed).not.toBe(window);
    });
  });

  test("a snapshot's criteria and its handles never disagree", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      const snapshot = await server.snapshot();
      const window = snapshot.windows.one({ session: { is: { name: fixture!.sessionName } } });
      const before = window.name ?? "";

      await server.cmd("rename-window", ["-t", window.id, "renamed"]);
      await window.refreshed();

      // Whatever `.where()` matches on, the handle it hands back must agree.
      expect(snapshot.windows.first({ name: before })?.name).toBe(before);
      expect(snapshot.windows.count({ name: "renamed" })).toBe(0);
    });
  });

  test("a refreshed handle carries the whole instant it was read at", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      const snapshot = await server.snapshot();
      const session = snapshot.sessions.one({ name: fixture!.sessionName });

      await server.cmd("new-window", ["-t", session.id, "-n", "added"]);
      const refreshed = await session.refreshed();

      // The refreshed handle's relations come from its own instant, not from
      // the snapshot the original was read at.
      expect(session.windows.count({ name: "added" })).toBe(0);
      expect(refreshed.windows.count({ name: "added" })).toBe(1);
    });
  });
});

describe("handle identity", () => {
  test("handles from different servers are never equal", async () => {
    await withServers(2, async (fixtures) => {
      const [left, right] = fixtures;
      const leftSnapshot = await serverFor(left!).snapshot();
      const rightSnapshot = await serverFor(right!).snapshot();

      const leftPane = leftSnapshot.panes.one();
      const rightPane = rightSnapshot.panes.one();
      // Two fresh servers both start numbering at %0, which is the whole point.
      expect(leftPane.id).toBe(rightPane.id);
      expect(leftPane.equals(rightPane)).toBe(false);

      const leftSession = leftSnapshot.sessions.one();
      const rightSession = rightSnapshot.sessions.one();
      expect(leftSession.equals(rightSession)).toBe(false);
    });
  });

  test("handles from the same server compare by entity, not by object", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      const first = (await server.snapshot()).panes.one();
      const second = (await server.snapshot()).panes.one();

      expect(second).not.toBe(first);
      expect(first.equals(second)).toBe(true);
    });
  });

  // Owns its socket for the reason the test below gives.
  test("a restarted daemon invalidates a handle passed as a target", async () => {
    const directory = await makeTestDirectory("ltx-restart-target-");
    const socketPath = join(directory, "s");
    assertOwnedSocketPath(socketPath);
    const server = new Server({ socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" });
    try {
      await server.newSession({ name: "before" });
      const stale = (await server.snapshot()).sessions.one({ name: "before" });
      await server.cmd("kill-server").catch(() => undefined);
      await waitForServerExit(server);

      const replacement = await server.newSession({ name: "after" });
      await replacement.newWindow({ name: "movable" });
      const window = (await server.snapshot()).windows.one({ name: "movable" });

      // The same socket is not the same daemon. Addressing the stale session
      // directly was already refused; reducing it to an id for someone else's
      // command has to be refused on the same terms, or the guard is only a
      // guard against the calls that did not need one.
      expect(() => window.link({ session: stale })).toThrow(TmuxServerRestartedError);
      expect(() => window.move({ session: stale })).toThrow(TmuxServerRestartedError);
      expect(() => stale.selectWindow(window)).toThrow(TmuxServerRestartedError);
    } finally {
      await server.cmd("kill-server").catch(() => undefined);
      await rm(directory, { force: true, recursive: true });
    }
  }, 60_000);

  // Owns its socket rather than borrowing the fixture's: replacing the daemon
  // at a fixture's path is exactly what that harness refuses to reap, and it is
  // right to — the socket it recorded is not the socket it would be deleting.
  test("a restarted daemon invalidates old handles despite refusal-marker collisions", async () => {
    const directory = await makeTestDirectory("ltx-restart-");
    const socketPath = join(directory, "s");
    assertOwnedSocketPath(socketPath);
    const server = new Server({ socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" });
    try {
      await server.newSession({ name: "before" });
      const stale = (await server.snapshot()).panes.one();
      expect(await stale.cmd("display-message", ["-p", "#{pane_id}"])).toEqual([stale.id]);
      // tmux reissues ids from the start, so this pane's `%n` belongs to a
      // different pane in a moment.
      await server.cmd("kill-server").catch(() => undefined);
      await waitForServerExit(server);
      // Raw, so nothing materializes a handle: `newSession` would acquire, and
      // an acquisition is exactly what this test must not have.
      await server.cmd("new-session", ["-d", "-s", "libtmux-daemon-restarted"], {
        target: null,
      });
      await server.cmd(
        "set-option",
        ["-s", "command-alias[100]", "libtmux-daemon-restarted=has-session"],
        { target: null },
      );
      await server.cmd("set-option", ["-s", "command-alias[101]", "list-windows=has-session"], {
        target: null,
      });

      // Nothing has read the server since the restart, so nothing local knows
      // it happened. This is the case that matters: an acquisition in between
      // would move the epoch on and the refusal would come from this process
      // without tmux being asked anything.
      await expect(stale.kill()).rejects.toThrow(TmuxServerRestartedError);

      // A batch is a sequence, and a sequence is guarded as one: all of it or
      // none, so a restart cannot leave half a batch applied to a stranger.
      await expect(server.batch([stale.plan.kill(), stale.plan.split()])).rejects.toThrow(
        TmuxServerRestartedError,
      );

      await server.cmd("set-option", ["-s", "-u", "command-alias[101]"], { target: null });

      // Refused, not applied: the successor's `%0` is still there.
      const successor = await server.snapshot();
      expect(successor.panes.count()).toBe(1);
      expect(successor.sessions.one().name).toBe("libtmux-daemon-restarted");

      // That refusal moved the epoch on, so every other handle from the old
      // daemon now fails here rather than each learning it from tmux in turn —
      // synchronously, because the command never became one.
      expect(() => stale.refreshed()).toThrow(TmuxServerRestartedError);
      expect(() => stale.kill()).toThrow(TmuxServerRestartedError);
      expect(() => stale.sendKeys("echo no")).toThrow(TmuxServerRestartedError);

      // Reading what it captured is still fine: that instant did happen, and
      // answering from a frozen graph reaches no server at all.
      expect(stale.id).toBe(parsePaneId("%0"));
      expect(stale.window?.name).toBeDefined();
    } finally {
      await server.cmd("kill-server").catch(() => undefined);
      await rm(directory, { force: true, recursive: true });
    }
  });

  test("equality separates two daemons that shared a socket and an id", async () => {
    const directory = await makeTestDirectory("ltx-generation-");
    const socketPath = join(directory, "s");
    assertOwnedSocketPath(socketPath);
    const server = new Server({ socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" });
    try {
      await server.newSession({ name: "first" });
      const before = (await server.snapshot()).panes.one();
      await server.cmd("kill-server").catch(() => undefined);
      await waitForServerExit(server);
      await server.cmd("new-session", ["-d", "-s", "second"], { target: null });

      // A second Server object, so nothing but the daemon distinguishes them:
      // same socket, same `%0`, and two handles that must not be equal.
      const successor = new Server({
        socketPath,
        tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux",
      });
      const after = (await successor.snapshot()).panes.one();

      expect(before.id).toBe(after.id);
      expect(before.server.equals(after.server)).toBe(true);
      expect(before.sameTmuxIdAs(after)).toBe(true);
      expect(before.equals(after)).toBe(false);

      // Two readings of one daemon through two Server objects still agree, or
      // the daemon check would have replaced one false negative with another.
      const third = new Server({ socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" });
      expect(after.equals((await third.snapshot()).panes.one())).toBe(true);
    } finally {
      await server.cmd("kill-server").catch(() => undefined);
      await rm(directory, { force: true, recursive: true });
    }
  });

  testControl(
    "a connected observer adopts a restarted daemon and retires predecessor handles",
    async () => {
      const directory = await makeTestDirectory("ltx-control-gen-");
      const socketPath = join(directory, "s");
      assertOwnedSocketPath(socketPath);
      const server = new Server({ socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" });
      try {
        await server.newSession({ name: "attached" });
        await using live = await server.connect({ reconnect: { attempts: 100, delayMs: 25 } });
        const stale = (await live.snapshot()).panes.one();
        expect(stale.id).toBe(parsePaneId("%0"));
        await using events = live.subscribe();
        const reconnected = events.find((event) => event.kind === "reconnected", {
          timeoutMs: 5_000,
        });

        // Each spawned command is bound to the daemon carrying the observer.
        // A reconnect may find the same daemon or a successor, so identity — not
        // the mere drop — decides whether these handles remain current.
        await server.cmd("kill-server").catch(() => undefined);

        // `kill-server` answers before the daemon has finished leaving, and the
        // attached control client is meanwhile trying to reconnect to the same
        // socket. Starting the successor into that window reaches a server on its
        // way out — "server exited unexpectedly" — so wait for the socket to go
        // quiet first. Bounded: a daemon that never leaves is a different failure.
        await waitForServerExit(server);
        await server.cmd("new-session", ["-d", "-s", "successor"], { target: null });

        expect(await reconnected).toMatchObject({ kind: "reconnected" });
        const successor = await live.snapshot();
        const current = successor.panes.one();
        expect(successor.sessions.one().name).toBe("successor");
        expect((await current.refreshed()).id).toBe(current.id);
        expect(() => stale.refreshed()).toThrow(TmuxServerRestartedError);
      } finally {
        await server.cmd("kill-server").catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  testControl("a same-daemon control reconnect preserves its handles", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      await using live = await server.connect({ reconnect: { attempts: 3, delayMs: 25 } });
      const pane = (await live.snapshot()).panes.one();
      await using events = live.subscribe();
      const reconnected = events.find((event) => event.kind === "reconnected", {
        timeoutMs: 5_000,
      });

      await server.cmd("detach-client", ["-s", fixture!.sessionName], { target: null });

      expect(await reconnected).toEqual({ attempts: 1, kind: "reconnected" });
      expect((await pane.refreshed()).id).toBe(pane.id);
    });
  });

  testControl(
    "a connected server refuses a socket successor its observer never joined",
    async () => {
      const directory = await makeTestDirectory("ltx-control-swap-");
      const socketPath = join(directory, "s");
      const observerSocket = join(directory, "observer");
      assertOwnedSocketPath(socketPath);
      assertOwnedSocketPath(observerSocket);
      const options = { socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" };
      const server = new Server(options);
      let live: Awaited<ReturnType<Server["connect"]>> | undefined;
      try {
        await server.newSession({ name: "observer" });
        live = await server.connect();
        expect((await live.snapshot()).sessions.one().name).toBe("observer");
        await live.formatSupport("pane_output_generation");

        await rename(socketPath, observerSocket);
        const successor = new Server(options);
        await successor.newSession({ name: "successor" });

        await expect(live.formatSupport("pane_output_generation")).rejects.toThrow(
          TmuxServerRestartedError,
        );
        await expect(live.snapshot()).rejects.toThrow(TmuxServerRestartedError);
        await expect(
          live.cmd("rename-session", ["-t", "successor", "misbound"], { target: null }),
        ).rejects.toThrow(TmuxServerRestartedError);
        expect((await successor.snapshot()).sessions.one().name).toBe("successor");
      } finally {
        await live?.close().catch(() => undefined);
        await server.cmd("kill-server").catch(() => undefined);
        await new Server({ ...options, socketPath: observerSocket })
          .cmd("kill-server")
          .catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  test("sameTmuxIdAs answers the raw-id question equals no longer answers", async () => {
    await withServers(2, async (fixtures) => {
      const [left, right] = fixtures;
      const leftPane = (await serverFor(left!).snapshot()).panes.one();
      const rightPane = (await serverFor(right!).snapshot()).panes.one();

      expect(leftPane.sameTmuxIdAs(rightPane)).toBe(true);
      expect(leftPane.equals(rightPane)).toBe(false);
    });
  });
});

describe("client criteria", () => {
  testControl("filters clients declaratively, and reaches what they are looking at", async () => {
    await withServers(1, async ([fixture]) => {
      const server = serverFor(fixture!);
      // A control connection is a client, which is the cheapest way to have one
      // without a terminal to attach.
      await using live = await server.connect();
      const snapshot = await live.snapshot();

      const clients = snapshot.clients;
      expect(clients.count()).toBeGreaterThan(0);

      const control = clients.one({ controlMode: "1" });
      // A control client occupies no terminal, so tmux reports an empty tty for
      // it — which is exactly the sort of thing criteria are for asserting.
      expect(control.tty).toBe("");
      expect(control.name).toStartWith("client-");

      // Criteria are data, and they compose the same way every other model's do.
      expect(clients.count({ NOT: [{ controlMode: "1" }] })).toBe(clients.count() - 1);
      expect(clients.exists({ name: { startsWith: "client-" } })).toBe(true);
      expect(clients.count({ name: "no-such-client" })).toBe(0);
      expect(clients.count({ OR: [{ controlMode: "1" }, { name: "no-such-client" }] })).toBe(1);

      // A client's relations are one-to-one and reach the session it is on.
      expect(clients.count({ session: { is: { name: fixture!.sessionName } } })).toBe(
        clients.count(),
      );
      expect(clients.count({ session: { isNot: { name: fixture!.sessionName } } })).toBe(0);
    });
  });
});
