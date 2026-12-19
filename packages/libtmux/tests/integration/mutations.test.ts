import { describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  assertOwnedSocketPath,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import { safeInteger } from "../../src/common.js";
import {
  LibTmuxError,
  TmuxBatchError,
  TmuxCommandError,
  TmuxServerRestartedError,
} from "../../src/errors.js";
import type { Pane } from "../../src/pane.js";
import { Server } from "../../src/server.js";
import type { PlannedOperation, SnapshotOptions } from "../../src/types.js";
import { waitForProcessExit } from "../support/converge.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-mutate-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "mutate" });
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

async function stopBatchFixture(server: Server, pid: string): Promise<void> {
  await server.cmd("kill-server");
  // The client can reply while the daemon still owns the listening socket.
  await waitForProcessExit(Number(pid));
}

/** Poll a pane until its contents satisfy a predicate or the deadline passes. */
async function captureUntil(
  pane: Pane,
  matches: (lines: readonly string[]) => boolean,
  attempts = 100,
): Promise<readonly string[]> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- Polling is inherently sequential.
    const lines = await pane.capture();
    if (matches(lines)) return lines;
    // eslint-disable-next-line no-await-in-loop -- Each wait follows the capture before it.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("pane never reached the expected contents");
}

describe("lifecycle mutations", () => {
  test.each([
    "missing",
    "truncated",
    "non-numeric-pid",
    "non-numeric-start-time",
    "empty-id",
  ] as const)(
    "refuses a %s daemon identity in a successful creation reply",
    async (fault) => {
      await withServer(async (fixture) => {
        const native = new NodeSpawnTransport();
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            async execute(request) {
              const reply = await native.execute(request);
              if (!request.commands.some(([name]) => name === "new-session")) return reply;
              const line = new TextDecoder().decode(reply.stdout).trimEnd();
              const parts = line.split("\t");
              let damaged: string;
              if (fault === "missing") {
                damaged = parts.slice(0, 4).join("\t");
              } else if (fault === "truncated") {
                damaged = line.slice(0, -1);
              } else if (fault === "non-numeric-pid") {
                damaged = line.replace(/\t\d+(\t\d+\t\.)$/u, "\tinvalid$1");
              } else if (fault === "non-numeric-start-time") {
                damaged = line.replace(/(\t\d+)\t\d+(\t\.)$/u, "$1\tinvalid$2");
              } else {
                parts[0] = "";
                damaged = parts.join("\t");
              }
              expect(damaged).not.toBe(line);
              return { ...reply, stdout: new TextEncoder().encode(`${damaged}\n`) };
            },
          },
        });
        await expect(server.newSession({ name: "wanted" })).rejects.toMatchObject({
          code: "TmuxTransportError",
          kind: "protocol",
          delivery: "replied",
        });
        expect((await server.sessions()).length).toBe(2);
      });
    },
    40_000,
  );

  test.each(["new-session", "new-window", "split-window"] as const)(
    "%s rejects a reused id after a successful reply",
    async (command) => {
      await withServer(async (fixture) => {
        const native = new NodeSpawnTransport();
        const originalPid = fixture.daemonIdentity.pid;
        let reused = false;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            async execute(request) {
              const reply = await native.execute(request);
              if (!request.commands.some(([name]) => name === command) || reply.exitCode !== 0)
                return reply;
              const id = new TextDecoder().decode(reply.stdout).trim().split("\t")[0];
              await fixture.replace("replacement");
              const other = serverFor(fixture);
              const replacement =
                command === "new-session"
                  ? await other.newSession({ name: "unrelated" })
                  : command === "new-window"
                    ? await (await other.sessions()).one().newWindow({ name: "unrelated" })
                    : await (await other.windows()).one().split();
              expect(fixture.daemonIdentity.pid).not.toBe(originalPid);
              expect(id).toBe(replacement.id);
              reused = true;
              return reply;
            },
          },
        });
        const created =
          command === "new-session"
            ? server.newSession({ name: "wanted" })
            : command === "new-window"
              ? (await server.sessions()).one().newWindow({ name: "wanted" })
              : (await server.windows()).one().split();
        const result = await created.catch((error: unknown) => error);
        expect(reused).toBe(true);
        expect(result).toMatchObject({
          code: "TmuxServerRestartedError",
          delivery: "replied",
        });
      });
    },
    40_000,
  );

  test.each(["destroy-unattached", "exit-unattached"])(
    "names %s when it ends a detached session",
    async (option) => {
      await withServer(async (fixture) => {
        const directory = await makeTestDirectory("ltx-detach-");
        const configFile = join(directory, "conf");
        const server = new Server({
          configFile,
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "s"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          await writeFile(configFile, `set -g ${option} on\n`);
          await expect(server.newSession({ name: "detached" })).rejects.toThrow(option);
          expect(await server.hasSession("detached")).toBe(false);
        } finally {
          if (await server.isAlive()) await server.kill();
          await rm(directory, { force: true, recursive: true });
        }
      });
    },
    30_000,
  );

  /**
   * `newSession`, `newWindow` and `split` take `CommandOptions` and were typed
   * as though they honoured them, while the plan path called `runCommand` with
   * no options at all: an already-aborted signal was ignored and the object
   * was created anyway. The only coverage was a compile-only assertion that
   * the types accept `signal`, which a dropped option satisfies perfectly.
   */
  test("honours a signal on the operations that accept one", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const dead = AbortSignal.abort(new Error("caller gave up"));
      const cancelled = { code: "TmuxTransportError", kind: "cancelled" };

      await expect(server.newSession({ name: "never", signal: dead })).rejects.toMatchObject(
        cancelled,
      );
      const session = await server.newSession({ name: "host" });
      await expect(session.newWindow({ name: "never", signal: dead })).rejects.toMatchObject(
        cancelled,
      );
      const pane = session.windows.one().panes.one();
      const panesBefore = (await server.snapshot()).panes.length;
      await expect(pane.split({ signal: dead })).rejects.toMatchObject(cancelled);

      // Refused before tmux ran, so nothing was made.
      const after = await server.snapshot();
      expect(after.sessions.toArray().map((one) => one.name)).not.toContain("never");
      expect(after.windows.toArray().map((one) => one.name)).not.toContain("never");
      expect(after.panes.length).toBe(panesBefore);
    });
  }, 60_000);

  /**
   * `batch` forwards its options to the commands and then took its resolving
   * snapshot unsignalled, so a caller who abandoned the group between the two
   * got handles read from a server they had stopped waiting for. The window
   * is narrow, so the abort is fired from the observer the moment the last
   * command answers rather than by racing a timer.
   */
  test("honours a signal between a batch's commands and its snapshot", async () => {
    await withServer(async (fixture) => {
      const controller = new AbortController();
      const server = new Server({
        environment: fixture.controllerEnvironment,
        onInvocation: (report) => {
          if (report.commands.some((command) => command[0] === "new-window")) controller.abort();
        },
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const session = (await server.snapshot()).sessions.one();

      await expect(
        server.batch([session.plan.newWindow({ name: "batched" })], {
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({
        applied: 1,
        cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
        phase: "snapshot",
      });
    });
  }, 60_000);

  /**
   * Why a create reads the whole server rather than the session it was made
   * in: a session group shares one window list, so a window made in one member
   * is linked into every member. Resolved against its own session alone, this
   * handle would report one link where tmux holds two.
   */
  test("resolves a created window's links across its session group", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const first = await server.newSession({ name: "grouped-a" });
      await server.newSession({ groupWith: "grouped-a", name: "grouped-b" });

      const window = await first.newWindow({ name: "shared" });

      expect(window.linkedSessions.toArray().map((session) => session.name)).toEqual(
        expect.arrayContaining(["grouped-a", "grouped-b"]),
      );
      expect(window.linkedSessions.length).toBe(2);
    });
  }, 60_000);
  test("creates exact indexes directly and in batches without replacing occupied windows", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.setGlobalOption("session", "base-index", "3");
      const session = await server.newSession({ name: "indexed", windowName: "kept" });
      const kept = session.windows.one();
      expect(kept.index).toBe(safeInteger(3));

      const first = await session.newWindow({ index: 0, name: "zero" });
      expect(first.index).toBe(safeInteger(0));
      expect(first.session?.id).toBe(session.id);
      const [sparse, last] = await server.batch([
        session.plan.newWindow({ index: 7, name: "sparse" }),
        session.plan.newWindow({ index: 2_147_483_647, name: "last" }),
      ]);
      expect(sparse.index).toBe(safeInteger(7));
      expect(last.index).toBe(safeInteger(2_147_483_647));

      await expect(session.newWindow({ index: 3, name: "collision" })).rejects.toThrow(
        /index.*in use/u,
      );
      const after = (await server.snapshot()).sessions.one({ id: session.id });
      expect(after.windows.one({ index: safeInteger(3) }).id).toBe(kept.id);
      expect(after.windows.length).toBe(4);
    });
  }, 40_000);

  test("creates a session, window, and pane, resolving each as a handle", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      const session = await server.newSession({ name: "created" });
      expect(session.name).toBe("created");

      const window = await session.newWindow({ name: "editor" });
      expect(window.name).toBe("editor");
      expect(window.session?.id).toBe(session.id);

      const pane = await window.split();
      expect(pane.window?.id).toBe(window.id);
      // The returned pane is live; the window handle predates the split and
      // still reports the instant it was created at.
      expect(window.panes.length).toBe(1);
      expect((await server.snapshot()).panes.count({ window: { is: { name: "editor" } } })).toBe(2);
    });
  }, 40_000);

  test("preserves hashes in creation names and start directories", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const directory = await makeTestDirectory("ltx-create-");
      const firstPath = join(directory, "first ## #S");
      const windowPath = join(directory, "window ## #S");
      const splitPath = join(directory, "split ## #S");
      try {
        await Promise.all([mkdir(firstPath), mkdir(windowPath), mkdir(splitPath)]);
        const session = await server.newSession({
          name: "work ## notes",
          windowName: "first ## #S",
          shellCommand: "cat",
          startDirectory: firstPath,
        });
        const first = session.windows.one();
        const window = await session.newWindow({
          name: "C## notes",
          shellCommand: "cat",
          startDirectory: windowPath,
        });
        const [split] = await server.batch([
          window.plan.split({ shellCommand: "cat", startDirectory: splitPath }),
        ]);

        expect({
          sessionName: session.name,
          firstName: first.name,
          firstDirectory: first.panes.one().currentPath,
          windowName: window.name,
          windowDirectory: window.panes.one().currentPath,
          splitDirectory: split.currentPath,
        }).toEqual({
          sessionName: "work ## notes",
          firstName: "first ## #S",
          firstDirectory: firstPath,
          windowName: "C## notes",
          windowDirectory: windowPath,
          splitDirectory: splitPath,
        });
      } finally {
        await rm(directory, { recursive: true });
      }
    });
  }, 40_000);

  test("a snapshot taken before a mutation keeps reporting its own instant", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const before = await server.snapshot();

      await server.newSession({ name: "later" });

      expect(before.sessions.length).toBe(1);
      expect((await server.snapshot()).sessions.length).toBe(2);
    });
  }, 40_000);

  test("kills a pane, window, and session", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "doomed" });
      const window = await session.newWindow({ name: "temp" });
      const pane = await window.split();

      await pane.kill();
      // The window handle predates the split, so it keeps reporting its own
      // instant rather than tracking later mutations.
      expect(window.panes.length).toBe(1);
      // A fresh snapshot shows the split pane was really removed.
      expect((await server.snapshot()).panes.count({ window: { is: { name: "temp" } } })).toBe(1);

      await window.kill();
      expect((await server.snapshot()).windows.count({ name: "temp" })).toBe(0);

      await session.kill();
      expect((await server.snapshot()).sessions.count({ name: "doomed" })).toBe(0);
    });
  }, 40_000);

  test("reports a tmux failure rather than inventing a handle", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.newSession({ name: "duplicate" });

      await expect(server.newSession({ name: "duplicate" })).rejects.toThrow(/new-session failed/);
    });
  }, 40_000);

  test("refresh advances one handle without unfreezing selections", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const window = snapshot.windows.one();
      expect(window.panes.length).toBe(1);

      await window.split();

      // The selection stays frozen at its own instant.
      expect(snapshot.windows.length).toBe(1);
      expect(window.panes.length).toBe(1);

      const later = await window.refreshed();

      // The later reading advances; the original stays where it was.
      expect(later.panes.length).toBe(2);
      expect(window.panes.length).toBe(1);
      expect(snapshot.panes.length).toBe(1);
    });
  }, 40_000);

  test("refreshed keeps a linked window on its own placement", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.newSession({ name: "other" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      await window.link({ index: 9, session: "other" });

      const originalIndex = window.index;
      const later = await window.refreshed();

      // Refreshing resolves the placement it was created at, not the new one.
      expect(later.index).toBe(originalIndex);
      expect(later.session?.name).toBe(fixture.sessionName);
    });
  }, 40_000);

  test("names the new placement when a window has moved rather than reporting it gone", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.newSession({ name: "other" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      await window.move({ index: 9, session: "other" });

      const failure = await window
        .refreshed()
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);

      // The window is on the server and in plain sight; only the placement the
      // handle names is gone. Saying it no longer exists sends the reader
      // looking for something they can already see.
      expect(failure).toBeInstanceOf(LibTmuxError);
      expect((failure as LibTmuxError).message).toContain("no longer at that placement");
      expect((failure as LibTmuxError).message).toContain("other");
    });
  }, 40_000);

  test("refreshing a killed object reports it rather than going quiet", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "transient" });

      await session.kill();

      await expect(session.refreshed()).rejects.toThrow(/no longer exists/);
    });
  }, 40_000);

  test("runs a command in a new window instead of a shell", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      const window = await session.newWindow({
        name: "runner",
        shellCommand: "echo window-command-ran; sleep 30",
      });

      const pane = window.panes.one();
      const lines = await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("window-command-ran")),
      );
      expect(lines.some((line) => line.trim() === "window-command-ran")).toBe(true);
    });
  }, 40_000);

  test("runs a command in a split pane", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      const split = await pane.split({ shellCommand: "echo split-command-ran; sleep 30" });

      const lines = await captureUntil(split, (captured) =>
        captured.some((line) => line.includes("split-command-ran")),
      );
      expect(lines.some((line) => line.trim() === "split-command-ran")).toBe(true);
    });
  }, 40_000);

  test("runs a command in a new session's first window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      const session = await server.newSession({
        name: "with-command",
        shellCommand: "echo session-command-ran; sleep 30",
      });

      const pane = session.panes.one();
      const lines = await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("session-command-ran")),
      );
      expect(lines.some((line) => line.trim() === "session-command-ran")).toBe(true);
    });
  }, 40_000);

  test("gives each created process its own environment", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // Session scope is the only alternative, and it reaches every later pane
      // too — which is the wrong answer for a variable meant for one process.
      const session = await server.newSession({
        environment: { LIBTMUX_SCOPE: "session=value=with=equals" },
        name: "scoped",
        shellCommand: "echo scope-$LIBTMUX_SCOPE; sleep 30",
      });
      const first = await captureUntil(session.panes.one(), (captured) =>
        captured.some((line) => line.includes("scope-")),
      );
      expect(first.some((line) => line.trim() === "scope-session=value=with=equals")).toBe(true);

      const window = await session.newWindow({
        environment: { LIBTMUX_SCOPE: "window" },
        name: "scoped-window",
        shellCommand: "echo scope-$LIBTMUX_SCOPE; sleep 30",
      });
      const inWindow = (await server.snapshot()).windows.one({ id: window.id }).panes.one();
      expect(
        (
          await captureUntil(inWindow, (captured) =>
            captured.some((line) => line.includes("scope-")),
          )
        ).some((line) => line.trim() === "scope-window"),
      ).toBe(true);

      const split = await inWindow.split({
        environment: { LIBTMUX_SCOPE: "split" },
        shellCommand: "echo scope-$LIBTMUX_SCOPE; sleep 30",
      });
      expect(
        (
          await captureUntil(split, (captured) => captured.some((line) => line.includes("scope-")))
        ).some((line) => line.trim() === "scope-split"),
      ).toBe(true);
    });
  }, 60_000);

  test("groups a session with another, sharing one window list", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const first = await server.newSession({ name: "leader", windowName: "shared" });
      const joined = await server.newSession({ groupWith: "leader", name: "follower" });

      let snapshot = await server.snapshot();
      // tmux names the group after the session grouped with, when it had none.
      expect(snapshot.sessions.one({ id: first.id }).group).toBe("leader");
      expect(snapshot.sessions.one({ id: joined.id }).group).toBe("leader");
      expect(snapshot.sessions.count({ group: "leader" })).toBe(2);

      // The list is shared, not copied: a window made in one is in both.
      await snapshot.sessions.one({ id: first.id }).newWindow({ name: "added" });
      snapshot = await server.snapshot();
      for (const session of [first.id, joined.id]) {
        expect(
          snapshot.windows
            .filter((window) => window.session?.id === session)
            .map((window) => window.name),
        ).toEqual(["shared", "added"]);
      }
    });
  }, 40_000);

  test("sizes a split rather than halving the pane", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ height: 40, name: "sized", width: 120 });
      const pane = (await server.snapshot()).sessions.one({ id: session.id }).panes.one();

      // Measured rather than assumed: tmux 3.2 ignores a detached session's
      // requested size, so the window this divides is not the same everywhere.
      const paneWindow = pane.window;
      if (paneWindow === undefined) throw new Error("expected the pane to resolve its window");
      const height = (await server.snapshot()).windows.one({ id: paneWindow.id }).height ?? 0;
      expect(height).toBeGreaterThan(8);

      const split = await pane.split({ size: "25%" });
      const placed = (await server.snapshot()).panes.one({ id: split.id });

      // A quarter of the window, rather than the half a default split gives.
      expect(placed.height).toBe(safeInteger(Math.floor(height / 4)));
    });
  }, 40_000);

  test("resolves planned mutations to the same handles the direct calls give", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      const [editor, logs] = await server.batch([
        session.plan.newWindow({ name: "editor" }),
        session.plan.newWindow({ name: "logs" }),
      ]);

      // Handles, not lines: what a direct call resolves to, positionally and
      // individually typed, which is the whole difference from `pipeline`.
      expect(editor.name).toBe("editor");
      expect(logs.name).toBe("logs");
      expect(editor.id).toMatch(/^@\d+$/u);
      expect(editor.id).not.toBe(logs.id);
      expect(editor.session?.id).toBe(session.id);

      // A mixed batch stays typed per element rather than collapsing to a
      // union, so the pane keeps its own methods.
      const [pane] = await server.batch([editor.plan.split({})]);
      expect(pane.id).toMatch(/^%\d+$/u);
      expect(pane.window?.id).toBe(editor.id);
      expect(await pane.capture()).toBeDefined();

      const named = (await server.snapshot()).windows.where({
        name: { in: ["editor", "logs"] },
      });
      expect(named.count()).toBe(2);
    });
  }, 40_000);

  test("plans a pane's own mutations with one final snapshot", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const origin = window.panes.one();

      const created = await server.batch([
        origin.plan.split({}),
        origin.plan.split({}),
        origin.plan.split({}),
      ]);
      expect(created.map((pane) => pane.id)).toHaveLength(3);
      expect(new Set(created.map((pane) => pane.id)).size).toBe(3);

      // Trimming back down is the shape a workspace builder needs.
      const extra = (await server.snapshot()).windows.one({ id: window.id }).panes.toArray();
      await server.batch(extra.slice(1).map((pane) => pane.plan.kill()));

      const left = (await server.snapshot()).windows.one({ id: window.id }).panes;
      expect(left.count()).toBe(1);
      expect(left.one().id).toBe(origin.id);
    });
  }, 40_000);

  test("stops a batch at the first failure, leaving what ran applied", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      // A batch is a sequence, so it inherits the sequence's semantics rather
      // than gaining transactional ones it cannot have: tmux applies what it
      // reached and stops.
      await expect(
        server.batch([
          session.plan.newWindow({ name: "survives" }),
          // `-t` naming a session that is not there is refused by tmux.
          { argv: ["new-window", "-t", "$999999"], resolve: () => undefined },
          session.plan.newWindow({ name: "never-runs" }),
        ]),
      ).rejects.toThrow();

      const windows = (await server.snapshot()).windows;
      expect(windows.count({ name: "survives" })).toBe(1);
      expect(windows.count({ name: "never-runs" })).toBe(0);
    });
  }, 40_000);

  test("returns each pipeline command's output positionally", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.setOption(
        "command-alias[99]",
        "display-message=display-message -p injected ; display-message",
      );

      const results = await server.pipeline([
        ["new-window", "-d", "-P", "-F", "#{window_id}", "-n", "one"],
        ["set-option", "-g", "status", "off"],
        ["new-window", "-d", "-P", "-F", "#{window_id}", "-n", "two"],
      ]);

      expect(results).toHaveLength(3);
      expect(results[0]?.[0]).toMatch(/^@\d+$/u);
      expect(results[1]).toEqual([]);
      expect(results[2]?.[0]).toMatch(/^@\d+$/u);

      await server.unsetOption("command-alias[99]");
      const windows = (await server.snapshot()).windows;
      expect(windows.exists({ name: "one" })).toBe(true);
      expect(windows.exists({ name: "two" })).toBe(true);
    });
  }, 40_000);

  test("stops at the first failure, naming the command and keeping what ran", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // tmux applies what came before and stops; nothing rolls back.
      const failing = server.pipeline([
        ["new-window", "-d", "-n", "applied"],
        ["kill-window", "-t", "no-such-window-9999"],
        ["new-window", "-d", "-n", "never"],
      ]);

      const thrown = await failing.then(
        () => undefined,
        (error: unknown) => error,
      );

      // The error names the command that failed, not the whole sequence.
      expect(thrown).toBeInstanceOf(TmuxCommandError);
      expect((thrown as TmuxCommandError).args).toEqual([
        "kill-window",
        "-t",
        "no-such-window-9999",
      ]);

      const windows = (await server.snapshot()).windows;
      expect(windows.exists({ name: "applied" })).toBe(true);
      expect(windows.exists({ name: "never" })).toBe(false);
    });
  }, 40_000);

  test("refuses a command carrying its own separator", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // A bare `;` would split the command and shift every result after it.
      await expect(server.pipeline([["new-window", ";", "kill-server"]])).rejects.toThrow(
        TypeError,
      );
      await expect(server.pipeline([[]])).rejects.toThrow(TypeError);
      expect(await server.pipeline([])).toEqual([]);
    });
  }, 40_000);

  test("names the failing command wherever it sits in the sequence", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const failing = ["kill-window", "-t", "no-such-window-9999"];
      const echo = (value: string): string[] => ["display-message", "-p", value];

      for (const commands of [
        [failing, echo("b")],
        [echo("a"), failing, echo("c")],
        [echo("a"), failing],
      ]) {
        // eslint-disable-next-line no-await-in-loop -- one sequence at a time.
        const thrown = await server.pipeline(commands).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(thrown).toBeInstanceOf(TmuxCommandError);
        expect((thrown as TmuxCommandError).args).toEqual(failing);
      }
    });
  }, 60_000);

  describe("plans keep their origin and options", () => {
    /** A second, independent tmux server beside the fixture's, killed on the way out. */
    async function withSecondServer(
      fixture: TestServer,
      body: (second: Server) => Promise<void>,
    ): Promise<void> {
      const directory = await makeTestDirectory("ltx-second-");
      const second = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: join(directory, "s"),
        tmuxBin: fixture.tmuxExecutable,
      });
      try {
        await body(second);
      } finally {
        await second.cmd("kill-server").catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }

    test("checks every JavaScript deadline before sending a batch", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = await server.newSession({ name: "deadline" });
        const first = session.plan.newWindow({ name: "early" });
        expect(() =>
          // @ts-expect-error JavaScript callers can supply a string.
          session.plan.newWindow({ name: "bad", timeoutMs: "3" }),
        ).toThrow(
          new TypeError(
            'session.plan.newWindow: option "timeoutMs" must be null or number, not string',
          ),
        );
        const invalid = session.plan.newWindow({ name: "bad", timeoutMs: 0.5 });

        await expect(server.batch([first, invalid])).rejects.toThrow(TypeError);
        // @ts-expect-error An untyped caller can also supply a bad batch deadline.
        await expect(server.batch([first], { timeoutMs: false })).rejects.toThrow(TypeError);
        const windows = await server.windows();
        expect(windows.exists({ name: "early" })).toBe(false);
        expect(windows.exists({ name: "bad" })).toBe(false);
        await expect(
          server.batch([session.plan.newWindow({ name: "nullable", timeoutMs: null })], {
            timeoutMs: null,
          }),
        ).resolves.toHaveLength(1);
      });
    }, 40_000);

    test("refuses a plan made on another server before running anything", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await withSecondServer(fixture, async (other) => {
          // Both servers number their first session `$0`, so the id alone
          // cannot tell whose session the plan means.
          const mine = await server.newSession({ name: "mine" });
          const theirs = await other.newSession({ name: "theirs" });
          await other.newSession({ name: "theirs-too" });

          await expect(other.batch([mine.plan.kill()])).rejects.toThrow(TypeError);
          await expect(
            other.batch([theirs.plan.newWindow({ name: "ok" }), mine.plan.kill()]),
          ).rejects.toThrow(TypeError);

          expect((await other.snapshot()).sessions.count()).toBe(2);
          // The refusal came before the first command, so the valid plan ahead
          // of the foreign one did not run either.
          expect((await other.snapshot()).windows.count({ name: "ok" })).toBe(0);
          expect((await server.snapshot()).sessions.exists({ name: "mine" })).toBe(true);
        });
      });
    }, 40_000);

    // Owns its socket: the fixture's server is watched, and a replacement on
    // its socket path is a fault there rather than the thing under test.
    test("refuses a plan saved before a restart through a new Server", async () => {
      const directory = await makeTestDirectory("ltx-plan-restart-");
      const socketPath = join(directory, "s");
      assertOwnedSocketPath(socketPath);
      const options = { socketPath, tmuxBin: process.env.LIBTMUX_TMUX_BIN ?? "tmux" };
      const server = new Server(options);
      try {
        await server.newSession({ name: "before" });
        const before = await server.snapshot();
        const plan = before.sessions.one().plan.newWindow({ name: "via-plan" });
        await stopBatchFixture(server, before.daemonIdentity.pid);

        const replacement = new Server(options);
        await replacement.newSession({ name: "replacement" });

        await expect(replacement.batch([plan])).rejects.toThrow(TmuxServerRestartedError);
        await expect(server.batch([plan])).rejects.toMatchObject({
          applied: 0,
          cause: { code: "TmuxServerRestartedError", delivery: "not_started" },
          phase: "command",
        });
        expect((await replacement.snapshot()).windows.count({ name: "via-plan" })).toBe(0);
      } finally {
        await new Server(options).cmd("kill-server").catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }, 40_000);

    test("accepts a plan through another Server over the same socket and daemon", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const twin = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const doomed = await session.newWindow({ name: "doomed" });

        const [created, killed] = await twin.batch([
          session.plan.newWindow({ name: "via-twin" }),
          doomed.plan.kill(),
        ]);

        expect(created.name).toBe("via-twin");
        expect(killed).toBeUndefined();
        expect((await server.snapshot()).windows.exists({ id: doomed.id })).toBe(false);
      });
    }, 40_000);

    test("refuses to resolve completed plans on a replacement daemon", async () => {
      const directory = await makeTestDirectory("ltx-plan-reply-");
      const socketPath = join(directory, "s");
      assertOwnedSocketPath(socketPath);
      const tmuxBin = process.env.LIBTMUX_TMUX_BIN ?? "tmux";
      const options = { configFile: "/dev/null", socketPath, tmuxBin };
      const first = new Server(options);
      const shellCommand = "exec sleep 30";
      try {
        const session = await first.newSession({ name: "initial", shellCommand });
        const before = await first.daemonIdentity();

        class ReplaceBeforeSnapshot extends Server {
          override async snapshot(request?: SnapshotOptions) {
            await stopBatchFixture(first, before.pid);
            const replacement = new Server(options);
            const keeper = await replacement.newSession({
              name: "replacement",
              windowName: "keeper",
              shellCommand,
            });
            await keeper.newWindow({ name: "reused-first", shellCommand });
            await keeper.newWindow({ name: "impostor", shellCommand });
            return super.snapshot(request);
          }
        }

        const error = await new ReplaceBeforeSnapshot(options)
          .batch([
            session.plan.newWindow({ name: "another" }),
            session.plan.newWindow({ name: "report" }),
          ])
          .catch((thrown: unknown) => thrown);
        const after = await new Server(options).snapshot();
        expect(after.daemonIdentity).not.toEqual(before);
        expect(String(after.windows.one({ name: "impostor" }).id)).toBe("@2");
        expect(error).toBeInstanceOf(TmuxBatchError);
        expect(error).toMatchObject({
          applied: 2,
          cause: { code: "TmuxServerRestartedError", delivery: "replied" },
          phase: "snapshot",
        });
      } finally {
        await new Server(options).kill().catch(() => undefined);
        await rm(directory, { force: true, recursive: true });
      }
    }, 40_000);

    test("refuses a copy of a plan made on another server", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await withSecondServer(fixture, async (other) => {
          const mine = await server.newSession({ name: "mine" });
          await other.newSession({ name: "theirs" });
          await other.newSession({ name: "theirs-too" });

          await expect(other.batch([{ ...mine.plan.kill() }])).rejects.toThrow(TypeError);
          await expect(
            other.batch([mine.plan.kill()].map((plan) => Object.assign({}, plan, { options: {} }))),
          ).rejects.toThrow(TypeError);

          expect((await other.snapshot()).sessions.count()).toBe(2);
          expect((await server.snapshot()).sessions.exists({ name: "mine" })).toBe(true);
        });
      });
    }, 40_000);

    test("honours a plan's own aborted signal and never runs its command", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const controller = new AbortController();
        controller.abort();

        await expect(
          server.batch([
            session.plan.newWindow({ name: "before" }),
            session.plan.newWindow({ name: "aborted", signal: controller.signal }),
            session.plan.newWindow({ name: "after" }),
          ]),
        ).rejects.toMatchObject({
          applied: 1,
          cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
          phase: "command",
        });

        const windows = (await server.snapshot()).windows;
        expect(windows.count({ name: "before" })).toBe(1);
        expect(windows.count({ name: "aborted" })).toBe(0);
        expect(windows.count({ name: "after" })).toBe(0);
      });
    }, 40_000);

    test("stops the batch when a plan's signal fires while an earlier command runs", async () => {
      await withServer(async (fixture) => {
        const controller = new AbortController();
        const server = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: (report) => {
            if (report.commands.some((command) => command.includes("first"))) controller.abort();
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const session = (await server.snapshot()).sessions.one();

        await expect(
          server.batch([
            session.plan.newWindow({ name: "first" }),
            session.plan.newWindow({ name: "second", signal: controller.signal }),
          ]),
        ).rejects.toMatchObject({
          applied: 1,
          cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
          phase: "command",
        });
        expect((await server.snapshot()).windows.count({ name: "second" })).toBe(0);
      });
    }, 40_000);

    test("kills the last session in a batch without reading a server that is gone", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const only = (await server.snapshot()).sessions.one();

        await expect(server.batch([only.plan.kill()])).resolves.toEqual([undefined]);
        // The batch reply can precede the last listener closing.
        await waitForProcessExit(fixture.daemonIdentity.pid);
        await expect(server.hasSession(fixture.sessionName)).resolves.toBe(false);
      });
    }, 40_000);

    test("refuses a plan whose argv and resolver came from different servers", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await withSecondServer(fixture, async (other) => {
          const mine = await server.newSession({ name: "mine" });
          const theirs = await other.newSession({ name: "theirs" });
          await other.newSession({ name: "theirs-too" });

          // The argv names `mine` on `server`; the resolver is `theirs` on `other`.
          // Spreading a union-typed plan loses its type, so say what it is.
          const mixed = {
            ...mine.plan.kill(),
            resolve: theirs.plan.kill().resolve,
          } as PlannedOperation<unknown>;
          const reverse = {
            ...theirs.plan.kill(),
            resolve: mine.plan.kill().resolve,
          } as PlannedOperation<unknown>;

          await expect(other.batch([mixed])).rejects.toThrow(TypeError);
          await expect(server.batch([mixed])).rejects.toThrow(TypeError);
          await expect(other.batch([reverse])).rejects.toThrow(TypeError);
          await expect(server.batch([reverse])).rejects.toThrow(TypeError);

          expect((await other.snapshot()).sessions.count()).toBe(2);
          expect((await server.snapshot()).sessions.exists({ name: "mine" })).toBe(true);
        });
      });
    }, 40_000);

    test("refuses every plan's bad timeout before any command runs", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();

        for (const bad of [2 ** 40, 1.5, -1, 0]) {
          /* eslint-disable no-await-in-loop -- each refusal is checked before the next. */
          await expect(
            server.batch([
              session.plan.newWindow({ name: "ran" }),
              session.plan.newWindow({ name: "bad", timeoutMs: bad }),
            ]),
          ).rejects.toThrow(TypeError);
          await expect(
            server.batch([session.plan.newWindow({ name: "ran" })], { timeoutMs: bad }),
          ).rejects.toThrow(TypeError);
          /* eslint-enable no-await-in-loop */
        }
        // `null` is a named choice, not a bad number.
        await expect(
          server.batch([session.plan.newWindow({ name: "fine", timeoutMs: null })]),
        ).resolves.toHaveLength(1);

        expect((await server.snapshot()).windows.count({ name: "ran" })).toBe(0);
      });
    }, 40_000);

    test("says how many commands a failed batch had applied", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const controller = new AbortController();
        controller.abort();

        // A tmux refusal at the third command.
        const refused = await server
          .batch([
            session.plan.newWindow({ name: "one" }),
            session.plan.newWindow({ name: "two" }),
            { argv: ["new-window", "-t", "$999999"], resolve: () => undefined },
            session.plan.newWindow({ name: "never" }),
          ])
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(TmuxBatchError);
        expect(refused).toMatchObject({
          applied: 2,
          cause: expect.any(TmuxCommandError),
          phase: "command",
        });

        // A signal that fired before the second command.
        const cancelled = await server
          .batch([
            session.plan.newWindow({ name: "three" }),
            session.plan.newWindow({ name: "four", signal: controller.signal }),
          ])
          .catch((error: unknown) => error);
        expect(cancelled).toMatchObject({
          applied: 1,
          cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
          phase: "command",
        });

        await expect(
          server.batch([session.plan.newWindow({ name: "zero" })], { signal: controller.signal }),
        ).rejects.toMatchObject({
          applied: 0,
          cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
          phase: "command",
        });

        // A refusal before dispatch ran nothing, so it carries no count.
        const early = await server
          .batch([session.plan.newWindow({ name: "x" }), { argv: [], resolve: () => undefined }])
          .catch((error: unknown) => error);
        expect(early).toBeInstanceOf(TypeError);
        expect(early).not.toHaveProperty("applied");
      });
    }, 40_000);

    test("says every command was applied when the final snapshot fails", async () => {
      await withServer(async (fixture) => {
        const controller = new AbortController();
        const server = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: (report) => {
            if (report.commands.some((command) => command[0] === "new-window")) controller.abort();
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const session = (await server.snapshot()).sessions.one();
        const error = await server
          .batch([session.plan.newWindow({ name: "snap" })], { signal: controller.signal })
          .catch((thrown: unknown) => thrown);
        expect(error).toMatchObject({
          applied: 1,
          cause: { delivery: "not_started", kind: "cancelled" },
          phase: "snapshot",
        });
      });
    }, 40_000);

    test.each([
      ["a shared error", new Error("resolver")],
      ["a shared frozen error", Object.freeze(new Error("resolver"))],
      ["a string", "resolver"],
      ["undefined", undefined],
    ] as const)(
      "keeps independent progress when a resolver throws %s",
      async (_, cause) => {
        await withServer(async (fixture) => {
          const server = serverFor(fixture);
          const session = (await server.snapshot()).sessions.one();
          const plan: PlannedOperation<never> = {
            argv: ["display-message", "-p", "batch"],
            needsSnapshot: false,
            resolve() {
              throw cause;
            },
          };
          const first = await server.batch([plan]).catch((error: unknown) => error);
          const second = await server
            .batch([
              plan,
              session.plan.newWindow({ name: "first-window" }),
              session.plan.newWindow({ name: "second-window" }),
            ])
            .catch((error: unknown) => error);

          expect(first).not.toBe(second);
          for (const [failure, applied] of [
            [first, 1],
            [second, 3],
          ] as const) {
            if (!(failure instanceof TmuxBatchError)) throw new Error("expected a batch error");
            expect(failure).toMatchObject({ applied, code: "TmuxBatchError", phase: "resolve" });
            expect(Object.isFrozen(failure)).toBe(true);
            expect(Object.hasOwn(failure, "cause")).toBe(true);
            expect(failure.cause).toBe(cause);
          }
          if (cause instanceof Error) expect(cause).not.toHaveProperty("applied");
          expect((await server.snapshot()).windows.count({ name: "first-window" })).toBe(1);
          expect((await server.snapshot()).windows.count({ name: "second-window" })).toBe(1);
        });
      },
      40_000,
    );

    test("still takes the snapshot when any plan resolves a handle", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const extra = await session.newWindow({ name: "doomed" });

        const [killed, created] = await server.batch([
          extra.plan.kill(),
          session.plan.newWindow({ name: "kept" }),
        ]);
        expect(killed).toBeUndefined();
        expect(created.name).toBe("kept");
      });
    }, 40_000);
  });
});
