import { describe, expect, test } from "bun:test";
import { carriesTmuxId, daemonCondition } from "../../src/_internal/transport/daemon_guard.js";
// Through the public entry an engine author imports, not the internal path,
// so this fails if the export is dropped from `libtmux/engine`.
import { guardRequest } from "../../src/engine.js";
import type { TmuxCommandResult, TmuxInvocationRequest } from "../../src/engine.js";
import { TmuxServerRestartedError, TmuxTransportError } from "../../src/errors.js";

const encoder = new TextEncoder();
const daemon = { pid: "4242", startTime: "1700000000" };
const refusalCommand = /^'libtmux-daemon-restarted-[0-9a-f]{32}'$/u;

function reply(stderr: string): TmuxCommandResult {
  return {
    cmd: ["tmux"],
    exitCode: 1,
    signal: null,
    stderr: encoder.encode(stderr),
    stdout: new Uint8Array(),
  };
}

describe("daemon guard", () => {
  test("recognises the argv shapes a restart makes dangerous", () => {
    expect(carriesTmuxId(["kill-pane", "-t", "%3"])).toBe(true);
    expect(carriesTmuxId(["kill-window", "-t", "@7"])).toBe(true);
    expect(carriesTmuxId(["kill-session", "-t", "$0"])).toBe(true);
    expect(carriesTmuxId(["unlink-window", "-t", "$0:7"])).toBe(true);
    // Sources carry ids too, and a guard reading only `-t` would miss them.
    expect(carriesTmuxId(["swap-pane", "-s", "%1", "-t", "%2"])).toBe(true);
    expect(carriesTmuxId(["link-window", "-s", "@4", "-t", "other:9"])).toBe(true);

    // Named targets survive a restart as names, so they need no guard.
    expect(carriesTmuxId(["kill-session", "-t", "work"])).toBe(false);
    expect(carriesTmuxId(["list-sessions"])).toBe(false);
    expect(carriesTmuxId(["new-window", "-t", "work:1"])).toBe(false);
  });

  test("pins pid and start time together, because pids are reused", () => {
    expect(daemonCondition(daemon)).toBe("#{==:#{pid}/#{start_time},4242/1700000000}");
  });

  test("guards a whole request, which is what an engine is handed", () => {
    // An engine receives requests, not argv, and the built-in transport is the
    // only thing that knew how to turn the guard on one into the wrapper tmux
    // enforces. Published so an implementer inherits restart safety instead of
    // reimplementing `if-shell -F`, the unique refusal command, and the stderr
    // that tells a refusal from a failure.
    // Global flags carry their value joined, which is what makes "the
    // subcommand starts at the first argument without a leading dash" exact.
    const guarded = guardRequest({
      commands: [
        ["kill-pane", "-t", "%3"],
        ["display-message", "-p", "done"],
      ],
      daemonGuard: daemon,
      executable: "tmux",
      globalArgs: ["-S/tmp/ltx"],
    });

    const [name, flag, condition, chain, refusal] = guarded.request.commands[0];
    expect(guarded.request.globalArgs).toEqual(["-S/tmp/ltx"]);
    expect({ chain, condition, flag, name }).toEqual({
      chain: "'kill-pane' '-t' '%3' ; 'display-message' '-p' 'done'",
      condition: daemonCondition(daemon),
      flag: "-F",
      name: "if-shell",
    });
    expect(refusal).toMatch(refusalCommand);
  });

  test("leaves an unguarded request alone and rejects guarded stdin", () => {
    const unguarded: TmuxInvocationRequest = {
      commands: [["list-panes"]],
      executable: "tmux",
      globalArgs: ["-S/tmp/ltx"],
    };
    const prepared = guardRequest(unguarded);
    expect(prepared.request).toBe(unguarded);
    const result = reply("anything");
    expect(prepared.checkResult(result)).toBe(result);

    const piped: TmuxInvocationRequest = {
      commands: [["kill-pane", "-t", "%1"]],
      daemonGuard: daemon,
      executable: "tmux",
      globalArgs: [],
      stdin: encoder.encode("hi"),
    };
    expect(() => guardRequest(piped)).toThrow(/stdin/u);
  });

  test("binds refusal recognition to this request's nonce", () => {
    const guarded = guardRequest({
      commands: [["kill-pane", "-t", "%3"]],
      daemonGuard: daemon,
      executable: "tmux",
      globalArgs: [],
    });
    const quoted = guarded.request.commands[0].at(-1);
    if (quoted === undefined) throw new Error("missing refusal command");
    const command = quoted.slice(1, -1);
    const refusal = `unknown command: ${command}`;
    const otherCommand = `${command.slice(0, -1)}${command.endsWith("0") ? "1" : "0"}`;

    const failure = reply(refusal);
    expect(() => guarded.checkResult(failure)).toThrow(TmuxServerRestartedError);
    for (const ordinary of [
      reply(`unknown command: ${otherCommand}`),
      reply(`prefix ${refusal}`),
      reply("can't find pane: %99"),
    ])
      expect(guarded.checkResult(ordinary)).toBe(ordinary);

    for (const conflict of [
      { ...failure, stdout: encoder.encode("applied") },
      { ...failure, signal: "SIGTERM" },
      { ...failure, exitCode: 0 },
      { ...failure, exitCode: 2 },
      reply(`${refusal}\nother error`),
    ]) {
      expect(() => guarded.checkResult(conflict)).toThrow(TmuxTransportError);
    }
  });
});
