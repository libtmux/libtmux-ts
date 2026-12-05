import { randomUUID } from "node:crypto";
import {
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
  type AbortLike,
  type PaneId,
} from "libtmux";
import type { Pane } from "libtmux/pane";
import type { Server } from "libtmux/server";
import type { Session } from "libtmux/session";
import type { Window } from "libtmux/window";
import {
  initialPaneStartDirectory,
  optionValue,
  paneCommands,
  paneStartDirectory,
  paneWantsFocus,
  parseWorkspace,
  windowStartDirectory,
  type Workspace,
  type WorkspaceInput,
  type WorkspaceWindow,
} from "./config.js";
import {
  normalizeApplyWorkspaceOptions,
  normalizePlanWorkspaceOptions,
  type ApplyWorkspaceOptions,
  type CommandPolicy,
  type PlanWorkspaceOptions,
} from "./operation_options.js";
import { claimSession, mayPrune, ownedByWorkspace } from "./ownership.js";
import {
  planWorkspace as createWorkspacePlan,
  runningSession,
  windowIsShared,
  type WorkspacePlan,
} from "./planning.js";

export type {
  WorkspacePaneCreation,
  WorkspacePaneRemoval,
  WorkspacePlan,
  WorkspaceRetention,
  WorkspaceWindowCreation,
  WorkspaceWindowPlacement,
  WorkspaceWindowRemoval,
  WorkspaceWindowRename,
} from "./planning.js";
export type {
  ApplyWorkspaceOptions,
  CommandPolicy,
  PlanWorkspaceOptions,
} from "./operation_options.js";

/**
 * `AbortLike` is structural and does not guarantee `throwIfAborted`, so an
 * already-fired signal is checked by hand at each loop boundary between tmux
 * calls. Every call this module makes that accepts `{ signal }` still gets it
 * directly; this only covers the gap between two such calls.
 */
function throwIfAborted(signal: AbortLike | undefined): void {
  if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
}

/** A high-level apply operation that finished before a later one failed. */
export type WorkspaceApplyMilestone =
  | { readonly kind: "session"; readonly status: "created" | "existing" }
  | { readonly kind: "session-claimed" }
  | { readonly kind: "workspace-option"; readonly name: string }
  | { readonly index: number; readonly kind: "window" }
  | { readonly kind: "windows-reconciled" };

/** The high-level operation an apply was attempting when it failed. */
export type WorkspaceApplyStage =
  | {
      readonly action: "claim" | "create" | "lookup" | "ownership" | "result" | "snapshot";
      readonly kind: "session";
    }
  | { readonly kind: "workspace-option"; readonly name: string }
  | { readonly index: number; readonly kind: "window" }
  | { readonly kind: "windows-reconcile" }
  | { readonly kind: "focus" };

/**
 * Delivery of one startup input, including its terminating Enter.
 *
 * `acknowledged` means the tmux invocation returned successfully.
 * `unsent` means the builder never submitted it or the transport confirmed it
 * did not start. `indeterminate` means any part of the input may have reached
 * tmux. Shell execution and completion require separate observation.
 */
export type WorkspaceInputDelivery = "acknowledged" | "unsent" | "indeterminate";

/** A pane's startup inputs for one placement in the submitted workspace. */
export interface WorkspacePaneInputDelivery {
  readonly windowIndex: number;
  readonly paneIndex: number;
  /** In delivery order, with window startup inputs before the pane's own. */
  readonly inputs: readonly WorkspaceInputDelivery[];
}

/**
 * Startup input delivery for pane targets the builder resolved before it stopped.
 * A pane reached through more than one placement has a record for each placement.
 *
 * Panes skipped by command policy and placements the builder has yet to resolve
 * are absent. The IDs name targets in the daemon used by this apply.
 */
export type WorkspaceInputDeliveryByPane = Readonly<
  Partial<Record<PaneId, readonly WorkspacePaneInputDelivery[]>>
>;

interface TrackedPaneInput extends WorkspacePaneInputDelivery {
  readonly id: PaneId;
  readonly inputs: WorkspaceInputDelivery[];
}

/**
 * Applying stopped after tmux may already have changed.
 *
 * `completed` records whole high-level milestones. The failed stage itself may
 * be partial because mutations are not transactions and transport failure may
 * leave delivery indeterminate. `requiresReplan` asks callers to rediscover
 * session, window, and pane structure; it says nothing about command effects.
 */
