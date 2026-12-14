import type { AbortLike, Pane } from "libtmux";
import {
  runFramedShellCommand,
  type ShellCommandResult,
  type ShellDialect,
} from "libtmux/shell-command";
import { sameInputAuthority, type InputAuthority, type ToolContext } from "./context.js";
import { dispatchPaneKeys, paneProcessId } from "./pane_input.js";
import { effectiveWaitMs } from "./policy.js";

interface PendingSettlement {
  readonly interruptiblePid: string | undefined;
  stop(): void;
}

export type FramedResult = ShellCommandResult & {
  readonly pending?: PendingSettlement;
  readonly settled: Promise<void>;
};

export interface FramedCommandReservation {
  release(): void;
  settleWith(settled: Promise<void>, pending?: PendingSettlement): void;
}

export interface PaneInputConflict {
  readonly description: string;
  readonly kind: "input" | "run";
  readonly paneId: string;
}

export type PaneInputReservation = FramedCommandReservation | PaneInputConflict;

interface ActiveInput {
  readonly description: string;
  readonly kind: "input" | "run";
  finished: boolean;
  recovering: boolean;
  pending?: PendingSettlement;
}

const activeInputs = new Map<string, ActiveInput>();

function paneInputKey(authority: InputAuthority, paneId: string): string {
  return JSON.stringify([
    authority.endpointDevice,
    authority.endpointInode,
    authority.pid,
    authority.startTime,
    paneId,
  ]);
}

/** Describe the first unfinished command this server started in a pane. */
export function activeFramedCommand(authority: InputAuthority, paneId: string): string | undefined {
  const active = activeInputs.get(paneInputKey(authority, paneId));
  return active?.kind === "run" ? active.description : undefined;
}

/** Reserve a complete configured cohort without queueing behind another writer. */
export function reservePaneInput(
  authority: InputAuthority,
  paneIds: readonly string[],
  kind: "input" | "run",
  description: string,
): PaneInputReservation {
  const keys = [...new Set(paneIds)].map((paneId) => ({
    key: paneInputKey(authority, paneId),
    paneId,
  }));
  for (const { key, paneId } of keys) {
    const active = activeInputs.get(key);
    if (active !== undefined) {
      return {
        description: active.description,
        kind: active.recovering ? "input" : active.kind,
        paneId,
      };
    }
  }
  const active: ActiveInput = { description, finished: false, kind, recovering: false };
  for (const { key } of keys) activeInputs.set(key, active);
  const release = (): void => {
    active.finished = true;
    // A recovery call still has input in flight even if the old wrapper settles.
    if (active.recovering) return;
    for (const { key } of keys) {
      if (activeInputs.get(key) === active) activeInputs.delete(key);
    }
  };
  return {
    release,
    settleWith: (settled, pending) => {
      if (pending !== undefined) active.pending = pending;
      // Both branches release: a rejection is settlement failing, not the
      // command succeeding, and either way nothing else ever frees this pane.
      void settled.then(release, release);
    },
  };
}

/** Borrow a returned run's reservation while an explicit recovery is in flight. */
export function reservePaneRecovery(
  authority: InputAuthority,
  pane: Pane,
  action: "send_keys" | "respawn_pane",
): { isPending(): boolean; replaced(): void; release(): void } | undefined {
  const key = paneInputKey(authority, pane.id);
  const active = activeInputs.get(key);
  const pending = active?.pending;
  if (active === undefined || pending === undefined || active.recovering) return undefined;
  if (
    action === "send_keys" &&
    (pending.interruptiblePid === undefined || pending.interruptiblePid !== paneProcessId(pane))
  ) {
    return undefined;
  }
  active.recovering = true;
  return {
    isPending: () => !active.finished,
    replaced: () => {
      active.finished = true;
      pending.stop();
    },
    release: () => {
      active.recovering = false;
      if (active.finished && activeInputs.get(key) === active) activeInputs.delete(key);
    },
  };
}

