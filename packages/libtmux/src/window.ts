import { WINDOW_ALIASES } from "./_generated/field_aliases.js";
import { setHook, showHooks, unsetHook } from "./_internal/operations/hooks.js";
import { killTarget, splitWindow } from "./_internal/operations/mutations.js";
import {
  setOption,
  showOptions,
  showResolvedOptions,
  unsetOption,
} from "./_internal/operations/options.js";
import { bindPlan } from "./_internal/operations/plan_origin.js";
import {
  planKill,
  planRemoveWindowPlacement,
  planSplitWindow,
  refuseStdin,
  type Placement,
} from "./_internal/operations/plans.js";
import { runRawCommand } from "./_internal/operations/raw.js";
import { refreshedHandle } from "./_internal/operations/refreshed.js";
import {
  linkedSessionsOfWindow,
  panesOfPlacement,
  sessionOf,
} from "./_internal/operations/relations.js";
import { respawnWindow } from "./_internal/operations/shell.js";
import {
  linkWindow,
  cycleLayout,
  moveWindow,
  renameWindow,
  resizeWindow,
  removeWindowPlacement,
  rotateWindow,
  selectLayout,
  selectPlacement,
  unzoomTarget,
  swapWindows,
  unlinkWindow,
} from "./_internal/operations/topology.js";
import {
  checkOptions,
  rejectedCommandArgs,
  rejectedOptions,
  rejectedStringArg,
  CMD_OPTIONS,
  COMMAND_OPTIONS,
  MOVE_WINDOW_OPTIONS,
  RESIZE_WINDOW_OPTIONS,
  RESPAWN_OPTIONS,
  SET_HOOK_OPTIONS,
  SET_OPTION_OPTIONS,
  SNAPSHOT_OPTIONS,
  SPLIT_OPTIONS,
} from "./_internal/option_shapes.js";
import {
  installLiveHandlePrototype,
  liveHandlesEqual,
  liveHandlesShareTmuxId,
  originForHandle,
  originGraphForHandle,
  requireSameServer,
  runtimeForHandle,
  targetOf,
} from "./_internal/runtime/live_handle.js";
import type { TmuxOptionInput, TmuxOptionMap } from "./capabilities.js";
import type { CommandOptions } from "./common.js";
import type { DecodedFormatValue, RowWithIdentities } from "./field_types.js";
import type { Pane } from "./pane.js";
import type { Selection } from "./selection.js";
import type { Server } from "./server.js";
import type { Session } from "./session.js";
import type {
  CmdOptions,
  MoveWindowOptions,
  PlanOptions,
  PlannedOperation,
  ResizeWindowOptions,
  RespawnOptions,
  SetHookOptions,
  SetOptionOptions,
  SnapshotOptions,
  SplitOptions,
  HookBindingName,
  HookName,
} from "./types.js";

/** Resolve a destination session to its id, refusing one on another server. */
function destinationFor(
  self: Window,
  options: MoveWindowOptions,
  operation: string,
): MoveWindowOptions {
  if (options.session === undefined || typeof options.session === "string") return options;
  return { ...options, session: targetOf(self, options.session, operation) };
}

/** What {@link Window.plan} offers, one entry per mutation it can describe. */
export interface WindowPlans {
  readonly kill: () => PlannedOperation<void>;
  readonly removePlacement: () => PlannedOperation<void>;
  /**
   * @throws TypeError when `options` combines `direction` with `vertical`, or
   * carries `stdin`, which a plan cannot feed.
   */
  readonly split: (options?: PlanOptions<SplitOptions>) => PlannedOperation<Pane>;
}

/**
 * Fill in the destination session the caller left out.
 *
 * tmux reads a destination of `:3` as index 3 of the *current* session, which
 * is whichever one it happens to consider current — not this window's. Naming
 * the window's own is what makes "the window stays in its own session when
 * omitted" true, and it is the only reading under which omitting the session is
 * a smaller request rather than a different one.
 */
function inThisSession(window: Window, options: MoveWindowOptions): MoveWindowOptions {
  return { ...options, session: options.session ?? window.format.session_id };
}

