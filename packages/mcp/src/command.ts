import type { AbortLike, Pane } from "libtmux";
import { runFramedShellCommand, type FramedResult } from "libtmux/shell-command";
import { sameInputAuthority, type InputAuthority, type ToolContext } from "./context.js";
import { dispatchPaneKeys } from "./pane_input.js";
import { effectiveWaitMs } from "./policy.js";

export type { FramedResult } from "libtmux/shell-command";

export interface FramedCommandReservation {
  release(): void;
  settleWith(settled: Promise<void>): void;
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
  readonly token: symbol;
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
    if (active !== undefined) return { description: active.description, kind: active.kind, paneId };
  }
  const token = Symbol(description);
  for (const { key } of keys) activeInputs.set(key, { description, kind, token });
  const release = (): void => {
    for (const { key } of keys) {
      if (activeInputs.get(key)?.token === token) activeInputs.delete(key);
    }
  };
  return {
    release,
    settleWith: (settled) => {
      // Both branches release: a rejection is settlement failing, not the
      // command succeeding, and either way nothing else ever frees this pane.
      void settled.then(release, release);
    },
  };
}

export function isPaneInputConflict(
  reservation: PaneInputReservation,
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
  paneId: string,
): "alive" | "gone" | "unknown" {
  const panes = snapshot.panes.toArray().filter((pane) => pane.id === paneId);
  if (panes.length === 0) return "gone";
  const dead = panes[0]?.dead;
  if (typeof dead !== "boolean" || panes.some((pane) => pane.dead !== dead)) return "unknown";
  return dead ? "gone" : "alive";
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
  paneId: string,
  authority: InputAuthority | undefined,
  signal: AbortLike,
): Promise<"alive" | "gone" | "unknown"> {
  try {
    if (authority !== undefined && typeof context.observeInput === "function") {
      const current = await context.observeInput(signal);
      if (!sameInputAuthority(authority, current.authority)) return "gone";
      return observedPaneState(current.snapshot, paneId);
    }
    return observedPaneState(await context.snapshot(signal), paneId);
  } catch {
    return authority !== undefined && localProcessEnded(authority.pid) ? "gone" : "unknown";
  }
}

/** Run the shared framing with this server's input authority and live pane tail. */
export function runFramedCommand(
  context: ToolContext,
  pane: Pane,
  command: string,
  timeoutMs: number | undefined,
  signal?: AbortLike,
  suppressHistory = true,
  beforeDispatch?: (signal: AbortLike) => Promise<Pane>,
  authority?: InputAuthority,
): Promise<FramedResult> {
  return runFramedShellCommand(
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
      checkPane: (request) => capturedPaneState(context, pane.id, authority, request),
      dispatch: (target, keys, request) =>
        dispatchPaneKeys(target, keys, {
          ...(authority === undefined ? {} : { identity: authority }),
          literal: true,
          ...request,
        }),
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
}
