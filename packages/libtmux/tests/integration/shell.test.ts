import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { safeInteger } from "../../src/common.js";
import {
  LibTmuxError,
  TmuxCommandError,
  TmuxTransportError,
  VersionTooLowError,
} from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { Session } from "../../src/session.js";
import {
  type FramedCommandDriver,
  type FramedResult,
  runFramedShellCommand,
} from "../../src/shell-command.js";
import { testControl, tmuxAtLeast } from "../support/tmux_release.js";

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-shell-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "shell" });
        await runWithCleanup(
          () => body(fixture),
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

/** `runShell` returns output from tmux 3.5; earlier releases refuse it, which the first test below checks. */
const testCaptured = tmuxAtLeast("3.5") ? test : test.skip;
const testNativeWait = tmuxAtLeast("3.8") ? test : test.skip;
const testStaging = tmuxAtLeast("3.4") ? test : test.skip;
const hasFish = spawnSync("sh", ["-c", "command -v fish"], { stdio: "ignore" }).status === 0;
const testFish = hasFish ? test : test.skip;

function recordStaging(
  server: Server,
  paths: string[],
): NonNullable<FramedCommandDriver["buffers"]> {
  return {
    deleteBuffer: server.deleteBuffer.bind(server),
    loadBuffer: server.loadBuffer.bind(server),
    async saveBuffer(name, path, options) {
      await server.saveBuffer(name, path, options);
      paths.push(path);
    },
    versionAtLeast: server.versionAtLeast.bind(server),
  };
}

describe("shell execution and pane movement", () => {
  test("runs a framed command in the pane's existing shell", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        name: "framed",
        shellCommand: "exec /bin/sh -i",
      });
      const pane = session.activePane;
      if (pane === undefined) throw new Error("the session has no pane");
      await pane.sendKeys("LTX_FRAME_VALUE=kept_in_the_shell", { literal: true });
      const result = await pane.runCommand("printf '%s' \"$LTX_FRAME_VALUE\"; exit 7", {
        timeoutMs: 5000,
      });
      expect(result).toMatchObject({
        exitStatus: 7,
        foreignOutputSuspected: false,
        outcome: "completed",
        output: "kept_in_the_shell",
      });
    });
  }, 30_000);

  testStaging(
    "keeps a queued frame available through caller cancellation",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const directory = await makeTestDirectory("ltx-queued-frame-");
        const release = join(directory, "release");
        const ran = join(directory, "ran");
        const paths: string[] = [];
        const waiting = Promise.withResolvers<void>();
        const controller = new AbortController();
        let session: Session | undefined;
        let result: FramedResult | undefined;
        try {
          session = await server.newSession({
            environment: { LTX_FRAME_RAN: ran, LTX_FRAME_RELEASE: release },
            shellCommand: "exec /bin/sh -i",
          });
          const pane = session.panes.one();
          await pane.sendKeys('while [ ! -e "$LTX_FRAME_RELEASE" ]; do sleep 0.02; done');

          result = await runFramedShellCommand(
            pane,
            `printf 'once\\n' >> "$LTX_FRAME_RAN"`,
            { signal: controller.signal, timeoutMs: 5_000 },
            {
              buffers: recordStaging(server, paths),
              async checkPane(signal) {
                const alive = (await server.snapshot({ signal })).panes.exists({ id: pane.id });
                waiting.resolve();
                return alive ? "alive" : "gone";
              },
              async dispatch(target, line, options) {
                await target.sendKeys(line, { ...options, literal: true });
                controller.abort();
              },
              openTranscript: async () => undefined,
              settlementProbeTimeoutMs: 2_000,
            },
          );

          expect(result).toMatchObject({
            commandStarted: true,
            delivery: "replied",
            outcome: "cancelled",
          });
          expect(
            await Promise.race([
              result.settled.then(() => "settled"),
              waiting.promise.then(() => "waiting"),
            ]),
          ).toBe("waiting");
          const [path] = paths;
          if (path === undefined) throw new Error("shell frame was not staged");
          expect(existsSync(path)).toBe(true);
          expect(existsSync(ran)).toBe(false);

          await writeFile(release, "");
          await result.settled;
          expect(await readFile(ran, "utf8")).toBe("once\n");
          expect(existsSync(dirname(path))).toBe(false);
        } finally {
          await runWithCleanup(
            async () => {
              await session?.kill();
              await result?.settled;
            },
            () => rm(directory, { force: true, recursive: true }),
          );
        }
      });
    },
    30_000,
  );

  testStaging(
    "runs an inline frame once when the staged file is unavailable",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = await server.newSession({ shellCommand: "exec /bin/sh -i" });
        const pane = session.panes.one();
        const paths: string[] = [];
        let dispatches = 0;
        const result = await runFramedShellCommand(
          pane,
          "printf 'inline frame'; exit 27",
          { timeoutMs: 5_000 },
          {
            buffers: recordStaging(server, paths),
            checkPane: async (signal) =>
              (await server.snapshot({ signal })).panes.exists({ id: pane.id }) ? "alive" : "gone",
            async dispatch(target, line, options) {
              dispatches += 1;
              if (dispatches === 1) {
                const [path] = paths;
                if (path === undefined) throw new Error("shell frame was not staged");
                await rm(path);
              }
              await target.sendKeys(line, { ...options, literal: true });
            },
            openTranscript: async () => undefined,
            settlementProbeTimeoutMs: 2_000,
          },
        );
        try {
          expect(result).toMatchObject({
            exitStatus: 27,
            outcome: "completed",
            output: "inline frame",
          });
          expect(dispatches).toBe(2);
          const [path] = paths;
          if (path === undefined) throw new Error("shell frame was not staged");
          expect(existsSync(dirname(path))).toBe(false);
        } finally {
          await session.kill();
          await result.settled;
        }
      });
    },
    30_000,
  );

  testNativeWait(
    "leaves no dispatch files after a shell builtin reads its frame",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const { activePane: pane } = await server.newSession({
          shellCommand: "bash --norc --noprofile -i",
        });
        if (pane === undefined) throw new Error("the session has no pane");
        const directory = await makeTestDirectory("ltx-shell-staged-");
        const previous = process.env.TMPDIR;
        try {
          process.env.TMPDIR = directory;
          await pane.sendKeys("printf 'LTX_READ_READY\\n'; IFS= read -r captured");
          await pane.waitForText(/^LTX_READ_READY$/u, { timeoutMs: 5000 });
          const result = await pane.runCommand("printf 'LTX_UNEXPECTED_OUTPUT\\n'", {
            timeoutMs: 1000,
          });
          expect(result).toMatchObject({
            commandStarted: true,
            delivery: "replied",
            outcome: "timed_out",
            outputComplete: false,
          });
          expect(await readdir(directory)).toEqual([]);
          expect((await server.clients()).count()).toBe(0);
        } finally {
          if (previous === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = previous;
          await rm(directory, { force: true, recursive: true });
        }
      });
    },
    30_000,
  );

  testNativeWait(
    "lets the pane shell read accepted input after the deadline",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const { activePane: pane } = await server.newSession({
          shellCommand: "bash --norc --noprofile -i",
        });
        if (pane === undefined) throw new Error("the session has no pane");
        await pane.sendKeys("sleep 1.5 & printf 'LTX_WAIT_READY\\n'; wait");
        await pane.waitForText(/^LTX_WAIT_READY$/u, { timeoutMs: 5000 });
        const result = await pane.runCommand("printf 'LTX_QUEUED_OUTPUT\\n'", { timeoutMs: 450 });
        expect(result).toMatchObject({
          commandStarted: true,
          delivery: "replied",
          outcome: "timed_out",
        });
        await pane.waitForText(/^LTX_QUEUED_OUTPUT$/u, { timeoutMs: 5000 });
        const lines = await pane.capture({ start: -100 });
        expect(lines.filter((line) => line === "LTX_QUEUED_OUTPUT")).toEqual(["LTX_QUEUED_OUTPUT"]);
      });
    },
    30_000,
  );

  testNativeWait(
    "reports a peer inline frame consumed by the running command",
    async () => {
      await withServer(async (fixture) => {
        const owner = serverFor(fixture);
        const peer = serverFor(fixture);
        const { activePane: pane } = await owner.newSession({
          shellCommand: "bash --norc --noprofile -i",
        });
        if (pane === undefined) throw new Error("the session has no pane");
        const otherPane = (await peer.panes()).one({ id: pane.id });
        const running = pane.runCommand(
          "printf 'LTX_PEER_READY\\n'; IFS= read -r input; printf 'LTX_READ_ENDED\\n'",
          { timeoutMs: 5000 },
        );
        await pane.waitForText(/^LTX_PEER_READY$/u, { timeoutMs: 3000 });
        const [result, consumed] = await Promise.all([
          running,
          otherPane.runCommand("printf 'LTX_PEER_BODY\\n'", { timeoutMs: 1000 }),
        ]);
        expect(consumed.outcome).toBe("timed_out");
        expect(result).toMatchObject({
          foreignOutputSuspected: true,
          outcome: "completed",
          output: "LTX_PEER_READY\nLTX_READ_ENDED",
        });
      });
    },
    30_000,
  );

  testControl(
    "keeps the owner's output and reports a foreign frame",
    async () => {
      await withServer(async (fixture) => {
        const directory = await makeTestDirectory("ltx-shell-writer-");
        const ready = join(directory, "ready");
        const written = join(directory, "written");
        const server = serverFor(fixture);
        const session = await server.newSession({ shellCommand: "exec /bin/sh -i" });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("the session has no pane");
        try {
          await pane.sendKeys(
            `(while [ ! -e '${ready}' ]; do sleep 0.02; done; ` +
              "printf 'ltxdeadbeef01_S\\nforeign\\nltxdeadbeef01_E 0 ltxdeadbeef01_D\\n'; " +
              `touch '${written}') &`,
            { literal: true },
          );
          const result = await pane.runCommand(
            `printf 'owner-first\\n'; touch '${ready}'; ` +
              `while [ ! -e '${written}' ]; do sleep 0.02; done; printf 'owner-last'`,
            { timeoutMs: 3000 },
          );
          expect(result).toMatchObject({
            exitStatus: 0,
            foreignOutputSuspected: true,
            outcome: "completed",
            outputComplete: true,
          });
          expect(result.output).toContain("owner-first");
          expect(result.output).toContain("owner-last");
          expect(result.output).not.toContain("foreign");
        } finally {
          await session.kill();
          await rm(directory, { force: true, recursive: true });
        }
      });
    },
    30_000,
  );

  testControl(
    "a cooperative OSC 133 does not complete the command's own frame",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = await server.newSession({ shellCommand: "exec /bin/sh -i" });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("the session has no pane");
        const started = performance.now();
        const result = await pane.runCommand(
          "printf 'still-running\\n\\033]133;D;7\\007'; sleep 4",
          { timeoutMs: 800 },
        );
        expect(result).toMatchObject({
          commandStarted: true,
          exitStatus: null,
          osc133CompletionSeen: true,
          outcome: "timed_out",
          outputComplete: false,
        });
        expect(result.output).toContain("still-running");
        expect(performance.now() - started).toBeLessThan(2500);
        expect((await server.clients()).count()).toBe(0);
      });
    },
    30_000,
  );

  test("runs a shell command, returning its output where tmux reports it", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      if (!tmuxAtLeast("3.5")) {
        // tmux 3.3a and 3.4 print a clientless run-shell's output to a pane.
        await expect(server.runShell("echo libtmux-run")).rejects.toBeInstanceOf(
          VersionTooLowError,
        );
        return;
      }
      expect((await server.runShell("echo libtmux-run")).join("\n")).toContain("libtmux-run");
    });
  }, 40_000);

  // `runShell` forwards `options.signal` and `options.timeoutMs` to
  // `runCommand`. `server.cmd("run-shell", ...)` with the identical
  // `timeoutMs` is the control proving 300ms is reachable on this machine.
  testCaptured(
    "runShell honours its own timeoutMs and signal",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);

        const control = await server
          .cmd("run-shell", ["sleep 5"], { timeoutMs: 300 })
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(control).toBeInstanceOf(TmuxTransportError);
        expect((control as TmuxTransportError).kind).toBe("timeout");

        const timedOut = await server
          .runShell("sleep 5", { timeoutMs: 300 })
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(timedOut).toBeInstanceOf(TmuxTransportError);
        expect((timedOut as TmuxTransportError).kind).toBe("timeout");

        const controller = new AbortController();
        setTimeout(() => controller.abort(), 300);
        const aborted = await server
          .runShell("sleep 5", { signal: controller.signal })
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(aborted).toBeInstanceOf(TmuxTransportError);

        // `abort(reason)` is how a caller says why. A refusal that replaced it
        // with a generic message put their own error out of reach, and the
        // README's cancellation example catches the rejection expecting it.
        const mine = new Error("caller gave up");
        const explained = new AbortController();
        setTimeout(() => explained.abort(mine), 300);
        const reasoned = await server
          .runShell("sleep 5", { signal: explained.signal })
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect((reasoned as TmuxTransportError).kind).toBe("cancelled");
        expect((reasoned as { cause?: unknown }).cause).toBe(mine);
      });
    },
    15_000,
  );

  // The tmux server owns and runs `run-shell` itself, so a client-side
  // timeout ends this call's own wait, not the command tmux dispatched.
  testCaptured(
    "a timed-out runShell leaves the server-side command running",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const directory = await makeTestDirectory("ltx-shell-marker-");
        const marker = join(directory, "done");

        const timedOut = await server
          .runShell(`sleep 1; touch ${marker}`, { timeoutMs: 100 })
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(timedOut).toBeInstanceOf(TmuxTransportError);

        // The call already threw; the server's own child keeps running and
        // finishes on its own schedule, well after this call gave up on it.
        expect(existsSync(marker)).toBe(false);
        for (let waited = 0; !existsSync(marker) && waited < 5_000; waited += 50) {
          // eslint-disable-next-line no-await-in-loop -- polling for the marker is sequential by nature.
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(existsSync(marker)).toBe(true);

        await rm(directory, { force: true, recursive: true });
      });
    },
    15_000,
  );

  test("expands a tmux format through display-message", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      const expanded = await pane.displayMessage("#{pane_id}");

      expect(expanded[0]).toBe(pane.id);
    });
  }, 40_000);

  test("guards a display-message value starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      // `-a` is display-message's own flag to list every variable; without
      // the guard this returns many lines instead of the one literal value.
      const expanded = await pane.displayMessage("-a");

      expect(expanded).toEqual(["-a"]);
    });
  }, 40_000);

  test("takes the else branch when an if-shell condition fails", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      await server.ifShell("false", "set-option -s history-file /tmp/ltx-then", {
        otherwise: "set-option -s history-file /tmp/ltx-else",
      });

      expect((await server.showOptions()).get("history-file")).toBe("/tmp/ltx-else");
    });
  }, 40_000);

  test("guards an if-shell condition starting with a dash", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      // `-e` is none of if-shell's own flags (`-b`, `-F`, `-t`); without the
      // guard it would be refused as one before the condition ever ran.
      await server.ifShell("-e", "set-option -s history-file /tmp/ltx-then-dash", {
        otherwise: "set-option -s history-file /tmp/ltx-else-dash",
      });

      expect((await server.showOptions()).get("history-file")).toBe("/tmp/ltx-else-dash");
    });
  }, 40_000);

  testCaptured(
    "guards a run-shell command starting with a dash",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);

        // `-e` is none of run-shell's own flags (`-b`, `-t`, `-C`, `-d`).
        // `-e` is not a program either, so the job itself still fails either
        // way — what the guard changes is whether a job runs at all. Without
        // it, tmux's own parser refuses the whole argument before any job
        // exists, reporting an "unknown flag" (`args_parse`) error of its own;
        // with it, tmux launches the job and reports only the job's own exit,
        // on its own stdout — some releases suppress that report with no client
        // attached, so this checks for the absence of a parser refusal rather
        // than for the report's presence.
        const failure = await server
          .runShell("-e")
          .then(() => undefined)
          .catch((thrown: unknown) => thrown);
        expect(failure).toBeInstanceOf(TmuxCommandError);
        expect((failure as TmuxCommandError).stderrIncludes("unknown")).toBe(false);
      });
    },
    15_000,
  );

  test("breaks a pane out into its own window with a literal name", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const window = (await server.snapshot()).windows.one();
      const created = await window.split();

      const name = "C## notes #S";
      await created.breakOut(name);

      const after = await server.snapshot();
      expect(after.windows.count({ name })).toBe(1);
      expect(after.panes.count({ window: { is: { name } } })).toBe(1);
    });
  }, 40_000);

  test("joins a pane back into another window", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = (await server.snapshot()).sessions.one();
      const target = await session.newWindow({ name: "target" });
      const source = await session.newWindow({ name: "source" });
      const pane = source.panes.one();

      await pane.joinTo(target.id);

      const after = await server.snapshot();
      expect(after.panes.count({ window: { is: { name: "target" } } })).toBe(2);
    });
  }, 40_000);

  test("resolves the current session from the tmux environment", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();
      const socketPath = fixture.socketPath;

      const session = await Session.fromEnv({
        ...fixture.controllerEnvironment,
        TMUX: `${socketPath},1,0`,
        TMUX_PANE: pane.id,
      });

      const paneSession = pane.session;
      if (paneSession === undefined) throw new Error("expected the pane to resolve its session");
      expect(session.id).toBe(paneSession.id);
      expect(session.name).toBe(fixture.sessionName);
    });
  }, 40_000);

  test("enters and leaves copy mode", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      await pane.enterCopyMode();
      expect((await pane.refreshed()).inMode).toBe(safeInteger(1));

      await pane.exitCopyMode();
      expect((await pane.refreshed()).inMode).toBe(safeInteger(0));
    });
  }, 40_000);

  test("reports a tmux failure as structured fields, not a formatted string", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const pane = (await server.snapshot()).panes.one();

      const error = await pane
        .sendKeys("x", { enter: false })
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);
      expect(error).toBeUndefined();

      const failure = await server
        .setOption("definitely-not-an-option", "1")
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);

      expect(failure).toBeInstanceOf(TmuxCommandError);
      const typed = failure as TmuxCommandError;
      expect(typed.args[0]).toBe("set-option");
      expect(typed.exitCode).not.toBe(0);
      expect(typed.stderr.length).toBeGreaterThan(0);
      expect(typed.stderrIncludes("definitely-not-an-option")).toBe(true);
      // The parts stay addressable instead of being baked into the message.
      expect(Object.isFrozen(typed.stderr)).toBe(true);
    });
  }, 40_000);

  test("carries the addressed target on a failing command", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);

      const pane = (await server.snapshot()).panes.one();
      await pane.kill();

      const failure = await pane
        .capture()
        .then(() => undefined)
        .catch((thrown: unknown) => thrown);

      expect(failure).toBeInstanceOf(TmuxCommandError);
      expect((failure as TmuxCommandError).target).toBe(pane.id);
    });
  }, 40_000);

  testControl(
    "detaches every client attached to a session, which tmux spells with -s",
    async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const live = await server.connect();
        try {
          expect((await server.snapshot()).clients.count()).toBeGreaterThan(0);

          // tmux reads `-t` as a client name and `-s` as a session, so a session
          // id passed as `-t` is not a subtly wrong target — it is no target at
          // all, and tmux answers `can't find client: $0`.
          const session = (await server.snapshot()).sessions.one({ name: "shell" });
          await session.detach();

          expect((await server.snapshot()).clients.count()).toBe(0);
        } finally {
          await live.close().catch(() => undefined);
        }
      });
    },
    40_000,
  );

  testFish(
    "runs framed commands in an interactive fish pane with isolation and history suppression",
    async () => {
      await withServer(async (fixture) => {
        const home = await makeTestDirectory("ltx-fish-home-");
        try {
          await mkdir(join(home, "cfg/fish"), { recursive: true });
          await writeFile(
            join(home, "cfg/fish/config.fish"),
            "function ltx_cfg_fn; echo CFG:$argv; end\n",
          );
          const server = serverFor(fixture);
          const session = await server.newSession({
            environment: {
              HOME: home,
              XDG_CONFIG_HOME: join(home, "cfg"),
              XDG_DATA_HOME: join(home, "data"),
            },
            name: "fish-shell",
            shellCommand: "exec fish -i",
          });
          const pane = session.panes.one();
          await pane.waitForText(">", { timeoutMs: 4_000 }).catch(() => undefined);
          await pane.sendKeys(
            "set -g LTX_V kept; set -g EMPTY_LIST; set -g BIG_VAR (string repeat -n 120000 Z); " +
              "echo IN_HIST_MARKER; printf 'FISH_READY\\n'",
          );
          await pane.waitForText(/^FISH_READY$/u, { timeoutMs: 4_000 });

          const inherited = await pane.runCommand(
            'printf "%s|%d|%d\\n" "$LTX_V" (count $EMPTY_LIST) (count $argv); ltx_cfg_fn ok; set -g LTX_V changed; cd /tmp; exit 7',
            { timeoutMs: 5_000 },
          );
          expect(inherited).toMatchObject({ exitStatus: 7, outcome: "completed" });
          expect(inherited.output).toContain("kept|0|0");
          expect(inherited.output).toContain("CFG:ok");

          const parent = await pane.runCommand('printf "%s|%s" "$LTX_V" "$PWD"', {
            timeoutMs: 5_000,
          });
          expect(parent.exitStatus).toBe(0);
          expect(parent.output).toStartWith("kept|");
          expect(parent.output).not.toEndWith("|/tmp");

          // Default suppressHistory skips fish_history; explicit suppressHistory: false records it.
          await pane.runCommand("echo SECRET_FISH", { timeoutMs: 3_000 });
          await pane.sendKeys("history --save; printf 'H1\\n'", { enter: true, literal: true });
          await pane.waitForText(/^H1$/u, { timeoutMs: 2_000 });
          const histSuppressed = await readFile(join(home, "data/fish/fish_history"), "utf8");
          expect(histSuppressed).toContain("IN_HIST_MARKER");
          expect(histSuppressed).not.toContain("__ltx_");

          await pane.runCommand("echo VISIBLE_FISH", {
            suppressHistory: false,
            timeoutMs: 3_000,
          });
          await pane.sendKeys("history --save; printf 'H2\\n'", { enter: true, literal: true });
          await pane.waitForText(/^H2$/u, { timeoutMs: 2_000 });
          const histRecorded = await readFile(join(home, "data/fish/fish_history"), "utf8");
          expect(histRecorded.length).toBeGreaterThan(histSuppressed.length);
          expect(histRecorded).toContain("begin; set -l __ltx_");

          // Timeout + C-c + prompt recovery keeps currentCommand as fish, not sh.
          const timedOut = await pane.runCommand("sleep 5", { timeoutMs: 800 });
          expect(timedOut.outcome).toBe("timed_out");
          await pane.sendKeys("C-c", { enter: false, literal: false });
          await new Promise((resolve) => setTimeout(resolve, 200));
          const recovered = await pane.runCommand("echo RECOVERED", { timeoutMs: 5_000 });
          expect(recovered).toMatchObject({ exitStatus: 0, outcome: "completed" });
          expect(recovered.output).toContain("RECOVERED");
        } finally {
          await rm(home, { force: true, recursive: true });
        }
      });
    },
    30_000,
  );

  if (tmuxAtLeast("3.4") && hasFish) {
    test("falls back to inline fish framing when a staged script is unreadable", async () => {
      await withServer(async (fixture) => {
        const server = serverFor(fixture);
        const session = await server.newSession({ shellCommand: "exec fish --no-config -i" });
        const pane = (await server.snapshot()).panes.one({ id: session.panes.one().id });
        await pane.waitForText(">", { timeoutMs: 4_000 }).catch(() => undefined);
        const paths: string[] = [];
        let dispatches = 0;
        const result = await runFramedShellCommand(
          pane,
          "printf 'fish inline frame'; exit 27",
          { timeoutMs: 5_000 },
          {
            buffers: recordStaging(server, paths),
            checkPane: async (signal) =>
              (await server.snapshot({ signal })).panes.exists({ id: pane.id }) ? "alive" : "gone",
            async dispatch(target, line, options) {
              dispatches += 1;
              if (dispatches === 1) {
                const [path] = paths;
                if (path === undefined) throw new Error("fish frame was not staged");
                await rm(path);
              }
              await target.sendKeys(line, { ...options, literal: true });
            },
            openTranscript: async () => undefined,
            settlementProbeTimeoutMs: 2_000,
          },
        );
        try {
          expect(result).toMatchObject({
            exitStatus: 27,
            outcome: "completed",
            output: "fish inline frame",
          });
          expect(dispatches).toBe(2);
          const [path] = paths;
          if (path === undefined) throw new Error("fish frame was not staged");
          expect(existsSync(dirname(path))).toBe(false);
        } finally {
          await session.kill();
          await result.settled;
        }
      });
    }, 30_000);
  }

  test("refuses non-shell programs in Pane.runCommand", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const session = await server.newSession({
        shellCommand: "exec sleep 30",
      });
      const pane = session.panes.one();
      const thrown = await pane
        .runCommand("echo should-not-run", { timeoutMs: 2_000 })
        .then(() => undefined)
        .catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(LibTmuxError);
    });
  }, 20_000);
});
