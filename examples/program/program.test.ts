import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LibTmuxError,
  VersionTooLowError,
} from "../../packages/libtmux/src/errors.js";
import { Server } from "../../packages/libtmux/src/server.js";
import { runsPrograms, withServer } from "../test-support/with-server.js";
import {
  followOutput,
  listFiles,
  prependLine,
  readAfterExit,
  readJson,
  runBeside,
  runIfSupported,
  runUnlessCancelled,
  sortLines,
  startService,
} from "./program.js";

describe("program", () => {
  test("lists a directory from the program's own output", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const directory = await mkdtemp(join(tmpdir(), "ltx-example-program-"));
      try {
        if (!runsPrograms) {
          await expect(listFiles(server, directory)).rejects.toBeInstanceOf(
            VersionTooLowError,
          );
          return;
        }
        await writeFile(join(directory, "b"), "");
        await writeFile(join(directory, "a"), "");
        expect(await listFiles(server, directory)).toEqual(["a", "b"]);
      } finally {
        await rm(directory, { force: true, recursive: true });
      }
    });
  }, 60_000);

  test.skipIf(!runsPrograms || Bun.which("vim") === null)(
    "drives vim with keys and waits for it to quit",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const directory = await mkdtemp(join(tmpdir(), "ltx-example-program-"));
        try {
          const file = join(directory, "notes.txt");
          await writeFile(file, "second\n");
          expect(await prependLine(server, file, "first")).toBe(0);
          expect(await readFile(file, "utf8")).toBe("first\nsecond\n");
        } finally {
          await rm(directory, { force: true, recursive: true });
        }
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "follows every byte a program writes",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        let text = "";
        const exitCode = await followOutput(
          server,
          ["sh", "-c", "seq 1 3; exit 4"],
          (chunk) => {
            text += chunk;
          },
        );
        expect(text).toBe("1\r\n2\r\n3\r\n");
        expect(exitCode).toBe(4);
        await expect(
          followOutput(server, ["seq", "1", "300000"], () => undefined),
        ).rejects.toBeInstanceOf(LibTmuxError);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "reads a spawned program's screen after it ends",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        expect(
          await readAfterExit(server, ["sh", "-c", "echo one; echo two"]),
        ).toBe("one\ntwo");
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "sorts lines given as the program's stdin",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        expect(await sortLines(server, "pear\napple\n")).toEqual([
          "apple",
          "pear",
        ]);
        expect(await sortLines(server, "")).toEqual([]);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "leaves a program's output beside a pane, which keeps its focus",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const pane = (await server.panes()).toArray()[0];
        if (pane === undefined) throw new Error("the fixture has a pane");
        expect(await runBeside(server, pane, ["echo", "built"])).toBe(true);
        const beside = (await server.panes())
          .toArray()
          .find((each) => each.id !== pane.id);
        expect(
          (await beside?.capture())?.filter((line) => line !== ""),
        ).toEqual(["built"]);
        expect(
          (await server.cmd("display-message", ["-p", "#{pane_id}"]))[0],
        ).toBe(pane.id);
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "parses stdout while stderr stays apart",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const talking = ["sh", "-c", `echo warming up >&2; echo '{"ok":true}'`];
        expect(await readJson(server, talking)).toEqual({ ok: true });
        await expect(
          readJson(server, ["sh", "-c", "echo no config >&2; exit 2"]),
        ).rejects.toThrow("exit 2: no config");
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "cancels a run and says how far it got",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        expect(
          await runUnlessCancelled(
            server,
            ["sleep", "30"],
            AbortSignal.abort(),
          ),
        ).toEqual({
          cancelled: "not_started",
        });
        const sessionsBefore = (await server.sessions()).length;
        expect(
          await runUnlessCancelled(
            server,
            ["sleep", "30"],
            AbortSignal.timeout(2000),
          ),
        ).toEqual({
          cancelled: "written",
        });
        expect((await server.sessions()).length).toBe(sessionsBefore);
        const finished = await runUnlessCancelled(
          server,
          ["true"],
          new AbortController().signal,
        );
        expect(finished).toMatchObject({ success: true });
      });
    },
    60_000,
  );

  test.skipIf(!runsPrograms)(
    "starts a service and returns once it is ready",
    async () => {
      await withServer(async (fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const service = await startService(
          server,
          ["sh", "-c", "echo booting; sleep 0.3; echo listening; sleep 60"],
          "listening",
        );
        expect(await server.hasSession(service.sessionName)).toBe(true);
        await service.kill();
        expect(await server.hasSession(service.sessionName)).toBe(false);
        await expect(
          startService(server, ["echo", "nope"], "listening"),
        ).rejects.toThrow(/before printing/u);
      });
    },
    60_000,
  );

  test("checks the shared capability IDs before running a program", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const result = await runIfSupported(server, [
        "sh",
        "-c",
        "sleep 0.1; echo ready; exit 0",
      ]);
      if (!runsPrograms) {
        expect(result).toBeNull();
        return;
      }
      expect(result).toMatchObject({
        exitCode: 0,
        lostEnd: false,
        lostStart: false,
        output: "ready",
        success: true,
      });
    });
  }, 60_000);
});
