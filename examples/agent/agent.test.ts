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
import { buildAndSettle, runAndWait, runMarked, waitForExit } from "./agent.js";

const ARTIFACT = "typescript-agent";
const SESSION_NAMES = ["agent", "settling"];

async function exerciseAgent(server: Server): Promise<void> {
  const seen = await runAndWait(server, "printf 'agent-done\\n'", "agent-done");
  expect(seen).toContain("agent-done");

  const count = await buildAndSettle(server, ["build", "test"]);
  expect(count).toBeGreaterThanOrEqual(3);
}

describe("agent", () => {
  release.testControl(
    "the agent example acts and waits on one connection",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        const seen = await runAndWait(
          server,
          "printf 'agent-done\\n'",
          "agent-done",
        );

        expect(seen).toContain("agent-done");
      });
    },
    60_000,
  );

  release.testControl(
    "the settling example waits for the shape it built",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        const count = await buildAndSettle(server, ["build", "test"]);

        expect(count).toBeGreaterThanOrEqual(3);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms || Bun.which("bash") === null)(
    "reads a command's status from a shell's OSC 133 marks",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        // Marks each command's end with its status from the second prompt on,
        // so a command sent before bash is ready is still the first end.
        const mark = String.raw`\033]133;D;%s\007`;
        const hook = `s=$?; [ -n "$r" ] && printf "${mark}" "$s"; r=1`;
        const shell = `env PROMPT_COMMAND='${hook}' bash --norc --noprofile -i`;
        const session = await server.newSession({
          name: "marked",
          shellCommand: shell,
        });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("a new session has a pane");
        expect(await runMarked(pane, "(exit 4)")).toBe(false);
        expect(await runMarked(pane, "true")).toBe(true);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "waits for a pane's program to exit and keeps the status",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const session = await server.newSession({
          name: "build",
          shellCommand: "sleep 1; exit 7",
        });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("a new session has a pane");
        expect(await waitForExit(pane)).toBe(7);
      });
    },
    60_000,
  );

  const runArena = Boolean(process.env.LIBTMUX_ARENA_DESCRIPTOR);
  test.skipIf(!release.controlSupported && !runArena)(
    "runs end to end against real tmux",
    async () => {
      const route = arenaRoute(ARTIFACT);
      if (route.kind === "arena") {
        const arena = arenaServer(route, process.env);
        if (arena === undefined) throw new Error("arena server missing");
        await arenaReset(arena, SESSION_NAMES);
        await exerciseAgent(arena);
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

        await exerciseAgent(server);
      });
    },
    60_000,
  );
});
