import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TmuxTransportError, type Pane, type ServerSnapshot } from "libtmux";
import { isPaneInputConflict, reserveFramedCommand, runFramedCommand } from "../src/command.js";
import {
  frame,
  parseFramedOutput,
  randomId,
  sawSourcingFailure,
  sourcingDispatch,
  withoutForeignFraming,
} from "../src/command_frame.js";
import type { InputAuthority, ToolContext } from "../src/context.js";
import { PaneTail, type PaneTailChange } from "../src/pane_tail.js";
import { resolvePolicy } from "../src/policy.js";

describe("command framing", () => {
  const authority: InputAuthority = {
    endpointDevice: "2096",
    endpointInode: "9408963",
    pid: String(process.pid),
    routeSelector: "path:/tmp/libtmux-command-frame",
    socketPath: "/tmp/libtmux-command-frame",
    startTime: "700",
  };
  const detachedIdentity = {
    attendedPaneIds: [],
    callerPaneId: undefined,
    callerPaneIsOnThisServer: false,
    clients: [],
    serverPid: authority.pid,
  };
  const shells = [
    ...new Set(
      ["sh", "bash", "dash", "zsh"].map((name) => Bun.which(name)).filter((path) => path !== null),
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

  function dispatchedFrame(source: string): {
    readonly id: string;
    readonly source: string;
  } {
    const octets = /command printf '%b' '((?:\\0[0-7]{3})+)'/u.exec(source)?.[1];
    if (octets === undefined) throw new Error("frame has no encoded id");
    const id = octets.replaceAll(/\\0([0-7]{3})/gu, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    return { id, source };
  }

  // A shell's trailer removes the directory a script was saved into; these fakes run none.
  const staged = new Set<string>();
  afterEach(async () => {
    await Promise.all([...staged].map((path) => rm(path, { force: true, recursive: true })));
    staged.clear();
  });

  /**
   * A fake of the three-command server-side delivery `deliverFramedScript`
   * uses (`loadBuffer`/`saveBuffer`/`deleteBuffer`), plus `runShell` for its
   * one cleanup path. The framed script itself now travels through
   * `loadBuffer`, not through the pane's `send-keys` args, so a fixture reads
   * it back with `source()` instead of parsing what was typed.
   */
  function fakeBuffers(): {
    readonly ranShell: string[];
    readonly source: () => string;
    readonly tmux: {
      versionAtLeast: (minimum: string) => Promise<boolean>;
      deleteBuffer: (name: string) => Promise<void>;
      loadBuffer: (name: string, data: string | Uint8Array) => Promise<void>;
      runShell: (command: string) => Promise<readonly string[]>;
      saveBuffer: (name: string, path: string) => Promise<void>;
    };
  } {
    let captured = "";
    const ranShell: string[] = [];
    return {
      ranShell,
      source: () => captured,
      tmux: {
        versionAtLeast: async () => true,
        deleteBuffer: async () => undefined,
        loadBuffer: async (_name, data) => {
          captured = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
        },
        runShell: async (command) => {
          ranShell.push(command);
          return [];
        },
        saveBuffer: async (_name, path) => {
          staged.add(dirname(path));
        },
      },
    };
  }

  /** A tail that reports the first time a reader parks on it to wait for output. */
  class ParkingTail extends PaneTail {
    readonly #parked = Promise.withResolvers<void>();
    readonly parked = this.#parked.promise;

    override changed(timeoutMs: number, signal?: AbortSignal): Promise<PaneTailChange> {
      this.#parked.resolve();
      return super.changed(timeoutMs, signal);
    }
  }

  async function startCancelledCommand(
    paneId: string,
    observeInput: ToolContext["observeInput"],
    capturedAuthority: InputAuthority = authority,
  ): Promise<{
    readonly id: string;
    readonly result: Awaited<ReturnType<typeof runFramedCommand>>;
    readonly tail: ParkingTail;
  }> {
    const controller = new AbortController();
    const tail = new ParkingTail(paneId);
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      format: { session_id: "$1" },
      id: paneId,
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
        tail.append(`${id}_S\n`);
        controller.abort();
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      observeInput,
      policy: resolvePolicy({ LIBTMUX_MCP_COMMAND_TIMEOUT_MS: "250" }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;
    const result = await runFramedCommand(
      context,
      pane,
      "true",
      1_000,
      controller.signal,
      true,
      undefined,
      capturedAuthority,
    );
    return { id, result, tail };
  }

  /**
   * Whether settlement finished without the marker. Settlement parks on the
   * tail only when its liveness sample cannot end it, so parking answers no.
   */
  async function settlesBeforeMarker(
    result: Awaited<ReturnType<typeof runFramedCommand>>,
    tail: ParkingTail,
    id: string,
  ): Promise<boolean> {
    const beforeMarker = await Promise.race([
      result.settled.then(() => true),
      tail.parked.then(() => false),
    ]);
    tail.append(`${id}_E 0 ${id}_D\n`);
    await result.settled;
    return beforeMarker;
  }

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
    const bash = Bun.which("bash");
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
    const bash = Bun.which("bash");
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
    const bash = Bun.which("bash");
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
    const shell = Bun.which(name);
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
    const shell = Bun.which(name);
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

  // `deliverFramedScript` writes the framed script to a tmux buffer and types
  // only a short `. <path>` line, never the ~1KB frame() output itself: typing
  // it as one literal send-keys line would let a heavy line editor (zsh with
  // syntax-highlighting/autosuggestion plugins) redraw on every byte.
  test("dispatches a short sourcing line, not the framed script itself", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    const sent: string[] = [];
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async (_command: string, args: readonly string[]) => {
        sent.push(args.join(" "));
        const { id } = dispatchedFrame(buffers.source());
        tail.append(`${id}_S\nresult\n${id}_E 0 ${id}_D\n`);
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({}),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    await runFramedCommand(context, pane, "true", 500);

    expect(sent).toHaveLength(1);
    const dispatched = sent[0] ?? "";
    expect(dispatched).not.toContain("__ltx_");
    expect(dispatched).not.toContain("printf '%b");
    const { id, source } = dispatchedFrame(buffers.source());
    const dispatchedPath = /\. '([^']+)'/u.exec(dispatched)?.[1];
    if (dispatchedPath === undefined) throw new Error("expected a sourcing line");
    // The path, there twice, is as long as TMPDIR makes it; the rest is the line's own.
    expect(dispatched.replaceAll(dispatchedPath, "").length).toBeLessThan(100);
    expect(dispatchedPath.endsWith(`/${id}.sh`)).toBe(true);

    // The script sourced from that path is the framed command, plus a
    // trailer — appended outside `frame()`, not inside it — that removes the
    // file's own private directory only once the sourced group has exited.
    const directory = dispatchedPath.slice(0, dispatchedPath.length - `/${id}.sh`.length);
    expect(source.endsWith(`; command rm -rf -- '${directory}'`)).toBe(true);
    expect(source).toContain("printf '%bX'");

    // The directory is real (created by `mkdtemp`), so it exists and — this
    // being the security property in question — no other user can even
    // traverse into it, whatever mode `save-buffer` gives the file inside.
    const info = await stat(directory);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o077).toBe(0);
    await rm(directory, { force: true, recursive: true });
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

  test("types the script itself when the pane cannot read the file", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    const sent: string[] = [];
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async (_command: string, args: readonly string[]) => {
        const dispatched = args.join(" ");
        sent.push(dispatched);
        const { id } = dispatchedFrame(buffers.source());
        // The first dispatch is the sourcing line, which this pane's shell
        // cannot read; the second carries the script, which it can.
        if (sent.length === 1) tail.append(`${id}_N\n`);
        else tail.append(`${id}_S\nresult\n${id}_E 0 ${id}_D\n`);
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({}),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "true", 2_000);

    expect(result.outcome).toBe("completed");
    expect(result.exitStatus).toBe(0);
    expect(result.output).toBe("result");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toContain(".sh'");
    // The retry carries the frame the file would have held.
    expect(sent[1]).toContain("printf '%bX'");

    // Nothing sourced the script, so its trailer never ran and this process
    // removes the directory it made.
    const directory = /\. '([^']+)\/ltx[0-9a-f]+\.sh'/u.exec(sent[0] ?? "")?.[1];
    if (directory === undefined) throw new Error("expected a sourcing line");
    expect(existsSync(directory)).toBe(false);
  });

  // An operator's TMPDIR is not this process's to trust: a `'` inside it can
  // break naive `'${path}'` interpolation in the sourcing line and the
  // trailer's `rm -rf`. This runs the dispatched line through a real shell
  // exactly as tmux would type it, so a broken quote shows up here.
  test("quotes a TMPDIR apostrophe so the dispatched line never opens an unterminated quote", async () => {
    const shell = Bun.which("sh");
    if (shell === null) throw new Error("no POSIX sh on PATH for this test");

    // Not "ltx-" (no dash after "ltx"): another test's own `mkdtemp("ltx-")`
    // check on the real, shared `os.tmpdir()` reads a fresh "ltx-" prefixed
    // top-level entry as its own, and this must not be mistaken for one.
    const quotedParent = join(tmpdir(), `ltxquote-${randomId()}`);
    const quotedRoot = join(quotedParent, "it's a dir");
    await mkdir(quotedRoot, { recursive: true });
    const originalTmpdir = process.env.TMPDIR;
    process.env.TMPDIR = quotedRoot;

    const tail = new PaneTail("%1");
    let bufferContent = "";
    const dispatched: (readonly string[])[] = [];
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async (_command: string, args: readonly string[]) => {
        dispatched.push(args);
        const { id } = dispatchedFrame(bufferContent);
        tail.append(`${id}_S\nresult\n${id}_E 0 ${id}_D\n`);
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({}),
      tmux: {
        versionAtLeast: async () => true,
        deleteBuffer: async () => undefined,
        loadBuffer: async (_name: string, data: string | Uint8Array) => {
          bufferContent = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
        },
        saveBuffer: async (_name: string, path: string) => {
          await writeFile(path, bufferContent);
        },
      },
    } as unknown as ToolContext;

    try {
      const result = await runFramedCommand(context, pane, "true", 500);
      expect(result.outcome).toBe("completed");

      // The literal keystrokes tmux would type into the pane: `-l`, the `--`
      // guard against reading the sourcing line as another flag, then the
      // sourcing line the caller's shell actually reads.
      const [flag, separator, keysLine] = dispatched[0] ?? [];
      expect(flag).toBe("-l");
      expect(separator).toBe("--");
      if (keysLine === undefined) throw new Error("expected a dispatched sourcing line");

      // Run exactly what tmux would type, through a real shell: an unescaped
      // `'` in the path leaves this unterminated (a syntax error, not a
      // hang, since `-c` requires a complete command) and the script — the
      // trailer included — never runs.
      const sourced = spawnSync(shell, ["-c", `${keysLine}printf 'RC=%s\\n' "$?"`], {
        encoding: "utf8",
      });
      expect(sourced.stderr).toBe("");
      expect(sourced.status).toBe(0);
      expect(sourced.stdout).toContain("RC=0");

      // The sourced trailer's own `rm -rf` removed its directory: nothing
      // this run's `mkdtemp` created is left inside the quoted TMPDIR.
      expect(await readdir(quotedRoot)).toEqual([]);
    } finally {
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
      await rm(quotedParent, { force: true, recursive: true });
    }
  });

  test("waits for the complete exit-status line", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async () => {
        const { id } = dispatchedFrame(buffers.source());
        setTimeout(() => tail.append(`${id}_S\nresult\n${id}_E 1`), 5);
        setTimeout(() => tail.append(`27 ${id}_D\n`), 20);
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({}),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "exit 127", 500);

    expect(result.outcome).toBe("completed");
    expect(result.exitStatus).toBe(127);
  });

  test("falls back when a live tail wait fails after dispatch", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    let captureTimeoutMs: number | undefined;
    let id = "";
    let waitFailures = 0;
    tail.changed = async () => {
      waitFailures += 1;
      throw new Error("transient live-tail failure");
    };
    const pane = {
      capture: async (options: { readonly timeoutMs?: number }) => {
        captureTimeoutMs = options.timeoutMs;
        return id === "" ? [] : [`${id}_S`, "finished", `${id}_E 0 ${id}_D`];
      },
      format: { session_id: "$1" },
      height: 8,
      id: "%1",
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
      },
      width: 80,
    } as unknown as Pane;
    const policy = resolvePolicy({ LIBTMUX_MCP_COMMAND_TIMEOUT_MS: "250" });
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy,
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "true", 500);

    expect(result.outcome).toBe("completed");
    expect(result.output).toBe("finished");
    expect(waitFailures).toBe(1);
    expect(captureTimeoutMs).toBeGreaterThan(0);
    expect(captureTimeoutMs).toBeLessThanOrEqual(500);
  });

  test("recognizes a right-padded, soft-wrapped fallback marker", async () => {
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      capture: async (options: { readonly joinWrapped?: boolean }) => {
        if (id === "") return [];
        const end = `${id}_E 127 ${id}_D`;
        return options.joinWrapped === true
          ? [`${id}_S`, "result", `${end}   `]
          : [`${id}_S`, "result", end.slice(0, -2), `${end.slice(-2)}   `];
      },
      format: { session_id: "$1" },
      height: 8,
      id: "%1",
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
      },
      width: 20,
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => undefined },
      policy: resolvePolicy({ LIBTMUX_MCP_LIVE: "0" }),
      snapshot: async () => ({ panes: { first: () => undefined } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "exit 127", 150);

    expect(result.outcome).toBe("completed");
    expect(result.exitStatus).toBe(127);
  });

  test("sends nothing for a command whose caller already cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const sent: string[] = [];
    const pane = {
      capture: async () => [],
      cmd: async (_command: string, args: readonly string[]) => {
        sent.push(args.join(" "));
      },
      format: { session_id: "$1" },
      height: 8,
      id: "%1",
      width: 20,
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => undefined },
      policy: resolvePolicy({ LIBTMUX_MCP_LIVE: "0" }),
      snapshot: async () => ({ panes: { first: () => pane } }),
    } as unknown as ToolContext;

    const result = await runFramedCommand(
      context,
      pane,
      "touch SHOULD_NOT_RUN",
      1_000,
      controller.signal,
    );

    expect(result.outcome).toBe("cancelled");
    expect(result.commandStarted).toBe(false);
    expect(sent).toEqual([]);
  });

  test.each([
    ["caller cancellation", "cancelled", 1_000],
    ["deadline expiry", "timed_out", 5],
  ] as const)(
    "does not dispatch after %s during the final preflight",
    async (_, outcome, timeoutMs) => {
      const controller = new AbortController();
      const sent: string[] = [];
      const checked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const pane = {
        cmd: async (_command: string, args: readonly string[]) => {
          sent.push(args.join(" "));
        },
        format: { session_id: "$1" },
        height: 8,
        id: "%1",
        width: 20,
      } as unknown as Pane;
      const context = {
        hub: { closed: false, tail: async () => undefined },
        policy: resolvePolicy({ LIBTMUX_MCP_LIVE: "0" }),
        snapshot: async () => ({ panes: { first: () => pane } }),
      } as unknown as ToolContext;

      const running = runFramedCommand(
        context,
        pane,
        "touch SHOULD_NOT_RUN",
        timeoutMs,
        controller.signal,
        true,
        async () => {
          checked.resolve();
          await release.promise;
          return pane;
        },
      );
      await checked.promise;
      if (outcome === "cancelled") controller.abort();
      else await new Promise((resolve) => setTimeout(resolve, timeoutMs * 2));
      release.resolve();
      const result = await running;

      expect(result.outcome).toBe(outcome);
      expect(result.commandStarted).toBe(false);
      expect(sent).toEqual([]);
      expect(sent).not.toContain("C-c");
    },
  );

  function isShellClockWorker(name: string): boolean {
    if (process.env.LIBTMUX_TEST_SHELL_DEADLINE_CHILD === name) return true;
    const isolated = spawnSync(
      process.execPath,
      ["test", fileURLToPath(import.meta.url), "-t", name],
      {
        encoding: "utf8",
        env: { ...process.env, LIBTMUX_TEST_SHELL_DEADLINE_CHILD: name },
        timeout: 10_000,
      },
    );
    expect(
      isolated.status,
      `${isolated.error?.message ?? ""}${isolated.stdout}${isolated.stderr}`,
    ).toBe(0);
    return false;
  }

  const elapsedDeadlineCase = "honours the elapsed shell deadline during a live wait";
  test(
    elapsedDeadlineCase,
    async () => {
      if (!isShellClockWorker(elapsedDeadlineCase)) return;

      const controller = new AbortController();
      const elapsed = spyOn(performance, "now").mockReturnValue(0);
      const buffers = fakeBuffers();
      let id = "";
      let waits = 0;
      const tail = new (class extends PaneTail {
        override changed(timeoutMs: number, signal?: AbortSignal): Promise<PaneTailChange> {
          if (signal !== controller.signal) return super.changed(timeoutMs, signal);
          waits += 1;
          if (waits === 1) {
            elapsed.mockReturnValue(5_100);
            return Promise.resolve("timed_out");
          }
          this.append(`${id}_E 0 ${id}_D\n`);
          return Promise.resolve("changed");
        }
      })("%1");
      const pane = {
        dead: false,
        format: { session_id: "$1" },
        id: "%1",
        cmd: async () => {
          id = dispatchedFrame(buffers.source()).id;
          tail.append(`${id}_S\nworking\n`);
        },
      } as unknown as Pane;
      const context = {
        hub: { closed: false, tail: async () => tail },
        policy: resolvePolicy({}),
        snapshot: async () => ({ panes: { toArray: () => [pane] } }),
        tmux: buffers.tmux,
      } as unknown as ToolContext;
      try {
        const result = await runFramedCommand(context, pane, "sleep 3", 5_000, controller.signal);
        tail.append(`${id}_E 0 ${id}_D\n`);
        await result.settled;
        expect(result).toMatchObject({
          commandStarted: true,
          exitStatus: null,
          outcome: "timed_out",
        });
        expect(waits).toBe(1);
      } finally {
        elapsed.mockRestore();
      }
    },
    15_000,
  );

  const settlementCadenceCase = "checks an unread staged command for pane death on elapsed time";
  test(
    settlementCadenceCase,
    async () => {
      if (!isShellClockWorker(settlementCadenceCase)) return;

      const elapsed = spyOn(performance, "now").mockReturnValue(0);
      const wall = spyOn(Date, "now").mockReturnValue(100_000);
      const controller = new AbortController();
      const buffers = fakeBuffers();
      let id = "";
      let paneAlive = true;
      let settlementWaits = 0;
      const tail = new (class extends PaneTail {
        override changed(_timeoutMs: number, signal?: AbortSignal): Promise<PaneTailChange> {
          if (signal === controller.signal) {
            elapsed.mockReturnValue(5_100);
          } else {
            settlementWaits += 1;
            if (settlementWaits === 1) {
              paneAlive = false;
              elapsed.mockReturnValue(10_200);
              wall.mockReturnValue(96_000);
            } else {
              // Release a monitor that missed the liveness check without running a shell trailer.
              this.append(`${id}_E 0 ${id}_D\n`);
            }
          }
          return Promise.resolve("changed");
        }
      })("%1");
      const pane = {
        dead: false,
        format: { session_id: "$1" },
        id: "%1",
        cmd: async () => {
          id = dispatchedFrame(buffers.source()).id;
        },
      } as unknown as Pane;
      const context = {
        hub: { closed: false, tail: async () => tail },
        policy: resolvePolicy({}),
        snapshot: async () => ({ panes: { toArray: () => (paneAlive ? [pane] : []) } }),
        tmux: buffers.tmux,
      } as unknown as ToolContext;
      try {
        const result = await runFramedCommand(context, pane, "true", 5_000, controller.signal);
        await result.settled;
        expect(result).toMatchObject({ commandStarted: true, outcome: "timed_out" });
        const [directory] = staged;
        if (directory === undefined) throw new Error("expected a staged command directory");
        expect(existsSync(directory)).toBe(false);
        expect(settlementWaits).toBe(1);
      } finally {
        wall.mockRestore();
        elapsed.mockRestore();
      }
    },
    15_000,
  );

  test("keeps a cancelled command unsettled after its payload starts", async () => {
    const controller = new AbortController();
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
        tail.append(`${id}_S\n`);
        controller.abort();
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({}),
      snapshot: async () => ({ panes: { first: () => pane } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "touch STARTED", 1_000, controller.signal);
    let settled = false;
    void result.settled.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1));

    expect(result.outcome).toBe("cancelled");
    expect(result.commandStarted).toBe(true);
    expect(settled).toBe(false);

    tail.append(`${id}_E 0 ${id}_D\n`);
    await result.settled;
    expect(settled).toBe(true);
  });

  test("a cancel during the running pane check ends the call at once", async () => {
    const controller = new AbortController();
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
        tail.append(`${id}_S\n`);
      },
    } as unknown as Pane;
    let checks = 0;
    let cancelledAt = 0;
    const context = {
      hub: { closed: false, tail: async () => tail },
      policy: resolvePolicy({ LIBTMUX_MCP_COMMAND_TIMEOUT_MS: "5000" }),
      // The first check meets a stalled tmux, which answers only once its signal aborts.
      snapshot: async (signal: AbortSignal) => {
        checks += 1;
        if (checks > 1) return { panes: { first: () => pane } };
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              const reason: unknown = signal.reason;
              reject(reason instanceof Error ? reason : new Error("aborted", { cause: reason }));
            },
            { once: true },
          );
          setTimeout(() => {
            cancelledAt = performance.now();
            controller.abort();
          }, 20);
        });
      },
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "sleep 30", 20_000, controller.signal);

    expect(result.outcome).toBe("cancelled");
    expect(cancelledAt).toBeGreaterThan(0);
    expect(performance.now() - cancelledAt).toBeLessThan(1_000);
    tail.append(`${id}_E 0 ${id}_D\n`);
    await result.settled;
  }, 15_000);

  test("retries retained settlement after a live-tail failure", async () => {
    const controller = new AbortController();
    const tail = new PaneTail("%91");
    const buffers = fakeBuffers();
    const observedSignals: (AbortSignal | undefined)[] = [];
    let captureTimeoutMs: number | undefined;
    let id = "";
    let tailFailed = false;
    tail.changed = async () => {
      tailFailed = true;
      throw new Error("transient live-tail failure");
    };
    const pane = {
      capture: async (options: { readonly timeoutMs?: number }) => {
        captureTimeoutMs = options.timeoutMs;
        return tailFailed ? [`${id}_S`, `${id}_E 0 ${id}_D`] : [];
      },
      format: { session_id: "$1" },
      height: 8,
      id: "%91",
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
        tail.append(`${id}_S\n`);
        controller.abort();
      },
      width: 80,
    } as unknown as Pane;
    const policy = resolvePolicy({ LIBTMUX_MCP_COMMAND_TIMEOUT_MS: "250" });
    const context = {
      hub: { closed: false, tail: async () => tail },
      observeInput: async (signal?: AbortSignal) => {
        observedSignals.push(signal);
        return {
          authority,
          identity: {},
          snapshot: { panes: { first: () => pane } },
        };
      },
      policy,
      tmux: buffers.tmux,
    } as unknown as ToolContext;
    const reservation = reserveFramedCommand(authority, pane.id, "cancelled run");
    if (isPaneInputConflict(reservation)) throw new Error("reservation conflicted");

    try {
      const result = await runFramedCommand(
        context,
        pane,
        "true",
        1_000,
        controller.signal,
        true,
        undefined,
        authority,
      );
      reservation.settleWith(result.settled);

      expect(result.outcome).toBe("cancelled");
      await expect(result.settled).resolves.toBeUndefined();
      await Promise.resolve();

      const next = reserveFramedCommand(authority, pane.id, "next run");
      expect(isPaneInputConflict(next)).toBe(false);
      if (!isPaneInputConflict(next)) next.release();
      expect(observedSignals[0]).toBeDefined();
      expect(observedSignals[0]).not.toBe(controller.signal);
      expect(captureTimeoutMs).toBe(policy.commandTimeoutMs);
    } finally {
      reservation.release();
    }
  });

  /**
   * A rejection is not a promise anyone else awaits, so a reservation that
   * only released on fulfillment would hold the pane forever the one time
   * settlement itself fails rather than the command it was watching.
   */
  test("settleWith releases the reservation even when settlement rejects", async () => {
    const reservation = reserveFramedCommand(authority, "%91", "settlement failure");
    if (isPaneInputConflict(reservation)) throw new Error("reservation conflicted");

    reservation.settleWith(Promise.reject(new Error("settlement lost the pane")));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const next = reserveFramedCommand(authority, "%91", "next run");
    expect(isPaneInputConflict(next)).toBe(false);
    if (!isPaneInputConflict(next)) next.release();
  });

  test("reads a complete marker buffered before the live tail closes", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    const pane = {
      format: { session_id: "$1" },
      id: "%1",
      cmd: async () => {
        const { id } = dispatchedFrame(buffers.source());
        tail.append(`${id}_S\nfinished\n${id}_E 0 ${id}_D\n`);
        tail.close("hub_closed");
      },
    } as unknown as Pane;
    const context = {
      hub: { closed: true, tail: async () => tail },
      policy: resolvePolicy({}),
      snapshot: async () => ({ panes: { first: () => pane } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(context, pane, "true", 20);

    expect(result.outcome).toBe("completed");
    expect(result.output).toBe("finished");
  });

  test.each(["hub closure", "snapshot error"] as const)(
    "keeps a cancelled command reserved across ambiguous %s",
    async (ambiguity) => {
      const controller = new AbortController();
      const tail = new PaneTail("%1");
      const buffers = fakeBuffers();
      const hub = { closed: false, tail: async () => tail };
      let id = "";
      const pane = {
        format: { session_id: "$1" },
        id: "%1",
        cmd: async () => {
          id = dispatchedFrame(buffers.source()).id;
          tail.append(`${id}_S\n`);
          if (ambiguity === "hub closure") hub.closed = true;
          controller.abort();
        },
      } as unknown as Pane;
      const context = {
        hub,
        policy: resolvePolicy({}),
        snapshot: async () => {
          if (ambiguity === "snapshot error") throw new Error("snapshot unavailable");
          return { panes: { first: () => pane } };
        },
        tmux: buffers.tmux,
      } as unknown as ToolContext;

      const result = await runFramedCommand(
        context,
        pane,
        "touch STARTED",
        1_000,
        controller.signal,
      );
      let settled = false;
      void result.settled.then(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 1));

      expect(result.commandStarted).toBe(true);
      expect(settled).toBe(false);

      tail.append(`${id}_E 0 ${id}_D\n`);
      await result.settled;
    },
  );

  test.each([
    ["not_started", false],
    ["written", true],
    ["replied", true],
    ["indeterminate", true],
  ] as const)("binds a %s dispatch error to its delivery state", async (delivery, started) => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      capture: async () => [],
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
        throw new TmuxTransportError("dispatch failed", { delivery, kind: "pipe" });
      },
      format: { session_id: "$1" },
      height: 8,
      id: "%1",
      width: 20,
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      observeInput: async () => {
        throw new Error("ambiguous observation");
      },
      policy: resolvePolicy({}),
      snapshot: async () => ({ panes: { first: () => pane } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;
    const running = runFramedCommand(
      context,
      pane,
      "touch MAY_HAVE_RUN",
      5,
      undefined,
      true,
      undefined,
      authority,
    );

    if (!started) {
      await expect(running).rejects.toMatchObject({ delivery });
      // The dispatch line never reached the pane, so the sourced script's
      // own trailing cleanup will never run either — this is the one path
      // where something else has to remove the private directory it was
      // written to. `deliverFramedScript` made that directory itself, so it
      // removes it directly rather than through a tmux round trip.
      const trailer = /; command rm -rf -- '([^']+)'$/u.exec(buffers.source())?.[1];
      if (trailer === undefined) throw new Error("expected an rm -rf trailer");
      await expect(stat(trailer)).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    const result = await running;
    let settled = false;
    void result.settled.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1));

    expect(result.commandStarted).toBe(true);
    expect(result.outcome).toBe("timed_out");
    expect(settled).toBe(false);

    tail.append(`${id}_E 0 ${id}_D\n`);
    await result.settled;
  });

  test("does not release a timed-out command from an unauthenticated missing-pane snapshot", async () => {
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    let id = "";
    const pane = {
      cmd: async () => {
        id = dispatchedFrame(buffers.source()).id;
      },
      format: { session_id: "$1" },
      id: "%1",
    } as unknown as Pane;
    const context = {
      hub: { closed: false, tail: async () => tail },
      observeInput: async () => {
        throw new Error("authority unavailable");
      },
      policy: resolvePolicy({}),
      snapshot: async () => ({ panes: { first: () => undefined } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(
      context,
      pane,
      "touch MAY_STILL_RUN",
      5,
      undefined,
      true,
      undefined,
      authority,
    );
    let settled = false;
    void result.settled.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 1));

    expect(result.outcome).toBe("timed_out");
    expect(settled).toBe(false);

    tail.append(`${id}_E 0 ${id}_D\n`);
    await result.settled;
  });

  test.each([
    ["conflicting", [true, false]],
    ["missing", [true, undefined]],
    ["malformed", [true, 1]],
  ] as const)("retains ownership across %s linked dead state", async (_name, deadStates) => {
    const panes = deadStates.map((dead) => ({ dead, id: "%92" }));
    const { id, result, tail } = await startCancelledCommand("%92", async () => ({
      authority,
      identity: detachedIdentity,
      snapshot: {
        panes: { first: () => panes[0], toArray: () => panes },
      } as unknown as ServerSnapshot,
    }));
    expect(await settlesBeforeMarker(result, tail, id)).toBe(false);
  });

  test("settles when every linked view authenticates pane death", async () => {
    const panes = [
      { dead: true, id: "%93" },
      { dead: true, id: "%93" },
    ];
    const { result } = await startCancelledCommand("%93", async () => ({
      authority,
      identity: detachedIdentity,
      snapshot: {
        panes: { first: () => panes[0], toArray: () => panes },
      } as unknown as ServerSnapshot,
    }));

    await expect(result.settled).resolves.toBeUndefined();
  });

  test("settles when the captured daemon PID no longer exists", async () => {
    const captured = { ...authority, pid: String(process.pid + 1) };
    const probe = spyOn(process, "kill").mockImplementation((pid, signal) => {
      expect({ pid, signal }).toEqual({ pid: process.pid + 1, signal: 0 });
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });
    try {
      const { id, result, tail } = await startCancelledCommand(
        "%94",
        async () => {
          throw new Error("tmux is gone");
        },
        captured,
      );
      expect(await settlesBeforeMarker(result, tail, id)).toBe(true);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      probe.mockRestore();
    }
  });

  test.each([
    ["permission denial", authority.pid, "EPERM", 1],
    ["unexpected probe error", authority.pid, "EIO", 1],
    ["noncanonical captured PID", `0${authority.pid}`, "ESRCH", 0],
  ] as const)("retains ownership after %s", async (_name, pid, code, expectedProbes) => {
    const captured = { ...authority, pid };
    const probe = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(code), { code });
    });
    try {
      const { id, result, tail } = await startCancelledCommand(
        "%95",
        async () => {
          throw new Error("ambiguous observation");
        },
        captured,
      );
      expect(await settlesBeforeMarker(result, tail, id)).toBe(false);
      expect(probe).toHaveBeenCalledTimes(expectedProbes);
    } finally {
      probe.mockRestore();
    }
  });

  test("settles only when the captured daemon generation disappears", async () => {
    const controller = new AbortController();
    const tail = new PaneTail("%1");
    const buffers = fakeBuffers();
    const pane = {
      cmd: async () => {
        const { id } = dispatchedFrame(buffers.source());
        tail.append(`${id}_S\n`);
        controller.abort();
      },
      format: { session_id: "$1" },
      id: "%1",
    } as unknown as Pane;
    const replacement = { ...authority, startTime: "701" };
    const context = {
      hub: { closed: false, tail: async () => tail },
      observeInput: async () => ({
        authority: replacement,
        identity: {},
        snapshot: { panes: { first: () => pane } },
      }),
      policy: resolvePolicy({}),
      snapshot: async () => ({ panes: { first: () => pane } }),
      tmux: buffers.tmux,
    } as unknown as ToolContext;

    const result = await runFramedCommand(
      context,
      pane,
      "touch OLD_DAEMON",
      1_000,
      controller.signal,
      true,
      undefined,
      authority,
    );

    expect(result.commandStarted).toBe(true);
    await expect(result.settled).resolves.toBeUndefined();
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
