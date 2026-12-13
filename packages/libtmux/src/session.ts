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
import type { AliasedFields, RowWithIdentities, SessionAliasMap } from "./field_types.js";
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
// eslint-disable-next-line typescript/no-unsafe-declaration-merging -- CompleteFormatRow declaration merging exposes the frozen scalar snapshot on the nominal handle.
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
    return unsetEnvironment(runtimeForHandle(this), "session", this.id, name);
  }

  /**
   * Mark a variable in this session's environment for removal from the environment of processes
   * tmux starts, leaving the entry in place.
   *
   * ```ts
   * await session.removeEnvironment("EDITOR");
   * ```
   */
  removeEnvironment(name: string): Promise<void> {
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
}

/**
 * The tmux format fields a session handle is built from, by tmux's own names.
 *
 * Read through `format` when the aliased property names on the handle are not
 * what a caller wants — a field tmux added in a later version has a token
 * here whether or not this library has given it a name.
 */
type SessionRow = RowWithIdentities<"session_id">;

export interface Session extends AliasedFields<SessionRow, SessionAliasMap> {
  /**
   * How this handle renders in a log line, a template literal, or an error.
   *
   * Installed with the rest of the live-handle prototype, and declared here so
   * the emitted types advertise it and a caller's own lint does not report the
   * default `[object Object]`.
   */
  toString(): string;
  /** The raw tmux format row, addressed by tmux's own token names. */
  readonly format: SessionRow;
}

installLiveHandlePrototype(Session.prototype, SESSION_ALIASES);