export class WorkspaceApplyError extends Error {
  readonly completed: readonly WorkspaceApplyMilestone[];
  readonly failed: WorkspaceApplyStage;
  readonly requiresReplan = true;
  /**
   * Frozen startup input records for this apply.
   *
   * ```ts
   * if (error instanceof WorkspaceApplyError) {
   *   const delivery = error.paneInputDelivery[pane.id]?.[0]?.inputs;
   *   console.log(delivery);
   * }
   * ```
   */
  readonly paneInputDelivery: WorkspaceInputDeliveryByPane;

  constructor(
    workspace: string,
    completed: readonly WorkspaceApplyMilestone[],
    failed: WorkspaceApplyStage,
    cause: unknown,
    paneInputDelivery: WorkspaceInputDeliveryByPane = {},
  ) {
    super(`workspace ${workspace} failed during ${failed.kind}`, { cause });
    this.name = "WorkspaceApplyError";
    this.completed = Object.freeze(
      completed.map((milestone) => Object.freeze({ ...milestone } as WorkspaceApplyMilestone)),
    );
    this.failed = Object.freeze({ ...failed } as WorkspaceApplyStage);
    const delivery: Partial<Record<PaneId, readonly WorkspacePaneInputDelivery[]>> = {};
    for (const [id, placements] of Object.entries(paneInputDelivery)) {
      if (placements === undefined) continue;
      delivery[id as PaneId] = Object.freeze(
        placements.map(({ windowIndex, paneIndex, inputs }) =>
          Object.freeze({ windowIndex, paneIndex, inputs: Object.freeze([...inputs]) }),
        ),
      );
    }
    this.paneInputDelivery = Object.freeze(delivery);
  }
}

/**
 * Build a workspace into a real tmux session, or reconcile one that exists.
 *
 * tmux gives every new session a window and every new window a pane, so the
 * first window and first pane of each level are adopted rather than created.
 * Creating them anyway is the classic workspace-builder bug that leaves an
 * empty leading window behind.
 *
 * What this reconciles is *topology*: which windows exist, in what order, under
 * what names, with how many panes, under which layout. It is safe to apply
 * twice and the second run does not duplicate anything. It is deliberately not
 * a process supervisor — see {@link CommandPolicy} — and it does not unset
 * options a previous version of the file had set, because tmux cannot say which
 * of an option's current values this file is responsible for.
 *
 * This is not the builder behind the `tmux-workspace` command. The two are
 * separate implementations of one idea and they answer differently: this one
 * converges a session that exists, while the CLI compares it against the
 * document and refuses when they disagree. The document language differs too —
 * the schema here is strict, so `environment`, `before_script`, `window_index`,
 * `suppress_history`, `x-` keys and the CLI's other fields are rejected. A file
 * written for the CLI is not necessarily one this accepts.
 *
 * @throws ZodError when the workspace does not satisfy the strict config schema.
 * @throws TypeError when operation options, layouts or version replies are invalid.
 * @throws WorkspaceApplyError when tmux fails after applying may have started.
 */
