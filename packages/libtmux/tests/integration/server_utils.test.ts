import { describe, expect, test } from "bun:test";
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { TmuxCommandError, VersionTooLowError } from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { waitForPathPresent, waitForProcessExit } from "../support/converge.js";
import { testControl, tmuxAtLeast } from "../support/tmux_release.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(
  body: (fixture: TestServer, parent: string) => Promise<void>,
): Promise<void> {
  const parent = await makeTestDirectory("ltx-srvutil-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "util" });
        await runWithCleanup(
          () => body(fixture, parent),
          () => fixture.dispose(),
        );
      },
      async () => {
        if (published === undefined) await reapOwnedRunRoot(runRoot);
        done = true;
      },
    );
  } finally {
    if (done) await rm(parent, { force: true, recursive: true });
  }
}

describe("server utilities", () => {
  test("can start a replacement immediately after Server.kill resolves", async () => {
    await withServer(async (fixture, parent) => {
      const ready = join(parent, "job-ready");
      const options = {
        configFile: "/dev/null",
        environment: { ...fixture.controllerEnvironment, LTX_KILL_READY: ready },
        socketPath: join(parent, "restart.sock"),
        tmuxBin: fixture.tmuxExecutable,
      };
      const server = new Server(options);
      const replacement = new Server(options);
      await server.newSession({ name: "original" });

      // A foreground tmux job keeps the daemon listening after kill-server replies.
      const job = server
        .ifShell(': > "$LTX_KILL_READY"; sleep 1', "display-message -p ready")
        .catch(() => undefined);
      await runWithCleanup(
        async () => {
          await waitForPathPresent(ready, 5000);
          await server.kill();
          const session = await replacement.newSession({ name: "replacement" });
          expect(session.name).toBe("replacement");
        },
        async () => {
          await job;
          if (await replacement.isAlive()) await replacement.kill();
        },
      );
    });
  }, 40_000);

  test("a private scope waits for a daemon already shutting down", async () => {
    const directory = await makeTestDirectory("ltx-private-stop-");
    let socket = "";
    await runWithCleanup(
      async () => {
        await Server.withPrivate(async (server) => {
          socket = server.socketPath!;
          await server.newSession({ name: "work", shellCommand: "cat" });
          await server.setEnvironment("LTX_JOB", directory);
          // A foreground job keeps the listener open after kill-server answers.
          const job = server
            .ifShell(
              ': > "$LTX_JOB/ready"; sleep 1; : > "$LTX_JOB/done"',
              "display-message -p done",
            )
            .catch(() => undefined);
          await runWithCleanup(
            async () => {
              await waitForPathPresent(join(directory, "ready"), 5000);
              await server.cmd("kill-server");
            },
            async () => {
              await job;
            },
          );
        });
        expect(await readFile(join(directory, "done"), "utf8")).toBe("");
        await expect(stat(dirname(socket))).rejects.toMatchObject({ code: "ENOENT" });
      },
      () => rm(directory, { force: true, recursive: true }),
    );
  }, 40_000);

  test("answers has-session without treating absence as failure", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      expect(await server.hasSession(fixture.sessionName)).toBe(true);
      expect(await server.hasSession("definitely-absent")).toBe(false);

      await server.newSession({ name: "prefix-long" });
      expect(await server.hasSession("prefix")).toBe(false);

      // "." is a target separator with no `-t` spelling that is both exact
      // and correct, so hasSession lists sessions and compares directly --
      // verified here against a session actually named with one. tmux keeps
      // the name verbatim only from 3.7a on (earlier releases rewrite the
      // delimiter, and 3.7 itself refuses the name), so that is the one era
      // this can be exercised. newSession refuses such a name before tmux
      // ever sees it, so this spawns tmux directly instead.
      if (await server.versionAtLeast("3.7a")) {
        await fixture.executeText(["new-session", "-d", "-s", "my.proj"]);
        expect(await server.hasSession("my.proj")).toBe(true);
      }
    });
  }, 40_000);

  test("round-trips a named paste buffer and deletes it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      await server.setBuffer("greeting", "hello buffer");
      expect(await server.showBuffer("greeting")).toEqual(["hello buffer"]);
      expect(await server.listBuffers()).toContain("greeting");

      if (tmuxAtLeast("3.4")) {
        await server.deleteBuffer("greeting");
        expect(await server.listBuffers()).not.toContain("greeting");
      } else {
        // Earlier releases can delete an unrelated buffer; see optional_features.
        await expect(server.deleteBuffer("greeting")).rejects.toBeInstanceOf(VersionTooLowError);
        expect(await server.listBuffers()).toContain("greeting");
      }
    });
  }, 40_000);

  test("keeps byte reads independent and reports a missing buffer", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const bytes = new Uint8Array([0x61, 0x00, 0xc3, 0x28, 0x80, 0xff, 13, 10, 10]);
      await server.loadBuffer("binary", bytes);
      const read = await server.showBufferBytes("binary");
      expect(read).toEqual(bytes);
      read[0] = 0;
      expect(await server.showBufferBytes("binary")).toEqual(bytes);
      await expect(server.showBufferBytes("absent")).rejects.toMatchObject({
        args: ["show-buffer", "-b", "absent"],
        exitCode: 1,
        stderr: [expect.stringContaining("no buffer absent")],
      });
    });
  }, 40_000);

  test("keeps a dash-prefixed buffer payload literal", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // `-a` is set-buffer's own append flag; without the guard this data
      // would be refused as one instead of stored as the buffer's contents.
      await server.setBuffer("dashed", "-a");

      expect(await server.showBuffer("dashed")).toEqual(["-a"]);
    });
  }, 40_000);

  test("guards a save-buffer path starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      await server.setBuffer("savedash", "payload");

      // Neither `-n` nor any other save-buffer flag matches this whole
      // token; which error tmux gives is what proves the path arrived
      // whole: refused as an unrecognized flag without the guard, "no such
      // file" with it, once the path itself is what tmux tried to open.
      const failure = await server
        .saveBuffer("savedash", "-nonexistent-ltx-dir/out")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);

      expect(failure).toBeInstanceOf(TmuxCommandError);
      expect((failure as TmuxCommandError).stderrIncludes("-nonexistent-ltx-dir")).toBe(true);
    });
  }, 40_000);

  test("saves a buffer to a file only its owner can read, and keeps an existing file's mode", async () => {
    // tmux creates a missing file under the umask of whichever process opens
    // it, so the usual 022 is what makes a saved buffer world-readable.
    const previous = process.umask(0o022);
    try {
      await withServer(async (fixture, parent) => {
        const server = serverFor(fixture);
        const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;
        await server.setBuffer("saved", "payload");

        const fresh = join(parent, "fresh.txt");
        await server.saveBuffer("saved", fresh);
        expect(await readFile(fresh, "utf8")).toBe("payload");
        expect(await mode(fresh)).toBe(0o600);

        const appended = join(parent, "appended.txt");
        await server.saveBuffer("saved", appended, { append: true });
        expect(await mode(appended)).toBe(0o600);

        // `#` is tmux's format escape; the file is created where the caller said.
        const hashed = join(parent, "name#S.txt");
        await server.saveBuffer("saved", hashed);
        expect(await readFile(hashed, "utf8")).toBe("payload");
        expect(await mode(hashed)).toBe(0o600);

        const existing = join(parent, "existing.txt");
        await writeFile(existing, "old");
        await chmod(existing, 0o644);
        await server.saveBuffer("saved", existing);
        expect(await readFile(existing, "utf8")).toBe("payload");
        expect(await mode(existing)).toBe(0o644);

        // A save tmux refuses leaves no file behind.
        const refused = join(parent, "refused.txt");
        await expect(server.saveBuffer("no-such-buffer", refused)).rejects.toBeInstanceOf(
          TmuxCommandError,
        );
        await expect(stat(refused)).rejects.toMatchObject({ code: "ENOENT" });
      });
    } finally {
      process.umask(previous);
    }
  }, 40_000);

  test("lists tmux commands", async () => {
    await withServer(async (fixture) => {
      const commands = await serverFor(fixture).listCommands();

      expect(commands).toContain("new-session");
      expect(commands).toContain("list-panes");
    });
  }, 40_000);

  test("sources a config file that changes a server option", async () => {
    await withServer(async (fixture, parent) => {
      const server = serverFor(fixture);
      const config = join(parent, "extra.conf");
      await writeFile(config, "set-option -s history-file /tmp/ltx-sourced\n");

      await server.sourceFile(config);

      expect((await server.showOptions()).get("history-file")).toBe("/tmp/ltx-sourced");
    });
  }, 40_000);

  test("guards a source-file path starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // Reaching tmux's own "no such file" reader, rather than being
      // refused as an unrecognized flag, is what proves the path arrived
      // whole.
      const failure = await server
        .sourceFile("-nonexistent-ltx-source")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);

      expect(failure).toBeInstanceOf(TmuxCommandError);
      expect((failure as TmuxCommandError).stderrIncludes("-nonexistent-ltx-source")).toBe(true);
    });
  }, 40_000);

  test("renames a session and selects windows relatively", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      await session.newWindow({ name: "second" });

      await session.rename("renamed");
      expect((await server.snapshot()).sessions.count({ name: "renamed" })).toBe(1);

      await session.selectWindow("next");
      await session.selectWindow("previous");
      await session.selectWindow("last");

      // Relative selection is accepted and leaves exactly one active window.
      const active = (await server.snapshot()).windows.filter((window) => window.active === true);
      expect(active.length).toBe(1);
    });
  }, 40_000);

  test("guards a session name starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();

      // rename-session takes no flag besides `-t`; without the guard this
      // name would be refused as an unrecognized one instead of applied.
      await session.rename("-dashed-name");

      expect((await server.snapshot()).sessions.count({ name: "-dashed-name" })).toBe(1);
    });
  }, 40_000);

  test("reports a reachable server as alive and a missing one as not", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      expect(await server.isAlive()).toBe(true);
      await expect(server.checkAlive()).resolves.toBeUndefined();
      await expect(server.raiseIfDead()).resolves.toBeUndefined();

      const absent = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: `${fixture.socketPath}-absent`,
        tmuxBin: fixture.tmuxExecutable,
      });

      // A socket that was never created is a negative answer, not a failure.
      expect(await absent.isAlive()).toBe(false);
      await expect(absent.checkAlive()).rejects.toThrow(/list-sessions failed/);
      await expect(absent.raiseIfDead()).rejects.toThrow(/list-sessions failed/);
    });
  }, 40_000);

  test("terminates the exact server it drives", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      await server.kill();
      await waitForProcessExit(fixture.daemonIdentity.pid);

      expect(await server.isAlive()).toBe(false);
    });
  }, 40_000);

  test("raises from collection accessors when the server is unreachable", async () => {
    await withServer(async (fixture) => {
      const absent = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: `${fixture.socketPath}-gone`,
        tmuxBin: fixture.tmuxExecutable,
      });

      // Python answers an empty list here. This port raises instead, so an
      // unreachable server can never be mistaken for an empty one, and
      // isAlive() is the way to ask without raising.
      await expect(absent.sessions()).rejects.toThrow();
      expect(await absent.isAlive()).toBe(false);
      expect(await serverFor(fixture).isAlive()).toBe(true);
    });
  }, 40_000);

  test("answers false rather than raising when tmux itself is missing", async () => {
    await withServer(async (fixture) => {
      const noBinary = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: "/nonexistent/tmux",
      });

      expect(await noBinary.isAlive()).toBe(false);
    });
  }, 40_000);

  test("says what it could not run, and why, when tmux is missing", async () => {
    const server = new Server({ tmuxBin: "/nonexistent/tmux" });

    // The first error a new user meets. Naming the path and the errno is the
    // difference between a five-second fix and a bug report.
    await expect(server.snapshot()).rejects.toThrow(
      /could not run \/nonexistent\/tmux \(ENOENT\)/u,
    );
  }, 30_000);

  test("reports an unreachable server in tmux's own words", async () => {
    const server = new Server({ socketPath: "/tmp/libtmux-absent-socket" });

    await expect(server.snapshot()).rejects.toThrow(/cannot reach tmux: error connecting/u);
  }, 30_000);

  test("runs a tmux command this package does not model", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // tmux has far more commands than this package types. list-keys is one
      // of them, and without an escape hatch a caller would have to rebuild the
      // socket, environment, and error handling to reach it.
      const keys = await server.cmd("list-keys", ["-T", "copy-mode"]);

      expect(keys.length).toBeGreaterThan(0);
    });
  }, 30_000);

  test("addresses a command at the handle that ran it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const pane = snapshot.panes.one();
      const window = snapshot.windows.one();

      // The handle supplies its own id, so no target has to be written out.
      expect(await pane.cmd("display-message", ["-p", "#{pane_id}"])).toEqual([pane.id]);
      expect(await window.cmd("display-message", ["-p", "#{window_id}"])).toEqual([window.id]);

      // And a command that takes no target can say so.
      const version = await server.cmd("display-message", ["-p", "#{version}"], { target: null });
      expect(version[0]).not.toBe("");
    });
  }, 30_000);

  test("reports a command tmux rejects like any other failure", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      await expect(server.cmd("no-such-command")).rejects.toThrow(/unknown command/u);
      expect(() => server.cmd("")).toThrow(TypeError);
    });
  }, 30_000);

  test("reports the version of the tmux it is actually driving", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      const version = await server.version();

      // The same string tmux prints for itself, so a build that reports a
      // suffix or `master` is not flattened away by the parsed fields.
      const reported = await server.cmd("display-message", ["-p", "#{version}"], { target: null });
      expect(reported[0]).toBeDefined();
      expect(version.raw).toBe(reported[0]!);
      expect(version.major).toBeGreaterThanOrEqual(3);
    });
  }, 30_000);

  test("compares against a minimum written the way tmux writes it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // 3.3a is this package's floor, so every supported build clears it.
      expect(await server.versionAtLeast("3.3a")).toBe(true);
      expect(await server.versionAtLeast("99.0")).toBe(false);
    });
  }, 30_000);

  test("loads a buffer too large to pass as an argument", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // Comfortably past any platform's argument limit, which is the whole
      // reason this reads from stdin instead.
      const data = "x".repeat(4_000_000);

      await server.loadBuffer("bulk", data);

      // tmux's own byte count, so the whole payload is accounted for rather
      // than merely a buffer existing under the name.
      const sizes = await server.cmd("list-buffers", ["-F", "#{buffer_name}=#{buffer_size}"]);
      expect(sizes).toContain(`bulk=${String(data.length)}`);
    });
  }, 30_000);

  test("loads bytes a command line could not carry", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      // A NUL terminates a C string, so this cannot survive as an argument.
      const data = new Uint8Array([104, 105, 0, 98, 121, 101]);

      await server.loadBuffer("binary", data);

      expect(await server.listBuffers()).toContainEqual(expect.stringContaining("binary"));
    });
  }, 30_000);

  testControl(
    "keeps a paste buffer's final blank line",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        await server.loadBuffer("trailing-lines", "one\n\n");

        expect(await server.showBuffer("trailing-lines")).toEqual(["one", ""]);
      });
    },
    30_000,
  );

  const exactBufferCases: readonly {
    readonly name: string;
    readonly data: Uint8Array;
  }[] = [
    { data: new Uint8Array([0x61, 0x00, 0x62]), name: "NUL" },
    { data: new Uint8Array([0xc3, 0x28, 0x80, 0xff]), name: "invalid UTF-8" },
    { data: new TextEncoder().encode("left\r\nright\r\n"), name: "CRLF" },
    { data: new TextEncoder().encode("one\n\n"), name: "trailing LF pair" },
    { data: new TextEncoder().encode("last line"), name: "no trailing LF" },
  ];

  for (const { data, name } of exactBufferCases) {
    testControl(
      `reads exact paste-buffer bytes with ${name}`,
      async () => {
        await withServer(async (fixture) => {
          const server = serverFor(fixture);
          const buffer = `exact-${name.replaceAll(" ", "-")}`;
          await server.loadBuffer(buffer, data);
          await using live = await server.connect();

          await expect(
            Promise.all([server.showBufferBytes(buffer), live.showBufferBytes(buffer)]),
          ).resolves.toEqual([data, data]);
        });
      },
      40_000,
    );
  }
});
