/**
 * What every tool is handed: the server, the limits, and the live connections.
 *
 * Assembled once per process. Tools take a snapshot each rather than sharing
 * one, so two concurrent calls observe their own instants instead of racing on
 * mutable state.
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AbortLike, ServerSnapshot } from "libtmux";
import type { Server } from "libtmux/server";
import {
  readCallerEnvironment,
  readServerAuthority,
  resolveCallerIdentity,
  type CallerEnvironment,
  type CallerIdentity,
  type ServerAuthority,
} from "./caller.js";
import { LiveHub } from "./live.js";
import type { LiveTail } from "./live_tail.js";
import type { Policy } from "./policy.js";
import { fail } from "./results.js";
import { pinTmuxRoute, type PinnedTmuxRoute } from "./route.js";

export interface ToolContext {
  readonly hub: LiveHub;
  identity(snapshot: ServerSnapshot): Promise<CallerIdentity>;
  observeInput(signal?: AbortLike): Promise<PaneInputObservation>;
  readonly policy: Policy;
  readonly route: PinnedTmuxRoute;
  snapshot(signal?: AbortLike): Promise<ServerSnapshot>;
  readonly tmux: Server;
}

export interface InputAuthority extends ServerAuthority {
  readonly routeSelector: string;
}

export interface PaneInputObservation {
  readonly authority: InputAuthority;
  readonly identity: CallerIdentity;
  readonly snapshot: ServerSnapshot;
}

export function sameInputAuthority(left: InputAuthority, right: InputAuthority): boolean {
  return (
    left.endpointDevice === right.endpointDevice &&
    left.endpointInode === right.endpointInode &&
    left.routeSelector === right.routeSelector &&
    left.socketPath === right.socketPath &&
    left.pid === right.pid &&
    left.startTime === right.startTime
  );
}

export function createContext(
  tmux: Server,
  policy: Policy,
  caller: CallerEnvironment = readCallerEnvironment(),
): ToolContext & { close(): Promise<void> } {
  const route = pinTmuxRoute(tmux);
  const hub = new LiveHub(tmux, { connectTimeoutMs: policy.commandTimeoutMs });
  const snapshot = (signal?: AbortLike): Promise<ServerSnapshot> =>
    tmux.snapshot(signal === undefined ? {} : { signal });
  const authority = async (signal?: AbortLike): Promise<InputAuthority> => ({
    ...(await readServerAuthority(tmux, signal)),
    routeSelector: route.selector,
  });
  return {
    close: () => hub.close(),
    hub,
    identity: (snapshot) => resolveCallerIdentity(tmux, snapshot, caller),
    observeInput: async (signal) => {
      const before = await authority(signal);
      const observed = await snapshot(signal);
      const after = await authority(signal);
      if (!sameInputAuthority(before, after)) {
        throw new Error("tmux daemon identity changed while observing pane input state");
      }
      return {
        authority: before,
        identity: await resolveCallerIdentity(tmux, observed, caller, before),
        snapshot: observed,
      };
    },
    policy,
    route,
    snapshot,
    tmux,
  };
}

/**
 * Refuse a cursor that belongs to a different stream.
 *
 * The alternative is the worst answer this server can give: "nothing new",
 * forever, about a pane that is printing. Saying where the stream actually is
 * makes the next call the right one.
 */
export function requireLiveCursor(
  tail: LiveTail,
  from: string | undefined,
  paneId: string,
): CallToolResult | undefined {
  if (tail.endReason !== undefined) {
    const lost = tail.endReason === "events_dropped";
    return fail({
      hint: "Omit cursor to open a fresh stream. This cursor has expired.",
      reason: lost
        ? `The live stream for pane ${paneId} lost events before this read, so its output is incomplete.`
        : `The live stream for pane ${paneId} ended before this read (${tail.endReason}).`,
    });
  }
  const problem = tail.cursorProblem(from);
  if (problem === undefined) return undefined;
  const detail =
    problem.kind === "ahead"
      ? `is ${String(problem.bytes)} byte${problem.bytes === 1 ? "" : "s"} past this stream`
      : problem.kind === "different_stream"
        ? "belongs to another pane or an earlier stream"
        : "is not a cursor this server issued";
  return fail({
    hint:
      "Omit cursor to start from what the pane shows now, then pass back the cursor " +
      "you are handed. A cursor does not carry across panes, or across a dropped " +
      "control connection.",
    reason: `Cursor ${String(from)} ${detail}; pane ${paneId} is now at ${tail.cursor}.`,
  });
}
