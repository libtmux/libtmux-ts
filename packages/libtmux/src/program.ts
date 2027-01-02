import {
  killProgram,
  programOutput,
  stateOf,
  waitProgram,
} from "./_internal/operations/program.js";
import { streamProgram, streamProgramBytes } from "./_internal/operations/program_stream.js";
import {
  checkOptions,
  rejectedOptions,
  PROGRAM_STREAM_OPTIONS,
  PROGRAM_WAIT_OPTIONS,
} from "./_internal/option_shapes.js";
import type { Pane } from "./pane.js";
import type {
  ProgramExit,
  ProgramOutput,
  ProgramStreamOptions,
  ProgramWaitOptions,
} from "./types.js";

/**
 * A program started by {@link Server.spawn}, running in a pane of its own.
 *
 * Drive it with {@link Pane.sendKeys} and read it with {@link Pane.capture}.
 * {@link Program.kill}, `await using`, or lease expiry ends the program and
 * removes the pane unless spawned with `keep` or `orphanAfterMs: null`.
 * After `kill`, `output` rejects with {@link ObjectNotFoundError}, `stream` and
 * `streamBytes` reject with {@link LibTmuxError}, and `wait` returns the
 * observed exit or rejects with {@link ObjectNotFoundError} if the pane was
 * replaced or removed before its exit was recorded. Requires tmux 3.8 or newer.
 */
export class Program implements AsyncDisposable {
  // oxlint-disable-next-line no-unused-private-class-members -- type-level nominal brand.
  declare private readonly programBrand: undefined;
  /**
   * The pane the program runs in.
   *
   * ```ts
   * await using program = await server.spawn(["cat"]);
   * await program.pane.sendKeys("hello");
   * ```
   */
  declare readonly pane: Pane;

  /**
   * The session name at launch. Renaming the session leaves this value
   * unchanged. Cleanup follows the ID returned by tmux, so reusing the old
   * name leaves the new session alone. With `from`, the program owns only
   * the window or split it added to that pane's session.
   *
   * ```ts
   * await using program = await server.spawn(["sleep", "1"]);
   * program.sessionName.startsWith("libtmux-program-"); // true
   * ```
   */
  declare readonly sessionName: string;

  private constructor() {
    throw new Error("Program cannot be constructed directly; use Server.spawn");
  }

  /**
   * Resolve with how the program ended, once it has, even if a child of it still
   * holds the terminal. The pane stays, for {@link Program.output}, until
   * {@link Program.kill} or `await using`. A program that never ran, because
   * `argv[0]` was not found or is not executable, or `startDirectory` could not
   * be entered, rejects every wait with {@link ProgramStartError}.
   *
   * Giving up leaves the program running: a timeout throws
   * {@link WaitTimeoutError} and an abort throws {@link TmuxTransportError}
   * of kind `cancelled`; with neither it waits as long as the program runs.
   * The wait reads its pane every second, so one killed from outside or
   * respawned with another command raises {@link ObjectNotFoundError} by then.
   *
   * ```ts
   * await using program = await server.spawn(["sh", "-c", "exit 3"]);
   * (await program.wait()).exitCode; // 3
   * ```
   */
  wait(options?: ProgramWaitOptions): Promise<ProgramExit> {
    const refused = rejectedOptions("Program.wait", options, PROGRAM_WAIT_OPTIONS);
    if (refused !== undefined) return refused;
    return waitProgram(stateOf(this), options);
  }

  /**
   * Read the rendered screen and check for missing output.
   *
   * While `ended` is false the program can still write. Use {@link Program.wait}
   * before reading the final screen. Check both flags even after a clean exit.
   * `lostStart` means older lines scrolled out of history. `lostEnd` means the last
   * rows may be missing: the end mark is, the alternate screen still hides them, or
   * the pane is lower than at the start, for which tmux deletes rows below the cursor.
   *
   * The text joins wrapped lines and keeps tabs and trailing spaces.
   * Use {@link Program.streamBytes} for the copied terminal bytes.
   *
   * @throws ObjectNotFoundError if the pane has been removed or respawned
   * with another command.
   * @throws {@link TmuxTransportError} if two captures in a row lack a
   * valid status or a reply marker. Only the read is repeated.
   * @throws TmuxServerRestartedError if a different daemon owns the socket.
   *
   * ```ts
   * await using program = await server.spawn(["echo", "hello"]);
   * await program.wait();
   * const screen = await program.output();
   * if (!screen.lostStart && !screen.lostEnd) console.log(screen.text);
   * ```
   */
  output(): Promise<ProgramOutput> {
    return programOutput(stateOf(this));
  }

