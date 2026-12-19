/**
 * Running tmux somewhere other than this machine's `tmux`.
 *
 * Every layer above builds on one operation: run a structured invocation and
 * return its bytes and status. Global flags stay distinct from commands,
 * `guardRequest` prevents stale-daemon execution, and `endpoint` distinguishes
 * servers sharing a socket path.
 *
 * `Server.watch` and `Server.connect` refuse on an engine because both hold a
 * local `tmux -C attach` process open.
 */

import { guardRequest as guardRequestInternal } from "./_internal/transport/daemon_guard.js";
import {
  flattenInvocation as flattenInvocationInternal,
  MAX_PACKED_ARGV_BYTES as MAX_PACKED_ARGV_BYTES_INTERNAL,
  MAX_PACKED_ARGV_COUNT as MAX_PACKED_ARGV_COUNT_INTERNAL,
} from "./_internal/transport/invocation.js";
import type { AbortLike } from "./types.js";

/**
 * Making a command refuse to run on a daemon that is not the one it was read
 * from.
 *
 * A restarted daemon reissues ids from `%0`, so checking first leaves a race.
 * `if-shell -F` expands `pid` and `start_time` inside tmux's command queue and
 * inserts the guarded command immediately after with no gap. On mismatch, the
 * else branch runs a freshly named unknown command (128-bit suffix) so refusal
 * stays distinguishable from a command that printed nothing.
 */
export type DaemonGuard = {
  readonly pid: string;
  readonly startTime: string;
  /** The ownership generation recorded on this daemon, when a scope holds one. */
  readonly generation?: string;
};

/** One nonempty tmux command, before command-list separators are inserted. */
export type TmuxCommand = readonly [name: string, ...args: string[]];

/**
 * What an engine is asked to run: one ordered command list, and the daemon it
 * must still be talking to.
 *
 * tmux runs a command list until one fails and discards the rest, so the list
 * is the unit of atomicity a caller gets. The daemon guard is what stops a
 * raw tmux id being applied to whatever a restarted server reissued it to.
 */
export type TmuxInvocationRequest = {
  /** Nonempty commands tmux receives as one ordered command list. */
  readonly commands: readonly [TmuxCommand, ...TmuxCommand[]];
  /**
   * Refuse this invocation unless tmux is still the daemon named here.
   *
   * Set when the argv carries a raw tmux id, which a restarted daemon reissues
   * to something else. A spawning transport honours it by wrapping the whole
   * command list in `if-shell -F`.
   */
  readonly daemonGuard?: DaemonGuard;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly executable: string;
  /** Flags interpreted by the tmux client before the first command. */
  readonly globalArgs: readonly string[];
  /** Require the engine to return stdout without a text protocol changing it. */
  readonly rawOutput?: true;
  /** Cancel the whole invocation, never one command within it. */
  readonly signal?: AbortLike;
  /**
   * Bytes to write to the command's standard input.
   *
   * Caller-facing `CommandOptions` accepts text or bytes. The library
   * encodes text before it reaches the engine seam, so an engine receives only
   * the normalized `Uint8Array` form. Only an unguarded, one-command
   * invocation may carry stdin.
   */
  readonly stdin?: Uint8Array;
  /** A positive timer-safe integer when the request has a deadline. */
  readonly timeoutMs?: number;
};

/** A daemon-guarded request paired with its exact refusal detector. */
export type GuardedTmuxRequest = {
  readonly request: TmuxInvocationRequest;
  /**
   * Return the complete reply, or throw `TmuxServerRestartedError` for the
   * matching refusal. Conflicting output or status leaves delivery
   * indeterminate and raises `TmuxTransportError`.
   */
  readonly checkResult: (result: TmuxCommandResult) => TmuxCommandResult;
};

/**
 * The tmux client's exit status and output.
 *
 * The client exited successfully if `exitCode` is zero and `signal` is
 * `null`. If a command fails, check `stderr` for details. Earlier commands
 * in the same list may already have run.
 */
export type TmuxCommandResult = {
  readonly cmd: readonly string[];
  readonly exitCode: number;
  /**
   * The signal that ended the process, as a plain string.
   *
   * Not `NodeJS.Signals`: these declarations are gated to compile with no
   * ambient Node types, and this one is reachable from the package root.
   */
  readonly signal: string | null;
  readonly stderr: Uint8Array;
  readonly stdout: Uint8Array;
};

/**
 * What runs a tmux command for a server.
 *
 * Keep each request as one invocation with its ordered command list; apply
 * environment, stdin, signal, and timeout once to the whole invocation.
 * Run version probes (`run-shell -C`) and `if-shell -F` version fences like
 * ordinary commands, keeping stdin for the command after the fence.
 *
 * Honour `daemonGuard` via `guardRequest` (or bind the engine to one daemon)
 * so stale handles cannot act on a restarted daemon.
 */
export type TmuxEngine = {
  /**
   * Where this engine reaches tmux, as one comparable string.
   *
   * The socket is not the address when an engine is in play: `/tmp/tmux-1000/x`
   * on two machines is two daemons, and comparing servers by socket alone
   * reports them as one. Anything stable and distinct will do — `ssh://host`,
   * a container id, a URL.
   *
   * Optional because only comparison needs it. An engine that leaves it unset
   * is never reported equal to another engine, which is the answer that cannot
   * be wrong when the reach is unknown.
   */
  readonly endpoint?: string;
  execute(request: TmuxInvocationRequest): Promise<TmuxCommandResult>;
};

/**
 * How much of one command a tmux client may hand the server.
 *
 * `client.c` packs the command into a single imsg, and OpenBSD's imsg — and
 * tmux's bundled copy — fix the frame at 16KB. A 16-byte header and the
 * four-byte argument count come out of that, leaving this for the command
 * itself. Global flags and the executable are not packed and do not count.
 *
 * It applies to engines that launch a tmux client with argv; an engine with a
 * different wire protocol must enforce that protocol's own bound.
 */
export const MAX_PACKED_ARGV_BYTES: 16_364 = MAX_PACKED_ARGV_BYTES_INTERNAL;

/**
 * How many arguments of one command a tmux client may hand the server.
 *
 * The other half of the same refusal, and reachable well inside the byte
 * bound: a thousand short arguments are a few kilobytes. tmux 3.7 and later
 * parse 1000 and refuse 1001; older supported releases carry no such check.
 * This package enforces it everywhere, so one invocation means one thing.
 */
export const MAX_PACKED_ARGV_COUNT: 1000 = MAX_PACKED_ARGV_COUNT_INTERNAL;

/** Flatten a validated request into the argv accepted by tmux. */
export const flattenInvocation: (request: TmuxInvocationRequest) => readonly string[] =
  flattenInvocationInternal;

/**
 * Prepare a request so tmux itself refuses it on the wrong daemon.
 *
 * Run the returned `request` and pass the entire reply to its `checkResult`.
 * The check recognizes only this request's random command. A guarded request
 * with stdin is rejected because an `if-shell` branch cannot read the spawning
 * client's stdin.
 */
export const guardRequest: (request: TmuxInvocationRequest) => GuardedTmuxRequest =
  guardRequestInternal;
