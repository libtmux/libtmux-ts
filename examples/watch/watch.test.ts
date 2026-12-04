import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "../../packages/libtmux/src/server.js";
import { tmuxAtLeast } from "../../packages/libtmux/tests/support/tmux_release.js";
import { withServer } from "../test-support/with-server.js";
import {
  collectPaneOutput,
  readOutputUnderBackpressure,
  stopWaiting,
  watchUntilWindowOpens,
  watchWithBackpressure,
} from "./watch.js";

describe("watch", () => {
  test.skipIf(!tmuxAtLeast("3.7"))(
    "the README recipe sees the worker open and removes its private directory",
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "ltx-watch-example-test-"));
      try {
        const source = fileURLToPath(new URL("./watch-window.ts", import.meta.url));
        const child = await Bun.$`${process.execPath} ${source}`
          .env({ ...process.env, TMPDIR: directory })
          .quiet()
          .nothrow();

        expect(child.exitCode, child.stderr.toString()).toBe(0);
        expect(child.text().trim()).toBe("window-add\nREADY");
        expect(await readdir(directory)).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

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

  test("the pane-output example follows a pane until its marker arrives", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const collected = collectPaneOutput(server, "example-marker");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await fixture.executeText([
        "new-window",
        "-d",
        "-t",
        "examples:",
        "printf 'example-marker\\n'; sleep 5",
      ]);

      expect(await collected).toContain("example-marker");
    });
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

  test("the cancellation example separates giving up from breaking", async () => {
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
