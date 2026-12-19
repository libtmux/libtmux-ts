import { SESSION_ALIASES } from "./_generated/field_aliases.js";
import { readTmuxEnvironment } from "./_internal/operations/env.js";
import {
  getEnvironment,
  removeEnvironment,
  setEnvironment,
  showEnvironment,
  unsetEnvironment,
} from "./_internal/operations/environment.js";
import { setHook, showHooks, unsetHook } from "./_internal/operations/hooks.js";
import { killTarget, newWindow } from "./_internal/operations/mutations.js";
import {
  setOption,
  showOptions,
  showResolvedOptions,
  unsetOption,
} from "./_internal/operations/options.js";
import { bindPlan } from "./_internal/operations/plan_origin.js";
import { planKill, planNewWindow, refuseStdin } from "./_internal/operations/plans.js";
import { runRawCommand } from "./_internal/operations/raw.js";
import { refreshedHandle } from "./_internal/operations/refreshed.js";
import { panesOfSession, windowsOfSession } from "./_internal/operations/relations.js";
import { renameSession, selectWindowIn } from "./_internal/operations/session_nav.js";
import { detachClient } from "./_internal/operations/shell.js";
import {
  checkOptions,
  rejectedCommandArgs,
  rejectedOptions,
  rejectedStringArg,
  CMD_OPTIONS,
  COMMAND_OPTIONS,
  NEW_WINDOW_OPTIONS,
  SET_ENVIRONMENT_OPTIONS,
  SET_HOOK_OPTIONS,
  SET_OPTION_OPTIONS,
  SNAPSHOT_OPTIONS,
} from "./_internal/option_shapes.js";
import {
  installLiveHandlePrototype,
  liveHandlesEqual,
  liveHandlesShareTmuxId,
  originForHandle,
  originGraphForHandle,
  runtimeForHandle,
  windowTargetOf,
} from "./_internal/runtime/live_handle.js";
import type { TmuxOptionInput, TmuxOptionMap } from "./capabilities.js";
import type { CommandOptions } from "./common.js";
import { LibTmuxError } from "./errors.js";
import type { DecodedFormatValue, RowWithIdentities } from "./field_types.js";
import type { Pane } from "./pane.js";
import type { Selection } from "./selection.js";
import type { Server } from "./server.js";
import type {
  CmdOptions,
  EnvironmentValue,
  NewWindowOptions,
  PlanOptions,
  PlannedOperation,
  SetEnvironmentOptions,
  SetHookOptions,
  SetOptionOptions,
  SnapshotOptions,
  WindowTarget,
  HookBindingName,
  HookName,
} from "./types.js";
import type { Window } from "./window.js";

/** What {@link Session.plan} offers, one entry per mutation it can describe. */
export interface SessionPlans {
  readonly kill: () => PlannedOperation<void>;
  /** @throws TypeError when `options` carries `stdin`, which a plan cannot feed. */
  readonly newWindow: (options?: PlanOptions<NewWindowOptions>) => PlannedOperation<Window>;
}

/**
 * A session returned by {@link Server.sessions} or {@link Server.newSession}.
 *
 * `name`, {@link Session.windows} and {@link Session.panes} come from the
 * same snapshot. {@link Session.activePane} follows the active window,
 * since each window has its own active pane. Use {@link Session.refreshed}
 * to read the session again after a change.
 *
 * {@link Session.showOptions} lists settings on this session.
 * {@link Session.showResolvedOptions} includes inherited settings.
 */
export class Session {
  declare private readonly sessionBrand: undefined;
  /**
   * The server this handle addresses.
   *
   * ```ts
   * session.server.socketPath;
   * ```
   */
  declare readonly server: Server;
  /** Render the handle for logs and error messages. */
  declare toString: () => string;

  private constructor() {
    throw new Error("Session cannot be constructed directly");
  }

