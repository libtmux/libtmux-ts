import { setTimeout as delay } from "node:timers/promises";
import type { CommandOptions } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import {
  isServerGone,
  TmuxCommandError,
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
} from "../../errors.js";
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
import {
  interpretProbe,
  probeDaemon,
  readDaemonProbe,
  requireCoreVersion,
} from "../support/versions.js";
import { sameDaemon } from "../transport/daemon_guard.js";
import { endpointFailure } from "../transport/refusal.js";
import { isColdEndpoint, runCommand } from "./command.js";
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
 * A batch checks its daemon across commands. A direct creation needs the
 * identity in the reply itself, since `new-session` can start the daemon.
 * Remove those fields before giving the plan its original result.
 *
 * `options` reaches the command; its `signal` and remaining `timeoutMs` budget
 * reach the follow-up snapshot too, because a caller who passed them means them
 * for the create as a whole (`null` clears the snapshot deadline as well).
 */
async function runPlan<T>(
  server: Server,
  runtime: RuntimeContext,
  plan: PlannedOperation<T> & {
    explainSnapshotFailure?: (cause: unknown, lines: readonly string[]) => unknown;
  },
  options: CommandOptions = {},
): Promise<T> {
  const deadline =
    options.timeoutMs === undefined || options.timeoutMs === null
      ? undefined
      : performance.now() + options.timeoutMs;
  const argv = [...plan.argv];
  const flagIndex = argv.indexOf("-F");
  if (flagIndex === -1 || flagIndex + 1 >= argv.length) {
    throw new TmuxTransportError("creation plan is missing -F format argument", {
      kind: "protocol",
      delivery: "not_started",
      subcommand: argv[0] ?? "",
    });
  }
  const formatIndex = flagIndex + 1;
  // A partial start time can still look like a number. Require the final dot.
  argv[formatIndex] = `${argv[formatIndex]}\t#{pid}\t#{start_time}\t.`;
  const [creation = "", ...rest] = await runCommand(runtime, argv, options);
  const fields = creation.split("\t");
  const end = fields.pop();
  const startTime = fields.pop() ?? "";
  const pid = fields.pop() ?? "";
  if (end !== "." || !/^[1-9]\d*$/u.test(pid) || !/^[1-9]\d*$/u.test(startTime) || !fields[0]) {
    throw new TmuxTransportError("tmux returned an invalid creation identity", {
      kind: "protocol",
      delivery: "replied",
      subcommand: argv[0] ?? "",
    });
  }
  const lines = [fields.join("\t"), ...rest];
  let snapshotTimeoutMs: number | null | undefined;
  if (options.timeoutMs === null) {
    snapshotTimeoutMs = null;
  } else if (deadline !== undefined) {
    const remainingMs = Math.ceil(deadline - performance.now());
    if (remainingMs <= 0) {
      throw new TmuxTransportError("timed out reading snapshot after creation", {
        delivery: "replied",
        kind: "timeout",
        subcommand: plan.argv[0] ?? "",
      });
    }
    snapshotTimeoutMs = remainingMs;
  }
  const snapshot = await buildServerSnapshot(
    server,
    runtime,
    options.signal,
    snapshotTimeoutMs,
  ).catch((error: unknown) => {
    throw plan.explainSnapshotFailure?.(error, lines) ?? error;
  });
  if (!sameDaemon({ pid, startTime }, snapshot.daemonIdentity)) {
    throw new TmuxServerRestartedError(
      "tmux restarted after creation and before the new handle could be resolved",
      { delivery: "replied", subcommand: plan.argv[0] ?? "" },
    );
  }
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
  target: string | Pane | Window | null,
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

export async function killServer(
  runtime: RuntimeContext,
  target: "daemon" | "private-socket" = "daemon",
): Promise<void> {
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
  const endpoint = {
    environment: runtime.connection.environment,
    executable: runtime.connection.executable,
    globalArgs: connectionArguments(runtime.connection),
  };

  let daemon: DaemonGuard | undefined;
  let delivery: "not_started" | "replied" = "not_started";
  try {
    const original = await probeDaemon(runtime.endpointTransport, {
      ...endpoint,
      ...budget("not_started"),
    });
    if (original.kind === "absent") {
      if (target === "private-socket") return;
      throw new TmuxCommandError({
        args: ["kill-server"],
        endpointFailure: "absent",
        exitCode: 1,
        stderr: [original.reason],
        stdout: [],
      });
    }
    requireCoreVersion(original.reading.rawVersion);
    daemon = original.reading.daemon;
    await runCommand(runtime, ["kill-server"], { daemon, ...budget("not_started") });
    delivery = "replied";
  } catch (error) {
    if (target !== "private-socket" || !isServerGone(error)) throw error;
    if (isColdEndpoint(error)) return;
    // A closing daemon can reject new peers while a foreground job still runs.
  }

  // During shutdown tmux closes new peers and can send an empty exit to ones
  // it had already accepted.
  for (;;) {
    const remaining = budget(delivery);
    try {
      // eslint-disable-next-line no-await-in-loop -- shutdown observations are sequential.
      const { marker, result } = await readDaemonProbe(runtime.endpointTransport, {
        ...endpoint,
        ...remaining,
      });
      const stderr = decodeBackslashReplace(result.stderr).trimEnd();
      const closing =
        result.signal === null &&
        result.stdout.length === 0 &&
        (endpointFailure(result, stderr) === "exited" || (result.exitCode === 0 && stderr === ""));
      if (!closing) {
        const current = interpretProbe(result, marker);
        if (current.kind === "absent") return;
        if (
          daemon === undefined ||
          current.reading.daemon.pid !== daemon.pid ||
          current.reading.daemon.startTime !== daemon.startTime
        ) {
          if (target === "private-socket")
            throw new Error("the private socket still has a listener");
          return;
        }
      }
    } catch (error) {
      if (target === "daemon" && error instanceof VersionTooLowError) return;
      throw new TmuxTransportError("could not confirm tmux shutdown", {
        cause: error,
        delivery,
        kind: error instanceof TmuxTransportError ? error.kind : "protocol",
        subcommand: "kill-server",
      });
    }
    // eslint-disable-next-line no-await-in-loop -- wait for the listener before its next probe.
    await delay(Math.min(25, budget(delivery).timeoutMs ?? 25));
  }
}
