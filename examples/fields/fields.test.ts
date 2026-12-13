import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  enterSandbox,
  runWithCleanup,
  SANDBOX_ENV,
} from "../../packages/libtmux/src/_internal/test/testkit.js";
import { Server } from "../../packages/libtmux/src/server.js";
import * as proxy from "../../packages/libtmux/tests/support/fake_tmux.js";
import { withServer } from "../test-support/with-server.js";
import { reportPanes } from "./fields.js";
import { observePaneOutput } from "./observe-output.js";

describe("fields", () => {
  test("observes a partial line or reports missing formats", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const report = await observePaneOutput(server);

      if (await server.versionAtLeast("3.8")) {
        expect(report.supported).toBe(true);
        if (!report.supported) {
          throw new Error("expected tmux 3.8 observation fields");
        }
        expect(report.outputGeneration).toBeGreaterThan(
          report.previousOutputGeneration!,
        );
        expect(report.lastOutputTime).toBeInstanceOf(Date);
        expect(report).toMatchObject({
          historyAdded: 0,
          historyCollected: 0,
          modalFlag: false,
          modalPane: null,
        });
      } else {
        expect(report).toEqual({
          supported: false,
          version: (await server.version()).raw,
          since: "3.8",
        });
      }
    });
  }, 60_000);

  test("the output example stops tmux after a failed read", async () => {
    const tmux = Bun.which("tmux");
    if (tmux === null) throw new Error("tmux is required to run the example");
    const env = { ...process.env };
    // Own this sandbox so its release detects and stops a leaked server.
    delete env[SANDBOX_ENV];
    const sandbox = await enterSandbox(env);
    await runWithCleanup(async () => {
      await proxy.writeTmuxProxy(join(sandbox.root, "tmux"), {
        tmux,
        rules: [
          { when: "(?:^| )list-sessions$", exit: 1, stderr: "read refused" },
        ],
      });
      const source = fileURLToPath(
        new URL("./observe-output.ts", import.meta.url),
      );
      const child = await Bun.$`${process.execPath} ${source}`
        .env({
          ...env,
          PATH: `${sandbox.root}:${env["PATH"] ?? ""}`,
          TMPDIR: sandbox.root,
        })
        .quiet()
        .nothrow();
      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.text()).toContain("supported:");
    }, sandbox.release);
  }, 60_000);

  test("reads decoded values against real tmux", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const report = await reportPanes(server);

      // Values tmux sent as text, used as the types they stand for.
      expect(report.activeCount).toBe(2);
      expect(report.area).toBeGreaterThan(0);
      expect(
        report.pids.every((pid) => Number.isSafeInteger(pid) && pid > 0),
      ).toBe(true);
      expect(report.pids.length).toBeGreaterThan(0);
      expect(report.sessionAgeMs).toBeGreaterThanOrEqual(0);
      expect(report.sessionAgeMs).toBeLessThan(60_000);
    });
  }, 60_000);
});