/**
 * This placement, as tmux addresses one.
 *
 * A window linked into two sessions is one window with two placements sharing
 * an id, and a bare `@id` leaves tmux to choose between them — which it does
 * consistently, and consistently without regard for which placement the handle
 * came from. Qualifying with the session is what makes an operation act on the
 * placement it was reached through.
 *
 * Only the operations that address a placement take this. `kill`, `rename`,
 * `selectLayout` and `resize` act on the window itself, wherever it is linked,
 * and naming a session there would suggest a choice that does not exist.
 */
function placementOf(window: Window): Placement {
  return {
    daemon: originForHandle(window).daemon,
    target: `${window.format.session_id}:${window.format.window_index}`,
    windowId: window.id,
  };
}

/**
 * A window at one placement in a session.
 *
 * A linked window can appear in several sessions. {@link Window.session}
 * identifies the session that supplied this handle. {@link Window.linkedSessions}
 * lists every session that showed the window when the snapshot was taken.
 * All placements of the same window share its panes.
 *
 * {@link Window.refreshed} looks up this placement again. If it moved,
 * use {@link Server.windows} to find its new location.
 */
export class Window {
  declare private readonly windowBrand: undefined;
  /**
   * The server this handle addresses.
   *
   * ```ts
   * window.server.socketPath;
   * ```
   */
  declare readonly server: Server;
  /** Render the handle for logs and error messages. */
  declare toString: () => string;

  private constructor() {
    throw new Error("Window cannot be constructed directly");
  }

  /**
   * Panes of this window placement; a linked window keeps each set apart.
   *
   * ```ts
   * window.panes.count();
   * window.panes.at(0)?.id;
   * ```
   */
  get panes(): Selection<Pane> {
    return panesOfPlacement(originGraphForHandle(this), this);
  }

  /**
   * The session this placement belongs to.
   *
   * ```ts
   * window.session?.name;
   * ```
   */
  get session(): Session | undefined {
    return sessionOf(originGraphForHandle(this), this.format.session_id);
  }

  /**
   * The pane tmux marks active in this window.
   *
   * `pane_active` is scoped to a window, so filtering a session's panes on it
   * yields one per window rather than one overall. Reaching the active pane
   * through the window it belongs to is what makes the answer singular.
   *
   * ```ts
   * await window.activePane?.sendKeys("echo hello");
   * ```
   */
  get activePane(): Pane | undefined {
    return this.panes.where({ active: "1" }).first();
  }

  /**
   * Every session this window is linked into.
   *
   * ```ts
   * window.linkedSessions.map((entry) => entry.name);
   * ```
   */
  get linkedSessions(): Selection<Session> {
    return linkedSessionsOfWindow(originGraphForHandle(this), this.id);
  }

  /**
   * Read hooks set on this window itself.
   *
   * ```ts
   * const hooks = await window.showHooks();
   * hooks.get("window-renamed")?.[0];
   * ```
   */
  showHooks(): Promise<ReadonlyMap<HookName<"window">, readonly string[]>> {
    return showHooks(runtimeForHandle(this), "window", this.id);
  }

  /**
   * Bind a tmux command to a window-scoped hook.
   *
   * ```ts
   * await window.setHook("window-renamed", "display-message 'renamed'");
   * ```
   */
  setHook(
    name: HookBindingName<"window">,
    command: string,
    options?: SetHookOptions,
  ): Promise<void> {
    const refused = rejectedOptions("Window.setHook", options, SET_HOOK_OPTIONS);
    if (refused !== undefined) return refused;
    return setHook(runtimeForHandle(this), "window", this.id, name, command, options);
  }

  /**
   * Remove every command bound to a window-scoped hook.
   *
   * ```ts
   * await window.unsetHook("window-renamed");
   * ```
   */
  unsetHook(name: HookBindingName<"window">): Promise<void> {
    return unsetHook(runtimeForHandle(this), "window", this.id, name);
  }