export function isPaneInputConflict(
  reservation: Pick<FramedCommandReservation, "release"> | PaneInputConflict,
): reservation is PaneInputConflict {
  return "paneId" in reservation;
}

/** Reserve a pane until the command's framing proves that it settled. */
export function reserveFramedCommand(
  authority: InputAuthority,
  paneId: string,
  command: string,
): PaneInputReservation {
  return reservePaneInput(authority, [paneId], "run", JSON.stringify(command.slice(0, 80)));
}

function observedPaneState(
  snapshot: Awaited<ReturnType<ToolContext["snapshot"]>>,
  target: Pane,
): "alive" | "gone" | "unknown" {
  const panes = snapshot.panes.toArray().filter((pane) => pane.id === target.id);
  const first = panes[0];
  if (first === undefined) return "gone";
  if (typeof first.dead !== "boolean" || panes.some((pane) => pane.dead !== first.dead)) {
    return "unknown";
  }
  if (first.dead) return "gone";
  const originalPid = paneProcessId(target);
  const currentPid = paneProcessId(first);
  if (currentPid === undefined || originalPid === undefined || currentPid === originalPid) {
    return "alive";
  }
  return panes.every((pane) => paneProcessId(pane) === currentPid) ? "gone" : "unknown";
}

function localProcessEnded(rawPid: string): boolean {
  if (!/^[1-9][0-9]*$/u.test(rawPid)) return false;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function capturedPaneState(
  context: ToolContext,
  pane: Pane,
  authority: InputAuthority | undefined,
  signal: AbortLike,
): Promise<"alive" | "gone" | "unknown"> {
  try {
    if (authority !== undefined && typeof context.observeInput === "function") {
      const current = await context.observeInput(signal);
      if (!sameInputAuthority(authority, current.authority)) return "gone";
      return observedPaneState(current.snapshot, pane);
    }
    return observedPaneState(await context.snapshot(signal), pane);
  } catch {
    return authority !== undefined && localProcessEnded(authority.pid) ? "gone" : "unknown";
  }
}

/** Run the shared framing with this server's input authority and live pane tail. */
export async function runFramedCommand(
  context: ToolContext,
  pane: Pane,
  command: string,
  timeoutMs: number | undefined,
  signal?: AbortLike,
  suppressHistory = true,
  beforeDispatch?: (
    signal: AbortLike,
  ) => Promise<Pane | { readonly dialect: ShellDialect; readonly pane: Pane }>,
  authority?: InputAuthority,
): Promise<FramedResult> {
  let dispatchedPane = pane;
  const { pending, ...result } = await runFramedShellCommand(
    pane,
    command,
    {
      ...(signal === undefined ? {} : { signal }),
      suppressHistory,
      timeoutMs: effectiveWaitMs(context.policy, timeoutMs),
    },
    {
      ...(beforeDispatch === undefined ? {} : { beforeDispatch }),
      buffers: context.tmux,
      checkPane: (request) => capturedPaneState(context, dispatchedPane, authority, request),
      dispatch: (target, keys, request) => {
        dispatchedPane = target;
        return dispatchPaneKeys(target, keys, {
          ...(authority === undefined ? {} : { identity: authority }),
          literal: true,
          ...request,
        });
      },
      openTranscript: async (request) => {
        if (!context.policy.liveEnabled) return undefined;
        const tail = await context.hub.tail(pane.format.session_id, pane.id, request);
        if (tail === undefined) return undefined;
        const cursor = tail.cursor;
        return {
          changed: (timeout, stop) => tail.changed(timeout, stop),
          ended: () => tail.endReason !== undefined,
          read: () => tail.read(cursor),
        };
      },
      settlementProbeTimeoutMs: context.policy.commandTimeoutMs,
    },
  );
  if (pending === undefined) return result;
  return {
    ...result,
    pending: {
      interruptiblePid:
        result.outcome === "timed_out" && pending.startObserved
          ? paneProcessId(dispatchedPane)
          : undefined,
      stop: () => pending.stop(),
    },
  };
}
