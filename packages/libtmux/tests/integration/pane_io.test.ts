import { describe, expect, test } from "bun:test";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import type { TmuxInvocationObserver, TmuxInvocationReport } from "../../src/common.js";
import type { TmuxInvocationRequest } from "../../src/engine.js";
import {
  TmuxServerRestartedError,
  UnsupportedCellCaptureError,
  VersionTooLowError,
} from "../../src/errors.js";
import { PaneSet, TmuxCommandError } from "../../src/index.js";
import type { Pane } from "../../src/pane.js";
import { Server } from "../../src/server.js";
import { waitForPathPresent } from "../support/converge.js";
import { tmuxReaches, tmuxRelease } from "../support/tmux_release.js";

const testCellCapture = tmuxRelease === "3.8" || tmuxRelease === "3.8a" ? test : test.skip;

function serverFor(fixture: TestServer, onInvocation?: TmuxInvocationObserver): Server {
  return new Server({
    ...(onInvocation === undefined ? {} : { onInvocation }),
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(
  body: (fixture: TestServer, directory: string) => Promise<void>,
): Promise<void> {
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
          () => body(fixture, parent),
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

function readsGrid(request: TmuxInvocationRequest): boolean {
  return request.commands.some(
    ([command, ...args]) =>
      command === "capture-pane" ||
      (command === "if-shell" && args.some((arg) => arg.includes("'capture-pane'"))),
  );
}

function isCellCapture(report: TmuxInvocationReport): boolean {
  return report.commands.some((args) => args.some((arg) => arg.includes("capture-pane -p -R")));
}

async function withLargeCellPane(
  onInvocation: TmuxInvocationObserver,
  body: (pane: Pane) => Promise<void>,
): Promise<void> {
  await withServer(async (fixture) => {
    const server = serverFor(fixture, onInvocation);
    const session = await server.newSession({
      name: "large-cells",
      width: 80,
      height: 24,
      shellCommand: "printf ready; read -r hold",
    });
    const pane = session.panes.one();
    await captureUntil(pane, (lines) => lines.includes("ready"));
    await body(pane);
  });
}

describe("pane input and capture", () => {
  test("reads typed grid columns only on known diagnostic formats", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        name: "cells",
        width: 18,
        height: 6,
        shellCommand: "stty -echo; printf '界é🙂\\134)\n'; read -r hold",
      });
      const pane = session.panes.one();
      await captureUntil(pane, (lines) => lines.includes("界é🙂\\)"));
      const version = (await server.cmd("display-message", ["-p", "#{version}"]))[0];
      if (version !== "3.8" && version !== "3.8a") {
        await expect(pane.captureCells()).rejects.toBeInstanceOf(UnsupportedCellCaptureError);
        expect((await pane.capture())[0]).toBe("界é🙂\\)");
        return;
      }
      await expect(pane.captureCells({ maxCells: 107 })).rejects.toThrow(/maxCells/u);
      const grid = await pane.captureCells({ maxCells: 108 });
      expect(grid.columns).toBe(18);
      expect(grid.rows).toHaveLength(6);
      expect(
        grid.rows[0]
          ?.slice(0, 7)
          .map(({ glyph, width, continuation }) => [glyph, width, continuation]),
      ).toEqual([
        ["界", 2, false],
        ["", 0, true],
        ["é", 1, false],
        ["🙂", 2, false],
        ["", 0, true],
        ["\\", 1, false],
        [")", 1, false],
      ]);
      expect(Object.isFrozen(grid.rows[0]?.[0]?.foreground)).toBe(true);
    });
  }, 40_000);

  test("reads the requested tail of a reversed range before returning it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        name: "capture-range",
        height: 8,
        shellCommand: "printf '%s\\n' alpha bravo charlie delta echo foxtrot; exec sleep 20",
      });
      const pane = session.panes.one();
      await captureUntil(pane, (lines) => lines.at(-1) === "foxtrot");

      const capture = await pane.captureBounded({
        byteLimit: 100_000,
        end: 0,
        lineLimit: 2,
        start: 5,
      });
      expect(capture).toEqual({
        byteClamped: false,
        lines: ["echo", "foxtrot"],
        range: { clamped: true, end: 5, start: 4 },
      });

      const clipped = await pane.captureBounded({
        byteLimit: 100_000,
        end: 32_767,
        lineLimit: 2,
        start: 3,
      });
      expect(clipped).toEqual({
        byteClamped: false,
        lines: [],
        range: { clamped: true, end: 7, start: 6 },
      });
      const omittedEnd = await pane.captureBounded({ byteLimit: 100_000, lineLimit: 4 });
      expect(omittedEnd).toEqual({
        byteClamped: false,
        lines: ["echo", "foxtrot"],
        range: { clamped: true, end: 7, start: 4 },
      });
    });
  }, 40_000);

  test("limits a capture whose end is in scrollback", async () => {
    await withServer(async (fixture) => {
      const session = await serverFor(fixture).newSession({
        name: "capture-history",
        height: 4,
        shellCommand: "printf 'row-%s\\n' 1 2 3 4 5 6 7 8; exec sleep 20",
      });
      const pane = session.panes.one();
      await captureUntil(pane, (lines) => lines.at(-1) === "row-8");

      const history = await pane.captureBounded({
        byteLimit: 100_000,
        end: -1,
        lineLimit: 2,
        start: -100,
      });
      expect(history).toEqual({
        byteClamped: false,
        lines: ["row-4", "row-5"],
        range: { clamped: true, end: -1, start: -2 },
      });
      const beforeHistory = await pane.captureBounded({
        byteLimit: 100_000,
        end: -99,
        lineLimit: 2,
        start: -100,
      });
      expect(beforeHistory.lines).toEqual(["row-1"]);
    });
  }, 40_000);

  test("does not read an oversized grid when the pane widens before capture", async () => {
    await withServer(async (fixture) => {
      const ordinary = serverFor(fixture);
      const session = await ordinary.newSession({
        name: "capture-resize",
        height: 8,
        width: 4,
        shellCommand: "exec cat",
      });
      const window = session.windows.one();
      const pane = session.panes.one();
      await pane.sendKeys("ok", { enter: false, literal: true });
      await captureUntil(pane, (lines) => lines[0] === "ok");
      const daemon = await ordinary.daemonIdentity();

      const transport = new NodeSpawnTransport();
      const received: number[] = [];
      const retryTimeouts: (number | undefined)[] = [];
      const wideText = "x".repeat(150);
      let widen = false;
      let measureRetry = false;
      const measured = new Server({
        engine: {
          async execute(request) {
            const capture = readsGrid(request);
            if (capture) {
              expect(request.daemonGuard?.pid).toBe(daemon.pid);
              expect(request.daemonGuard?.startTime).toBe(daemon.startTime);
            }
            if (capture && widen) {
              widen = false;
              await window.resize({ width: 200, height: 8 });
              await pane.sendKeys(wideText, { enter: false, literal: true });
              await captureUntil(pane, (lines) => lines[0] === `ok${wideText}`);
            }
            const result = await transport.execute(request);
            if (capture) received.push(result.stdout.byteLength);
            if (capture && measureRetry) {
              retryTimeouts.push(request.timeoutMs);
              if (retryTimeouts.length === 1) await delay(60);
            }
            return result;
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const narrow = (await measured.panes()).one({ id: pane.id });
      expect(Number(narrow.width)).toBe(4);
      const options = { byteLimit: 129, start: 0, end: 0, lineLimit: 1 };

      expect((await narrow.captureBounded({ ...options, byteLimit: 0 })).lines).toEqual([]);
      expect(received).toEqual([]);
      expect((await narrow.captureBounded(options)).lines).toEqual(["ok"]);
      expect(received).toEqual([3]);
      widen = true;
      const resized = await narrow.captureBounded(options);

      expect(widen).toBe(false);
      expect(received).toEqual([3, 0]);
      expect(resized).toMatchObject({ byteClamped: true, lines: [] });

      measureRetry = true;
      const retried = await narrow.captureBounded({
        ...options,
        byteLimit: 6_401,
        timeoutMs: 2_000,
      });
      expect(received).toEqual([3, 0, 0, 153]);
      expect(retried).toMatchObject({ byteClamped: false, lines: [`ok${wideText}`] });
      expect(retryTimeouts).toHaveLength(2);
      expect(retryTimeouts[1]).toBeLessThanOrEqual((retryTimeouts[0] ?? 0) - 50);
    });
  }, 40_000);

  test("refuses a bounded retry after a snapshot observes a replacement daemon", async () => {
    await withServer(async (fixture) => {
      const ordinary = serverFor(fixture);
      const window = (await ordinary.windows()).one();
      const originalPid = String(fixture.daemonIdentity.pid);
      await window.resize({ width: 4, height: 8 });

      const transport = new NodeSpawnTransport();
      const capturePids: (string | undefined)[] = [];
      let replacementPid: string | undefined;
      const measured = new Server({
        engine: {
          async execute(request) {
            if (!readsGrid(request)) return transport.execute(request);

            capturePids.push(request.daemonGuard?.pid);
            if (capturePids.length > 1)
              throw new Error("capture retry reached the recording engine");
            await window.resize({ width: 8, height: 8 });
            const refused = await transport.execute(request);
            expect(refused.stdout.byteLength).toBe(0);
            expect(refused.exitCode).not.toBe(0);

            await fixture.replace("capture-replacement");
            const replacement = await measured.snapshot();
            replacementPid = replacement.daemonIdentity.pid;
            expect(replacement.panes.one().id).toBe(pane.id);
            return refused;
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const pane = (await measured.panes()).one();

      const refusal = await pane
        .captureBounded({ byteLimit: 100_000, end: 0, lineLimit: 1, start: 0 })
        .catch((error: unknown) => error);

      expect(replacementPid).toBe(String(fixture.daemonIdentity.pid));
      expect(replacementPid).not.toBe(originalPid);
      expect(capturePids).toEqual([originalPid]);
      expect(refusal).toBeInstanceOf(TmuxServerRestartedError);
    });
  }, 40_000);

  test("rechecks a wide snapshot when the pane has shrunk enough to fit the budget", async () => {
    await withServer(async (fixture) => {
      const ordinary = serverFor(fixture);
      const session = await ordinary.newSession({
        name: "capture-shrink",
        height: 8,
        width: 160,
        shellCommand: "printf 'fits\\n'; exec sleep 20",
      });
      const pane = session.panes.one();
      await captureUntil(pane, (lines) => lines[0] === "fits");

      const transport = new NodeSpawnTransport();
      const replies: { readonly readsGrid: boolean; readonly bytes: number }[] = [];
      const measured = new Server({
        engine: {
          async execute(request) {
            const result = await transport.execute(request);
            if (
              request.commands.some(
                ([name, ...args]) =>
                  name === "if-shell" &&
                  args.some((arg) => arg.includes("libtmux-capture-resized-")),
              )
            ) {
              replies.push({ readsGrid: readsGrid(request), bytes: result.stdout.byteLength });
            }
            return result;
          },
        },
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const wide = (await measured.panes()).one({ id: pane.id });
      const options = { byteLimit: 1_000, end: 0, lineLimit: 1, start: 0 };
      expect(Number(wide.width)).toBe(160);
      expect((await wide.captureBounded({ ...options, byteLimit: 0 })).lines).toEqual([]);
      expect(replies).toEqual([]);
      expect(await wide.captureBounded(options)).toMatchObject({ byteClamped: true, lines: [] });

      await session.windows.one().resize({ width: 20, height: 8 });
      expect(Number((await pane.refreshed()).width)).toBe(20);
      expect(await wide.captureBounded(options)).toEqual({
        byteClamped: false,
        lines: ["fits"],
        range: { clamped: false, end: 0, start: 0 },
      });
      expect(replies).toEqual([
        { readsGrid: false, bytes: 0 },
        { readsGrid: false, bytes: 0 },
        { readsGrid: true, bytes: 5 },
      ]);
    });
  }, 40_000);

  test("reports duplicate input slots, a missing pane and borrowed-server survival", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      const disposable = await pane.split({ shellCommand: "cat" });
      await disposable.kill();
      const group = new PaneSet([pane, disposable, pane], { concurrency: 1 });
      const submitted = await group.sendKeys("duplicate-marker", { enter: false, literal: true });
      expect(submitted.map(({ status }) => status)).toEqual(["complete", "failed", "complete"]);
      expect(submitted[1]?.error).toBeInstanceOf(TmuxCommandError);
      expect(submitted[0]?.result?.cmd).toContain("send-keys");
      expect(submitted[2]?.target).toEqual(submitted[0]?.target);
      const captures = await group.capture();
      expect(captures.map(({ status }) => status)).toEqual(["complete", "failed", "complete"]);
      expect(await server.isAlive()).toBe(true);
    });
  });

  test("looks up multiline literals against the padding tmux actually returned", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        name: "locator-wrap",
        width: 16,
        height: 6,
        shellCommand: "stty -echo; printf 'left  \\nright\\n'; read -r hold",
      });
      const pane = session.panes.one();
      await captureUntil(pane, (lines) => lines.includes("right"));
      expect((await pane.locateText("left\nright")).status).toBe("unique");
      const joined = await pane.locateText("left\nright", { joinWrapped: true });
      expect(joined.status).toBe("missing");
      expect(joined.observation.lines[0]).toBe("left  ");
      expect((await pane.locateText("left  \nright", { joinWrapped: true })).status).toBe("unique");
    });
  }, 40_000);

  test("attributes a retained text location after its pane disappears", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = await (await server.snapshot()).panes.one().split({ shellCommand: "cat" });
      const located = await pane.locateText("not-present");
      expect(located.status).toBe("missing");
      expect(located.observation.target.id).toBe(pane.id);
      await pane.kill();
      expect(located.observation.lines).toEqual([]);
      expect(Object.isFrozen(located.observation)).toBe(true);
      await expect(pane.locateText("not-present")).rejects.toBeInstanceOf(TmuxCommandError);
      expect(await server.isAlive()).toBe(true);
    });
  });

  testCellCapture(
    "lets pending work run during a large cell capture",
    async () => {
      let callbackRan = false;
      let callback: Promise<void> | undefined;
      await withLargeCellPane(
        (report) => {
          if (!isCellCapture(report)) return;
          callback = new Promise((resolve) => {
            setImmediate(() => {
              callbackRan = true;
              resolve();
            });
          });
        },
        async (pane) => {
          try {
            await pane.captureCells();
            expect(callbackRan).toBe(true);
          } finally {
            await callback;
          }
        },
      );
    },
    40_000,
  );

  testCellCapture(
    "cancels cell decoding after tmux replies",
    async () => {
      const controller = new AbortController();
      const reason = new Error("cancel the grid read");
      await withLargeCellPane(
        (report) => {
          if (isCellCapture(report)) setImmediate(() => controller.abort(reason));
        },
        async (pane) => {
          await expect(pane.captureCells({ signal: controller.signal })).rejects.toMatchObject({
            cause: reason,
            delivery: "replied",
            kind: "cancelled",
          });
        },
      );
    },
    40_000,
  );

  test.skipIf(!tmuxReaches("3.8"))(
    "identical screens keep distinct pane output and exit status",
    async () => {
      await withServer(async (fixture, directory) => {
        const server = serverFor(fixture);
        const session = (await server.sessions()).one();
        await using live = await server.connect({ target: session.id, outputBytes: true });

        async function observe(job: string, status: number) {
          const ack = join(directory, job + ".input");
          const tap = join(directory, job + ".output");
          const window = await session.newWindow({
            name: job,
            environment: { ACK: ack, JOB: job, STATUS: String(status) },
            shellCommand: [
              "stty -echo",
              "printf 'ready\\r'",
              "IFS= read -r token",
              'printf "%s" "$token" > "$ACK"',
              "printf 'progress %s\\r\\033[Kdone' \"$JOB\"",
              "read -r release",
              'exit "$STATUS"',
            ].join("; "),
          });
          const pane = window.panes.one();
          await pane.setOption("remain-on-exit", "on");
          await pane.setOption("remain-on-exit-format", "");
          await pane.waitForText("ready", { timeoutMs: 5000 });
          await pane.setOption("@tap", tap);
          await pane.pipeTo("cat > #{q:@tap}.part && mv #{q:@tap}.part #{q:@tap}");
          await using output = live.subscribe();
          const { matched } = await output.armTextMatch(pane.id, "done", { timeoutMs: 5000 });
          const token = "start-" + job;
          await Promise.all([matched, pane.sendKeys(token, { literal: true })]);
          const bytes: number[] = [];
          const event = await output.find(
            (item) => {
              if (item.kind !== "output" || item.paneId !== pane.id) return false;
              if (item.bytes === undefined) throw new Error("missing output bytes for " + pane.id);
              bytes.push(...item.bytes);
              return Buffer.from(bytes).toString().endsWith("done");
            },
            { timeoutMs: 5000 },
          );
          if (event === undefined || output.dropped !== 0) {
            throw new Error("indeterminate control output for " + pane.id);
          }
          expect(await readFile(ack, "utf8")).toBe(token);
          await pane.sendKeys("exit", { literal: true });
          const exit = await pane.waitForExit({ timeoutMs: 5000 });
          await waitForPathPresent(tap);
          const native = await readFile(tap);
          expect(native.toString()).toBe("progress " + job + "\r\x1b[Kdone");
          expect(Buffer.from(bytes)).toEqual(native);
          return { exit, screen: await pane.capture(), id: pane.id };
        }

        const a = await observe("A", 0);
        const b = await observe("B", 7);
        expect(a.id).not.toBe(b.id);
        expect(a.screen.filter(Boolean)).toEqual(["done"]);
        expect(b.screen).toEqual(a.screen);
        expect(a.exit).toEqual({ exitCode: 0, signalCode: null });
        expect(b.exit).toEqual({ exitCode: 7, signalCode: null });
      });
    },
    40_000,
  );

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

      // Rows are physical: the bag has no way to ask for joined ones.
      const joining = { start: -100, joinWrapped: true };
      await expect(pane.captureRows(joining)).rejects.toThrow(
        new TypeError('Pane.captureRows: unknown option "joinWrapped"'),
      );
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

