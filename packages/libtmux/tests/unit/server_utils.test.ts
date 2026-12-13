import { describe, expect, spyOn, test } from "bun:test";
import type { TmuxCommandResult, TmuxInvocationRequest } from "../../src/engine.js";
import { flattenInvocation } from "../../src/engine.js";
import { TmuxTransportError, VersionTooLowError } from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { checkedEngine, answerVersionProbe } from "../support/version_probe.js";

function success(request: TmuxInvocationRequest): TmuxCommandResult {
  return {
    cmd: [request.executable, ...flattenInvocation(request)],
    exitCode: 0,
    signal: null,
    stderr: new Uint8Array(),
    stdout: new Uint8Array(),
  };
}

describe("server utility requests", () => {
  test("rejects invalid server deadlines before invoking the engine", () => {
    let executions = 0;
    const engine = checkedEngine((request) => {
      executions += 1;
      return Promise.resolve(success(request));
    });

    for (const timeoutMs of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => new Server({ engine, timeoutMs })).toThrow(/timeoutMs/u);
    }
    expect(executions).toBe(0);
  });

  test("inherits the server deadline and targets a session name exactly", async () => {
    const requests: TmuxInvocationRequest[] = [];
    const clock = spyOn(performance, "now").mockReturnValue(0);
    const engine = checkedEngine(
      (request) => {
        requests.push(request);
        const isNameQuery = request.commands[0]?.includes("#{session_name}") === true;
        return Promise.resolve(
          isNameQuery
            ? { ...success(request), stdout: new TextEncoder().encode("work\n") }
            : success(request),
        );
      },
      {
        probe(request) {
          clock.mockReturnValue(11);
          return answerVersionProbe(request, "3.7b");
        },
      },
    );
    try {
      const server = new Server({ engine, timeoutMs: 37 });
      expect(await server.hasSession("work")).toBe(true);
      expect(await server.isAlive()).toBe(true);
    } finally {
      clock.mockRestore();
    }

    expect(requests.map((request) => request.commands)).toEqual([
      [["list-sessions", "-F", "#{session_name}"]],
      [["list-sessions"]],
    ]);
    // Only the first command spends 11 ms checking the daemon version.
    expect(requests.map((request) => request.timeoutMs)).toEqual([26, 37]);
  });

  test("does not answer yes for a name that is only a prefix of a real session", async () => {
    const engine = checkedEngine((request) =>
      Promise.resolve({ ...success(request), stdout: new TextEncoder().encode("alphabet\n") }),
    );
    const server = new Server({ engine });

    expect(await server.hasSession("alpha")).toBe(false);
    expect(await server.hasSession("alphabet")).toBe(true);
  });

  test.each([
    "no server running on /tmp/ltx-absent/socket\n",
    "error connecting to /tmp/ltx-absent/socket (No such file or directory)\n",
    "error connecting to /tmp/ltx-absent/socket (Connection refused)\n",
  ])("hasSession reads a cold socket as no session: %s", async (reason) => {
    const engine = checkedEngine((request) =>
      Promise.resolve({
        ...success(request),
        exitCode: 1,
        stderr: new TextEncoder().encode(reason),
      }),
    );

    expect(await new Server({ engine }).hasSession("work")).toBe(false);
  });

  test.each([
    "error connecting to /tmp/ltx-private/socket (Permission denied)",
    "no current target",
    "no server running on /tmp/ltx-absent/socket\nsecond failure",
  ])("hasSession raises a non-cold failure to list sessions: %s", async (reason) => {
    const engine = checkedEngine((request) =>
      Promise.resolve({
        ...success(request),
        exitCode: 1,
        stderr: new TextEncoder().encode(reason),
      }),
    );

    await expect(new Server({ engine }).hasSession("work")).rejects.toMatchObject({
      stderr: reason.split("\n"),
    });
  });

  test.each([
    { exitCode: 2, signal: null, stdout: "" },
    { exitCode: 1, signal: null, stdout: "work\n" },
    { exitCode: 1, signal: "SIGTERM", stdout: "" },
  ])("hasSession rejects an ambiguous absence (%j)", async ({ exitCode, signal, stdout }) => {
    const engine = checkedEngine((request) =>
      Promise.resolve({
        ...success(request),
        exitCode,
        signal,
        stderr: new TextEncoder().encode("no server running on /tmp/ltx-absent/socket\n"),
        stdout: new TextEncoder().encode(stdout),
      }),
    );

    await expect(new Server({ engine }).hasSession("work")).rejects.toMatchObject({
      exitCode,
      signal,
      stderr: ["no server running on /tmp/ltx-absent/socket"],
    });
  });

  test.each([
    ["no server running on /tmp/missing", "absent"],
    ["server exited unexpectedly", "exited"],
    ["error connecting to /tmp/private (Permission denied)", "unreachable"],
  ] as const)(
    "exposes the original socket failure on a direct command and a snapshot: %s",
    async (reason, failure) => {
      const engine = checkedEngine((request) =>
        Promise.resolve({
          ...success(request),
          exitCode: 1,
          stderr: new TextEncoder().encode(reason + "\n"),
        }),
      );
      const server = new Server({ engine });
      await server.version();
      await expect(server.cmd("has-session", ["-t", "=work"])).rejects.toMatchObject({
        endpointFailure: failure,
        stderr: [reason],
        stdout: [reason],
      });
      await expect(server.snapshot()).rejects.toMatchObject({
        delivery: failure === "exited" ? "indeterminate" : "not_started",
        endpointFailure: failure,
      });
    },
  );

  test("keeps an engine error distinct from a missing server during the version check", async () => {
    const issue = new TypeError("engine failed before launching tmux");
    const engine = { execute: () => Promise.reject(issue) };
    await expect(new Server({ engine }).probeVersion()).rejects.toBe(issue);
    await expect(new Server({ engine }).snapshot()).rejects.toBe(issue);
  });

  test.each(["daemon", "executable", "shutdown"] as const)(
    "keeps the original transport evidence during the %s check",
    async (sourceName) => {
      const source = new TmuxTransportError("client interrupted", {
        cause: new Error("pipe closed"),
        delivery: "indeterminate",
        kind: "pipe",
        signal: "SIGTERM",
        stderr: new TextEncoder().encode("client interrupted"),
      });
      const engine = {
        execute(request: TmuxInvocationRequest) {
          if (sourceName === "executable" && !request.globalArgs.includes("-V")) {
            return Promise.resolve({
              ...success(request),
              exitCode: 1,
              stderr: new TextEncoder().encode("no server running on /tmp/ltx-gone\n"),
            });
          }
          return Promise.reject(source);
        },
      };
      const server = new Server({ engine });
      const attempt = sourceName === "shutdown" ? server.kill() : server.probeVersion();
      const failure = await attempt.catch((error: unknown) => error);
      expect(failure).toMatchObject({
        delivery: "not_started",
        kind: "pipe",
        endpointFailure: "unreachable",
      });
      expect(failure).toBeInstanceOf(TmuxTransportError);
      if (!(failure instanceof TmuxTransportError)) throw failure;
      expect(failure.cause).toBe(source.cause);
      expect(failure.signal).toBe(source.signal);
      expect(failure.stderr).toEqual(source.stderr);
    },
  );

  test("forwards setHook command controls to the engine", async () => {
    const requests: TmuxInvocationRequest[] = [];
    const engine = checkedEngine((request) => {
      requests.push(request);
      return Promise.resolve(success(request));
    });
    const controller = new AbortController();
    const server = new Server({ engine, timeoutMs: 9_100 });

    // The version check spends part of a deadline, so it happens before the one under test.
    await server.version();
    await server.setHook("after-new-window", "display-message hooked", {
      signal: controller.signal,
      timeoutMs: 37,
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal).toBe(controller.signal);
    expect(requests[0]?.timeoutMs).toBe(37);
  });

  test("removes a server hook once on the daemon that supplied its scope", async () => {
    const requests: TmuxInvocationRequest[] = [];
    const daemon = { pid: "121", startTime: "343" };
    const engine = checkedEngine(
      (request) => {
        requests.push(request);
        return Promise.resolve(success(request));
      },
      { probe: (request) => answerVersionProbe(request, "3.8", daemon) },
    );

    await new Server({ engine }).unsetHook("after-new-window");

    expect(requests).toHaveLength(1);
    expect(requests[0]?.commands).toEqual([["set-hook", "-u", "-g", "--", "after-new-window"]]);
    expect(requests[0]?.daemonGuard).toEqual(daemon);
  });

  test("rejects on a timeout rather than answering that nothing is there", async () => {
    const engine = checkedEngine(() =>
      Promise.reject(
        new TmuxTransportError("tmux did not answer", {
          delivery: "indeterminate",
          kind: "timeout",
          signal: "SIGTERM",
          stderr: new Uint8Array(),
          stdout: new Uint8Array(),
        }),
      ),
    );
    const server = new Server({ engine });

    await expect(server.isAlive()).rejects.toMatchObject({ kind: "timeout" });
    await expect(server.hasSession("work")).rejects.toMatchObject({ kind: "timeout" });
  });

  test("validates all layout syntax before metadata probes", async () => {
    let executions = 0;
    const engine = checkedEngine((request) => {
      executions++;
      return Promise.resolve(success(request));
    });
    const server = new Server({ engine });
    await server.validateLayouts([{ layout: "even-h", panes: 2 }]);
    await expect(
      server.validateLayouts([
        { layout: "main-horizontal-mirrored", panes: 1 },
        { layout: "32d2,80x24,0,0{}", panes: 1 },
      ]),
    ).rejects.toThrow("invalid tmux layout");
    expect(executions).toBe(0);
    const abort = new AbortController();
    abort.abort();
    await expect(
      server.validateLayouts([{ layout: "t", panes: 1 }], { signal: abort.signal }),
    ).rejects.toMatchObject({ kind: "cancelled", delivery: "not_started" });
    expect(executions).toBe(0);
  });

  test("a fresh probe checks the selected executable after a cached daemon exits", async () => {
    const requests: TmuxInvocationRequest[] = [];
    const engine = checkedEngine(
      (request) => {
        requests.push(request);
        return Promise.resolve({
          ...success(request),
          stdout: new TextEncoder().encode("my tmux 3.3a\n"),
        });
      },
      {
        probe: (request) => {
          requests.push(request);
          if (requests.length === 1) return answerVersionProbe(request, "3.8");
          return {
            ...success(request),
            exitCode: 1,
            stderr: new TextEncoder().encode("no server running on /tmp/ltx-gone\n"),
          };
        },
      },
    );
    const server = new Server({ engine, tmuxBin: "/bin/my tmux" });
    expect((await server.version()).raw).toBe("3.8");
    const controller = new AbortController();
    expect(await server.probeVersion({ signal: controller.signal })).toMatchObject({
      source: "executable",
      version: { raw: "3.3a" },
    });
    expect(requests).toHaveLength(3);
    expect(requests[1]?.globalArgs).toContain("-N");
    expect(requests[2]?.globalArgs).toEqual(["-V"]);
    expect(requests[2]?.executable).toBe("/bin/my tmux");
    expect(requests[1]?.signal).toBe(controller.signal);
    expect(requests[2]?.signal).toBe(controller.signal);
    controller.abort();
    await expect(server.probeVersion({ signal: controller.signal })).rejects.toMatchObject({
      kind: "cancelled",
      delivery: "not_started",
    });
    expect(requests).toHaveLength(3);
  });

  test("cancelling a daemon probe prevents the executable fallback", async () => {
    const controller = new AbortController();
    const reason = new Error("caller stopped probing");
    const commands: string[] = [];
    const engine = checkedEngine(
      (request) => {
        commands.push("executable");
        return Promise.resolve(success(request));
      },
      {
        probe: (request) => {
          commands.push("daemon");
          controller.abort(reason);
          return {
            ...success(request),
            exitCode: 1,
            stderr: new TextEncoder().encode("no server running on /tmp/ltx-gone\n"),
          };
        },
      },
    );
    await expect(
      new Server({ engine }).probeVersion({ signal: controller.signal }),
    ).rejects.toMatchObject({
      kind: "cancelled",
      delivery: "not_started",
      cause: reason,
    });
    expect(commands).toEqual(["daemon"]);
  });

  test("layout version probes honor the daemon, engine and command controls", async () => {
    const probes: TmuxInvocationRequest[] = [];
    const engine = checkedEngine((request) => Promise.resolve(success(request)), {
      probe: (request) => {
        probes.push(request);
        return answerVersionProbe(request, "3.4");
      },
    });
    const server = new Server({ engine, timeoutMs: 91 });
    const controller = new AbortController();
    await server.validateLayouts(
      [
        { layout: "main-h", panes: 1 },
        { layout: "main-v", panes: 2 },
      ],
      { signal: controller.signal, timeoutMs: 37 },
    );
    expect(probes).toHaveLength(1);
    expect(probes[0]?.signal).toBe(controller.signal);
    expect(probes[0]?.timeoutMs).toBe(37);
    await expect(
      server.validateLayouts([{ layout: "main-horizontal-mirrored", panes: 1 }]),
    ).rejects.toThrow("invalid tmux layout for 3.4");
  });

  test.each([
    "no server running on /tmp/ltx-absent/socket\n",
    "error connecting to /tmp/ltx-absent/socket (No such file or directory)\n",
    "error connecting to /tmp/ltx-absent/socket (Connection refused)\n",
  ])("layout cold fallback retains the selected engine: %s", async (reason) => {
    const seen: string[] = [];
    const engine = checkedEngine(
      (request) => {
        seen.push(request.globalArgs.includes("-V") ? "-V" : request.commands[0]![0]);
        return Promise.resolve({
          ...success(request),
          stdout: new TextEncoder().encode("tmux 3.7c\n"),
        });
      },
      {
        probe: (request) => {
          seen.push("probe");
          return { ...success(request), exitCode: 1, stderr: new TextEncoder().encode(reason) };
        },
      },
    );
    await new Server({ engine }).validateLayouts([{ layout: "main-horizontal-m", panes: 1 }]);
    expect(seen).toEqual(["probe", "-V"]);
  });

  test.each([
    "error connecting to /tmp/ltx-private/socket (Permission denied)",
    "protocol version mismatch (client 8, server 7)",
    "server exited unexpectedly",
    "no current target",
  ])("layout probing preserves non-cold failures: %s", async (reason) => {
    const seen: string[] = [];
    const engine = checkedEngine((request) => Promise.resolve(success(request)), {
      probe: (request) => {
        seen.push("probe");
        return { ...success(request), exitCode: 1, stderr: new TextEncoder().encode(reason) };
      },
    });
    await expect(
      new Server({ engine }).validateLayouts([{ layout: "main-horizontal-mirrored", panes: 1 }]),
    ).rejects.toThrow(reason);
    expect(seen).toEqual(["probe"]);
  });

  test("layout probing refuses a daemon below the floor", async () => {
    const engine = checkedEngine((request) => Promise.resolve(success(request)), {
      version: "3.3",
    });
    await expect(
      new Server({ engine }).validateLayouts([{ layout: "main-horizontal-mirrored", panes: 1 }]),
    ).rejects.toBeInstanceOf(VersionTooLowError);
  });

  test("does not hide an engine programming error as a dead server", async () => {
    const engine = checkedEngine(() => Promise.reject(new TypeError("broken engine")));

    await expect(new Server({ engine }).isAlive()).rejects.toThrow("broken engine");
  });

  test("does not report a live server as dead when the engine still returns returncode", async () => {
    const engine = checkedEngine((request) =>
      Promise.resolve({
        cmd: [request.executable, ...flattenInvocation(request)],
        returncode: 0,
        signal: null,
        stderr: new Uint8Array(),
        stdout: new Uint8Array(),
      } as never),
    );
    const server = new Server({ engine });

    await expect(server.isAlive()).rejects.toMatchObject({ kind: "contract" });
    await expect(server.hasSession("work")).rejects.toMatchObject({ kind: "contract" });
  });
});
