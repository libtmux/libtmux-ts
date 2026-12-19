import { PANE_ALIASES } from "./_generated/field_aliases.js";
import { setHook, showHooks, unsetHook } from "./_internal/operations/hooks.js";
import {
  chooseBuffer,
  chooseTree,
  customizeMode,
  displayMenu,
  displayPopup,
  findWindow,
  sendPrefix,
} from "./_internal/operations/interactive.js";
import {
  killPaneIfWindowUnshared,
  killTarget,
  splitWindow,
} from "./_internal/operations/mutations.js";
import {
  setOption,
  showOptions,
  showResolvedOptions,
  unsetOption,
} from "./_internal/operations/options.js";
import { capturePaneCells } from "./_internal/operations/pane_cells.js";
import { waitForPaneTextGroup } from "./_internal/operations/pane_group_wait.js";
import {
  capturePane,
  capturePaneRows,
  clearHistory,
  pipePane,
  sendKeys,
  captureGridBounded,
} from "./_internal/operations/pane_io.js";
import { runPaneShell } from "./_internal/operations/pane_shell.js";
import { locatePaneText } from "./_internal/operations/pane_text.js";
import {
  waitForPaneCapture,
  waitForPaneCommand,
  waitForPaneExit,
  waitForPaneStability,
  waitForPaneText,
} from "./_internal/operations/pane_wait.js";
import { bindPlan } from "./_internal/operations/plan_origin.js";
import {
  planKill,
  planKillPaneIfUnshared,
  planSplitWindow,
  refuseStdin,
} from "./_internal/operations/plans.js";
import { runRawCommand } from "./_internal/operations/raw.js";
import { refreshedHandle } from "./_internal/operations/refreshed.js";
import { sessionOf, windowOfPlacement } from "./_internal/operations/relations.js";
import { watchPaneScreen } from "./_internal/operations/screen_stream.js";
import {
  breakPane,
  displayMessage,
  joinPane,
  respawnPane,
  setCopyMode,
} from "./_internal/operations/shell.js";
import {
  pasteBuffer,
  resizePane,
  selectTarget,
  setPaneTitle,
  unzoomTarget,
  zoomPane,
  swapPanes,
} from "./_internal/operations/topology.js";
import {
  checkOptions,
  rejectedArgKinds,
  rejectedCaptureBounds,
  rejectedCommandArgs,
  rejectedOptions,
  rejectedOptionalStringArg,
  rejectedStringArg,
  BOUNDED_CAPTURE_OPTIONS,
  CAPTURE_CELLS_OPTIONS,
  CAPTURE_OPTIONS,
  CAPTURE_ROWS_OPTIONS,
  CHOOSE_TREE_OPTIONS,
  CMD_OPTIONS,
  COMMAND_OPTIONS,
  COMMAND_WAIT_OPTIONS,
  JOIN_OPTIONS,
  LOCATE_TEXT_OPTIONS,
  PANE_CAPTURE_WAIT_OPTIONS,
  PANE_STABILITY_OPTIONS,
  PANE_TEXT_GROUP_OPTIONS,
  PASTE_BUFFER_OPTIONS,
  PIPE_OPTIONS,
  POPUP_OPTIONS,
  PROGRAM_WAIT_OPTIONS,
  RESIZE_OPTIONS,
  RESPAWN_OPTIONS,
  SEND_KEYS_OPTIONS,
  SET_HOOK_OPTIONS,
  SET_OPTION_OPTIONS,
  SHELL_COMMAND_OPTIONS,
  SPLIT_OPTIONS,
  WATCH_PANE_SCREEN_OPTIONS,
} from "./_internal/option_shapes.js";
import {
  installLiveHandlePrototype,
  liveHandlesEqual,
  liveHandlesShareTmuxId,
  originGraphForHandle,
  requireSameServer,
  runtimeForHandle,
  targetOf,
} from "./_internal/runtime/live_handle.js";
import type { TmuxOptionInput, TmuxOptionMap } from "./capabilities.js";
import type { CommandOptions } from "./common.js";
import { LibTmuxError } from "./errors.js";
import type { DecodedFormatValue, RowWithIdentities } from "./field_types.js";
import type { Server } from "./server.js";
import type { Session } from "./session.js";
import type { ShellCommandOptions, ShellCommandResult } from "./shell-command.js";
import type {
  AllPaneTextResult,
  AnyPaneTextResult,
  BoundedCaptureOptions,
  BoundedGridCapture,
  CaptureCellsOptions,
  CapturedRow,
  CaptureOptions,
  CaptureRowsOptions,
  LocateTextOptions,
  TextLocatorResult,
  PaneScreenStream,
  PaneTextGroupOptions,
  WatchPaneScreenOptions,
  ChooseTreeOptions,
  CmdOptions,
  CommandWaitOptions,
  JoinOptions,
  MenuItem,
  PasteBufferOptions,
  PaneCaptureObservation,
  PaneCapturePredicate,
  PaneCaptureWaitOptions,
  PaneCellCapture,
  PaneStability,
  PaneStabilityOptions,
  PopupOptions,
  ProgramExit,
  ProgramWaitOptions,
  ResizeOptions,
  RespawnOptions,
  SendKeysOptions,
  SetHookOptions,
  SetOptionOptions,
  PlanOptions,
  PlannedOperation,
  SplitOptions,
  HookBindingName,
  HookName,
} from "./types.js";
import type { Window } from "./window.js";

export type { BoundedCaptureOptions, BoundedGridCapture } from "./types.js";

/** What {@link Pane.plan} offers, one entry per mutation it can describe. */
export interface PanePlans {
  readonly kill: () => PlannedOperation<void>;
  readonly killIfWindowUnshared: () => PlannedOperation<void>;
  /**
   * @throws TypeError when `options` combines `direction` with `vertical`, or
   * carries `stdin`, which a plan cannot feed.
   */
  readonly split: (options?: PlanOptions<SplitOptions>) => PlannedOperation<Pane>;
}

/**
 * A pane in a specific window and session.
 *
 * Read a pane from {@link Window.panes}, {@link Session.activePane} or
 * {@link Pane.split}. The fields and relations on the handle come from
 * one snapshot. Use {@link Pane.refreshed} for a new reading.
 *
 * {@link Pane.capture} reads the rendered screen. {@link Pane.waitForText}
 * waits for matching output. To run a command and collect its exit status,
 * use {@link Pane.runCommand}.
 */
export class Pane {
  declare private readonly paneBrand: undefined;
  /**
   * The server this pane belongs to.
   *
   * ```ts
   * pane.server.socketPath;
   * ```
   */
  declare readonly server: Server;
  /** Render the handle for logs and error messages. */
  declare toString: () => string;

  private constructor() {
    throw new Error("Pane cannot be constructed directly");
  }

  /**
   * The window placement containing this pane.
   *
   * ```ts
   * pane.window?.name;
   * ```
   */
  get window(): Window | undefined {
    return windowOfPlacement(originGraphForHandle(this), this);
  }

  /**
   * The session containing this pane.
   *
   * ```ts
   * pane.session?.name;
   * ```
   */
  get session(): Session | undefined {
    return sessionOf(originGraphForHandle(this), this.format.session_id);
  }

