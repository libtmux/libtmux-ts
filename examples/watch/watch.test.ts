import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { runsPrograms, withServer } from "../test-support/with-server.js";
import { rawOutputRecords } from "./record-bytes.js";
import {
  announceBuildReady,
  collectPaneOutput,
  readOutputUnderBackpressure,
  stopWaiting,
  watchUntilWindowOpens,
  watchWithBackpressure,
  watchPanePhase,
} from "./watch.js";

release.describeControl("watch", () => {
  test.skipIf(!release.tmuxAtLeast("3.7"))(
    "the README recipe sees the worker open and removes its private directory",
    async () => {
      const directory = await mkdtemp(
        join(tmpdir(), "ltx-watch-example-test-"),
      );
      try {
        const source = fileURLToPath(
          new URL("./watch-window.ts", import.meta.url),
        );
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

  test.skipIf(!release.tmuxAtLeast("3.7"))(
    "the README recipe preserves its socket when tmux refuses shutdown",
    async () => {
      const tmux = Bun.which("tmux");
      if (tmux === null) throw new Error("tmux is required to test shutdown");
      const directory = await mkdtemp(
        join(tmpdir(), "ltx-watch-refusal-test-"),
      );
      const recovery = join(directory, "r");
      try {
        // A daemon guard can put kill-server inside one serialized argument.
        await proxy.writeTmuxProxy(join(directory, "tmux"), {
          tmux,
          rules: [
            {
              when: "\\bkill-server\\b",
              exit: 1,
              stderr: "test refused watch shutdown",
              linkSocketTo: recovery,
            },
          ],
        });
        const source = fileURLToPath(
          new URL("./watch-window.ts", import.meta.url),
        );
        const child = await Bun.$`${process.execPath} ${source}`
          .env({
            ...process.env,
            PATH: `${directory}:${process.env["PATH"] ?? ""}`,
            TMPDIR: directory,
          })
          .quiet()
          .nothrow();

        expect(child.exitCode).toBe(1);
        expect(child.text().trim()).toBe("window-add\nREADY");
        expect(child.stderr.toString()).toContain(
          "test refused watch shutdown",
        );
        const retained = (await readdir(directory)).find((entry) =>
          entry.startsWith("ltx-watch-example-"),
        );
        if (retained === undefined)
          throw new Error("the example removed its socket");
        const socketPath = join(directory, retained, "s");
        const server = new Server({ socketPath, tmuxBin: tmux });
        expect((await server.snapshot()).sessions.one().name).toBe("work");
      } finally {
        if ((await readdir(directory)).includes("r")) {
          await Bun.$`${tmux} -S ${recovery} kill-server`.quiet();
        }
        await rm(directory, { recursive: true, force: true });
      }
    },
    30_000,
  );

  test("the word-count app reports the worker window and reply, then removes its socket", async () => {
  test("word-count reports both events and cleans up", async () => {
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
  test.skipIf(!runsPrograms)(
    "coordinates controllers with a user event",
    async () => {
      await withServer(async (fixture) => {
        const options = {
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        };
        const reader = new Server(options);
        const producer = new Server(options);
        const pane = (await producer.snapshot()).panes.one();
        expect(await announceBuildReady(reader, pane)).toBe(pane.id);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "observes a worker phase after tmux samples the baseline",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const pane = (await server.snapshot()).panes.one();
        await pane.setOption("@build-phase", "queued");
        const change = await watchPanePhase(pane, async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_100));
          await pane.setOption("@build-phase", "finished");
        });
        expect(change).toMatchObject({
          pane: pane.id,
          last: "queued",
          value: "finished",
        });
        expect(
          await server.showFormatMonitors({ scope: "pane", target: pane.id }),
        ).toEqual([]);
      });
    },
    60_000,
  );
});

release.testControl(
  "records pane bytes and drops on a private client",
  async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const prepare = "stty -echo; printf 'ready\\n'; read -r key; ";
      const emit = "printf '\\377\\000Z'; read -r hold";
      const session = await server.newSession({
        name: "recording",
        shellCommand: prepare + emit,
      });
      const pane = session.activePane!;
      const before = performance.now() + 3000;
      // The control client can attach before the shell has disabled echo.
      /* eslint-disable no-await-in-loop -- Wait for echo setup. */
      while (!(await pane.capture()).includes("ready")) {
        if (performance.now() >= before)
          throw new Error("the raw output fixture did not become ready");
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      /* eslint-enable no-await-in-loop */
      const stream = server.watch({ target: session.id, outputBytes: true });
      try {
        await stream.ready();
        const records = rawOutputRecords(stream);
        const wanted = Buffer.from([255, 0, 90]);
        let received = Buffer.alloc(0);
        await pane.sendKeys("Enter", { enter: false });
        const timeout = setTimeout(() => void stream.close(), 3000);
        try {
          let matched = false;
          for await (const record of records) {
            if (record.kind === "output") {
              const bytes = Buffer.from(record.base64, "base64");
              received = Buffer.concat([received, bytes]);
              if (!received.includes(wanted)) continue;
              expect(record.paneId).toBe(pane.id);
              expect(record.sequence).toBeGreaterThan(0);
              matched = true;
              await stream.close();
            }
            if (record.kind === "end") expect(record.droppedBytes).toBe(0);
          }
          expect(matched).toBe(true);
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        await stream.close();
      }
    });
  },
  10_000,
);

release.testControl(
  "Ctrl-C releases the recorder with an unread output pipe",
  async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
        environment: fixture.controllerEnvironment,
      });
      const name = "blocked-recorder";
      const session = await server.newSession({
        name,
        shellCommand:
          String.raw`read -r line; head -c 1048576 /dev/zero | tr '\000' x; ` +
          String.raw`printf '\nfilled\n'; read -r hold`,
      });
      const pane = session.activePane!;
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./record-bytes.ts", import.meta.url)), name],
        {
          env: {
            ...process.env,
            ...fixture.controllerEnvironment,
            LIBTMUX_SOCKET_PATH: fixture.socketPath,
          },
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
      child.stdout.pause();
      const exited = once(child, "exit");
      const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
      try {
        const started = performance.now();
        const attached = async () => {
          const format = "#{client_flags}";
          const clients = await server.cmd("list-clients", ["-F", format]);
          return clients.some((flags) => flags.includes("pause-after"));
        };
        /* eslint-disable no-await-in-loop -- Wait for attachment and output. */
        while (!(await attached())) {
          if (performance.now() - started > 8_000) {
            throw new Error("recorder did not attach");
          }
          await delay(25);
        }
        await pane.sendKeys("emit", { literal: true });
        while (!(await pane.capture()).includes("filled")) {
          if (performance.now() - started > 12_000)
            throw new Error("fixture did not fill the output pipe");
          await delay(25);
        }
        /* eslint-enable no-await-in-loop */
        child.kill("SIGINT");
        expect(await exited).toEqual([0, null]);
        expect(await attached()).toBe(false);
        expect(await server.hasSession(name)).toBe(true);
      } finally {
        clearTimeout(deadline);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        await exited;
        child.stdout.destroy();
      }
    });
  },
  20_000,
);