  /**
   * Every option set on this window itself, not the ones it inherits.
   *
   * A fresh window usually has none, so an empty map here means nothing was
   * set on this window — not that the option has no value. `showResolvedOptions`
   * answers what actually governs it.
   *
   * ```ts
   * const options = await window.showOptions();
   * options.get("automatic-rename");
   * ```
   */
  showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"window">> {
    const refused = rejectedOptions("Window.showOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showOptions(runtimeForHandle(this), "window", this.id, options);
  }

  /**
   * The option values that govern this window, own and inherited together.
   *
   * `showOptions` reports only what was set here, which for a fresh window is
   * often nothing. This resolves what it inherits as well, so an option has an
   * answer wherever it was actually set.
   *
   * ```ts
   * (await window.showResolvedOptions()).get("main-pane-width");
   * ```
   */
  showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"window">> {
    const refused = rejectedOptions("Window.showResolvedOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showResolvedOptions(runtimeForHandle(this), "window", this.id, options);
  }

  /**
   * Set an option on this window.
   *
   * ```ts
   * await window.setOption("automatic-rename", "off");
   * ```
   */
  setOption(
    name: TmuxOptionInput<"window">,
    value: string,
    options?: SetOptionOptions,
  ): Promise<void> {
    const refused =
      rejectedOptions("Window.setOption", options, SET_OPTION_OPTIONS) ??
      rejectedStringArg("Window.setOption", "name", name) ??
      rejectedStringArg("Window.setOption", "value", value);
    if (refused !== undefined) return refused;
    return setOption(runtimeForHandle(this), "window", this.id, name, value, options);
  }

  /**
   * Remove an option from this window.
   *
   * ```ts
   * await window.unsetOption("automatic-rename");
   * ```
   */
  unsetOption(name: TmuxOptionInput<"window">): Promise<void> {
    const refused = rejectedStringArg("Window.unsetOption", "name", name);
    if (refused !== undefined) return refused;
    return unsetOption(runtimeForHandle(this), "window", this.id, name);
  }

  /**
   * Split this window and resolve the created pane.
   *
   * ```ts
   * import { PaneDirection } from "libtmux";
   * const created = await window.split({ direction: PaneDirection.Below });
   * created.id;
   * ```
   *
   * @throws TypeError when `options` combines `direction` with `vertical`.
   */
  split(options?: SplitOptions): Promise<Pane> {
    const refused = rejectedOptions("Window.split", options, SPLIT_OPTIONS);
    if (refused !== undefined) return refused;
    return splitWindow(this.server, runtimeForHandle(this), this, options);
  }

  /**
   * The same mutations, described instead of run.
   *
   * Takes what the direct calls take and resolves to what they resolve to,
   * for {@link Server.batch} to share one final snapshot.
   *
   * ```ts
   * const [created] = await server.batch([window.plan.split({})]);
   * created.id;
   * ```
   */
  get plan(): WindowPlans {
    return {
      kill: () => bindPlan(this, planKill("kill-window", this.id)),
      removePlacement: () => bindPlan(this, planRemoveWindowPlacement(placementOf(this))),
      split: (options?: PlanOptions<SplitOptions>) => {
        refuseStdin(options, "window.plan.split");
        checkOptions("window.plan.split", options, SPLIT_OPTIONS);
        return bindPlan(this, planSplitWindow(this, options));
      },
    };
  }

  /**
   * Apply this window's next layout preset.
   *
   * tmux cycles a fixed list — even-horizontal, even-vertical, main-horizontal,
   * main-vertical, tiled — rearranging the panes already there.
   *
   * ```ts
   * await window.nextLayout();
   * ```
   */
  nextLayout(): Promise<void> {
    return cycleLayout(runtimeForHandle(this), this.id, "next");
  }

  /**
   * Apply this window's previous layout preset.
   *
   * ```ts
   * await window.previousLayout();
   * ```
   */
  previousLayout(): Promise<void> {
    return cycleLayout(runtimeForHandle(this), this.id, "previous");
  }

  /**
   * Rotate the panes within this window.
   *
   * The layout stays put and the panes move through it, so this reorders what
   * occupies each position rather than trading two panes.
   *
   * ```ts
   * await window.rotate("forward");
   * ```
   */
  rotate(direction: "forward" | "backward" = "forward"): Promise<void> {
    return rotateWindow(runtimeForHandle(this), this.id, direction);
  }

  /**
   * Resize this window, by a direction, to a size, or to what its clients allow.
   *
   * tmux sets the window's local `window-size` to `manual`. Call
   * `window.unsetOption("window-size")` to resume its inherited sizing policy.
   *
   * ```ts
   * await window.resize({ height: 30, width: 100 });
   * ```
   */
  resize(options: ResizeWindowOptions): Promise<void> {
    const refused = rejectedOptions("Window.resize", options, RESIZE_WINDOW_OPTIONS);
    if (refused !== undefined) return refused;
    return resizeWindow(runtimeForHandle(this), this.id, options);
  }

  /**
   * Restart the command running in this window's active pane.
   *
   * tmux refuses a window that is still running something unless `kill` says
   * to replace it.
   *
   * ```ts
   * await window.respawn("sh", { kill: true });
   * ```
   */
  respawn(command?: string, options?: RespawnOptions): Promise<void> {
    const refused = rejectedOptions("Window.respawn", options, RESPAWN_OPTIONS);
    if (refused !== undefined) return refused;
    return respawnWindow(runtimeForHandle(this), this.id, command, options);
  }

  /**
   * Restore this window's layout, whichever of its panes was zoomed.
   *
   * Idempotent and one tmux command, for the reason {@link Pane.zoom} gives.
   * Zooming is reached from the pane that should fill the window; unzooming
   * has no such choice to make, so it is here as well.
   *
   * ```ts
   * await window.unzoom();
   * ```
   */
  unzoom(options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Window.unzoom", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return unzoomTarget(runtimeForHandle(this), this.id, options);
  }

  /**
   * Destroy this window, unlinking it from every session it is in.
   *
   * ```ts
   * await window.kill();
   * ```
   */
  kill(): Promise<void> {
    return killTarget(runtimeForHandle(this), "kill-window", this.id);
  }

  /**
   * Give this window a literal name. A `#` stays part of the name.
   *
   * ```ts
   * await window.rename("editor");
   * ```
   *
   * Refuses a name the supported servers would not store identically.
   * An abort can stop the wait after tmux has renamed the window.
   */
  rename(name: string, options?: CommandOptions): Promise<void> {
    const refused =
      rejectedOptions("Window.rename", options, COMMAND_OPTIONS) ??
      rejectedStringArg("Window.rename", "name", name);
    if (refused !== undefined) return refused;
    return renameWindow(runtimeForHandle(this), this.id, name, options);
  }

  /**
   * Move this window to another session or index without selecting it.
   *
   * Moves this placement. Sessions that are grouped share one window list, so
   * moving a window they share moves it in all of them; sessions that merely
   * link the same window keep their own lists, and only this one moves.
   *
   * ```ts
   * await window.move({ index: 3 });
   * ```
   */
  move(options: MoveWindowOptions = {}): Promise<void> {
    const refused = rejectedOptions("Window.move", options, MOVE_WINDOW_OPTIONS);
    if (refused !== undefined) return refused;
    options = destinationFor(this, options, "move");
    return moveWindow(runtimeForHandle(this), placementOf(this), inThisSession(this, options));
  }

  /**
   * Link this window into another session, giving it a second placement.
   *
   * ```ts
   * await window.link({ session: "other" });
   * ```
   */
  link(options: MoveWindowOptions): Promise<void> {
    const refused = rejectedOptions("Window.link", options, MOVE_WINDOW_OPTIONS);
    if (refused !== undefined) return refused;
    options = destinationFor(this, options, "link");
    return linkWindow(runtimeForHandle(this), this.id, inThisSession(this, options));
  }

  /**
   * Remove this placement, leaving the window's other placements intact.
   *
   * For a window linked into several sessions. A window shared because its
   * sessions are grouped is not linked, and tmux refuses with "window only
   * linked to one session" — a group member leaves by being killed, not by
   * unlinking.
   *
   * ```ts
   * const destination = await server.newSession({ name: "unlink-example" });
   * await window.link({ session: destination.id });
   * const placement = (await server.snapshot()).windows.one({
   *   id: window.id,
   *   session: { is: { id: destination.id } },
   * });
   * await placement.unlink();
   * ```
   */
  unlink(): Promise<void> {
    return unlinkWindow(runtimeForHandle(this), placementOf(this));
  }

  /**
   * Remove this placement, destroying an unshared window but refusing a group.
   *
   * ```ts
   * await window.removePlacement();
   * ```
   */
  removePlacement(): Promise<void> {
    return removeWindowPlacement(runtimeForHandle(this), placementOf(this));
  }

  /**
   * Exchange positions with another window.
   *
   * ```ts
   * await window.swapWith(other);
   * ```
   */
  swapWith(other: Window): Promise<void> {
    requireSameServer(this, other, "swapWith");
    return swapWindows(runtimeForHandle(this), placementOf(this), placementOf(other));
  }

  /**
   * Apply a named or custom layout.
   *
   * Names accept unique abbreviations. Checksums and tree structure are checked
   * before dispatch; tmux remains responsible for geometry and pruning.
   * This API limits custom layouts to 8192 characters and 256 nested groups.
   *
   * @throws TypeError when the layout name or serialized tree is invalid.
   *
   * ```ts
   * await window.selectLayout("even-horizontal");
   * ```
   *
   * A `signal` covers both the capability check and the command.
   *
   * Applying any layout while a pane is zoomed unzooms the window first —
   * tmux's own behavior, not this method's.
   *
   * A `window_layout` saved earlier and passed back here is not guaranteed
   * to put every pane back where it was. The classic layout string restores
   * the arrangement's shape but can rotate which pane lands in which
   * position. A JSON layout needs tmux 3.8 and restores exactly, provided the
   * reader receives JSON (see {@link Server.connect}).
   *
   * Only a preset name, a layout string that parses here, or JSON on tmux
   * 3.8+ is accepted: anything else is refused rather than sent, because two
   * ranges of tmux exit on a layout they cannot read and take every session
   * on the socket with them. tmux 3.3 and 3.3a die on a value with no
   * readable checksum, and 3.7 through 3.7d on one whose checksum is correct
   * and whose cells are not — so the checksum alone is not evidence, and the
   * layout is parsed in full before dispatch.
   *
   * @throws TypeError when `layout` is ambiguous, or is neither a preset nor
   * a layout string this package can parse.
   * @throws VersionTooLowError when `layout` names a mirrored preset or JSON
   * layout the running tmux is too old to apply.
   */
  selectLayout(layout: string, options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Window.selectLayout", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return selectLayout(runtimeForHandle(this), this.id, layout, options);
  }

  /**
   * Make this window active in its session.
   *
   * An abort can stop waiting after tmux has selected the window.
   *
   * ```ts
   * await window.select();
   * ```
   */
  select(options?: CommandOptions): Promise<void> {
    const refused = rejectedOptions("Window.select", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return selectPlacement(runtimeForHandle(this), placementOf(this), options);
  }

  /**
   * This window placement, read again at a new instant.
   *
   * The placement is kept, not just the window: a window linked into a session
   * at two indexes has two placements, and this one stays the one it was.
   * Refusing rather than silently retargeting is why the index is part of what
   * is matched. Pass `signal` to cancel the read.
   *
   * ```ts
   * const later = await window.refreshed();
   * later.panes.count();
   * ```
   */
  refreshed(options: SnapshotOptions = {}): Promise<Window> {
    const refused = rejectedOptions("Window.refreshed", options, SNAPSHOT_OPTIONS);
    if (refused !== undefined) return refused;
    return refreshedHandle(this, runtimeForHandle(this), options.signal);
  }

  /**
   * Run a tmux command this package does not model, addressed at this window.
   *
   * ```ts
   * await window.cmd("rotate-window");
   * ```
   *
   * The window's id is sent as the target; pass `target` to address something
   * else, or `null` for a command that takes none — `display-panes` takes a
   * client, so it wants `{ target: null }` and not this window's `@n`.
   */
  cmd(
    command: string,
    args: readonly string[] = [],
    options?: CmdOptions,
  ): Promise<readonly string[]> {
    const refused =
      rejectedOptions("Window.cmd", options, CMD_OPTIONS) ??
      rejectedStringArg("Window.cmd", "command", command) ??
      rejectedCommandArgs("Window.cmd", args);
    if (refused !== undefined) return refused;
    return runRawCommand(runtimeForHandle(this), this.id, command, args, options);
  }

  /**
   * Whether `other` is this same window on this same server.
   *
   * The socket, the daemon that answered, and `@n` all have to match: tmux ids
   * are unique only within one running daemon, and a restart reissues them. Two
   * placements of one linked window are the same window, so this is true for
   * both. {@link sameTmuxIdAs} asks the weaker question.
   *
   * ```ts
   * window.equals(await window.refreshed()); // true
   * ```
   */
  equals(other: unknown): boolean {
    return liveHandlesEqual(this, other);
  }

  /**
   * Whether `other` carries the same `@n`, wherever it came from.
   *
   * ```ts
   * window.sameTmuxIdAs(other);
   * ```
   */
  sameTmuxIdAs(other: Window): boolean {
    return liveHandlesShareTmuxId(this, other);
  }

  // <libtmux-generated-fields>
  /**
   * Raw tmux values from this snapshot, keyed by format name.
   *
   * ```ts
   * window.format.session_id;
   * ```
   */
  declare readonly format: RowWithIdentities<"session_id" | "window_id" | "window_index">;
  /** `window.serverConfigFiles` reads `#{config_files}`. */
  declare readonly serverConfigFiles: DecodedFormatValue<"config_files"> | null;
  /** `window.line` reads `#{line}`. */
  declare readonly line: DecodedFormatValue<"line"> | null;
  /** `window.serverNextSessionId` reads `#{next_session_id}`. */
  declare readonly serverNextSessionId: DecodedFormatValue<"next_session_id"> | null;
  /** `window.serverPid` reads `#{pid}`. */
  declare readonly serverPid: DecodedFormatValue<"pid"> | null;
  /** `window.serverSocketPath` reads `#{socket_path}`. */
  declare readonly serverSocketPath: DecodedFormatValue<"socket_path"> | null;
  /** `window.serverStartTime` reads `#{start_time}`. */
  declare readonly serverStartTime: DecodedFormatValue<"start_time"> | null;
  /** `window.serverUid` reads `#{uid}`. */
  declare readonly serverUid: DecodedFormatValue<"uid"> | null;
  /** `window.serverUser` reads `#{user}`. */
  declare readonly serverUser: DecodedFormatValue<"user"> | null;
  /** `window.serverVersion` reads `#{version}`. */
  declare readonly serverVersion: DecodedFormatValue<"version"> | null;
  /** `window.active` reads `#{window_active}`. */
  declare readonly active: DecodedFormatValue<"window_active"> | null;
  /** `window.activeClients` reads `#{window_active_clients}`. */
  declare readonly activeClients: DecodedFormatValue<"window_active_clients"> | null;
  /** `window.activeClientsList` reads `#{window_active_clients_list}`. */
  declare readonly activeClientsList: DecodedFormatValue<"window_active_clients_list"> | null;
  /** `window.activeSessions` reads `#{window_active_sessions}`. */
  declare readonly activeSessions: DecodedFormatValue<"window_active_sessions"> | null;
  /** `window.activeSessionsList` reads `#{window_active_sessions_list}`. */
  declare readonly activeSessionsList: DecodedFormatValue<"window_active_sessions_list"> | null;
  /** `window.activity` reads `#{window_activity}`. */
  declare readonly activity: DecodedFormatValue<"window_activity"> | null;
  /** `window.activityFlag` reads `#{window_activity_flag}`. */
  declare readonly activityFlag: DecodedFormatValue<"window_activity_flag"> | null;
  /** `window.bellFlag` reads `#{window_bell_flag}`. */
  declare readonly bellFlag: DecodedFormatValue<"window_bell_flag"> | null;
  /** `window.bigger` reads `#{window_bigger}`. */
  declare readonly bigger: DecodedFormatValue<"window_bigger"> | null;
  /** `window.cellHeight` reads `#{window_cell_height}`. */
  declare readonly cellHeight: DecodedFormatValue<"window_cell_height"> | null;
  /** `window.cellWidth` reads `#{window_cell_width}`. */
  declare readonly cellWidth: DecodedFormatValue<"window_cell_width"> | null;
  /** `window.endFlag` reads `#{window_end_flag}`. */
  declare readonly endFlag: DecodedFormatValue<"window_end_flag"> | null;
  /** `window.flags` reads `#{window_flags}`. */
  declare readonly flags: DecodedFormatValue<"window_flags"> | null;
  /** `window.windowFormat` reads `#{window_format}`. */
  declare readonly windowFormat: DecodedFormatValue<"window_format"> | null;
  /** `window.height` reads `#{window_height}`. */
  declare readonly height: DecodedFormatValue<"window_height"> | null;
  /** `window.id` reads `#{window_id}`. */
  declare readonly id: DecodedFormatValue<"window_id">;
  /** `window.index` reads `#{window_index}`. */
  declare readonly index: DecodedFormatValue<"window_index">;
  /** `window.lastFlag` reads `#{window_last_flag}`. */
  declare readonly lastFlag: DecodedFormatValue<"window_last_flag"> | null;
  /** `window.layout` reads `#{window_layout}`. */
  declare readonly layout: DecodedFormatValue<"window_layout"> | null;
  /** `window.linked` reads `#{window_linked}`. */
  declare readonly linked: DecodedFormatValue<"window_linked"> | null;
  /** `window.windowLinkedSessions` reads `#{window_linked_sessions}`. */
  declare readonly windowLinkedSessions: DecodedFormatValue<"window_linked_sessions"> | null;
  /** `window.linkedSessionsList` reads `#{window_linked_sessions_list}`. */
  declare readonly linkedSessionsList: DecodedFormatValue<"window_linked_sessions_list"> | null;
  /** `window.markedFlag` reads `#{window_marked_flag}`. */
  declare readonly markedFlag: DecodedFormatValue<"window_marked_flag"> | null;
  /** `window.modalPane` reads `#{window_modal_pane}`. */
  declare readonly modalPane: DecodedFormatValue<"window_modal_pane"> | null;
  /** `window.name` reads `#{window_name}`. */
  declare readonly name: DecodedFormatValue<"window_name"> | null;
  /** `window.offsetX` reads `#{window_offset_x}`. */
  declare readonly offsetX: DecodedFormatValue<"window_offset_x"> | null;
  /** `window.offsetY` reads `#{window_offset_y}`. */
  declare readonly offsetY: DecodedFormatValue<"window_offset_y"> | null;
  /** `window.windowPanes` reads `#{window_panes}`. */
  declare readonly windowPanes: DecodedFormatValue<"window_panes"> | null;
  /** `window.rawFlags` reads `#{window_raw_flags}`. */
  declare readonly rawFlags: DecodedFormatValue<"window_raw_flags"> | null;
  /** `window.silenceFlag` reads `#{window_silence_flag}`. */
  declare readonly silenceFlag: DecodedFormatValue<"window_silence_flag"> | null;
  /** `window.stackIndex` reads `#{window_stack_index}`. */
  declare readonly stackIndex: DecodedFormatValue<"window_stack_index"> | null;
  /** `window.startFlag` reads `#{window_start_flag}`. */
  declare readonly startFlag: DecodedFormatValue<"window_start_flag"> | null;
  /** `window.visibleLayout` reads `#{window_visible_layout}`. */
  declare readonly visibleLayout: DecodedFormatValue<"window_visible_layout"> | null;
  /** `window.width` reads `#{window_width}`. */
  declare readonly width: DecodedFormatValue<"window_width"> | null;
  /** `window.zoomedFlag` reads `#{window_zoomed_flag}`. */
  declare readonly zoomedFlag: DecodedFormatValue<"window_zoomed_flag"> | null;
  // </libtmux-generated-fields>
}

installLiveHandlePrototype(Window.prototype, WINDOW_ALIASES);