  /**
   * Read hooks set on this pane itself.
   *
   * ```ts
   * const hooks = await pane.showHooks();
   * hooks.get("pane-title-changed")?.[0];
   * ```
   */
  showHooks(): Promise<ReadonlyMap<HookName<"pane">, readonly string[]>> {
    return showHooks(runtimeForHandle(this), "pane", this.id);
  }

  /**
   * Bind a tmux command to a pane-scoped hook.
   *
   * ```ts
   * const command = "display-message 'title changed'";
   * await pane.setHook("pane-title-changed", command);
   * ```
   */
  setHook(name: HookBindingName<"pane">, command: string, options?: SetHookOptions): Promise<void> {
    const refused = rejectedOptions("Pane.setHook", options, SET_HOOK_OPTIONS);
    if (refused !== undefined) return refused;
    return setHook(runtimeForHandle(this), "pane", this.id, name, command, options);
  }

  /**
   * Remove every command bound to a pane-scoped hook.
   *
   * ```ts
   * await pane.unsetHook("pane-title-changed");
   * ```
   */
  unsetHook(name: HookBindingName<"pane">): Promise<void> {
    return unsetHook(runtimeForHandle(this), "pane", this.id, name);
  }

  /**
   * Every option set on this pane itself, not the ones it inherits.
   *
   * A fresh pane usually has none, so an empty map here means nothing was
   * set on this pane — not that the option has no value. `showResolvedOptions`
   * answers what actually governs it.
   *
   * ```ts
   * const options = await pane.showOptions();
   * options.get("remain-on-exit");
   * ```
   */
  showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"pane">> {
    const refused = rejectedOptions("Pane.showOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showOptions(runtimeForHandle(this), "pane", this.id, options);
  }

  /**
   * The option values that govern this pane, own and inherited together.
   *
   * `showOptions` reports only what was set here, which for a fresh pane is
   * often nothing. This resolves what it inherits as well, so an option has an
   * answer wherever it was actually set.
   *
   * ```ts
   * (await pane.showResolvedOptions()).get("allow-rename");
   * ```
   */
  showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"pane">> {
    const refused = rejectedOptions("Pane.showResolvedOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showResolvedOptions(runtimeForHandle(this), "pane", this.id, options);
  }

  /**
   * Set an option on this pane.
   *
   * ```ts
   * await pane.setOption("remain-on-exit", "on");
   * ```
   */
  setOption(
    name: TmuxOptionInput<"pane">,
    value: string,
    options?: SetOptionOptions,
  ): Promise<void> {
    const refused =
      rejectedOptions("Pane.setOption", options, SET_OPTION_OPTIONS) ??
      rejectedStringArg("Pane.setOption", "name", name) ??
      rejectedStringArg("Pane.setOption", "value", value);
    if (refused !== undefined) return refused;
    return setOption(runtimeForHandle(this), "pane", this.id, name, value, options);
  }

  /**
   * Remove an option from this pane.
   *
   * ```ts
   * await pane.unsetOption("remain-on-exit");
   * ```
   */
  unsetOption(name: TmuxOptionInput<"pane">): Promise<void> {
    const refused = rejectedStringArg("Pane.unsetOption", "name", name);
    if (refused !== undefined) return refused;
    return unsetOption(runtimeForHandle(this), "pane", this.id, name);
  }

  /**
   * Split this pane and resolve the created pane.
   *
   * ```ts
   * import { PaneDirection } from "libtmux";
   * const created = await pane.split({ direction: PaneDirection.Below });
   * created.id;
   * ```
   *
   * @throws TypeError when `options` combines `direction` with `vertical`.
   */
  split(options?: SplitOptions): Promise<Pane> {
    const refused = rejectedOptions("Pane.split", options, SPLIT_OPTIONS);
    if (refused !== undefined) return refused;
    return splitWindow(this.server, runtimeForHandle(this), this, options);
  }

  /**
   * Destroy this pane.
   *
   * ```ts
   * await pane.kill();
   * ```
   */
  kill(): Promise<void> {
    return killTarget(runtimeForHandle(this), "kill-pane", this.id);
  }

  /**
   * Destroy this pane only if its window has one placement.
   *
   * ```ts
   * await pane.killIfWindowUnshared();
   * ```
   */
  killIfWindowUnshared(): Promise<void> {
    return killPaneIfWindowUnshared(runtimeForHandle(this), this.id);
  }

  /**
   * The same mutations, described instead of run.
   *
   * Takes what the direct calls take and resolves to what they resolve to,
   * for {@link Server.batch} to share one final snapshot.
   *
   * ```ts
   * const [created] = await server.batch([pane.plan.split({})]);
   * created.id;
   * ```
   */
  get plan(): PanePlans {
    return {
      kill: () => bindPlan(this, planKill("kill-pane", this.id)),
      killIfWindowUnshared: () => bindPlan(this, planKillPaneIfUnshared(this.id)),
      split: (options?: PlanOptions<SplitOptions>) => {
        refuseStdin(options, "pane.plan.split");
        checkOptions("pane.plan.split", options, SPLIT_OPTIONS);
        return bindPlan(this, planSplitWindow(this, options));
      },
    };
  }

  /**
   * Send keys to this pane, following them with Enter unless told not to.
   *
   * ```ts
   * await pane.sendKeys("echo hello");
   * await pane.sendKeys("C-c", { literal: false });
   * ```
   */
  sendKeys(keys: string, options?: SendKeysOptions): Promise<void> {
    const refused =
      rejectedOptions("Pane.sendKeys", options, SEND_KEYS_OPTIONS) ??
      rejectedStringArg("Pane.sendKeys", "keys", keys);
    if (refused !== undefined) return refused;
    return sendKeys(runtimeForHandle(this), this.id, keys, options);
  }

  /**
   * Capture this pane's contents as lines.
   *
   * Save as `capture.ts` and run `bun capture.ts` with tmux 3.3a or newer.
   *
   * ```ts
   * import { Server } from "libtmux";
   *
   * await Server.withPrivate(async (server) => {
   *   const session = await server.newSession({
   *     name: "capture",
   *     shellCommand: "printf 'libtmux capture ready\\n'; cat",
   *   });
   *   const pane = session.panes.one();
   *   await pane.waitForText("libtmux capture ready", { timeoutMs: 5_000 });
   *   const lines = await pane.capture();
   *   console.log(lines[0]);
   *   // libtmux capture ready
   * });
   * ```
   */
  capture(options?: CaptureOptions): Promise<readonly string[]> {
    const refused =
      rejectedOptions("Pane.capture", options, CAPTURE_OPTIONS) ??
      rejectedCaptureBounds("Pane.capture", options);
    if (refused !== undefined) return refused;
    return capturePane(runtimeForHandle(this), this.id, options);
  }

  /**
   * Read the tail of a pane grid range within native row and UTF-8 byte limits.
   *
   * The byte budget reserves space for the widest possible contents of each
   * row. If one row cannot fit at the current dimensions, the result is
   * empty. tmux checks the pane dimensions before it reads the grid. One
   * resize can be retried against the same daemon within the original deadline.
   *
   * ```ts
   * const limits = { byteLimit: 64_000, lineLimit: 12 };
   * const { lines } = await pane.captureBounded(limits);
   * ```
   *
   * @throws RangeError for invalid row or byte limits or native row offsets.
   */
  captureBounded(options: BoundedCaptureOptions): Promise<BoundedGridCapture> {
    const refused = rejectedOptions("Pane.captureBounded", options, BOUNDED_CAPTURE_OPTIONS);
    if (refused !== undefined) return refused;
    return captureGridBounded(
      runtimeForHandle(this),
      this,
      originGraphForHandle(this).capture,
      options,
    );
  }

  /**
   * Wait for sampled visible text to agree for a chosen interval.
   *
   * Select whether geometry must also agree. A change of pane process or a
   * detected observation gap restarts the interval. A local control client
   * wakes reads early on output when available. This samples the visible
   * screen and leaves the pane running.
   *
   * @throws WaitTimeoutError when the samples did not agree for the required
   * interval before the deadline.
   * @throws TmuxTransportError of kind `cancelled` when the signal aborts.
   *
   * ```ts
   * const stable = await pane.waitForStable({
   *   metric: "visible-text",
   *   stableForMs: 100,
   *   timeoutMs: 2_000,
   * });
   * stable.observation.lines;
   * ```
   */
  waitForStable(options: PaneStabilityOptions): Promise<PaneStability> {
    const refused = rejectedOptions("Pane.waitForStable", options, PANE_STABILITY_OPTIONS);
    if (refused !== undefined) return refused;
    return waitForPaneStability(this, options);
  }

  /**
   * Locate a literal in one retained capture, including overlapping matches.
   *
   * Offsets count UTF-16 code units in capture lines joined with LF, without
   * normalization. Line indices refer to those returned lines, including when
   * joinWrapped changes their shape. A retained result never follows redraws.
   *
   * ```ts
   * const located = await pane.locateText("ready");
   * if (located.status === "unique") located.match.startUtf16;
   * ```
   *
   * @throws TypeError for an empty literal or invalid positive integer limits.
   * @throws RangeError when the literal or captured text exceeds maxTextCodeUnits.
   */
  locateText(literal: string, options?: LocateTextOptions): Promise<TextLocatorResult> {
    const refused =
      rejectedOptions("Pane.locateText", options, LOCATE_TEXT_OPTIONS) ??
      rejectedCaptureBounds("Pane.locateText", options) ??
      rejectedStringArg("Pane.locateText", "literal", literal);
    if (refused !== undefined) return refused;
    return locatePaneText(this, literal, options);
  }

  /**
   * Resolve with a capture whose lines satisfy a literal presence or absence check.
   *
   * The first read starts immediately. Later reads use the same capture policy
   * and wait at least `pollIntervalMs` between samples. Presence and absence
   * describe the returned sample. A repaint between captures can go unseen.
   *
   * ```ts
   * await pane.sendKeys("printf 'region %s\\n' east");
   * const observed = await pane.waitForCapture(
   *   { present: "region east" },
   *   { timeoutMs: 5_000 },
   * );
   * observed.lines;
   * ```
   *
   * @throws TypeError for an empty or ambiguous predicate or invalid timing.
   * @throws PaneCaptureWaitError when sampling fails, is cancelled, or reaches
   * the deadline. Its cause holds the original error and `lastObservation`
   * holds the last successful capture, if one arrived.
   */
  waitForCapture(
    predicate: PaneCapturePredicate,
    options?: PaneCaptureWaitOptions,
  ): Promise<PaneCaptureObservation> {
    const refused =
      rejectedOptions("Pane.waitForCapture", options, PANE_CAPTURE_WAIT_OPTIONS) ??
      (options?.capture === undefined
        ? undefined
        : (rejectedOptions("Pane.waitForCapture.capture", options.capture, CAPTURE_OPTIONS) ??
          rejectedCaptureBounds("Pane.waitForCapture.capture", options.capture)));
    if (refused !== undefined) return refused;
    return waitForPaneCapture(runtimeForHandle(this), this.id, predicate, {
      ...options,
      daemon: originGraphForHandle(this).capture.daemon,
    });
  }

  /**
   * Observe changes in this pane's visible screen.
   *
   * Every frame contains the full visible text. A stream reads while a
   * consumer waits for its next frame. Resize, process replacement and
   * recovery after a transport gap begin a new epoch. The daemon identity
   * stays bound to the pane this handle represents.
   *
   * Close the stream or leave its iteration to cancel a pending read.
   * Captures can omit changes that occurred between samples. Layout and
   * process state can also change between the metadata reads that surround
   * a capture.
   *
   * @throws ObjectNotFoundError if the pane is removed.
   * @throws TmuxServerRestartedError if a different daemon takes the socket.
   *
   * ```ts
   * await using screens = pane.watchScreen();
   * const first = await screens.next();
   * if (!first.done) console.log(first.value.lines.join("\n"));
   * ```
   */
  watchScreen(options?: WatchPaneScreenOptions): PaneScreenStream {
    checkOptions("Pane.watchScreen", options, WATCH_PANE_SCREEN_OPTIONS);
    const runtime = runtimeForHandle(this);
    const daemon = originGraphForHandle(this).capture.daemon;
    if (daemon === undefined)
      throw new LibTmuxError("screen observation requires a daemon identity");
    return watchPaneScreen(runtime, daemon, this.id, options);
  }

  /**
   * Read physical display rows with the times tmux moved them into scrollback.
   *
   * Rows without a recorded time have `historyEnteredAt` set to `null`.
   * Wrapped segments and blank rows are retained as separate entries. A
   * program may have printed the text before it entered scrollback.
   *
   * Requires tmux 3.8 or newer.
   *
   * @throws VersionTooLowError when the daemon predates tmux 3.8.
   * @throws TmuxCommandError when tmux refuses the capture, including a
   * missing saved screen.
   *
   * @example
   * ```ts
   * if (await server.versionAtLeast("3.8")) {
   *   const rows = await pane.captureRows({ start: -100 });
   *   const history = rows.filter((row) => row.historyEnteredAt !== null);
   *   console.log(history.map((row) => row.text));
   * }
   * ```
   */
  captureRows(options?: CaptureRowsOptions): Promise<readonly CapturedRow[]> {
    const refused =
      rejectedOptions("Pane.captureRows", options, CAPTURE_ROWS_OPTIONS) ??
      rejectedCaptureBounds("Pane.captureRows", options);
    if (refused !== undefined) return refused;
    return capturePaneRows(runtimeForHandle(this), this.id, options);
  }

  /**
   * Read the cells of the active tmux grid in terminal columns.
   *
   * Available with the built-in command engine and the diagnostic export
   * in tmux 3.8 and 3.8a. A full-screen program's visible alternate grid
   * is sampled while it is active. History counts against `maxCells`.
   *
   * @throws UnsupportedCellCaptureError for another release, a custom engine,
   * or an unrecognized export.
   * @throws RangeError when tmux's export exceeds the cell or parser byte limit.
   * @throws TmuxTransportError for an abort after fetch (`delivery: "replied"`).
   *
   * ```ts
   * const release = (await server.version()).raw;
   * if (release === "3.8" || release === "3.8a") {
   *   const grid = await pane.captureCells();
   *   grid.rows[0]?.[0]?.glyph;
   * }
   * ```
   */
  captureCells(options?: CaptureCellsOptions): Promise<PaneCellCapture> {
    const refused = rejectedOptions("Pane.captureCells", options, CAPTURE_CELLS_OPTIONS);
    if (refused !== undefined) return refused;
    return capturePaneCells(this, options);
  }

  /**
   * Resolve with how this pane's program ended, whoever started it.
   *
   * At once for a pane already dead under `remain-on-exit`; otherwise when
   * tmux reports the exit, with the status a closing pane takes with it.
   * A signal that ended the pane's process shows as `signalCode` with `exitCode`
   * null.
   * Giving up leaves the program running: a timeout throws
   * {@link WaitTimeoutError} and an abort throws {@link TmuxTransportError} of
   * kind `cancelled`; with neither it waits as long as the program runs. A
   * pane killed from outside, which fires no event, raises
   * {@link ObjectNotFoundError} within about two seconds of the kill. A read every
   * second notices the pane gone, and the wait gives the event a closing pane
   * fires up to a second to arrive.
   *
   * Requires tmux 3.8 or newer.
   *
   * ```ts
   * const build = await window.split({ shellCommand: "sleep 1; exit 3" });
   * const exit = await build.waitForExit({ timeoutMs: 10_000 });
   * exit.exitCode; // 3
   * ```
   */
  waitForExit(options?: ProgramWaitOptions): Promise<ProgramExit> {
    const refused = rejectedOptions("Pane.waitForExit", options, PROGRAM_WAIT_OPTIONS);
    if (refused !== undefined) return refused;
    return waitForPaneExit(runtimeForHandle(this), this.id, options);
  }

  /**
   * Run one framed command in this pane's existing interactive shell.
   *
   * Supports POSIX shells (`sh`, `bash`, `dash`, `zsh`, `ksh`, `mksh`, `ash`)
   * and `fish`. The command inherits the shell's directory, variables and
   * functions. It runs isolated from the interactive shell, so changes leave the
   * pane's shell where it was. An exit status requires the command's own frame.
   * A shell's OSC 133 completion is additional evidence while the observation
   * is open.
   *
   * Read `outcome` and `outputComplete` before using the bounded output.
   * Another writer can change shell state or print between the markers.
   * `foreignOutputSuspected` reports foreign framing when visible. A timeout
   * or cancellation stops waiting. The shell can still execute input that
   * tmux already accepted. Check `delivery` before sending another command.
   *
   * @throws TypeError for an invalid command or deadline.
   * @throws LibTmuxError for an unsupported shell or synchronized pane.
   * @throws TmuxServerRestartedError if the handle's daemon has changed.
   * @throws TmuxCommandError if tmux refuses the dispatch.
   *
   * ```ts
   * const session = await server.newSession({ shellCommand: "exec sh -i" });
   * const result = await session.activePane?.runCommand("printf 'hello'");
   * result?.output; // "hello"
   * ```
   */
  runCommand(command: string, options?: ShellCommandOptions): Promise<ShellCommandResult> {
    const refused = rejectedOptions("Pane.runCommand", options, SHELL_COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return runPaneShell(this, command, options);
  }

  /**
   * Resolve with the exit status of the next command this pane's shell
   * finishes.
   *
   * Needs a shell that marks each command's end with OSC 133 (`ESC ] 133 ; D ;
   * status`) from its prompt; tmux turns the mark into a
   * `pane-command-finished` event. `send` types a command line once the wait
   * is listening, so a command that ends at once is not missed. A shell's
   * first prompt marks an end too, before any command ran, so a wait armed
   * while the shell starts can resolve with 0. A shell without the marks never
   * resolves this: give it a `timeoutMs`, whose {@link WaitTimeoutError} names
   * the marks as the likely cause. A pane whose program has exited
   * rejects with {@link LibTmuxError}. The mark carries a status alone; what
   * the command printed is on the pane, for {@link Pane.capture}.
   *
   * Requires tmux 3.8 or newer.
   *
   * ```ts
   * const status = await pane.waitForCommand({
   *   send: "make test",
   *   timeoutMs: 600_000,
   * });
   * status; // 0 when the tests passed
   * ```
   */
  waitForCommand(options?: CommandWaitOptions): Promise<number> {
    const refused = rejectedOptions("Pane.waitForCommand", options, COMMAND_WAIT_OPTIONS);
    if (refused !== undefined) return refused;
    return waitForPaneCommand(runtimeForHandle(this), this.id, options);
  }

  /**
   * Resolve with the first line of this pane's screen that `pattern` matches:
   * a substring, or a regular expression tested against each line. A line the
   * pane's width wrapped is one line here, matched and returned whole, so the
   * result can be wider than the pane.
   *
   * The screen is read at once. From tmux 3.8, output wakes another read at
   * most every 50 ms, with a read once a second on a quiet pane. Earlier
   * supported releases poll every 100 ms. Use it to wait for a prompt or a
   * full-screen program's first screen before typing into it. The deadline
   * covers setup and each read. A timeout throws
   * {@link WaitTimeoutError} and an abort throws {@link TmuxTransportError}
   * of kind `cancelled`. A pane whose program has exited without the text
   * rejects with {@link LibTmuxError}, and a pane that is gone, or goes during
   * the wait, with {@link ObjectNotFoundError}.
   *
   * ```ts
   * const worker = await server.newSession({
   *   shellCommand: "echo ready; exec cat",
   * });
   * try {
   *   const pane = worker.activePane;
   *   if (pane === undefined) throw new Error("The worker has no active pane");
   *   const matched = await pane.waitForText("ready", { timeoutMs: 10_000 });
   *   console.log(matched); // ready
   * } finally {
   *   await worker.kill();
   * }
   * ```
   */
  waitForText(pattern: string | RegExp, options?: ProgramWaitOptions): Promise<string> {
    const refused = rejectedOptions("Pane.waitForText", options, PROGRAM_WAIT_OPTIONS);
    if (refused !== undefined) return refused;
    return waitForPaneText(runtimeForHandle(this), this.id, pattern, {
      ...options,
      daemon: originGraphForHandle(this).capture.daemon,
    });
  }

  /**
   * Discard this pane's scrollback history.
   *
   * ```ts
   * await pane.clearHistory();
   * ```
   */
  clearHistory(): Promise<void> {
    return clearHistory(runtimeForHandle(this), this.id);
  }

  /**
   * Resize this pane; tmux ignores a dimension its layout cannot honour.
   *
   * Unzooms the window first, so a resize on a zoomed window restores the
   * layout as well as applying the size.
   *
   * ```ts
   * await pane.resize({ height: 20 });
   * ```
   */
  resize(options: ResizeOptions): Promise<void> {
    const refused = rejectedOptions("Pane.resize", options, RESIZE_OPTIONS);
    if (refused !== undefined) return refused;
    return resizePane(runtimeForHandle(this), this.id, options);
  }

  /**
   * Make this pane fill its window, whatever it was doing before.
   *
   * Idempotent, and one tmux command: tmux offers only a toggle, so this asks
   * tmux to evaluate `#{window_zoomed_flag}` and toggle in the same
   * invocation rather than reading the flag here and racing the answer.
   * `window.zoomedFlag` reports the state a snapshot saw.
   *
   * ```ts
   * await pane.zoom();
   * ```
   */
  zoom(options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Pane.zoom", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return zoomPane(runtimeForHandle(this), this.id, options);
  }

  /**
   * Restore this pane's window to its layout, whatever it was doing before.
   *
   * Idempotent in the same way {@link Pane.zoom} is, and unzooms the window
   * even when a different pane in it is the zoomed one.
   *
   * ```ts
   * await pane.unzoom();
   * ```
   */
  unzoom(options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Pane.unzoom", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return unzoomTarget(runtimeForHandle(this), this.id, options);
  }

  /**
   * Exchange positions with another pane.
   *
   * ```ts
   * await pane.swapWith(otherPane);
   * ```
   */
  swapWith(other: Pane): Promise<void> {
    requireSameServer(this, other, "swapWith");
    return swapPanes(runtimeForHandle(this), this.id, other.id);
  }

  /**
   * Make this pane active in its window.
   *
   * An abort can stop waiting after tmux has selected the pane.
   *
   * ```ts
   * await pane.select();
   * ```
   */
  select(options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Pane.select", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return selectTarget(runtimeForHandle(this), "select-pane", this.id, options);
  }

  /**
   * Set this pane's title as literal text. A `#` stays part of the title.
   *
   * The title is what `#{pane_title}` reports and what a `pane-border-format`
   * draws; a program running in the pane can also set it through the terminal,
   * so it is not solely the caller's to own.
   *
   * ```ts
   * await pane.setTitle("build");
   * ```
   */
  setTitle(title: string): Promise<void> {
    const refused = rejectedStringArg("Pane.setTitle", "title", title);
    if (refused !== undefined) return refused;
    return setPaneTitle(runtimeForHandle(this), this.id, title);
  }

  /**
   * Paste a named buffer into this pane.
   *
   * By default the program receives ordinary input. With `bracketed: true`,
   * tmux surrounds the text with paste delimiters if the program has enabled
   * bracketed paste. Otherwise, the program receives ordinary input. Both
   * modes use tmux's default newline conversion to carriage returns.
   * {@link Server.loadBuffer} fills the buffer beforehand.
   *
   * The promise resolves when tmux has queued the input for the pane.
   *
   * @throws {@link TmuxCommandError} if tmux cannot find the buffer or pane.
   * @throws {@link TmuxTransportError} if the paste is cancelled or the transport fails.
   *
   * ```ts
   * await server.setBuffer("greeting", "# first line\n# second line\n");
   * await pane.pasteBuffer("greeting", { bracketed: true });
   * ```
   */
  pasteBuffer(name: string, options: PasteBufferOptions = {}): Promise<void> {
    const refused =
      rejectedOptions("Pane.pasteBuffer", options, PASTE_BUFFER_OPTIONS) ??
      rejectedStringArg("Pane.pasteBuffer", "name", name);
    if (refused !== undefined) return refused;
    return pasteBuffer(runtimeForHandle(this), this.id, name, options);
  }

  /**
   * This pane, read again at a new instant.
   *
   * ```ts
   * const later = await pane.refreshed();
   * later.currentCommand;
   * ```
   */
  refreshed(): Promise<Pane> {
    return refreshedHandle(this, runtimeForHandle(this));
  }

  /**
   * Expand a tmux format string against this pane.
   *
   * ```ts
   * const shown = await pane.displayMessage("#{pane_index}");
   * shown[0];
   * ```
   */
  displayMessage(message: string): Promise<readonly string[]> {
    return displayMessage(runtimeForHandle(this), message, this.id);
  }

  /**
   * Restart this pane's command in place.
   *
   * ```ts
   * await pane.respawn("htop", { kill: true });
   * ```
   */
  respawn(command?: string, options?: RespawnOptions): Promise<void> {
    const refused =
      rejectedOptions("Pane.respawn", options, RESPAWN_OPTIONS) ??
      rejectedOptionalStringArg("Pane.respawn", "command", command);
    if (refused !== undefined) return refused;
    return respawnPane(runtimeForHandle(this), this.id, command, options);
  }

  /**
   * Send everything this pane writes to a shell command as well as its screen.
   *
   * A pane keeps `history-limit` lines and a stream reader keeps a bounded
   * buffer, so output larger than either is gone before anything asks for it.
   * The command runs for as long as the pipe is open, which is how a long
   * build is captured whole. Pass no command to stop one.
   *
   * ```ts
   * await pane.pipeTo("cat >> /tmp/build.log");
   * ```
   */
  pipeTo(command?: string, options?: { readonly toggle?: boolean }): Promise<void> {
    const refused =
      rejectedOptions("Pane.pipeTo", options, PIPE_OPTIONS) ??
      rejectedOptionalStringArg("Pane.pipeTo", "command", command);
    if (refused !== undefined) return refused;
    return pipePane(runtimeForHandle(this), this.id, command, options);
  }

  /**
   * Move this pane out into a window of its own, in the session it is in.
   *
   * The new window's name is literal.
   *
   * tmux places a break with no destination in whichever session is current,
   * which is the attached one rather than this pane's.
   *
   * On tmux 3.7 exactly, a break with no name crashes the server, so a
   * `breakOut()` without a `windowName` is refused there before anything is sent.
   *
   * ```ts
   * await pane.breakOut("extracted");
   * ```
   */
  breakOut(windowName?: string): Promise<void> {
    return breakPane(runtimeForHandle(this), this.id, windowName, this.format.session_id);
  }

  /**
   * Move this pane into another window as a split.
   *
   * ```ts
   * import { PaneDirection } from "libtmux";
   * const destination = await session.newWindow({ name: "review" });
   * await pane.joinTo(destination, { direction: PaneDirection.Below });
   * ```
   */
  joinTo(target: Pane | Window | string, options?: JoinOptions): Promise<void> {
    const refused =
      rejectedOptions("Pane.joinTo", options, JOIN_OPTIONS) ??
      rejectedArgKinds("Pane.joinTo", "target", target, ["string", "object"]);
    if (refused !== undefined) return refused;
    return joinPane(runtimeForHandle(this), this.id, targetOf(this, target, "joinTo"), options);
  }

  /**
   * Enter this pane's copy mode.
   *
   * ```ts
   * await pane.enterCopyMode();
   * ```
   */
  enterCopyMode(): Promise<void> {
    return setCopyMode(runtimeForHandle(this), this.id, true);
  }

  /**
   * Leave this pane's copy mode.
   *
   * ```ts
   * await pane.exitCopyMode();
   * ```
   */
  exitCopyMode(): Promise<void> {
    return setCopyMode(runtimeForHandle(this), this.id, false);
  }

  /**
   * Open a popup over the client showing this pane.
   *
   * ```ts
   * await pane.displayPopup("htop", { width: "80%" });
   * ```
   */
  displayPopup(command?: string, options?: PopupOptions): Promise<void> {
    const refused = rejectedOptions("Pane.displayPopup", options, POPUP_OPTIONS);
    if (refused !== undefined) return refused;
    return displayPopup(runtimeForHandle(this), this.id, command, options);
  }

  /**
   * Show a menu over the client showing this pane.
   *
   * ```ts
   * await pane.displayMenu("Actions", [
   *   { command: "kill-pane", key: "k", name: "Kill" },
   * ]);
   * ```
   */
  displayMenu(title: string, items: readonly MenuItem[]): Promise<void> {
    return displayMenu(runtimeForHandle(this), this.id, title, items);
  }

  /**
   * Open the interactive session and window chooser in this pane.
   *
   * The promise resolves once the chooser is on screen, not once someone
   * has chosen: tmux answers this command as soon as it opens the mode.
   * Bind a tmux command to the selection to act on what was picked.
   *
   * tmux needs a client attached to the session to draw this. With none, it
   * does nothing and reports success, so a headless run is told it worked.
   *
   * ```ts
   * await pane.chooseTree({ sessionsOnly: true });
   * ```
   */
  chooseTree(options?: ChooseTreeOptions): Promise<void> {
    const refused = rejectedOptions("Pane.chooseTree", options, CHOOSE_TREE_OPTIONS);
    if (refused !== undefined) return refused;
    return chooseTree(runtimeForHandle(this), this.id, options);
  }

  /**
   * Open the interactive buffer chooser in this pane.
   *
   * The promise resolves once the chooser is on screen, not once someone
   * has chosen: tmux answers this command as soon as it opens the mode.
   * Bind a tmux command to the selection to act on what was picked.
   *
   * tmux needs a client attached to the session to draw this. With none, it
   * does nothing and reports success, so a headless run is told it worked.
   *
   * ```ts
   * await pane.chooseBuffer();
   * ```
   */
  chooseBuffer(): Promise<void> {
    return chooseBuffer(runtimeForHandle(this), this.id);
  }

  /**
   * Search windows interactively from this pane.
   *
   * The promise resolves once the mode is on screen, not once someone has
   * chosen: tmux answers this command as soon as it opens the mode. Bind a
   * tmux command to the selection to act on what was picked.
   *
   * tmux needs a client attached to the session to draw this. With none, it
   * does nothing and reports success, so a headless run is told it worked.
   *
   * ```ts
   * await pane.findWindow("editor");
   * ```
   */
  findWindow(pattern: string): Promise<void> {
    return findWindow(runtimeForHandle(this), this.id, pattern);
  }

  /**
   * Send the configured prefix key to this pane.
   *
   * tmux needs a client attached to the session to draw this. With none, it
   * does nothing and reports success, so a headless run is told it worked.
   *
   * ```ts
   * await pane.sendPrefix();
   * ```
   */
  sendPrefix(): Promise<void> {
    return sendPrefix(runtimeForHandle(this), this.id);
  }

  /**
   * Open tmux's interactive option editor in this pane.
   *
   * The promise resolves once the mode is on screen, not once someone has
   * chosen: tmux answers this command as soon as it opens the mode. Bind a
   * tmux command to the selection to act on what was picked.
   *
   * tmux needs a client attached to the session to draw this. With none, it
   * does nothing and reports success, so a headless run is told it worked.
   *
   * ```ts
   * await pane.customizeMode();
   * ```
   */
  customizeMode(): Promise<void> {
    return customizeMode(runtimeForHandle(this), this.id);
  }

  /**
   * Run a tmux command this package does not model, addressed at this pane.
   *
   * ```ts
   * await pane.cmd("clock-mode");
   * ```
   *
   * The pane's id is sent as the target; pass `target` to address something
   * else, or `null` for a command that takes none.
   */
  cmd(
    command: string,
    args: readonly string[] = [],
    options?: CmdOptions,
  ): Promise<readonly string[]> {
    const refused =
      rejectedOptions("Pane.cmd", options, CMD_OPTIONS) ??
      rejectedStringArg("Pane.cmd", "command", command) ??
      rejectedCommandArgs("Pane.cmd", args);
    if (refused !== undefined) return refused;
    return runRawCommand(runtimeForHandle(this), this.id, command, args, options);
  }

  /**
   * Whether `other` is this same pane on this same server.
   *
   * The socket, the daemon that answered, and `%n` all have to match — a
   * restarted server issues `%0` again to an entirely different pane, so two
   * handles can agree on socket and id and still name different panes.
   * {@link sameTmuxIdAs} asks the weaker question.
   *
   * ```ts
   * pane.equals(await pane.refreshed()); // true
   * ```
   */
  equals(other: unknown): boolean {
    return liveHandlesEqual(this, other);
  }

  /**
   * Whether `other` carries the same `%n`, wherever it came from.
   *
   * ```ts
   * pane.sameTmuxIdAs(await pane.refreshed()); // true
   * ```
   */
  sameTmuxIdAs(other: Pane): boolean {
    return liveHandlesShareTmuxId(this, other);
  }

  // <libtmux-generated-fields>
  /**
   * Raw tmux values from this snapshot, keyed by format name.
   *
   * ```ts
   * pane.format.pane_id;
   * ```
   */
  declare readonly format: RowWithIdentities<
    "pane_id" | "session_id" | "window_id" | "window_index"
  >;
  /** `pane.alternateOn` reads `#{alternate_on}`. */
  declare readonly alternateOn: DecodedFormatValue<"alternate_on"> | null;
  /** `pane.alternateSavedX` reads `#{alternate_saved_x}`. */
  declare readonly alternateSavedX: DecodedFormatValue<"alternate_saved_x"> | null;
  /** `pane.alternateSavedY` reads `#{alternate_saved_y}`. */
  declare readonly alternateSavedY: DecodedFormatValue<"alternate_saved_y"> | null;
  /** `pane.bracketPasteFlag` reads `#{bracket_paste_flag}`. */
  declare readonly bracketPasteFlag: DecodedFormatValue<"bracket_paste_flag"> | null;
  /** `pane.serverConfigFiles` reads `#{config_files}`. */
  declare readonly serverConfigFiles: DecodedFormatValue<"config_files"> | null;
  /** `pane.cursorBlinking` reads `#{cursor_blinking}`. */
  declare readonly cursorBlinking: DecodedFormatValue<"cursor_blinking"> | null;
  /** `pane.cursorCharacter` reads `#{cursor_character}`. */
  declare readonly cursorCharacter: DecodedFormatValue<"cursor_character"> | null;
  /** `pane.cursorColour` reads `#{cursor_colour}`. */
  declare readonly cursorColour: DecodedFormatValue<"cursor_colour"> | null;
  /** `pane.cursorFlag` reads `#{cursor_flag}`. */
  declare readonly cursorFlag: DecodedFormatValue<"cursor_flag"> | null;
  /** `pane.cursorShape` reads `#{cursor_shape}`. */
  declare readonly cursorShape: DecodedFormatValue<"cursor_shape"> | null;
  /** `pane.cursorVeryVisible` reads `#{cursor_very_visible}`. */
  declare readonly cursorVeryVisible: DecodedFormatValue<"cursor_very_visible"> | null;
  /** `pane.cursorX` reads `#{cursor_x}`. */
  declare readonly cursorX: DecodedFormatValue<"cursor_x"> | null;
  /** `pane.cursorY` reads `#{cursor_y}`. */
  declare readonly cursorY: DecodedFormatValue<"cursor_y"> | null;
  /** `pane.historyAdded` reads `#{history_added}`. */
  declare readonly historyAdded: DecodedFormatValue<"history_added"> | null;
  /** `pane.historyAllBytes` reads `#{history_all_bytes}`. */
  declare readonly historyAllBytes: DecodedFormatValue<"history_all_bytes"> | null;
  /** `pane.historyBytes` reads `#{history_bytes}`. */
  declare readonly historyBytes: DecodedFormatValue<"history_bytes"> | null;
  /** `pane.historyCollected` reads `#{history_collected}`. */
  declare readonly historyCollected: DecodedFormatValue<"history_collected"> | null;
  /** `pane.historyGeneration` reads `#{history_generation}`. */
  declare readonly historyGeneration: DecodedFormatValue<"history_generation"> | null;
  /** `pane.historyLimit` reads `#{history_limit}`. */
  declare readonly historyLimit: DecodedFormatValue<"history_limit"> | null;
  /** `pane.historySize` reads `#{history_size}`. */
  declare readonly historySize: DecodedFormatValue<"history_size"> | null;
  /** `pane.insertFlag` reads `#{insert_flag}`. */
  declare readonly insertFlag: DecodedFormatValue<"insert_flag"> | null;
  /** `pane.keypadCursorFlag` reads `#{keypad_cursor_flag}`. */
  declare readonly keypadCursorFlag: DecodedFormatValue<"keypad_cursor_flag"> | null;
  /** `pane.keypadFlag` reads `#{keypad_flag}`. */
  declare readonly keypadFlag: DecodedFormatValue<"keypad_flag"> | null;
  /** `pane.line` reads `#{line}`. */
  declare readonly line: DecodedFormatValue<"line"> | null;
  /** `pane.mouseAllFlag` reads `#{mouse_all_flag}`. */
  declare readonly mouseAllFlag: DecodedFormatValue<"mouse_all_flag"> | null;
  /** `pane.mouseAnyFlag` reads `#{mouse_any_flag}`. */
  declare readonly mouseAnyFlag: DecodedFormatValue<"mouse_any_flag"> | null;
  /** `pane.mouseButtonFlag` reads `#{mouse_button_flag}`. */
  declare readonly mouseButtonFlag: DecodedFormatValue<"mouse_button_flag"> | null;
  /** `pane.mouseSgrFlag` reads `#{mouse_sgr_flag}`. */
  declare readonly mouseSgrFlag: DecodedFormatValue<"mouse_sgr_flag"> | null;
  /** `pane.mouseStandardFlag` reads `#{mouse_standard_flag}`. */
  declare readonly mouseStandardFlag: DecodedFormatValue<"mouse_standard_flag"> | null;
  /** `pane.serverNextSessionId` reads `#{next_session_id}`. */
  declare readonly serverNextSessionId: DecodedFormatValue<"next_session_id"> | null;
  /** `pane.originFlag` reads `#{origin_flag}`. */
  declare readonly originFlag: DecodedFormatValue<"origin_flag"> | null;
  /** `pane.active` reads `#{pane_active}`. */
  declare readonly active: DecodedFormatValue<"pane_active"> | null;
  /** `pane.atBottom` reads `#{pane_at_bottom}`. */
  declare readonly atBottom: DecodedFormatValue<"pane_at_bottom"> | null;
  /** `pane.atLeft` reads `#{pane_at_left}`. */
  declare readonly atLeft: DecodedFormatValue<"pane_at_left"> | null;
  /** `pane.atRight` reads `#{pane_at_right}`. */
  declare readonly atRight: DecodedFormatValue<"pane_at_right"> | null;
  /** `pane.atTop` reads `#{pane_at_top}`. */
  declare readonly atTop: DecodedFormatValue<"pane_at_top"> | null;
  /** `pane.bg` reads `#{pane_bg}`. */
  declare readonly bg: DecodedFormatValue<"pane_bg"> | null;
  /** `pane.bottom` reads `#{pane_bottom}`. */
  declare readonly bottom: DecodedFormatValue<"pane_bottom"> | null;
  /** `pane.currentCommand` reads `#{pane_current_command}`. */
  declare readonly currentCommand: DecodedFormatValue<"pane_current_command"> | null;
  /** `pane.currentPath` reads `#{pane_current_path}`. */
  declare readonly currentPath: DecodedFormatValue<"pane_current_path"> | null;
  /** `pane.dead` reads `#{pane_dead}`. */
  declare readonly dead: DecodedFormatValue<"pane_dead"> | null;
  /** `pane.deadSignal` reads `#{pane_dead_signal}`. */
  declare readonly deadSignal: DecodedFormatValue<"pane_dead_signal"> | null;
  /** `pane.deadStatus` reads `#{pane_dead_status}`. */
  declare readonly deadStatus: DecodedFormatValue<"pane_dead_status"> | null;
  /** `pane.deadTime` reads `#{pane_dead_time}`. */
  declare readonly deadTime: DecodedFormatValue<"pane_dead_time"> | null;
  /** `pane.fg` reads `#{pane_fg}`. */
  declare readonly fg: DecodedFormatValue<"pane_fg"> | null;
  /** `pane.flags` reads `#{pane_flags}`. */
  declare readonly flags: DecodedFormatValue<"pane_flags"> | null;
  /** `pane.floatingFlag` reads `#{pane_floating_flag}`. */
  declare readonly floatingFlag: DecodedFormatValue<"pane_floating_flag"> | null;
  /** `pane.paneFormat` reads `#{pane_format}`. */
  declare readonly paneFormat: DecodedFormatValue<"pane_format"> | null;
  /** `pane.height` reads `#{pane_height}`. */
  declare readonly height: DecodedFormatValue<"pane_height"> | null;
  /** `pane.id` reads `#{pane_id}`. */
  declare readonly id: DecodedFormatValue<"pane_id">;
  /** `pane.inMode` reads `#{pane_in_mode}`. */
  declare readonly inMode: DecodedFormatValue<"pane_in_mode"> | null;
  /** `pane.index` reads `#{pane_index}`. */
  declare readonly index: DecodedFormatValue<"pane_index"> | null;
  /** `pane.inputOff` reads `#{pane_input_off}`. */
  declare readonly inputOff: DecodedFormatValue<"pane_input_off"> | null;
  /** `pane.keyMode` reads `#{pane_key_mode}`. */
  declare readonly keyMode: DecodedFormatValue<"pane_key_mode"> | null;
  /** `pane.last` reads `#{pane_last}`. */
  declare readonly last: DecodedFormatValue<"pane_last"> | null;
  /** `pane.lastOutputTime` reads `#{pane_last_output_time}`. */
  declare readonly lastOutputTime: DecodedFormatValue<"pane_last_output_time"> | null;
  /** `pane.left` reads `#{pane_left}`. */
  declare readonly left: DecodedFormatValue<"pane_left"> | null;
  /** `pane.marked` reads `#{pane_marked}`. */
  declare readonly marked: DecodedFormatValue<"pane_marked"> | null;
  /** `pane.markedSet` reads `#{pane_marked_set}`. */
  declare readonly markedSet: DecodedFormatValue<"pane_marked_set"> | null;
  /** `pane.modalFlag` reads `#{pane_modal_flag}`. */
  declare readonly modalFlag: DecodedFormatValue<"pane_modal_flag"> | null;
  /** `pane.mode` reads `#{pane_mode}`. */
  declare readonly mode: DecodedFormatValue<"pane_mode"> | null;
  /** `pane.outputGeneration` reads `#{pane_output_generation}`. */
  declare readonly outputGeneration: DecodedFormatValue<"pane_output_generation"> | null;
  /** `pane.path` reads `#{pane_path}`. */
  declare readonly path: DecodedFormatValue<"pane_path"> | null;
  /** `pane.pbProgress` reads `#{pane_pb_progress}`. */
  declare readonly pbProgress: DecodedFormatValue<"pane_pb_progress"> | null;
  /** `pane.pbState` reads `#{pane_pb_state}`. */
  declare readonly pbState: DecodedFormatValue<"pane_pb_state"> | null;
  /** `pane.panePid` reads `#{pane_pid}`. */
  declare readonly panePid: DecodedFormatValue<"pane_pid"> | null;
  /** `pane.pipe` reads `#{pane_pipe}`. */
  declare readonly pipe: DecodedFormatValue<"pane_pipe"> | null;
  /** `pane.pipePid` reads `#{pane_pipe_pid}`. */
  declare readonly pipePid: DecodedFormatValue<"pane_pipe_pid"> | null;
  /** `pane.right` reads `#{pane_right}`. */
  declare readonly right: DecodedFormatValue<"pane_right"> | null;
  /** `pane.searchString` reads `#{pane_search_string}`. */
  declare readonly searchString: DecodedFormatValue<"pane_search_string"> | null;
  /** `pane.startCommand` reads `#{pane_start_command}`. */
  declare readonly startCommand: DecodedFormatValue<"pane_start_command"> | null;
  /** `pane.startPath` reads `#{pane_start_path}`. */
  declare readonly startPath: DecodedFormatValue<"pane_start_path"> | null;
  /** `pane.synchronized` reads `#{pane_synchronized}`. */
  declare readonly synchronized: DecodedFormatValue<"pane_synchronized"> | null;
  /** `pane.tabs` reads `#{pane_tabs}`. */
  declare readonly tabs: DecodedFormatValue<"pane_tabs"> | null;
  /** `pane.title` reads `#{pane_title}`. */
  declare readonly title: DecodedFormatValue<"pane_title"> | null;
  /** `pane.top` reads `#{pane_top}`. */
  declare readonly top: DecodedFormatValue<"pane_top"> | null;
  /** `pane.tty` reads `#{pane_tty}`. */
  declare readonly tty: DecodedFormatValue<"pane_tty"> | null;
  /** `pane.unseenChanges` reads `#{pane_unseen_changes}`. */
  declare readonly unseenChanges: DecodedFormatValue<"pane_unseen_changes"> | null;
  /** `pane.width` reads `#{pane_width}`. */
  declare readonly width: DecodedFormatValue<"pane_width"> | null;
  /** `pane.x` reads `#{pane_x}`. */
  declare readonly x: DecodedFormatValue<"pane_x"> | null;
  /** `pane.y` reads `#{pane_y}`. */
  declare readonly y: DecodedFormatValue<"pane_y"> | null;
  /** `pane.z` reads `#{pane_z}`. */
  declare readonly z: DecodedFormatValue<"pane_z"> | null;
  /** `pane.zoomedFlag` reads `#{pane_zoomed_flag}`. */
  declare readonly zoomedFlag: DecodedFormatValue<"pane_zoomed_flag"> | null;
  /** `pane.serverPid` reads `#{pid}`. */
  declare readonly serverPid: DecodedFormatValue<"pid"> | null;
  /** `pane.scrollRegionLower` reads `#{scroll_region_lower}`. */
  declare readonly scrollRegionLower: DecodedFormatValue<"scroll_region_lower"> | null;
  /** `pane.scrollRegionUpper` reads `#{scroll_region_upper}`. */
  declare readonly scrollRegionUpper: DecodedFormatValue<"scroll_region_upper"> | null;
  /** `pane.serverSocketPath` reads `#{socket_path}`. */
  declare readonly serverSocketPath: DecodedFormatValue<"socket_path"> | null;
  /** `pane.serverStartTime` reads `#{start_time}`. */
  declare readonly serverStartTime: DecodedFormatValue<"start_time"> | null;
  /** `pane.synchronizedOutputFlag` reads `#{synchronized_output_flag}`. */
  declare readonly synchronizedOutputFlag: DecodedFormatValue<"synchronized_output_flag"> | null;
  /** `pane.serverUid` reads `#{uid}`. */
  declare readonly serverUid: DecodedFormatValue<"uid"> | null;
  /** `pane.serverUser` reads `#{user}`. */
  declare readonly serverUser: DecodedFormatValue<"user"> | null;
  /** `pane.serverVersion` reads `#{version}`. */
  declare readonly serverVersion: DecodedFormatValue<"version"> | null;
  /** `pane.wrapFlag` reads `#{wrap_flag}`. */
  declare readonly wrapFlag: DecodedFormatValue<"wrap_flag"> | null;
  // </libtmux-generated-fields>
}

installLiveHandlePrototype(Pane.prototype, PANE_ALIASES);

/**
 * Return the first matching pane and an outcome for every input slot.
 *
 * The first successful observation ends the group's owned reads. A failed pane
 * leaves the others eligible, and duplicate panes retain distinct positions.
 * @throws TypeError if a timeout or concurrency value is outside the accepted range.
 *
 * ```ts
 * import { waitForAnyPaneText } from "libtmux";
 *
 * const command = "printf 'ready\\n'; sleep 30";
 * const ready = await server.newSession({ shellCommand: command });
 * const result = await waitForAnyPaneText(ready.panes.toArray(), "ready");
 * if (result.outcome === "matched") result.match.observation; // "ready"
 * ```
 */
export function waitForAnyPaneText(
  panes: readonly Pane[],
  pattern: string | RegExp,
  options: PaneTextGroupOptions = {},
): Promise<AnyPaneTextResult> {
  const refused = rejectedOptions("waitForAnyPaneText", options, PANE_TEXT_GROUP_OPTIONS);
  if (refused !== undefined) return refused;
  return waitForPaneTextGroup(panes, pattern, options, true).then(({ match, outcome, outcomes }) =>
    match === undefined ? { outcome, outcomes } : { match, outcome: "matched", outcomes },
  );
}

/**
 * Observe matching text in each pane and return every slot in input order.
 *
 * A missing pane retains its typed error. Expiry can return earlier matches,
 * failures, and unfinished reads together. Captures are independent samples of
 * each rendered screen.
 * @throws TypeError if a timeout or concurrency value is outside the accepted range.
 *
 * ```ts
 * import { waitForAllPaneText } from "libtmux";
 *
 * const command = "printf 'ready\\n'; sleep 30";
 * const work = await server.newSession({ shellCommand: command });
 * const result = await waitForAllPaneText(work.panes.toArray(), "ready");
 * result.outcomes[0]?.status; // "complete"
 * ```
 */
export function waitForAllPaneText(
  panes: readonly Pane[],
  pattern: string | RegExp,
  options: PaneTextGroupOptions = {},
): Promise<AllPaneTextResult> {
  const refused = rejectedOptions("waitForAllPaneText", options, PANE_TEXT_GROUP_OPTIONS);
  if (refused !== undefined) return refused;
  return waitForPaneTextGroup(panes, pattern, options, false);
}
