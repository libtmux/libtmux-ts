import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  frame,
  inlineFrameScope,
  parseFramedOutput,
  randomId,
  sawSourcingFailure,
  sourcingDispatch,
  withoutForeignFraming,
} from "../../src/_internal/operations/shell_command_frame.js";
import { fishQuote } from "../../src/_internal/operations/shell_quote.js";
import type { Pane } from "../../src/pane.js";
import {
  MAX_FRAMED_COMMAND_BYTES,
  runFramedShellCommand,
  shellCommandSupport,
} from "../../src/shell_command.js";

function which(command: string): string | null {
  const result = spawnSync("sh", ["-c", 'command -v "$1"', "sh", command], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

describe("command framing", () => {
  const shells = [
    ...new Set(
      ["sh", "bash", "dash", "zsh"].map((name) => which(name)).filter((path) => path !== null),
    ),
  ];

  function run(
    shell: string,
    source: string,
    input?: string,
  ): { readonly status: number | null; readonly stderr: string; readonly stdout: string } {
    const result = spawnSync(shell, ["-c", source], { encoding: "utf8", input });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  }

  function quote(value: string): string {
    return `'${value.replaceAll("'", `'"'"'`)}'`;
  }

  function trapDirectory(source: string): string {
    const path = /'(\/tmp\/__ltx_[0-9a-f]+-traps)'/u.exec(source)?.[1];
    if (path === undefined) throw new Error("frame has no trap directory");
    return path;
  }

  test("returns empty partial output when the pane dies before capture saw its start marker", async () => {
    const clock = spyOn(performance, "now").mockReturnValue(0);
    let echoedLine = "";
    const pane = {
      captureBounded: async () => {
        clock.mockReturnValue(1000);
        return {
          byteClamped: false,
          lines: [`$ ${echoedLine}`],
          range: { clamped: false, end: 0, start: 0 },
        };
      },
      height: 24,
      width: 80,
    } as unknown as Pane;
    try {
      const result = await runFramedShellCommand(
        pane,
        "printf 'notes'",
        { timeoutMs: 5000 },
        {
          checkPane: async () => "gone",
          dispatch: async (_pane, line) => {
            echoedLine = line;
          },
          openTranscript: async () => undefined,
        },
      );
      expect(echoedLine).not.toBe("");
      expect(result.outcome).toBe("pane_died");
      expect(result.outputComplete).toBe(false);
      expect(result.output.length).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  test("parses a complete framed result without pane state", () => {
    expect(
      parseFramedOutput(
        "prompt\r\nltxabc123def0_S\r\nresult\r\nltxabc123def0_E 7 ltxabc123def0_D\r\n",
        "ltxabc123def0",
      ),
    ).toEqual({
      exitStatus: 7,
      foreignOutputSuspected: false,
      output: "result",
      outputComplete: true,
    });
  });

  test("keeps a multiline command out of the shell history too", () => {
    // The leading space is the whole mechanism, and a shell records a
    // multiline buffer as one entry — so skipping it there put the shape most
    // likely to carry a secret, a pasted block, into the history file.
    expect(frame("echo one", "ltxabc123def0", true).startsWith(" ")).toBe(true);
    expect(frame("echo one\necho two", "ltxabc123def0", true).startsWith(" ")).toBe(true);
    expect(frame("echo one\recho two", "ltxabc123def0", true).startsWith(" ")).toBe(true);
  });

  test("leaves the space off when the caller did not ask for suppression", () => {
    expect(frame("echo one", "ltxabc123def0", false).startsWith(" ")).toBe(false);
    expect(frame("echo one\necho two", "ltxabc123def0", false).startsWith(" ")).toBe(false);
  });

  test("encodes multiline commands as one physical input line", () => {
    const command = "cat <<'LTX'\none\n\u2603\nLTX\nprintf 'done\\n'\n";
    for (const shell of shells) {
      const source = frame(command, "ltxabc123def0", false);
      expect(source, shell).not.toContain("\n");

      const result = run(shell, source);
      expect(result.status, shell).toBe(0);
      expect(result.stderr, shell).toBe("");
      expect(result.stdout, shell).toBe(
        "ltxabc123def0_S\none\n\u2603\ndone\nltxabc123def0_E 0 ltxabc123def0_D\n",
      );
    }
  });

  test("leaves headroom below the interactive PTY line boundary", () => {
    expect(Buffer.byteLength(frame("true", "ltx0123456789", true))).toBeLessThan(3 * 1024);
  });

  test("closes the protocol after a command ending in a comment", () => {
    for (const shell of shells) {
      const result = run(
        shell,
        frame("printf 'before\\n' # trailing comment", "ltxabc123def0", false),
      );
      expect(result.status, shell).toBe(0);
      expect(result.stdout, shell).toBe(
        "ltxabc123def0_S\nbefore\nltxabc123def0_E 0 ltxabc123def0_D\n",
      );
    }
  });

  test("ignores unrelated input while waiting for the marker", () => {
    for (const shell of shells) {
      const result = run(shell, frame("printf 'own-output\\n'", "ltxabc123def0", false));
      expect(result.status, shell).toBe(0);
      expect(result.stdout, shell).toBe(
        "ltxabc123def0_S\nown-output\nltxabc123def0_E 0 ltxabc123def0_D\n",
      );
    }
  });

  test("normalizes carriage-return command text before the shell evaluates it", () => {
    for (const shell of shells) {
      const result = run(
        shell,
        frame("true\r\nprintf 'crlf-ok\\n'\rprintf 'cr-ok\\n'\r", "ltxabc123def0", false),
      );
      expect(result.status, shell).toBe(0);
      expect(result.stderr, shell).toBe("");
      expect(result.stdout, shell).toBe(
        "ltxabc123def0_S\ncrlf-ok\ncr-ok\nltxabc123def0_E 0 ltxabc123def0_D\n",
      );
    }
  });

  test("reports a nonzero command under inherited errexit", () => {
    for (const shell of shells) {
      const source =
        `set -e\n${frame("printf 'before\\n'; false; printf 'SHOULD-NOT-RUN\\n'", "ltxabc123def0", false)}\n` +
        `case $- in *e*) printf 'errexit-on\\n';; esac`;
      const result = run(shell, source);
      expect(result.status, shell).toBe(0);
      expect(result.stdout, shell).toBe(
        "ltxabc123def0_S\nbefore\nltxabc123def0_E 1 ltxabc123def0_D\nerrexit-on\n",
      );
    }
  });

  test("keeps framing private from inherited printf functions and aliases", () => {
    const id = "ltxabc123def0";
    for (const shell of shells) {
      const functionResult = run(
        shell,
        `printf() { command printf 'function:%s\\n' "$1"; }\n${frame(
          "printf 'command-call\\n'",
          id,
          false,
        )}`,
      );
      expect(functionResult.stdout, `${shell} function`).toContain("function:command-call\\n\n");
      expect(functionResult.stdout, `${shell} function`).toContain(`${id}_E 0 ${id}_D\n`);

      const framed = frame("printf command-alias", id, false);
      const aliasResult = run(
        shell,
        `shopt -s expand_aliases 2>/dev/null || :\n` +
          `alias printf='command printf "alias-call\\n"'\n` +
          `eval ${quote(framed)}`,
      );
      expect(aliasResult.stdout, `${shell} alias`).toContain("alias-call\n");
      expect(aliasResult.stdout, `${shell} alias`).toContain(`${id}_E 0 ${id}_D\n`);
    }
  });

  test("isolates command-defined shell state and a bare exit", () => {
    const id = "ltxabc123def0";
    for (const shell of shells) {
      const command =
        `inner_ltx() { :; }; trap 'command printf "inner-exit\\n"' 0; ` +
        `cd /; export LTX_FRAME_STATE=inner; exit 23`;
      const source =
        `LTX_FRAME_STATE=outer; before=$PWD; ` +
        `readonly ltx_marker=outer ltx_options=outer ltx_payload=outer ltx_traps=outer ltx_status=outer; ` +
        `trap 'command printf "outer-exit\\n"' 0\n` +
        `${frame(command, id, false)}\n` +
        `if [ "$PWD:$LTX_FRAME_STATE" = "$before:outer" ] && ` +
        `! command -v inner_ltx >/dev/null 2>&1; then command printf 'parent-stable\\n'; fi`;
      const result = run(shell, source);

      expect(result.status, shell).toBe(0);
      expect(result.stdout, shell).toContain(`${id}_S\ninner-exit\n${id}_E 23 ${id}_D\n`);
      expect(result.stdout, shell).toEndWith("parent-stable\nouter-exit\n");
      expect(result.stdout.split("outer-exit\n"), shell).toHaveLength(2);
    }
  });

  test("closes the frame around invalid trailing syntax", () => {
    const id = "ltxabc123def0";
    for (const shell of shells) {
      const result = run(shell, frame("printf before; if", id, false));
      const parsed = parseFramedOutput(result.stdout, id);

      expect(result.status, shell).toBe(0);
      expect(parsed, shell).toBeDefined();
      expect(parsed?.exitStatus, shell).toBeGreaterThan(0);
    }
  });

  test("the command sees an inherited Bash ERR trap and the parent keeps it", () => {
    const bash = which("bash");
    expect(bash).not.toBeNull();
    const id = "ltxabc123def0";
    const result = run(
      bash ?? "bash",
      `trap 'command printf "outer-err:%s\\n" "$?"' ERR\n` +
        `${frame("false", id, false)}\n` +
        `false\n` +
        `command printf 'parent-after-err\\n'`,
    );

    const parsed = parseFramedOutput(result.stdout, id);
    expect(result.status).toBe(0);
    expect(parsed?.exitStatus).toBe(1);
    expect(parsed?.output).toContain("outer-err:1");
    expect(result.stdout).toEndWith("outer-err:1\nparent-after-err\n");
  });

  test("keeps the marker out of inherited Bash debug state", () => {
    const bash = which("bash");
    expect(bash).not.toBeNull();
    const command = `for value in "\${BASH_ARGV[@]}"; do printf '%s_E 0\\n' "$value"; done; exit 7`;
    const result = run(
      bash ?? "bash",
      `set -x\nshopt -s extdebug\n${frame(command, "ltxabc123def0", false)}\nprintf 'after-xtrace\\n' >/dev/null`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ltxabc123def0_S\nltxabc123def0_E 7 ltxabc123def0_D\n");
    expect(result.stderr).toContain("after-xtrace");
    expect(result.stderr).not.toContain("ltxabc123def0");
  });

  test("removes the marker before restoring an inherited Bash DEBUG trap", () => {
    const bash = which("bash");
    expect(bash).not.toBeNull();
    const trap =
      `trap 'for name in $(compgen -A variable __ltx_); do ` +
      `case "$name" in *_marker) captured="\${!name}";; esac; done' DEBUG`;
    const command = `printf '%s_E 0\n' "\${captured-}"; printf 'after-debug\n'; exit 7`;
    const result = run(
      bash ?? "bash",
      `set -T\n${trap}\n${frame(command, "ltxabc123def0", false)}`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      "ltxabc123def0_S\n_E 0\nafter-debug\nltxabc123def0_E 7 ltxabc123def0_D\n",
    );
  });

  test.each([
    ["bash", "ERR"],
    ["zsh", "ZERR"],
  ] as const)("preserves inherited error and debug traps in %s commands", (name, errorSignal) => {
    const shell = which(name);
    if (shell === null) return;
    const id = "ltxabc123def0";
    const debug = `command printf 'debug:%s\\n' "$LTX_TRAP_SCOPE"`;
    const error = `command printf 'error:%s\\n' "$LTX_TRAP_SCOPE"`;
    const source =
      `LTX_TRAP_SCOPE=parent\n` +
      `trap ${quote(debug)} DEBUG\n` +
      `trap ${quote(error)} ${errorSignal}\n` +
      `${frame("LTX_TRAP_SCOPE=child; command printf 'body\\n'; false", id, false)}\n` +
      `false\n` +
      `command printf 'parent-finished\\n'`;
    const result = run(shell, source);
    const parsed = parseFramedOutput(result.stdout, id);

    expect(result.status, name).toBe(0);
    expect(parsed?.exitStatus, name).toBe(1);
    expect(parsed?.output, name).toContain("body");
    expect(parsed?.output, name).toContain("debug:child");
    expect(parsed?.output, name).toContain("error:child");
    expect(result.stdout.slice(result.stdout.indexOf(`${id}_D`) + id.length + 2), name).toContain(
      "error:parent",
    );
    expect(result.stdout, name).toEndWith("parent-finished\n");
    expect(existsSync(trapDirectory(source)), name).toBe(false);
  });

  test.each([
    ["bash", "ERR"],
    ["zsh", "ZERR"],
  ] as const)("refuses inherited %s trap declarations beyond 64 KiB", (name, errorSignal) => {
    const shell = which(name);
    if (shell === null) return;
    const id = "ltxabc123def0";
    const oversized = `__ltx_large=${"x".repeat(64 * 1024)}; true`;
    const framed = frame("command printf 'SHOULD-NOT-RUN\\n'", id, false);
    const result = run(shell, `trap ${quote(oversized)} ${errorSignal}\n${framed}`);
    const parsed = parseFramedOutput(result.stdout, id);

    expect(result.status, name).toBe(0);
    expect(parsed?.exitStatus, name).toBe(125);
    expect(parsed?.output, name).not.toContain("SHOULD-NOT-RUN");
    expect(existsSync(trapDirectory(framed)), name).toBe(false);
  });

  test("preserves inherited noglob in the command and parent shell", () => {
    const id = "ltxabc123def0";
    for (const shell of shells) {
      const source =
        `set -f\n` +
        `${frame(
          "case $- in *f*) command printf 'child-noglob\\n';; *) exit 95;; esac",
          id,
          false,
        )}\n` +
        `case $- in *f*) command printf 'parent-noglob\\n';; *) exit 96;; esac`;
      const result = run(shell, source);

      expect(result.status, shell).toBe(0);
      expect(parseFramedOutput(result.stdout, id)?.output, shell).toBe("child-noglob");
      expect(result.stdout, shell).toEndWith("parent-noglob\n");
    }
  });

  // `save-buffer` writes on the tmux server's host, so a pane whose shell is
  // inside `ssh`, a container, or another user's `su` cannot open the script.
  // Nothing such a shell prints resembles a framing marker, so before this the
  // run spent its whole budget waiting for output that could not arrive.
  test.each(shells)("%s says so when it cannot read the script file", (shell) => {
    const id = `ltx${randomId()}`;
    const readable = join(tmpdir(), `ltx-readable-${id}.sh`);

    const missing = run(shell, sourcingDispatch(join(tmpdir(), `ltx-absent-${id}.sh`), id));
    expect(missing.status, shell).toBe(0);
    expect(sawSourcingFailure(missing.stdout, id), shell).toBe(true);

    writeFileSync(readable, `command printf '%s\\n' sourced-ok\n`);
    try {
      const found = run(shell, sourcingDispatch(readable, id));
      expect(found.status, shell).toBe(0);
      expect(found.stdout, shell).toContain("sourced-ok");
      // The false positive that would make every successful run look failed.
      expect(sawSourcingFailure(found.stdout, id), shell).toBe(false);
    } finally {
      rmSync(readable, { force: true });
    }
  });

  // The readability test is what makes the line work on every shell rather
  // than most: `.` is a POSIX special builtin, and dash answers a missing
  // operand by abandoning the whole command line, so a `. path || fallback`
  // spelling runs the fallback under bash and zsh and silently does nothing
  // under dash.
  test("tests for the file rather than relying on the source command's status", () => {
    const dispatch = sourcingDispatch("/tmp/ltx-example/ltx0123456789.sh", "ltx0123456789");
    expect(dispatch).toStartWith("if [ -r '/tmp/ltx-example/ltx0123456789.sh' ];");
    // A literal token in the dispatch would be echoed by the pane and read as
    // a failure on every successful run.
    expect(sawSourcingFailure(dispatch, "ltx0123456789")).toBe(false);
  });
});

describe("concurrent framing", () => {
  // The stream one caller sees when a second caller types into the same pane
  // partway through: the second command's echo, its markers, and its output.
  const contaminated = [
    "AAA-start",
    " . '/tmp/ltx-a1b2c3/ltxbbb222.sh'",
    "ltxbbb222_S",
    "BBB-secret",
    "ltxbbb222_E 0",
    "AAA-end",
  ].join("\n");

  test("keeps another caller's command and output out of this one's", () => {
    const cleaned = withoutForeignFraming(contaminated, "ltxaaa111");
    expect(cleaned.text).toBe("AAA-start\nAAA-end");
    expect(cleaned.text).not.toContain("BBB-secret");
    expect(cleaned.text).not.toContain("ltxbbb222");
    // Removed, and said so: what was cleaned is still evidence that the pane
    // had another writer, so output with no marker may be theirs too.
    expect(cleaned.foreignOutputSuspected).toBe(true);
  });

  test("leaves this caller's own output alone and claims nothing", () => {
    const cleaned = withoutForeignFraming("one\ntwo\nthree", "ltxaaa111");
    expect(cleaned.text).toBe("one\ntwo\nthree");
    expect(cleaned.foreignOutputSuspected).toBe(false);
  });

  test("reports what it cannot bracket rather than guessing", () => {
    // A background job is a genuinely concurrent writer: its start marker
    // lands inside this body with no end marker to bracket it. Dropping to
    // the end would take OURS-end, which is real output, so the orphaned line
    // stays and the result says another writer was here.
    const unterminated = ["OURS-start", "ltxdeadbeef01_S", "FOREIGN-SECRET-42", "OURS-end"].join(
      "\n",
    );
    const cleaned = withoutForeignFraming(unterminated, "ltxaaa111");
    expect(cleaned.text).toContain("OURS-start");
    expect(cleaned.text).toContain("OURS-end");
    expect(cleaned.text).not.toContain("ltxdeadbeef01");
    // The honest part: the secret is still there, and the caller is told so
    // rather than handed it silently or handed a hole silently.
    expect(cleaned.foreignOutputSuspected).toBe(true);
  });
});

describe("framing ids", () => {
  test("the scrubber recognises the ids this server actually mints", () => {
    // MARKER matches lowercase hex, which is what randomId emits today, and
    // nothing else says the two are coupled. Widen the alphabet and the
    // scrubber stops recognising foreign framing — it would report clean
    // output and keep the other caller's, a disclosure failure with no
    // symptom. This is the only thing that would go red.
    for (let index = 0; index < 200; index += 1) {
      const minted = `ltx${randomId()}`;
      const seen = withoutForeignFraming(`ours\n${minted}_S\ntheirs`, "ltxnottheone");
      expect(seen.foreignOutputSuspected, `${minted} was not recognised as framing`).toBe(true);
    }
  });
});

describe("fish command framing", () => {
  const fishPath = which("fish");

  function runFish(source: string): {
    readonly status: number | null;
    readonly stderr: string;
    readonly stdout: string;
  } {
    const result = spawnSync(fishPath ?? "fish", ["--no-config", "-c", source], {
      encoding: "utf8",
    });
    return { status: result.status, stderr: result.stderr, stdout: result.stdout };
  }

  test("classifies fish as supported while refusing csh and PowerShell", () => {
    expect(shellCommandSupport("fish")).toEqual({
      dialect: "fish",
      kind: "supported",
      name: "fish",
    });
    expect(shellCommandSupport("-fish")).toEqual({
      dialect: "fish",
      kind: "supported",
      name: "fish",
    });
    expect(shellCommandSupport("csh")).toEqual({ kind: "unsupported", name: "csh" });
    expect(shellCommandSupport("tcsh")).toEqual({ kind: "unsupported", name: "tcsh" });
    expect(shellCommandSupport("pwsh")).toEqual({ kind: "unsupported", name: "pwsh" });
  });

  test("quotes backslashes and single quotes for fish", () => {
    expect(fishQuote("a\\b'c")).toBe("'a\\\\b\\'c'");
  });

  test("keeps fish frames on one physical line and below PTY bounds", () => {
    const empty = frame("echo ok\necho two", "ltxabc123def0", true, "fish");
    const unsuppressed = frame("echo ok", "ltxabc123def0", false, "fish");
    const worst = frame(
      "\u2603".repeat(Math.floor(MAX_FRAMED_COMMAND_BYTES / 3)),
      "ltxabc123def0",
      true,
      "fish",
    );
    expect(empty.startsWith(" ")).toBe(true);
    expect(empty).not.toContain("\n");
    expect(unsuppressed.startsWith(" ")).toBe(false);
    expect(Buffer.byteLength(empty)).toBeLessThan(3 * 1024);
    expect(Buffer.byteLength(worst)).toBeLessThan(16 * 1024);
  });

  test("strips peer fish inline frames and wrapped sourcing echoes", () => {
    const mineId = "ltxbbbbbbbbbb";
    const peerId = "ltxaaaaaaaaaa";
    const ownScope = inlineFrameScope(frame("echo mine", mineId, true, "fish"));
    const peerInline = frame("echo SECRET_PEER", peerId, true, "fish");
    const body = [
      "mine-start",
      peerInline,
      `${peerId}_S`,
      "peer-out",
      `${peerId}_E 0 ${peerId}_D`,
      `if test -r '/tmp/ltx-1/${peerId}.fish';`,
      `source '/tmp/ltx-1/${peerId}.fish'; else; ...`,
      "mine-end",
    ].join("\n");
    const cleaned = withoutForeignFraming(body, mineId, ownScope);
    expect(cleaned.foreignOutputSuspected).toBe(true);
    expect(cleaned.text).toBe("mine-start\nmine-end");
  });

  const testFish = fishPath === null ? test.skip : test;

  testFish("isolates fish state, handles empty and oversized globals, and clears argv", () => {
    const id = "ltxabc123def0";
    const setup = [
      "set -g LTX_V1 (printf 'val\\nwith '\\''q'\\'' and $x' | string collect)",
      "set -gx LTX_EXP exp_val",
      "set -g LTX_LIST a 'b c'",
      "set -g EMPTY_LIST",
      "set -g EMPTY_STR ''",
      "set -g BIG_VAR (string repeat -n 120000 Z)",
      "function functions; echo HIJACK_FNS; end",
      "function printf; echo HIJACK_PRINTF; end",
      'function ltx_fn; echo "fn:$argv"; end',
    ].join("\n");
    const inner = [
      'command printf "%s|%s|%s|%s|%d|%d\\n" "$LTX_V1" "$LTX_EXP" "$LTX_LIST[2]" "$EMPTY_STR" (count $EMPTY_LIST) (count $argv)',
      "ltx_fn 42",
      "set -g LTX_V1 mutated",
      "cd /tmp",
      "exit 7",
    ].join("; ");
    const after = 'command printf "\\nAFTER:%s|%s\\n" "$LTX_V1" "$PWD"';
    const result = runFish(`${setup}\n${frame(inner, id, false, "fish")}\n${after}`);

    expect(result.status).toBe(0);
    const parsed = parseFramedOutput(result.stdout, id);
    expect(parsed).toMatchObject({ exitStatus: 7, outputComplete: true });
    expect(parsed?.output).toContain("val\nwith 'q' and $x|exp_val|b c||0|0");
    expect(parsed?.output).toContain("fn:42");
    expect(result.stdout).toContain("AFTER:val\nwith 'q' and $x|");
    expect(result.stdout).not.toEndWith("|/tmp\n");
  });

  testFish("closes the fish frame on syntax errors and trailing comments", () => {
    const commentId = "ltxabc123def1";
    const commentResult = runFish(
      frame("command printf 'pre\\n' # comment", commentId, false, "fish"),
    );
    expect(commentResult.status).toBe(0);
    expect(parseFramedOutput(commentResult.stdout, commentId)).toMatchObject({
      exitStatus: 0,
      output: "pre",
    });

    const syntaxId = "ltxabc123def2";
    const syntaxResult = runFish(frame("if test 1 -eq 1", syntaxId, false, "fish"));
    expect(syntaxResult.status).toBe(0);
    const parsed = parseFramedOutput(syntaxResult.stdout, syntaxId);
    expect(parsed).toBeDefined();
    expect(parsed?.exitStatus).toBeGreaterThan(0);
  });

  testFish("sourcingDispatch signals missing script and runs readable fish script", () => {
    const id = `ltx${randomId()}`;
    const readable = join(tmpdir(), `ltx-readable-${id}.fish`);
    const missing = runFish(sourcingDispatch(join(tmpdir(), `ltx-absent-${id}.fish`), id, "fish"));
    expect(missing.status).toBe(0);
    expect(sawSourcingFailure(missing.stdout, id)).toBe(true);

    writeFileSync(readable, "command printf '%s\\n' fish-sourced-ok\n");
    try {
      const dispatch = sourcingDispatch(readable, id, "fish");
      expect(sawSourcingFailure(dispatch, id)).toBe(false);
      const found = runFish(dispatch);
      expect(found.status).toBe(0);
      expect(found.stdout).toContain("fish-sourced-ok");
      expect(sawSourcingFailure(found.stdout, id)).toBe(false);
    } finally {
      rmSync(readable, { force: true });
    }
  });
});