export async function applyWorkspace(
  server: Server,
  workspaceInput: WorkspaceInput,
  options: ApplyWorkspaceOptions = {},
): Promise<Session> {
  const workspace = parseWorkspace(workspaceInput);
  const { commands, prune, signal } = normalizeApplyWorkspaceOptions(options);
  const acquisition = signal ? { signal } : {};
  await server.validateLayouts(
    workspace.windows.flatMap((window) =>
      window.layout ? [{ layout: window.layout, panes: window.panes.length }] : [],
    ),
    acquisition,
  );
  const completed: WorkspaceApplyMilestone[] = [];
  const paneInputs = new Map<number, TrackedPaneInput[]>();
  let failed: WorkspaceApplyStage = { action: "lookup", kind: "session" };
  try {
    const existing = await runningSession(server, workspace.session_name, acquisition);
    failed = { action: "create", kind: "session" };
    const created = existing ?? (await createSession(server, workspace, acquisition));
    completed.push({ kind: "session", status: existing === undefined ? "created" : "existing" });

    // Stamped on the session this apply created, and read back on every later
    // one. A name is a lookup, not a claim: without the mark, converging a
    // hand-made session of the same name would kill windows nobody described.
    failed = { action: "ownership", kind: "session" };
    const owned =
      existing === undefined ||
      (await ownedByWorkspace(existing, workspace.session_name, acquisition));
    if (existing === undefined) {
      failed = { action: "claim", kind: "session" };
      await claimSession(created, workspace.session_name, acquisition);
      completed.push({ kind: "session-claimed" });
    }
    const pruning = mayPrune(prune, owned);

    failed = { action: "snapshot", kind: "session" };
    let session = (await server.snapshot(acquisition)).sessions.one({ id: created.id });

    for (const [option, value] of Object.entries(workspace.options ?? {})) {
      failed = { kind: "workspace-option", name: option };
      // eslint-disable-next-line no-await-in-loop -- Later options may depend on earlier ones.
      await session.setOption(option, optionValue(value), acquisition);
      completed.push({ kind: "workspace-option", name: option });
    }

    for (const [index, desired] of workspace.windows.entries()) {
      failed = { index, kind: "window" };
      throwIfAborted(signal);
      // Session.refreshed() re-reads the server but takes no options yet, so
      // this call itself cannot be cancelled; the check above still catches an
      // abort that fired between windows.
      // eslint-disable-next-line no-await-in-loop -- Window order is observable, so creation is sequential.
      session = await session.refreshed();
      // A session created for this workspace had its first window made by tmux,
      // so that window is this apply's too, and its panes take the commands.
      const born = existing === undefined && index === 0;
      // eslint-disable-next-line no-await-in-loop -- Window order is observable, so creation is sequential.
      const placed = await windowAt(session, index, desired, workspace, acquisition);
      // eslint-disable-next-line no-await-in-loop -- Window order is observable, so creation is sequential.
      await applyWindow(placed.window, desired, workspace, {
        commands,
        paneInputs,
        pruning,
        windowIndex: index,
        signal,
        windowIsNew: placed.created || born,
      });
      completed.push({ index, kind: "window" });
    }

    if (pruning) {
      failed = { kind: "windows-reconcile" };
      session = await pruneWindows(session, workspace.windows.length, acquisition);
      completed.push({ kind: "windows-reconciled" });
    }
    failed = { kind: "focus" };
    await focusRequested(session, workspace, acquisition);
    failed = { action: "result", kind: "session" };
    return (await server.snapshot(acquisition)).sessions.one({ id: created.id });
  } catch (error) {
    const delivery = new Map<PaneId, WorkspacePaneInputDelivery[]>();
    for (const windowInputs of paneInputs.values()) {
      for (const input of windowInputs) {
        const placements = delivery.get(input.id);
        if (placements === undefined) delivery.set(input.id, [input]);
        else placements.push(input);
      }
    }
    throw new WorkspaceApplyError(
      workspace.session_name,
      completed,
      failed,
      error,
      Object.fromEntries(delivery),
    );
  }
}

/**
 * Plan session, window, and pane membership without changing tmux.
 *
 * Reads the server once and answers from that capture, so it costs one snapshot
 * and changes nothing. It reports structural creation, removal, retention, and
 * window renames. It does not predict options, layouts, focus, or pane command
 * effects.
 *
 * ```ts
 * const plan = await planWorkspace(server, workspace);
 * if (plan.removesWindows.length > 0)
 *   console.log("would remove", plan.removesWindows);
 * ```
 *
 * @throws ZodError when the workspace does not satisfy the strict config schema.
 * @throws TypeError when planning options are invalid.
 */
export async function planWorkspace(
  server: Server,
  workspaceInput: WorkspaceInput,
  options: PlanWorkspaceOptions = {},
): Promise<WorkspacePlan> {
  const workspace = parseWorkspace(workspaceInput);
  const { prune, signal } = normalizePlanWorkspaceOptions(options);
  return createWorkspacePlan(server, workspace, prune, signal ? { signal } : {});
}

async function createSession(
  server: Server,
  workspace: Workspace,
  acquisition: { signal?: AbortLike },
): Promise<Session> {
  const directory = initialPaneStartDirectory(workspace);
  return server.newSession({
    name: workspace.session_name,
    ...(directory === undefined ? {} : { startDirectory: directory }),
    ...(workspace.windows[0]?.window_name === undefined
      ? {}
      : { windowName: workspace.windows[0].window_name }),
    ...acquisition,
  });
}

/**
 * The window that should hold position `index`, created if it is not there yet.
 *
 * tmux window indexes are not positions — `base-index` shifts them and a killed
 * window leaves a gap — so position is resolved by ordinal, not by index.
 */
async function windowAt(
  session: Session,
  index: number,
  desired: WorkspaceWindow,
  workspace: Workspace,
  acquisition: { signal?: AbortLike },
): Promise<{ readonly created: boolean; readonly window: Window }> {
  const existing = session.windows.at(index);
  if (existing === undefined) {
    const lastIndex = session.windows.at(-1)?.index ?? -1;
    if (lastIndex === 2_147_483_647) {
      throw new RangeError("cannot append after tmux window index 2147483647");
    }
    const baseIndex = Number(
      (await session.showResolvedOptions(acquisition)).get("base-index") ?? 0,
    );
    const firstPane = desired.panes[0];
    const directory =
      firstPane === undefined
        ? windowStartDirectory(desired, workspace)
        : paneStartDirectory(firstPane, desired, workspace);
    return {
      created: true,
      window: await session.newWindow({
        index: Math.max(baseIndex, lastIndex + 1),
        ...(desired.window_name === undefined ? {} : { name: desired.window_name }),
        ...(directory === undefined ? {} : { startDirectory: directory }),
        ...acquisition,
      }),
    };
  }
  if (desired.window_name !== undefined && existing.name !== desired.window_name) {
    await existing.rename(desired.window_name);
    return { created: false, window: await existing.refreshed() };
  }
  return { created: false, window: existing };
}

