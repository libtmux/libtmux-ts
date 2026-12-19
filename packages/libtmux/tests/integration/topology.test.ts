import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { safeInteger } from "../../src/common.js";
import { PaneDirection, ResizeAdjustmentDirection, WindowDirection } from "../../src/constants.js";
import { LibTmuxError, MultipleMatchesError, VersionTooLowError } from "../../src/errors.js";
import type { Pane } from "../../src/pane.js";
import { Server } from "../../src/server.js";
import type { Window } from "../../src/window.js";
import { testControl } from "../support/tmux_release.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-topology-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "topo" });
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

/** Poll a pane until its contents satisfy a predicate or the deadline passes. */
async function captureUntil(
  pane: Pane,
  matches: (lines: readonly string[]) => boolean,
  attempts = 150,
): Promise<readonly string[]> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- polling is sequential by nature.
    const lines = await pane.capture();
    if (matches(lines)) return lines;
    // eslint-disable-next-line no-await-in-loop -- each wait follows the capture before it.
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("pane never reached the expected contents");
}

describe("window and pane topology", () => {
  test("preflights JSON layouts against the daemon before changing topology", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const before = await server.snapshot();
      const window = before.windows.one();
      const json = '{"V":2,"L":{"t":"p","w":80,"h":24,"x":0,"y":0,"i":0}}';
      if (await server.versionAtLeast("3.8")) {
        await server.validateLayouts([{ layout: json, panes: 1 }]);
        await window.selectLayout(json);
        const captured = (await server.snapshot()).windows.one().layout!;
        expect(captured.startsWith("{")).toBe(true);
        await server.validateLayouts([{ layout: captured, panes: 1 }]);
        await window.selectLayout(captured);
        for (const invalid of [
          json.replace('"V":2', '"V":2e0'),
          json.replace('"i":0', '"i":0,"i":0'),
        ]) {
          // Raw dispatch verifies the native parser's rejection after local preflight.
          // eslint-disable-next-line no-await-in-loop -- Each case leaves the same live window in place.
          await expect(server.validateLayouts([{ layout: invalid, panes: 1 }])).rejects.toThrow(
            TypeError,
          );
          // eslint-disable-next-line no-await-in-loop -- Verify the native answer to this case.
          await expect(window.cmd("select-layout", ["--", invalid])).rejects.toThrow();
        }
      } else {
        await expect(server.validateLayouts([{ layout: json, panes: 1 }])).rejects.toThrow(
          TypeError,
        );
      }
      await expect(server.validateLayouts([{ layout: json, panes: 2 }])).rejects.toThrow(TypeError);
      const after = await server.snapshot();
      expect(after.daemonIdentity).toEqual(before.daemonIdentity);
      expect(after.panes.toArray().map((pane) => pane.id)).toEqual(
        before.panes.toArray().map((pane) => pane.id),
      );
    });
  });

  test("renames a window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();

      await window.rename("renamed");

      expect((await server.snapshot()).windows.count({ name: "renamed" })).toBe(1);
    });
  }, 40_000);

  test("preserves hashes when renaming sessions and windows", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      const window = session.windows.one();

      await session.rename("-work ## #S");
      await window.rename("-C## notes");

      const renamed = await session.refreshed();
      expect([renamed.name, renamed.windows.one().name]).toEqual(["-work ## #S", "-C## notes"]);
    });
  }, 40_000);

  test("guards a window name starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();

      // rename-window takes no flag besides `-t`; without the guard this
      // name would be refused as an unrecognized one instead of applied.
      await window.rename("-dashed-window");

      expect((await server.snapshot()).windows.count({ name: "-dashed-window" })).toBe(1);
    });
  }, 40_000);

  test("links a window into a second session and unlinks one placement", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const other = await server.newSession({ name: "other" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();

      await window.link({ index: 9, session: "other" });

      const linked = (await server.snapshot()).windows.filter(
        (candidate) => candidate.id === window.id,
      );
      expect(linked.length).toBe(2);

      // Unlinking through the original placement leaves the linked one, which
      // is the harder direction: tmux resolves a bare window id to the later
      // placement, so a count alone cannot tell the two apart.
      const original = linked.filter((candidate) => candidate.session?.id !== other.id).one();
      await original.unlink();

      const afterUnlink = (await server.snapshot()).windows.filter(
        (candidate) => candidate.id === window.id,
      );
      expect(afterUnlink.length).toBe(1);
      expect(afterUnlink.one().session?.id).toBe(other.id);
    });
  }, 40_000);

  test("removes an ungrouped placement without widening its target", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const other = await server.newSession({ name: "remove-other" });
      const source = (await server.snapshot()).windows
        .filter((window) => window.session?.name === fixture.sessionName)
        .one();
      await source.link({ session: other.id });

      const linked = (await server.snapshot()).windows.where({ id: source.id });
      await linked.one({ session: { is: { name: fixture.sessionName } } }).removePlacement();

      const survivor = (await server.snapshot()).windows.where({ id: source.id }).one();
      expect(survivor.session?.id).toBe(other.id);
      await survivor.removePlacement();
      expect((await server.snapshot()).windows.exists({ id: source.id })).toBe(false);
    });
  }, 40_000);

  test("refuses to remove one placement from a session group", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const source = (await server.snapshot()).windows.one();
      await server.newSession({ groupWith: fixture.sessionName, name: "remove-grouped" });
      await server.newSession({ name: "libtmux-grouped-session" });
      const grouped = (await server.snapshot()).windows
        .filter((window) => window.id === source.id && window.session?.name === fixture.sessionName)
        .one();

      await expect(grouped.removePlacement()).rejects.toThrow(/libtmux-grouped-session/u);
      expect((await server.snapshot()).windows.count({ id: source.id })).toBe(2);
    });
  }, 40_000);

  test("a split follows the window id to its only remaining placement", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const pane = window.panes.one();
      await window.move({ index: 5 });
      const created = await window.split();
      expect(created.window?.index).toBe(safeInteger(5));
      const [planned] = await server.batch([pane.plan.split()]);
      expect(planned.window?.index).toBe(safeInteger(5));
      expect((await server.panes()).length).toBe(3);
    });
  }, 40_000);

  test("names the created pane when its original placement is gone and several remain", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.link({ index: 7 });
      await window.move({ index: 5 });
      await expect(window.split()).rejects.toThrow(/created %\d+.*multiple placements/u);
      expect((await server.windows()).first()?.panes.length).toBe(2);
    });
  }, 40_000);

  test("resolves direct and planned splits at the linked placement they came from", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const source = (await server.snapshot()).windows.one();
      const other = await server.newSession({ name: "work" });
      await source.link({ index: 9 });
      await source.link({ session: other, index: 7 });
      await source.link({ session: other, index: 9 });
      const linked = (await server.snapshot()).windows
        .filter((window) => window.session?.id === other.id && window.index === 9)
        .one();
      const pane = linked.panes.one();
      const options = { direction: PaneDirection.Right } as const;
      const fromWindow = await linked.split(options);
      const fromPane = await pane.split(options);
      const planned = await server.batch([linked.plan.split(options), pane.plan.split(options)]);

      for (const created of [fromWindow, fromPane, ...planned]) {
        expect(created.session?.id).toBe(other.id);
        expect(created.window?.index).toBe(safeInteger(9));
      }
    });
  }, 40_000);

  test("selects a linked window in the session it was reached through", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const other = await server.newSession({ name: "elsewhere", windowName: "kept" });
      const shared = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      // A second window in the origin session, made active, so that selecting
      // the shared one there is a change rather than already true.
      const origin = (await server.snapshot()).sessions.one({ name: fixture.sessionName });
      const sibling = await origin.newWindow({ name: "sibling" });
      await sibling.select();
      await shared.link({ session: "elsewhere" });
      expect((await server.snapshot()).sessions.one({ id: origin.id }).activeWindow?.id).toBe(
        sibling.id,
      );

      const linked = (await server.snapshot()).windows.filter(
        (candidate) => candidate.id === shared.id,
      );
      const here = linked.filter((candidate) => candidate.session?.id !== other.id).one();
      const there = linked.filter((candidate) => candidate.session?.id === other.id).one();
      const hereSession = here.session;
      if (hereSession === undefined) throw new Error("expected the window to resolve its session");

      await there.select();
      let snapshot = await server.snapshot();
      expect(snapshot.sessions.one({ id: other.id }).activeWindow?.id).toBe(shared.id);

      // The same window through the other placement: this one has to move the
      // origin session's active window, and leave the other session's alone.
      await here.select();
      snapshot = await server.snapshot();
      expect(snapshot.sessions.one({ id: hereSession.id }).activeWindow?.id).toBe(shared.id);
      expect(snapshot.sessions.one({ id: other.id }).activeWindow?.id).toBe(shared.id);
    });
  }, 40_000);

  test("moves a window to an explicit index", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();

      await window.move({ index: 7, session: fixture.sessionName });

      const moved = (await server.snapshot()).windows
        .filter((candidate) => candidate.id === window.id)
        .one();
      expect(moved.index).toBe(safeInteger(7));
    });
  }, 40_000);

  test("says which sessions a shared id spans, rather than only that it did", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const leader = await server.newSession({ name: "leader" });
      await server.newSession({ groupWith: "leader", name: "follower" });

      const snapshot = await server.snapshot();
      const paneId = snapshot.sessions.one({ id: leader.id }).panes.one().id;

      // The raise is true — there really are two placements — so the fix is a
      // criterion the caller has not thought of, and the message is where they
      // would find out.
      const failure = (() => {
        try {
          snapshot.panes.one({ id: paneId });
          return undefined;
        } catch (error: unknown) {
          return error as Error;
        }
      })();

      expect(failure).toBeInstanceOf(MultipleMatchesError);
      expect(failure?.message).toContain("2 placements");
      expect(failure?.message).toContain(leader.id);
      expect(failure?.message).toContain("session");
      // Naming the session is what reaches one of them.
      expect(snapshot.panes.one({ id: paneId, session: { is: { id: leader.id } } }).id).toBe(
        paneId,
      );
    });
  }, 40_000);

  test("keeps the ordinary message when several matches are several objects", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      await pane.split();

      // Two panes that are two panes: nothing about ids explains this one.
      const snapshot = await server.snapshot();
      expect(() => snapshot.panes.one()).toThrow(MultipleMatchesError);
      expect(() => snapshot.panes.one()).not.toThrow(/placements/u);
    });
  }, 40_000);

  test("links a second placement into its own session when none is named", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // Created later, so it is the session tmux considers current.
      await server.newSession({ name: "newer" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      const origin = window.session;
      if (origin === undefined) throw new Error("expected the window to resolve its session");

      // A window can hold two placements in one session, at two indexes; that
      // is what an omitted destination session asks for here.
      await window.link({ index: 4 });

      const placements = (await server.snapshot()).windows.filter(
        (candidate) => candidate.id === window.id,
      );
      expect(placements.length).toBe(2);
      expect(placements.map((candidate) => candidate.session?.id)).toEqual([origin.id, origin.id]);
    });
  }, 40_000);

  test("selects one of two placements of a window in one session", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.link({ index: 4 });
      const placement = (await server.snapshot()).windows
        .filter((candidate) => candidate.id === window.id && candidate.index === 4)
        .one();

      await placement.select();

      const session = (await server.snapshot()).sessions.one({ id: window.format.session_id });
      expect(session.activeWindow?.index).toBe(safeInteger(4));
    });
  }, 40_000);

  test("keeps a moved window in its own session when none is named", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // A second session, created later, is what tmux considers current — so
      // an unnamed destination goes there rather than staying put.
      await server.newSession({ name: "newer" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      const origin = window.session;
      if (origin === undefined) throw new Error("expected the window to resolve its session");

      await window.move({ index: 7 });

      const moved = (await server.snapshot()).windows
        .filter((candidate) => candidate.id === window.id)
        .one();
      expect(moved.index).toBe(safeInteger(7));
      expect(moved.session?.id).toBe(origin.id);
    });
  }, 40_000);

  testControl(
    "keeps a moved window in its own session over a connection too",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await server.newSession({ name: "newer" });
        // The same guarantee through a control connection, the path a served
        // client takes. tmux reads a destination of `:7` as index 7 of whichever
        // session it considers current, so an index-only move lands elsewhere.
        await using live = await server.connect();
        const window = (await live.snapshot()).windows
          .filter((candidate) => candidate.session?.name === fixture.sessionName)
          .one();
        const origin = window.session;
        if (origin === undefined) throw new Error("expected the window to resolve its session");

        await window.move({ index: 7 });

        const moved = (await server.snapshot()).windows
          .filter((candidate) => candidate.id === window.id)
          .one();
        expect(moved.index).toBe(safeInteger(7));
        expect(moved.session?.id).toBe(origin.id);
      });
    },
    40_000,
  );

  test("breaks a pane out into its own session, not the current one", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // A session created later is what tmux considers current, and a break
      // with no destination takes its session from there.
      await server.newSession({ name: "newer" });
      const window = (await server.snapshot()).windows
        .filter((candidate) => candidate.session?.name === fixture.sessionName)
        .one();
      const origin = window.session;
      if (origin === undefined) throw new Error("expected the window to resolve its session");
      await window.split();
      const pane = (await server.snapshot()).panes
        .filter((candidate) => candidate.window?.id === window.id)
        .toArray()
        .at(-1);
      if (pane === undefined) throw new Error("expected a pane to break out");

      await pane.breakOut("broken-out");

      const broken = (await server.snapshot()).windows.one({ name: "broken-out" });
      expect(broken.session?.id).toBe(origin.id);
    });
  }, 40_000);

  test("rejects unsafe layouts before dispatch", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const before = await server.snapshot();
      const window = before.windows.one();
      await expect(window.selectLayout("not-a-layout")).rejects.toBeInstanceOf(TypeError);
      const after = await server.snapshot();
      expect(after.daemonIdentity).toEqual(before.daemonIdentity);
      expect(after.panes.toArray().map((pane) => pane.id)).toEqual(
        before.panes.toArray().map((pane) => pane.id),
      );
    });
  }, 40_000);

  test("layout preflight reads cold and empty endpoints without creating sessions", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const mirror = await server.versionAtLeast("3.5");
      const layouts = [{ layout: mirror ? "main-horizontal-m" : "main-h", panes: 1 }];
      const directory = await makeTestDirectory("ltx-layout-cold-");
      const cold = new Server({
        socketPath: join(directory, "s"),
        tmuxBin: fixture.tmuxExecutable,
        environment: fixture.controllerEnvironment,
      });
      try {
        await cold.validateLayouts(layouts);
        expect(await cold.isAlive()).toBe(false);
        const before = await server.snapshot();
        await server.setOption("exit-empty", "off");
        await before.sessions.one().kill();
        await server.validateLayouts(layouts);
        const after = await server.snapshot();
        expect(after.daemonIdentity).toEqual(before.daemonIdentity);
        expect(after.sessions.length).toBe(0);
      } finally {
        if (await cold.isAlive()) await cold.kill();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }, 40_000);

  test("applies a layout and resizes a pane", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.split();

      await window.selectLayout("main-vertical");
      const panes = (await server.snapshot()).panes.toArray();
      expect(panes.length).toBe(2);

      const first = panes[0];
      if (first === undefined) throw new Error("expected a pane to resize");
      await first.resize({ width: 40 });

      const resized = (await server.snapshot()).panes
        .filter((candidate) => candidate.id === first.id)
        .one();
      expect(Number(resized.width)).toBeGreaterThan(0);
    });
  }, 40_000);

  // Two releases answer an unreadable layout by exiting, on opposite inputs.
  // tmux 3.3 and 3.3a die on a value with no readable checksum — `-o` forced
  // through `--`, `garbage`, an unknown preset, a JSON layout before 3.8.
  // tmux 3.7 through 3.7d die on one whose checksum is correct and whose
  // cells are not. Each must be refused before tmux sees it: the call
  // rejects, the layout is untouched, and the server that served the call is
  // still there to answer the next one.
  test("refuses layout values tmux would misread or crash on, before dispatch", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.split();
      await window.selectLayout("even-horizontal");
      await window.selectLayout("main-vertical");
      const beforeAttempt = (await server.snapshot()).windows.one({ id: window.id }).format
        .window_layout;
      const jsonSupported = await server.versionAtLeast("3.8");

      const refusals: [string, abstract new (...args: never[]) => Error][] = [
        ["-o", TypeError],
        ["garbage", TypeError],
        ["no-such-preset", TypeError],
        ["", TypeError],
        // Bodies that carry a correct checksum and then fail inside a child
        // list. tmux 3.7 through 3.7d exit the whole server on each of these:
        // `layout_construct` answers an unreadable cell with NULL, returns
        // success anyway when a terminator follows, and `layout_free_cell`
        // later walks onto it. Every release outside that range refuses them,
        // so this corpus only ever proves the guard on some of the matrix —
        // which is the point of running the matrix.
        ["64aa,80x24,0,0{", TypeError],
        ["648a,80x24,0,0[", TypeError],
        ["32d2,80x24,0,0{}", TypeError],
        ["99bd,80x24,0,0{,}", TypeError],
        ["923d,80x24,0,0{40x24,0,0,0,}", TypeError],
        ["04e0,80x24,0,0[80x12,0,0,1,80x11,0,13{", TypeError],
        ["0000,80x24,0,0,0", TypeError],
        // A size past tmux's own WINDOW_MAXIMUM. `layout_parse` is the one
        // place tmux does not bound one, and the arithmetic below it
        // overflows on every supported release and on master — but only when
        // the cell count matches the pane count, so this window's two panes
        // would hide it. The single-pane window below is where it bites.
        ["c228,4294967295x24,0,0,0", TypeError],
        ["4b3f,80x4294967295,0,0,0", TypeError],
      ];
      if (!jsonSupported) refusals.push(['{"V":2,"L":{"t":"p"}}', VersionTooLowError]);

      for (const [value, expected] of refusals) {
        // eslint-disable-next-line no-await-in-loop -- each refusal is checked against the layout the previous one left.
        const failure = await window
          .selectLayout(value)
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(failure, `selectLayout(${JSON.stringify(value)})`).toBeInstanceOf(expected);
        // eslint-disable-next-line no-await-in-loop -- the snapshot must follow the attempt it checks.
        const after = (await server.snapshot()).windows.one({ id: window.id }).format.window_layout;
        expect(after, `layout after ${JSON.stringify(value)}`).toBe(beforeAttempt);
      }
      expect(await server.isAlive()).toBe(true);
    });
  }, 40_000);

  // The crash the corpus above cannot reach: a cell whose size overflows the
  // arithmetic under `layout_parse` only gets there when the cell count
  // matches, so it needs a window with exactly one pane. Every supported
  // release and master exit on this; nothing upstream fixes it.
  test("refuses an oversized layout on a window whose pane count would accept it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      expect(window.panes.length).toBe(1);
      const before = (await window.refreshed()).format.window_layout;

      for (const value of ["c228,4294967295x24,0,0,0", "4b3f,80x4294967295,0,0,0"]) {
        // eslint-disable-next-line no-await-in-loop -- each refusal is checked against the layout the previous one left.
        const failure = await window
          .selectLayout(value)
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(failure, `selectLayout(${JSON.stringify(value)})`).toBeInstanceOf(TypeError);
        // eslint-disable-next-line no-await-in-loop -- the server has to answer after each attempt.
        expect(await server.isAlive(), `alive after ${value}`).toBe(true);
      }
      expect((await window.refreshed()).format.window_layout).toBe(before);
    });
  }, 40_000);

  // The other half of the guard: parsing the layout ourselves may not refuse
  // one tmux itself dumped. Each preset produces a different shape — nested
  // containers, a pane id on every leaf — so applying one and feeding its own
  // `window_layout` back proves the parser against this tmux's own output
  // rather than against a fixture written from another release's.
  test("accepts every layout this tmux reports for its own windows", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.split();
      await window.split();

      for (const preset of ["even-horizontal", "even-vertical", "main-vertical", "tiled"]) {
        // eslint-disable-next-line no-await-in-loop -- each round trip reads the layout the preset before it left.
        await window.selectLayout(preset);
        // eslint-disable-next-line no-await-in-loop -- the dump must follow the preset it describes.
        const dumped = (await window.refreshed()).format.window_layout;
        expect(dumped, `window_layout after ${preset}`).toBeTruthy();
        // eslint-disable-next-line no-await-in-loop -- reapplying is what proves the dump parses.
        await window.selectLayout(dumped!);
        // eslint-disable-next-line no-await-in-loop -- the comparison must follow the reapplication.
        expect((await window.refreshed()).format.window_layout, `round trip of ${preset}`).toBe(
          dumped,
        );
      }
      expect(await server.isAlive()).toBe(true);
    });
  }, 40_000);

  // tmux's own `layout_set_lookup` (layout-set.c) is a prefix match, so
  // `tile` and `even-h` apply on every version tested and never reach
  // `layout_parse`, the 3.3a crash path. An ambiguous prefix is still
  // refused, and a classic layout's checksum is read case-insensitively.
  test("accepts a unique layout preset prefix and refuses an ambiguous one", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.split();

      await window.selectLayout("tile");
      expect(
        (await server.snapshot()).windows.one({ id: window.id }).format.window_layout,
      ).toBeDefined();

      await window.selectLayout("even-h");
      const current = (await server.snapshot()).windows.one({ id: window.id }).format.window_layout;
      expect(current).toBeDefined();

      const ambiguous = await window
        .selectLayout("even-")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(ambiguous).toBeInstanceOf(TypeError);
      const message = (ambiguous as TypeError).message;
      expect(message).toContain("even-horizontal");
      expect(message).toContain("even-vertical");

      // A classic layout string's checksum is read case-insensitively by tmux
      // (`sscanf(value, "%hx,")`); only test it against a server that still
      // speaks the classic format (pre-3.8 uses it for `window_layout`).
      if (current !== null && current !== undefined && /^[0-9a-f]{4},/u.test(current)) {
        const uppercased = current.replace(/^[0-9a-f]{4}/u, (checksum) => checksum.toUpperCase());
        await window.selectLayout(uppercased);
      }
      expect(await server.isAlive()).toBe(true);
    });
  }, 40_000);

  // `layout_set_lookup`'s table holds the mirrored presets only from tmux 3.5
  // (CHANGES, 3.4 to 3.5), so `main-v` is a unique prefix of `main-vertical`
  // below that release and ambiguous from it on - checked against whichever
  // side of the boundary the running tmux is on.
  test("resolves main-v/main-h against the running tmux's own preset table", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      await window.split();
      const mirroredKnown = await server.versionAtLeast("3.5");

      const prefixes: readonly [prefix: string, full: string, mirrored: string][] = [
        ["main-v", "main-vertical", "main-vertical-mirrored"],
        ["main-h", "main-horizontal", "main-horizontal-mirrored"],
      ];
      for (const [prefix, full, mirrored] of prefixes) {
        // eslint-disable-next-line no-await-in-loop -- each prefix is checked against the layout the previous one left.
        const outcome = await window
          .selectLayout(prefix)
          .then(() => "applied" as const)
          .catch((thrown: unknown) => thrown);
        if (mirroredKnown) {
          expect(outcome, prefix).toBeInstanceOf(TypeError);
          const message = (outcome as TypeError).message;
          expect(message, prefix).toContain(full);
          expect(message, prefix).toContain(mirrored);
        } else {
          expect(outcome, prefix).toBe("applied");
        }
      }
      expect(await server.isAlive()).toBe(true);
    });
  }, 40_000);

  test("zooms the pane it was asked for, in the window it is in", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const first = (await server.snapshot()).windows.one();
      await first.split();
      // A second window, selected, so the zoom target is not what tmux
      // currently points at. `if-shell -t` sets only where its condition
      // expands, so a branch without its own target lands here instead.
      const elsewhere = await (await first.refreshed()).session!.newWindow({ name: "elsewhere" });
      await elsewhere.select();

      const zoomed = async (window: { readonly id: string }): Promise<boolean | null> =>
        (await server.snapshot()).windows.one({ id: window.id }).zoomedFlag;
      const activePane = async (): Promise<string> =>
        (await server.snapshot()).panes.one({ active: true, window: { is: { id: first.id } } }).id;

      const panes = (await server.snapshot()).panes
        .where({ window: { is: { id: first.id } } })
        .toArray();
      const [top, bottom] = panes;
      if (top === undefined || bottom === undefined) throw new Error("expected two panes");

      expect(await zoomed(first)).toBe(false);
      await top.zoom();
      expect(await zoomed(first)).toBe(true);
      expect(await zoomed(elsewhere)).toBe(false);
      expect(await activePane()).toBe(top.id);

      // A toggle would undo the first call; a state does not.
      await top.zoom();
      expect(await zoomed(first)).toBe(true);
      expect(await activePane()).toBe(top.id);

      // `window_zoomed_flag` is the window's, so a condition reading it alone
      // calls this pane zoomed while its sibling is the zoomed one.
      await bottom.zoom();
      expect(await zoomed(first)).toBe(true);
      expect(await activePane()).toBe(bottom.id);

      await bottom.unzoom();
      expect(await zoomed(first)).toBe(false);
      await bottom.unzoom();
      expect(await zoomed(first)).toBe(false);

      await top.zoom();
      await (await first.refreshed()).unzoom();
      expect(await zoomed(first)).toBe(false);

      // Any ordinary resize unzooms, which is tmux's behaviour and not this
      // package's: `cmd_resize_pane_exec` calls `server_unzoom_window` first.
      await top.zoom();
      expect(await zoomed(first)).toBe(true);
      await top.resize({ height: 5 });
      expect(await zoomed(first)).toBe(false);
    });
  }, 40_000);

  test("refuses a target from another server, and takes a handle from this one", async () => {
    await withServer(async (first) => {
      await withServer(async (second) => {
        const here = serverFor(first);
        const there = serverFor(second);
        expect(here.equals(there)).toBe(false);

        const hereSession = (await here.snapshot()).sessions.one();
        await hereSession.newWindow({ name: "local" });
        const thereSession = (await there.snapshot()).sessions.one();
        await thereSession.newWindow({ name: "foreign" });

        const local = (await here.snapshot()).windows.one({ name: "local" });
        const foreign = (await there.snapshot()).windows.one({ name: "foreign" });

        // `@1` exists on both daemons, so without a guard this addresses
        // whatever holds that id here and reports success.
        expect(() => local.swapWith(foreign)).toThrow(TypeError);
        expect(() => local.swapWith(foreign)).toThrow("one tmux server");
        expect(() => local.move({ session: thereSession })).toThrow("one tmux server");
        expect(() => local.link({ session: thereSession })).toThrow("one tmux server");
        expect(() => hereSession.selectWindow(foreign)).toThrow("one tmux server");
        const localPane = local.panes.one();
        const foreignPane = foreign.panes.one();
        expect(() => localPane.swapWith(foreignPane)).toThrow("one tmux server");
        expect(() => localPane.joinTo(foreign)).toThrow("one tmux server");

        // A handle from this server is the point of accepting one at all.
        await hereSession.selectWindow(local);
        expect((await here.snapshot()).windows.one({ active: true }).name).toBe("local");

        const destination = await here.newSession({ name: "destination" });
        await local.link({ session: destination });
        expect((await local.refreshed()).linkedSessions.count()).toBe(2);
      });
    });
  }, 60_000);

  test("selects the placement a window handle names, not just its id", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      const shared = await session.newWindow({ name: "shared" });
      // One window, two placements in one session: the id alone cannot say
      // which of them a caller meant.
      await shared.link({ session });
      await session.newWindow({ name: "other" });

      const placements = (await server.snapshot()).windows
        .where({ id: shared.id })
        .toArray()
        .sort((left, right) => Number(left.index) - Number(right.index));
      expect(placements.length).toBe(2);
      const second = placements[1];
      if (second === undefined) throw new Error("expected a second placement");

      await session.selectWindow(second);

      const active = (await server.snapshot()).windows.one({
        active: true,
        session: { is: { id: session.id } },
      });
      expect(Number(active.index)).toBe(Number(second.index));
    });
  }, 40_000);

  test("swaps two windows", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      const second = await session.newWindow({ name: "second" });
      const first = (await server.snapshot()).windows
        .filter((candidate) => candidate.id !== second.id)
        .one();
      const firstIndex = first.index;
      const secondIndex = second.index;

      await first.swapWith(second);

      const after = await server.snapshot();
      expect(after.windows.filter((candidate) => candidate.id === first.id).one().index).toBe(
        secondIndex,
      );
      expect(after.windows.filter((candidate) => candidate.id === second.id).one().index).toBe(
        firstIndex,
      );
    });
  }, 40_000);

  test("selects the pane and window it is asked for", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "selecting" });
      const first = (await server.snapshot()).sessions.one({ id: session.id }).windows.one();
      const second = await session.newWindow({ name: "second" });
      const lower = await first.split();

      await second.select();
      const afterSecond = (await server.snapshot()).sessions.one({ id: session.id });
      expect(afterSecond.windows.one({ active: "1" }).id).toBe(second.id);

      await first.select();
      await lower.select();

      const settled = (await server.snapshot()).sessions.one({ id: session.id });
      expect(settled.windows.one({ active: "1" }).id).toBe(first.id);
      expect(settled.windows.one({ id: first.id }).panes.one({ active: "1" }).id).toBe(lower.id);
      await session.kill();
    });
  }, 60_000);

  test("respawns a pane, replacing what runs in it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "respawning" });
      const pane = (await server.snapshot()).sessions.one({ id: session.id }).panes.one();

      // Without `kill`, tmux refuses to respawn a pane whose process is alive,
      // which is the whole reason the flag exists.
      await expect(pane.respawn("exec sleep 30")).rejects.toThrow();
      await pane.respawn("exec sleep 30", { kill: true });

      // The replacement process has to be scheduled before tmux reports it as
      // the pane's foreground command, so this converges rather than asserting
      // on the instant the respawn returns.
      let command: string | null = null;
      for (let attempt = 0; attempt < 100 && command !== "sleep"; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop -- observed within one fixed bound.
        command = (await server.snapshot()).panes.one({ id: pane.id }).currentCommand;
        if (command === "sleep") break;
        // eslint-disable-next-line no-await-in-loop -- each read follows its wait.
        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      expect(command).toBe("sleep");
      await session.kill();
    });
  }, 60_000);

  test("guards a respawn-pane command starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "respawn-dash" });
      const pane = (await server.snapshot()).sessions.one({ id: session.id }).panes.one();
      // `-h` cannot be exec'd, which would otherwise close the pane, its
      // window, its session, and (being the only one) the server itself
      // before this reads anything back.
      await pane.setOption("remain-on-exit", "on");

      // `-h` is none of respawn-pane's own flags (`-k`, `-c`, `-e`, `-t`);
      // without the guard this would be refused as an unrecognized one
      // instead of becoming the pane's own recorded start command.
      await pane.respawn("-h", { kill: true });

      expect((await pane.displayMessage("#{pane_start_command}"))[0]).toBe("-h");
      await session.kill();
    });
  }, 60_000);

  test("reports pane geometry and relations that agree with each other", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({ name: "geometry" });
      const window = (await server.snapshot()).sessions.one({ id: session.id }).windows.one();
      await window.split(); // a vertical split: one pane above, one below

      const settled = (await server.snapshot()).windows.one({ id: window.id });
      const panes = settled.panes.toArray();
      expect(panes).toHaveLength(2);

      const [upper, lower] = panes as [(typeof panes)[0], (typeof panes)[0]];

      // A vertical split puts one pane at the top and the other at the bottom,
      // and both span the full width. Asserting the flags against each other
      // catches a mis-mapped field that a single-pane check would not.
      expect(upper.atTop).toBe(true);
      expect(upper.atBottom).toBe(false);
      expect(lower.atTop).toBe(false);
      expect(lower.atBottom).toBe(true);
      for (const pane of panes) {
        expect(pane.atLeft).toBe(true);
        expect(pane.atRight).toBe(true);
        expect(pane.width).toBe(settled.width);
        expect(pane.height).toBeGreaterThan(0);
      }
      expect((upper.height ?? 0) + (lower.height ?? 0)).toBeLessThanOrEqual(settled.height ?? 0);
      expect(panes.map((pane) => pane.index)).toEqual([safeInteger(0), safeInteger(1)]);
      expect(upper.title).not.toBeNull();
      expect(upper.pipe).toBe(false);

      // Relations resolve back to the handles they came from. They are typed
      // as possibly-undefined because a projection need not contain the far
      // side; here it does, so a missing one is a failure worth naming.
      expect(upper.window?.id).toBe(window.id);
      expect(upper.session?.id).toBe(session.id);
      expect(settled.session?.id).toBe(session.id);
      // linkedSessions is the relation, not the count field: a window linked
      // into one session resolves to exactly that session.
      expect(settled.linkedSessions.count()).toBe(1);
      expect(settled.linkedSessions.one().id).toBe(session.id);
      await session.kill();
    });
  }, 60_000);

  test("sets a literal pane title that tmux reports back", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      await pane.setTitle("C## notes #S");

      const reported = await pane.cmd("display-message", ["-p", "#{pane_title}"]);
      expect(reported[0]).toBe("C## notes #S");
      expect((await pane.refreshed()).title).toBe("C## notes #S");
    });
  }, 30_000);

  test("keeps a title that would otherwise look like a flag", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      await pane.setTitle("-T");

      const reported = await pane.cmd("display-message", ["-p", "#{pane_title}"]);
      expect(reported[0]).toBe("-T");
    });
  }, 30_000);

  test("names one active pane per session, not one per window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const first = (await server.snapshot()).sessions.one();
      await first.newWindow({ name: "second" });
      const session = (await server.snapshot()).sessions.one();

      // `pane_active` is scoped to a window, so the flat filter finds one pane
      // in every window. The accessor is the reason that is not a trap.
      expect(session.windows.length).toBe(2);
      expect(session.panes.where({ active: "1" }).length).toBe(2);

      const active = session.activePane;
      expect(active).toBeDefined();
      expect(session.activeWindow?.id).toBe(session.windows.where({ active: "1" }).one().id);
      expect(active?.window?.id).toBe(session.activeWindow?.id);
    });
  }, 30_000);

  test("follows the active pane as tmux moves it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      const created = await pane.split();

      await created.select();

      const window = (await server.snapshot()).windows.one();
      expect(window.activePane?.id).toBe(created.id);
    });
  }, 30_000);

  test("describes each handle by what identifies it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const session = snapshot.sessions.one();
      const window = snapshot.windows.one();
      const pane = snapshot.panes.one();

      // A handle's own properties are its methods, so without this the default
      // rendering is `[object Object]` and a wall of `[Function]`.
      expect(String(session)).toBe(`Session(${session.id} ${session.name ?? ""})`);
      expect(String(window)).toContain(`Window(${window.id} `);
      expect(String(window)).toContain(`Session(${session.id} `);
      expect(String(pane)).toContain(`Pane(${pane.id} `);
      expect(String(pane)).toContain(`Window(${window.id} `);
      expect(String(server)).toContain("Server(");
    });
  }, 30_000);

  test("uses the same description when a runtime inspects a handle", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      // Node and Bun both consult this key, which is what makes console.log
      // useful rather than a dump of every method.
      const inspected = (pane as unknown as Record<symbol, unknown>)[
        Symbol.for("nodejs.util.inspect.custom")
      ];

      expect(typeof inspected).toBe("function");
      expect((inspected as (this: Pane) => string).call(pane)).toBe(pane.toString());
    });
  }, 30_000);

  test("splits on the side the direction names", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const origin = (await server.snapshot()).panes.one();

      // Above and left are the two tmux reaches only by pairing an axis with
      // `-b`, so a boolean cannot express them at all.
      const above = await origin.split({ direction: PaneDirection.Above });
      const left = await origin.split({ direction: PaneDirection.Left });
      const below = await origin.split({ direction: PaneDirection.Below });
      const right = await origin.split({ direction: PaneDirection.Right });

      const reported = async (pane: Pane): Promise<readonly string[]> =>
        pane.cmd("display-message", ["-p", "#{pane_top} #{pane_left}"]);

      // The new pane starts at the top when it went above, and at column zero
      // when it went left; the opposite directions start past the origin.
      expect((await reported(above))[0]?.split(" ")[0]).toBe("0");
      expect((await reported(left))[0]?.split(" ")[1]).toBe("0");
      expect(Number((await reported(below))[0]?.split(" ")[0])).toBeGreaterThan(0);
      expect(Number((await reported(right))[0]?.split(" ")[1])).toBeGreaterThan(0);
    });
  }, 40_000);

  test("places a window beside the session's current one", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      const anchor = await session.newWindow({ name: "anchor" });
      // tmux measures from the session's selected window, so the anchor has to
      // be the selected one for "after" to mean after it.
      await anchor.select();
      const anchorIndex = Number(anchor.index);

      const after = await session.newWindow({
        direction: WindowDirection.After,
        name: "after",
      });

      expect(Number(after.index)).toBe(anchorIndex + 1);
    });
  }, 40_000);

  test("resizes by a direction and a count, not only to a size", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const origin = (await server.snapshot()).panes.one();
      await origin.split({ direction: PaneDirection.Below });
      const before = Number((await origin.cmd("display-message", ["-p", "#{pane_height}"]))[0]);

      await origin.resize({ amount: 3, direction: ResizeAdjustmentDirection.Down });

      const after = Number((await origin.cmd("display-message", ["-p", "#{pane_height}"]))[0]);
      expect(after).toBe(before + 3);
    });
  }, 40_000);

  test("resizes by a direction and to a size in one call", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const origin = (await server.snapshot()).panes.one();
      // A width only moves when a pane sits beside this one, and a height only
      // when one sits below it, so both splits have to exist for the combined
      // call to be observable at all.
      await origin.split({ direction: PaneDirection.Right });
      await origin.split({ direction: PaneDirection.Below });
      const sizeOf = async (): Promise<readonly number[]> =>
        (await origin.cmd("display-message", ["-p", "#{pane_width} #{pane_height}"]))[0]
          ?.split(" ")
          .map(Number) ?? [];
      const [, beforeHeight] = await sizeOf();

      await origin.resize({ amount: 2, direction: ResizeAdjustmentDirection.Down, width: 20 });

      const [width, height] = await sizeOf();
      expect(width).toBe(20);
      expect(height).toBe((beforeHeight ?? 0) + 2);
    });
  }, 40_000);

  test("resizes a window to a size of its own", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const inherited = (await window.showResolvedOptions()).get("window-size");
      expect(inherited).toBe("latest");

      await window.resize({ height: 30, width: 100 });

      const size = await window.cmd("display-message", ["-p", "#{window_width}x#{window_height}"]);
      expect(size[0]).toBe("100x30");
      expect((await window.showResolvedOptions()).get("window-size")).toBe("manual");

      await window.unsetOption("window-size");
      expect((await window.showResolvedOptions()).get("window-size")).toBe(inherited);
    });
  }, 40_000);

  test("restarts the command a window is running", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const pidOf = async (): Promise<string | undefined> =>
        (await window.cmd("display-message", ["-p", "#{pane_pid}"]))[0];
      const before = await pidOf();

      // The window is still running its shell, so respawning it without `kill`
      // is what tmux refuses; the pid changing is what proves it restarted.
      await window.respawn("sh", { kill: true });

      expect(await pidOf()).not.toBe(before);
    });
  }, 40_000);

  test("preserves hashes in pane and window respawn directories", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const pane = window.panes.one();
      const directory = await makeTestDirectory("ltx-respawn-");
      const panePath = join(directory, "pane ## #S");
      const windowPath = join(directory, "window ## #S");
      try {
        await Promise.all([mkdir(panePath), mkdir(windowPath)]);
        await pane.respawn("cat", { kill: true, startDirectory: panePath });
        const paneDirectory = (await pane.refreshed()).currentPath;
        await window.respawn("cat", { kill: true, startDirectory: windowPath });
        const windowDirectory = (await window.refreshed()).panes.one().currentPath;

        expect({ paneDirectory, windowDirectory }).toEqual({
          paneDirectory: panePath,
          windowDirectory: windowPath,
        });
      } finally {
        await rm(directory, { recursive: true });
      }
    });
  }, 40_000);

  test("guards a respawn-window command starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      // See the respawn-pane guard test: without this, `-h` failing to exec
      // would close the window, its session, and the server itself.
      await window.setOption("remain-on-exit", "on");

      // Guards the command the same way respawn-pane does.
      await window.respawn("-h", { kill: true });

      const started = await window.cmd("display-message", ["-p", "#{pane_start_command}"]);
      expect(started[0]).toBe("-h");
    });
  }, 40_000);

  test("sets variables in the process it respawns", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      await pane.respawn(`sh -c 'printf "probe=%s\\n" "$LIBTMUX_PROBE"; sleep 30'`, {
        environment: { LIBTMUX_PROBE: "respawned" },
        kill: true,
      });

      // Reading it back through the pane is the only evidence available: the
      // variable belongs to the respawned process, not to the tmux server.
      const lines = await captureUntil(pane, (current) =>
        current.some((line) => line.includes("probe=respawned")),
      );
      expect(lines.some((line) => line.includes("probe=respawned"))).toBe(true);
    });
  }, 40_000);

  test("cycles a window through its layout presets", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      await pane.split();
      const window = (await server.snapshot()).windows.one();
      const layoutOf = async (): Promise<string | undefined> =>
        (await window.cmd("display-message", ["-p", "#{window_layout}"]))[0];
      const before = await layoutOf();

      await window.nextLayout();
      const stepped = await layoutOf();
      await window.previousLayout();
      const back = await layoutOf();

      // Stepping is not an exact inverse — tmux redistributes cells and the
      // sizes land a row off — so each step must change the layout rather than
      // restore a byte-identical one.
      expect(stepped).not.toBe(before);
      expect(back).not.toBe(stepped);
      expect(window.panes.length).toBe(2);
    });
  }, 40_000);

  test("rotates the panes through a window's layout", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const origin = (await server.snapshot()).panes.one();
      await origin.split();
      const window = (await server.snapshot()).windows.one();
      const order = async () => (await window.panes.toArray()).map((pane) => pane.id);
      const before = await order();

      await window.rotate();

      // The layout is unchanged; what sits in each position moved.
      const after = (await (await server.snapshot()).windows.one().panes)
        .toArray()
        .map((p) => p.id);
      expect(after).toHaveLength(before.length);
      expect(new Set(after)).toEqual(new Set(before));
    });
  }, 40_000);

  test.each([
    ["enabled, opt in", "h", { bracketed: true }, "1b5b3230307e7265640d677265656e1b5b3230317e"],
    ["disabled, opt in", "l", { bracketed: true }, "7265640d677265656e"],
    ["enabled, default", "h", undefined, "7265640d677265656e"],
    ["enabled, opt out", "h", { bracketed: false }, "7265640d677265656e"],
  ] as const)(
    "pastes exact bytes (%s)",
    async (_case, mode, options, expected) => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const script = String.raw`
          const chunks = [];
          process.stdin.setRawMode(true);
          process.stdin.on("data", (chunk) => {
            const end = chunk.indexOf(4);
            chunks.push(end === -1 ? chunk : chunk.subarray(0, end));
            if (end !== -1) {
              process.stdout.write("bytes=" + Buffer.concat(chunks).toString("hex") + "\r\n");
            }
          });
          process.stdout.write("\x1b[?2004" + process.argv[1] + "paste-ready\r\n");
      `;
        const executable = process.execPath.replaceAll("'", "'\\''");
        const session = await server.newSession({
          name: "paste",
          shellCommand: `exec '${executable}' -e '${script}' ${mode}`,
        });
        const pane = session.panes.one();
        await captureUntil(pane, (captured) => captured.includes("paste-ready"));
        await server.setBuffer("greeting", "red\ngreen");

        if (options === undefined) await pane.pasteBuffer("greeting");
        else await pane.pasteBuffer("greeting", options);
        await pane.sendKeys("C-d", { enter: false });

        const lines = await captureUntil(pane, (captured) =>
          captured.some((line) => line.startsWith("bytes=")),
        );
        expect(lines.find((line) => line.startsWith("bytes="))).toBe("bytes=" + expected);
      });
    },
    40_000,
  );

  test("pastes a buffer into a pane as input", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      await server.setBuffer("greeting", "echo pasted-from-buffer\n");

      await expect(
        pane.pasteBuffer("greeting", { signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: "TmuxTransportError", delivery: "not_started" });
      await pane.pasteBuffer("greeting");

      const lines = await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("pasted-from-buffer")),
      );
      expect(lines.some((line) => line.includes("pasted-from-buffer"))).toBe(true);
    });
  }, 40_000);

  describe("placement writes name the window they captured", () => {
    /**
     * Two windows trade places behind a handle's back: `w1` held index 5 when
     * it was captured and now sits at 9, while `w2` took over index 5.
     */
    async function reorder(server: Server): Promise<{ w1: Window; w2: Window; session: string }> {
      const session = (await server.snapshot()).sessions.one();
      const w1 = await session.newWindow({ index: 5, name: "w1" });
      const w2 = await session.newWindow({ index: 6, name: "w2" });
      await server.cmd("move-window", ["-d", "-s", `${session.id}:5`, "-t", `${session.id}:9`], {
        target: null,
      });
      await server.cmd("move-window", ["-d", "-s", `${session.id}:6`, "-t", `${session.id}:5`], {
        target: null,
      });
      // Something now sits at `w2`'s captured index, and the window at `w1`'s
      // is linked elsewhere, so a write aimed by index alone would succeed
      // against the wrong window instead of failing on its own.
      await session.newWindow({ index: 6, name: "w3" });
      const elsewhere = await server.newSession({ name: "elsewhere" });
      await (await server.snapshot()).windows.one({ id: w2.id }).link({ session: elsewhere.id });
      return { session: session.id, w1, w2 };
    }

    const writes: readonly [string, (w1: Window, w2: Window) => Promise<unknown>][] = [
      ["removePlacement", (w1) => w1.removePlacement()],
      ["plan.removePlacement", (w1) => w1.server.batch([w1.plan.removePlacement()])],
      ["move", (w1) => w1.move({ index: 20 })],
      ["unlink", (w1) => w1.unlink()],
      ["swapWith (source)", (w1, w2) => w1.swapWith(w2)],
      ["swapWith (destination)", (w1, w2) => w2.swapWith(w1)],
      ["select", (w1) => w1.select()],
      ["Session.selectWindow(window)", (w1) => w1.session!.selectWindow(w1)],
    ];

    for (const [name, write] of writes) {
      test(`${name} refuses a reordered placement and changes nothing`, async () => {
        await withServer(async (fixture) => {
          const server = serverFor(fixture);
          const { w1, w2, session } = await reorder(server);
          const layout = async (): Promise<string[]> =>
            (await server.snapshot()).windows
              .filter((window) => window.session?.id === session)
              .toArray()
              .map((window) => `${window.id}@${window.index}${window.active ? "*" : ""}`)
              .sort();
          const before = await layout();

          await expect(write(w1, w2)).rejects.toThrow(/no longer at the placement/u);

          expect(await layout()).toEqual(before);
        });
      }, 40_000);
    }

    test("names an empty index and a window that is gone as the same refusal", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const w1 = await session.newWindow({ index: 5, name: "w1" });
        const w2 = await session.newWindow({ index: 6, name: "w2" });
        await server.cmd("kill-window", ["-t", w1.id], { target: null });
        const elsewhere = await server.newSession({ name: "elsewhere" });
        const gone = await elsewhere.newWindow({ index: 8, name: "gone" });
        await elsewhere.kill();

        // tmux alone would say "can't find window"; the guard says what happened.
        for (const handle of [w1, gone]) {
          for (const write of [
            () => handle.select(),
            () => handle.move({ index: 20 }),
            () => handle.unlink(),
            () => handle.removePlacement(),
            () => handle.swapWith(w2),
            () => w2.swapWith(handle),
            () => (handle === gone ? elsewhere : session).selectWindow(handle),
            () => server.batch([handle.plan.removePlacement()]),
          ]) {
            // eslint-disable-next-line no-await-in-loop -- each refusal is judged on its own.
            const error = await write().then(
              () => undefined,
              (caught: unknown) => caught,
            );
            expect(error).toBeInstanceOf(LibTmuxError);
            expect((error as Error).message).toMatch(/no longer at the placement/u);
            expect((error as Error).message).not.toMatch(/can't find/u);
          }
        }
        expect((await server.snapshot()).windows.exists({ id: w2.id })).toBe(true);
      });
    }, 40_000);

    test("tells the two placements of a linked window apart", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const first = (await server.snapshot()).sessions.one();
        const second = await server.newSession({ name: "second" });
        const w1 = await first.newWindow({ index: 5, name: "w1" });
        await w1.link({ session: second.id, index: 7 });
        const placements = (await server.snapshot()).windows.where({ id: w1.id }).toArray();
        expect(placements.map((placement) => placement.format.window_index).toSorted()).toEqual([
          "5",
          "7",
        ]);

        // eslint-disable-next-line no-await-in-loop -- one select at a time.
        for (const placement of placements) await placement.select();
        // Both indexes name this window, but only in their own session.
        await expect(
          server.batch([
            placements[0]!.plan.removePlacement(),
            placements[1]!.plan.removePlacement(),
          ]),
        ).resolves.toEqual([undefined, undefined]);
        expect((await server.snapshot()).windows.exists({ id: w1.id })).toBe(false);
      });
    }, 40_000);

    test("still applies to a placement that has not moved", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = (await server.snapshot()).sessions.one();
        const w1 = await session.newWindow({ index: 5, name: "w1" });
        const w2 = await session.newWindow({ index: 6, name: "w2" });

        await w1.select();
        await w2.move({ index: 20 });
        await w1.removePlacement();
        expect((await server.snapshot()).windows.exists({ id: w1.id })).toBe(false);
        const third = await session.newWindow({ index: 30, name: "w3" });
        const moved = (await server.snapshot()).windows.one({ id: w2.id });
        await moved.swapWith(third);
        expect((await server.snapshot()).windows.one({ id: w2.id }).index).toBe(safeInteger(30));
      });
    }, 40_000);
  });
});
