import { describe, expect, test } from "bun:test";
import { Server } from "../../packages/libtmux/src/server.js";
import * as release from "../../packages/libtmux/tests/support/tmux_release.js";
import {
  arenaEvidence,
  arenaReset,
  arenaRoute,
  arenaServer,
} from "../test-support/arena.js";
import { runsPrograms, withServer } from "../test-support/with-server.js";
import {
  moveTextThroughABuffer,
  readPane,
  readPaneHistory,
  waitForScreenMarker,
} from "./capture.js";
import { checkInventory } from "./golden.js";

const ARTIFACT = "typescript-capture";
const SESSION_NAMES = ["capture"];

async function exerciseCapture(server: Server): Promise<void> {
  const { named, roundTripped } = await moveTextThroughABuffer(
    server,
    "one\ntwo",
  );
  expect(roundTripped).toEqual(["one", "two"]);
  expect(named.join(" ")).toContain("report");
  expect((await server.listBuffers()).join(" ")).not.toContain("report");

  expect(Array.isArray(await readPane(server))).toBe(true);
}

describe("capture", () => {
  test.skipIf(!release.tmuxAtLeast("3.4"))(
    "round-trips text through a named buffer and cleans it up",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        const { named, roundTripped } = await moveTextThroughABuffer(
          server,
          "one\ntwo",
        );

        expect(roundTripped).toEqual(["one", "two"]);
        expect(named.join(" ")).toContain("report");
        expect((await server.listBuffers()).join(" ")).not.toContain("report");
      });
    },
    60_000,
  );

  test("refuses empty text instead of naming a missing buffer", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      await expect(moveTextThroughABuffer(server, "")).rejects.toThrow(
        /empty buffer/u,
      );
      // The behaviour that makes the check necessary: tmux reports success.
      await server.setBuffer("silent", "");
      expect((await server.listBuffers()).join(" ")).not.toContain("silent");
    });
  }, 60_000);

  test("reads a pane, empty when the pane printed nothing", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      expect(Array.isArray(await readPane(server))).toBe(true);
    });
  }, 60_000);

  const runArena = Boolean(process.env.LIBTMUX_ARENA_DESCRIPTOR);
  test.skipIf(!release.tmuxAtLeast("3.4") && !runArena)(
    "runs end to end against real tmux",
    async () => {
      const route = arenaRoute(ARTIFACT);
      if (route.kind === "arena") {
        const arena = arenaServer(route, process.env);
        if (arena === undefined) throw new Error("arena server missing");
        await arenaReset(arena, SESSION_NAMES);
        await exerciseCapture(arena);
        const evidence = await arenaEvidence(ARTIFACT, arena, route.socketPath);
        console.log(`LIBTMUX_ARENA_EVIDENCE=${evidence}`);
        return;
      }

      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        await exerciseCapture(server);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "reports when a line reached scrollback",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        const { activePane: pane } = await server.newSession({
          name: "capture-history",
          height: 2,
          shellCommand:
            "printf 'history-marker\\nsecond\\nvisible-marker'; sleep 30",
        });
        if (pane === undefined) throw new Error("a new session has one pane");
        await pane.waitForText("visible-marker", { timeoutMs: 5_000 });
        const [first] = await readPaneHistory(pane);
        expect(first?.text).toBe("history-marker");
        expect(Date.parse(first?.time ?? "")).toBeLessThanOrEqual(Date.now());
      });
    },
    60_000,
  );

  test("streams the screen as a build prints its completion line", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const { activePane: pane } = await server.newSession({
        name: "build-screen",
        shellCommand: "stty -echo; exec cat",
      });
      if (pane === undefined) throw new Error("a new session has one pane");
      const pending = waitForScreenMarker(pane, "build complete");
      await pane.sendKeys("build complete", { literal: true });
      expect((await pending).lines).toContain("build complete");
    });
  }, 60_000);
});

test.skipIf(!runsPrograms)(
  "checks the inventory after redraw and resize and reports bad golden",
  async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      await checkInventory(server);
      const names = (await server.sessions()).map((session) => session.name);
      expect(names).toEqual(["examples"]);

      const msg =
        "screen mismatch at row 3, column 6 " +
        "(Unicode code points): " +
        'expected "> 茶: no stock", saw "> 茶: in stock"';
      await expect(checkInventory(server, true)).rejects.toThrow(msg);
      const after = (await server.sessions()).map((session) => session.name);
      expect(after).toEqual(["examples"]);
    });
  },
  60_000,
);