/**
 * What applying one window needs to know beyond the window itself.
 *
 * `windowIsNew` separates the two jobs this does: a window it just created
 * needs everything set, and one that already existed needs only the
 * differences, so the flag is what keeps a rebuild from redoing the work.
 */
interface ApplyWindowContext {
  readonly commands: CommandPolicy;
  readonly paneInputs: Map<number, TrackedPaneInput[]>;
  readonly pruning: boolean;
  readonly signal: AbortLike | undefined;
  readonly windowIndex: number;
  readonly windowIsNew: boolean;
}

function unsentPaneInputs(
  id: PaneId,
  windowIndex: number,
  paneIndex: number,
  commands: readonly string[],
): TrackedPaneInput {
  return { id, windowIndex, paneIndex, inputs: commands.map(() => "unsent") };
}

function trackPaneInputs(
  panes: readonly Pane[],
  inputCommands: readonly (readonly string[])[],
  firstTarget: number,
  context: ApplyWindowContext,
): ReadonlyMap<number, TrackedPaneInput> {
  const targets = new Map<number, TrackedPaneInput>();
  for (const [paneIndex, commands] of inputCommands.entries()) {
    if (paneIndex < firstTarget || commands.length === 0) continue;
    const pane = panes.at(paneIndex);
    if (pane === undefined) continue;
    targets.set(paneIndex, unsentPaneInputs(pane.id, context.windowIndex, paneIndex, commands));
  }
  context.paneInputs.set(context.windowIndex, [...targets.values()]);
  return targets;
}

function knownUnsent(error: unknown): boolean {
  return (
    (error instanceof TmuxTransportError ||
      error instanceof TmuxServerRestartedError ||
      error instanceof VersionTooLowError) &&
    error.delivery === "not_started"
  );
}

async function sendStartupInput(
  pane: Pane,
  command: string,
  tracked: TrackedPaneInput,
  index: number,
  acquisition: { readonly signal?: AbortLike },
): Promise<void> {
  const name = "workspace-" + randomUUID();
  // From tmux 3.7, -S preserves control characters in paste-buffer. Earlier
  // versions already paste the bytes verbatim. Keep embedded LF and append Enter.
  const flags = (await pane.server.versionAtLeast("3.7")) ? "-drS" : "-dr";
  // if-shell parses its branch as a tmux command list. Only the input is
  // caller-supplied. Single-quote it for tmux's lexer, including an embedded quote.
  const line = "'" + (command + "\r").replaceAll("'", "'\\''") + "'";
  const stage = "set-buffer -b " + name + " -- " + line;
  const paste = "paste-buffer " + flags + " -b " + name + " -t " + pane.id;
  try {
    // The daemon runs both commands even if the caller stops waiting. paste-buffer
    // writes directly to this pane even when synchronize-panes is enabled.
    await pane.cmd("if-shell", ["-F", "1", stage + " ; " + paste], acquisition);
    tracked.inputs[index] = "acknowledged";
  } catch (error) {
    if (knownUnsent(error)) throw error;
    tracked.inputs[index] = "indeterminate";
    // A lost paste reply may mean -d already consumed the buffer. tmux 3.3a
    // deletes the top buffer when a named one is missing. Recreate our unique
    // name and delete it in the same tmux queue, preserving unrelated buffers.
    try {
      await pane.server.cmd("if-shell", [
        "-F",
        "1",
        "set-buffer -b " + name + " x ; delete-buffer -b " + name,
      ]);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "startup input and buffer cleanup failed", {
        cause: cleanup,
      });
    }
    throw error;
  }
}

