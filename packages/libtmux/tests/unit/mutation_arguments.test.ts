import { describe, expect, test } from "bun:test";
import { getEnvironment } from "../../src/_internal/operations/environment.js";
import { displayMenu } from "../../src/_internal/operations/interactive.js";
import { newSession, newWindow, splitWindow } from "../../src/_internal/operations/mutations.js";
import { sendKeys } from "../../src/_internal/operations/pane_io.js";
import {
  planKillPaneIfUnshared,
  planNewSession,
  planNewWindow,
  planSplitWindow,
} from "../../src/_internal/operations/plans.js";
import { breakPane } from "../../src/_internal/operations/shell.js";
import { unzoomTarget, zoomPane } from "../../src/_internal/operations/topology.js";
import { TmuxConnection } from "../../src/_internal/runtime/connection.js";
import { createRuntimeContext } from "../../src/_internal/runtime/context.js";
import { flattenInvocation } from "../../src/_internal/transport/invocation.js";
import type {
  CommandRequest,
  CommandTransport,
  RawCommandResult,
} from "../../src/_internal/transport/types.js";
import type { ConnectionAlias, DaemonEpoch } from "../../src/common.js";
import { PANE_DIRECTION_FLAG_MAP, PaneDirection, WindowDirection } from "../../src/constants.js";
import { TmuxTransportError } from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { splitSize } from "../../src/types.js";
import { answerVersionProbe, probeMarker } from "../support/version_probe.js";

/**
 * The tmux command line the lifecycle mutations build.
 *
 * A shell command tmux cannot exec destroys its pane immediately, so an
 * integration test cannot hold one still long enough to look at. What is worth
 * checking about a command beginning with `-` is that it reaches tmux as a
 * command rather than a flag, and that is decided when the arguments are built.
 */

interface Recorder extends CommandTransport {
  readonly requests: CommandRequest[];
}

function recorder(exitCode = 1): Recorder {
  const requests: CommandRequest[] = [];
  return {
    requests,
    // Resolving the created object needs a snapshot this fixture does not
    // build, so the call fails after the arguments have been recorded. A call
    // that issues more than one command passes 0, or it never reaches the
    // second.
    execute(request: CommandRequest): Promise<RawCommandResult> {
      requests.push(request);
      return Promise.resolve({
        cmd: [request.executable, ...flattenInvocation(request)],
        exitCode,
        signal: null,
        // The transport boundary is bytes; decoding happens above it.
        stderr: new TextEncoder().encode("stopped\n"),
        stdout: new Uint8Array(),
      });
    },
  };
}

/**
 * A recorder whose capability probe answers with a fixed tmux version, for
 * operations that read `runtime.capabilities.bind()` before rendering their
 * own argv — `breakPane`'s tmux-3.7 rename follow-up is the only one.
 */
function versionedRecorder(version: string): Recorder {
  const requests: CommandRequest[] = [];
  return {
    requests,
    execute(request: CommandRequest): Promise<RawCommandResult> {
      requests.push(request);
      if (probeMarker(request) !== undefined) {
        return Promise.resolve(answerVersionProbe(request, version));
      }
      return Promise.resolve({
        cmd: [request.executable, ...flattenInvocation(request)],
        exitCode: 0,
        signal: null,
        stderr: new Uint8Array(),
        // The probe reports a version; break-pane's own `-P -F` print is
        // answered with a window id for the rename follow-up to target.
        stdout: new TextEncoder().encode("@9\n"),
      });
    },
  };
}

function runtimeFor(transport: Recorder) {
  return createRuntimeContext({
    connection: new TmuxConnection({ executable: "tmux", socketName: "mutation-arguments" }),
    connectionAlias: "mutation-arguments" as ConnectionAlias,
    daemonEpoch: 0 as DaemonEpoch,
    transport,
  });
}

async function argumentsFor(
  run: (transport: Recorder) => Promise<unknown>,
): Promise<readonly string[]> {
  const transport = recorder();
  await run(transport).catch(() => undefined);
  const request = transport.requests[0];
  if (request === undefined) throw new Error("no command was issued");
  return request.commands[0];
}

