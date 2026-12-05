import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { TmuxCommandError } from "../../src/errors.js";
import { hookNames, Server } from "../../src/index.js";
import { tmuxAtLeast } from "../support/tmux_release.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-options-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "opts" });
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

describe("option reads", () => {
  test("reports the native catalogue for the connected tmux release", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const { catalogue } = snapshot.capabilities;
      expect((await server.listCommands()).toSorted()).toEqual(
        Object.keys(catalogue.commands).sort(),
      );

      const expected = Object.entries(catalogue.options)
        .filter(([, entry]) => entry?.scopes.includes("window"))
        .map(([name]) => name)
        .sort();
      const defaults = await server.showGlobalOptions("window");
      expect([...new Set([...defaults.keys()].map((name) => name.split("[")[0]!))].sort()).toEqual(
        expected,
      );
      const sessionHooks = Object.entries(catalogue.hooks)
        .filter(([, entry]) => entry?.scopes.includes("session"))
        .map(([name]) => name)
        .sort();
      expect((await server.cmd("show-hooks", ["-g"])).toSorted()).toEqual(sessionHooks);
      expect(sessionHooks).toEqual(hookNames("session", snapshot.capabilities.version).toSorted());

      const window = snapshot.windows.one();
      if (catalogue.options["tiled-layout-max-columns"] !== undefined) {
        await window.setOption("tiled-layout-max-columns", "2");
        expect((await window.showOptions()).get("tiled-layout-max-columns")).toBe("2");
      }
      const local = snapshot.sessions.one();
      await local.setOption("@caller", "value");
      expect((await local.showOptions()).get("@caller")).toBe("value");
    });
  });

  test("cancels own, inherited and global reads before dispatch", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const options = { signal: AbortSignal.abort() };
      const scopes = [
        server,
        snapshot.sessions.one(),
        snapshot.windows.one(),
        snapshot.panes.one(),
      ];
      const results = await Promise.allSettled([
        ...scopes.flatMap((scope) => [
          scope.showOptions(options),
          scope.showResolvedOptions(options),
        ]),
        ...(["session", "window"] as const).map((scope) =>
          server.showGlobalOptions(scope, options),
        ),
      ]);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        if (result.status === "rejected")
          expect(result.reason).toMatchObject({ kind: "cancelled" });
      }
    });
  });

  test("reads a server option that was just set", async () => {
    await withServer(async (fixture) => {
      await fixture.executeText(["set-option", "-s", "history-file", "/tmp/ltx history"]);

      const options = await serverFor(fixture).showOptions();

      expect(options.get("history-file")).toBe("/tmp/ltx history");
    });
  }, 30_000);

  test("reads session, window, and pane scopes independently", async () => {
    await withServer(async (fixture) => {
      await fixture.executeText(["set-option", "-t", fixture.sessionId, "status-left", "SESS"]);
      const snapshot = await serverFor(fixture).snapshot();
      const session = snapshot.sessions.one();
      const window = snapshot.windows.one();
      const pane = snapshot.panes.one();

      await fixture.executeText(["set-option", "-w", "-t", window.id, "main-pane-width", "81"]);
      await fixture.executeText(["set-option", "-p", "-t", pane.id, "remain-on-exit", "on"]);

      const [sessionOptions, windowOptions, paneOptions] = await Promise.all([
        session.showOptions(),
        window.showOptions(),
        pane.showOptions(),
      ]);

      expect(sessionOptions.get("status-left")).toBe("SESS");
      expect(windowOptions.get("main-pane-width")).toBe("81");
      // Window scope does not leak session options.
      expect(windowOptions.has("status-left")).toBe(false);
      // Pane scope lists only what was set on the pane, never inherited values.
      expect(paneOptions.get("remain-on-exit")).toBe("on");
      expect(paneOptions.has("main-pane-width")).toBe(false);
    });
  }, 30_000);

  test("preserves the index on array-valued options", async () => {
    await withServer(async (fixture) => {
      const options = await serverFor(fixture).showOptions();
      const indexed = [...options.keys()].filter((name) => name.includes("["));

      expect(indexed.length).toBeGreaterThan(0);
      expect(indexed.every((name) => /\[\d+\]$/.test(name))).toBe(true);
    });
  }, 30_000);

  test("sets, appends, and unsets options through the handle", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      await session.setOption("status-left", "A");
      expect((await session.showOptions()).get("status-left")).toBe("A");

      await session.setOption("status-left", "B", { append: true });
      expect((await session.showOptions()).get("status-left")).toBe("AB");

      await session.unsetOption("status-left");
      // Unset falls back to what the session inherits, not to the set value.
      expect((await session.showOptions()).get("status-left")).not.toBe("AB");
    });
  }, 30_000);

  test("treats option names as literals when setting and unsetting", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();
      const name = "@literal-#{session_name}";

      await session.setOption(name, "value");
      expect((await session.showOptions()).get(name)).toBe("value");

      await session.unsetOption(name);
      expect((await session.showOptions()).has(name)).toBe(false);
    });
  }, 30_000);

  test("guards an option name starting with a dash", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();

      // `-e` is not a real option name, so this fails either way; which
      // error tmux gives is what proves the guard. Refused outright, tmux
      // reports an "unknown flag" (`args_parse`) and never looks the name
      // up; reaching option
      // lookup, it reports "invalid option" instead, on every release.
      const setFailure = await session
        .setOption("-e", "value")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(setFailure).toBeInstanceOf(TmuxCommandError);
      expect((setFailure as TmuxCommandError).stderrIncludes("unknown")).toBe(false);

      const unsetFailure = await session
        .unsetOption("-e")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(unsetFailure).toBeInstanceOf(TmuxCommandError);
      expect((unsetFailure as TmuxCommandError).stderrIncludes("unknown")).toBe(false);
    });
  }, 30_000);

  test("sets and unsets hooks at every tmux scope", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const session = snapshot.sessions.one();
      const window = snapshot.windows.one();
      const pane = snapshot.panes.one();

      // Read back under the name it was set with: tmux prints the element as
      // `after-new-window[0]`, and keyed by that nothing here composes.
      await session.setHook("after-new-window", "display-message hooked");
      expect((await session.showHooks()).get("after-new-window")).toEqual([
        "display-message hooked",
      ]);

      await server.setHook("after-kill-pane", "display-message global");
      expect((await server.showHooks()).get("after-kill-pane")).toEqual(["display-message global"]);

      await window.setHook("window-renamed", "display-message window");
      expect((await window.showHooks()).get("window-renamed")).toEqual(["display-message window"]);

      await pane.setHook("pane-title-changed", "display-message pane");
      expect((await pane.showHooks()).get("pane-title-changed")).toEqual(["display-message pane"]);

      await session.unsetHook("after-new-window");
      expect((await session.showHooks()).has("after-new-window")).toBe(false);
      await window.unsetHook("window-renamed");
      expect((await window.showHooks()).has("window-renamed")).toBe(false);
      await pane.unsetHook("pane-title-changed");
      expect((await pane.showHooks()).has("pane-title-changed")).toBe(false);
    });
  }, 30_000);

  test("reads global window hooks from the scope where tmux stores them", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const version = await server.version();
      expect(hookNames("server", version)).toContain("window-renamed");
      expect(hookNames("window", version)).toContain("window-renamed");
      expect(hookNames("pane", version).some((name) => String(name) === "window-renamed")).toBe(
        false,
      );
      await server.setHook("window-renamed", "display-message global-window");
      expect((await server.showHooks()).get("window-renamed")).toEqual([
        "display-message global-window",
      ]);
      const { activeWindow: window } = (await server.snapshot()).sessions.one();
      if (window === undefined) throw new Error("a new session has one window");
      await expect(
        // @ts-expect-error This otherwise changes the session's hook table.
        window.setHook("after-new-window", "display-message misdirected"),
      ).rejects.toThrow(/cannot be set at window scope/u);
      expect((await window.session?.showHooks())?.has("after-new-window")).toBe(false);
      await server.unsetHook("window-renamed");
      expect((await server.showHooks()).has("window-renamed")).toBe(false);
    });
  }, 30_000);

  test("guards a hook name starting with a dash", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();

      // Same proof as the option-name guard: `-e` is not a real hook name,
      // so this fails either way, and which error tmux gives is what shows
      // the name reached hook lookup rather than being read as a flag.
      const setFailure = await session
        // @ts-expect-error Exercise a malformed hook name from JavaScript.
        .setHook("-e", "display-message hi")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(setFailure).toBeInstanceOf(TmuxCommandError);
      expect((setFailure as TmuxCommandError).stderrIncludes("unknown")).toBe(false);

      const unsetFailure = await session
        // @ts-expect-error Exercise a malformed hook name from JavaScript.
        .unsetHook("-e")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(unsetFailure).toBeInstanceOf(TmuxCommandError);
      expect((unsetFailure as TmuxCommandError).stderrIncludes("unknown")).toBe(false);
    });
  }, 30_000);

  test("does not expand formats into hook names when setting or unsetting", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();
      const name = "#{?1,after-new-window,after-kill-pane}";

      // @ts-expect-error Exercise a malformed hook name from JavaScript.
      await expect(session.setHook(name, "display-message redirected")).rejects.toThrow(
        /invalid option/u,
      );
      expect((await session.showHooks()).has("after-new-window")).toBe(false);

      await session.setHook("after-new-window", "display-message retained");
      // @ts-expect-error Exercise a malformed hook name from JavaScript.
      await expect(session.unsetHook(name)).rejects.toThrow(/invalid option/u);
      expect((await session.showHooks()).get("after-new-window")).toEqual([
        "display-message retained",
      ]);
    });
  }, 30_000);

  test("reports a hook tmux stores as several commands in its own order", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      await session.setHook("after-new-window", "display-message first");
      await session.setHook("after-new-window", "display-message second", { append: true });

      expect((await session.showHooks()).get("after-new-window")).toEqual([
        "display-message first",
        "display-message second",
      ]);
    });
  }, 30_000);

  test("reads signed hook indices in native order and appends scalar user hooks", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();
      await session.setHook("after-new-window[1]", "display-message first");
      await session.setHook("@report", "display-message");
      await session.setHook("@report", " ready", { append: true });

      if (tmuxAtLeast("3.8")) {
        await session.setHook("after-new-window[-1]", "display-message signed");
        const hooks = await session.showHooks();
        expect(hooks.get("after-new-window")).toEqual([
          "display-message first",
          "display-message signed",
        ]);
        expect(hooks.get("@report")).toEqual(["display-message ready"]);
        await session.unsetHook("after-new-window[-1]");
      } else {
        expect((await session.showOptions()).get("@report")).toBe("display-message ready");
        await expect(
          session.setHook("after-new-window[-1]", "display-message signed"),
        ).rejects.toThrow(TmuxCommandError);
      }
      expect((await session.showHooks()).get("after-new-window")).toEqual([
        "display-message first",
      ]);
    });
  }, 30_000);

  test("replaces a hook's commands when appending is not asked for", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      await session.setHook("after-new-window", "display-message first");
      await session.setHook("after-new-window", "display-message second", { append: true });
      // A hook is a list, and a write without `append` is a write of the list.
      await session.setHook("after-new-window", "display-message only");

      expect((await session.showHooks()).get("after-new-window")).toEqual(["display-message only"]);
      void server;
    });
  }, 30_000);

  /**
   * What this package reads back, against what tmux says the value is.
   *
   * `show-options -v` prints the value with no quoting of its own, so it is
   * tmux's own answer to the question the escaped form is asking. Comparing
   * against it rather than against the value that was set keeps the test true
   * on a tmux that stores something else -- 3.4 keeps the backslash from a `$`,
   * which later versions do not.
   */
  test("reads an option value back the way tmux itself reports it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const values: readonly string[] = [
        "plain",
        "",
        `he said "hi"`,
        "$HOME/x",
        "a; b; c",
        "a #{b} c",
        "{ x }",
        "percent%pct",
        "'single'",
        "space in it",
        "trailing ",
        "#hash",
        "back\\slash",
        "tab\there",
        "~tilde",
        `"`,
        "$",
        "'",
        `a"b`,
        "#{?pane_in_mode,COPY,}",
        "#[fg=red]$USER@#H",
      ];

      for (const [index, value] of values.entries()) {
        const name = `@round-trip-${String(index)}`;
        // eslint-disable-next-line no-await-in-loop -- one option at a time is the test.
        await server.setOption(name, value);
        // eslint-disable-next-line no-await-in-loop -- same.
        const reported = (await server.cmd("show-options", ["-s", "-v", name])).join("\n");
        // eslint-disable-next-line no-await-in-loop -- same.
        const decoded = (await server.showOptions()).get(name);
        expect(decoded).toBe(reported);
      }
    });
  }, 60_000);

  test("resolves the options that govern an object, not just its own", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      await session.setOption("history-limit", "9999");
      const window = (await server.snapshot()).windows.one();

      const own = await window.showOptions();
      const resolved = await window.showResolvedOptions();

      // A window that has set nothing reports nothing, which is the answer to a
      // different question from the one a caller usually has.
      expect(own.size).toBe(0);
      expect(resolved.size).toBeGreaterThan(0);
      expect(resolved.get("main-pane-width")).toBeDefined();

      // tmux marks an inherited entry by suffixing the name; the name is the
      // option's, so a caller can look one up by the name they know.
      expect([...resolved.keys()].filter((name) => name.includes("*"))).toEqual([]);

      // What was set here wins over what would be inherited, and both readers
      // agree about it.
      const sessionOwn = await session.showOptions();
      const sessionResolved = await session.showResolvedOptions();
      expect(sessionOwn.get("history-limit")).toBe("9999");
      expect(sessionResolved.get("history-limit")).toBe("9999");
      // And an option the session never set still has an answer here.
      expect(sessionOwn.has("default-shell")).toBe(false);
      expect(sessionResolved.get("default-shell")).toBeDefined();
    });
  }, 30_000);

  test("rejects an unknown option with a tmux-sourced error", async () => {
    await withServer(async (fixture) => {
      await expect(serverFor(fixture).setOption("definitely-not-an-option", "1")).rejects.toThrow(
        /set-option failed/,
      );
    });
  }, 30_000);

  test("resolves user options through their own scope's parent tables", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const session = snapshot.sessions.one();
      const window = snapshot.windows.one();
      const pane = snapshot.panes.one();
      await server.setOption("@server-only", "server");
      await server.setGlobalOption("session", "@graph-view", "session-default");
      await server.setGlobalOption("window", "@layout role*", "window-default");
      await window.setOption("@task-group", "from-window");

      expect((await session.showOptions()).has("@graph-view")).toBe(false);
      expect((await window.showOptions()).has("@layout role*")).toBe(false);
      expect((await pane.showOptions()).has("@task-group")).toBe(false);
      const resolvedSession = await session.showResolvedOptions();
      const resolvedWindow = await window.showResolvedOptions();
      const resolvedPane = await pane.showResolvedOptions();
      expect(resolvedSession.get("@graph-view")).toBe("session-default");
      expect(resolvedWindow.get("@layout role*")).toBe("window-default");
      expect(resolvedPane.get("@layout role*")).toBe("window-default");
      expect(resolvedPane.get("@task-group")).toBe("from-window");
      expect(resolvedPane.has("@graph-view")).toBe(false);
      expect(resolvedPane.has("@server-only")).toBe(false);

      await session.setOption("@graph-view", "session-own");
      await window.setOption("@layout role*", "window-own");
      await pane.setOption("@task-group", "");
      expect((await session.showResolvedOptions()).get("@graph-view")).toBe("session-own");
      expect((await pane.showResolvedOptions()).get("@layout role*")).toBe("window-own");
      expect((await pane.showResolvedOptions()).get("@task-group")).toBe("");
      await pane.unsetOption("@task-group");
      expect((await pane.showResolvedOptions()).get("@task-group")).toBe("from-window");
    });
  }, 30_000);

  test("keeps literal spaces and asterisks in user option names", async () => {
    await withServer(async (fixture) => {
      const session = (await serverFor(fixture).snapshot()).sessions.one();
      const options = [
        ["@stage", "source"],
        ["@stage*", "publish"],
        ["@stage cost", "publish"],
        ["@stage price", 'quoted "value" and a space'],
        ["@stage \\ ", "ending in space "],
        ["@stage 'name", ""],
      ] as const;
      for (const [name, value] of options) {
        // eslint-disable-next-line no-await-in-loop -- write each literal name to the same scope.
        await session.setOption(name, value);
      }
      const own = await session.showOptions();
      const resolved = await session.showResolvedOptions();
      for (const [name, value] of options) {
        expect(own.get(name)).toBe(value);
        expect(resolved.get(name)).toBe(value);
      }
    });
  }, 30_000);
});