  /**
   * Windows placed in this session, in listing order.
   *
   * Resolved from the graph this handle was materialized against, so it issues
   * no tmux command and reports the instant the handle came from.
   *
   * ```ts
   * session.windows.count();
   * session.windows.where({ name: "editor" }).first();
   * ```
   */
  get windows(): Selection<Window> {
    return windowsOfSession(originGraphForHandle(this), this.id);
  }

  /**
   * Panes contained by this session's windows.
   *
   * ```ts
   * session.panes.where({ currentCommand: "vim" }).count();
   * ```
   */
  get panes(): Selection<Pane> {
    return panesOfSession(originGraphForHandle(this), this.id);
  }

  /**
   * Every option set on this session itself, not the ones it inherits.
   *
   * A fresh session usually has none, so an empty map here means nothing was
   * set on this session — not that the option has no value. `showResolvedOptions`
   * answers what actually governs it.
   *
   * ```ts
   * const options = await session.showOptions();
   * options.get("status");
   * ```
   */
  showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"session">> {
    const refused = rejectedOptions("Session.showOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showOptions(runtimeForHandle(this), "session", this.id, options);
  }

  /**
   * The option values that govern this session, own and inherited together.
   *
   * `showOptions` reports only what was set here, which for a fresh session is
   * often nothing. This resolves what it inherits as well, so an option has an
   * answer wherever it was actually set.
   *
   * ```ts
   * (await session.showResolvedOptions()).get("history-limit");
   * ```
   */
  showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"session">> {
    const refused = rejectedOptions("Session.showResolvedOptions", options, COMMAND_OPTIONS);
    if (refused !== undefined) return refused;
    return showResolvedOptions(runtimeForHandle(this), "session", this.id, options);
  }

  /**
   * Set an option on this session.
   *
   * ```ts
   * await session.setOption("status", "off");
   * ```
   */
  setOption(
    name: TmuxOptionInput<"session">,
    value: string,
    options?: SetOptionOptions,
  ): Promise<void> {
    const refused =
      rejectedOptions("Session.setOption", options, SET_OPTION_OPTIONS) ??
      rejectedStringArg("Session.setOption", "name", name) ??
      rejectedStringArg("Session.setOption", "value", value);
    if (refused !== undefined) return refused;
    return setOption(runtimeForHandle(this), "session", this.id, name, value, options);
  }

  /**
   * Remove an option from this session.
   *
   * ```ts
   * await session.unsetOption("status");
   * ```
   */
  unsetOption(name: TmuxOptionInput<"session">): Promise<void> {
    const refused = rejectedStringArg("Session.unsetOption", "name", name);
    if (refused !== undefined) return refused;
    return unsetOption(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * Every hook this session reports.
   *
   * A hook is an array of commands, keyed by the name `setHook` takes, so
   * what was set reads back under the name it was set with. tmux prints each
   * element as `name[0]`, which composes with neither of the writers.
   *
   * ```ts
   * const hooks = await session.showHooks();
   * hooks.get("window-linked")?.[0];
   * ```
   */
  showHooks(): Promise<ReadonlyMap<HookName<"session">, readonly string[]>> {
    return showHooks(runtimeForHandle(this), "session", this.id);
  }

  /**
   * Bind a tmux command to a hook on this session.
   *
   * A hook holds a list of commands. Without `append` this writes the whole
   * list, so it replaces whatever the hook already ran.
   *
   * ```ts
   * await session.setHook("window-linked", "display-message 'linked'");
   * await session.setHook("window-linked", "display-message 'twice'", {
   *   append: true,
   * });
   * ```
   */
  setHook(
    name: HookBindingName<"session">,
    command: string,
    options?: SetHookOptions,
  ): Promise<void> {
    const refused = rejectedOptions("Session.setHook", options, SET_HOOK_OPTIONS);
    if (refused !== undefined) return refused;
    return setHook(runtimeForHandle(this), "session", this.id, name, command, options);
  }

  /**
   * Remove a hook from this session.
   *
   * ```ts
   * await session.unsetHook("window-linked");
   * ```
   */
  unsetHook(name: HookBindingName<"session">): Promise<void> {
    return unsetHook(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * Every variable in this session's environment.
   *
   * A `null` value is tmux's `-NAME`: present, and marked for removal from any
   * process tmux starts.
   *
   * ```ts
   * const environment = await session.showEnvironment();
   * environment.get("EDITOR");
   * ```
   */
  showEnvironment(): Promise<ReadonlyMap<string, EnvironmentValue>> {
    return showEnvironment(runtimeForHandle(this), "session", this.id);
  }

  /**
   * One variable from this session's environment, or `undefined` when tmux carries no entry.
   *
   * ```ts
   * await session.getEnvironment("EDITOR"); // "vim", null, or undefined
   * ```
   */
  getEnvironment(name: string): Promise<EnvironmentValue | undefined> {
    return getEnvironment(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * Set a variable in this session's environment.
   *
   * ```ts
   * await session.setEnvironment("EDITOR", "vim");
   * ```
   */
  setEnvironment(name: string, value: string, options?: SetEnvironmentOptions): Promise<void> {
    const refused =
      rejectedOptions("Session.setEnvironment", options, SET_ENVIRONMENT_OPTIONS) ??
      rejectedStringArg("Session.setEnvironment", "name", name) ??
      rejectedStringArg("Session.setEnvironment", "value", value);
    if (refused !== undefined) return refused;
    return setEnvironment(runtimeForHandle(this), "session", this.id, name, value, options);
  }

  /**
   * Drop a variable from this session's environment entirely.
   *
   * ```ts
   * await session.unsetEnvironment("EDITOR");
   * ```
   */
  unsetEnvironment(name: string): Promise<void> {
    const refused = rejectedStringArg("Session.unsetEnvironment", "name", name);
    if (refused !== undefined) return refused;
    return unsetEnvironment(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * Mark a session environment variable for removal from new processes.
   *
   * Leaves the entry in place.
   *
   * ```ts
   * await session.removeEnvironment("EDITOR");
   * ```
   */
  removeEnvironment(name: string): Promise<void> {
    const refused = rejectedStringArg("Session.removeEnvironment", "name", name);
    if (refused !== undefined) return refused;
    return removeEnvironment(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * The window tmux marks active in this session.
   *
   * ```ts
   * session.activeWindow?.name;
   * ```
   */
  get activeWindow(): Window | undefined {
    return this.windows.where({ active: "1" }).first();
  }

  /**
   * The pane tmux marks active in this session's active window.
   *
   * This is two hops rather than one because `pane_active` is per window: every
   * window has an active pane, and only the active window's is the session's.
   *
   * ```ts
   * await session.activePane?.sendKeys("echo hello");
   * ```
   */
  get activePane(): Pane | undefined {
    return this.activeWindow?.activePane;
  }

  /**
   * Create a window in this session and resolve it as a handle.
   *
   * The handle costs a snapshot of the whole server, not of this session: a
   * window made here is linked into every session grouped with it, and the
   * handle reports those links. When the id is enough,
   * `server.pipeline([session.plan.newWindow().argv])` returns it for one
   * command, whatever the server's size.
   *
   * `index` selects an exact slot. An occupied slot fails without replacing
   * its window; omitting `index` leaves placement to tmux.
   *
   * @throws TypeError when `index` is outside 0 through 2147483647, is not an
   * integer, or is combined with `direction`.
   *
   * ```ts
   * const created = await session.newWindow({ index: 3, name: "editor" });
   * created.name; // "editor"
   * created.index; // 3
   * ```
   */
  newWindow(options?: NewWindowOptions): Promise<Window> {
    const refused = rejectedOptions("Session.newWindow", options, NEW_WINDOW_OPTIONS);
    if (refused !== undefined) return refused;
    return newWindow(this.server, runtimeForHandle(this), this.id, options);
  }

  /**
   * The same mutations, described instead of run.
   *
   * `session.plan.newWindow(…)` takes what `session.newWindow(…)` takes and
   * resolves to what it resolves to; it hands the work to {@link Server.batch}
   * so the planned mutations share one final snapshot.
   *
   * ```ts
   * const [editor, logs] = await server.batch([
   *   session.plan.newWindow({ index: 3, name: "editor" }),
   *   session.plan.newWindow({ index: 4, name: "logs" }),
   * ]);
   * ```
   */
  get plan(): SessionPlans {
    return {
      kill: () => bindPlan(this, planKill("kill-session", this.id)),
      newWindow: (options?: PlanOptions<NewWindowOptions>) => {
        refuseStdin(options, "session.plan.newWindow");
        checkOptions("session.plan.newWindow", options, NEW_WINDOW_OPTIONS);
        return bindPlan(this, planNewWindow(this.id, options));
      },
    };
  }

  /**
   * Destroy this session.
   *
   * ```ts
   * await session.kill();
   * ```
   */
  kill(): Promise<void> {
    return killTarget(runtimeForHandle(this), "kill-session", this.id);
  }

  /**
   * This session, read again at a new instant.
   *
   * The receiver keeps the instant it was read at; the answer is a new handle
   * on a new snapshot. Pass `signal` to cancel the read.
   *
   * ```ts
   * const later = await session.refreshed();
   * later.windows.count();
   * ```
   */
  refreshed(options: SnapshotOptions = {}): Promise<Session> {
    const refused = rejectedOptions("Session.refreshed", options, SNAPSHOT_OPTIONS);
    if (refused !== undefined) return refused;
    return refreshedHandle(this, runtimeForHandle(this), options.signal);
  }

  /**
   * Give this session a literal name. A `#` stays part of the name.
   *
   * ```ts
   * await session.rename("renamed");
   * ```
   *
   * Refuses a name the supported servers would not store identically.
   */
  rename(name: string): Promise<void> {
    const refused = rejectedStringArg("Session.rename", "name", name);
    if (refused !== undefined) return refused;
    return renameSession(runtimeForHandle(this), this.id, name);
  }

  /**
   * Select the last, next, or previous window, or one named by target.
   *
   * Given a window handle, the selection is guarded: it is refused with a
   * `LibTmuxError` when that window no longer holds the placement the handle
   * names. Given an index string such as `"3"` there is no window to compare,
   * so it selects whatever holds that index and is not guarded.
   *
   * ```ts
   * await session.selectWindow("next");
   * ```
   */
  selectWindow(target: Window | WindowTarget): Promise<void> {
    return selectWindowIn(
      runtimeForHandle(this),
      this.id,
      windowTargetOf(this, target),
      // An index names whatever holds it, so only a window handle can be checked.
      typeof target === "string"
        ? undefined
        : { daemon: originForHandle(target).daemon, windowId: target.id },
    );
  }

  /**
   * Resolve the session this process is running inside.
   *
   * The pane is authoritative: `$TMUX`'s exported session id goes stale when a
   * pane is moved, so the session is looked up through `$TMUX_PANE` instead.
   *
   * ```ts
   * const current = await Session.fromEnv();
   * current.name;
   * ```
   */
  static async fromEnv(
    environment: Readonly<Record<string, string | undefined>> = process.env,
  ): Promise<Session> {
    const { paneId, socketPath } = readTmuxEnvironment(environment);
    const { Server } = await import("./server.js");
    const server = new Server({ environment, socketPath });
    const snapshot = await server.snapshot();
    const pane = snapshot.panes.filter((candidate) => candidate.id === paneId).first();
    if (pane === undefined) {
      throw new LibTmuxError(`${paneId} is not present on ${socketPath}`);
    }
    const session = pane.session;
    if (session === undefined) {
      throw new LibTmuxError(`${paneId} has no session on ${socketPath}`);
    }
    return session;
  }

  /**
   * Detach every client attached to this session.
   *
   * ```ts
   * await session.detach();
   * ```
   */
  detach(): Promise<void> {
    return detachClient(runtimeForHandle(this), { session: this.id });
  }

  /**
   * Run a tmux command this package does not model, addressed at this session.
   *
   * The first argument is the tmux command name and nothing else — this does
   * not parse a command line, so arguments go in the array:
   *
   * ```ts
   * await session.cmd("rename-session", ["--", "renamed"]);
   * ```
   *
   * The session's id is sent as the target; pass `target` to address something
   * else, or `null` for a command that takes none.
   */
  cmd(
    command: string,
    args: readonly string[] = [],
    options?: CmdOptions,
  ): Promise<readonly string[]> {
    const refused =
      rejectedOptions("Session.cmd", options, CMD_OPTIONS) ??
      rejectedStringArg("Session.cmd", "command", command) ??
      rejectedCommandArgs("Session.cmd", args);
    if (refused !== undefined) return refused;
    return runRawCommand(runtimeForHandle(this), this.id, command, args, options);
  }

  /**
   * Whether `other` is this same session on this same server.
   *
   * The socket, the daemon that answered, and `$n` all have to match. tmux ids
   * are unique only within one running daemon and a restart reissues `$0` to
   * something else, so the daemon is part of the identity rather than a detail
   * of how it was read. {@link sameTmuxIdAs} asks the weaker question.
   *
   * ```ts
   * session.equals(await session.refreshed()); // true
   * ```
   */
  equals(other: unknown): boolean {
    return liveHandlesEqual(this, other);
  }

  /**
   * Whether `other` carries the same `$n`, wherever it came from.
   *
   * Sessions on unrelated servers routinely share an id; this says so, and
   * {@link equals} says they are still different sessions.
   *
   * ```ts
   * session.sameTmuxIdAs(await session.refreshed()); // true
   * ```
   */
  sameTmuxIdAs(other: Session): boolean {
    return liveHandlesShareTmuxId(this, other);
  }

  // <libtmux-generated-fields>
  /**
   * Raw tmux values from this snapshot, keyed by format name.
   *
   * ```ts
   * session.format.session_id;
   * ```
   */
  declare readonly format: RowWithIdentities<"session_id">;
  /** `session.activeWindowIndex` reads `#{active_window_index}`. */
  declare readonly activeWindowIndex: DecodedFormatValue<"active_window_index"> | null;
  /** `session.serverConfigFiles` reads `#{config_files}`. */
  declare readonly serverConfigFiles: DecodedFormatValue<"config_files"> | null;
  /** `session.lastWindowIndex` reads `#{last_window_index}`. */
  declare readonly lastWindowIndex: DecodedFormatValue<"last_window_index"> | null;
  /** `session.line` reads `#{line}`. */
  declare readonly line: DecodedFormatValue<"line"> | null;
  /** `session.serverNextSessionId` reads `#{next_session_id}`. */
  declare readonly serverNextSessionId: DecodedFormatValue<"next_session_id"> | null;
  /** `session.serverPid` reads `#{pid}`. */
  declare readonly serverPid: DecodedFormatValue<"pid"> | null;
  /** `session.active` reads `#{session_active}`. */
  declare readonly active: DecodedFormatValue<"session_active"> | null;
  /** `session.activity` reads `#{session_activity}`. */
  declare readonly activity: DecodedFormatValue<"session_activity"> | null;
  /** `session.activityFlag` reads `#{session_activity_flag}`. */
  declare readonly activityFlag: DecodedFormatValue<"session_activity_flag"> | null;
  /** `session.alert` reads `#{session_alert}`. */
  declare readonly alert: DecodedFormatValue<"session_alert"> | null;
  /** `session.alerts` reads `#{session_alerts}`. */
  declare readonly alerts: DecodedFormatValue<"session_alerts"> | null;
  /** `session.attached` reads `#{session_attached}`. */
  declare readonly attached: DecodedFormatValue<"session_attached"> | null;
  /** `session.attachedList` reads `#{session_attached_list}`. */
  declare readonly attachedList: DecodedFormatValue<"session_attached_list"> | null;
  /** `session.bellFlag` reads `#{session_bell_flag}`. */
  declare readonly bellFlag: DecodedFormatValue<"session_bell_flag"> | null;
  /** `session.created` reads `#{session_created}`. */
  declare readonly created: DecodedFormatValue<"session_created"> | null;
  /** `session.sessionFormat` reads `#{session_format}`. */
  declare readonly sessionFormat: DecodedFormatValue<"session_format"> | null;
  /** `session.group` reads `#{session_group}`. */
  declare readonly group: DecodedFormatValue<"session_group"> | null;
  /** `session.groupAttached` reads `#{session_group_attached}`. */
  declare readonly groupAttached: DecodedFormatValue<"session_group_attached"> | null;
  /** `session.groupAttachedList` reads `#{session_group_attached_list}`. */
  declare readonly groupAttachedList: DecodedFormatValue<"session_group_attached_list"> | null;
  /** `session.groupList` reads `#{session_group_list}`. */
  declare readonly groupList: DecodedFormatValue<"session_group_list"> | null;
  /** `session.groupManyAttached` reads `#{session_group_many_attached}`. */
  declare readonly groupManyAttached: DecodedFormatValue<"session_group_many_attached"> | null;
  /** `session.groupSize` reads `#{session_group_size}`. */
  declare readonly groupSize: DecodedFormatValue<"session_group_size"> | null;
  /** `session.grouped` reads `#{session_grouped}`. */
  declare readonly grouped: DecodedFormatValue<"session_grouped"> | null;
  /** `session.id` reads `#{session_id}`. */
  declare readonly id: DecodedFormatValue<"session_id">;
  /** `session.lastAttached` reads `#{session_last_attached}`. */
  declare readonly lastAttached: DecodedFormatValue<"session_last_attached"> | null;
  /** `session.manyAttached` reads `#{session_many_attached}`. */
  declare readonly manyAttached: DecodedFormatValue<"session_many_attached"> | null;
  /** `session.marked` reads `#{session_marked}`. */
  declare readonly marked: DecodedFormatValue<"session_marked"> | null;
  /** `session.name` reads `#{session_name}`. */
  declare readonly name: DecodedFormatValue<"session_name"> | null;
  /** `session.path` reads `#{session_path}`. */
  declare readonly path: DecodedFormatValue<"session_path"> | null;
  /** `session.silenceFlag` reads `#{session_silence_flag}`. */
  declare readonly silenceFlag: DecodedFormatValue<"session_silence_flag"> | null;
  /** `session.stack` reads `#{session_stack}`. */
  declare readonly stack: DecodedFormatValue<"session_stack"> | null;
  /** `session.sessionWindows` reads `#{session_windows}`. */
  declare readonly sessionWindows: DecodedFormatValue<"session_windows"> | null;
  /** `session.serverSocketPath` reads `#{socket_path}`. */
  declare readonly serverSocketPath: DecodedFormatValue<"socket_path"> | null;
  /** `session.serverStartTime` reads `#{start_time}`. */
  declare readonly serverStartTime: DecodedFormatValue<"start_time"> | null;
  /** `session.serverUid` reads `#{uid}`. */
  declare readonly serverUid: DecodedFormatValue<"uid"> | null;
  /** `session.serverUser` reads `#{user}`. */
  declare readonly serverUser: DecodedFormatValue<"user"> | null;
  /** `session.serverVersion` reads `#{version}`. */
  declare readonly serverVersion: DecodedFormatValue<"version"> | null;
  // </libtmux-generated-fields>
}

installLiveHandlePrototype(Session.prototype, SESSION_ALIASES);