/** Every tmux invocation a call made, as one argument list each. */
async function invocationsFor(
  run: (transport: Recorder) => Promise<unknown>,
): Promise<readonly (readonly string[])[]> {
  const transport = recorder(0);
  await run(transport).catch(() => undefined);
  return transport.requests.flatMap((request) => request.commands);
}

describe("lifecycle command arguments", () => {
  test("builds split-window flags for each direction", () => {
    const base = ["split-window", "-d", "-P", "-F", "#{pane_id}"];

    expect(planSplitWindow("%0", {}).argv).toEqual([...base, "-t", "%0"]);

    for (const direction of Object.values(PaneDirection)) {
      expect(planSplitWindow("%0", { direction }).argv).toEqual([
        ...base,
        ...PANE_DIRECTION_FLAG_MAP[direction],
        "-t",
        "%0",
      ]);
    }
  });

  test("creates a window at an exact session index", () => {
    for (const index of [0, 3, 2_147_483_647]) {
      expect(planNewWindow("$4", { index }).argv).toContain(`$4:${String(index)}`);
    }
    expect(planNewWindow(null, { index: 3 }).argv).toContain(":3");
    expect(planNewWindow("$4").argv).toContain("$4");
  });

  test("refuses invalid or ambiguous window indexes before transport", () => {
    const transport = recorder();
    const runtime = runtimeFor(transport);
    for (const index of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => newWindow({} as never, runtime, "$4", { index })).toThrow(/index/u);
    }
    expect(() =>
      // @ts-expect-error runtime refusal for JavaScript callers combining direction and index.
      newWindow({} as never, runtime, "$4", { direction: WindowDirection.After, index: 3 }),
    ).toThrow(/direction/u);
    expect(transport.requests).toHaveLength(0);
  });

  test("guards a pane kill against a shared window", () => {
    expect(planKillPaneIfUnshared("%4").argv).toEqual([
      "if-shell",
      "-F",
      "-t",
      "%4",
      "#{==:#{window_linked},0}",
      "'kill-pane' '-t' '%4'",
      expect.stringMatching(/^'libtmux-shared-window-[0-9a-f]{32}'$/u),
    ]);
  });

  test("separates a window's shell command from tmux's own flags", async () => {
    const args = await argumentsFor((transport) =>
      newWindow({} as never, runtimeFor(transport), "$0", { shellCommand: "-n" }),
    );

    // Without the separator tmux reads `-n` as its window-name flag.
    expect(args.slice(-2)).toEqual(["--", "-n"]);
  });

  test("separates a pane's shell command from tmux's own flags", async () => {
    const args = await argumentsFor((transport) =>
      splitWindow({} as never, runtimeFor(transport), "%0", { shellCommand: "-c /tmp" }),
    );

    expect(args.slice(-2)).toEqual(["--", "-c /tmp"]);
  });

  test("separates a session's shell command from tmux's own flags", async () => {
    const args = await argumentsFor((transport) =>
      newSession({} as never, runtimeFor(transport), { name: "s", shellCommand: "-s other" }),
    );

    expect(args.slice(-2)).toEqual(["--", "-s other"]);
    // The name still arrives through its own flag rather than the command.
    expect(args).toContain("-s");
  });

  test("omits the separator when no command was asked for", async () => {
    const args = await argumentsFor((transport) =>
      newWindow({} as never, runtimeFor(transport), "$0", { name: "plain" }),
    );

    expect(args).not.toContain("--");
  });

  test("passes each environment pair as its own flag", async () => {
    for (const [label, run] of [
      [
        "new-session",
        (transport: Recorder) =>
          newSession({} as never, runtimeFor(transport), {
            environment: { EMPTY: "", PAIR: "a=b=c" },
          }),
      ],
      [
        "new-window",
        (transport: Recorder) =>
          newWindow({} as never, runtimeFor(transport), "$0", {
            environment: { EMPTY: "", PAIR: "a=b=c" },
          }),
      ],
      [
        "split-window",
        (transport: Recorder) =>
          splitWindow({} as never, runtimeFor(transport), "%0", {
            environment: { EMPTY: "", PAIR: "a=b=c" },
          }),
      ],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one command per creator.
      const args = await argumentsFor(run);
      // One flag per pair, so a value holding `=` is not split at the first one.
      expect(args).toEqual(expect.arrayContaining(["-e", "PAIR=a=b=c"]));
      expect(args).toEqual(expect.arrayContaining(["-e", "EMPTY="]));
      expect(args.filter((argument) => argument === "-e")).toHaveLength(2);
      expect(label).toBeDefined();
    }
  });

  test("sizes a split in cells or in a share of the pane", async () => {
    const cells = await argumentsFor((transport) =>
      splitWindow({} as never, runtimeFor(transport), "%0", { size: splitSize(20) }),
    );
    expect(cells.slice(cells.indexOf("-l"), cells.indexOf("-l") + 2)).toEqual(["-l", "20"]);

    const share = await argumentsFor((transport) =>
      splitWindow({} as never, runtimeFor(transport), "%0", { size: "30%" }),
    );
    expect(share.slice(share.indexOf("-l"), share.indexOf("-l") + 2)).toEqual(["-l", "30%"]);

    await Promise.all(
      (["0%", "100%"] as const).map(async (boundary) => {
        const sized = await argumentsFor((transport) =>
          splitWindow({} as never, runtimeFor(transport), "%0", { size: boundary }),
        );
        expect(sized.slice(sized.indexOf("-l"), sized.indexOf("-l") + 2)).toEqual(["-l", boundary]);
      }),
    );

    // Without it tmux halves the pane, and saying so is tmux's job not ours.
    const halved = await argumentsFor((transport) =>
      splitWindow({} as never, runtimeFor(transport), "%0", {}),
    );
    expect(halved).not.toContain("-l");
  });

  test("refuses split sizes tmux cannot interpret as an integer geometry", () => {
    for (const size of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
      expect(() => splitSize(size)).toThrow(/size/u);
      expect(() => planSplitWindow("%0", { size: size as never })).toThrow(/size/u);
    }
    for (const size of [
      "01%",
      "-0%",
      "-1%",
      "0x1%",
      "0o1%",
      "0b1%",
      "1.5%",
      "101%",
      "NaN%",
    ] as const) {
      expect(() => splitSize(size as never)).toThrow(/size/u);
      expect(() => planSplitWindow("%0", { size: size as never })).toThrow(/size/u);
    }
  });

  test("refuses names the supported tmux range does not carry identically", () => {
    // 3.3a through 3.6b rewrite a delimiter to `_`, 3.7 rejects the name, and
    // 3.7a onward stores it literally, so one call means three things.
    expect(() => planNewSession({ name: "a:b" })).toThrow("session name");
    expect(() => planNewSession({ name: "a.b" })).toThrow("session name");
    expect(() => planNewSession({ name: "" })).toThrow("session name");
    expect(() => planNewSession({ name: "a\u0007b" })).toThrow("session name");
    expect(() => planNewSession({ name: "a\u007fb" })).toThrow("session name");
    expect(() => planNewSession({ name: "a\ud800b" })).toThrow("unpaired surrogate");
    expect(() => planNewSession({ windowName: "a:b" })).toThrow("window name");
    expect(() => planNewWindow(null, { name: "a.b" })).toThrow("window name");
    expect(planNewSession({ name: "work" }).argv).toContain("work");
  });
});

