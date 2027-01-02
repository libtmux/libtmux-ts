import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { endCommand, HEIGHT_OPTION, holdsCommand } from "../../src/_internal/operations/program.js";
import { leaseTimer } from "../../src/_internal/operations/program_lease.js";
import {
  deadlineMs,
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { quoteCommand } from "../../src/_internal/transport/lexer.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import type { TmuxInvocationObserver } from "../../src/common.js";
import {
  isServerGone,
  LibTmuxError,
  ObjectNotFoundError,
  OutputLostError,
  ProgramStartError,
  ServerNotLocalError,
  StreamLimitError,
  TmuxCommandError,
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
  WaitTimeoutError,
} from "../../src/errors.js";
import type { Pane } from "../../src/pane.js";
import type { Program } from "../../src/program.js";
import { Server } from "../../src/server.js";
import type { ProgramExit, SpawnOptions } from "../../src/types.js";
import { processExists } from "../support/converge.js";
import { writeElsewhere, writeTmuxProxy } from "../support/fake_tmux.js";
import { builtModuleUrl, moduleArguments } from "../support/runtime_build.js";
import { tmuxReaches } from "../support/tmux_release.js";

function serverFor(fixture: TestServer, onInvocation?: TmuxInvocationObserver): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    ...(onInvocation === undefined ? {} : { onInvocation }),
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

async function withServer(
  body: (server: Server, directory: string, fixture: TestServer) => Promise<void>,
  onInvocation?: TmuxInvocationObserver,
): Promise<void> {
  const parent = await makeTestDirectory("ltx-program-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "program" });
        await runWithCleanup(
          () => body(serverFor(fixture, onInvocation), parent, fixture),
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

async function panePid(server: Server, paneId: string): Promise<number> {
  return Number((await server.cmd("display-message", ["-p", "-t", paneId, "#{pane_pid}"]))[0]);
}

/** Every pane with its process, but for one: what others keep when that one goes. */
async function panesBut(server: Server, paneId: string): Promise<string[]> {
  const panes = await server.cmd("list-panes", ["-a", "-F", "#{pane_id} #{pane_pid}"]);
  return panes.filter((line) => !line.startsWith(`${paneId} `)).toSorted();
}

/** What another client adds around a program: a window to its session and a split to its window. */
async function addAround(server: Server, paneId: string): Promise<void> {
  const [session = ""] = await server.cmd("display-message", ["-p", "-t", paneId, "#{session_id}"]);
  await server.cmd("new-window", ["-d", "-t", `${session}:`, "sleep 60"]);
  await server.cmd("split-window", ["-d", "-t", paneId, "sleep 60"]);
}

/** The mark a run's wrapper carries in its arguments. */
async function runMark(server: Server, paneId: string): Promise<string> {
  const [command = ""] = await server.cmd("display-message", [
    "-p",
    "-t",
    paneId,
    "#{pane_start_command}",
  ]);
  const mark = /libtmux-ran-[0-9a-f-]+/u.exec(command)?.[0];
  if (mark === undefined) throw new Error(`no run's mark in ${command}`);
  return mark;
}

/** Arm the lease of the run in `paneId` to expire in `seconds`, as a renewal would. */
async function armLease(
  server: Server,
  paneId: string,
  keep: boolean,
  token: number,
  seconds: number,
  change: (lease: string[][]) => string[][] = (lease) => lease,
  held?: string,
): Promise<void> {
  const mark = held ?? (await runMark(server, paneId));
  const runtime = { connection: { executable: server.tmuxBin } };
  const target = { directory: undefined, keep, mark, paneId, runtime };
  const lease = change(leaseTimer(target, token, seconds));
  // The token first: a timer queued with no delay fires before a later command.
  for (const [command = "", ...args] of lease.toReversed()) {
    // eslint-disable-next-line no-await-in-loop -- the timer reads the lease the first sets.
    await server.cmd(command, args);
  }
}

/** The one directory of a run's files in `directory`, its caller's `TMPDIR`. */
async function runDirectory(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.startsWith("ltx-program-"));
  expect(names).toHaveLength(1);
  return join(directory, names[0] ?? "");
}

const SERVER_MODULE = builtModuleUrl("server");
const CAPABILITIES_MODULE = builtModuleUrl("_internal/support/capabilities");

/** Where PATH has a program, or an empty string. Node runs these tests too, so not `Bun.which`. */
function whereIs(name: string): string {
  return spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
}

function onPath(name: string): boolean {
  return whereIs(name) !== "";
}

/** Stop the caller before checking what tmux removes after its death. */
async function withCaller<T>(
  script: string,
  environment: Record<string, string>,
  check: (first: unknown) => Promise<T>,
): Promise<T> {
  const caller = spawn(process.execPath, moduleArguments(script), {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = new Promise<void>((resolve) => caller.once("close", () => resolve()));
  return runWithCleanup(
    async () => {
      let line = "";
      for await (const chunk of caller.stdout) {
        line += String(chunk);
        if (line.includes("\n")) break;
      }
      return check(JSON.parse(line));
    },
    async () => {
      caller.kill("SIGKILL");
      await closed;
    },
  );
}

async function gone(path: string): Promise<boolean> {
  return access(path).then(
    () => false,
    () => true,
  );
}

/** Read again until `check` holds or `ms` pass; the last reading is returned. */
async function eventually<T>(
  read: () => Promise<T>,
  check: (value: T) => boolean,
  ms: number,
): Promise<T> {
  const deadline = performance.now() + ms;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- each read follows the last.
    const value = await read();
    if (check(value) || performance.now() >= deadline) return value;
    // eslint-disable-next-line no-await-in-loop -- not yet.
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function programSessions(server: Server): Promise<number> {
  return (await server.sessions())
    .toArray()
    .filter((session) => session.name?.startsWith("libtmux-program-") === true).length;
}

/** A server whose newest exit watch can be ended from here, as a lost connection ends it. */
function cuttableServer(
  fixture: TestServer,
  onStatusRead: () => void,
): { readonly cutWatch: () => void; readonly server: Server } {
  const native = new NodeSpawnTransport();
  let watch: AbortController | undefined;
  const server = new Server({
    engine: {
      async execute(request) {
        const status = request.commands.some(
          (command) =>
            command[0] === "display-message" &&
            command.at(-1)?.includes("#{pane_dead_status}") === true,
        );
        if (status) onStatusRead();
        const watching = request.commands.some(
          (command) => command[0] === "wait-for" && command.includes("-E"),
        );
        if (!watching) return native.execute(request);
        const cut = new AbortController();
        const forward = (): void => cut.abort(request.signal?.reason);
        request.signal?.addEventListener("abort", forward, { once: true });
        watch = cut;
        try {
          return await native.execute({ ...request, signal: cut.signal });
        } finally {
          request.signal?.removeEventListener("abort", forward);
        }
      },
    },
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
  return {
    cutWatch: () => {
      if (watch === undefined) throw new Error("the start list held no exit watch");
      watch.abort(new Error("the exit watch's client ended"));
    },
    server,
  };
}

type EngineRequest = Parameters<NodeSpawnTransport["execute"]>[0];
type EngineResult = Awaited<ReturnType<NodeSpawnTransport["execute"]>>;

/** Whether a request waits for the signal that a program has started. */
function confirmsStart({ commands }: EngineRequest): boolean {
  return commands.some(
    ([name, channel]) =>
      name === "wait-for" && channel?.startsWith("libtmux-program-started-") === true,
  );
}

/** A server on the fixture's tmux whose commands pass through `execute`. */
function serverThrough(
  fixture: TestServer,
  execute: (
    request: EngineRequest,
    native: (request: EngineRequest) => Promise<EngineResult>,
  ) => Promise<EngineResult>,
  timeoutMs?: number | null,
): Server {
  const native = new NodeSpawnTransport();
  return new Server({
    engine: { execute: (request) => execute(request, (next) => native.execute(next)) },
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    tmuxBin: fixture.tmuxExecutable,
  });
}

/**
 * Programs that print two rows and exit 4, leaving a child on the terminal. Each child ends by
 * itself. `timeout` gives its own a process group of its own.
 */
const LEAVES_A_CHILD = {
  "is silent": "seq 2; (trap '' HUP; exec sleep 6) & exit 4",
  "writes again and again":
    "seq 2; (trap '' HUP; i=0; while [ $i -lt 200 ]; do echo bg; sleep 0.1; i=$((i+1)); done) & exit 4",
  "writes without a pause": "seq 2; timeout -s KILL 30 yes bg & exit 4",
  "wrote without a pause before the exit": "seq 2; timeout -s KILL 30 yes bg & sleep 0.3; exit 4",
} as const;

/** What tmux shows of a pane: whether it is dead, its exit status and the signal that ended it. */
async function deathOf(server: Server, pane: Pane): Promise<string | undefined> {
  const format = "#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}";
  return (await server.cmd("display-message", ["-p", "-t", pane.id, format]))[0];
}

/**
 * A program that ended with `exit` while its child holds the terminal. tmux closes the terminal
 * at the exit if it finds nothing unread there just then, so this tries again.
 */
async function endedOpen(server: Server, argv: string[], exit: ProgramExit): Promise<Program> {
  for (let tries = 0; tries < 10; tries += 1) {
    // eslint-disable-next-line no-await-in-loop -- only until the terminal stays open.
    const program = await server.spawn(argv);
    // eslint-disable-next-line no-await-in-loop -- as above.
    expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual(exit);
    // eslint-disable-next-line no-await-in-loop -- as above.
    const shown = await deathOf(server, program.pane);
    if (shown === `0|${String(exit.exitCode)}|`) return program;
    // eslint-disable-next-line no-await-in-loop -- as above.
    await program.kill();
  }
  throw new Error("tmux closed the terminal at each exit");
}

/** Stop and resume a server's process; one still stopped after 30 s, by a test that hangs, resumes. */
function pausable(daemon: number): { pause: () => void; resume: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const resume = (): void => {
    clearTimeout(timer);
    timer = undefined;
    process.kill(daemon, "SIGCONT");
  };
  return {
    pause: () => {
      process.kill(daemon, "SIGSTOP");
      timer ??= setTimeout(resume, 30_000);
    },
    resume,
  };
}

/** Whether a request reads how a program's pane stands. */
function readsStatus({ commands }: EngineRequest): boolean {
  return commands.some(
    ([name, ...args]) =>
      name === "display-message" && args.at(-1)?.includes("#{pane_dead_status}") === true,
  );
}

/** Program runs need tmux 3.8, candidates refused; below it the first test checks the refusal. */
const supported = tmuxReaches("3.8");
const testProgram = supported ? test.concurrent : test.skip;
const testProgramSerial = supported ? test : test.skip;
const testWithVim = supported && onPath("vim") ? test.concurrent : test.skip;
const testWithBash = supported && onPath("bash") ? test.concurrent : test.skip;
/** The refusal has nothing to refuse from 3.8, so there it is reported as skipped. */
const testRefusal = supported ? test.skip : test.concurrent;

describe("program runs", () => {
  test("reaps the program caller if a check fails before the caller is killed", async () => {
    let pid = 0;
    const failed = new Error("check failed");
    const outcome = await withCaller(
      "console.log(process.pid); setTimeout(() => {}, 5_000);",
      {},
      (first) => {
        pid = Number(first);
        return Promise.reject(failed);
      },
    ).catch((error: unknown) => error);
    expect(outcome).toBe(failed);
    expect(pid).toBeGreaterThan(0);
    expect(processExists(pid)).toBe(false);
  }, 10_000);

  testProgram(
    "locates literal text in a completed producer and retains it after cleanup",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(
          ["printf", "界 alpha alpha\n0123456789ABCDEFGH\n"],
          { width: 16, height: 8 },
        );
        await program.wait({ timeoutMs: deadlineMs(5_000) });
        const located = await program.pane.locateText("alpha", { start: -100 });
        expect(located.status).toBe("ambiguous");
        expect(located.matches).toHaveLength(2);
        expect(located.observation.lines.some((line) => line.includes("界 alpha alpha"))).toBe(
          true,
        );
        const wrapped = await program.pane.locateText("EFGH", { start: -100 });
        const joined = await program.pane.locateText("EFGH", { start: -100, joinWrapped: true });
        expect(wrapped.status).toBe("missing");
        expect(joined.status).toBe("unique");
        await program.kill();
        expect(located.observation.lines.some((line) => line.includes("界 alpha alpha"))).toBe(
          true,
        );
        expect(Object.isFrozen(located.matches)).toBe(true);
      });
    },
    deadlineMs(10_000),
  );
  testRefusal(
    "refuses below tmux 3.8 and creates nothing",
    async () => {
      await withServer(async (server) => {
        const panes = async (): Promise<string[]> =>
          (await server.panes()).toArray().map((pane) => pane.id);
        const before = await panes();
        const refusal = { criteriaName: "program run", delivery: "not_started", since: "3.8" };
        for (const refused of [() => server.run(["true"]), () => server.spawn(["true"])]) {
          // eslint-disable-next-line no-await-in-loop -- one refusal at a time.
          const failure = await refused().catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(VersionTooLowError);
          expect(failure).toMatchObject(refusal);
        }
        expect(await panes()).toEqual(before);
        expect(await programSessions(server)).toBe(0);
        // Only `spawn` and `run` take an argv, so neither claim reads as supported where they refuse.
        const { features } = await server.capabilities();
        expect(features["program-argv"]).toMatchObject({ since: "3.8", supported: false });
        expect(features["program-owned"]).toMatchObject({ since: "3.8", supported: false });
      });
    },
    40_000,
  );

  testProgram(
    "the refusal reads the release of each program claim, the argv claim included",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        // A process of its own, so only its copy of the registry states another release.
        const outcome = await withCaller(
          `import { CAPABILITIES } from ${JSON.stringify(CAPABILITIES_MODULE)};
import { Server } from ${JSON.stringify(SERVER_MODULE)};
CAPABILITIES.find((record) => record.id === "program-argv").since = "99.0";
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const outcome = await server.run(["true"]).then(
  () => "ran",
  (error) => [error.name, error.since, error.delivery].join(" "),
);
console.log(JSON.stringify(outcome));`,
          {
            LTX_PROGRAM_SERVER: JSON.stringify({
              environment: fixture.controllerEnvironment,
              socketPath: fixture.socketPath,
              tmuxBin: fixture.tmuxExecutable,
            }),
          },
          (first) => Promise.resolve(first),
        );
        expect(outcome).toBe("VersionTooLowError 99.0 not_started");
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a wait whose exit watch ended early reads the pane each second and still reports the exit",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        let reads = 0;
        let onRead: (() => void) | undefined;
        const { cutWatch, server } = cuttableServer(fixture, () => {
          reads += 1;
          onRead?.();
        });
        await using program = await server.spawn(["sh", "-c", "read -r go; exit 7"]);
        cutWatch();
        reads = 0;
        await rejects(program.wait({ timeoutMs: 2_500 }), WaitTimeoutError);
        // One read at once and one each second; a read every 50 ms would make about fifty.
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(reads).toBeLessThanOrEqual(5);

        // An abort ends the wait inside the second it would otherwise sleep.
        const stop = new AbortController();
        let abortedAt = Infinity;
        onRead = (): void => {
          onRead = undefined;
          setTimeout(() => {
            abortedAt = performance.now();
            stop.abort(new Error("enough"));
          }, 200);
        };
        const stopped = await program
          .wait({ signal: stop.signal })
          .catch((error: unknown) => error);
        expect(stopped).toBeInstanceOf(TmuxTransportError);
        expect(performance.now() - abortedAt).toBeLessThan(500);

        await server.cmd("send-keys", ["-t", program.pane.id, "Enter"]);
        expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual({
          exitCode: 7,
          signalCode: null,
        });
      });
    },
    40_000,
  );

  testProgram(
    "output stops reading when the capture transport times out",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const native = new NodeSpawnTransport();
        const timeout = new TmuxTransportError("capture timed out", {
          delivery: "indeterminate",
          kind: "timeout",
          subcommand: "capture-pane",
        });
        let reading = false;
        let calls = 0;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            execute(request) {
              if (reading) calls++;
              if (request.commands.some(([name]) => name === "capture-pane")) throw timeout;
              return native.execute(request);
            },
          },
        });
        await using program = await server.spawn(["echo", "ready"]);
        await program.wait({ timeoutMs: 10_000 });
        reading = true;
        const error = await program.output().catch((failure: unknown) => failure);
        reading = false;
        expect(error).toBe(timeout);
        expect(calls).toBe(1);
      });
    },
    40_000,
  );

  for (const [method, damage, twice] of [
    ["output", "header", false],
    ["run", "screen", false],
    ["output", "missing", true],
    ["run", "header", true],
    ["output", "history", true],
    ["output", "state", true],
    ["output", "screen", true],
  ] as const) {
    testProgram(
      `${method} checks the entire capture after a short reply (${damage})`,
      async () => {
        await withServer(async (owner, _directory, fixture) => {
          const native = new NodeSpawnTransport();
          let launches = 0;
          let captures = 0;
          const server = new Server({
            environment: fixture.controllerEnvironment,
            socketPath: fixture.socketPath,
            tmuxBin: fixture.tmuxExecutable,
            engine: {
              async execute(request) {
                if (request.commands.some(([name]) => name === "respawn-pane")) launches++;
                const result = await native.execute(request);
                if (!request.commands.some(([name]) => name === "capture-pane")) return result;
                captures++;
                if (captures > 1 && !twice) return result;
                const reply = new TextDecoder().decode(result.stdout);
                const end = reply.indexOf("\n");
                if (damage === "missing") expect(reply).toMatch(/0\t1\t1\t0\t\t%\d+\nlast/u);
                else expect(reply).toContain("first\nlast");
                let partial: string;
                switch (damage) {
                  case "header":
                    partial = `0\t${reply.slice(end).replace("last", "old")}`;
                    break;
                  case "missing":
                    partial = reply.slice(end + 1);
                    break;
                  case "screen":
                    partial = reply.slice(0, reply.indexOf("last") + 2);
                    break;
                  case "history":
                    partial = `?\t${reply.slice(reply.indexOf("\t") + 1)}`;
                    break;
                  case "state":
                    partial = reply.replace("\t1\t", "\t?\t");
                    break;
                }
                return { ...result, stdout: new TextEncoder().encode(partial) };
              },
            },
          });
          // Output can look like a status row for this very pane, but for its last field.
          const script =
            damage === "missing"
              ? 'printf "0\\t1\\t1\\t0\\t\\t%s\\nlast\\n" "$TMUX_PANE"; exit 7'
              : "echo first; echo last; exit 7";
          const argv = ["sh", "-c", script];
          const read = async () => {
            if (method === "run") return server.run(argv);
            await using program = await server.spawn(argv);
            expect((await program.wait({ timeoutMs: 10_000 })).exitCode).toBe(7);
            return await program.output();
          };
          const result = await read().catch((error: unknown) => error);
          expect(launches).toBe(1);
          expect(captures).toBe(2);
          if (twice) {
            expect(result).toBeInstanceOf(TmuxTransportError);
            expect(result).toMatchObject({ kind: "protocol", delivery: "replied" });
          } else {
            expect(result).toMatchObject({ lostEnd: false, lostStart: false });
            expect(result).toMatchObject(
              method === "run"
                ? { exitCode: 7, output: "first\nlast" }
                : { ended: true, text: "first\nlast" },
            );
          }
          expect(await programSessions(owner)).toBe(0);
        });
      },
      40_000,
    );
  }

  testProgram(
    "run returns an exit and output without listing unrelated panes",
    async () => {
      await withServer(async (fixtureServer, _directory, fixture) => {
        const commands: string[] = [];
        const server = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: (report) => {
            for (const [name] of report.commands) {
              if (name !== undefined) commands.push(name);
            }
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });

        const result = await server.run(["sh", "-c", "printf answered; exit 7"]);
        expect(result).toMatchObject({ exitCode: 7, output: "answered" });
        expect(commands.filter((name) => name === "respawn-pane")).toHaveLength(1);
        expect(commands.filter((name) => name.startsWith("list-"))).toEqual([]);
        expect(await programSessions(fixtureServer)).toBe(0);

        await using program = await server.spawn(["sleep", "30"]);
        expect(commands).toContain("list-panes");
        expect(program.pane.session?.name).toBe(program.sessionName);
      });
    },
    40_000,
  );

  testProgram(
    "returns only what the program printed, and how it exited",
    async () => {
      await withServer(async (server) => {
        const result = await server.run(["sh", "-c", "printf 'one\\ntwo\\n'; exit 3"]);
        expect(result).toEqual({
          exitCode: 3,
          lostEnd: false,
          lostStart: false,
          output: "one\ntwo",
          signalCode: null,
          success: false,
          timedOut: false,
        });
        // argv reaches the program untouched: no shell expands it, even as one word.
        expect((await server.run(["echo", "a;b", "$HOME", "*"])).output).toBe("a;b $HOME *");
        // A one-word argv is a program name, never a command line for default-shell.
        expect(await server.run(["echo $HOME"]).catch((error: unknown) => error)).toMatchObject({
          exitCode: 127,
          reason: "not-found",
        });
        expect((await server.run(["pwd"], { startDirectory: "/" })).output).toBe("/");
        // tmux's `-c` would fall back to $HOME; this ends the run before the program.
        const missing = await server
          .run(["pwd"], { startDirectory: "/ltx-no-such-directory" })
          .catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(ProgramStartError);
        expect(missing).toMatchObject({ exitCode: 126, reason: "start-directory" });
        // Without one, it starts where this process is, as a child process would.
        expect((await server.run(["pwd", "-P"])).output).toBe(await realpath(process.cwd()));
        expect(
          (await server.run(["sh", "-c", "echo $LTX"], { environment: { LTX: "x y" } })).output,
        ).toBe("x y");
        // A signal's death reads as the signal, as a child process's does. The sh between the
        // program and tmux sees a program's own exit 130 the same way, and so does this.
        expect(await server.run(["sh", "-c", "kill -TERM $$"])).toMatchObject({
          exitCode: null,
          signalCode: "SIGTERM",
          success: false,
        });
        expect(await server.run(["sh", "-c", "exit 130"])).toMatchObject({
          exitCode: null,
          signalCode: "SIGINT",
        });
        // A status above 128 that names no signal is an exit status.
        expect((await server.run(["sh", "-c", "exit 200"])).exitCode).toBe(200);
        // The rendering keeps tabs and trailing spaces and drops colors.
        const rendered = await server.run(["printf", "a\tb  \n\x1b[31mred\x1b[0m\n"]);
        expect(rendered.output).toBe("a\tb  \nred");
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "owns a program to its end: its status, its signal, an instant exit, and only its pane goes",
    async () => {
      await withServer(async (server) => {
        const panes = async (): Promise<string[]> =>
          (await server.panes()).toArray().map((pane) => pane.id);
        const before = await panes();
        expect(before).toHaveLength(1);
        expect(await server.run(["sh", "-c", "exit 7"])).toMatchObject({
          exitCode: 7,
          signalCode: null,
        });
        expect(await server.run(["sh", "-c", "kill -TERM $$"])).toMatchObject({
          exitCode: null,
          signalCode: "SIGTERM",
        });
        // This one is gone before the first read of its pane, so the wait has nothing to wait for.
        expect(await server.run(["true"])).toMatchObject({ exitCode: 0, signalCode: null });
        const program = await server.spawn(["sh", "-c", "exit 7"]);
        expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual({
          exitCode: 7,
          signalCode: null,
        });
        // The dead pane stays for its output until the caller is done with it.
        expect(new Set(await panes())).toEqual(new Set([...before, program.pane.id]));
        await program.kill();
        expect(await panes()).toEqual(before);
        expect(await server.hasSession("program")).toBe(true);
      });
    },
    40_000,
  );

  testProgram(
    "argv reaches the program unread: a space, a $, an empty word, a final ; and a lone word",
    async () => {
      await withServer(async (server, directory) => {
        expect((await server.capabilities()).features["program-argv"].supported).toBe(true);
        // A shell would split this path at its space, and tmux would end the command at its `;`.
        const lone = join(directory, "one word;");
        await writeFile(lone, '#!/bin/sh\necho "lone $#"\n', { mode: 0o755 });
        const cases: (readonly [string[], string])[] = [
          [["printf", "[%s]", "a b", "$HOME", "", "x;"], "[a b][$HOME][][x;]"],
          [[lone], "lone 0"],
        ];
        for (const [argv, printed] of cases) {
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          expect((await server.run(argv)).output).toBe(printed);
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          const program = await server.spawn(argv);
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          await program.wait({ timeoutMs: deadlineMs(10_000) });
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          expect((await program.output()).text).toBe(printed);
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          await program.kill();
        }
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "renders the terminal: colors applied, wrapped lines joined",
    async () => {
      await withServer(async (server) => {
        expect((await server.run(["printf", "\\033[31mred\\033[0m aaa\\rb\\n"])).output).toBe(
          "bed aaa",
        );
        const wide = await server.run(["sh", "-c", "printf '%0300d\\n' 0"], { width: 80 });
        expect(wide.output).toBe("0".repeat(300));
      });
    },
    40_000,
  );

  testProgram(
    "says that rows may be missing when a program ends on the alternate screen",
    async () => {
      await withServer(async (server) => {
        const print = "seq 1 50; printf '\\033[?1049h'";
        const hidden = await server.run(["sh", "-c", `${print}; printf full`]);
        expect(hidden.output.split("\n")).not.toContain("50");
        expect(hidden).toMatchObject({ exitCode: 0, lostEnd: true, lostStart: false });

        const back = await server.run(["sh", "-c", `${print}; printf 'full\\033[?1049l'`]);
        expect(back.output.endsWith("49\n50")).toBe(true);
        expect(back).toMatchObject({ exitCode: 0, lostEnd: false, lostStart: false });
      });
    },
    40_000,
  );

  testProgram(
    "says when output scrolled past the history limit",
    async () => {
      await withServer(async (server) => {
        const result = await server.run(["seq", "1", "3000"], { historyLimit: 1000 });
        expect(result).toMatchObject({ lostEnd: false, lostStart: true });
        expect(result.output.endsWith("2999\n3000")).toBe(true);

        await using program = await server.spawn(["seq", "1", "3000"], { historyLimit: 1000 });
        // Observe the exit independently, before Program.wait can cache it.
        await program.pane.waitForExit({ timeoutMs: 10_000 });
        expect(await program.output()).toEqual({
          ended: true,
          lostEnd: false,
          lostStart: true,
          text: result.output,
        });
      });
    },
    40_000,
  );

  testProgram(
    "output says that its end may be missing once the pane was made lower",
    async () => {
      await withServer(async (owner, directory) => {
        // Fifteen rows with the cursor left on the fourth, and then a wait for a file.
        const script =
          `i=1; while [ $i -le 15 ]; do echo "row$i"; i=$((i+1)); done; printf '\\033[12A'; ` +
          `: > "$0.up"; until [ -e "$0" ]; do sleep 0.05; done; exit 4`;
        for (const [name, rows, kept, lostEnd] of [
          ["same", 20, 15, false],
          ["higher", 30, 15, false],
          ["lower", 6, 6, true],
          // Without the height it started with, a loss cannot be ruled out.
          ["unknown", 20, 15, true],
        ] as const) {
          const file = join(directory, name);
          /* eslint-disable no-await-in-loop -- one pane after the other. */
          const program = await owner.spawn(["sh", "-c", script, file], { height: 20, width: 60 });
          await eventually(
            () => gone(`${file}.up`),
            (waiting) => !waiting,
            10_000,
          );
          await owner.cmd("resize-window", ["-t", program.pane.id, "-y", String(rows)]);
          if (name === "unknown")
            await owner.cmd("set-option", ["-p", "-u", "-t", program.pane.id, HEIGHT_OPTION]);
          await writeFile(file, "");
          expect((await program.wait()).exitCode).toBe(4);
          const screen = await program.output();
          expect(screen).toMatchObject({ ended: true, lostEnd, lostStart: false });
          expect(screen.text.split("\n")).toHaveLength(kept);
          await program.kill();
          /* eslint-enable no-await-in-loop */
        }
      });
    },
    40_000,
  );

  testProgram(
    "a global history-limit of 0 leaves a run its own history, and is reported in another's session",
    async () => {
      await withServer(async (server) => {
        await server.setGlobalOption("session", "history-limit", "0");
        const before = await panesBut(server, "");
        const from = (await server.panes()).one();
        const size = { height: 10, width: 40 };
        const run = await server.run(["sh", "-c", "stty size; seq 3000"], size);
        expect(run).toMatchObject({ lostEnd: false, lostStart: false });
        expect(run.output).toBe(
          `10 40\n${Array.from({ length: 3000 }, (_, i) => i + 1).join("\n")}`,
        );
        const limited = await server.run(["seq", "3000"], { historyLimit: 100 });
        expect(limited).toMatchObject({ lostEnd: false, lostStart: true });
        expect(limited.output.split("\n").length).toBeGreaterThan(60);
        // A pane in someone's session has the history that session gives it.
        for (const placement of ["window", "split"] as const) {
          // eslint-disable-next-line no-await-in-loop -- one pane beside the other at a time.
          const beside = await server.run(["seq", "3000"], { from, placement });
          expect(beside).toMatchObject({ lostEnd: false, lostStart: true });
        }
        expect(await panesBut(server, "")).toEqual(before);
      });
    },
    40_000,
  );

  testProgram(
    "ends a program at its timeout and still reports its output",
    async () => {
      await withServer(async (server) => {
        const started = Date.now();
        const result = await server.run(["sh", "-c", "echo started; sleep 30"], {
          timeoutMs: 2_000,
        });
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(result).toMatchObject({ exitCode: null, output: "started", timedOut: true });
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "an abort ends the program and rejects",
    async () => {
      const controller = new AbortController();
      const reason = new Error("stop");
      await withServer(
        async (server) => {
          const error = await server
            .run(["sleep", "30"], { signal: controller.signal })
            .catch((caught: unknown) => caught);
          expect(error).toBeInstanceOf(TmuxTransportError);
          expect(error).toMatchObject({ delivery: "written", kind: "cancelled", cause: reason });
          expect(await programSessions(server)).toBe(0);
        },
        ({ commands, exitCode }) => {
          // The first exit check follows tmux's acknowledgement of the launch.
          if (
            exitCode === 0 &&
            commands.flat().some((arg) => arg.includes("#{pane_dead_status}"))
          ) {
            controller.abort(reason);
          }
        },
      );
    },
    40_000,
  );

  testProgram(
    "an AbortSignal.timeout ends a run past setup",
    async () => {
      await withServer(async (server) => {
        // Setup adds and removes its own listener first, which Bun before 1.4 takes as the
        // timer's end: https://github.com/oven-sh/bun/pull/37666
        const started = performance.now();
        const error = await server
          .run(["sleep", "30"], { signal: AbortSignal.timeout(1500) })
          .catch((caught: unknown) => caught);
        expect(error).toMatchObject({ delivery: "written", kind: "cancelled" });
        expect(performance.now() - started).toBeLessThan(10_000);
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgramSerial(
    "an instant program is never missed",
    async () => {
      await withServer(async (server) => {
        for (let run = 0; run < 25; run += 1) {
          // eslint-disable-next-line no-await-in-loop -- serial runs, each its own session.
          const result = await server.run(["true"]);
          expect(result.success).toBe(true);
        }
      });
    },
    60_000,
  );

  testProgram(
    "spawn repeats a missing identity read without starting the program twice",
    async () => {
      await withServer(async (owner, directory, fixture) => {
        const raw = new NodeSpawnTransport();
        let captures = 0;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            async execute(request) {
              const result = await raw.execute(request);
              if (!request.commands.some(([name]) => name === "list-sessions")) return result;
              captures++;
              return captures === 1 ? { ...result, stdout: new Uint8Array() } : result;
            },
          },
        });
        const file = join(directory, "starts");
        {
          await using program = await server.spawn(["sh", "-c", 'printf x >> "$1"', "sh", file]);
          expect((await program.wait({ timeoutMs: 10_000 })).exitCode).toBe(0);
          expect(program.pane.session?.name).toBe(program.sessionName);
        }
        expect(captures).toBe(2);
        expect(await readFile(file, "utf8")).toBe("x");
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  testWithVim(
    "a spawned program is driven by keys sent at once",
    async () => {
      await withServer(async (server, directory) => {
        const file = join(directory, "notes.txt");
        await writeFile(file, "x\n");
        await using vim = await server.spawn(["vim", "-Nu", "NONE", "-i", "NONE", "-n", file]);
        await vim.pane.sendKeys("ggOfrom keys", { enter: false });
        await vim.pane.sendKeys("Escape", { enter: false });
        await vim.pane.sendKeys(":wq");
        expect(await vim.wait({ timeoutMs: 10_000 })).toEqual({ exitCode: 0, signalCode: null });
        expect(await readFile(file, "utf8")).toBe("from keys\nx\n");
      });
    },
    40_000,
  );

  testProgram(
    "a wait that gives up leaves the program running",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "30"]);
        await rejects(program.wait({ timeoutMs: 200 }), WaitTimeoutError);
        // An abort mid-wait wakes the loop; its next read must not report the abort as unsent.
        const cancelled = await program
          .wait({ signal: AbortSignal.timeout(300) })
          .catch((error: unknown) => error);
        expect(cancelled).toBeInstanceOf(TmuxTransportError);
        expect(cancelled).toMatchObject({ delivery: "replied", kind: "cancelled" });
        expect((await program.pane.refreshed()).dead).toBe(false);
        await program.kill();
        await program.kill();
        expect(await server.hasSession(program.sessionName)).toBe(false);
      });
    },
    40_000,
  );

  testProgram(
    "a pane killed from outside fails the wait",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["sleep", "30"]);
        await server.cmd("kill-session", ["-t", `=${program.sessionName}`]);
        await rejects(program.wait({ timeoutMs: 5_000 }), ObjectNotFoundError);
      });
    },
    40_000,
  );

  testProgram(
    "a stream returns every byte, including the last write",
    async () => {
      await withServer(async (server) => {
        const want = `${Array.from({ length: 2000 }, (_, index) => String(index + 1)).join("\r\n")}\r\nend\r\n`;
        for (let run = 0; run < 5; run += 1) {
          // eslint-disable-next-line no-await-in-loop -- serial runs, each its own session.
          await using program = await server.spawn(["sh", "-c", "seq 1 2000; echo end"], {
            stream: true,
          });
          let text = "";
          // eslint-disable-next-line no-await-in-loop -- one stream at a time.
          for await (const chunk of program.stream()) text += chunk;
          expect(text).toBe(want);
        }
        expect(await programSessions(server)).toBe(0);
      });
    },
    60_000,
  );

  testProgram(
    "a stream yields while the program runs",
    async () => {
      await withServer(async (server, directory) => {
        // The last line waits up to 10 s for a file the reader makes only once
        // the first line has arrived, so it comes after only if streaming works.
        const gate = join(directory, "gate");
        const script =
          'echo first; i=0; while [ ! -e "$0" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done; [ -e "$0" ] && echo last';
        await using program = await server.spawn(["sh", "-c", script, gate], { stream: true });
        let text = "";
        for await (const chunk of program.stream()) {
          text += chunk;
          if (text.includes("first") && !text.includes("last")) await writeFile(gate, "");
        }
        expect(text).toBe("first\r\nlast\r\n");
      });
    },
    40_000,
  );

  testProgram(
    "rejects an empty argv and a bad variable name before tmux sees them",
    async () => {
      await withServer(async (server) => {
        await rejects(server.run([""]), TypeError);
        await rejects(server.run(["true"], { environment: { "A=B": "x" } }), TypeError);
        // A caller without types can pass anything.
        const loose = server as unknown as {
          run(argv: unknown, options?: unknown): Promise<unknown>;
          spawn(argv: unknown, options?: unknown): Promise<unknown>;
        };
        await rejects(
          loose.run(["echo", 1]),
          new TypeError("argv[1] must be a string, not number"),
        );
        await rejects(loose.spawn([null]), new TypeError("argv[0] must be a string, not null"));
        await rejects(loose.run("echo hi"), new TypeError("argv must be an array of strings"));
        await rejects(
          loose.run(["true"], { startDirectory: 5 }),
          new TypeError('Server.run: option "startDirectory" must be string, not number'),
        );
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "refuses text tmux cannot carry in argv, a variable or the directory before tmux sees it",
    async () => {
      let asked = 0;
      let refusing = false;
      await withServer(
        async (server) => {
          const lone = "\ud800";
          refusing = true;
          for (const [refused, message] of [
            [() => server.run(["printf", "a\0b"]), "argv[1] must not contain a NUL"],
            [() => server.spawn(["printf", "a\0b"]), "argv[1] must not contain a NUL"],
            [() => server.run([`x${lone}`]), "argv[0] must be well-formed Unicode"],
            [
              () => server.run(["true"], { environment: { A: "b\0" } }),
              "environment variable A must not contain a NUL",
            ],
            [
              () => server.run(["true"], { environment: { A: lone } }),
              "environment variable A must be well-formed Unicode",
            ],
            [
              () => server.run(["true"], { environment: { "A\0": "b" } }),
              'environment variable name "A\\u0000" is not valid',
            ],
            [
              () => server.run(["true"], { startDirectory: "/tmp\0" }),
              "startDirectory must not contain a NUL",
            ],
          ] as const) {
            // eslint-disable-next-line no-await-in-loop -- one refusal at a time.
            await rejects(refused(), new TypeError(message));
          }
          // Each was refused here, so tmux was asked nothing and made nothing.
          expect(asked).toBe(0);
          refusing = false;
          expect(await programSessions(server)).toBe(0);
        },
        () => {
          if (refusing) asked += 1;
        },
      );
    },
    40_000,
  );

  testProgram(
    "a program that never ran is an error, and one that exits 127 is not",
    async () => {
      await withServer(async (server, directory) => {
        const missing = await server.run(["ltx-no-such-program"]).catch((error: unknown) => error);
        expect(missing).toBeInstanceOf(ProgramStartError);
        expect(missing).toMatchObject({ exitCode: 127, reason: "not-found" });
        const plain = join(directory, "plain");
        await writeFile(plain, "echo never\n");
        for (const unrunnable of [plain, directory]) {
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          expect(await server.run([unrunnable]).catch((error: unknown) => error)).toMatchObject({
            exitCode: 126,
            reason: "not-executable",
          });
        }
        // On PATH, an unexecutable file is 126 as exec says, and a script whose interpreter
        // is missing gets past the check to exec's own 127.
        const bin = join(directory, "bin");
        await mkdir(bin);
        await writeFile(join(bin, "ltx-unexecutable"), "echo never\n", { mode: 0o644 });
        await writeFile(join(bin, "ltx-no-interpreter"), "#!/ltx-no-such-interpreter\n", {
          mode: 0o755,
        });
        const path = { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` };
        // tmux gives a pane its client's PATH over one passed with -e; the wrapper sets this one.
        expect((await server.run(["sh", "-c", 'echo "$PATH"'], { environment: path })).output).toBe(
          path.PATH,
        );
        expect(
          await server
            .run(["ltx-unexecutable"], { environment: path })
            .catch((error: unknown) => error),
        ).toMatchObject({ exitCode: 126, reason: "not-executable" });
        expect((await server.run(["ltx-no-interpreter"], { environment: path })).exitCode).toBe(
          127,
        );
        // A program's own 127 is its status, and a builtin with a binary runs the binary.
        expect((await server.run(["sh", "-c", "exit 127"])).exitCode).toBe(127);
        expect((await server.run(["true"])).success).toBe(true);
        // A spawn starts, then its wait and its stream end with the error, after the complaint.
        await using unstarted = await server.spawn(["ltx-no-such-program"], { stream: true });
        let streamed = "";
        const ended = await (async () => {
          for await (const chunk of unstarted.stream()) streamed += chunk;
        })().catch((error: unknown) => error);
        expect(ended).toBeInstanceOf(ProgramStartError);
        expect(streamed).toContain("ltx-no-such-program: not found");
        expect(streamed).not.toContain("libtmux-ran-");
        await rejects(unstarted.wait(), ProgramStartError);
        await rejects(unstarted.wait(), { reason: "not-found" });

        const reader = unstarted.stream();
        expect((await reader.next()).value).toContain("ltx-no-such-program");
        const failure = reader.next().catch((error: unknown) => error);
        await reader.return();
        expect(await failure).toBe(ended);
      });
    },
    40_000,
  );

  testProgram(
    "an argv[0] with = in it is a program name, not an assignment",
    async () => {
      await withServer(async (server, directory) => {
        const path = { PATH: `${directory}:${process.env.PATH ?? ""}` };
        for (const environment of [{}, { ...path, X: "1" }]) {
          // eslint-disable-next-line no-await-in-loop -- one run at a time.
          await rejects(server.run(["FOO=bar"], { environment }), {
            code: "ProgramStartError",
            reason: "not-found",
          });
        }
        await writeFile(join(directory, "FOO=bar"), '#!/bin/sh\necho "$X$1 ${FOO-unset}"\n', {
          mode: 0o700,
        });
        const ran = await server.run(["FOO=bar", "a b"], { environment: { ...path, X: "1" } });
        expect(ran.output).toBe("1a b unset");
      });
    },
    40_000,
  );

  testProgram(
    "refuses a bad size, limit, or timeout before anything is created",
    async () => {
      await withServer(async (server) => {
        await rejects(server.run(["true"], { width: 0 }), TypeError);
        await rejects(server.run(["true"], { historyLimit: Number.NaN }), TypeError);
        // tmux's own ceiling, INT_MAX, refused here rather than after the session exists.
        await rejects(server.run(["true"], { historyLimit: 2 ** 31 }), TypeError);
        await rejects(server.run(["true"], { timeoutMs: -1 }), TypeError);
        // A cast past the type: nothing would read a spawn's stderr file.
        const runOnly = { separateStderr: true } as SpawnOptions;
        await rejects(server.spawn(["true"], runOnly), TypeError);
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "ends a program that ignores SIGHUP, on kill and at a timeout",
    async () => {
      await withServer(async (server) => {
        // Ignores the pty's SIGHUP and the first SIGTERM, so only the SIGKILL ends it.
        const stubborn = ["sh", "-c", "trap '' HUP TERM; echo ready; sleep 30"];
        await using program = await server.spawn(stubborn);
        // Its traps are set once it says so. A kill before that tests nothing.
        await program.pane.waitForText("ready", { timeoutMs: 10_000 });
        expect(await program.output()).toEqual({
          ended: false,
          lostEnd: false,
          lostStart: false,
          text: "ready",
        });
        const pid = await panePid(server, program.pane.id);
        expect(processExists(pid)).toBe(true);
        await program.kill();
        expect(processExists(pid)).toBe(false);
        // The signal tmux names for the whole group, where the wrapper left no status.
        expect(await program.wait()).toEqual({ exitCode: null, signalCode: "SIGKILL" });

        const result = await server.run(stubborn, { timeoutMs: 2_000 });
        expect(result).toMatchObject({ output: "ready", timedOut: true });
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "live programs hold no slot of the server's ceiling",
    async () => {
      await withServer(async (_server, _directory, fixture) => {
        const server = new Server({
          environment: fixture.controllerEnvironment,
          maxInFlight: 1,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const programs = [
          await server.spawn(["sleep", "30"]),
          await server.spawn(["sleep", "30"]),
          await server.spawn(["sleep", "30"]),
        ];
        expect(await programSessions(server)).toBe(3);
        await Promise.all(programs.map((program) => program.kill()));
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  for (const [child, script] of Object.entries(LEAVES_A_CHILD)) {
    testProgram(
      `reports the exit of a program whose child holds the terminal and ${child}`,
      async () => {
        await withServer(async (server) => {
          const argv = ["sh", "-c", script];
          const exit = { exitCode: 4, signalCode: null };
          const started = performance.now();
          const limited = await server.run(argv, { timeoutMs: deadlineMs(10_000) });
          expect(limited).toMatchObject({ ...exit, lostEnd: false, timedOut: false });
          expect(await server.run(argv)).toMatchObject({ ...exit, lostEnd: false });
          const program = await server.spawn(argv, { stream: true });
          expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual(exit);
          expect(await program.output()).toMatchObject({ ended: true, lostEnd: false });
          // Ends at the program's own last write, which its child's do not delay.
          let first = "";
          for await (const chunk of program.stream()) first ||= chunk;
          expect(first).toStartWith("1\r\n2\r\n");
          await program.kill();
          expect(await programSessions(server)).toBe(0);
          // Each child that writes for so long would hold back an exit read from a dead pane only.
          expect(performance.now() - started).toBeLessThan(deadlineMs(25_000));
        });
      },
      90_000,
    );
  }

  testProgram(
    "an exit counts while the terminal is open, and a kill ends what is left of the group",
    async () => {
      const signals: string[] = [];
      await withServer(
        async (server, directory) => {
          const exit = { exitCode: 4, signalCode: null };
          // `timeout` takes its child out of the group, so a kill finds nothing to wait for.
          const elsewhere = LEAVES_A_CHILD["wrote without a pause before the exit"];
          const program = await endedOpen(server, ["sh", "-c", elsewhere], exit);
          signals.length = 0;
          await program.kill();
          expect(signals).toEqual([]);

          // This child stays in the group, and only SIGKILL ends it before it is done.
          const file = join(directory, "child");
          const child =
            "trap '' HUP TERM; echo $$ > \"$1\"; i=0; " +
            "while [ $i -lt 300000 ]; do echo bg; i=$((i+1)); done; exec sleep 20";
          const beside = `sh -c "$0" sh "$1" & sleep 0.3; exit 4`;
          const other = await endedOpen(server, ["sh", "-c", beside, child, file], exit);
          const pid = Number(await readFile(file, "utf8"));
          expect(processExists(pid)).toBe(true);
          await other.kill();
          expect(new Set(signals)).toEqual(new Set(["TERM", "KILL"]));
          expect(processExists(pid)).toBe(false);
          expect(await programSessions(server)).toBe(0);
        },
        ({ commands }) => {
          // The command that starts a program names a signal too, for its lease to send.
          if (commands.length > 1) return;
          const sent = /kill -s (TERM|KILL) /u.exec(commands.flat().join(" "))?.[1];
          if (sent !== undefined) signals.push(sent);
        },
      );
    },
    90_000,
  );

  testProgram(
    "a program whose end is unproven is reported while its child writes on",
    async () => {
      await withServer(async (server) => {
        // SIGKILL to the group ends the wrapper before its mark; the child is in another group.
        const script = "echo hi; timeout -s KILL 30 yes bg & sleep 0.3; kill -s KILL 0";
        const exit = { exitCode: null, signalCode: "SIGKILL" };
        const started = performance.now();
        const result = await server.run(["sh", "-c", script]);
        expect(result).toMatchObject({ ...exit, lostEnd: true, timedOut: false });
        await using program = await server.spawn(["sh", "-c", script], { stream: true });
        let first = "";
        const reading = (async () => {
          for await (const chunk of program.stream()) first ||= chunk;
        })();
        await rejects(reading, OutputLostError);
        expect(first).toStartWith("hi\r\n");
        expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual(exit);
        expect(await program.output()).toMatchObject({ ended: true, lostEnd: true });
        // Neither the run nor the stream waited for a child to end.
        expect(performance.now() - started).toBeLessThan(25_000);
      });
    },
    60_000,
  );

  testProgram(
    "a copy that grows as fast as it is read does not hold its stream open",
    async () => {
      let copy = "";
      await withServer(
        async (server) => {
          // No mark ends this copy, and each piece read is followed by one more.
          const argv = ["sh", "-c", "echo hi; kill -s KILL 0"];
          await using program = await server.spawn(argv, { stream: true });
          let pieces = 0;
          const reading = (async () => {
            for await (const _ of program.stream()) {
              pieces += 1;
              await appendFile(copy, "more\r\n");
            }
          })();
          await rejects(reading, OutputLostError);
          expect(pieces).toBeGreaterThan(1);
        },
        ({ commands }) => {
          const pipe = commands.find(([name]) => name === "pipe-pane")?.at(-1);
          copy ||= /cat >> '([^']+)'/u.exec(pipe ?? "")?.[1] ?? "";
        },
      );
    },
    40_000,
  );

  testProgram(
    "a wait whose time ends before the output settled still reports the exit tmux shows",
    async () => {
      await withServer(async (server) => {
        const script = "timeout -s KILL 30 yes bg & sleep 0.3; kill -s KILL 0";
        let shown: string | undefined;
        for (let tries = 0; shown !== "0||9" && tries < 10; tries += 1) {
          // eslint-disable-next-line no-await-in-loop -- only until the terminal stays open.
          await using program = await server.spawn(["sh", "-c", script]);
          // eslint-disable-next-line no-await-in-loop -- as above.
          shown = await eventually(
            () => deathOf(server, program.pane),
            (seen) => seen !== "0||",
            10_000,
          );
          // Without the run's mark, output has half a second to arrive. This wait has less.
          const exit = { exitCode: null, signalCode: "SIGKILL" };
          // eslint-disable-next-line no-await-in-loop -- as above.
          expect(await program.wait({ timeoutMs: 50 })).toEqual(exit);
        }
        expect(shown).toBe("0||9");
      });
    },
    60_000,
  );

  testProgram(
    "concurrent kills all wait for the same end",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "30"]);
        await Promise.all([program.kill(), program.kill(), program.kill()]);
        expect(await server.hasSession(program.sessionName)).toBe(false);
        await rejects(program.output(), ObjectNotFoundError);
      });
    },
    40_000,
  );

  testProgram(
    "a wait after kill returns the exit kill read before it removed the pane",
    async () => {
      await withServer(async (server) => {
        // Ended by the kill's SIGTERM.
        const running = await server.spawn(["sleep", "30"]);
        await running.kill();
        expect(await programSessions(server)).toBe(0);
        expect(await running.wait()).toEqual({ exitCode: null, signalCode: "SIGTERM" });
        // Ended on its own before the kill, and never waited for.
        const done = await server.spawn(["sh", "-c", "exit 3"]);
        const status = (pane: Pane): Promise<string | undefined> =>
          server
            .cmd("display-message", ["-p", "-t", pane.id, "#{pane_dead_status}"])
            .then(([line]) => line);
        expect(
          await eventually(
            () => status(done.pane),
            (seen) => seen === "3",
            5_000,
          ),
        ).toBe("3");
        await done.kill();
        expect(await done.wait()).toEqual({ exitCode: 3, signalCode: null });
        // A program that never ran still rejects with why.
        const missing = await server.spawn(["/nonexistent-ltx-program"]);
        expect(
          await eventually(
            () => status(missing.pane),
            (seen) => seen === "127",
            5_000,
          ),
        ).toBe("127");
        await missing.kill();
        await rejects(missing.wait(), ProgramStartError);
      });
    },
    40_000,
  );

  testProgram(
    "an exit whose event comes while the status is read is read again at once",
    async () => {
      await withServer(async (owner, directory, fixture) => {
        const ended = Promise.withResolvers<void>();
        const reading = Promise.withResolvers<void>();
        const answered = Promise.withResolvers<void>();
        let released = 0;
        let holding = true;
        let next = 0;
        const server = serverThrough(fixture, async (request, native) => {
          if (request.commands.some(([name, ...args]) => name === "wait-for" && args[0] === "-E")) {
            return native(request).finally(ended.resolve);
          }
          if (!readsStatus(request)) return native(request);
          if (!holding) {
            next ||= performance.now();
            return native(request);
          }
          holding = false;
          // tmux answers that the program runs, and the answer arrives after the exit's event.
          const result = await native(request);
          reading.resolve();
          await answered.promise;
          released = performance.now();
          return result;
        });
        const file = join(directory, "go");
        const program = await server.spawn([
          "sh",
          "-c",
          'until [ -e "$0" ]; do sleep 0.05; done; exit 7',
          file,
        ]);
        const waiting = program.wait({ timeoutMs: deadlineMs(20_000) });
        await reading.promise;
        await writeFile(file, "");
        await ended.promise;
        expect(await deathOf(owner, program.pane)).toBe("1|7|");
        answered.resolve();
        expect(await waiting).toEqual({ exitCode: 7, signalCode: null });
        // The read each second would come that much later.
        expect(next - released).toBeLessThan(900);
        await program.kill();
      });
    },
    40_000,
  );

  testProgram(
    "a wait that sleeps through a kill resolves with the exit the kill read",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        let reads = 0;
        const { cutWatch, server } = cuttableServer(fixture, () => {
          reads += 1;
        });
        const program = await server.spawn(["sleep", "30"]);
        cutWatch();
        reads = 0;
        const waiting = program.wait({ timeoutMs: deadlineMs(20_000) });
        // With its exit watch gone the wait sleeps a second after each read, longer than the kill takes.
        expect(
          await eventually(
            () => Promise.resolve(reads),
            (seen) => seen >= 2,
            10_000,
          ),
        ).toBe(2);
        await program.kill();
        expect(await programSessions(server)).toBe(0);
        expect(await waiting).toEqual({ exitCode: null, signalCode: "SIGTERM" });
      });
    },
    40_000,
  );

  testProgram(
    "a kill that finds the pane dead before its status waits for the status",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const native = new NodeSpawnTransport();
        let early = false;
        const server = new Server({
          engine: {
            async execute(request) {
              const result = await native.execute(request);
              const status = request.commands.some((command) =>
                command.at(-1)?.includes("#{pane_dead_status}"),
              );
              if (!early || !status) return result;
              // tmux closes the pane's pty a moment before it has the status; answer as it does then.
              early = false;
              const line = Buffer.from(result.stdout).toString("utf8");
              expect(line).toContain("\t1\t3\t");
              return { ...result, stdout: Buffer.from(line.replace("\t1\t3\t", "\t1\t\t")) };
            },
          },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const program = await server.spawn(["sh", "-c", "exit 3"]);
        const status = (): Promise<string | undefined> =>
          server
            .cmd("display-message", ["-p", "-t", program.pane.id, "#{pane_dead_status}"])
            .then(([line]) => line);
        expect(await eventually(status, (seen) => seen === "3", 5_000)).toBe("3");
        early = true;
        await program.kill();
        expect(early).toBe(false);
        expect(await program.wait()).toEqual({ exitCode: 3, signalCode: null });
      });
    },
    40_000,
  );

  testProgram(
    "a status reply that tmux cut short is read again, and never reads as a respawn",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        let cuts = 0;
        const server = serverThrough(fixture, async (request, native) => {
          const result = await native(request);
          if (cuts === 0 || !readsStatus(request)) return result;
          cuts -= 1;
          // At its limit tmux gives 0 for the match it is in, then nothing from the next `#{` on.
          const [id = ""] = Buffer.from(result.stdout).toString("utf8").split("\t");
          return { ...result, stdout: Buffer.from(`${id}\t0\t\n`) };
        });
        const exits = await server.spawn(["sh", "-c", "sleep 1; exit 7"]);
        cuts = 2;
        expect(await exits.wait({ timeoutMs: deadlineMs(10_000) })).toMatchObject({ exitCode: 7 });
        expect(cuts).toBe(0);
        await exits.kill();

        const program = await server.spawn(["sleep", "30"]);
        const pid = await panePid(owner, program.pane.id);
        // A kill that never learns how the pane stands must not say the program is gone.
        cuts = Number.POSITIVE_INFINITY;
        await rejects(program.kill(), { kind: "protocol", name: "TmuxTransportError" });
        expect(processExists(pid)).toBe(true);
        cuts = 2;
        await program.kill();
        expect(processExists(pid)).toBe(false);
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a kill whose signal or removal tmux cut short sends it again",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        // tmux at its limit leaves the format it is in, and all from the next `#{` on, empty.
        const signalCuts = [
          // Stopped as it checks the run's mark, then as it reads the pid.
          (script: string) => script.split("#{", 1)[0]!,
          (script: string) => {
            const [head = "", rest = ""] = script.split(/#\{&&:#\{pane_tty\},.*?\}\}\}/u);
            return `${head}1${rest.split("#{", 1)[0]!}${/ :; else[^#]*/u.exec(rest)![0]}`;
          },
        ];
        const removalCuts = [() => "0"];
        const server = serverThrough(fixture, (request, native) => {
          // The connection's own version check comes first.
          const [guard, [name, ...args] = [""], ...rest] = request.commands;
          const at = args.findIndex((arg) => arg.includes("#{pane_start_command}"));
          const check = args[at];
          if (name !== "if-shell" || check === undefined) return native(request);
          const cut = (args[0] === "-F" ? removalCuts : signalCuts).shift();
          if (cut === undefined) return native(request);
          return native({
            ...request,
            commands: [guard, [name, ...args.with(at, cut(check))], ...rest],
          });
        });
        const program = await server.spawn(["sleep", "30"]);
        const pid = await panePid(owner, program.pane.id);
        await program.kill();
        expect([...signalCuts, ...removalCuts]).toEqual([]);
        expect(processExists(pid)).toBe(false);
        expect(await programSessions(owner)).toBe(0);
        expect(await program.wait()).toEqual({ exitCode: null, signalCode: "SIGTERM" });
      });
    },
    40_000,
  );

  testProgram(
    "a kill that gets no answer from tmux rejects, and can be tried again",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        let stalled = false;
        const server = serverThrough(fixture, (request, native) => {
          if (!stalled) return native(request);
          return Promise.reject(
            new TmuxTransportError("command timed out", {
              delivery: "indeterminate",
              kind: "timeout",
            }),
          );
        });
        const program = await server.spawn(["sleep", "30"]);
        const pid = await panePid(owner, program.pane.id);
        stalled = true;
        await rejects(program.kill(), { kind: "timeout", name: "TmuxTransportError" });
        expect(processExists(pid)).toBe(true);
        stalled = false;
        await program.kill();
        expect(processExists(pid)).toBe(false);
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a kill waits once for an answer longer than its grace, and never without a limit",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        const limits: (number | undefined)[] = [];
        let silent = false;
        const server = serverThrough(
          fixture,
          async (request, native) => {
            if (!silent) return native(request);
            limits.push(request.timeoutMs);
            await new Promise((resolve) => setTimeout(resolve, 2_100));
            throw new TmuxTransportError("command timed out", {
              delivery: "indeterminate",
              kind: "timeout",
            });
          },
          null,
        );
        const program = await server.spawn(["sleep", "30"]);
        silent = true;
        await rejects(program.kill(), { kind: "timeout", name: "TmuxTransportError" });
        expect(limits).toEqual([30_000]);
        silent = false;
        await program.kill();
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a signal tmux did not confirm in time is not sent twice",
    async () => {
      await withServer(async (_owner, directory, fixture) => {
        let lost = 0;
        const server = serverThrough(fixture, async (request, native) => {
          const reply = await native(request);
          if (!request.commands.some((command) => command.some((arg) => arg.includes("-s TERM")))) {
            return reply;
          }
          lost += 1;
          throw new TmuxTransportError("command timed out", {
            delivery: "indeterminate",
            kind: "timeout",
          });
        });
        // The program takes half a second to end after the signal, and counts each one.
        const file = join(directory, "signals");
        const script =
          `trap 'echo T >> "$0"; n=0' TERM; i=0; while [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); ` +
          `[ -z "$n" ] || n=$((n+1)); [ "\${n:-0}" -lt 5 ] || exit 3; done`;
        const program = await server.spawn(["sh", "-c", script, file]);
        await program.kill();
        expect(lost).toBe(1);
        expect(await readFile(file, "utf8")).toBe("T\n");
        expect(await program.wait()).toEqual({ exitCode: 3, signalCode: null });
      });
    },
    40_000,
  );

  testProgram(
    "a pane respawned beside its removal is either refused or kept",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        let accepted: Promise<boolean> | undefined;
        const server = serverThrough(fixture, (request, native) => {
          const removes = request.commands.some(
            ([name, flag, ...args]) =>
              name === "if-shell" &&
              flag === "-F" &&
              args.some((arg) => /^'?kill-pane|; '?kill-pane/u.test(arg)),
          );
          if (!removes || accepted !== undefined) return native(request);
          const removed = native(request);
          // While the hook holds what follows a command of the removal.
          accepted = new Promise((resolve) => setTimeout(resolve, 200)).then(() =>
            owner.cmd("respawn-pane", ["-k", "-t", program.pane.id, "exec sleep 60"]).then(
              () => true,
              () => false,
            ),
          );
          return removed;
        });
        const program = await server.spawn(["sh", "-c", "exit 3"]);
        await program.wait({ timeoutMs: deadlineMs(10_000) });
        await owner.cmd("set-hook", ["-g", "after-display-message", "run-shell 'sleep 0.5'"]);
        await program.kill();
        const kept = (await panesBut(owner, "")).some((pane) =>
          pane.startsWith(`${program.pane.id} `),
        );
        expect(accepted).toBeDefined();
        expect(kept).toBe((await accepted) === true);
      });
    },
    40_000,
  );

  testProgram(
    "a pane emptied under a running program is not waited on as if the program still ran",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "30"]);
        await server.cmd("respawn-pane", ["-k", "-E", "-t", program.pane.id]);
        const waited = program.wait({ timeoutMs: deadlineMs(10_000) });
        if (tmuxReaches("3.8a")) {
          // tmux reports no end for the program, and an empty pane is someone else's.
          await rejects(waited, ObjectNotFoundError);
          await rejects(program.output(), ObjectNotFoundError);
          await program.kill();
          expect(await programSessions(server)).toBe(1);
        } else {
          expect(await waited).toEqual({ exitCode: null, signalCode: "SIGHUP" });
          await program.kill();
          expect(await programSessions(server)).toBe(0);
        }
      });
    },
    40_000,
  );

  testProgram(
    "a pane that a hook empties as the program ends counts as respawned",
    async () => {
      await withServer(async (server) => {
        // Only once, as an emptied pane could end again.
        await server.cmd("set-hook", [
          "-g",
          "pane-died",
          "if-shell -F '#{!=:#{@once},1}' { set-option -p @once 1 ; respawn-pane -k -E }",
        ]);
        const argv = ["sh", "-c", "echo mine; exit 7"];
        await rejects(server.run(argv, { timeoutMs: deadlineMs(10_000) }), ObjectNotFoundError);
        const program = await server.spawn(argv, { stream: true });
        const text: string[] = [];
        const reading = (async () => {
          for await (const chunk of program.stream()) text.push(chunk);
        })();
        await rejects(reading, ObjectNotFoundError);
        expect(text.join("")).toBe("mine\r\n");
        await rejects(program.output(), ObjectNotFoundError);
        await program.kill();
        // Both panes are the hook's now.
        expect(await programSessions(server)).toBe(2);
      });
    },
    40_000,
  );

  for (const read of ["wait", "output"] as const) {
    testProgram(
      `${read} takes an answer from just before the program's end for no respawn`,
      async () => {
        await withServer(async (_owner, directory, fixture) => {
          const go = join(directory, "go");
          const ended = Promise.withResolvers<void>();
          let pid = "";
          const server = serverThrough(fixture, async (request, native) => {
            const result = native(request);
            if (request.commands.some(([name, ...args]) => name === "wait-for" && args[0] === "-E"))
              void result.then(() => ended.resolve());
            if (pid === "" || !readsStatus(request)) return result;
            // tmux closes the terminal a moment before it has the status, and gives no pid then.
            const answer = await result;
            const text = Buffer.from(answer.stdout).toString("utf8");
            expect(text).toContain(`\t${pid}\t`);
            const stdout = Buffer.from(text.replaceAll(`\t${pid}\t`, "\t\t"));
            pid = "";
            await writeFile(go, "");
            await ended.promise;
            await new Promise((resolve) => setTimeout(resolve, 100));
            return { ...answer, stdout };
          });
          const script = 'until [ -e "$0" ]; do sleep 0.05; done; exit 5';
          await using program = await server.spawn(["sh", "-c", script, go]);
          pid = String(await panePid(server, program.pane.id));
          if (read === "output") expect((await program.output()).ended).toBe(false);
          const exit = await program.wait({ timeoutMs: deadlineMs(10_000) });
          expect(exit).toEqual({ exitCode: 5, signalCode: null });
          expect(pid).toBe("");
        });
      },
      40_000,
    );
  }

  testProgram(
    "a wait that finds its pane respawned ends the exit watch",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        let watches = 0;
        const server = serverThrough(fixture, async (request, native) => {
          const watching = request.commands.some(
            ([name, ...args]) => name === "wait-for" && args.includes("-E"),
          );
          if (watching) watches += 1;
          return native(request).finally(() => {
            if (watching) watches -= 1;
          });
        });
        const program = await server.spawn(["sleep", "30"]);
        expect(watches).toBe(1);
        await owner.cmd("respawn-pane", ["-k", "-t", program.pane.id, "exec sleep 60"]);
        await rejects(program.wait({ timeoutMs: deadlineMs(10_000) }), ObjectNotFoundError);
        // Its tmux client would otherwise wait for the other program, and hold this process.
        expect(
          await eventually(
            () => Promise.resolve(watches),
            (left) => left === 0,
            2_000,
          ),
        ).toBe(0);
        await program.kill();
      });
    },
    40_000,
  );

  testProgram(
    "a start that fails after its launch ends a program that ignores SIGHUP",
    async () => {
      await withServer(async (owner, directory, fixture) => {
        const file = join(directory, "pid");
        const failed = new Error("reply lost");
        const server = serverThrough(fixture, async (request, native) => {
          const confirms = request.commands.some(
            ([name, channel]) =>
              name === "wait-for" && channel?.startsWith("libtmux-program-started-") === true,
          );
          if (!confirms) return native(request);
          // Once the program has said it ignores the signal.
          expect(
            await eventually(
              () => gone(file),
              (missing) => !missing,
              10_000,
            ),
          ).toBe(false);
          throw failed;
        });
        const script = `trap '' HUP; echo $$ > "$0.new"; mv "$0.new" "$0"; exec sleep 30`;
        await rejects(server.spawn(["sh", "-c", script, file]), failed);
        expect(processExists(Number(await readFile(file, "utf8")))).toBe(false);
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  for (const place of ["a session", "a session without a history", "a window"] as const) {
    testProgram(
      `an abort ends a start in ${place} at any step that tmux does not answer`,
      async () => {
        await withServer(async (owner, _directory, fixture) => {
          const pid = Number((await owner.cmd("display-message", ["-p", "#{pid}"]))[0]);
          const daemon = pausable(pid);
          if (place === "a session without a history") {
            await owner.setGlobalOption("session", "history-limit", "0");
          }
          let step = 0;
          let stopAt = 0;
          let silence = (): void => undefined;
          const server = serverThrough(
            fixture,
            (request, native) => {
              step += 1;
              if (step === stopAt) silence();
              return native(request);
            },
            null,
          );
          const from = (await server.panes()).toArray()[0];
          const options = {
            orphanAfterMs: null,
            ...(place === "a window" && from !== undefined ? { from } : {}),
          };
          step = 0;
          const whole = await server.spawn(["sleep", "30"], options);
          const steps = step;
          await whole.kill();
          expect(steps).toBeGreaterThan(3);
          const reason = new Error("enough");
          for (stopAt = 1; stopAt <= steps; stopAt += 1) {
            step = 0;
            const abort = new AbortController();
            let aborted = 0;
            silence = () => {
              daemon.pause();
              setTimeout(() => {
                aborted = performance.now();
                abort.abort(reason);
              }, 100);
            };
            // eslint-disable-next-line no-await-in-loop -- one start after the other.
            const failure = await server
              .spawn(["sleep", "30"], { ...options, signal: abort.signal })
              .then(
                () => undefined,
                (error: unknown) => error,
              )
              .finally(daemon.resume);
            expect(failure).toMatchObject({ cause: reason, kind: "cancelled" });
            expect(performance.now() - aborted).toBeLessThan(8_000);
          }
          // tmux still does what it was sent, and no program outlives that.
          const command = "#{pane_current_command}";
          const running = await eventually(
            () => owner.cmd("list-panes", ["-a", "-f", `#{==:${command},sleep}`, "-F", command]),
            (panes) => panes.length === 0,
            10_000,
          );
          expect(running).toEqual([]);
        });
      },
      90_000,
    );
  }

  testProgram(
    "a start that tmux does not answer takes one limit, and names what may remain",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        const pid = Number((await owner.cmd("display-message", ["-p", "#{pid}"]))[0]);
        const daemon = pausable(pid);
        let stopped = 0;
        const server = serverThrough(
          fixture,
          (request, native) => {
            if (stopped === 0 && request.commands.some(([name]) => name === "new-session")) {
              stopped = performance.now();
              daemon.pause();
            }
            return native(request);
          },
          4_000,
        );
        const failure = await server
          .spawn(["sleep", "30"])
          .then(
            () => undefined,
            (error: unknown) => error,
          )
          .finally(daemon.resume);
        // One limit and a second to look for the pane; each step once had a limit of its own.
        expect(performance.now() - stopped).toBeLessThan(7_500);
        expect(failure).toMatchObject({ kind: "timeout" });
        const mark = /pane_start_command holds (libtmux-ran-\S+)$/u.exec(String(failure))?.[1];
        const find = [
          "-a",
          "-f",
          `#{m:*${mark ?? "?"}*,#{pane_start_command}}`,
          "-F",
          "#{pane_id}",
        ];
        const left = await eventually(
          () => owner.cmd("list-panes", find),
          (panes) => panes.length === 1,
          5_000,
        );
        expect(left).toHaveLength(1);
      });
    },
    40_000,
  );

  testProgram(
    "the steps of a start share the server's limit",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const limits: number[] = [];
        let first = true;
        const server = serverThrough(
          fixture,
          async (request, native) => {
            if (first) await new Promise((resolve) => setTimeout(resolve, 2_000));
            first = false;
            // A version probe is stopped from outside.
            const probes = request.commands[0]?.[0] === "run-shell";
            // The reading that the handle is made of comes once the program runs.
            const reads = request.commands.some(([name]) => name === "list-sessions");
            if (request.timeoutMs !== undefined && !probes && !reads)
              limits.push(request.timeoutMs);
            return native(request);
          },
          60_000,
        );
        const program = await server.spawn(["sleep", "30"]);
        expect(limits.length).toBeGreaterThan(0);
        expect(Math.max(...limits)).toBeLessThanOrEqual(58_000);
        await program.kill();
      });
    },
    40_000,
  );

  for (const method of ["run", "spawn"] as const) {
    for (const keep of [false, true]) {
      testProgram(
        `a ${keep ? "kept " : ""}${method} that tmux stops answering ends its program, and names its pane`,
        async () => {
          await withServer(async (owner, directory, fixture) => {
            const file = join(directory, "pid");
            const serverPid = Number((await owner.cmd("display-message", ["-p", "#{pid}"]))[0]);
            const daemon = pausable(serverPid);
            let started = false;
            const server = serverThrough(
              fixture,
              async (request, native) => {
                // From the first command after the start, tmux reads nothing.
                if (started) daemon.pause();
                const reply = await native(request);
                started ||= confirmsStart(request);
                return reply;
              },
              deadlineMs(3_000),
            );
            const script = `trap '' HUP; echo "$$ $TMUX_PANE" > "$0"; exec sleep 30`;
            const options = { keep, orphanAfterMs: null };
            const failure = await server[method](["sh", "-c", script, file], options)
              .then(
                () => undefined,
                (error: unknown) => error,
              )
              .finally(daemon.resume);
            const [pid = "", pane = ""] = (await readFile(file, "utf8")).trim().split(" ");
            const seen = await eventually(
              async () => ({
                panes: (await panesBut(owner, "")).length,
                running: processExists(Number(pid)),
              }),
              ({ panes, running }) => !running && panes === (keep ? 2 : 1),
              5_000,
            );
            expect(seen).toEqual({ panes: keep ? 2 : 1, running: false });
            expect(failure).toMatchObject({ kind: "timeout", name: "TmuxTransportError" });
            expect(String(failure)).toContain(`did not confirm the end of the program in ${pane}`);
          });
        },
        40_000,
      );
    }
  }

  testProgram(
    "an aborted run does not wait out the server's limit for a silent tmux",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        const pid = Number((await owner.cmd("display-message", ["-p", "#{pid}"]))[0]);
        const daemon = pausable(pid);
        const started = Promise.withResolvers<void>();
        const server = serverThrough(fixture, async (request, native) => {
          const reply = await native(request);
          if (readsStatus(request)) started.resolve();
          return reply;
        });
        const abort = new AbortController();
        const running = server.run(["sleep", "30"], { signal: abort.signal });
        await started.promise;
        daemon.pause();
        const aborted = performance.now();
        abort.abort(new Error("enough"));
        const failure = await running
          .catch((error: unknown) => error)
          .finally(() => {
            daemon.resume();
          });
        // The server's own limit is 30 s.
        expect(performance.now() - aborted).toBeLessThan(deadlineMs(10_000));
        expect(failure).toMatchObject({ kind: "cancelled" });
        expect(String(failure)).toMatch(/the run was cancelled; tmux did not confirm the end/u);
      });
    },
    60_000,
  );

  testProgram(
    "the timeoutMs of a wait and of a run hold while tmux is silent",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        const pid = Number((await owner.cmd("display-message", ["-p", "#{pid}"]))[0]);
        const daemon = pausable(pid);
        const started = Promise.withResolvers<void>();
        const server = serverThrough(fixture, async (request, native) => {
          const reply = await native(request);
          if (readsStatus(request)) started.resolve();
          return reply;
        });
        const program = await server.spawn(["sleep", "60"]);
        const ended = async (
          limited: Promise<unknown>,
        ): Promise<{ error: unknown; took: number }> => {
          const error = await limited.then(
            () => undefined,
            (reason: unknown) => reason,
          );
          return { error, took: performance.now() - silent };
        };
        const run = server.run(["sleep", "60"], { timeoutMs: 1000 });
        run.catch(() => undefined);
        await started.promise;
        daemon.pause();
        const silent = performance.now();
        const [waited, exited, ran] = await Promise.all([
          ended(program.wait({ timeoutMs: 1000 })),
          ended(program.pane.waitForExit({ timeoutMs: 1000 })),
          ended(run),
        ]).finally(() => {
          daemon.resume();
        });
        expect(waited.error).toBeInstanceOf(WaitTimeoutError);
        expect(exited.error).toBeInstanceOf(WaitTimeoutError);
        expect(ran.error).toMatchObject({ kind: "timeout", name: "TmuxTransportError" });
        for (const { took } of [waited, exited, ran]) expect(took).toBeLessThan(deadlineMs(10_000));
      });
    },
    60_000,
  );

  testProgram(
    "a start's limit begins once it is its turn, and a start that waits ends with its signal",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const timeoutMs = deadlineMs(4_000);
        const native = new NodeSpawnTransport();
        let created = 0;
        const first = Promise.withResolvers<void>();
        const server = new Server({
          engine: {
            async execute(request) {
              if (request.commands.some(([name]) => name === "new-session")) {
                created += 1;
                first.resolve();
                await new Promise((resolve) => setTimeout(resolve, timeoutMs / 4));
              }
              return native.execute(request);
            },
          },
          environment: fixture.controllerEnvironment,
          maxInFlight: 1,
          socketPath: fixture.socketPath,
          timeoutMs,
          tmuxBin: fixture.tmuxExecutable,
        });
        const runs = Array.from({ length: 6 }, (_, i) => server.run(["sh", "-c", `exit ${i}`]));
        const abort = new AbortController();
        const last = server
          .run(["true"], { signal: abort.signal })
          .catch((error: unknown) => error);
        // One has its turn, and the others wait for theirs.
        await first.promise;
        abort.abort(new Error("enough"));
        expect(await last).toMatchObject({ delivery: "not_started", kind: "cancelled" });
        // It did not wait for the turn.
        expect(created).toBeLessThan(6);
        expect((await Promise.all(runs)).map(({ exitCode }) => exitCode)).toEqual([
          0, 1, 2, 3, 4, 5,
        ]);
        expect(created).toBe(6);
      });
    },
    90_000,
  );

  testProgram(
    "a program that runs as the limit of its start ends keeps its result",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const timeoutMs = deadlineMs(3_000);
        const server = serverThrough(
          fixture,
          async (request, native) => {
            if (confirmsStart(request))
              await new Promise((resolve) => setTimeout(resolve, timeoutMs * 1.5));
            return native(request);
          },
          timeoutMs,
        );
        expect(await server.run(["sh", "-c", "echo hi; exit 3"])).toMatchObject({
          exitCode: 3,
          output: "hi",
        });
      });
    },
    40_000,
  );

  testProgram(
    "a run whose pane tmux does not remove keeps its result, unless its limit ended it",
    async () => {
      await withServer(async (_owner, _directory, fixture) => {
        const server = serverThrough(fixture, async (request, native) => {
          // The pane is removed inside a check that it is still the run's.
          if (!request.commands.flat().some((word) => word.startsWith("'kill-pane'")))
            return native(request);
          throw new TmuxTransportError("client refused", {
            delivery: "not_started",
            kind: "spawn",
          });
        });
        expect(await server.run(["sh", "-c", "echo hi; exit 3"])).toMatchObject({
          exitCode: 3,
          output: "hi",
        });
        await rejects(server.run(["sleep", "30"], { timeoutMs: 500 }), {
          message: "client refused",
        });
      });
    },
    40_000,
  );

  testProgram(
    "a run returns once another client's pipe has the whole output",
    async () => {
      await withServer(async (server, directory) => {
        const log = join(directory, "log");
        // tmux keeps for the pipe what its reader has not read yet, and drops that with the pane.
        // This one ends by itself should the test fail.
        const held = `i=0; until [ -e '${log}.go' ] || [ $i -ge 200 ]; do sleep 0.1; i=$((i+1)); done`;
        const pipe = `${held}; cat >> '${log}'; echo >> '${log}.end'`;
        const quoted = pipe.replaceAll("$", "\\$");
        await server.cmd("set-hook", ["-g", "after-new-session", `pipe-pane "${quoted}"`]);
        const running = server.run(["sh", "-c", "seq 1 100000; exit 7"]);
        const exits = await eventually(
          () => server.cmd("list-panes", ["-a", "-F", "#{pane_dead_status}"]),
          (statuses) => statuses.includes("7"),
          deadlineMs(10_000),
        );
        expect(exits).toContain("7");
        // Long enough for a run that does not wait to remove the pane.
        await new Promise((resolve) => setTimeout(resolve, 5000));
        await writeFile(`${log}.go`, "");
        expect(await running).toMatchObject({ exitCode: 7 });
        const end = await eventually(
          () => readFile(`${log}.end`, "utf8").catch(() => ""),
          (text) => text !== "",
          deadlineMs(10_000),
        );
        expect(end).toBe("\n");
        expect((await readFile(log, "utf8")).match(/^\d+\r$/gmu)).toHaveLength(100_000);
      });
    },
    60_000,
  );

  testProgram(
    "a kill ends a child in a process group of its own",
    async () => {
      await withServer(async (server, directory) => {
        const file = join(directory, "pid");
        // `timeout` takes its child and itself out of the program's group.
        const script = 'timeout 60 sh -c \'echo $$ > "$1"; exec sleep 50\' sh "$1"';
        const program = await server.spawn(["sh", "-c", script, "sh", file]);
        const text = await eventually(
          () => readFile(file, "utf8").catch(() => ""),
          (pid) => pid !== "",
          deadlineMs(10_000),
        );
        expect(processExists(Number(text))).toBe(true);
        await program.kill();
        expect(processExists(Number(text))).toBe(false);
      });
    },
    40_000,
  );

  testProgram(
    "a kill once the program has ended spares a stranger with its process number",
    async () => {
      const stranger = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
      try {
        await withServer(async (_owner, _directory, fixture) => {
          const pid = String(stranger.pid);
          let killing = false;
          const server = serverThrough(fixture, async (request, native) => {
            if (!killing) return native(request);
            const commands = request.commands.map((command) =>
              command.map((word) => word.replaceAll("#{pane_pid}", pid)),
            ) as unknown as EngineRequest["commands"];
            return native({ ...request, commands });
          });
          // The child holds the terminal, so that tmux still gives the program's number.
          const argv = ["sh", "-c", LEAVES_A_CHILD["writes without a pause"]];
          const program = await endedOpen(server, argv, { exitCode: 4, signalCode: null });
          killing = true;
          await program.kill();
          expect(processExists(stranger.pid ?? 0)).toBe(true);
        });
      } finally {
        stranger.kill("SIGKILL");
      }
    },
    60_000,
  );

  testProgram(
    "a kept pane started again after kill outlives the old lease",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "30"], { keep: true, orphanAfterMs: 1000 });
        const { id } = program.pane;
        await program.kill();
        // With no command tmux runs the pane's own again.
        await server.cmd("respawn-pane", ["-k", "-t", id]);
        const pid = await panePid(server, id);
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        expect(processExists(pid)).toBe(true);
        expect(await panePid(server, id)).toBe(pid);
      });
    },
    40_000,
  );

  testProgram(
    "each start asks the tmux there now for its version",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        let older = false;
        let created = 0;
        const server = serverThrough(fixture, async (request, native) => {
          if (request.commands.some(([name]) => name === "new-session")) created += 1;
          const result = await native(request);
          if (!older) return result;
          // As another daemon on the same socket would answer: its version is in a refusal.
          const refusal = Buffer.from(result.stderr).toString("utf8");
          const answer = refusal.replace(/-[^-/\s]+(?=\/\d+\/\d+\s*$)/u, "-3.6b");
          return { ...result, stderr: Buffer.from(answer) };
        });
        // A listing keeps the version it read for the calls that follow.
        await server.sessions();
        expect(await server.run(["true"])).toMatchObject({ success: true });
        expect(created).toBe(1);
        older = true;
        for (const refused of [() => server.run(["true"]), () => server.spawn(["true"])]) {
          // eslint-disable-next-line no-await-in-loop -- one refusal at a time.
          await rejects(refused(), { name: "VersionTooLowError", serverVersion: "3.6b" });
        }
        expect(created).toBe(1);
        expect(await programSessions(owner)).toBe(0);
      });
    },
    40_000,
  );

  // bash is sh on some systems: it prints about a locale it lacks, its trace and its debugger,
  // and runs the functions it finds in its environment.
  for (const [name, value] of [
    ["LC_ALL", "xx_YY.UTF-8"],
    ["SHELLOPTS", "xtrace"],
    ["BASHOPTS", "extdebug"],
    ["BASH_COMPAT", "9.9"],
    ["BASH_FUNC_printf%%", "() { echo theirs; }"],
  ] as const) {
    testWithBash(
      `${name} reaches the program and not the sh that runs it`,
      async () => {
        await withServer(async (_owner, directory, fixture) => {
          const bin = join(directory, "bin");
          await mkdir(bin);
          await symlink(whereIs("bash"), join(bin, "sh"));
          const environment = { ...fixture.controllerEnvironment };
          environment.PATH = `${bin}:${environment.PATH ?? ""}`;
          const server = new Server({
            environment,
            socketPath: fixture.socketPath,
            tmuxBin: fixture.tmuxExecutable,
          });
          const given = { environment: { [name]: value } };
          const expected = { exitCode: 0, lostEnd: false, output: value };
          expect(await server.run(["printenv", name], given)).toMatchObject(expected);
          expect(
            await server.run(["printenv", name], { ...given, separateStderr: true }),
          ).toMatchObject({ ...expected, stderr: "" });
          // tmux shows a pane's command to anyone on the server, so no value may be in it.
          await using program = await server.spawn(["sleep", "30"], given);
          const [shown = ""] = await server.cmd("display-message", [
            "-p",
            "-t",
            program.pane.id,
            "#{pane_start_command}",
          ]);
          expect(shown).toContain(name);
          expect(shown).not.toContain(value);
          if (name.startsWith("BASH_FUNC")) return;
          // The same, set for the whole server.
          await server.cmd("set-environment", ["-g", name, value]);
          expect(await server.run(["printenv", name])).toMatchObject(expected);
        });
      },
      40_000,
    );
  }

  testProgram(
    "the program gets no locale but its own",
    async () => {
      await withServer(async (server) => {
        const shown = await server.run(["sh", "-c", 'echo "${LC_ALL-unset} ${ltx_v0-unset}"']);
        expect(shown.output).toBe("unset unset");
        const environment = { "A.b": "1", LC_ALL: "C" };
        // printenv alone: some shells drop a variable whose name they could not set.
        expect((await server.run(["printenv", "A.b"], { environment })).output).toBe("1");
        expect((await server.run(["printenv", "LC_ALL"], { environment })).output).toBe("C");
      });
    },
    40_000,
  );

  for (const placement of ["session", "window"] as const) {
    testProgram(
      `kill leaves the window and the split another client added around a program in a ${placement}`,
      async () => {
        await withServer(async (server) => {
          const from = (await server.panes()).one();
          const options: SpawnOptions = placement === "window" ? { from, placement } : {};
          const program = await server.spawn(["sleep", "30"], options);
          await addAround(server, program.pane.id);
          const others = await panesBut(server, program.pane.id);
          expect(others).toHaveLength(3);
          await program.kill();
          expect(await panesBut(server, "")).toEqual(others);
        });
      },
      40_000,
    );

    testProgram(
      `kill follows a program in a ${placement} whose pane another client swapped with its own`,
      async () => {
        await withServer(async (server) => {
          const from = (await server.panes()).one();
          const options: SpawnOptions = placement === "window" ? { from, placement } : {};
          const program = await server.spawn(["sleep", "30"], options);
          const pid = await panePid(server, program.pane.id);
          const [theirs = ""] = await server.cmd("new-session", [
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "sleep 60",
          ]);
          await server.cmd("swap-pane", ["-d", "-s", theirs, "-t", program.pane.id]);
          const others = await panesBut(server, program.pane.id);
          expect(others).toHaveLength(2);
          await program.kill();
          expect(await panesBut(server, "")).toEqual(others);
          expect(processExists(pid)).toBe(false);
        });
      },
      40_000,
    );
  }

  for (const placement of ["session", "window"] as const) {
    testProgram(
      `a program in a ${placement} keeps its exit when its pane is moved, and other panes there close`,
      async () => {
        await withServer(async (server) => {
          const from = (await server.panes()).one();
          const options: SpawnOptions = placement === "window" ? { from, placement } : {};
          const program = await server.spawn(["sh", "-c", "read -r line; exit 3"], options);
          const { id } = program.pane;
          const split = async (command: string): Promise<string> => {
            const args = ["-d", "-P", "-F", "#{pane_id}", "-t", id, command];
            return (await server.cmd("split-window", args))[0] ?? "";
          };
          // One pane stays behind, so the window the program leaves stays open.
          await split("sleep 60");
          const closing = await split("read -r line");
          await server.cmd("join-pane", ["-d", "-s", id, "-t", from.id]);
          for (const pane of [closing, id]) {
            // eslint-disable-next-line no-await-in-loop -- in order.
            await server.cmd("send-keys", ["-t", pane, "Enter"]);
          }
          expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual({
            exitCode: 3,
            signalCode: null,
          });
          const open = await eventually(
            async () => server.cmd("list-panes", ["-a", "-F", "#{pane_id}"]),
            (ids) => !ids.includes(closing),
            5_000,
          );
          expect(open).not.toContain(closing);
          await program.kill();
          expect((await server.panes()).toArray()).toHaveLength(2);
        });
      },
      40_000,
    );
  }

  for (const placement of ["session", "split"] as const) {
    testProgram(
      `a respawned ${placement} pane is not the program's: no read reports it, and kill leaves it`,
      async () => {
        await withServer(async (server) => {
          const from = (await server.panes()).one();
          const options: SpawnOptions = placement === "split" ? { from, placement } : {};
          const respawn = (pane: Pane, command: string): Promise<readonly string[]> =>
            server.cmd("respawn-pane", ["-k", "-t", pane.id, command]);
          const status = (pane: Pane): Promise<string | undefined> =>
            server
              .cmd("display-message", ["-p", "-t", pane.id, "#{pane_dead_status}"])
              .then(([line]) => line);
          const lost = (pane: Pane): { message: string; name: string } => ({
            message: `${pane.id}: the pane was respawned and no longer holds the program`,
            name: "TmuxObjectNotFoundError",
          });
          // tmux names no process for a pane whose program has ended, so a pid could not tell.
          const ended = await server.spawn(["sleep", "30"], options);
          await respawn(ended.pane, "exit 9");
          expect(
            await eventually(
              () => status(ended.pane),
              (seen) => seen === "9",
              5_000,
            ),
          ).toBe("9");
          await rejects(ended.wait(), lost(ended.pane));
          await ended.kill();
          expect(await status(ended.pane)).toBe("9");

          const live = await server.spawn(["sleep", "30"], { ...options, stream: true });
          const refusedAt = async (read: Promise<unknown>): Promise<number> => {
            await rejects(read, lost(live.pane));
            return performance.now();
          };
          const waiting = refusedAt(live.wait({ timeoutMs: deadlineMs(20_000) }));
          const streaming = refusedAt(
            (async (): Promise<void> => {
              for await (const chunk of live.stream()) expect(chunk).toBeString();
            })(),
          );
          await respawn(live.pane, "while :; do echo other; sleep 0.1; done");
          const pid = await panePid(server, live.pane.id);
          const [waited, streamed] = await Promise.all([waiting, streaming]);
          // The pipe outlives a respawn: a stream that waited for its end would run five seconds on.
          expect(streamed - waited).toBeLessThan(4_000);
          await rejects(live.output(), lost(live.pane));
          await live.kill();
          expect(processExists(pid)).toBe(true);
          expect(await panePid(server, live.pane.id)).toBe(pid);

          // An exit read before the respawn stays the program's.
          const done = await server.spawn(["sh", "-c", "exit 3"], options);
          const exit = { exitCode: 3, signalCode: null };
          expect(await done.wait({ timeoutMs: deadlineMs(10_000) })).toEqual(exit);
          await respawn(done.pane, "exit 9");
          expect(await done.wait()).toEqual(exit);
        });
      },
      60_000,
    );
  }

  for (const hook of ["window-renamed", "pane-died", "window-layout-changed"]) {
    testProgram(
      `a replacement that has ended is not the program, beside a ${hook} hook that waits`,
      async () => {
        await withServer(async (server) => {
          await server.cmd("set-hook", ["-g", hook, "run-shell 'sleep 1'"]);
          const theirs = async (pane: string): Promise<string | undefined> =>
            (
              await server.cmd("list-panes", [
                "-a",
                "-F",
                "#{pane_dead} #{pane_dead_status} #{pane_start_command}",
                "-f",
                `#{==:#{pane_id},${pane}}`,
              ])
            )[0];
          const replaced = '1 42 "echo theirs; exit 42"';
          const running = server.run(["sh", "-c", "echo mine; exec sleep 30"], { keep: true });
          const own = await server.spawn(["sleep", "30"]);
          const leased = await server.spawn(["sleep", "30"]);
          const ids = (await server.cmd("list-panes", ["-a", "-F", "#{pane_id} #{session_name}"]))
            .filter((line) => line.includes(" libtmux-program-"))
            .map((line) => line.split(" ", 1)[0] ?? "");
          expect(ids).toHaveLength(3);
          const ran = rejects(running, ObjectNotFoundError);
          const waited = rejects(own.wait(), ObjectNotFoundError);
          // The lease fires once the pane is someone else's, and is then out of date.
          const mark = await runMark(server, leased.pane.id);
          for (const id of ids) {
            // eslint-disable-next-line no-await-in-loop -- one pane after the other.
            await server.cmd("respawn-pane", ["-k", "-t", id, "echo theirs; exit 42"]);
          }
          for (const id of ids) {
            // eslint-disable-next-line no-await-in-loop -- as above.
            const seen = await eventually(
              () => theirs(id),
              (line) => line === replaced,
              20_000,
            );
            expect(seen).toBe(replaced);
          }
          await armLease(server, leased.pane.id, false, 7, 0, (lease) => lease, mark);
          await Promise.all([ran, waited]);
          await rejects(own.output(), ObjectNotFoundError);
          await own.kill();
          await new Promise((resolve) => setTimeout(resolve, 2_500));
          for (const id of ids) {
            // eslint-disable-next-line no-await-in-loop -- as above.
            expect(await theirs(id)).toBe(replaced);
          }
          await leased.kill();
          expect(await theirs(leased.pane.id)).toBe(replaced);
        });
      },
      60_000,
    );
  }

  testProgram(
    "leaving a stream early stops it, and a killed program streams nothing",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sh", "-c", "echo one; sleep 30"], { stream: true });
        for await (const chunk of program.stream()) {
          expect(chunk).toContain("one");
          break;
        }
        await program.kill();
        expect(await programSessions(server)).toBe(0);
        const stream = program.stream();
        await rejects(stream.next(), LibTmuxError);
      });
    },
    40_000,
  );

  testProgram(
    "starts the server it runs on, and again once that one has exited",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const cold = new Server({
          configFile: "/dev/null",
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "cold"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          expect(await cold.isAlive()).toBe(false);
          expect((await cold.run(["echo", "first"])).output).toBe("first");
          // The run's session was the server's only one, so the server goes with it, on
          // tmux's next pass through its loop rather than before the run returns.
          expect(
            await eventually(
              () => cold.isAlive(),
              (alive) => !alive,
              5000,
            ),
          ).toBe(false);
          expect((await cold.run(["sort"], { input: "b\na\n" })).output).toBe("a\nb");
        } finally {
          if (await cold.isAlive()) await cold.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a run outlives destroy-unattached, which removes a detached session as its client goes",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const configFile = join(directory, "destroy-unattached.conf");
        await writeFile(configFile, "set -g destroy-unattached on\nset -g exit-empty off\n");
        const strict = new Server({
          configFile,
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "strict"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          expect((await strict.run(["echo", "hi"])).output).toBe("hi");
          await using program = await strict.spawn(["sh", "-c", "sleep 0.5; echo later"]);
          expect(await program.wait({ timeoutMs: 10_000 })).toMatchObject({ exitCode: 0 });
          expect(await program.output()).toEqual({
            ended: true,
            lostEnd: false,
            lostStart: false,
            text: "later",
          });
          // The option still holds for every session but the program's own.
          await strict.cmd("new-session", ["-d", "-s", "person"]);
          expect(await strict.hasSession("person")).toBe(false);
        } finally {
          if (await strict.isAlive()) await strict.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "run and streaming spawn name exit-unattached on a departing daemon",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const configFile = join(directory, "exit-unattached.conf");
        await writeFile(configFile, "set -g exit-unattached on\n");
        const options = {
          configFile,
          environment: fixture.controllerEnvironment,
          tmuxBin: fixture.tmuxExecutable,
        };
        const run = new Server({ ...options, socketPath: join(directory, "run") });
        const stream = new Server({ ...options, socketPath: join(directory, "stream") });
        try {
          const results = await Promise.allSettled([
            run.run(["echo", "hi"]),
            stream.spawn(["echo", "hi"], { stream: true }),
          ]);
          for (const result of results) {
            expect(result.status).toBe("rejected");
            if (result.status === "rejected") {
              expect(result.reason).toBeInstanceOf(LibTmuxError);
              expect((result.reason as Error).message).toContain("exit-unattached");
            }
          }
        } finally {
          if (await run.isAlive()) await run.kill();
          if (await stream.isAlive()) await stream.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a client whose locale is not UTF-8 reads tmux's answers whole",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        // tmux prints "_" for a tab or an "é" to a client it does not take for UTF-8.
        const environment = Object.fromEntries(
          Object.entries(fixture.controllerEnvironment).filter(
            ([name]) => !["LANG", "LC_ALL", "LC_CTYPE", "TMUX"].includes(name),
          ),
        );
        const plain = new Server({
          configFile: "/dev/null",
          environment,
          socketPath: join(directory, "plain"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          await plain.newSession({ name: "café" });
          expect((await plain.snapshot()).sessions.one({}).name).toBe("café");
          const run = await plain.run(["sh", "-c", "echo hi; exit 3"]);
          expect([run.output, run.exitCode]).toEqual(["hi", 3]);
        } finally {
          if (await plain.isAlive()) await plain.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "separateStderr returns at most maxStderrBytes, the last written, and says when it cut",
    async () => {
      await withServer(async (server) => {
        // Two mebibytes of stderr, then a line the default limit must keep.
        const loud = ["sh", "-c", "head -c 2097152 /dev/zero | tr '\\0' x >&2; echo end >&2"];
        const cut = await server.run(loud, { separateStderr: true });
        expect(Buffer.byteLength(cut.stderr ?? "")).toBe(1_048_576);
        expect(cut.stderr?.endsWith("xend\n")).toBe(true);
        expect(cut.stderrLostStart).toBe(true);
        const whole = await server.run(loud, { maxStderrBytes: 4_194_304, separateStderr: true });
        expect(Buffer.byteLength(whole.stderr ?? "")).toBe(2_097_152 + 4);
        expect(whole.stderrLostStart).toBe(false);
        // A cut inside a character drops the rest of it, so no U+FFFD stands in.
        const split = await server.run(["sh", "-c", "printf 'aé\\n' >&2"], {
          maxStderrBytes: 2,
          separateStderr: true,
        });
        expect(split).toMatchObject({ stderr: "\n", stderrLostStart: true });
        await rejects(
          server.run(["true"], { maxStderrBytes: 10 }),
          new TypeError("maxStderrBytes needs separateStderr: true"),
        );
      });
    },
    40_000,
  );

  testProgram(
    "separateStderr returns stderr apart from the terminal's output",
    async () => {
      await withServer(async (server) => {
        const result = await server.run(["sh", "-c", "echo out; echo err >&2; exit 3"], {
          separateStderr: true,
        });
        expect(result).toMatchObject({ exitCode: 3, output: "out", stderr: "err\n" });
        const merged = await server.run(["sh", "-c", "echo out; echo err >&2"]);
        expect(merged.output).toBe("out\nerr");
        expect(merged.stderr).toBeUndefined();
        // A directory the sh cannot enter fails the run before the program starts.
        const unentered = await server
          .run(["true"], { separateStderr: true, startDirectory: "/nonexistent-ltx-directory" })
          .catch((error: unknown) => error);
        expect(unentered).toMatchObject({ exitCode: 126, reason: "start-directory" });
        // The wrapper's own variables leave the program's alone.
        const own = await server.run(["sh", "-c", "echo $m $s $e"], {
          environment: { e: "three", m: "one", s: "two" },
        });
        expect(own.output).toBe("one two three");
      });
    },
    40_000,
  );

  testProgramSerial(
    "keeps its program lease through a slow shared directory check",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const tmuxBin = await writeTmuxProxy(join(directory, "tmux-slow-files"), {
          tmux: fixture.tmuxExecutable,
          rules: [{ when: ": > .*/shared", sleepSeconds: 2.5, passThrough: true }],
        });
        const server = new Server({
          maxInFlight: 1,
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin,
        });

        await using program = await server.spawn(["cat"], {
          input: "renewed\n",
          orphanAfterMs: 1_500,
        });
        expect((await program.wait({ timeoutMs: deadlineMs(5_000) })).exitCode).toBe(0);
        expect((await program.output()).text).toBe("renewed");
      });
    },
    40_000,
  );

  for (const loss of ["once", "twice", "unreachable"] as const) {
    testProgram(
      `session startup handles a version probe failure (${loss})`,
      async () => {
        await Server.withPrivate(async (owner) => {
          await owner.newSession({ name: "home" });
          const raw = new NodeSpawnTransport();
          let faults = 0;
          let launches = 0;
          const server = new Server({
            configFile: "/dev/null",
            socketPath: owner.socketPath!,
            engine: {
              async execute(request) {
                if (request.commands.some(([name]) => name === "respawn-pane")) launches += 1;
                const result = await raw.execute(request);
                if (request.commands[0]?.[0] !== "run-shell" || (loss === "once" && faults > 0)) {
                  return result;
                }
                faults += 1;
                const message =
                  loss === "unreachable" ? "permission denied" : "server exited unexpectedly";
                return { ...result, exitCode: 1, stderr: new TextEncoder().encode(message) };
              },
            },
          });
          const result = await server.run(["printf", "ready"]).catch((error: unknown) => error);
          if (loss === "once") {
            expect(result).toMatchObject({ output: "ready", exitCode: 0 });
          } else {
            expect(result).toMatchObject({
              delivery: "not_started",
              endpointFailure: loss === "twice" ? "exited" : "unreachable",
            });
          }
          expect(faults).toBe(loss === "twice" ? 2 : 1);
          expect(launches).toBe(loss === "once" ? 1 : 0);
          expect(await programSessions(owner)).toBe(0);
        });
      },
      40_000,
    );
  }

  testProgram(
    "retries session creation once when the tmux client loses its server",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const tmuxBin = await writeTmuxProxy(join(directory, "tmux-departing"), {
          tmux: fixture.tmuxExecutable,
          rules: [{ when: " new-session ", exit: 1, stderr: "server exited unexpectedly" }],
        });
        const attempts: (readonly string[])[] = [];
        const server = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: ({ commands: [command] }) => {
            if (command?.[0] === "new-session") attempts.push(command);
          },
          socketPath: fixture.socketPath,
          tmuxBin,
        });

        await rejects(server.run(["true"]), {
          code: "TmuxCommandError",
          exitCode: 1,
          stderr: ["server exited unexpectedly"],
        });
        expect(attempts).toHaveLength(2);
        expect(attempts[1]).toEqual(attempts[0]);
      });
    },
    40_000,
  );

  // Serial: 30 rapid server restarts contend with sibling concurrent servers under Bun 1.3.14.
  testProgramSerial(
    "back-to-back runs each start the server the last one took down",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const lone = new Server({
          configFile: "/dev/null",
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "lone"),
          tmuxBin: fixture.tmuxExecutable,
        });
        await runWithCleanup(
          async () => {
            // A larger output keeps the server exiting longer, which is when the next run meets it.
            for (let run = 0; run < 30; run += 1) {
              // eslint-disable-next-line no-await-in-loop -- each run follows the last one's exit.
              expect((await lone.run(["seq", "1", "200000"])).exitCode).toBe(0);
            }
          },
          async () => {
            try {
              await lone.kill();
            } catch (error) {
              // The last run can take this private daemon down before cleanup reaches it.
              if (!isServerGone(error)) throw error;
            }
          },
        );
      });
    },
    120_000,
  );

  testProgram(
    "a run whose pane takes its server with it rejects as not found",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const cold = new Server({
          configFile: "/dev/null",
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "lone"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          const started = join(directory, "started");
          let failure: unknown;
          const running = cold
            .run(["sh", "-c", ': > "$0"; exec sleep 30', started])
            .catch((error: unknown) => {
              failure = error;
            });

          // The pane's foreground process can be the wrapper shell for the whole run.
          const ready = await eventually(
            async () => {
              if (failure !== undefined) throw failure;
              return !(await gone(started));
            },
            Boolean,
            deadlineMs(5000),
          );
          expect(ready).toBe(true);
          const pane = (await cold.panes()).one();
          await pane.kill();
          await running;
          expect(failure).toBeInstanceOf(ObjectNotFoundError);
        } finally {
          if (await cold.isAlive()) await cold.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a cancelled spawn says whether its program may have started",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        const early = new AbortController();
        early.abort(new Error("enough"));
        const refused = await server
          .spawn(["sleep", "30"], { signal: early.signal })
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(TmuxTransportError);
        expect(refused).toMatchObject({ delivery: "not_started", kind: "cancelled" });

        const probing = new AbortController();
        const reading = server.spawn(["sleep", "30"], { signal: probing.signal });
        probing.abort(new Error("stop during the version check"));
        expect(await reading.catch((error: unknown) => error)).toMatchObject({
          cause: probing.signal.reason,
          delivery: "not_started",
          kind: "cancelled",
        });
        expect(await programSessions(server)).toBe(0);

        // The pane holds only a placeholder until `respawn-pane`, so nothing started before that.
        let channel: string | undefined;
        for (const [at, delivery] of [
          ["new-session", "not_started"],
          ["respawn-pane", "indeterminate"],
        ] as const) {
          const late = new AbortController();
          const observed = serverThrough(fixture, (request, native) => {
            channel ??= request.commands.find(
              ([name, flag]) => name === "wait-for" && flag === "-S",
            )?.[2];
            const reply = native(request);
            if (request.commands.some(([name]) => name === at)) late.abort(new Error(at));
            return reply;
          });
          const starting = observed.spawn(["sleep", "30"], { signal: late.signal });
          // eslint-disable-next-line no-await-in-loop -- one start after the other.
          expect(await starting.catch((error: unknown) => error)).toMatchObject({
            cause: late.signal.reason,
            delivery,
            kind: "cancelled",
          });
          expect(late.signal.aborted).toBe(true);
          // eslint-disable-next-line no-await-in-loop -- as above.
          expect(await programSessions(server)).toBe(0);
        }
        if (channel === undefined) throw new Error("missing startup channel");
        expect(await server.cmd("wait-for", ["-l", channel])).toEqual([]);
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a program named sleep runs once on its own PATH",
    async () => {
      await withServer(async (server, directory) => {
        await writeFile(join(directory, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$1" >> calls\n', {
          mode: 0o700,
        });
        const result = await server.run(["sleep", "requested"], {
          environment: { PATH: directory },
          startDirectory: directory,
        });
        expect(result.exitCode).toBe(0);
        expect(await readFile(join(directory, "calls"), "utf8")).toBe("requested\n");
      });
    },
    40_000,
  );

  testProgram(
    "searches the program's working directory for empty PATH components",
    async () => {
      await withServer(async (server, directory) => {
        const name = "ltx-path-tool";
        await writeFile(join(directory, name), "#!/bin/sh\nprintf '%s' \"$1\"\n", { mode: 0o700 });
        const empty = join(directory, "empty-bin");
        await mkdir(empty);
        const argv = [name, "tool-ok"] as const;

        for (const path of [`${empty}:`, "", `:${empty}`, `${empty}:.`]) {
          const environment = { PATH: path };
          // eslint-disable-next-line no-await-in-loop -- exercise one search path at a time.
          expect(await server.run(argv, { startDirectory: directory, environment })).toMatchObject({
            exitCode: 0,
            output: "tool-ok",
          });
        }

        await rejects(
          server.run(argv, { startDirectory: directory, environment: { PATH: empty } }),
          { reason: "not-found", exitCode: 127 },
        );
      });
    },
    40_000,
  );

  testProgram(
    "stream preserves a leading U+FEFF from the terminal",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["printf", "\\357\\273\\277header"], {
          stream: true,
        });
        let text = "";
        for await (const chunk of program.stream()) text += chunk;
        expect(text).toBe("\ufeffheader");
      });
    },
    40_000,
  );

  testProgram(
    "separateStderr preserves a leading U+FEFF",
    async () => {
      await withServer(async (server) => {
        const argv = ["/bin/sh", "-c", "printf '\\357\\273\\277header\\n' >&2"] as const;
        const direct = spawnSync(argv[0], argv.slice(1), { encoding: "utf8" });
        expect(direct.status).toBe(0);
        expect(direct.stderr).toBe("\ufeffheader\n");
        expect(await server.run(argv, { separateStderr: true })).toMatchObject({
          exitCode: 0,
          stderr: direct.stderr,
        });
      });
    },
    40_000,
  );

  for (const method of ["stream", "streamBytes"] as const) {
    testProgram(
      `return interrupts idle ${method} reads and throw stops a second reader`,
      async () => {
        await withServer(async (server) => {
          await using program = await server.spawn(["cat"], { stream: true });
          const iterator = program[method]({ signal: AbortSignal.timeout(5_000) });
          await using other = program[method]({ signal: AbortSignal.timeout(10_000) });
          const echo = other.next();
          const disposed = program[method]({ signal: AbortSignal.timeout(5_000) });
          const last = disposed.next();
          await disposed[Symbol.asyncDispose]();
          expect((await last).done).toBe(true);
          const done = { done: true, value: undefined } as const;
          expect(await Promise.all([iterator.next(), iterator.next(), iterator.return()])).toEqual([
            done,
            done,
            done,
          ]);
          await program.pane.sendKeys("x", { enter: false });
          expect((await echo).value).toEqual(
            method === "stream" ? "x" : new TextEncoder().encode("x"),
          );
          const reason = new Error("stop reading");
          const read = other.next();
          const thrown = other.throw(reason).catch((error: unknown) => error);
          expect(await read).toEqual(done);
          expect(await thrown).toBe(reason);
        });
      },
      30_000,
    );
  }

  testProgram(
    "return waits for the program's in-flight exit check to finish",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const log = join(directory, "commands");
        const tmux = fixture.tmuxExecutable;
        const tmuxBin = await writeTmuxProxy(join(directory, "tmux-exit"), { tmux });
        const status = "pane_dead_status";
        let cancelled: unknown;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin,
          onInvocation({ commands, error }) {
            if (commands.flat().some((arg) => arg.includes(status))) cancelled = error;
          },
        });
        await using program = await server.spawn(["sh", "-c", "echo ready; exec cat"], {
          stream: true,
        });
        await writeFile(log, "");
        await writeTmuxProxy(tmuxBin, {
          tmux,
          log,
          rules: [{ when: status, sleepSeconds: 15, passThrough: true }],
        });
        try {
          const iterator = program.stream({ signal: AbortSignal.timeout(10_000) });
          expect((await iterator.next()).value).toContain("ready");
          const started = async () => (await readFile(log, "utf8")).includes(status);
          expect(await eventually(started, Boolean, 5_000)).toBe(true);
          await iterator.return();
          expect(cancelled).toMatchObject({ kind: "cancelled" });
        } finally {
          await writeTmuxProxy(tmuxBin, { tmux });
        }
      });
    },
    30_000,
  );

  testProgram(
    "return and abort interrupt reads with more output already on disk",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["head", "-c", "140000", "/dev/zero"], {
          stream: true,
        });
        await program.wait();
        const bytes = program.streamBytes();
        expect((await bytes.next()).done).toBe(false);
        const next = bytes.next();
        await bytes.return();
        expect((await next).done).toBe(true);

        const controller = new AbortController();
        const text = program.stream({ signal: controller.signal });
        expect((await text.next()).done).toBe(false);
        controller.abort(new Error("stop"));
        await rejects(text.next(), {
          cause: controller.signal.reason,
          kind: "cancelled",
        });
      });
    },
    30_000,
  );

  testProgram(
    "a signal ends a stream and leaves the program running",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["sh", "-c", "echo up; sleep 30"], {
          stream: true,
        });
        const controller = new AbortController();
        let text = "";
        const reading = (async () => {
          for await (const chunk of program.stream({ signal: controller.signal })) {
            text += chunk;
            if (text.includes("up")) controller.abort(new Error("enough"));
          }
        })();
        expect(await reading.catch((error: unknown) => error)).toMatchObject({ kind: "cancelled" });
        expect(text).toContain("up");
        const [dead] = await server.cmd("display-message", [
          "-p",
          "-t",
          program.pane.id,
          "#{pane_dead}",
        ]);
        expect(dead).toBe("0");
      });
    },
    40_000,
  );

  testProgram(
    "streamBytes preserves raw output and its final write",
    async () => {
      await withServer(async (server, directory) => {
        const gate = join(directory, "continue");
        const command = [
          "sh",
          "-c",
          'printf "\\377\\000\\376A"; i=0; while [ ! -e "$1" ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i+1)); done; [ -e "$1" ] && printf B',
          "fixture",
          gate,
        ];
        await using program = await server.spawn(command, { stream: true });
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of program.streamBytes()) {
          expect(chunk.constructor).toBe(Uint8Array);
          chunks.push(chunk);
          size += chunk.byteLength;
          if (size === 4) await writeFile(gate, "");
        }
        expect(Buffer.concat(chunks)).toEqual(Buffer.from([255, 0, 254, 65, 66]));
        expect(await program.wait()).toEqual({ exitCode: 0, signalCode: null });
      });
    },
    40_000,
  );

  testProgram(
    "streamBytes reports the raw limit after yielding its prefix",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["/usr/bin/printf", "\\357\\273\\277X"], {
          stream: true,
          maxStreamBytes: 2,
        });
        const chunks: Uint8Array[] = [];
        const reading = (async () => {
          for await (const chunk of program.streamBytes()) chunks.push(chunk);
        })();
        await rejects(reading, StreamLimitError);
        expect(Buffer.concat(chunks)).toEqual(Buffer.from([0xef, 0xbb]));
        expect((await program.wait()).exitCode).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "streamBytes cancellation and early return leave the program running",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["sh", "-c", "printf ready; exec sleep 30"], {
          stream: true,
        });
        const controller = new AbortController();
        const cancelled = (async () => {
          for await (const chunk of program.streamBytes({ signal: controller.signal })) {
            expect(chunk.byteLength).toBeGreaterThan(0);
            controller.abort();
          }
        })();
        await rejects(cancelled, { kind: "cancelled" });
        const restarted = program.streamBytes();
        expect((await restarted.next()).done).toBe(false);
        await restarted.return();
        expect(await restarted.next()).toEqual({ done: true, value: undefined });
        expect(program.pane.id).toMatch(/^%/u);
        expect(
          await server.cmd("display-message", ["-p", "-t", program.pane.id, "#{pane_dead}"]),
        ).toEqual(["0"]);
      });
    },
    40_000,
  );

  testProgram(
    "stream() without stream: true throws at the call",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["true"]);
        expect(() => program.stream()).toThrow(TypeError);
        expect(() => program.streamBytes()).toThrow(TypeError);
      });
    },
    40_000,
  );

  testProgram(
    "a pane removed from outside ends its stream with the wait's error",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["sh", "-c", "echo one; sleep 30"], {
          stream: true,
        });
        let removed: Promise<readonly string[]> | undefined;
        const reading = (async () => {
          for await (const chunk of program.stream()) {
            if (chunk.includes("one")) {
              removed ??= server.cmd("kill-session", ["-t", `=${program.sessionName}`]);
            }
          }
        })();
        await rejects(reading, ObjectNotFoundError);
        await removed;
      });
    },
    40_000,
  );

  testProgram(
    "a kill ends a stream in progress with an error",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sh", "-c", "echo one; sleep 30"], { stream: true });
        let killing: Promise<void> | undefined;
        const reading = (async () => {
          for await (const chunk of program.stream()) {
            if (chunk.includes("one")) killing ??= program.kill();
          }
        })();
        await rejects(reading, LibTmuxError);
        await killing;
        expect(await programSessions(server)).toBe(0);
      });
    },
    40_000,
  );

  testProgramSerial(
    "a stream copy lands in a temporary directory whose name tmux would expand",
    async () => {
      await withServer(async (server, directory) => {
        const odd = join(directory, "tmp #{pane_id} %Y");
        await mkdir(odd);
        const saved = process.env.TMPDIR;
        process.env.TMPDIR = odd;
        try {
          await using program = await server.spawn(["echo", "hi"], { stream: true });
          let text = "";
          for await (const chunk of program.stream()) text += chunk;
          expect(text).toBe("hi\r\n");
        } finally {
          if (saved === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = saved;
        }
      });
    },
    40_000,
  );

  testProgram(
    "a run leases its program from tmux while it waits",
    async () => {
      await withServer(async (server) => {
        const running = server.run(["sleep", "2"]);
        const lease = await eventually(
          async () => {
            const session = (await server.sessions())
              .toArray()
              .find((candidate) => candidate.name?.startsWith("libtmux-program-") === true);
            const paneId = session?.activePane?.id;
            if (paneId === undefined) return [];
            return server.cmd("show-options", ["-p", "-v", "-t", paneId, "@libtmux-lease"]);
          },
          (values) => values.length > 0,
          10_000,
        );
        expect(lease).toEqual(["0"]);
        expect((await running).success).toBe(true);
      });
    },
    40_000,
  );

  // tmux can cut a timer's condition short, and so do nothing: any one timer is enough.
  for (const [timer, only] of ["first", "second", "third"].entries())
    testProgram(
      `an expired lease with only its ${only} timer kills a program and removes its session`,
      async () => {
        await withServer(async (server) => {
          const program = await server.spawn(["sh", "-c", "trap '' HUP TERM; sleep 30"]);
          const pid = await panePid(server, program.pane.id);
          await armLease(server, program.pane.id, false, 7, 0, (lease) =>
            // The last one sets the token, which every timer reads.
            lease.filter((_, index) => index === timer || index === lease.length - 1),
          );
          expect(
            await eventually(
              async () => processExists(pid),
              (alive) => !alive,
              10_000,
            ),
          ).toBe(false);
          expect(
            await eventually(
              () => server.hasSession(program.sessionName),
              (has) => !has,
              10_000,
            ),
          ).toBe(false);
          await program.kill();
        });
      },
      40_000,
    );

  testProgram(
    "a lease removes only the program's pane when it expires",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sh", "-c", "trap '' HUP TERM; sleep 30"]);
        const { id } = program.pane;
        const pid = await panePid(server, id);
        await addAround(server, id);
        const others = await panesBut(server, id);
        await armLease(server, id, false, 7, 0);
        expect(
          await eventually(
            async () => ({ panes: await panesBut(server, ""), running: processExists(pid) }),
            ({ panes, running }) => !running && panes.length <= others.length,
            5000,
          ),
        ).toEqual({ panes: others, running: false });
        await program.kill();
        expect(await panesBut(server, "")).toEqual(others);
      });
    },
    40_000,
  );

  testProgram(
    "a lease that expires on a respawned pane removes the run's files and leaves the pane",
    async () => {
      await withServer(async (server, directory, fixture) => {
        const { files, pane, pid } = await withCaller(
          `import { Server } from ${JSON.stringify(SERVER_MODULE)};
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const program = await server.spawn(["sleep", "300"], { orphanAfterMs: 1000, stream: true });
console.log(JSON.stringify(program.pane.id));
setInterval(() => undefined, 1000);`,
          {
            LTX_PROGRAM_SERVER: JSON.stringify({
              environment: fixture.controllerEnvironment,
              socketPath: fixture.socketPath,
              tmuxBin: fixture.tmuxExecutable,
            }),
            TMPDIR: directory,
          },
          async (first) => {
            const pane = String(first);
            const files = await runDirectory(directory);
            await server.cmd("respawn-pane", ["-k", "-t", pane, "exec sleep 60"]);
            return { files, pane, pid: await panePid(server, pane) };
          },
        );
        // The files go once the lease has expired, so by then the pane was left on purpose.
        expect(
          await eventually(
            () => gone(files),
            (removed) => removed,
            10_000,
          ),
        ).toBe(true);
        expect(processExists(pid)).toBe(true);
        expect(await panePid(server, pane)).toBe(pid);
      });
    },
    40_000,
  );

  testProgram(
    "a lease leaves a pane that someone respawned between its signal and the removal",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "30"]);
        const { id } = program.pane;
        const pid = await panePid(server, id);
        // The signal's shell stays for three seconds, and the removal comes after it.
        await armLease(server, id, false, 7, 0, (lease) =>
          lease.map((command) =>
            command.map((arg) => arg.replaceAll("2>/dev/null;", "2>/dev/null; sleep 3;")),
          ),
        );
        expect(
          await eventually(
            () => Promise.resolve(processExists(pid)),
            (running) => !running,
            5_000,
          ),
        ).toBe(false);
        await server.cmd("respawn-pane", ["-k", "-t", id, "exec sleep 60"]);
        const theirs = await panePid(server, id);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        expect(processExists(theirs)).toBe(true);
        expect(await panePid(server, id)).toBe(theirs);
      });
    },
    40_000,
  );

  for (const [open, command] of [
    ["prompt", ["command-prompt", "-p", "open"]],
    ["popup", ["display-popup", "-E", "echo open; sleep 30"]],
  ] as const) {
    testProgram(
      `a program without its caller ends, and its pane goes, while a user has a ${open} open`,
      async () => {
        await withServer(async (server, _directory, fixture) => {
          await server.cmd("bind-key", ["-n", "F1", ...command]);
          // The user's terminal is a pane of another server.
          await Server.withPrivate(
            async (terminals) => {
              const attach = ["env", "-u", "TMUX", "-u", "TMUX_PANE", "TERM=screen"];
              const tmux = [fixture.tmuxExecutable, "-S", fixture.socketPath, "attach"];
              const shellCommand = quoteCommand([...attach, ...tmux]);
              const session = await terminals.newSession({ name: "user", shellCommand });
              const user = session.activePane;
              if (user === undefined) throw new Error("a new session has a pane");
              const clients = (): Promise<readonly string[]> => server.cmd("list-clients", []);
              await eventually(clients, (seen) => seen.length === 1, 10_000);
              await user.sendKeys("F1", { enter: false });
              await user.waitForText("open", { timeoutMs: deadlineMs(10_000) });
              for (const end of ["lease", "last try"] as const) {
                /* eslint-disable no-await-in-loop -- one end after the other. */
                const program = await server.spawn(["sleep", "30"], { orphanAfterMs: null });
                const { id } = program.pane;
                const pid = await panePid(server, id);
                if (end === "lease") await armLease(server, id, false, 7, 0);
                else {
                  const mark = await runMark(server, id);
                  const runtime = { connection: { executable: server.tmuxBin } };
                  const [name = "", ...args] = endCommand({
                    keep: false,
                    mark,
                    paneId: id,
                    runtime,
                  });
                  await server.cmd(name, args);
                }
                const left = await eventually(
                  async () => [
                    processExists(pid),
                    (await panesBut(server, "")).some((pane) => pane.startsWith(`${id} `)),
                  ],
                  ([running, pane]) => running === false && pane === false,
                  10_000,
                );
                expect(left).toEqual([false, false]);
                /* eslint-enable no-await-in-loop */
              }
              expect((await user.capture()).join("\n")).toContain("open");
              // What tmux had kept back for the user's client finds no pane now, and says nothing.
              await user.sendKeys("C-c", { enter: false });
              await new Promise((resolve) => setTimeout(resolve, 1_000));
              expect((await user.capture()).join("\n")).not.toMatch(/open|can't find/iu);
            },
            { tmuxBin: fixture.tmuxExecutable },
          );
        });
      },
      60_000,
    );
  }

  testProgram(
    "a lease ends its program though the client attached when it was set has gone",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        const client = spawn(fixture.tmuxExecutable, ["-S", fixture.socketPath, "-C", "attach"], {
          env: fixture.controllerEnvironment,
          stdio: ["pipe", "ignore", "ignore"],
        });
        const clients = (): Promise<readonly string[]> => server.cmd("list-clients", []);
        try {
          await eventually(clients, (seen) => seen.length === 1, 10_000);
          const program = await server.spawn(["sleep", "30"], { orphanAfterMs: null });
          const pid = await panePid(server, program.pane.id);
          await armLease(server, program.pane.id, false, 7, 2);
          client.kill();
          await eventually(clients, (seen) => seen.length === 0, 10_000);
          expect(processExists(pid)).toBe(true);
          expect(
            await eventually(
              () => Promise.resolve(processExists(pid)),
              (running) => !running,
              10_000,
            ),
          ).toBe(false);
        } finally {
          client.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a renewed lease leaves the program running",
    async () => {
      await withServer(async (server) => {
        // The program can finish only if the caller renews its lease.
        await using program = await server.spawn(["sleep", "4"], { orphanAfterMs: 2_000 });
        expect(await program.wait({ timeoutMs: deadlineMs(10_000) })).toEqual({
          exitCode: 0,
          signalCode: null,
        });
      });
    },
    40_000,
  );

  testProgram(
    "an expired lease reads the pane when it fires and spares a dead one's group",
    async () => {
      await withServer(async (server, directory) => {
        // The program waits for a file, so it still runs when the timer is queued,
        // then exits before the timer fires and leaves a child in its process group:
        // a pane state read when the timer was queued would have that child killed.
        const gate = join(directory, "gate");
        const script =
          'trap "" HUP; sleep 30 </dev/null >/dev/null 2>&1 & echo $!; i=0; while [ ! -e "$0" ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i+1)); done';
        await using program = await server.spawn(["sh", "-c", script, gate], { keep: true });
        const queued = Date.now();
        await armLease(server, program.pane.id, true, 3, 4);
        await writeFile(gate, "");
        await program.wait({ timeoutMs: 10_000 });
        const child = Number((await program.output()).text);
        expect(processExists(child)).toBe(true);
        try {
          // Past both timers, which leave nothing to see for a dead pane.
          const fired = queued + 6_000 - Date.now();
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, fired)));
          expect(processExists(child)).toBe(true);
        } finally {
          if (processExists(child)) process.kill(child, "SIGKILL");
          await server.cmd("kill-session", ["-t", `=${program.sessionName}`]);
        }
      });
    },
    40_000,
  );

  testProgram(
    "what ends a program signals its groups only while its terminal is open",
    async () => {
      await withServer(async (server) => {
        for (const [script, signals] of [
          ["sleep 30", true],
          ["exit 3", false],
        ] as const) {
          // eslint-disable-next-line no-await-in-loop -- one program at a time.
          await using program = await server.spawn(["sh", "-c", script]);
          const paneId = program.pane.id;
          // eslint-disable-next-line no-await-in-loop -- as above.
          const pid = await panePid(server, paneId);
          // eslint-disable-next-line no-await-in-loop -- as above.
          if (!signals) await program.wait({ timeoutMs: deadlineMs(10_000) });
          // eslint-disable-next-line no-await-in-loop -- as above.
          const mark = await runMark(server, paneId);
          const [, , , , shell = ""] = endCommand({
            keep: false,
            mark,
            paneId,
            runtime: { connection: { executable: server.tmuxBin } },
          });
          // What tmux would have its shell run, now that it has read the pane.
          // eslint-disable-next-line no-await-in-loop -- as above.
          const [run = ""] = await server.cmd("display-message", [
            "-p",
            "-t",
            paneId,
            // `display-message` reads dates in its format as well, which tmux's shell jobs do not.
            shell.replaceAll("%", "%%"),
          ]);
          expect(run).toEndWith("fi");
          if (signals) expect(run).toContain(`for g in ${String(pid)} `);
          else expect(run).not.toContain("kill -s");
        }
      });
    },
    40_000,
  );

  testProgram(
    "tmux ends a spawned program, its session and its copy once its caller is killed",
    async () => {
      await withServer(async (server, directory, fixture) => {
        const { files, pid, session } = await withCaller(
          `import { Server } from ${JSON.stringify(SERVER_MODULE)};
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const program = await server.spawn(["sh", "-c", "trap '' HUP TERM; sleep 300"], { orphanAfterMs: 1000, stream: true });
console.log(JSON.stringify({ pane: program.pane.id, session: program.sessionName }));
setInterval(() => undefined, 1000);`,
          {
            LTX_PROGRAM_SERVER: JSON.stringify({
              environment: fixture.controllerEnvironment,
              socketPath: fixture.socketPath,
              tmuxBin: fixture.tmuxExecutable,
            }),
            TMPDIR: directory,
          },
          async (first) => {
            const { pane, session } = first as { pane: string; session: string };
            const pid = await panePid(server, pane);
            const files = await runDirectory(directory);
            expect(await server.hasSession(session)).toBe(true);
            return { files, pid, session };
          },
        );
        // tmux can remove the session before the signalled process has exited.
        expect(
          await eventually(
            async () => ({
              sessionExists: await server.hasSession(session),
              processRunning: processExists(pid),
            }),
            ({ sessionExists, processRunning }) => !sessionExists && !processRunning,
            5000,
          ),
        ).toEqual({ sessionExists: false, processRunning: false });
        expect(
          await eventually(
            () => gone(files),
            (removed) => removed,
            5000,
          ),
        ).toBe(true);
      });
    },
    40_000,
  );

  testProgram(
    "a killed caller's files go even when its session was the server's last",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const options = {
          configFile: "/dev/null",
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "lone"),
          tmuxBin: fixture.tmuxExecutable,
        };
        const lone = new Server(options);
        try {
          const files = await withCaller(
            `import { Server } from ${JSON.stringify(SERVER_MODULE)};
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const program = await server.spawn(["sh", "-c", "while :; do echo x; sleep 0.05; done"], { input: "x", orphanAfterMs: 1000, stream: true });
console.log(JSON.stringify({ pane: program.pane.id }));
setInterval(() => undefined, 1000);`,
            { LTX_PROGRAM_SERVER: JSON.stringify(options), TMPDIR: directory },
            () => runDirectory(directory),
          );
          // The lease removes the only session, and tmux exits with it.
          expect(
            await eventually(
              () => lone.isAlive(),
              (alive) => !alive,
              5000,
            ),
          ).toBe(false);
          expect(
            await eventually(
              () => gone(files),
              (removed) => removed,
              5000,
            ),
          ).toBe(true);
        } finally {
          if (await lone.isAlive()) await lone.kill();
        }
      });
    },
    40_000,
  );

  for (const warm of [false, true]) {
    testProgram(
      `a kept run binds later raw IDs to its daemon on a ${warm ? "reused" : "fresh"} connection`,
      async () => {
        await Server.withPrivate(async (owner) => {
          const server = new Server({ configFile: "/dev/null", socketPath: owner.socketPath! });
          if (warm) {
            await owner.newSession({ name: "previous" });
            await server.snapshot();
            await owner.kill();
          }
          const result = await server.run(["true"], { keep: true });
          expect(result.success).toBe(true);
          const pane = (await owner.panes()).one();
          const read = () =>
            server.cmd("display-message", ["-p", "-t", pane.id, "#{session_name}"]);
          const name = pane.session?.name;
          if (name == null) throw new Error("missing program session");
          expect(await read()).toEqual([name]);

          await owner.kill();
          const other = await owner.newSession({ name: "other" });
          expect(other.activePane?.id).toBe(pane.id);
          const refused = await read().catch((error: unknown) => error);
          expect(refused).toBeInstanceOf(TmuxServerRestartedError);
        });
      },
      40_000,
    );
  }

  testProgram(
    "a lost creation reply finds the program's pane by its mark, not its session's name",
    async () => {
      await Server.withPrivate(async (owner) => {
        await owner.newSession({ name: "home" });
        const raw = new NodeSpawnTransport();
        const lost = new Error("creation reply lost");
        let bystander = "";
        const server = new Server({
          configFile: "/dev/null",
          socketPath: owner.socketPath!,
          engine: {
            async execute(request) {
              const result = await raw.execute(request);
              if (!request.commands.some(([name]) => name === "new-session")) return result;
              const session = (await owner.sessions()).toArray().find((s) => s.name !== "home");
              const name = session?.name;
              if (session === undefined || name == null) throw new Error("missing program session");
              await session.rename("moved");
              bystander = (await owner.newSession({ name })).id;
              throw lost;
            },
          },
        });
        await expect(server.spawn(["true"])).rejects.toBe(lost);
        const sessions = (await owner.sessions()).toArray();
        expect(sessions.map((session) => String(session.id))).toContain(bystander);
        expect(sessions.map((session) => session.name)).not.toContain("moved");
      });
    },
    40_000,
  );

  testProgram(
    "kill follows the original session id after its name is reused",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["cat"]);
        const session = program.pane.session;
        if (session === undefined) throw new Error("missing program session");
        await session.rename("moved");
        const bystander = await server.newSession({ name: program.sessionName });
        await program.kill();
        const ids = (await server.sessions()).toArray().map((item) => item.id);
        expect(ids).toContain(bystander.id);
        expect(ids).not.toContain(session.id);
      });
    },
    40_000,
  );

  for (const placement of ["session", "window", "split"] as const) {
    for (const reply of ["cut", "lost", "confirmed"] as const) {
      testProgram(
        `a ${reply} creation reply leaves no pane of a program in a ${placement} behind`,
        async () => {
          await Server.withPrivate(async (owner) => {
            await owner.newSession({ name: "home" });
            const raw = new NodeSpawnTransport();
            let launches = 0;
            let created = "";
            let others: string[] = [];
            const server = new Server({
              configFile: "/dev/null",
              socketPath: owner.socketPath!,
              engine: {
                async execute(request) {
                  if (request.commands.some(([name]) => name === "respawn-pane")) launches += 1;
                  const result = await raw.execute(request);
                  if (
                    !request.commands.some(
                      ([name]) =>
                        name === "new-session" || name === "split-window" || name === "new-window",
                    )
                  )
                    return result;
                  const stdout = new TextDecoder().decode(result.stdout);
                  created = /%\d+/u.exec(stdout)?.[0] ?? "";
                  // Another client or a hook can add to what tmux made before the start goes on or
                  // is undone, even a pane with the same words in its command, listed first.
                  const mark = /libtmux-ran-[\da-f-]+/u.exec(JSON.stringify(request.commands))?.[0];
                  const copy = `sleep 60; : ${mark ?? "no mark"}`;
                  await owner.cmd("split-window", ["-d", "-b", "-t", created, copy]);
                  others = await panesBut(owner, created);
                  // tmux at its limit leaves out the rest of a format, from the next `#{` on.
                  if (reply === "cut") {
                    return {
                      ...result,
                      stdout: Buffer.from(`${stdout.split("\t", 2).join("\t")}\t\n`),
                    };
                  }
                  throw new TmuxTransportError("lost connection", {
                    delivery: "indeterminate",
                    kind: "timeout",
                    stdout: reply === "confirmed" ? result.stdout : new Uint8Array(),
                  });
                },
              },
            });
            const [from] = (await server.panes()).toArray();
            if (from === undefined) throw new Error("missing original pane");
            const options = placement === "session" ? {} : { from, placement };
            const running = server.run(["sh", "-c", "exit 3"], options);
            if (reply === "cut") expect(await running).toMatchObject({ exitCode: 3 });
            else await rejects(running, TmuxTransportError);
            expect(launches).toBe(reply === "cut" ? 1 : 0);
            expect(others).toHaveLength(2);
            expect(await panesBut(owner, "")).toEqual(others);
          });
        },
        40_000,
      );
    }
  }

  for (const [method, step, delivery] of [
    ["run", "wait-for", "indeterminate"],
    ["spawn", "wait-for", "indeterminate"],
    ["run", "capture-pane", "replied"],
    ["spawn", "list-sessions", "replied"],
  ] as const) {
    for (const kind of ["transport", "version"] as const) {
      testProgram(
        `${method} preserves launch delivery when ${step} fails its ${kind} check`,
        async () => {
          const directory = await makeTestDirectory("ltx-program-");
          const file = join(directory, "calls");
          const native = new NodeSpawnTransport();
          const finished = Promise.withResolvers<void>();
          let channel: string | undefined;
          const failure =
            kind === "transport"
              ? new TmuxTransportError("client refused", {
                  delivery: "not_started",
                  kind: "spawn",
                  stderr: new TextEncoder().encode("client refused"),
                  subcommand: step,
                })
              : new VersionTooLowError({
                  criteriaName: "tmux",
                  delivery: "not_started",
                  serverVersion: "3.2a",
                  since: "3.3a",
                  remedy: "Upgrade tmux",
                });
          try {
            await Server.withPrivate(async (owner) => {
              if (step === "wait-for") await owner.newSession({ name: "home" });
              const server = new Server({
                configFile: "/dev/null",
                socketPath: owner.socketPath!,
                engine: {
                  async execute(request) {
                    if (request.commands.some(([name]) => name === "respawn-pane")) {
                      channel = request.commands.find(
                        ([name, flag]) => name === "wait-for" && flag === "-S",
                      )?.[2];
                      try {
                        return await native.execute(request);
                      } finally {
                        finished.resolve();
                      }
                    }
                    if (
                      request.commands.some(
                        ([name, arg]) =>
                          name === step &&
                          (step !== "wait-for" || arg?.startsWith("libtmux-program-started-")),
                      )
                    ) {
                      await finished.promise;
                      throw failure;
                    }
                    return native.execute(request);
                  },
                },
              });
              const error = await server[method]([
                "sh",
                "-c",
                'printf x >> "$1"',
                "test",
                file,
              ]).catch((e: unknown) => e);
              expect(await readFile(file, "utf8")).toBe("x");
              expect(error).toMatchObject({ delivery, message: failure.message });
              expect(error).toBeInstanceOf(failure.constructor);
              expect(failure.delivery).toBe("not_started");
              if (failure instanceof TmuxTransportError) {
                expect(error).toMatchObject({
                  cause: expect.any(TmuxTransportError),
                  stderr: failure.stderr,
                });
              }
              if (step === "wait-for") {
                if (channel === undefined) throw new Error("missing startup channel");
                await rejects(owner.cmd("wait-for", [channel], { timeoutMs: 250 }), {
                  kind: "timeout",
                });
              }
            });
          } finally {
            await rm(directory, { force: true, recursive: true });
          }
        },
        40_000,
      );
    }
  }

  for (const method of ["run", "spawn"] as const) {
    for (const [stage, delivery] of [
      ["before", "not_started"],
      ["during", "indeterminate"],
      ["after", "replied"],
    ] as const) {
      testProgram(
        `${method} protects a reused pane id when tmux restarts ${stage} launch`,
        async () => {
          await Server.withPrivate(async (owner) => {
            const raw = new NodeSpawnTransport();
            const finished = Promise.withResolvers<void>();
            let attempts = 0;
            let launches = 0;
            let original: Pane | undefined;
            let replacement: Pane | undefined;
            const server = new Server({
              configFile: "/dev/null",
              socketPath: owner.socketPath!,
              engine: {
                async execute(request) {
                  const { commands } = request;
                  if (commands.some(([name]) => name === "respawn-pane")) {
                    attempts += 1;
                    try {
                      const reply = await raw.execute(request);
                      launches += 1;
                      return reply;
                    } finally {
                      finished.resolve();
                    }
                  }
                  const swap = commands.some(([name, channel]) =>
                    stage === "before"
                      ? name === "new-session"
                      : name === "wait-for" && channel?.startsWith("libtmux-program-started-"),
                  );
                  // A launch can finish before its acknowledgment reaches the caller.
                  const delayWait = swap && stage === "during";
                  const result = delayWait ? undefined : await raw.execute(request);
                  if (swap) {
                    if (delayWait) await finished.promise;
                    [original] = (await owner.panes()).toArray();
                    const name = original?.session?.name;
                    if (name == null) throw new Error("missing original session");
                    await owner.kill();
                    const bystander = await owner.newSession({
                      name,
                      shellCommand: "sleep 60",
                    });
                    replacement = bystander.activePane;
                  }
                  return result ?? raw.execute(request);
                },
              },
            });
            const attempt = async (): Promise<void> => {
              if (method === "run") await server.run(["true"], { timeoutMs: 1000 });
              else {
                await using program = await server.spawn(["true"]);
                throw new Error(`spawn returned ${program.pane.id} on the replacement`);
              }
            };
            const error = await attempt().catch((reason: unknown) => reason);
            expect(error).toBeInstanceOf(TmuxServerRestartedError);
            expect(error).toMatchObject({ delivery });
            expect(attempts).toBe(1);
            expect(launches).toBe(stage === "before" ? 0 : 1);
            if (original === undefined || replacement === undefined) {
              throw new Error("the restart missed a pane");
            }
            expect(replacement.id).toBe(original.id);
            expect(replacement.panePid).toBeDefined();
            expect((await replacement.refreshed()).panePid).toBe(replacement.panePid);
          });
        },
        40_000,
      );
    }
  }

  testProgram(
    "a program from a restarted server leaves the new server's pane of its id alone",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        const options = {
          configFile: "/dev/null",
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "restarted"),
          tmuxBin: fixture.tmuxExecutable,
        };
        const server = new Server(options);
        try {
          const program = await server.spawn(["sleep", "300"], { orphanAfterMs: 1000 });
          await server.kill();
          const replacement = new Server(options);
          await replacement.newSession({ name: "bystander", shellCommand: "sleep 300" });
          const [bystander] = (await replacement.panes()).toArray();
          expect(bystander?.id).toBe(program.pane.id);
          // The first Server reads the new daemon, so a raw id guarded by what it last saw would pass.
          const current = (await server.panes()).one({ id: program.pane.id });
          await rejects(program.output(), TmuxServerRestartedError);
          expect((await current.refreshed()).id).toBe(current.id);
          await rejects(program.wait({ timeoutMs: 500 }), TmuxServerRestartedError);
          expect((await current.refreshed()).id).toBe(current.id);
          // Past a renewal: none may lease the bystander, whose timer would kill it.
          await new Promise((resolve) => setTimeout(resolve, 1500));
          const [lease = ""] = await replacement.cmd("show-options", [
            "-p",
            "-q",
            "-v",
            "-t",
            bystander?.id ?? "",
            "@libtmux-lease",
          ]);
          expect(lease).toBe("");
          await program.kill();
          expect(await replacement.hasSession("bystander")).toBe(true);
        } finally {
          if (await server.isAlive()) await server.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a pane killed from outside hangs up its program, as a shell's would",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sleep", "300"], { orphanAfterMs: null });
        const sh = await panePid(server, program.pane.id);
        const child = await eventually(
          async () =>
            Number(spawnSync("ps", ["-o", "pid=", "--ppid", String(sh)]).stdout.toString()),
          (pid) => pid > 0,
          5000,
        );
        await server.cmd("kill-session", ["-t", `=${program.sessionName}`]);
        expect(
          await eventually(
            async () => [child, sh].filter(processExists),
            (running) => running.length === 0,
            5000,
          ),
        ).toEqual([]);
      });
    },
    40_000,
  );

  testProgram(
    "a pane killed from outside lets its caller exit, by a wait or a renewal",
    async () => {
      await withServer(async (_server, _directory, fixture) => {
        const environment = {
          LTX_PROGRAM_SERVER: JSON.stringify({
            environment: fixture.controllerEnvironment,
            socketPath: fixture.socketPath,
            tmuxBin: fixture.tmuxExecutable,
          }),
        };
        // tmux fires no event for the kill, so only the wait's read or the lease's renewal sees it.
        for (const [options, after] of [
          ["{ orphanAfterMs: null }", "await program.wait().catch(() => undefined);"],
          ["{ orphanAfterMs: 1500 }", ""],
        ]) {
          const caller = spawn(
            process.execPath,
            moduleArguments(
              `import { Server } from ${JSON.stringify(SERVER_MODULE)};
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const program = await server.spawn(["sleep", "300"], ${options});
await server.cmd("kill-pane", ["-t", program.pane.id]);
${after}`,
            ),
            {
              env: { ...process.env, ...environment },
              stdio: ["ignore", "ignore", "inherit"],
              timeout: 10_000,
              killSignal: "SIGKILL",
            },
          );
          // eslint-disable-next-line no-await-in-loop -- one caller at a time.
          const ended = await new Promise<number | null>((resolve) => caller.once("exit", resolve));
          expect(ended).toBe(0);
        }
      });
    },
    40_000,
  );

  testProgram(
    "a window beside a killed caller's pane goes, and the pane's session stays",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        const session = await server.newSession({ name: "person" });
        const windows = async (): Promise<number> =>
          (await server.cmd("list-windows", ["-t", "=person", "-F", "#{window_id}"])).length;
        const pid = await withCaller(
          `import { Server } from ${JSON.stringify(SERVER_MODULE)};
const server = new Server(JSON.parse(process.env.LTX_PROGRAM_SERVER));
const from = (await server.panes()).toArray().find((pane) => pane.id === process.env.LTX_FROM);
const program = await server.spawn(["sh", "-c", "trap '' HUP TERM; sleep 300"], { from, orphanAfterMs: 1000 });
console.log(JSON.stringify({ pane: program.pane.id }));
setInterval(() => undefined, 1000);`,
          {
            LTX_FROM: session.activePane?.id ?? "",
            LTX_PROGRAM_SERVER: JSON.stringify({
              environment: fixture.controllerEnvironment,
              socketPath: fixture.socketPath,
              tmuxBin: fixture.tmuxExecutable,
            }),
          },
          async (first) => {
            const { pane } = first as { pane: string };
            expect(await windows()).toBe(2);
            return panePid(server, pane);
          },
        );
        expect(
          await eventually(
            async () => ({ windows: await windows(), processRunning: processExists(pid) }),
            ({ windows: count, processRunning }) => count === 1 && !processRunning,
            5000,
          ),
        ).toEqual({ windows: 1, processRunning: false });
        expect(await server.hasSession("person")).toBe(true);
      });
    },
    40_000,
  );

  testProgram(
    "a program outlives a signal it sends its own group and ignores, and none is ignored for it",
    async () => {
      await withServer(async (server) => {
        for (const signal of ["USR1", "USR2", "ALRM", "PIPE", "TERM", "INT", "QUIT", "XCPU"]) {
          const survives = `trap : ${signal}; echo before; kill -s ${signal} 0; echo after; exit 3`;
          // eslint-disable-next-line no-await-in-loop -- one pane at a time is enough.
          expect(await server.run(["sh", "-c", survives])).toMatchObject({
            exitCode: 3,
            lostEnd: false,
            output: "before\nafter",
          });
          // eslint-disable-next-line no-await-in-loop -- as above.
          expect(await server.run(["sh", "-c", `kill -s ${signal} $$; exit 3`])).toMatchObject({
            exitCode: null,
            signalCode: `SIG${signal}`,
          });
        }
      });
    },
    60_000,
  );

  testProgram(
    "a program whose output Ctrl-S stopped is reported as it exits",
    async () => {
      await withServer(async (server) => {
        // Nothing can be written to the terminal from Ctrl-S on, the wrapper's own mark included.
        const script = "stty ixon -ixany -echo; echo ready; read -r line; exit 5";
        await using program = await server.spawn(["sh", "-c", script]);
        await program.pane.waitForText("ready", { timeoutMs: deadlineMs(10_000) });
        await program.pane.sendKeys("C-s", { enter: false });
        await program.pane.sendKeys("Enter", { enter: false });
        expect(await program.wait()).toEqual({ exitCode: 5, signalCode: null });
        expect(await program.output()).toMatchObject({ ended: true, lostEnd: true, text: "ready" });
      });
    },
    60_000,
  );

  testProgram(
    "a run or stream that ends without its mark says its end may be lost",
    async () => {
      await withServer(async (server) => {
        // This ends the wrapper before its mark, as a pane tmux removed early would read.
        const cut = await server.run(["sh", "-c", "echo hi; kill -KILL $PPID; sleep 1"]);
        expect(cut).toMatchObject({ lostEnd: true, output: "hi", signalCode: "SIGKILL" });
        // A SIGKILL to the group stops the wrapper before its mark too: the end is unproven.
        const killed = await server.run(["sh", "-c", "echo hi; kill -KILL 0"]);
        expect(killed).toMatchObject({ lostEnd: true, output: "hi", signalCode: "SIGKILL" });
        expect((await server.run(["echo", "whole"])).lostEnd).toBe(false);
        await using streamed = await server.spawn(
          ["sh", "-c", "echo hi; kill -KILL $PPID; sleep 1"],
          { stream: true },
        );
        let text = "";
        const reading = (async () => {
          for await (const chunk of streamed.stream()) text += chunk;
        })();
        await rejects(reading, OutputLostError);
        expect(text).toBe("hi\r\n");
        expect(await streamed.output()).toEqual({
          ended: true,
          lostEnd: true,
          lostStart: false,
          text: "hi",
        });
      });
    },
    40_000,
  );

  testProgram(
    "a spawn holds a lease unless orphanAfterMs is null",
    async () => {
      await withServer(async (server) => {
        await using leased = await server.spawn(["sleep", "30"]);
        await using unleased = await server.spawn(["sleep", "30"], { orphanAfterMs: null });
        const lease = async (paneId: string): Promise<readonly string[]> =>
          server.cmd("show-options", ["-p", "-v", "-t", paneId, "@libtmux-lease"]).catch(() => []);
        expect(await lease(leased.pane.id)).toEqual(["0"]);
        expect(await lease(unleased.pane.id)).toEqual([]);
      });
    },
    40_000,
  );

  testProgram(
    "a lease stops renewing once its pane is removed from outside",
    async () => {
      await withServer(async (_server, _directory, fixture) => {
        let renewals = 0;
        const observed = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: (report) => {
            if (report.commands.some((command) => command.includes("@libtmux-lease")))
              renewals += 1;
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const program = await observed.spawn(["sleep", "30"], { orphanAfterMs: 1000 });
        await observed.cmd("kill-pane", ["-t", program.pane.id]);
        // One renewal finds the pane gone; none follow it.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const seen = renewals;
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect(renewals).toBe(seen);
        await program.kill().catch(() => undefined);
      });
    },
    40_000,
  );

  testProgram(
    "a lease that expires after its pane is gone ends no other program",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        // Ended before its first renewal, the run leaves one timer behind, at token 0.
        await server.run(["true"], { orphanAfterMs: 1000 });
        await using other = await server.spawn(["sleep", "30"]);
        const [session = ""] = await server.cmd("display-message", [
          "-p",
          "-t",
          other.pane.id,
          "#{session_id}",
        ]);
        // tmux takes an attached client as current when the timer runs.
        const client = spawn(
          fixture.tmuxExecutable,
          ["-S", fixture.socketPath, "-C", "attach", "-t", session],
          { env: fixture.controllerEnvironment, stdio: ["pipe", "ignore", "ignore"] },
        );
        try {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          expect(
            await server.cmd("display-message", ["-p", "-t", other.pane.id, "#{pane_dead}"]),
          ).toEqual(["0"]);
        } finally {
          client.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a kill whose pane goes after its liveness read signals no other program",
    async () => {
      await withServer(async (server, _directory, fixture) => {
        let paneId = "";
        const observed = new Server({
          environment: fixture.controllerEnvironment,
          // Removes the pane the moment the kill has read it alive, before it signals.
          onInvocation: (report) => {
            const read = (c: readonly string[]): boolean =>
              c.includes(paneId) && c.some((arg) => arg.includes("#{pane_dead_status}"));
            if (paneId !== "" && report.commands.some(read)) {
              spawnSync(
                fixture.tmuxExecutable,
                ["-S", fixture.socketPath, "kill-pane", "-t", paneId],
                {
                  env: fixture.controllerEnvironment,
                },
              );
              paneId = "";
            }
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        const program = await observed.spawn(["sleep", "30"]);
        await using other = await server.spawn(["sleep", "30"]);
        const [session = ""] = await server.cmd("display-message", [
          "-p",
          "-t",
          other.pane.id,
          "#{session_id}",
        ]);
        const client = spawn(
          fixture.tmuxExecutable,
          ["-S", fixture.socketPath, "-C", "attach", "-t", session],
          { env: fixture.controllerEnvironment, stdio: ["pipe", "ignore", "ignore"] },
        );
        try {
          await new Promise((resolve) => setTimeout(resolve, 300));
          paneId = program.pane.id;
          await program.kill().catch(() => undefined);
          // The hook clears this once it has removed the pane.
          expect(paneId).toBe("");
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(
            await server.cmd("display-message", ["-p", "-t", other.pane.id, "#{pane_dead}"]),
          ).toEqual(["0"]);
        } finally {
          client.kill();
        }
      });
    },
    40_000,
  );

  for (const [hook, placement] of [
    ["after-new-session", "session"],
    ["after-new-window", "window"],
    ["after-split-window", "split"],
  ] as const) {
    // A split that takes the focus also makes the window's active pane another one.
    const split = 'split-window -h "sleep 60"';
    for (const command of hook === "after-split-window"
      ? ["select-layout tiled"]
      : [split, split.replace("-h", "-d -h"), `${split} ; rename-window theirs`]) {
      testProgram(
        `a program in a ${placement} starts, and only its pane closes, under ${hook} '${command}'`,
        async () => {
          await withServer(async (server) => {
            const from = (await server.panes()).one();
            const options: SpawnOptions = placement === "session" ? {} : { from, placement };
            await server.cmd("set-hook", ["-g", hook, command]);
            const run = await server.run(["sh", "-c", "echo hi; exit 7"], options);
            expect(run).toMatchObject({ exitCode: 7, lostEnd: false, output: "hi" });
            const program = await server.spawn(["sleep", "30"], options);
            const pid = await panePid(server, program.pane.id);
            // What the hook opened beside either program is the user's, and stays.
            const others = await panesBut(server, program.pane.id);
            expect(others).toHaveLength(hook === "after-split-window" ? 1 : 3);
            await program.kill();
            expect(processExists(pid)).toBe(false);
            expect(await panesBut(server, "")).toEqual(others);
          });
        },
        40_000,
      );
    }
  }

  for (const [hook, command] of [
    ["after-new-session", "link-window -d -s theirs:logs"],
    ["after-new-session", "join-pane -d -s theirs:logs.1"],
    ["after-new-window", "join-pane -d -s theirs:logs.1"],
  ] as const) {
    testProgram(
      `a window or pane that ${hook} '${command}' brings beside a program outlives it`,
      async () => {
        await withServer(async (server) => {
          const from = (await server.panes()).one();
          await server.cmd("new-session", ["-d", "-s", "theirs", "sleep 60"]);
          await server.cmd("new-window", ["-d", "-t", "theirs:", "-n", "logs", "sleep 60"]);
          await server.cmd("split-window", ["-d", "-t", "theirs:logs", "sleep 60"]);
          const before = await panesBut(server, "");
          await server.cmd("set-hook", ["-g", hook, command]);
          const options: SpawnOptions = hook === "after-new-session" ? {} : { from };
          expect((await server.run(["echo", "hi"], options)).output).toBe("hi");
          // A linked window's panes are listed once for each session that has it.
          expect([...new Set(await panesBut(server, ""))]).toEqual(before);
        });
      },
      40_000,
    );
  }

  testProgram(
    "a pane another client adds while a hook holds up the start outlives the program",
    async () => {
      await withServer(async (server) => {
        await server.cmd("set-hook", ["-g", "after-new-session", "run-shell 'sleep 1'"]);
        const starting = server.spawn(["sleep", "30"]);
        let made: string | undefined;
        for (
          const end = performance.now() + deadlineMs(10_000);
          made === undefined && performance.now() < end;
        ) {
          // eslint-disable-next-line no-await-in-loop -- until the hook holds the start.
          const names = await server.cmd("list-sessions", ["-F", "#{session_name}"]);
          made = names.find((name) => name.startsWith("libtmux-program-"));
        }
        await server.cmd("split-window", ["-d", "-t", `=${made ?? ""}:`, "sleep 60"]);
        const program = await starting;
        const others = await panesBut(server, program.pane.id);
        expect(others).toHaveLength(2);
        await program.kill();
        expect(await panesBut(server, "")).toEqual(others);
      });
    },
    40_000,
  );

  for (const [hook, placement] of [
    ["after-new-session", "session"],
    ["after-new-window", "window"],
    ["after-split-window", "split"],
    ["after-set-option", "session"],
  ] as const) {
    for (const command of ["sleep 0.3", "echo theirs", "exit 1"]) {
      testProgram(
        `a program in a ${placement} starts under ${hook} 'run-shell "${command}"'`,
        async () => {
          await withServer(async (server) => {
            const from = (await server.panes()).one();
            const options: SpawnOptions = placement === "session" ? {} : { from, placement };
            const before = await panesBut(server, "");
            await server.cmd("set-hook", ["-g", hook, `run-shell "${command}"`]);
            const run = await server.run(["sh", "-c", "echo hi; exit 7"], options);
            expect(run).toMatchObject({ exitCode: 7, lostEnd: false, output: "hi" });
            expect(await panesBut(server, "")).toEqual(before);
          });
        },
        40_000,
      );
    }
  }

  testProgram(
    "a pane is a start's own only while its command is the whole placeholder",
    async () => {
      await withServer(async (server) => {
        // The last argument is a directory's name, which can hold all that tmux reads in a format.
        const argv = ["sh", "-c", "sleep 60", `a b'c"d\\e,f:g;h{i}j#{pane_id}#[k]%d%%$HOME\`üé~`];
        const holds = async (command: readonly string[]): Promise<readonly string[]> => {
          const [id = ""] = await server.cmd("new-window", [
            "-dPF",
            "#{pane_id}",
            "--",
            ...command,
          ]);
          const check = ["-F", "-t", id, holdsCommand(argv), "display-message -p yes"];
          return server.cmd("if-shell", check);
        };
        expect(await holds(argv)).toEqual(["yes"]);
        expect(await holds([...argv, "more"])).toEqual([]);
        expect(await holds(["sh", "-c", "sleep 60 # $*", "sh", quoteCommand(argv)])).toEqual([]);
      });
    },
    40_000,
  );

  for (const [hook, placement] of [
    ["after-new-session", "session"],
    ["after-new-window", "window"],
    ["after-split-window", "split"],
  ] as const) {
    // tmux can cut the program's own row short, and even leave out all of it.
    for (const [row, alsoHook] of [
      ["cut short", undefined],
      ["cut short", "after-list-panes"],
      ["missing", undefined],
    ] as const) {
      const hooks = alsoHook === undefined ? hook : `${hook} and ${alsoHook}`;
      testProgram(
        `a user's pane whose row ${hooks} prints stays the user's, the program's row ${row}`,
        async () => {
          await withServer(async (owner, _directory, fixture) => {
            await owner.cmd("new-session", ["-d", "-s", "theirs", "sleep 60"]);
            const before = await panesBut(owner, "");
            const rows: string[] = [];
            const server = serverThrough(fixture, async (request, native) => {
              const result = await native(request);
              if (!request.commands.some(([name]) => name === hook.slice("after-".length)))
                return result;
              const [own = "", ...others] = new TextDecoder().decode(result.stdout).split("\n");
              rows.push(...others.filter((line) => line.startsWith("libtmux-ran-")));
              const kept = row === "missing" ? [] : [own.split("\t", 2).join("\t")];
              return { ...result, stdout: Buffer.from([...kept, ...others].join("\n")) };
            });
            const [from] = (await server.panes()).toArray();
            if (from === undefined) throw new Error("missing original pane");
            const options: SpawnOptions = placement === "session" ? {} : { from, placement };
            const copy = "display-message -p -t theirs: '#{E:hook_flag_F}'";
            await owner.cmd("set-hook", ["-g", hook, copy]);
            if (alsoHook !== undefined) await owner.cmd("set-hook", ["-g", alsoHook, copy]);
            const run = await server.run(["sh", "-c", "echo hi; exit 7"], options);
            expect(run).toMatchObject({ exitCode: 7, output: "hi" });
            expect(rows).toHaveLength(1);
            if (alsoHook !== undefined) await owner.cmd("set-hook", ["-gu", alsoHook]);
            expect(await panesBut(owner, "")).toEqual(before);
          });
        },
        40_000,
      );
    }

    // The second of the hook's commands makes the client of the refused one exit 0.
    for (const [exit, also] of [
      [1, ""],
      [0, " ; run-shell true"],
    ] as const) {
      testProgram(
        `a ${placement} that tmux refuses names and touches no pane a hook prints, its exit ${String(exit)}`,
        async () => {
          await withServer(async (owner, _directory, fixture) => {
            await owner.cmd("new-session", ["-d", "-s", "theirs", "sleep 60"]);
            await using other = await owner.spawn(["sleep", "60"]);
            const before = await panesBut(owner, "");
            const rows: string[] = [];
            const server = serverThrough(fixture, async (request, native) => {
              const creates = hook.slice("after-".length);
              const commands = request.commands.map((command) =>
                command.map((word, at) => {
                  if (command[0] !== creates) return word;
                  if (command[at - 1] === "-t") return "nosuch:";
                  return word === "120" ? "100000" : word;
                }),
              ) as unknown as EngineRequest["commands"];
              const result = await native({ ...request, commands });
              const lines = new TextDecoder().decode(result.stdout).split("\n");
              rows.push(...lines.filter((line) => line.startsWith("libtmux-ran-")));
              return result;
            });
            const [from] = (await server.panes()).toArray();
            if (from === undefined) throw new Error("missing original pane");
            const options: SpawnOptions =
              placement === "session" ? { width: 120 } : { from, placement };
            for (const pane of ["theirs:", other.pane.id]) {
              /* eslint-disable no-await-in-loop -- one hook at a time. */
              rows.length = 0;
              const copy = `display-message -p -t ${pane} '#{E:hook_flag_F}'${also}`;
              await owner.cmd("set-hook", ["-g", "command-error", copy]);
              const refusal = await server
                .run(["sh", "-c", "exit 7"], options)
                .catch((error: unknown) => error);
              expect(rows.length).toBeGreaterThan(0);
              expect(String(refusal)).toMatch(
                exit === 0
                  ? /tmux did not identify the new program pane$/u
                  : / failed: (?:width too large|can't find session: nosuch)$/u,
              );
              await owner.cmd("set-hook", ["-gu", "command-error"]);
              expect(await panesBut(owner, "")).toEqual(before);
              /* eslint-enable no-await-in-loop */
            }
            expect((await other.output()).ended).toBe(false);
          });
        },
        40_000,
      );
    }
  }

  testProgram(
    "a pane whose command a hook replaced before the start is left alone",
    async () => {
      await withServer(async (server) => {
        const before = await panesBut(server, "");
        await server.cmd("set-hook", ["-g", "after-new-session", "respawn-pane -k 'sleep 60'"]);
        await rejects(
          server.run(["true"]),
          /%\d+ does not hold what the start put in its own pane, so nothing was started or removed/u,
        );
        const left = await server.cmd("list-panes", ["-a", "-F", "#{pane_start_command}"]);
        expect(left.filter((command) => command.includes("sleep 60"))).toHaveLength(1);
        expect(await panesBut(server, "")).toHaveLength(before.length + 1);
      });
    },
    40_000,
  );

  testProgram(
    "a hook that fails once the program has started does not fail the start",
    async () => {
      await withServer(async (owner, _directory, fixture) => {
        await owner.cmd("set-hook", ["-g", "after-set-option", "select-pane -t nosuch"]);
        let late = 0;
        const server = serverThrough(fixture, async (request, native) => {
          const [name, channel] = request.commands[1] ?? [];
          // The client that waits for the start, slower than the program and the list that failed.
          if (name === "wait-for" && channel?.startsWith("libtmux-program-started-") === true) {
            late += 1;
            await new Promise((resolve) => setTimeout(resolve, 1000));
          }
          return native(request);
        });
        expect(await server.run(["sh", "-c", "exit 3"])).toMatchObject({ exitCode: 3 });
        expect(late).toBe(1);
      });
    },
    40_000,
  );

  testProgram(
    "a failing after-display-message hook leaves no program behind and does not stop a kill",
    async () => {
      await withServer(async (server) => {
        const before = await panesBut(server, "");
        const ended = await server.spawn(["sh", "-c", "sleep 1; exit 3"]);
        const live = await server.spawn(["sleep", "30"]);
        await server.cmd("set-hook", ["-g", "after-display-message", "run-shell 'exit 1'"]);
        expect(await ended.wait({ timeoutMs: deadlineMs(10_000) })).toMatchObject({ exitCode: 3 });
        await ended.kill();
        await live.kill();
        // tmux prints the hook's text into the screen and the objects that these read.
        await rejects(server.run(["true"]), TmuxCommandError);
        await rejects(server.spawn(["sleep", "30"]), LibTmuxError);
        expect(await panesBut(server, "")).toEqual(before);
      });
    },
    40_000,
  );

  testProgram(
    "a hook that closes the program's pane before the start is named in the error",
    async () => {
      await withServer(async (server) => {
        const before = await panesBut(server, "");
        await server.cmd("set-hook", ["-g", "after-new-session", "kill-session"]);
        await rejects(server.run(["true"]), /closed before the program started; a tmux hook/u);
        expect(await panesBut(server, "")).toEqual(before);
      });
    },
    40_000,
  );

  testProgram(
    "a split beside a pane leaves its window, its options and its focus as they were",
    async () => {
      await withServer(async (server) => {
        const session = await server.newSession({ name: "work" });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("a new session has a pane");
        const result = await server.run(["echo", "beside"], { from: pane, placement: "split" });
        expect(result.output).toBe("beside");
        expect(await server.cmd("list-panes", ["-t", "=work:", "-F", "#{pane_id}"])).toEqual([
          pane.id,
        ]);
        expect(
          await server.cmd("show-options", ["-w", "-v", "-t", pane.id, "remain-on-exit"]),
        ).toEqual([]);
        expect(await server.cmd("display-message", ["-p", "-t", "=work:", "#{pane_id}"])).toEqual([
          pane.id,
        ]);
      });
    },
    40_000,
  );

  testProgram(
    "a kept pane stays, dead and showing the output, for a person to close",
    async () => {
      await withServer(async (server) => {
        const session = await server.newSession({ name: "work" });
        const pane = session.activePane;
        if (pane === undefined) throw new Error("a new session has a pane");
        const result = await server.run(["sh", "-c", "echo kept; exit 2"], {
          from: pane,
          keep: true,
          placement: "split",
        });
        expect(result.exitCode).toBe(2);
        const ids = await server.cmd("list-panes", ["-t", "=work:", "-F", "#{pane_id}"]);
        const kept = (await server.panes())
          .toArray()
          .find((each) => ids.includes(each.id) && each.id !== pane.id);
        if (kept === undefined) throw new Error("the kept pane is gone");
        expect(await server.cmd("display-message", ["-p", "-t", kept.id, "#{pane_dead}"])).toEqual([
          "1",
        ]);
        expect((await kept.capture()).filter((text) => text !== "")).toEqual(["kept"]);

        let name = "";
        {
          await using program = await server.spawn(["sleep", "30"], { keep: true });
          name = program.sessionName;
        }
        // Disposal ended the program and left its session.
        expect(
          await server.cmd("display-message", ["-p", "-t", `=${name}:`, "#{pane_dead}"]),
        ).toEqual(["1"]);
      });
    },
    40_000,
  );

  testProgram(
    "input reaches the program's stdin, byte for byte",
    async () => {
      await withServer(async (server) => {
        expect((await server.run(["sort"], { input: "pear\napple\n" })).output).toBe("apple\npear");
        const bytes = new Uint8Array([0, 1, 2, 255, 10]);
        expect((await server.run(["wc", "-c"], { input: bytes })).output.trim()).toBe("5");
        // The terminal is still the program's output, and its tty.
        expect(
          (await server.run(["sh", "-c", "cat; [ -t 1 ] && echo tty"], { input: "in\n" })).output,
        ).toBe("in\ntty");
      });
    },
    40_000,
  );

  testProgram(
    "maxStreamBytes stops the copy and says so after what it kept",
    async () => {
      await withServer(async (server) => {
        await using program = await server.spawn(["seq", "1", "100000"], {
          maxStreamBytes: 100,
          stream: true,
        });
        let text = "";
        const reading = (async () => {
          for await (const chunk of program.stream()) text += chunk;
        })();
        await rejects(reading, LibTmuxError);
        expect(new TextEncoder().encode(text)).toHaveLength(100);
        expect(await program.wait({ timeoutMs: 10_000 })).toEqual({
          exitCode: 0,
          signalCode: null,
        });

        await using fits = await server.spawn(["printf", "12345"], {
          maxStreamBytes: 5,
          stream: true,
        });
        let whole = "";
        for await (const chunk of fits.stream()) whole += chunk;
        expect(whole).toBe("12345");
      });
    },
    40_000,
  );

  testProgram(
    "maxStreamBytes measures copied bytes before UTF-8 decoding",
    async () => {
      await withServer(async (server) => {
        const cases = [
          ["caf\\351", 4, "caf\ufffd"],
          ["caf\\351", 5, "caf\ufffd"],
          ["caf\\303\\251", 4, "caf"],
          ["caf\\303\\251", 5, "café"],
          ["\\357\\273\\277X", 1, ""],
        ] as const;
        for (const [format, limit, expected] of cases) {
          const argv = ["/usr/bin/printf", format] as const;
          const direct = spawnSync(argv[0], [argv[1]]);
          expect(direct.status).toBe(0);
          // eslint-disable-next-line no-await-in-loop -- exercise one byte limit at a time.
          await using program = await server.spawn(argv, { stream: true, maxStreamBytes: limit });
          let text = "";
          const reading = (async () => {
            for await (const chunk of program.stream()) text += chunk;
          })();
          if (direct.stdout.byteLength > limit) {
            // eslint-disable-next-line no-await-in-loop -- same.
            await rejects(reading, StreamLimitError);
          } else {
            // eslint-disable-next-line no-await-in-loop -- same.
            await reading;
          }
          expect(text).toBe(expected);
        }
      });
    },
    40_000,
  );

  testProgram(
    "a stream paused across a kill still delivers what was written before it",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(
          ["sh", "-c", "echo one; sleep 0.2; echo two; sleep 0.2; echo three; exec sleep 30"],
          { stream: true },
        );
        const stream = program.stream();
        let text = String((await stream.next()).value);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await program.kill();
        const ended = await (async () => {
          for await (const chunk of stream) text += chunk;
        })().catch((error: unknown) => error);
        expect(text.replaceAll("\r", "")).toBe("one\ntwo\nthree\n");
        expect(ended).toBeInstanceOf(LibTmuxError);
      });
    },
    40_000,
  );

  testProgram(
    "a stream its reader drops closes its copy once collected",
    async () => {
      if (typeof Bun === "undefined") return;
      await withServer(async (_server, _directory, fixture) => {
        const index = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
        // Bun raises when it collects a file left open; the dropped stream held one.
        const script = `
          import { readdirSync, readlinkSync } from "node:fs";
          const { Server } = await import(${JSON.stringify(index)});
          const server = new Server({ socketPath: ${JSON.stringify(fixture.socketPath)} });
          await (async () => {
            await using program = await server.spawn(["sh", "-c", "echo 1; exec sleep 30"], {
              stream: true,
            });
            await program.stream().next();
          })();
          for (let round = 0; round < 5; round += 1) {
            Bun.gc(true);
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const open = readdirSync("/proc/self/fd").filter((fd) => {
            try { return readlinkSync("/proc/self/fd/" + fd).includes("ltx-program-"); } catch { return false; }
          });
          console.log("open copies:", open.length);
        `;
        const child = spawnSync("bun", ["-e", script], {
          encoding: "utf8",
          env: { ...process.env, ...fixture.controllerEnvironment },
        });
        expect(child.stderr).not.toContain("garbage collection");
        expect(child.stdout).toContain("open copies: 0");
        expect(child.status).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a stream its reader drops while its program runs closes its copy once collected",
    async () => {
      if (typeof Bun === "undefined") return;
      await withServer(async (_server, _directory, fixture) => {
        const index = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
        // The program outlives the dropped stream, so its exit cannot be what closes the copy.
        const script = `
          import { readdirSync, readlinkSync } from "node:fs";
          const { Server } = await import(${JSON.stringify(index)});
          const server = new Server({ socketPath: ${JSON.stringify(fixture.socketPath)} });
          const program = await server.spawn(["sh", "-c", "echo 1; exec sleep 30"], {
            stream: true,
          });
          await (async () => {
            await program.stream().next();
          })();
          for (let round = 0; round < 5; round += 1) {
            Bun.gc(true);
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const open = readdirSync("/proc/self/fd").filter((fd) => {
            try { return readlinkSync("/proc/self/fd/" + fd).includes("ltx-program-"); } catch { return false; }
          });
          console.log("open copies:", open.length);
          await program.kill();
        `;
        const child = spawnSync("bun", ["-e", script], {
          encoding: "utf8",
          env: { ...process.env, ...fixture.controllerEnvironment },
        });
        expect(child.stderr).not.toContain("garbage collection");
        expect(child.stdout).toContain("open copies: 0");
        expect(child.status).toBe(0);
      });
    },
    40_000,
  );

  testProgram(
    "a capped stream leaves nothing in the server's TMPDIR",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        // uutils' stdbuf makes a directory under TMPDIR on every run and never removes it.
        // A pipe-pane job sees the server's own environment, so the server starts with it.
        const scratch = join(directory, "tmpdir");
        await mkdir(scratch);
        const server = new Server({
          configFile: "/dev/null",
          environment: { ...fixture.controllerEnvironment, TMPDIR: scratch },
          socketPath: join(directory, "capped"),
          tmuxBin: fixture.tmuxExecutable,
        });
        try {
          await server.newSession({ name: "keep" });
          await using program = await server.spawn(["printf", "12345"], {
            maxStreamBytes: 1024,
            stream: true,
          });
          let text = "";
          for await (const chunk of program.stream()) text += chunk;
          expect(text).toBe("12345");
          expect(await readdir(scratch)).toEqual([]);
        } finally {
          if (await server.isAlive()) await server.kill();
        }
      });
    },
    40_000,
  );

  testProgram(
    "a limit that lands inside the end mark still fits output below it",
    async () => {
      await withServer(async (server) => {
        // The mark is ST, OSC 7, the run's mark and BEL: 55 bytes, and 70 with a reason.
        const limits = Array.from({ length: 80 }, (_, index) => index + 3);
        const streamed = async (limit: number): Promise<string> => {
          await using program = await server.spawn(["printf", "12345"], {
            maxStreamBytes: limit,
            stream: true,
          });
          let text = "";
          try {
            for await (const chunk of program.stream()) text += chunk;
          } catch (error) {
            return `${text} ${(error as Error).name}`;
          }
          return text;
        };
        const results: string[] = [];
        for (let at = 0; at < limits.length; at += 16) {
          // eslint-disable-next-line no-await-in-loop -- sixteen at a time.
          results.push(...(await Promise.all(limits.slice(at, at + 16).map(streamed))));
        }
        expect(results.slice(0, 2)).toEqual(["123 StreamLimitError", "1234 StreamLimitError"]);
        expect(new Set(results.slice(2))).toEqual(new Set(["12345"]));
      });
    },
    60_000,
  );

  testProgram(
    "refuses input, stream and separateStderr, leaving nothing, when tmux cannot see its files",
    async () => {
      await withServer(async (_server, directory, fixture) => {
        // A tmux whose shell writes nowhere this process can see, as a remote one would.
        const elsewhere = join(directory, "tmux-elsewhere");
        await writeElsewhere(elsewhere, { tmux: fixture.tmuxExecutable });
        const remote = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: elsewhere,
        });
        await rejects(remote.run(["cat"], { input: "x" }), ServerNotLocalError);
        await rejects(remote.spawn(["true"], { stream: true }), ServerNotLocalError);
        await rejects(remote.run(["true"], { separateStderr: true }), ServerNotLocalError);
        expect(await programSessions(remote)).toBe(0);
      });
    },
    40_000,
  );

  test.concurrent("refuses placements and limits its options do not fit", async () => {
    await withServer(async (server) => {
      const pane = (await server.panes()).toArray()[0];
      if (pane === undefined) throw new Error("the fixture has a pane");
      await rejects(server.run(["true"], { placement: "split" }), TypeError);
      await rejects(server.run(["true"], { from: pane, placement: "session" }), TypeError);
      await rejects(server.run(["true"], { from: pane, placement: "split", height: 5 }), TypeError);
      await rejects(server.spawn(["true"], { maxStreamBytes: 10 }), TypeError);
      await rejects(server.spawn(["true"], { orphanAfterMs: 999 }), TypeError);
      expect(await programSessions(server)).toBe(0);
    });
  }, 40_000);

  testProgram(
    "refuses a from pane of another tmux server before creating anything",
    async () => {
      await withServer(async (server, directory, fixture) => {
        const other = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: join(directory, "other.sock"),
          tmuxBin: fixture.tmuxExecutable,
        });
        const session = await other.newSession({ name: "elsewhere" });
        try {
          const pane = session.activePane;
          if (pane === undefined) throw new Error("a new session has a pane");
          await rejects(server.run(["true"], { from: pane }), TypeError);
          expect(await programSessions(server)).toBe(0);
          expect((await server.windows()).toArray().length).toBe(1);
        } finally {
          await other.cmd("kill-server", []).catch(() => undefined);
        }
      });
    },
    40_000,
  );

  test.concurrent("refuses an argv[0] that a shell's exec would read as its own option", async () => {
    await withServer(async (server) => {
      await rejects(server.run(["-l"]), TypeError);
    });
  }, 40_000);

  testProgram(
    "from a pane: its directory and session environment, and only its own window goes",
    async () => {
      await withServer(async (server, directory) => {
        const session = await server.newSession({ name: "work", startDirectory: directory });
        await server.cmd("set-environment", ["-t", "=work", "PROJECT_ENV", "from-session"]);
        const pane = session.activePane;
        if (pane === undefined) throw new Error("a new session has a pane");
        const windows = (await server.windows()).toArray().length;
        const result = await server.run(["sh", "-c", 'echo "$(pwd -P) $PROJECT_ENV"'], {
          from: pane,
        });
        expect(result.output).toBe(`${await realpath(directory)} from-session`);
        expect((await server.windows()).toArray().length).toBe(windows);
        expect(await server.hasSession("work")).toBe(true);
        await rejects(server.run(["true"], { from: pane, width: 80 }), TypeError);
      });
    },
    40_000,
  );

  testProgram(
    "takes a start directory literally, # and all",
    async () => {
      await withServer(async (server, directory) => {
        const literal = join(directory, "build#{pane_id}#2");
        await mkdir(literal);
        expect((await server.run(["pwd", "-P"], { startDirectory: literal })).output).toBe(
          await realpath(literal),
        );
      });
    },
    40_000,
  );

  testProgram(
    "a wait during a kill settles without spinning",
    async () => {
      await withServer(async (_server, _directory, fixture) => {
        let reads = 0;
        const observed = new Server({
          environment: fixture.controllerEnvironment,
          onInvocation: (report) => {
            if (report.commands.some(([name]) => name === "display-message")) reads += 1;
          },
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        // Ignores SIGTERM, so the kill spends its whole grace period before SIGKILL.
        const program = await observed.spawn(["sh", "-c", "trap '' TERM; sleep 30"]);
        const waiting = program.wait().then(
          () => "exited",
          (error: unknown) => (error instanceof ObjectNotFoundError ? "gone" : String(error)),
        );
        reads = 0;
        await program.kill();
        expect(["exited", "gone"]).toContain(await waiting);
        // A wait that woke on its settled watcher again would read without pause.
        expect(reads).toBeLessThan(300);
      });
    },
    40_000,
  );

  testProgram(
    "output refuses a pane respawned between its status read and capture, and remembers it",
    async () => {
      await withServer(async (server) => {
        const program = await server.spawn(["sh", "-c", "echo mine; exit 7"], { stream: true });
        expect(await program.wait()).toEqual({ exitCode: 7, signalCode: null });
        await server.cmd("set-hook", ["-g", "after-display-message", "run-shell 'sleep 1'"]);
        const reading = program.output().then(
          (value) => value,
          (error: unknown) => error,
        );
        await new Promise((resolve) => setTimeout(resolve, 400));
        await server.cmd("respawn-pane", ["-k", "-t", program.pane.id, "echo THEIR_TEXT; exit 42"]);
        const first = await reading;
        await server.cmd("set-hook", ["-gu", "after-display-message"]);
        expect(first).toBeInstanceOf(ObjectNotFoundError);
        expect(String(first)).toMatch(/respawned/u);
        await rejects(program.output(), /respawned/u);
        await rejects(program.wait(), /respawned/u);
        await rejects(
          (async () => {
            const chunks: string[] = [];
            for await (const chunk of program.stream()) chunks.push(chunk);
          })(),
          /respawned/u,
        );
        await program.kill();
        expect(await server.cmd("list-panes", ["-a", "-F", "#{pane_id}"])).toContain(
          program.pane.id,
        );
      });
    },
    40_000,
  );

  testProgram(
    "output reports lostStart when rows overflow between capture and the trailing status read",
    async () => {
      await withServer(async (server, directory) => {
        const ready = join(directory, "ready");
        const program = await server.spawn(
          [
            "sh",
            "-c",
            `seq 1 10; : > "$0"; until [ -e "$0.go" ]; do sleep 0.05; done; seq 11 450; sleep 2`,
            ready,
          ],
          { height: 20, historyLimit: 50, width: 60 },
        );
        await eventually(
          () => gone(ready),
          (waiting) => !waiting,
          10_000,
        );
        await server.cmd("set-hook", ["-g", "after-capture-pane", "run-shell 'sleep 1'"]);
        const reading = program.output();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await writeFile(`${ready}.go`, "");
        const screen = await reading;
        await server.cmd("set-hook", ["-gu", "after-capture-pane"]);
        expect(screen.lostStart).toBe(true);
        await program.kill();
      });
    },
    40_000,
  );

  testProgram(
    "VT and Unicode fidelity across argv, output, stream, streamBytes and stderr",
    async () => {
      await withServer(async (server) => {
        const utf8Arg = await server.run(["printf", "%s", "héllo 日本語 e\u0301"]);
        expect(utf8Arg).toMatchObject({
          exitCode: 0,
          lostEnd: false,
          output: "héllo 日本語 e\u0301",
        });

        await using program = await server.spawn(
          [
            "sh",
            "-c",
            "printf 'old\\rnew\\t\\033[31mred\\033[0m\\n\\033]0;title\\007\\033P1$r\\033\\\\日本語 e\\314\\201\\n\\377'",
          ],
          { stream: true },
        );
        const chunks: Uint8Array[] = [];
        let streamed = "";
        for await (const raw of program.streamBytes()) chunks.push(raw);
        for await (const text of program.stream()) streamed += text;
        const rawBytes = Buffer.concat(chunks);
        const screen = await program.output();
        expect(await program.wait()).toEqual({ exitCode: 0, signalCode: null });

        expect(screen.lostEnd).toBe(false);
        expect(screen.text).toContain("new\tred");
        expect(screen.text).not.toContain("old");
        expect(screen.text).not.toContain("\x1b[31m");
        expect(screen.text).not.toContain("title");
        expect(screen.text).toContain("日本語 e\u0301");

        expect(rawBytes.includes(0xff)).toBe(true);
        expect(rawBytes.toString("latin1")).toContain("\x1b[31mred\x1b[0m");
        expect(rawBytes.toString("latin1")).toContain("\x1b]0;title\x07");
        expect(rawBytes.toString("latin1")).toContain("\x1bP1$r\x1b\\");
        expect(streamed).toContain("\ufffd");
        expect(streamed).toContain("\x1b[31mred\x1b[0m");
        expect(streamed).toContain("日本語 e\u0301");

        // Cutting stderr mid-character drops the stray continuation byte instead of emitting U+FFFD.
        const cut = await server.run(["sh", "-c", "printf 'a\\303\\251' >&2"], {
          maxStderrBytes: 1,
          separateStderr: true,
        });
        expect(cut).toMatchObject({ exitCode: 0, stderr: "", stderrLostStart: true });
      });
    },
    40_000,
  );
});