describe("sampled pane screens", () => {
  test("yields immutable frames and resets with newer epochs", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        name: "screen",
        width: 30,
        height: 6,
        shellCommand: "stty -echo; printf 'READY\\n'; exec cat",
      });
      const pane = session.activePane;
      if (pane === undefined) throw new Error("a new session has one pane");
      await captureUntil(pane, (lines) => lines.includes("READY"));
      await using stream = pane.watchScreen({ intervalMs: 30 });

      const first = (await stream.next()).value;
      expect(first).toMatchObject({
        height: 6,
        width: 30,
        paneId: pane.id,
        reset: "initial",
        epoch: 1,
        revision: 1,
      });
      expect(first?.lines).toEqual(["READY", "", "", "", "", ""]);
      expect(Object.isFrozen(first) && Object.isFrozen(first?.lines)).toBe(true);

      await pane.sendKeys("one", { literal: true });
      await pane.sendKeys("two", { literal: true });
      await captureUntil(pane, (lines) => lines.includes("two"));
      const change = (await stream.next()).value;
      expect(change?.lines).toContain("one");
      expect(change?.lines).toContain("two");
      expect(change).toMatchObject({ epoch: 1, revision: 2 });
      expect(change?.reset).toBeUndefined();

      await pane.window?.resize({ width: 28, height: 7 });
      const resized = (await stream.next()).value;
      expect(resized).toMatchObject({
        reset: "geometry",
        width: 28,
        height: 7,
        epoch: 2,
        revision: 3,
      });

      await pane.respawn("printf 'REPLACED\\n'; exec cat", { kill: true });
      await captureUntil(pane, (lines) => lines.includes("REPLACED"));
      expect((await stream.next()).value).toMatchObject({
        reset: "pane-process",
        epoch: 3,
        revision: 4,
      });
    });
  }, 40_000);

  test("recaptures after a temporary socket loss and interrupts a pending next on return", async () => {
    await withServer(async (fixture) => {
      const pane = (await serverFor(fixture).snapshot()).panes.one();
      await using stream = pane.watchScreen({ intervalMs: 60, reconnectAttempts: 10 });
      const first = (await stream.next()).value;
      const backup = `${fixture.socketPath}.hold`;
      await rename(fixture.socketPath, backup);
      const recovering = stream.next();
      try {
        await new Promise((resolve) => setTimeout(resolve, 180));
      } finally {
        await rename(backup, fixture.socketPath);
      }
      const after = (await recovering).value;
      expect(after).toMatchObject({
        reset: "reconnect",
        epoch: 2,
        revision: 2,
        daemon: first?.daemon,
      });

      const pending = stream.next();
      expect(await stream.return()).toMatchObject({ done: true });
      expect(await pending).toMatchObject({ done: true });
    });
  }, 40_000);

  test("reports a pane removed during observation", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.newSession({ name: "removed", shellCommand: "cat" })).activePane;
      if (pane === undefined) throw new Error("a new session has one pane");
      await using stream = pane.watchScreen();
      expect((await stream.next()).done).toBe(false);
      await pane.kill();
      await expect(stream.next()).rejects.toThrow(/cannot find pane|can't find pane/u);
    });
  }, 40_000);

  test('captures from "-" (start of history) and rejects other strings', async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.newSession({ name: "dash-cap" })).activePane;
      if (pane === undefined) throw new Error("a new session has one pane");
      await pane.sendKeys("seq 1 40 && echo DASH_END");
      await captureUntil(pane, (lines) => lines.some((line) => line.includes("DASH_END")));
      const all = await pane.capture({ start: "-" });
      const both = await pane.capture({ start: "-", end: "-" });
      expect(all.some((line) => line.includes("DASH_END"))).toBe(true);
      expect(both.length).toBeGreaterThan(0);
      await expect(pane.capture({ start: "bogus" as never })).rejects.toThrow(TypeError);
    });
  }, 40_000);
});