describe("pane input command arguments", () => {
  test("sends the keys and Enter as two commands in one invocation", async () => {
    const transport = recorder(0);
    await sendKeys(runtimeFor(transport), "%0", "echo hello").catch(() => undefined);

    // Two invocations leave a gap in which another writer's Enter submits this
    // caller's half-typed line. One command leaves tmux resolving Enter
    // against the state the keys before it produced, which in copy mode is a
    // mode that is no longer there.
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.commands).toEqual([
      ["send-keys", "-t", "%0", "--", "echo hello"],
      ["send-keys", "-t", "%0", "Enter"],
    ]);
  });

  test("omits Enter when the caller does", async () => {
    const invocations = await invocationsFor((transport) =>
      sendKeys(runtimeFor(transport), "%0", "q", { enter: false }),
    );

    expect(invocations).toEqual([["send-keys", "-t", "%0", "--", "q"]]);
  });

  test("keeps Enter a separate key when the text is literal", async () => {
    const invocations = await invocationsFor((transport) =>
      sendKeys(runtimeFor(transport), "%0", "Enter", { literal: true }),
    );

    // `-l` applies to every argument, so an Enter beside literal text would be
    // sent as the six characters rather than as the key.
    expect(invocations).toEqual([
      ["send-keys", "-t", "%0", "-l", "--", "Enter"],
      ["send-keys", "-t", "%0", "Enter"],
    ]);
  });

  test("guards keys starting with a dash from being read as tmux's own flags", async () => {
    // Without the guard, `-R` resets the pane's terminal state instead of
    // being typed, and `-l` alone would be read as send-keys's literal flag.
    const invocations = await invocationsFor((transport) =>
      sendKeys(runtimeFor(transport), "%0", "-R", { enter: false }),
    );

    expect(invocations).toEqual([["send-keys", "-t", "%0", "--", "-R"]]);
  });
});

