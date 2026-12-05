import { LibTmuxError, TmuxObjectNotFoundError } from "../../errors.js";
import type { CaptureOptions, SendKeysOptions } from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { runCommand, runCommands, type PinnedCommandOptions } from "./command.js";

/**
 * Send keys to a pane.
 *
 * Enter stays its own `send-keys` rather than another argument beside the
 * text, because tmux resolves a command's keys against the pane's state when
 * that command runs: in copy mode, `send-keys q Enter` cancels the mode on `q`
 * and then fails `Enter` with `not in a mode`, where a second command sees the
 * mode already gone and reaches the shell. It also keeps `-l` meaning only
 * what it says about the caller's text, since `-l` applies to every argument
 * and Enter is a carriage return where a literal newline is a line feed.
 *
 * Both travel as one invocation. tmux runs an invocation's commands in order
 * on its own queue, so there is no gap in which another writer's Enter submits
 * this caller's half-typed line.
 */
export async function sendKeys(
  runtime: RuntimeContext,
  paneId: string | null,
  keys: string,
  options: SendKeysOptions = {},
): Promise<void> {
  const at = paneId == null ? [] : ["-t", paneId];
  // tmux stops reading flags at the first positional, so a lone `--` before
  // the caller's text is what keeps a value starting with `-` (`-R` resets
  // the terminal) from being read as one of send-keys's own flags.
  const text = ["send-keys", ...at, ...(options.literal === true ? ["-l"] : []), "--", keys];
  if (options.enter === false) {
    await runCommand(runtime, text, options);
    return;
  }
  await runCommands(runtime, [text, ["send-keys", ...at, "Enter"]], options);
}

/** Capture a pane's contents as lines, without the trailing blank line tmux emits. */
export async function capturePane(
  runtime: RuntimeContext,
  paneId: string | null,
  options: CaptureOptions = {},
): Promise<readonly string[]> {
  return trimCapture(await runCommand(runtime, captureArgs(paneId, options), options));
}

function captureArgs(paneId: string | null, options: CaptureOptions): string[] {
  return [
    "capture-pane",
    "-p",
    ...(paneId == null ? [] : ["-t", paneId]),
    ...(options.alternateScreen === true ? ["-a"] : []),
    ...(options.escapeSequences === true ? ["-e"] : []),
    ...(options.joinWrapped === true ? ["-J"] : []),
    ...(options.start === undefined ? [] : ["-S", String(options.start)]),
    ...(options.end === undefined ? [] : ["-E", String(options.end)]),
  ];
}

function trimCapture(lines: readonly string[]): readonly string[] {
  let end = lines.length;
  while (lines[end - 1] === "") end -= 1;
  return end === lines.length ? lines : Object.freeze(lines.slice(0, end));
}

/** Read screen and process metadata in the same native command list. */
export async function samplePaneScreen(
  runtime: RuntimeContext,
  paneId: string,
  options: PinnedCommandOptions,
): Promise<{
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
  readonly process: string;
  readonly sessionId: string;
}> {
  const [metadata = "", ...lines] = await runCommands(
    runtime,
    [
      [
        "display-message",
        "-p",
        "-t",
        paneId,
        "#{pane_id}\t#{pane_width}\t#{pane_height}\t#{pane_pid}\t#{pane_dead}\t#{session_id}",
      ],
      captureArgs(paneId, {}),
    ],
    options,
  );
  const [id, columns, rows, pid, dead, sessionId] = metadata.split("\t");
  if (id !== paneId) {
    throw new TmuxObjectNotFoundError({
      message: `${paneId}: the pane is gone`,
      obj_id: paneId,
      obj_key: "pane_id",
    });
  }
  const width = Number(columns);
  const height = Number(rows);
  if (
    !Number.isSafeInteger(width) ||
    width < 1 ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    pid === undefined ||
    !/^\d+$/u.test(pid) ||
    sessionId === undefined ||
    !/^\$\d+$/u.test(sessionId) ||
    (dead !== "0" && dead !== "1")
  ) {
    throw new LibTmuxError(`${paneId}: tmux did not report the pane geometry and process`);
  }
  return {
    lines: Object.freeze(trimCapture(lines)),
    width,
    height,
    sessionId,
    process: `${pid}:${dead}`,
  };
}

/** Discard a pane's scrollback history. */
export async function clearHistory(runtime: RuntimeContext, paneId: string | null): Promise<void> {
  await runCommand(runtime, ["clear-history", ...(paneId == null ? [] : ["-t", paneId])]);
}

/**
 * Send everything a pane writes to a shell command as well as to its screen.
 *
 * A pane keeps `history-limit` lines and a stream reader keeps a bounded
 * buffer, so output larger than either is gone before anyone asks for it. This
 * is tmux's own answer: the command runs for as long as the pipe is open and
 * receives the pane's output on stdin, so a long build is captured whole
 * without holding a connection or spending an agent's context on it.
 *
 * A pane's output goes to the command and nothing is written back into the
 * pane: that is tmux's default when neither `-I` nor `-O` is given.
 *
 * Passing no command stops an open pipe. `toggle` is tmux's `-o`: it starts a
 * pipe when none is open and stops one when there is, which is what makes it a
 * single key binding. tmux destroys the existing pipe before honouring the
 * flag, so it stops a capture rather than leaving it alone — the difference
 * matters when another caller may already be piping this pane.
 */
export async function pipePane(
  runtime: RuntimeContext,
  paneId: string,
  command?: string,
  options: { readonly toggle?: boolean } = {},
): Promise<void> {
  await runCommand(runtime, [
    "pipe-pane",
    ...(options.toggle === true ? ["-o"] : []),
    "-t",
    paneId,
    // `--` before the command keeps a leading `-` from being read as another
    // of pipe-pane's own flags (`-I` or `-O` close the existing pipe).
    ...(command === undefined ? [] : ["--", command]),
  ]);
}