async function applyWindow(
  window: Window,
  desired: WorkspaceWindow,
  workspace: Workspace,
  context: ApplyWindowContext,
): Promise<void> {
  const acquisition = context.signal ? { signal: context.signal } : {};
  const inputCommands = desired.panes.map((entry) => paneCommands(entry, desired));
  if (context.windowIsNew || context.commands === "always") {
    trackPaneInputs(window.panes.toArray(), inputCommands, 0, context);
  }
  for (const [option, value] of Object.entries(desired.options ?? {})) {
    // eslint-disable-next-line no-await-in-loop -- Later options may depend on earlier ones.
    await window.setOption(option, optionValue(value), acquisition);
  }

  const wanted = desired.panes.length;
  let current = await window.refreshed();
  // The surplus set is known before any pane goes, so one final snapshot can
  // resolve all removals.
  const surplus =
    context.pruning && !windowIsShared(current) ? current.panes.toArray().slice(wanted) : [];
  if (surplus.length > 0) {
    await current.server.batch(
      surplus.map((pane) => pane.plan.killIfWindowUnshared()),
      acquisition,
    );
    current = await current.refreshed();
  }
  // Halving one pane in turn runs out of room by the fifth at a default 80x24,
  // where tmux answers "no space for a new pane", so the window is rebalanced
  // between splits. `desired.layout` below still has the final say, and a
  // batch cannot interleave the layout pass.
  const panes = current.panes.toArray();
  const present = panes.length;
  const splitInputs = context.paneInputs.get(context.windowIndex) ?? [];
  for (let paneIndex = present; paneIndex < wanted; paneIndex += 1) {
    throwIfAborted(context.signal);
    const entry = desired.panes[paneIndex];
    const directory =
      entry === undefined ? undefined : paneStartDirectory(entry, desired, workspace);
    const last = panes.at(-1);
    if (last === undefined) throw new Error(`window ${current.name} lost its last pane`);
    // tmux inserts after the split target, even when another pane has focus.
    // eslint-disable-next-line no-await-in-loop -- Split the preceding append before selecting a layout.
    const split = await last.split({
      ...(directory === undefined ? {} : { startDirectory: directory }),
      ...acquisition,
    });
    panes.push(split);
    const startup = inputCommands[paneIndex];
    if (startup !== undefined && startup.length > 0) {
      splitInputs.push(unsentPaneInputs(split.id, context.windowIndex, paneIndex, startup));
      context.paneInputs.set(context.windowIndex, splitInputs);
    }
    // eslint-disable-next-line no-await-in-loop -- The layout pass is what reclaims the room.
    await current.selectLayout("tiled");
  }

  // Panes at or past the count this apply found are the ones it just split; a
  // window it created has no older panes at all.
  const firstNewPane = context.windowIsNew ? 0 : present;
  // Both the receipt and startup input use the pane returned by its split.
  const targets = trackPaneInputs(
    panes,
    inputCommands,
    context.commands === "create-only" ? firstNewPane : 0,
    context,
  );
  for (const [index, commands] of inputCommands.entries()) {
    if (context.commands === "create-only" && index < firstNewPane) continue;
    throwIfAborted(context.signal);
    const pane = panes.at(index);
    if (pane === undefined) throw new Error(`window ${current.name} lost pane ${String(index)}`);
    const tracked = targets.get(index);
    if (tracked === undefined) continue;
    for (const [inputIndex, command] of commands.entries()) {
      throwIfAborted(context.signal);
      // eslint-disable-next-line no-await-in-loop -- Commands run in the order written.
      await sendStartupInput(pane, command, tracked, inputIndex, acquisition);
    }
  }

  // Layout requires the final pane count and stays last so its failure cannot
  // strand new panes before create-only command delivery.
  if (desired.layout) await current.selectLayout(desired.layout);
}

async function pruneWindows(
  session: Session,
  wanted: number,
  acquisition: { signal?: AbortLike },
): Promise<Session> {
  const current = await session.refreshed();
  if (current.grouped !== false) return current;
  const surplus = current.windows.toArray().slice(wanted);
  if (surplus.length === 0) return current;
  await current.server.batch(
    surplus.map((window) => window.plan.removePlacement()),
    acquisition,
  );
  return current.refreshed();
}

async function focusRequested(
  session: Session,
  workspace: Workspace,
  acquisition: { signal?: AbortLike },
): Promise<void> {
  throwIfAborted(acquisition.signal);
  const current = await session.refreshed();
  for (const [index, desired] of workspace.windows.entries()) {
    const window = current.windows.at(index);
    if (window === undefined) continue;
    const paneIndex = desired.panes.findLastIndex(paneWantsFocus);
    if (paneIndex >= 0) {
      const pane = window.panes.at(paneIndex);
      // eslint-disable-next-line no-await-in-loop -- Selection is ordered; the last one wins.
      if (pane !== undefined) await pane.select();
    }
    // eslint-disable-next-line no-await-in-loop -- Selection is ordered; the last one wins.
    if (desired.focus === true) await window.select();
  }
}