describe("zoom command arguments", () => {
  test("selects the pane, then lets tmux decide the toggle", async () => {
    const invocations = await invocationsFor((transport) => zoomPane(runtimeFor(transport), "%0"));

    // `if-shell -t` sets where the condition expands, not where its branch
    // acts, so the branch carries its own target or it toggles whatever tmux
    // currently points at. The selection is what drops a sibling's zoom, since
    // `window_zoomed_flag` is true for every pane in a zoomed window.
    expect(invocations).toEqual([
      ["select-pane", "-t", "%0"],
      ["if-shell", "-F", "-t", "%0", "#{?window_zoomed_flag,0,1}", "'resize-pane' '-Z' '-t' '%0'"],
    ]);
  });

  test("sends both zoom commands as one invocation", async () => {
    const transport = recorder(0);
    await zoomPane(runtimeFor(transport), "%0").catch(() => undefined);

    // Two invocations would leave a pane selected but not zoomed for anyone
    // reading in between.
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.commands).toHaveLength(2);
  });

  test("unzooms without selecting anything", async () => {
    const invocations = await invocationsFor((transport) =>
      unzoomTarget(runtimeFor(transport), "@3"),
    );

    expect(invocations).toEqual([
      ["if-shell", "-F", "-t", "@3", "#{window_zoomed_flag}", "'resize-pane' '-Z' '-t' '@3'"],
    ]);
  });
});

describe("break-pane rename follow-up", () => {
  // tmux 3.7 drops break-pane's own `-n`, so this renders its own
  // `rename-window` rather than calling the already-guarded `renameWindow`
  // operation — and so needs the same `--` guard on its own.
  test("guards the window name the same way renameWindow does", async () => {
    const transport = versionedRecorder("3.7");

    await breakPane(runtimeFor(transport), "%1", "-P", "$1");

    // [0] is the capability probe, [1] is break-pane itself, and [2] is the
    // rename follow-up this quirk adds.
    expect(transport.requests).toHaveLength(3);
    expect(transport.requests[2]?.commands).toEqual([["rename-window", "-t", "@9", "--", "-P"]]);
  });
});

describe("interactive command arguments", () => {
  // display-popup and find-window get a real-tmux proof (interactive.test.ts);
  // display-menu's promise does not resolve until a person dismisses it, so
  // it is pinned here instead, at the argv level.
  test("guards display-menu items from being read as tmux's own flags", async () => {
    const invocations = await invocationsFor((transport) =>
      displayMenu(runtimeFor(transport), "%0", "Actions", [
        { command: "-C", key: "-k", name: "-n" },
      ]),
    );

    expect(invocations).toEqual([
      ["display-menu", "-T", "Actions", "-t", "%0", "--", "-n", "-k", "-C"],
    ]);
  });
});

describe("environment command arguments", () => {
  // A real-tmux round trip through `getEnvironment` cannot tell a variable
  // named e.g. `-x` apart from tmux's own removal-marker line for `x`
  // (`parseEnvironmentLine` reads any leading `-` as that marker first) — a
  // separate, pre-existing gap on the read side, not one this guard closes.
  // The argv shape is what is provable here.
  test("guards a variable name from being read as show-environment's own flags", async () => {
    const args = await argumentsFor((transport) =>
      getEnvironment(runtimeFor(transport), "session", "$0", "-h"),
    );

    expect(args).toEqual(["show-environment", "-t", "$0", "--", "-h"]);
  });
});

