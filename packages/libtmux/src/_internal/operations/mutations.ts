import { setTimeout as delay } from "node:timers/promises";
import type { CommandOptions } from "../../common.js";
import { TmuxCommandError, TmuxTransportError, VersionTooLowError } from "../../errors.js";
import type { Pane } from "../../pane.js";
import type { Server } from "../../server.js";
import type { Session } from "../../session.js";
import type {
  NewSessionOptions,
  NewWindowOptions,
  PlannedOperation,
  SplitOptions,
} from "../../types.js";
import type { Window } from "../../window.js";
import { decodeBackslashReplace } from "../codec/backslash_replace.js";
import type { RuntimeContext } from "../runtime/context.js";
import { daemonProbe, interpretProbe, requireCoreVersion } from "../support/versions.js";
import { runCommand } from "./command.js";
import {
  planKill,
  planKillPaneIfUnshared,
  planNewSession,
  planNewWindow,
  planSplitWindow,
  resolvePlan,
} from "./plans.js";
import { connectionArguments } from "./request.js";
import { buildServerSnapshot } from "./snapshot.js";

/**
 * Run one planned operation on its own, resolving what it made into a handle.
 *
 * The same description a batch would carry, spent on a single command: the
 * arguments go out, a snapshot comes back, and the plan reads its result from
 * it. Running one this way costs the snapshot that a batch would have shared,
 * which is the whole of the difference between the two.
 *
 * `options` reaches the command; its `signal` reaches that snapshot too,
 * because a caller who passed one means it for the create as a whole. A
 * snapshot takes no `timeoutMs` of its own — the server's applies. Dropping
 * either typed exactly like honouring it: `newSession({ signal })` ran
 * against an already-aborted signal and reported success.
 */
async function runPlan<T>(
  server: Server,
  runtime: RuntimeContext,
  plan: PlannedOperation<T> & {
    explainSnapshotFailure?: (cause: unknown, lines: readonly string[]) => unknown;
  },
  options: CommandOptions = {},
): Promise<T> {
  const lines = await runCommand(runtime, plan.argv, options);
  const snapshot = await buildServerSnapshot(server, runtime, options.signal).catch(
    (error: unknown) => {
      throw plan.explainSnapshotFailure?.(error, lines) ?? error;
    },
  );
  return resolvePlan(plan, snapshot, lines);
}

export function newSession(
  server: Server,
  runtime: RuntimeContext,
  options: NewSessionOptions = {},
): Promise<Session> {
  return runPlan(server, runtime, planNewSession(options), options);
}

export function newWindow(
  server: Server,
  runtime: RuntimeContext,
  sessionId: string | null,
  options: NewWindowOptions = {},
): Promise<Window> {
  return runPlan(server, runtime, planNewWindow(sessionId, options), options);
}

export function splitWindow(
  server: Server,
  runtime: RuntimeContext,
  target: string | null,
  options: SplitOptions = {},
): Promise<Pane> {
  return runPlan(server, runtime, planSplitWindow(target, options), options);
}

export async function killTarget(
  runtime: RuntimeContext,
  command: "kill-pane" | "kill-session" | "kill-window",
  target: string | null,
): Promise<void> {
  await runCommand(runtime, planKill(command, target).argv);
}

/** Destroy a pane only while no other placement exposes its window. */
export async function killPaneIfWindowUnshared(
  runtime: RuntimeContext,
  target: string,
): Promise<void> {
  await runCommand(runtime, planKillPaneIfUnshared(target).argv);
}

export async function killServer(runtime: RuntimeContext): Promise<void> {
  const deadline =
    runtime.timeoutMs === undefined ? undefined : performance.now() + runtime.timeoutMs;
  const budget = (delivery: "not_started" | "replied"): { timeoutMs?: number } => {
    if (deadline === undefined) return {};
    const timeoutMs = Math.ceil(deadline - performance.now());
    if (timeoutMs <= 0) {
      throw new TmuxTransportError("timed out stopping tmux", {
        delivery,
        kind: "timeout",
        subcommand: "kill-server",
      });
    }
    return { timeoutMs };
  };
  const probe = async (options: { timeoutMs?: number }) => {
    const { marker, request } = daemonProbe({
      environment: runtime.connection.environment,
      executable: runtime.connection.executable,
      globalArgs: connectionArguments(runtime.connection),
      ...options,
    });
    return { marker, result: await runtime.endpointTransport.execute(request) };
  };

  const before = await probe(budget("not_started"));
  const original = interpretProbe(before.result, before.marker);
  if (original.kind === "absent") {
    throw new TmuxCommandError({
      args: ["kill-server"],
      exitCode: 1,
      stderr: [original.reason],
      stdout: [],
    });
  }
  const { daemon, rawVersion } = original.reading;
  requireCoreVersion(rawVersion);
  await runCommand(runtime, ["kill-server"], { daemon, ...budget("not_started") });

  // During shutdown tmux closes new peers and can send an empty exit to ones
  // it had already accepted.
  for (;;) {
    const remaining = budget("replied");
    try {
      // eslint-disable-next-line no-await-in-loop -- shutdown observations are sequential.
      const { marker, result } = await probe(remaining);
      const stderr = decodeBackslashReplace(result.stderr).trimEnd();
      const closing =
        result.signal === null &&
        result.stdout.length === 0 &&
        ((result.exitCode === 1 && stderr === "server exited unexpectedly") ||
          (result.exitCode === 0 && stderr === ""));
      if (!closing) {
        const current = interpretProbe(result, marker);
        if (
          current.kind === "absent" ||
          current.reading.daemon.pid !== daemon.pid ||
          current.reading.daemon.startTime !== daemon.startTime
        )
          return;
      }
    } catch (error) {
      if (error instanceof VersionTooLowError) return;
      throw new TmuxTransportError("could not confirm tmux shutdown", {
        cause: error,
        delivery: "replied",
        kind: error instanceof TmuxTransportError ? error.kind : "protocol",
        subcommand: "kill-server",
      });
    }
    // eslint-disable-next-line no-await-in-loop -- wait for the listener before its next probe.
    await delay(Math.min(25, budget("replied").timeoutMs ?? 25));
  }
}