  /**
   * Everything the program writes, as UTF-8 text in the order it was written,
   * until it exits and its last write has arrived. What a child writes later is left out.
   *
   * Needs `stream: true` at spawn. The text is the terminal's: line ends are
   * `\r\n`, escape sequences are left in, and bytes that are not UTF-8 become
   * U+FFFD. Each call reads from the start. Leaving the loop or calling
   * `return()` closes this reader even when the program is silent. Aborting
   * `signal` rejects the read with {@link TmuxTransportError} of kind
   * `cancelled`. The program and its other readers keep running.
   *
   * ```ts
   * const argv = ["seq", "1", "3"];
   * await using program = await server.spawn(argv, { stream: true });
   * let text = "";
   * for await (const chunk of program.stream()) text += chunk;
   * text; // "1\r\n2\r\n3\r\n"
   * ```
   */
  stream(options?: ProgramStreamOptions): AsyncGenerator<string, void, undefined> {
    checkOptions("Program.stream", options, PROGRAM_STREAM_OPTIONS);
    return streamProgram(this, options?.signal);
  }

  /**
   * Read the copied terminal bytes in order, including the program's final write.
   *
   * Needs `stream: true` at spawn. Chunks have their own buffers and can be
   * kept or modified. Terminal processing can change writes, for example by
   * adding CR to a line ending. Each call reads from the start. Calling
   * `return()` interrupts a pending read. Leaving early or aborting closes
   * that reader and leaves the program running.
   *
   * @throws `TypeError` if spawned without `stream: true`.
   * @throws {@link StreamLimitError} after yielding the prefix if output exceeds `maxStreamBytes`.
   * @throws {@link OutputLostError} if the end of the output cannot be verified.
   * @throws {@link ProgramStartError} if the program never started.
   * @throws {@link ObjectNotFoundError} if the pane is removed or respawned with another command.
   * @throws {@link LibTmuxError} if the program is killed through its handle.
   * @throws {@link TmuxTransportError} of kind `cancelled` if aborted.
   *
   * ```ts
   * const argv = ["printf", "hello"];
   * await using program = await server.spawn(argv, { stream: true });
   * for await (const chunk of program.streamBytes()) {
   *   console.log(chunk.byteLength);
   * }
   * ```
   */
  streamBytes(options?: ProgramStreamOptions): AsyncGenerator<Uint8Array, void, undefined> {
    checkOptions("Program.streamBytes", options, PROGRAM_STREAM_OPTIONS);
    return streamProgramBytes(this, options?.signal);
  }

  /**
   * End the program and remove its pane, unless kept.
   *
   * A window or session left empty closes with it. A pane or window that
   * another client or a tmux hook added there stays.
   *
   * Every call waits for the same end. A running program gets SIGTERM and, two
   * seconds later, SIGKILL, sent to every process group on its terminal, so one
   * that ignores SIGHUP still ends. {@link Program.wait} then
   * resolves with the exit tmux recorded. A pane respawned with another
   * command is left as it is, with what runs there.
   *
   * Rejects with a {@link TmuxTransportError} without an answer from tmux within the
   * server's `timeoutMs`, or 30 seconds if `null`; the program may still run, so call it again.
   *
   * ```ts
   * const program = await server.spawn(["sleep", "30"]);
   * await program.kill();
   * ```
   */
  kill(): Promise<void> {
    return killProgram(stateOf(this));
  }

  /**
   * Kill the program when an `await using` scope ends.
   *
   * ```ts
   * let name = "";
   * {
   *   await using program = await server.spawn(["sleep", "30"]);
   *   name = program.sessionName;
   * }
   * await server.hasSession(name); // false
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.kill();
  }
}
