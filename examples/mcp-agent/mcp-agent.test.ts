import { describe, expect, test } from "bun:test";
// oxfmt-ignore
import {
  runWithCleanup,
} from "../../packages/libtmux/src/_internal/test/testkit.js";
import { Server } from "../../packages/libtmux/src/server.js";
import { runsPrograms, withServer } from "../test-support/with-server.js";
import {
  buildWorkspace as buildMcpWorkspace,
  connectAgent,
  followProgram,
  runAndCheck,
  runWithInput,
  waitFor,
  waitForExit,
  watch as watchPane,
} from "./mcp-agent.js";

describe("mcp-agent", () => {
  test("names the tool and missing pane on a failed wait", async () => {
    await withServer(async (fixture) => {
      const client = await connectAgent(
        new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        }),
      );
      await runWithCleanup(
        async () => {
          await expect(
            waitFor(client, "%999999", "never", 200),
          ).rejects.toThrow(/wait_for_text.*No pane %999999/u);
        },
        () => client.close(),
      );
    });
  });

  test("reports a command's output and its status", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const client = await connectAgent(server);
      await runWithCleanup(
        async () => {
          const [paneId = ""] = await buildMcpWorkspace(client, "mcp-example", [
            "shell",
          ]);

          // The echo trap: the text waited for is also in the command sent.
          const ran = await runAndCheck(client, paneId, "echo hello");
          expect(ran.outcome).toBe("completed");
          expect(ran.exitStatus).toBe(0);
          expect(ran.output).toBe("hello");

          // A wait that misses is still an answer, not an empty hand.
          const missed = await waitFor(
            client,
            paneId,
            "never-printed-here",
            1_500,
          );
          expect(missed.outcome).toBe("timed_out");
          expect(missed.screen).toContain("hello");

          const failed = await runAndCheck(client, paneId, "exit 3");
          expect(failed.exitStatus).toBe(3);

          // A cursor can deliver the shell prompt before the command output.
          const next = await watchPane(client, paneId);
          await runAndCheck(client, paneId, "printf '%s%s\\n' de lta");
          const deadline = performance.now() + 5_000;
          let remaining = 5_000;
          let text = "";
          while (remaining > 0) {
            // eslint-disable-next-line no-await-in-loop -- advance the cursor.
            const chunk = await next(remaining);
            text += chunk.text;
            if (text.includes("delta") || chunk.cursor === null) break;
            remaining = Math.ceil(deadline - performance.now());
          }
          expect(text).toContain("delta");
        },
        () => client.close(),
      );
    });
  }, 90_000);

  test.skipIf(!runsPrograms)(
    "follows programs across calls and waits on a pane",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const client = await connectAgent(server);
        await runWithCleanup(
          async () => {
            const followed = await followProgram(client, [
              "sh",
              "-c",
              "echo building; sleep 1; echo built; exit 3",
            ]);
            expect(followed).toEqual({
              exitStatus: 3,
              outcome: "completed",
              outputComplete: true,
              text: "building\nbuilt\n",
            });

            expect(
              (await runWithInput(client, ["sort"], "pear\napple\n")).output,
            ).toBe("apple\npear");

            const [paneId = ""] = await server.cmd("new-session", [
              "-d",
              "-P",
              "-F",
              "#{pane_id}",
              "-s",
              "theirs",
              "sleep 1; exit 6",
            ]);
            expect(await waitForExit(client, paneId)).toMatchObject({
              exitStatus: 6,
              outcome: "completed",
            });
          },
          () => client.close(),
        );
      });
    },
    60_000,
  );
});
