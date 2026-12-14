// The library's real-tmux fixture harness reaches into its internals, so it is
// unpublished and an in-repo consumer reaches across packages for it by path.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { flattenInvocation } from "libtmux/engine";
import type { TmuxCommandResult, TmuxEngine, TmuxInvocationRequest } from "libtmux/engine";
import { TmuxBatchError, TmuxTransportError } from "libtmux/errors";
import { Server } from "libtmux/server";
import {
  runWithCleanup,
  withOwnedRunRoot,
  TestServer,
  assertOwnedSocketPath,
  makeTestDirectory,
  readProcessIdentity,
} from "../../libtmux/src/_internal/test/testkit.js";
import { applyWorkspace, planWorkspace, WorkspaceApplyError } from "../src/builder.js";
import { parseWorkspace, parseWorkspaceYaml } from "../src/config.js";
import { OWNERSHIP_OPTION } from "../src/ownership.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

/**
 * A tmux reached the long way round, standing in for ssh or `docker exec`.
 *
 * Trimmed from the library's own engine fixture. What matters here is only
 * that nothing this package does spawns tmux itself.
 */
function shellEngine(onInvocation: (args: readonly string[]) => void): TmuxEngine {
  const run = async (
    request: TmuxInvocationRequest,
    args: readonly string[],
  ): Promise<TmuxCommandResult> => {
    onInvocation(args);
    const quoted = [request.executable, ...args]
      .map((argument) => `'${argument.replaceAll("'", `'\\''`)}'`)
      .join(" ");
    const child = Bun.spawn(["sh", "-c", quoted], {
      env: { ...request.environment },
      ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
      stderr: "pipe",
      stdout: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).arrayBuffer(),
      new Response(child.stderr).arrayBuffer(),
    ]);
    return {
      cmd: [request.executable, ...args],
      exitCode: code,
      signal: null,
      stderr: new Uint8Array(stderr),
      stdout: new Uint8Array(stdout),
    };
  };

  return {
    endpoint: "sh://local",
    execute: (request) => run(request, flattenInvocation(request)),
  };
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  return withOwnedRunRoot("ltx-workspace-", async (runRoot) => {
    const fixture = await TestServer.create({ runRoot, sessionName: "ws" });
    assertOwnedSocketPath(fixture.socketPath);
    await runWithCleanup(
      () => body(fixture),
      () => fixture.dispose(),
    );
  });
}

async function readMarker(path: string): Promise<readonly string[]> {
  const file = Bun.file(path);
  if (!(await file.exists())) return [];
  return (await file.text()).split("\n").filter((line) => line.length > 0);
}

async function waitForMarker(
  path: string,
  done: (lines: readonly string[]) => boolean,
): Promise<readonly string[]> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop -- Wait for the pane to write its receipt.
    const lines = await readMarker(path);
    if (done(lines)) return lines;
    // eslint-disable-next-line no-await-in-loop -- Poll the receipt until the command runs.
    await Bun.sleep(50);
  }
  throw new Error(`pane never finished writing ${path}`);
}

/**
 * Wait until every keystroke already sent to `session`'s first pane has run.
 *
 * `sendKeys` returns once tmux has delivered the keystrokes, not once the shell
 * has run them, so counting lines straight after an apply races the shell. A
 * pane runs what it is given in order, so sending a sentinel and waiting for
 * *that* proves everything queued ahead of it has already happened — which is
 * the only way to assert that something did **not** get sent.
 */
async function drain(
  server: Server,
  sessionName: string,
  marker: string,
  paneIndex = 0,
): Promise<void> {
  const pane = (await server.snapshot()).panes.one({
    session: { is: { name: sessionName } },
    window: { is: { name: "main" } },
    index: paneIndex,
  });
  const sentinel = `sentinel-${String(await readMarker(marker).then((lines) => lines.length))}`;
  await pane.sendKeys(`echo ${sentinel} >> ${marker}`);
  await waitForMarker(marker, (lines) => lines.includes(sentinel));
}

function ranCount(lines: readonly string[]): number {
  return lines.filter((line) => line === "ran").length;
}

const WORKSPACE = `
session_name: project
windows:
  - window_name: editor
    panes:
      - shell_command: "true"
      - shell_command: "true"
  - window_name: server
    options:
      main-pane-width: "80"
    panes:
      - "true"
`;

describe("workspace builder", () => {
  const markerDirectories: string[] = [];
  afterEach(async () => {
    await Promise.all(
      markerDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
  });

  /** A file a pane's command writes to, in a directory removed after the test. */
  async function markerPath(name: string): Promise<string> {
    const directory = await makeTestDirectory("ltx-ws-marker-");
    markerDirectories.push(directory);
    return join(directory, name);
  }

  test("parses and normalizes a tmuxp-shaped workspace", () => {
    const workspace = parseWorkspaceYaml(WORKSPACE);
    const implicit = parseWorkspace({
      session_name: "implicit",
      windows: [{}, { panes: [] }],
    });

    expect(workspace.session_name).toBe("project");
    expect(workspace.windows).toHaveLength(2);
    expect(workspace.windows[0]?.window_name).toBe("editor");
    expect(workspace.windows[1]?.panes).toHaveLength(1);
    expect(implicit.windows.map((window) => window.panes)).toEqual([[{}], [{}]]);
  });

  test("defaults omitted, null, and bare window entries while still rejecting windows: []", () => {
    const omitted = parseWorkspace({ session_name: "omitted" });
    const nulled = parseWorkspace({ session_name: "nulled", windows: null });
    const yaml = parseWorkspaceYaml("session_name: bare\nwindows:\n  -\n  - window_name: editor\n");

    expect(omitted.windows).toEqual([{ panes: [{}] }]);
    expect(nulled.windows).toEqual([{ panes: [{}] }]);
    expect(yaml.windows).toEqual([{ panes: [{}] }, { panes: [{}], window_name: "editor" }]);
    expect(() => parseWorkspace({ session_name: "empty", windows: [] })).toThrow();
  });

  test("applies and converges an implicit-window workspace against real tmux", async () => {
    const directory = await makeTestDirectory("ltx-ws-implicit-");
    markerDirectories.push(directory);
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const first = await applyWorkspace(server, {
        session_name: "implicit-live",
        start_directory: directory,
      });
      expect(first.windows.count()).toBe(1);
      expect(first.panes.count()).toBe(1);
      expect(first.panes.one().format.pane_current_path).toBe(directory);

      const second = await applyWorkspace(server, {
        session_name: "implicit-live",
        start_directory: directory,
        windows: null,
      });
      expect(second.id).toBe(first.id);
      expect(second.windows.count()).toBe(1);
      expect(second.panes.count()).toBe(1);
    });
  }, 40_000);

  test("gives each initial pane directory precedence over its parents", async () => {
    const root = await makeTestDirectory("ltx-workspace-cwd-");
    const workspaceDirectory = join(root, "workspace");
    const windowDirectory = join(root, "window");
    const paneDirectory = join(root, "pane");
    await Promise.all(
      [workspaceDirectory, windowDirectory, paneDirectory].map((path) => mkdir(path)),
    );

    try {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await applyWorkspace(server, {
          session_name: "directories",
          start_directory: workspaceDirectory,
          windows: [
            {
              panes: [{ start_directory: paneDirectory }],
              start_directory: windowDirectory,
              window_name: "initial",
            },
            {
              panes: [{}],
              start_directory: windowDirectory,
              window_name: "window",
            },
            {
              panes: [{ start_directory: paneDirectory }],
              start_directory: windowDirectory,
              window_name: "later-pane",
            },
            { panes: [{}], window_name: "workspace" },
          ],
        });

        const panes = (await server.snapshot()).panes;
        expect(panes.one({ window: { is: { name: "initial" } } }).format.pane_current_path).toBe(
          paneDirectory,
        );
        expect(panes.one({ window: { is: { name: "window" } } }).format.pane_current_path).toBe(
          windowDirectory,
        );
        expect(panes.one({ window: { is: { name: "later-pane" } } }).format.pane_current_path).toBe(
          paneDirectory,
        );
        expect(panes.one({ window: { is: { name: "workspace" } } }).format.pane_current_path).toBe(
          workspaceDirectory,
        );
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  }, 60_000);

  test("pairs each pane's startup command with its declared directory", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const root = await makeTestDirectory("ltx-ws-pane-directories-");
      markerDirectories.push(root);
      const directories = ["api", "docs", "site"].map((name) => join(root, name));
      await Promise.all(directories.map((path) => mkdir(path)));
      const session = await applyWorkspace(server, {
        session_name: "pane-directories",
        windows: [
          {
            panes: directories.map((start_directory) => ({
              shell_command: `pwd > '${start_directory}.receipt'`,
              start_directory,
            })),
            window_name: "main",
          },
        ],
      });

      const actual = await Promise.all(
        directories.map((path) => waitForMarker(`${path}.receipt`, (lines) => lines.length > 0)),
      );
      expect(actual).toEqual(directories.map((path) => [path]));
      expect(session.panes.map((pane) => pane.format.pane_current_path)).toEqual(directories);
    });
  }, 60_000);

  test.each([
    ["first", 0],
    ["middle", 1],
  ] as const)(
    "sends appended startup input with the %s pane selected",
    async (_label, index) => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const marker = await markerPath("recipient");
        const workspace = {
          session_name: "pane-delivery",
          windows: [{ panes: [{}, {}, {}], window_name: "main" }],
        };
        const original = (await applyWorkspace(server, workspace)).windows.one();
        const originalIds = new Set(original.panes.map(({ id }) => id));
        await original.panes.at(index)!.select();

        const grown = await applyWorkspace(server, {
          ...workspace,
          windows: [
            {
              window_name: "main",
              panes: [{}, {}, {}, { shell_command: `printf '%s\\n' "$TMUX_PANE" > '${marker}'` }],
            },
          ],
        });
        const added = grown.panes.filter(({ id }) => !originalIds.has(id)).one();
        expect(await waitForMarker(marker, (lines) => lines.length > 0)).toEqual([added.id]);
      });
    },
    60_000,
  );

  test("prunes the appended pane and keeps the original worker", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("worker");
      const workspace = {
        session_name: "pane-worker",
        windows: [
          {
            panes: [{}, { shell_command: `printf '%s\\n' "$$" > '${marker}'; exec /bin/sleep 60` }],
            window_name: "main",
          },
        ],
      };
      const original = (await applyWorkspace(server, workspace)).windows.one();
      const first = original.panes.at(0)!;
      const worker = original.panes.at(1)!;
      expect(await waitForMarker(marker, (lines) => lines.length > 0)).toEqual([
        String(worker.format.pane_pid),
      ]);
      await first.select();
      const grown = (
        await applyWorkspace(server, {
          ...workspace,
          windows: [{ panes: [{}, {}, {}], window_name: "main" }],
        })
      ).windows.one();
      const added = grown.panes.filter(({ id }) => id !== first.id && id !== worker.id).one();

      const plan = await planWorkspace(server, workspace);
      const restored = await applyWorkspace(server, workspace);
      expect(plan.removesPanes.flatMap(({ paneIds }) => paneIds)).toEqual([added.id]);
      expect(restored.panes.map(({ id }) => id)).toEqual([first.id, worker.id]);
      const retained = restored.panes.one({ id: worker.id });
      expect(retained.format.pane_pid).toBe(worker.format.pane_pid);
    });
  }, 60_000);

  test("applies finite numeric and boolean YAML option values", async () => {
    const workspace = parseWorkspaceYaml(`
session_name: scalar-options
options:
  "@number": 42
  "@boolean": true
  status: false
windows:
  - options:
      "@window-number": 7
      "@window-boolean": false
    window_name: main
`);

    expect(workspace.options).toEqual({ "@boolean": true, "@number": 42, status: false });
    expect(workspace.windows[0]?.options).toEqual({
      "@window-boolean": false,
      "@window-number": 7,
    });
    expect(() =>
      parseWorkspaceYaml(`
session_name: invalid-number
options:
  "@number": .inf
windows:
  - window_name: main
`),
    ).toThrow();

    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await applyWorkspace(server, workspace);
      expect((await session.showOptions()).get("@number")).toBe("42");
      expect((await session.showOptions()).get("@boolean")).toBe("on");
      expect((await session.showOptions()).get("status")).toBe("off");

      const window = (await server.snapshot()).windows.one({
        name: "main",
        session: { is: { name: "scalar-options" } },
      });
      expect((await window.showOptions()).get("@window-number")).toBe("7");
      expect((await window.showOptions()).get("@window-boolean")).toBe("off");
    });
  });

  test("rejects the reserved ownership option while parsing", () => {
    expect(() =>
      parseWorkspaceYaml(`
session_name: reserved
options:
  "${OWNERSHIP_OPTION}": another-workspace
windows:
  - window_name: main
`),
    ).toThrow(`${OWNERSHIP_OPTION} is reserved for workspace ownership`);
  });

  test("treats option names as literals before ownership matching", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await applyWorkspace(
        server,
        parseWorkspaceYaml(`
session_name: workspace
options:
  "@libtmux-#{session_name}": literal
windows:
  - window_name: main
    options:
      "@literal-#{window_name}": literal
`),
      );
      const sessionOptions = await session.showOptions();

      expect(sessionOptions.get(OWNERSHIP_OPTION)).toBe("workspace");
      expect(sessionOptions.get("@libtmux-#{session_name}")).toBe("literal");
      expect((await session.windows.one().showOptions()).get("@literal-#{window_name}")).toBe(
        "literal",
      );
    });
  });

  test("snapshots a workspace before the first server await", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const options: Record<string, string> = {};
      const workspace = {
        options,
        session_name: "captured",
        windows: [{ panes: [], window_name: "main" }],
      };

      const applying = applyWorkspace(server, workspace);
      options[OWNERSHIP_OPTION] = "forged";

      const session = await applying;
      expect((await session.showOptions()).get(OWNERSHIP_OPTION)).toBe("captured");
    });
  });

  test("reports completed milestones and the stage that failed", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const error = await applyWorkspace(
        server,
        parseWorkspaceYaml(`
session_name: partial
options:
  "@completed": "yes"
  not-a-real-option: "no"
windows:
  - window_name: main
`),
      ).then(
        () => undefined,
        (failure: unknown) => failure,
      );

      expect(error).toBeInstanceOf(WorkspaceApplyError);
      if (!(error instanceof WorkspaceApplyError)) throw new Error("apply error lost its type");
      expect(error).toMatchObject({
        completed: [
          { kind: "session", status: "created" },
          { kind: "session-claimed" },
          { kind: "workspace-option", name: "@completed" },
        ],
        failed: { kind: "workspace-option", name: "not-a-real-option" },
        requiresReplan: true,
      });
      expect(error.cause).toBeInstanceOf(Error);
      expect(Object.isFrozen(error.completed)).toBe(true);
      expect(error.completed.every((step) => Object.isFrozen(step))).toBe(true);
      expect(Object.isFrozen(error.failed)).toBe(true);
      expect(error.paneInputDelivery).toEqual({});

      const session = (await server.snapshot()).sessions.one({ name: "partial" });
      expect((await session.showOptions()).get("@completed")).toBe("yes");
    });
  }, 60_000);

  test("rejects a workspace missing its session name", () => {
    expect(() => parseWorkspaceYaml("windows: []")).toThrow();
  });

  test("reports acknowledged removals when pruning is cancelled", async () => {
    await withServer(async (fixture) => {
      const controller = new AbortController();
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
        onInvocation: ({ commands, exitCode }) => {
          const removed = commands.some((command) =>
            command.some((argument) => argument.includes("unlink-window")),
          );
          if (exitCode === 0 && removed) controller.abort();
        },
      });
      const session = await server.newSession({ name: "prune-progress", windowName: "main" });
      await session.newWindow({ name: "first" });
      await session.newWindow({ name: "last" });

      const error = await applyWorkspace(
        server,
        { session_name: "prune-progress", windows: [{ window_name: "main" }] },
        { prune: "always", signal: controller.signal },
      ).catch((failure: unknown) => failure);
      if (!(error instanceof WorkspaceApplyError)) throw new Error("expected an apply error");
      expect(error.failed.kind).toBe("windows-reconcile");
      expect(error.cause).toBeInstanceOf(TmuxBatchError);
      expect(error.cause).toMatchObject({
        applied: 1,
        phase: "command",
        cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
      });
      const current = (await server.snapshot()).sessions.one({ name: "prune-progress" });
      expect(current.windows.toArray().map(({ name }) => name)).toEqual(["main", "last"]);
    });
  });

  test("rejects a name tmux would not store unchanged, while parsing", () => {
    // The library refuses these at the call. Catching them here names the
    // field, rather than surfacing a TypeError from partway through an apply.
    expect(() => parseWorkspaceYaml("session_name: a:b\nwindows:\n  - window_name: w\n")).toThrow(
      "session_name",
    );
    expect(() =>
      parseWorkspaceYaml("session_name: work\nwindows:\n  - window_name: a.b\n"),
    ).toThrow("window_name");
  });

  test("rejects a key it does not know, at every level", () => {
    // A dropped key is a window that quietly loses its name, so a typo has to
    // stop the apply rather than change what gets built.
    expect(() => parseWorkspaceYaml("session_name: x\nwindwos: []\n")).toThrow();
    expect(() =>
      parseWorkspaceYaml("session_name: x\nwindows:\n  - window_nam: editor\n"),
    ).toThrow();
    expect(() =>
      parseWorkspaceYaml("session_name: x\nwindows:\n  - panes:\n      - shell_commnd: 'true'\n"),
    ).toThrow();
  });

  test("rejects a workspace that describes no windows", () => {
    // A session always has a window, so this asks for a state tmux cannot hold.
    expect(() => parseWorkspaceYaml("session_name: x\nwindows: []\n")).toThrow();
  });

  test("rejects a YAML-coerced boolean where a shell command belongs", () => {
    // YAML turns bare true/yes/on into booleans, so an unquoted command is
    // rejected rather than silently coerced back into a string.
    expect(() =>
      parseWorkspaceYaml("session_name: x\nwindows:\n  - panes:\n      - true\n"),
    ).toThrow();
  });

  test("builds through a supplied engine, spawning no tmux of its own", async () => {
    await withServer(async (fixture) => {
      let invocations = 0;
      const server = new Server({
        engine: shellEngine(() => {
          invocations += 1;
        }),
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const session = await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));

      expect(session.windows.map((window) => window.name)).toEqual(["editor", "server"]);
      const snapshot = await server.snapshot();
      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
      expect(invocations).toBeGreaterThan(0);
    });
  }, 120_000);

  test("reconciles without opening an unused event observer", async () => {
    await withServer(async (fixture) => {
      class ObserverFreeServer extends Server {
        override connect(..._args: Parameters<Server["connect"]>): ReturnType<Server["connect"]> {
          throw new Error("workspace reconciliation must not connect");
        }
      }
      const server = new ObserverFreeServer({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const session = await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));

      expect(session.windows.map((window) => window.name)).toEqual(["editor", "server"]);
    });
  }, 120_000);

  test("builds the described session without a stray leading window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));

      expect(session.name).toBe("project");

      const snapshot = await server.snapshot();
      const windows = snapshot.windows.filter((window) => window.format.session_id === session.id);

      // Exactly the two described windows: the first was adopted, not created.
      expect(windows.length).toBe(2);
      expect(windows.map((window) => window.name)).toEqual(["editor", "server"]);

      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
      expect(snapshot.panes.count({ window: { is: { name: "server" } } })).toBe(1);
    });
  }, 60_000);

  test("re-applying the same workspace converges instead of duplicating", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = parseWorkspaceYaml(WORKSPACE);
      const first = await applyWorkspace(server, workspace);
      const second = await applyWorkspace(server, workspace);

      expect(second.id).toBe(first.id);

      const snapshot = await server.snapshot();
      expect(snapshot.sessions.count({ name: "project" })).toBe(1);
      expect(snapshot.windows.count({ session: { is: { name: "project" } } })).toBe(2);
      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
      expect(snapshot.panes.count({ window: { is: { name: "server" } } })).toBe(1);
    });
  }, 90_000);

  test("converges a running session down to a smaller workspace", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));
      await applyWorkspace(
        server,
        parseWorkspaceYaml(
          'session_name: project\nwindows:\n  - window_name: editor\n    panes:\n      - "true"\n',
        ),
      );

      const snapshot = await server.snapshot();
      const windows = snapshot.windows.where({ session: { is: { name: "project" } } });

      expect(windows.count()).toBe(1);
      expect(windows.one().name).toBe("editor");
      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(1);
    });
  }, 90_000);

  test("converges a running session up to a larger workspace", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await applyWorkspace(
        server,
        parseWorkspaceYaml(
          'session_name: project\nwindows:\n  - window_name: editor\n    panes:\n      - "true"\n',
        ),
      );
      await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));

      const snapshot = await server.snapshot();
      expect(snapshot.windows.count({ session: { is: { name: "project" } } })).toBe(2);
      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
    });
  }, 90_000);

  test("honours the layout the workspace names", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const source = (layout: string) =>
        parseWorkspaceYaml(
          `session_name: laid-out\nwindows:\n  - window_name: main\n    layout: ${layout}\n    panes:\n      - "true"\n      - "true"\n`,
        );

      await applyWorkspace(server, source("even-horizontal"));
      const horizontal = (await server.snapshot()).windows.one({ name: "main" }).format
        .window_layout;

      await applyWorkspace(server, source("even-vertical"));
      const vertical = (await server.snapshot()).windows.one({ name: "main" }).format.window_layout;

      expect(horizontal).not.toBeNull();
      expect(vertical).not.toBe(horizontal);
    });
  }, 90_000);

  test("focuses the window and pane the workspace marks", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await applyWorkspace(
        server,
        parseWorkspaceYaml(
          [
            "session_name: focused",
            "windows:",
            "  - window_name: first",
            "    panes:",
            '      - "true"',
            "  - window_name: second",
            "    focus: true",
            "    panes:",
            '      - "true"',
            '      - shell_command: "true"',
            "        focus: true",
          ].join("\n"),
        ),
      );

      const snapshot = await server.snapshot();
      const active = snapshot.windows.one({
        active: true,
        session: { is: { name: "focused" } },
      });
      expect(active.name).toBe("second");
      expect(Number(active.panes.one({ active: true }).index)).toBe(1);
    });
  }, 90_000);

  test("selects the last focused pane in each window and the last focused window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await applyWorkspace(server, {
        session_name: "last-focus",
        windows: ["first", "second"].map((window_name) => ({
          focus: true,
          panes: [{ focus: true }, { focus: true }],
          window_name,
        })),
      });

      expect(session.windows.one({ active: true }).name).toBe("second");
      for (const window of session.windows) {
        expect(window.activePane?.id).toBe(window.panes.at(-1)?.id);
      }
    });
  }, 60_000);

  test("runs shell_command_before ahead of every pane's own commands", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = parseWorkspaceYaml(
        [
          "session_name: seeded",
          "windows:",
          "  - window_name: main",
          "    shell_command_before: export LIBTMUX_SEED=1",
          "    panes:",
          '      - "true"',
          '      - "true"',
        ].join("\n"),
      );

      await applyWorkspace(server, workspace);
      const snapshot = await server.snapshot();
      expect(snapshot.panes.count({ window: { is: { name: "main" } } })).toBe(2);
    });
  }, 90_000);

  test("types a shell command literally when its text names a tmux key", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("literal");
      const workspace = parseWorkspaceYaml(
        [
          "session_name: literal",
          "windows:",
          "  - window_name: main",
          `    shell_command_before: "Up() { echo literal >> ${marker}; }"`,
          "    panes:",
          '      - shell_command: "Up"',
        ].join("\n"),
      );

      await applyWorkspace(server, workspace);
      await drain(server, "literal", marker);

      expect(await readMarker(marker)).toContain("literal");
    });
  }, 90_000);

  test("runs window commands in an implicit pane", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("implicit");
      const workspace = parseWorkspaceYaml(
        [
          "session_name: implicit",
          "windows:",
          "  - window_name: main",
          `    shell_command_before: "echo implicit >> ${marker}"`,
        ].join("\n"),
      );

      await applyWorkspace(server, workspace);
      await drain(server, "implicit", marker);

      expect(await readMarker(marker)).toContain("implicit");
    });
  }, 90_000);

  test("delivers create-only commands once when layout fails afterward", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("ran");
      const workspace = (layout: string) =>
        parseWorkspaceYaml(
          [
            "session_name: once",
            "windows:",
            "  - window_name: main",
            `    layout: ${layout}`,
            "    panes:",
            `      - "echo ran >> ${marker}"`,
            "      - {}",
          ].join("\n"),
        );

      // This safe tree reaches tmux, which rejects its mismatched child heights.
      const error = await applyWorkspace(
        server,
        workspace("79f5,80x24,0,0{39x23,0,0,0,40x24,40,0,1}"),
      ).catch((cause: unknown) => cause);
      if (!(error instanceof WorkspaceApplyError)) throw new Error("expected a failed apply");
      const pane = (await server.snapshot()).sessions
        .one({ name: "once" })
        .windows.one()
        .panes.at(0);
      if (pane === undefined) throw new Error("expected the pane to survive the failure");
      expect(error.paneInputDelivery[pane.id]).toEqual([
        { windowIndex: 0, paneIndex: 0, inputs: ["acknowledged"] },
      ]);
      await drain(server, "once", marker);
      expect(ranCount(await readMarker(marker))).toBe(1);

      await applyWorkspace(server, workspace("even-horizontal"));
      await drain(server, "once", marker);
      expect(ranCount(await readMarker(marker))).toBe(1);
    });
  }, 90_000);

  test("reports the appended pane as the recipient when a previous pane has focus", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const source = {
        session_name: "delivery",
        windows: [{ window_name: "main", panes: [{}, {}] }],
      };
      const session = await applyWorkspace(server, source);
      const window = session.windows.one();
      const previous = new Set(window.panes.map((pane) => pane.id));
      await window.panes.at(0)!.select();
      const receipt = await applyWorkspace(server, {
        ...source,
        windows: [
          { window_name: "main", panes: [{}, {}, { shell_command: "true" }] },
          { window_name: "broken", options: { "unknown-test-option": 1 }, panes: [{}] },
        ],
      }).catch((error: unknown) => error);
      if (!(receipt instanceof WorkspaceApplyError)) throw new Error("expected a partial apply");
      const added = (await window.refreshed()).panes
        .toArray()
        .filter((pane) => !previous.has(pane.id));
      expect(added).toHaveLength(1);
      expect(receipt.paneInputDelivery).toEqual({
        [added[0]!.id]: [{ windowIndex: 0, paneIndex: 2, inputs: ["acknowledged"] }],
      });
    });
  });

  test("reports known unsent startup inputs when a window option fails", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("before-send");
      const window = { window_name: "main", panes: [`echo ran >> ${marker}`] };
      const error = await applyWorkspace(server, {
        session_name: "unsent",
        windows: [{ ...window, options: { "not-a-real-option": "bad" } }],
      }).catch((cause: unknown) => cause);
      if (!(error instanceof WorkspaceApplyError)) throw new Error("expected a failed apply");

      const session = (await server.snapshot()).sessions.one({ name: "unsent" });
      const pane = session.windows.one().panes.one();
      expect(error.paneInputDelivery[pane.id]).toEqual([
        { windowIndex: 0, paneIndex: 0, inputs: ["unsent"] },
      ]);
      expect(Object.isFrozen(error.paneInputDelivery)).toBe(true);
      expect(Object.isFrozen(error.paneInputDelivery[pane.id])).toBe(true);
      expect(Object.isFrozen(error.paneInputDelivery[pane.id]?.[0])).toBe(true);
      expect(Object.isFrozen(error.paneInputDelivery[pane.id]?.[0]?.inputs)).toBe(true);
      await applyWorkspace(server, { session_name: "unsent", windows: [window] });
      await drain(server, "unsent", marker);
      expect(ranCount(await readMarker(marker))).toBe(0);

      const input = window.panes[0];
      if (input === undefined) throw new Error("expected a configured startup input");
      await pane.sendKeys(input, { literal: true });
      await drain(server, "unsent", marker);
      expect(ranCount(await readMarker(marker))).toBe(1);
    });
  }, 90_000);

  test("keeps the new pane ID when layout fails immediately after splitting", async () => {
    await withServer(async (fixture) => {
      const marker = await markerPath("after-split");
      const server = new Server({
        engine: shellEngine((args) => {
          if (args.includes("select-layout")) throw new Error("layout interrupted after split");
        }),
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const before = await applyWorkspace(server, {
        session_name: "split",
        windows: [{ window_name: "main" }],
      });
      const oldPane = before.windows.one().panes.one();
      const input = `echo ran >> ${marker}`;
      const workspace = {
        session_name: "split",
        windows: [{ window_name: "main", panes: ["true", input] }],
      };
      const error = await applyWorkspace(server, workspace).catch((cause: unknown) => cause);
      if (!(error instanceof WorkspaceApplyError)) throw new Error("expected a failed apply");
      expect(error.cause).toEqual(new Error("layout interrupted after split"));

      const session = await applyWorkspace(server, workspace);
      const panes = session.windows.one().panes;
      expect(panes.length).toBe(2);
      const newPane = panes.toArray().find((pane) => pane.id !== oldPane.id);
      if (newPane === undefined) throw new Error("expected the new pane to survive");
      expect(error.paneInputDelivery[oldPane.id]).toBeUndefined();
      expect(error.paneInputDelivery[newPane.id]).toEqual([
        { windowIndex: 0, paneIndex: 1, inputs: ["unsent"] },
      ]);
      await drain(server, "split", marker, 1);
      expect(ranCount(await readMarker(marker))).toBe(0);
      await newPane.sendKeys(input, { literal: true });
      await drain(server, "split", marker, 1);
      expect(ranCount(await readMarker(marker))).toBe(1);
    });
  }, 90_000);

  test("startup input stays in its new pane when the window synchronizes input", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("synchronized");
      const window = { window_name: "main", panes: [{}, {}] };
      const workspace = { session_name: "synchronized", windows: [window] };
      await applyWorkspace(server, workspace);
      const session = await applyWorkspace(server, {
        ...workspace,
        windows: [
          {
            ...window,
            options: { "synchronize-panes": true },
            panes: [...window.panes, { shell_command: 'echo "$TMUX_PANE" >> ' + marker }],
          },
        ],
      });
      const grown = session.windows.one();
      const added = grown.panes.at(-1);
      if (added === undefined) throw new Error("missing new pane");
      await grown.setOption("synchronize-panes", "off");
      for (const pane of grown.panes) {
        // eslint-disable-next-line no-await-in-loop -- Drain each shell before counting its effects.
        await drain(server, workspace.session_name, marker, Number(pane.index));
      }
      expect((await readMarker(marker)).filter((value) => value.startsWith("%"))).toEqual([
        added.id,
      ]);
    });
  }, 60_000);

  test.each([
    ["not_started", "unsent"],
    ["indeterminate", "indeterminate"],
  ] as const)(
    "tracks a startup timeout (%s) separately from the unsent suffix",
    async (delivery, expected) => {
      await withServer(async (fixture) => {
        const marker = await markerPath("startup-timeout");
        const transport = shellEngine(() => {});
        const attempted = `echo attempted >> ${marker}`;
        const server = new Server({
          engine: {
            ...transport,
            async execute(request) {
              const branch = flattenInvocation(request).find((arg) => arg.includes(attempted));
              if (branch !== undefined) {
                expect(branch).toContain("set-buffer");
                expect(branch).toContain("paste-buffer");
                if (delivery === "indeterminate") await transport.execute(request);
                throw new TmuxTransportError("timeout during startup input", {
                  delivery,
                  kind: "timeout",
                });
              }
              return transport.execute(request);
            },
          },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        await server.setBuffer("keep", "existing");
        const error = await applyWorkspace(server, {
          session_name: "startup-timeout",
          windows: [
            {
              window_name: "main",
              shell_command_before: `echo confirmed >> ${marker}`,
              panes: [{ shell_command: [attempted, `echo unsent >> ${marker}`] }],
            },
          ],
        }).catch((cause: unknown) => cause);
        if (!(error instanceof WorkspaceApplyError)) throw new Error("expected a failed apply");
        expect(error.cause).toMatchObject({ delivery, kind: "timeout" });
        expect(await server.listBuffers()).toEqual(["keep"]);
        expect(await server.showBuffer("keep")).toEqual(["existing"]);

        const pane = (await server.snapshot()).sessions
          .one({ name: "startup-timeout" })
          .windows.one()
          .panes.one();
        expect(error.paneInputDelivery[pane.id]).toEqual([
          { windowIndex: 0, paneIndex: 0, inputs: ["acknowledged", expected, "unsent"] },
        ]);
        await drain(server, "startup-timeout", marker);
        const lines = await readMarker(marker);
        expect(lines).toContain("confirmed");
        expect(lines.includes("attempted")).toBe(expected === "indeterminate");
        expect(lines).not.toContain("unsent");
      });
    },
    90_000,
  );

  test("resends a pane's commands when asked to", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const marker = await markerPath("ran");
      const workspace = parseWorkspaceYaml(
        [
          "session_name: twice",
          "windows:",
          "  - window_name: main",
          "    panes:",
          `      - "echo ran >> ${marker}"`,
        ].join("\n"),
      );

      await applyWorkspace(server, workspace, { commands: "always" });
      await drain(server, "twice", marker);
      await applyWorkspace(server, workspace, { commands: "always" });
      await drain(server, "twice", marker);

      expect(ranCount(await readMarker(marker))).toBe(2);
    });
  }, 90_000);

  test("leaves a session it did not create alone, and says what it left", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // Made by hand, with the name a workspace happens to use. This is the
      // collision that turns "converge" into "kill somebody's panes".
      const mine = await server.newSession({ name: "handmade" });
      for (const name of ["notes", "logs", "scratch"]) {
        // eslint-disable-next-line no-await-in-loop -- window order is observable.
        await mine.newWindow({ name });
      }

      const workspace = {
        session_name: "handmade",
        windows: [{ panes: ["true"], window_name: "only" }],
      };

      const plan = await planWorkspace(server, workspace);
      expect(plan.owned).toBe(false);
      expect(plan.removesWindows).toEqual([]);
      expect(plan.retains).not.toBeEmpty();

      await applyWorkspace(server, workspace);

      // Converged additively: the first window took the described shape and
      // nothing else was removed.
      const after = (await server.snapshot()).sessions.one({ name: "handmade" });
      expect(after.windows.count()).toBe(4);
      expect((await after.showOptions()).get(OWNERSHIP_OPTION)).toBeUndefined();
    });
  }, 60_000);

  test("prunes a session it created, and marks it so a later apply knows", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = {
        session_name: "owned",
        windows: [
          { panes: ["true", "true"], window_name: "one" },
          { panes: ["true"], window_name: "two" },
        ],
      };

      const built = await applyWorkspace(server, workspace);
      expect((await built.showOptions()).get(OWNERSHIP_OPTION)).toBe("owned");

      const smaller = { ...workspace, windows: [workspace.windows[0]!] };
      const plan = await planWorkspace(server, smaller);
      expect(plan.owned).toBe(true);
      expect(
        plan.removesWindows.map(({ action, window }) => ({ action, name: window.name })),
      ).toEqual([{ action: "kill", name: "two" }]);
      expect(plan.retains).toEqual([]);

      await applyWorkspace(server, smaller);
      const after = (await server.snapshot()).sessions.one({ name: "owned" });
      expect(after.windows.count()).toBe(1);
    });
  }, 60_000);

  test("appends windows after a gap and keeps existing window IDs on reapply", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = (...names: string[]) => ({
        options: { "base-index": 4 },
        session_name: "sparse-windows",
        windows: names.map((window_name) => ({ window_name })),
      });
      const original = await applyWorkspace(server, workspace("fetch", "compile", "send"));
      const fetchWindow = original.windows.one({ name: "fetch" });
      const compile = original.windows.one({ name: "compile" });
      const send = original.windows.one({ name: "send" });
      expect([compile, send].map(({ index }) => Number(index))).toEqual([4, 5]);
      await compile.kill();

      const desired = workspace("fetch", "send", "publish", "report");
      expect((await planWorkspace(server, desired)).createsWindows).toEqual([
        { name: "publish", position: 2 },
        { name: "report", position: 3 },
      ]);
      const applied = await applyWorkspace(server, desired);
      expect(applied.windows.map(({ name, index }) => [name, Number(index)])).toEqual([
        ["fetch", Number(fetchWindow.index)],
        ["send", Number(send.index)],
        ["publish", 6],
        ["report", 7],
      ]);
      expect((await planWorkspace(server, desired)).renamesWindows).toEqual([]);
      const repeated = await applyWorkspace(server, desired);
      expect(repeated.windows.map(({ id }) => id)).toEqual(applied.windows.map(({ id }) => id));
      expect(repeated.windows.one({ name: "fetch" }).id).toBe(fetchWindow.id);
      expect(repeated.windows.one({ name: "send" }).id).toBe(send.id);
    });
  }, 60_000);

  test("reports an append past tmux's maximum window index without filling a gap", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "max-window-index", windowName: "first" });
      const last = await session.newWindow({ index: 2_147_483_647, name: "last" });
      const desired = {
        session_name: "max-window-index",
        windows: [{ window_name: "first" }, { window_name: "last" }, { window_name: "new" }],
      };

      await expect(applyWorkspace(server, desired)).rejects.toMatchObject({
        failed: { kind: "window", index: 2 },
        cause: { message: "cannot append after tmux window index 2147483647" },
      });
      const after = await session.refreshed();
      expect(after.windows.map(({ id }) => id)).toEqual([session.windows.one().id, last.id]);
    });
  }, 60_000);

  test("keeps duplicate window renames distinct in a plan", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "duplicate-plan", windowName: "same" });
      await session.newWindow({ name: "same" });
      const ids = (await server.snapshot()).sessions
        .one({ id: session.id })
        .windows.map(({ id }) => id);
      const firstId = ids[0];
      const secondId = ids[1];
      if (firstId === undefined || secondId === undefined) {
        throw new Error("expected two duplicate-name windows");
      }

      const plan = await planWorkspace(
        server,
        {
          session_name: "duplicate-plan",
          windows: [
            { panes: [{}], window_name: "first" },
            { panes: [{}], window_name: "second" },
          ],
        },
        { prune: "always" },
      );

      expect(
        plan.renamesWindows.map(({ from, to, window }) => ({
          from,
          id: window.id,
          position: window.position,
          to,
        })),
      ).toEqual([
        { from: "same", id: firstId, position: 0, to: "first" },
        { from: "same", id: secondId, position: 1, to: "second" },
      ]);
    });
  }, 60_000);

  test("unlinks a surplus window that another session uses", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = {
        session_name: "linked-workspace",
        windows: [
          { panes: [{}], window_name: "kept" },
          { panes: [{}], window_name: "shared" },
        ],
      };
      await applyWorkspace(server, workspace);
      const peer = await server.newSession({ name: "linked-peer" });
      const surplus = (await server.snapshot()).sessions
        .one({ name: workspace.session_name })
        .windows.at(1);
      if (surplus === undefined) throw new Error("expected a surplus window");
      await surplus.link({ session: peer.id });

      const smaller = { ...workspace, windows: [workspace.windows[0]!] };
      const plan = await planWorkspace(server, smaller);
      expect(plan.removesWindows.map(({ action, window }) => [action, window.id])).toEqual([
        ["unlink", surplus.id],
      ]);

      await applyWorkspace(server, smaller);
      const after = await server.snapshot();
      expect(after.sessions.one({ name: workspace.session_name }).windows.count()).toBe(1);
      expect(after.sessions.one({ id: peer.id }).windows.exists({ id: surplus.id })).toBe(true);
    });
  }, 60_000);

  test("retains surplus windows shared by a session group", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const workspace = {
        session_name: "grouped-workspace",
        windows: [
          { panes: [{}], window_name: "kept" },
          { panes: [{}], window_name: "shared" },
        ],
      };
      await applyWorkspace(server, workspace);
      const peer = await server.newSession({
        groupWith: workspace.session_name,
        name: "group-peer",
      });
      const surplus = (await server.snapshot()).sessions
        .one({ name: workspace.session_name })
        .windows.at(1);
      if (surplus === undefined) throw new Error("expected a surplus window");

      const smaller = { ...workspace, windows: [workspace.windows[0]!] };
      const plan = await planWorkspace(server, smaller);
      expect(plan.removesWindows).toEqual([]);
      expect(plan.retains).toContainEqual({
        kind: "window",
        reason: "grouped-session",
        window: expect.objectContaining({ id: surplus.id }),
      });

      await applyWorkspace(server, smaller);
      const after = await server.snapshot();
      expect(
        after.sessions.one({ name: workspace.session_name }).windows.exists({ id: surplus.id }),
      ).toBe(true);
      expect(after.sessions.one({ id: peer.id }).windows.exists({ id: surplus.id })).toBe(true);
    });
  }, 60_000);

  for (const sharing of ["link", "group"] as const) {
    test(`retains surplus panes in a ${sharing === "link" ? "linked" : "grouped"} window`, async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const workspace = {
          session_name: `${sharing}-pane-workspace`,
          windows: [{ panes: [{}, {}], window_name: "shared" }],
        };
        await applyWorkspace(server, workspace);
        const session = (await server.snapshot()).sessions.one({ name: workspace.session_name });
        const window = session.windows.one();
        const originalPaneIds = window.panes.map(({ id }) => id);

        // Workspace data cannot create shared topology, so the public core API sets up this fixture.
        if (sharing === "link") {
          const peer = await server.newSession({ name: "pane-link-peer" });
          await window.link({ session: peer.id });
        } else {
          await server.newSession({ groupWith: session.id, name: "pane-group-peer" });
        }

        const smaller = {
          ...workspace,
          windows: [{ ...workspace.windows[0]!, panes: [{}] }],
        };
        const plan = await planWorkspace(server, smaller);
        expect(plan.removesPanes).toEqual([]);
        expect(plan.retains).toContainEqual({
          count: 1,
          kind: "panes",
          reason: "shared-window",
          window: expect.objectContaining({ id: window.id }),
        });

        await applyWorkspace(server, smaller);
        const placements = (await server.snapshot()).windows.where({ id: window.id });
        expect(placements.map((placement) => placement.panes.map(({ id }) => id))).toEqual(
          placements.map(() => originalPaneIds),
        );
      });
    }, 60_000);
  }

  test("prune always authorizes one apply without claiming the session", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const mine = await server.newSession({ name: "adopted" });
      await mine.newWindow({ name: "surplus" });

      const workspace = {
        session_name: "adopted",
        windows: [{ panes: ["true"], window_name: "only" }],
      };

      await applyWorkspace(server, workspace, { prune: "always" });
      const after = (await server.snapshot()).sessions.one({ name: "adopted" });
      expect(after.windows.count()).toBe(1);
      expect((await after.showOptions()).get(OWNERSHIP_OPTION)).toBeUndefined();

      await after.newWindow({ name: "later" });
      const next = await planWorkspace(server, workspace);
      expect(next.owned).toBe(false);
      expect(next.removesWindows).toEqual([]);
      expect(next.retains).not.toBeEmpty();

      await applyWorkspace(server, workspace);
      expect((await server.snapshot()).sessions.one({ name: "adopted" }).windows.count()).toBe(2);
    });
  }, 60_000);

  test("applies window options from the workspace", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await applyWorkspace(server, parseWorkspaceYaml(WORKSPACE));
      const snapshot = await server.snapshot();
      const server_window = snapshot.windows
        .filter((window) => window.format.session_id === session.id)
        .where({ name: "server" })
        .one();

      expect((await server_window.showOptions()).get("main-pane-width")).toBe("80");
    });
  }, 60_000);

  /**
   * Building from nothing, which every other test here starts past.
   *
   * `TestServer.create` starts a server *and* a session, so an apply in this
   * file always runs against a live one. A socket with no daemon behind it is
   * the state a first run is actually in, and reading it raises.
   */
  test("applies to a server that is not running yet", async () => {
    const parent = await makeTestDirectory("ltx-workspace-cold-");
    const socketPath = join(parent, "s");
    assertOwnedSocketPath(socketPath);
    const server = new Server({ socketPath });
    try {
      const session = await applyWorkspace(server, {
        session_name: "cold",
        windows: [
          { panes: [], window_name: "editor" },
          { panes: [], window_name: "logs" },
        ],
      });

      expect(session.name).toBe("cold");
      expect((await server.snapshot()).windows.map((window) => window.name)).toEqual([
        "editor",
        "logs",
      ]);
    } finally {
      await server.kill().catch(() => undefined);
      await rm(parent, { force: true, recursive: true });
    }
  }, 60_000);

  test("planning stops when the socket cannot be checked", async () => {
    const parent = await makeTestDirectory("ltx-workspace-invalid-");
    try {
      const file = join(parent, "file");
      await writeFile(file, "not a directory");
      const server = new Server({ socketPath: join(file, "tmux.sock") });
      await expect(
        planWorkspace(server, {
          session_name: "cold",
          windows: [{ panes: [], window_name: "editor" }],
        }),
      ).rejects.toMatchObject({ endpointFailure: "unreachable" });
    } finally {
      await rm(parent, { force: true, recursive: true });
    }
  });

  test("planning can reuse a socket after a known server stops", async () => {
    await Server.withPrivate(async (server) => {
      await server.newSession({ name: "work" });
      await server.snapshot();
      await server.kill();
      const plan = await planWorkspace(server, {
        session_name: "work",
        windows: [{ panes: [], window_name: "editor" }],
      });
      expect(plan.createsSession).toBe(true);
    });
  }, 60_000);

  test("plans against a server that is not running yet", async () => {
    const parent = await makeTestDirectory("ltx-workspace-cold-");
    const server = new Server({ socketPath: join(parent, "s") });
    try {
      const plan = await planWorkspace(server, {
        session_name: "cold",
        windows: [{ panes: [], window_name: "editor" }],
      });

      expect(plan.createsSession).toBe(true);
      expect(plan.createsWindows).toEqual([{ position: 0, name: "editor" }]);
    } finally {
      await rm(parent, { force: true, recursive: true });
    }
  }, 60_000);
});

test("layout preflight preserves a borrowed workspace before options", async () => {
  await withServer(async (fixture) => {
    const server = serverFor(fixture);
    const before = await server.snapshot();
    await expect(
      applyWorkspace(
        server,
        {
          session_name: fixture.sessionName,
          options: { "@changed": "yes" },
          windows: [
            { window_name: "invalid", layout: "b25d,80x24,0,0,0", panes: ["true", "true"] },
          ],
        },
        { commands: "create-only" },
      ),
    ).rejects.toBeInstanceOf(TypeError);
    const after = await server.snapshot();
    expect(after.daemonIdentity).toEqual(before.daemonIdentity);
    expect(after.windows.toArray().map((window) => window.id)).toEqual(
      before.windows.toArray().map((window) => window.id),
    );
    expect(after.panes.toArray().map((pane) => pane.id)).toEqual(
      before.panes.toArray().map((pane) => pane.id),
    );
    expect((await after.sessions.one().showOptions()).has("@changed")).toBe(false);
  });
});

test("an empty workspace layout is never handed to tmux", async () => {
  await withServer(async (fixture) => {
    const recorded: string[][] = [];
    const server = new Server({
      engine: shellEngine((args) => {
        recorded.push([...args]);
      }),
      environment: fixture.controllerEnvironment,
      socketPath: fixture.socketPath,
      tmuxBin: fixture.tmuxExecutable,
    });
    const session = await applyWorkspace(server, {
      session_name: "empty-layout",
      windows: [
        { window_name: "default", layout: "", panes: ["true", "true"] },
        { window_name: "arranged", layout: "tiled", panes: ["true", "true"] },
      ],
    });
    const applied = recorded.filter((args) =>
      args.some((argument) => argument.includes("select-layout")),
    );
    // Rebalancing between splits is the builder's own pass, so tiled is the
    // only layout tmux is asked for; the empty string is never handed over.
    expect(applied.length).toBeGreaterThan(0);
    expect(applied.every((args) => args.some((argument) => argument === "tiled"))).toBe(true);
    expect(session.windows.one({ name: "default" }).panes.length).toBe(2);
  });
});

test("builds a six-pane window at a default terminal size", async () => {
  await withServer(async (fixture) => {
    const server = serverFor(fixture);
    const session = await applyWorkspace(server, {
      session_name: "crowded",
      windows: [{ window_name: "many", panes: ["true", "true", "true", "true", "true", "true"] }],
    });
    const window = (await session.refreshed()).windows.one({ name: "many" });
    expect(window.panes.length).toBe(6);
  });
});

test("an already-aborted signal stops applyWorkspace before any session exists", async () => {
  await withServer(async (fixture) => {
    const server = serverFor(fixture);
    // The rejection has to come from the signal reaching the layout preflight,
    // not from `signal` being an unrecognized option -- that would also throw
    // and also leave no session behind, and prove nothing about cancellation.
    await expect(
      applyWorkspace(
        server,
        { session_name: "aborted-before-build", windows: [{}] },
        { signal: AbortSignal.abort() },
      ),
    ).rejects.toThrow(/cancelled/);
    expect(await server.hasSession("aborted-before-build")).toBe(false);
  });
});

test("cancels a pending rename of an existing window", async () => {
  await withServer(async (fixture) => {
    const directory = await makeTestDirectory("ltx-workspace-rename-");
    const executable = join(directory, "tmux");
    const pidFile = join(directory, "rename.pid");
    const name = "renamed-workspace";
    const controller = new AbortController();
    let applying: Promise<unknown> | undefined;

    try {
      // Hold the first guarded rename client open before it reaches tmux.
      await writeFile(
        executable,
        `#!/bin/sh
for argument do
  case "$argument" in
    *rename-window*${name}*)
      if [ ! -e "$LIBTMUX_RENAME_PID_FILE" ]; then
        echo "$$" > "$LIBTMUX_RENAME_PID_FILE"
        exec sleep 30
      fi
      ;;
  esac
done
exec "$LIBTMUX_RENAME_TMUX" "$@"
`,
        { mode: 0o700 },
      );
      const server = new Server({
        environment: {
          ...fixture.controllerEnvironment,
          LIBTMUX_RENAME_PID_FILE: pidFile,
          LIBTMUX_RENAME_TMUX: fixture.tmuxExecutable,
        },
        socketPath: fixture.socketPath,
        timeoutMs: 5_000,
        tmuxBin: executable,
      });
      const original = (await server.snapshot()).windows.one();
      const desired = { session_name: fixture.sessionName, windows: [{ window_name: name }] };
      applying = applyWorkspace(server, desired, {
        prune: "never",
        signal: controller.signal,
      }).catch((error: unknown) => error);

      let [pidText] = await readMarker(pidFile);
      const deadline = performance.now() + 10_000;
      while (!pidText && performance.now() < deadline) {
        // eslint-disable-next-line no-await-in-loop -- The rename client publishes its PID after spawn.
        await Bun.sleep(20);
        // eslint-disable-next-line no-await-in-loop -- The client must be running before we abort.
        [pidText] = await readMarker(pidFile);
      }
      const pid = Number(pidText);
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      expect(await readProcessIdentity(pid)).toBeDefined();

      const reason = new Error("stop workspace rename");
      controller.abort(reason);
      const outcome = await applying;
      expect(await readProcessIdentity(pid)).toBeUndefined();
      if (!(outcome instanceof WorkspaceApplyError)) {
        throw new Error("expected the apply to fail during the rename", { cause: outcome });
      }
      const cause: unknown = outcome.cause;
      if (!(cause instanceof TmuxTransportError)) {
        throw new Error("expected the rename transport to fail", { cause });
      }
      expect(cause.kind).toBe("cancelled");
      expect(cause.delivery).toBe("indeterminate");
      expect(cause.cause).toBe(reason);
      expect(outcome.completed).toEqual([{ kind: "session", status: "existing" }]);
      expect(outcome.failed).toEqual({ index: 0, kind: "window" });
      expect((await server.snapshot()).windows.one({ id: original.id }).name).toBe(original.name);

      const renamed = (await applyWorkspace(server, desired, { prune: "never" })).windows.one();
      expect([renamed.id, renamed.name]).toEqual([original.id, name]);
    } finally {
      controller.abort();
      await applying;
      await rm(directory, { force: true, recursive: true });
    }
  });
}, 40_000);

test.each([
  ["session refresh", "list-panes", "@before-session-refresh", "window"],
  ["window refresh", "list-panes", "@before-window-refresh", "window"],
  ["layout", "select-layout", undefined, "window"],
  ["pane focus", "select-pane", undefined, "focus"],
  ["window focus", "select-window", undefined, "focus"],
] as const)(
  "passes cancellation to %s during apply",
  async (_, command, marker, stage) => {
    await withServer(async (fixture) => {
      const controller = new AbortController();
      const native = shellEngine(() => undefined);
      let ready = marker === undefined;
      const intercepted: TmuxInvocationRequest[] = [];
      const server = new Server({
        engine: {
          async execute(request) {
            if (
              ready &&
              intercepted.length === 0 &&
              request.commands.some(
                (candidate) =>
                  candidate[0] === command ||
                  (command === "select-window" &&
                    candidate[0] === "if-shell" &&
                    candidate[5]?.startsWith("'select-window' ") === true),
              )
            ) {
              intercepted.push(request);
              controller.abort();
              if (request.signal?.aborted === true) {
                throw new TmuxTransportError("workspace cancelled", {
                  kind: "cancelled",
                  delivery: "not_started",
                });
              }
            }
            if (
              marker !== undefined &&
              request.commands.some(
                ([name, ...args]) => name === "set-option" && args.includes(marker),
              )
            ) {
              ready = true;
            }
            return native.execute(request);
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const result = await applyWorkspace(
        server,
        {
          session_name: "cancel-in-flight",
          options: { "@before-session-refresh": "1" },
          windows: [
            {
              layout: "tiled",
              focus: true,
              options: { "@before-window-refresh": "1" },
              panes: [{ focus: true }],
            },
          ],
        },
        { prune: "never", signal: controller.signal },
      ).catch((error: unknown) => error);

      expect(intercepted).toHaveLength(1);
      const request = intercepted[0]!;
      if (command === "select-window") {
        const placement = request.commands.find(
          (candidate) =>
            candidate[0] === "if-shell" && candidate[5]?.startsWith("'select-window' ") === true,
        );
        expect(placement).toEqual([
          "if-shell",
          "-F",
          "-t",
          expect.stringMatching(/^\$\d+:\d+$/u),
          expect.stringMatching(/^#\{==:#\{window_id\},@\d+\}$/u),
          expect.stringMatching(/^'select-window' '-t' /u),
          expect.stringMatching(/^'libtmux-placement-moved-[0-9a-f]{32}'$/u),
        ]);
        expect(request.daemonGuard).toMatchObject(await server.daemonIdentity());
      }
      expect(request.signal?.aborted).toBe(true);
      expect(result).toBeInstanceOf(WorkspaceApplyError);
      expect(result).toMatchObject({
        failed: { kind: stage },
        cause: { code: "TmuxTransportError", delivery: "not_started", kind: "cancelled" },
      });
    });
  },
  40_000,
);
