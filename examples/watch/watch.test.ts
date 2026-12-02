import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  deadlineMs,
  makeTestDirectory,
  READINESS_DEADLINE_MS,
  READINESS_POLL_INTERVAL_MS,
} from "../../packages/libtmux/src/_internal/test/testkit.js";
import { Server } from "../../packages/libtmux/src/server.js";
import * as proxy from "../../packages/libtmux/tests/support/fake_tmux.js";
import * as release from "../../packages/libtmux/tests/support/tmux_release.js";
import { withServer } from "../test-support/with-server.js";
import {
  collectPaneOutput,
  readOutputUnderBackpressure,
  stopWaiting,
  watchUntilWindowOpens,
  watchWithBackpressure,
} from "./watch.js";

release.describeControl("watch", () => {
  test("the word-count app reports the worker window and reply, then removes its socket", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ltx-wc-test-"));
    try {
      const text = 'quoted "word"\n#hash\t$HOME =値';
      const app = fileURLToPath(new URL("./word-count.ts", import.meta.url));
      const child = await Bun.$`${process.execPath} ${app} ${text}`
        .env({ ...process.env, TMPDIR: directory })
        .quiet()
        .nothrow();

      expect(await readdir(directory)).toEqual([]);
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.text().trimEnd().split("\n")).toEqual([
        expect.stringMatching(/^window-add @\d+ counter$/u),
        expect.stringMatching(/^output %\d+ words 5$/u),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("the watch example observes a window opening", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const event = await watchUntilWindowOpens(server);

      expect(event.kind).toBe("window-add");
    });
  }, 60_000);

  test("follows a pane until its marker arrives", async () => {
    const tools = await makeTestDirectory("ltx-watch-attach-");
    try {
      await withServer(async (fixture) => {
        const tmuxBin = await proxy.writeTmuxProxy(join(tools, "tmux"), {
          tmux: fixture.tmuxExecutable,
          rules: [
            {
              when: "(?:^| )-C attach-session(?: |$)",
              sleepSeconds: 0.8,
              passThrough: true,
            },
          ],
        });
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin,
        });
        const session = (await server.sessions()).one({
          id: fixture.sessionId,
        });
        const collected = collectPaneOutput(server, "example-marker");
        void collected.catch(() => undefined);

        const deadline = performance.now() + deadlineMs(READINESS_DEADLINE_MS);
        for (;;) {
          // eslint-disable-next-line no-await-in-loop -- Wait for attachment.
          if ((await server.clients()).exists({ controlMode: true })) break;
          if (performance.now() >= deadline) {
            throw new Error("the example's control client did not attach");
          }
          // eslint-disable-next-line no-await-in-loop -- Pace client checks.
          await delay(READINESS_POLL_INTERVAL_MS);
        }

        await session.newWindow({
          shellCommand: "printf 'example-marker\\n'; sleep 5",
        });
        expect(await collected).toContain("example-marker");
      });
    } finally {
      await rm(tools, { force: true, recursive: true });
    }
  }, 60_000);

  test("the pause-after example reports a pause and its resume", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const flow = await watchWithBackpressure(server);

      // A pause and the resume this connection asked for, in that order.
      expect(flow.length).toBe(2);
      expect(flow[0]?.startsWith("pause %")).toBe(true);
      expect(flow[1]).toBe(flow[0]?.replace("pause", "continue"));
    });
  }, 60_000);

  test("the paced example still reads a pane's output", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      // tmux writes a paced pane's output under a different notification name,
      // and every recipe here matches on `kind === "output"`. Asserting the
      // pause and the resume without the output they pace would not see that.
      const read = await readOutputUnderBackpressure(server, "paced-marker");

      expect(read.text).toContain("paced-marker");
      expect(read.reportedAge).toBe(true);
    });
  }, 60_000);

  test("separates giving up from breaking", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      // Both are a caller deciding to stop, so both answer rather than raise.
      const outcome = await stopWaiting(server);

      expect(outcome.onDeadline).toBe("undefined");
      expect(outcome.onClose).toBe("undefined");
    });
  }, 60_000);
});
