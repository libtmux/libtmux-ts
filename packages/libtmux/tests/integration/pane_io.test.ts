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
import { VersionTooLowError } from "../../src/errors.js";
import type { Pane } from "../../src/pane.js";
import { Server } from "../../src/server.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-paneio-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "paneio" });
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

describe("pane input and capture", () => {
  test("sends literal text and captures it back", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      await pane.sendKeys("libtmux-marker", { literal: true });
      const lines = await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("libtmux-marker")),
      );

      expect(lines.some((line) => line.includes("libtmux-marker"))).toBe(true);
    });
  }, 40_000);

  test("guards keys starting with a dash from being read as tmux's own flags", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      // `-R` is send-keys's own terminal-reset flag; without the guard
      // nothing would be typed and the pane's saved state would be reset
      // instead of these two characters reaching the shell.
      await pane.sendKeys("-R", { enter: false });
      const lines = await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("-R")),
      );

      expect(lines.some((line) => line.includes("-R"))).toBe(true);
    });
  }, 40_000);

  test("leaves copy mode on the keys, and delivers Enter to the pane after it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // vi mode-keys binds `q` to cancel, which is what makes the second key
      // resolve against a pane that is no longer in a mode.
      await server.setGlobalOption("window", "mode-keys", "vi");
      const pane = (await server.snapshot()).panes.one();
      // A shell this test controls, so the Enter that follows the keys has
      // something that answers it.
      await pane.respawn("sh", { kill: true });

      await pane.enterCopyMode();
      expect((await pane.refreshed()).format.pane_in_mode).toBe("1");

      // One `send-keys` carrying both would resolve Enter as a copy-mode
      // binding against the mode `q` had just cancelled, and tmux would answer
      // `not in a mode`.
      await pane.sendKeys("q");
      expect((await pane.refreshed()).format.pane_in_mode).toBe("0");

      // The Enter after the keys has to reach the pane, which it only does
      // when tmux resolves it as its own command rather than as a binding for
      // the mode the key before it just cancelled.
      await pane.sendKeys("echo after-copy-mode");
      await captureUntil(
        await pane.refreshed(),
        (lines) => lines.some((line) => line.trim() === "after-copy-mode"),
        400,
      );
    });
  }, 40_000);

  test("capture returns lines without a trailing blank", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      const lines = await pane.capture();

      expect(Array.isArray(lines)).toBe(true);
      expect(lines.at(-1)).not.toBe("");
    });
  }, 40_000);

  test("honours an explicit start line", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      const visible = await pane.capture({ start: 0 });
      const withHistory = await pane.capture({ start: -50 });

      expect(withHistory.length).toBeGreaterThanOrEqual(visible.length);
    });
  }, 40_000);

  test("keeps the escape sequences that style the text when asked", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();
      const escape = String.fromCharCode(27);

      await pane.sendKeys(`printf '${escape}[31mred-marker${escape}[0m\\n'`);
      await captureUntil(pane, (captured) => captured.some((line) => line.includes("red-marker")));

      const plain = (await pane.capture()).join("\n");
      const styled = (await pane.capture({ escapeSequences: true })).join("\n");

      // The characters are in both; only one carries what a terminal would
      // render them with, which is the difference the flag is for.
      expect(plain).toContain("red-marker");
      expect(styled).toContain("red-marker");
      expect(plain).not.toContain(escape);
      expect(styled).toContain(escape);
    });
  }, 40_000);

  test("answers tmux's own reason for a pane with no alternate screen", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      // A shell is not a full-screen program, so there is nothing to capture
      // and tmux says so rather than returning the ordinary screen.
      await expect(pane.capture({ alternateScreen: true })).rejects.toThrow(/alternate screen/u);
    });
  }, 40_000);

  test("clears scrollback history without disturbing the visible pane", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      await pane.sendKeys("history-marker", { literal: true });
      await captureUntil(pane, (captured) =>
        captured.some((line) => line.includes("history-marker")),
      );

      await pane.clearHistory();

      // clear-history drops scrollback, so the deep capture collapses toward
      // the visible region rather than erroring.
      const afterClear = await pane.capture({ start: -50 });
      expect(afterClear.length).toBeGreaterThan(0);
    });
  }, 40_000);

  test("captures each retained physical row with its history-entry time on tmux 3.8", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.setGlobalOption("session", "history-limit", "8");
      const before = Math.floor(Date.now() / 1000);
      const { activePane: pane } = await server.newSession({
        name: "history-time",
        height: 4,
        width: 12,
        shellCommand:
          "stty -echo; printf 'pruned\\n1\\n2\\n3\\n4\\n5\\n6\\n7\\n8\\n9\\n" +
          "\\n123456789ABCwrapped\\n  123 epoch\\nlast\\nVISIBLE'; " +
          "read -r phase; printf '\\033[?1049hALT'; read -r phase; printf '\\033[?1049l'; exec cat",
      });
      if (pane === undefined) throw new Error("a new session has one pane");
      await captureUntil(pane, (lines) => lines.includes("VISIBLE"));
      const joined = await pane.capture({ start: -100, joinWrapped: true });
      expect(joined).toContain("123456789ABCwrapped");
      if (!(await server.versionAtLeast("3.8"))) {
        await expect(pane.captureRows()).rejects.toBeInstanceOf(VersionTooLowError);
        return;
      }

      const rows = await pane.captureRows({ start: -100 });
      expect(rows.map(({ text }) => text)).toEqual([
        "4",
        "5",
        "6",
        "7",
        "8",
        "9",
        "",
        "123456789ABC",
        "wrapped",
        "  123 epoch",
        "last",
        "VISIBLE",
      ]);
      const after = Math.floor(Date.now() / 1000);
      for (const row of rows.slice(0, 8)) {
        expect(row.historyEnteredAt ?? 0).toBeGreaterThanOrEqual(before);
        expect(row.historyEnteredAt ?? 0).toBeLessThanOrEqual(after);
      }
      expect(rows.slice(8).map(({ historyEnteredAt }) => historyEnteredAt)).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(await pane.captureRows({ start: -2, end: -1 })).toEqual(rows.slice(6, 8));

      await pane.sendKeys("first");
      await captureUntil(pane, (lines) => lines.some((line) => line.endsWith("ALT")));
      expect((await pane.captureRows()).some(({ text }) => text === "")).toBe(true);
      expect(await pane.captureRows({ alternateScreen: true, start: -100 })).toEqual(rows.slice(8));

      await pane.sendKeys("second");
      await captureUntil(pane, (lines) => lines.includes("VISIBLE"));
      await pane.clearHistory();
      expect(await pane.captureRows({ start: -100 })).toEqual(rows.slice(8));
    });
  }, 40_000);

  test("guards a pipe-pane command starting with a dash", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();

      // `-h` is none of pipe-pane's own flags (`-I`, `-O`, `-o`, `-t`).
      // pipe-pane returns as soon as the job is spawned rather than waiting
      // on it, so this only needs to show a pipe was accepted at all: without
      // the guard the whole argument is refused before that happens, and the
      // call below rejects instead of resolving.
      await expect(pane.pipeTo("-h")).resolves.toBeUndefined();
      await pane.pipeTo();
    });
  }, 15_000);
});