describe("direct creation timeoutMs budget", () => {
  function runtimeWithTimeout(transport: Recorder, timeoutMs: number) {
    return createRuntimeContext({
      connection: new TmuxConnection({ executable: "tmux", socketName: "mutation-arguments" }),
      connectionAlias: "mutation-arguments" as ConnectionAlias,
      daemonEpoch: 0 as DaemonEpoch,
      timeoutMs,
      transport,
    });
  }

  function creationTransport(delayMs: number, snapshotTimeouts: (number | undefined)[]) {
    let calls = 0;
    const transport: Recorder = {
      requests: [],
      async execute(request: CommandRequest): Promise<RawCommandResult> {
        transport.requests.push(request);
        if (probeMarker(request) !== undefined) {
          return answerVersionProbe(request, "3.8");
        }
        calls += 1;
        if (calls === 1) {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          return {
            cmd: [request.executable, ...flattenInvocation(request)],
            exitCode: 0,
            signal: null,
            stderr: new Uint8Array(),
            stdout: new TextEncoder().encode("$1\t42\t1700000000\t.\n"),
          };
        }
        snapshotTimeouts.push(request.timeoutMs);
        throw new Error("snapshot reached");
      },
    };
    return transport;
  }

  test("rejects without starting the follow-up snapshot once timeoutMs is spent", async () => {
    const snapshotTimeouts: (number | undefined)[] = [];
    const transport = creationTransport(30, snapshotTimeouts);
    const server = new Server({ engine: transport, timeoutMs: 30_000 });

    const error = await newSession(server, runtimeWithTimeout(transport, 30_000), {
      name: "work",
      timeoutMs: 10,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(TmuxTransportError);
    expect(error).toMatchObject({ kind: "timeout", delivery: "replied" });
    expect(snapshotTimeouts).toEqual([]);
  });

  test("passes the remaining timeoutMs budget to the follow-up snapshot", async () => {
    const snapshotTimeouts: (number | undefined)[] = [];
    const transport = creationTransport(25, snapshotTimeouts);
    const server = new Server({ engine: transport, timeoutMs: 30_000 });

    const error = await newSession(server, runtimeWithTimeout(transport, 30_000), {
      name: "work",
      timeoutMs: 2_000,
    }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(Error);
    expect(snapshotTimeouts).toHaveLength(1);
    expect(snapshotTimeouts[0]).toBeGreaterThan(0);
    expect(snapshotTimeouts[0]).toBeLessThan(2_000);
  });

  test("clears the follow-up snapshot deadline when timeoutMs is null", async () => {
    const snapshotTimeouts: (number | undefined)[] = [];
    const transport = creationTransport(0, snapshotTimeouts);
    const server = new Server({ engine: transport, timeoutMs: 30_000 });

    await newSession(server, runtimeWithTimeout(transport, 30_000), {
      name: "work",
      timeoutMs: null,
    }).catch(() => undefined);

    expect(snapshotTimeouts).toEqual([undefined]);
  });

  test("bounds a cold capability probe to the caller's remaining timeoutMs", async () => {
    let calls = 0;
    const transport: Recorder = {
      requests: [],
      async execute(request: CommandRequest): Promise<RawCommandResult> {
        transport.requests.push(request);
        if (probeMarker(request) !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return answerVersionProbe(request, "3.8");
        }
        calls += 1;
        return {
          cmd: [request.executable, ...flattenInvocation(request)],
          exitCode: 0,
          signal: null,
          stderr: new Uint8Array(),
          stdout: new TextEncoder().encode("$1\t42\t1700000000\t.\n"),
        };
      },
    };
    const server = new Server({ engine: transport, timeoutMs: 30_000 });

    const error = await newSession(server, runtimeWithTimeout(transport, 30_000), {
      name: "work",
      timeoutMs: 40,
    }).catch((cause: unknown) => cause);

    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(TmuxTransportError);
    expect(error).toMatchObject({ kind: "timeout" });
  });
});
