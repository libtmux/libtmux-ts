import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "../../packages/libtmux/src/server.js";
import {
  arenaEvidence,
  arenaReset,
  arenaRoute,
  arenaServer,
} from "../test-support/arena.js";
import { withServer } from "../test-support/with-server.js";
import { quickstart } from "./quickstart.js";

const ARTIFACT = "typescript-quickstart";
const SESSION_NAMES = ["quickstart"];

async function exerciseQuickstart(server: Server): Promise<void> {
  const snapshot = await quickstart(server);

  expect(snapshot.sessions.count({ name: "quickstart" })).toBe(1);
  expect(snapshot.windows.count({ name: "editor" })).toBe(1);
  expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
}

describe("quickstart", () => {
  test("runs quickstart on an arena and records evidence", async () => {
    await withServer(async (fixture) => {
      const challenge = "quickstart-arena";
      const route = arenaRoute(ARTIFACT, {
        ...fixture.controllerEnvironment,
        LIBTMUX_ARENA_DESCRIPTOR: "arena",
        LIBTMUX_ARENA_ARTIFACT: ARTIFACT,
        LIBTMUX_SOCKET_PATH: fixture.socketPath,
        LIBTMUX_TMUX_BIN: fixture.tmuxExecutable,
      });
      const server = arenaServer(route, fixture.controllerEnvironment);

      expect(route).toEqual({
        kind: "arena",
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      if (server === undefined) throw new Error("arena server missing");
      expect(server.socketPath).toBe(fixture.socketPath);
      expect(server.tmuxBin).toBe(fixture.tmuxExecutable);
      await server.setGlobalOption(
        "session",
        "@libtmux_arena_challenge",
        challenge,
      );
      await arenaReset(server, SESSION_NAMES);
      await exerciseQuickstart(server);

      const evidence = JSON.parse(
        await arenaEvidence(ARTIFACT, server, fixture.socketPath),
      ) as {
        artifact: string;
        challenge: string;
        schema: number;
        server_pid: number;
        socket_path: string;
      };
      expect(evidence).toEqual({
        artifact: ARTIFACT,
        challenge,
        schema: 1,
        server_pid: fixture.daemonIdentity.pid,
        socket_path: fixture.socketPath,
      });
      expect(await server.isAlive()).toBe(true);

      await arenaReset(server, SESSION_NAMES);
      await exerciseQuickstart(server);
    });
  }, 60_000);

  test("runs directly and removes its private socket directory", async () => {
    const directory = await mkdtemp(join(tmpdir(), "ltx-quickstart-test-"));
    try {
      const source = fileURLToPath(new URL("./quickstart.ts", import.meta.url));
      const child = await Bun.$`${process.execPath} ${source}`
        .env({ ...process.env, TMPDIR: directory })
        .quiet()
        .nothrow();

      expect(child.exitCode, child.stderr.toString()).toBe(0);
      expect(child.text().trim()).toBe("editor build");
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 30_000);

  test("runs end to end against real tmux", async () => {
    const route = arenaRoute(ARTIFACT);
    if (route.kind === "arena") {
      const arena = arenaServer(route, process.env);
      if (arena === undefined) throw new Error("arena server missing");
      await arenaReset(arena, SESSION_NAMES);
      await exerciseQuickstart(arena);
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

      await exerciseQuickstart(server);
    });
  }, 60_000);
});
