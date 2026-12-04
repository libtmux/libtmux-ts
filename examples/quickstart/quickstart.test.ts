import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "../../packages/libtmux/src/server.js";
import { withServer } from "../test-support/with-server.js";
import { quickstart } from "./quickstart.js";

describe("quickstart", () => {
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
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      const snapshot = await quickstart(server);

      expect(snapshot.sessions.count({ name: "quickstart" })).toBe(1);
      expect(snapshot.windows.count({ name: "editor" })).toBe(1);
      expect(snapshot.panes.count({ window: { is: { name: "editor" } } })).toBe(2);
    });
  }, 60_000);
});
