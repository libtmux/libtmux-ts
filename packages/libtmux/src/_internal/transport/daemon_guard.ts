import type { DaemonGuard, GuardedTmuxRequest, TmuxCommand } from "../../engine.js";
import { TmuxServerRestartedError, TmuxTransportError } from "../../errors.js";
import { validateInvocation } from "./invocation.js";
import { quoteCommand } from "./lexer.js";
import { refusedUnknownCommand, uniqueUnknownCommand } from "./refusal.js";
import type { CommandRequest, RawCommandResult } from "./types.js";

export type { DaemonGuard } from "../../engine.js";

// Retain the checked command only while its public restart error is alive.
const refusedCommands = new WeakMap<TmuxServerRestartedError, TmuxCommand>();

/** A generic restart error or another request's refusal cannot justify a retry. */
export function refusedByDaemonGuard(
  error: unknown,
  first: TmuxCommand,
): error is TmuxServerRestartedError {
  if (!(error instanceof TmuxServerRestartedError) || error.delivery !== "not_started")
    return false;
  const refused = refusedCommands.get(error);
  return refused?.length === first.length && first.every((arg, i) => arg === refused[i]);
}

/** Whether two readings describe the same running daemon. */
export function sameDaemon(left: DaemonGuard, right: DaemonGuard): boolean {
  return left.pid === right.pid && left.startTime === right.startTime;
}

/** A raw tmux id, alone or as the session part of an exact placement. */
const TMUX_ID = /^[%@$]\d+(?::.*)?$/u;
export const OWNERSHIP_GENERATION_OPTION = "@libtmux_owner_generation";

/** Whether an argv addresses an object by an id only its own daemon can resolve. */
export function carriesTmuxId(args: readonly string[]): boolean {
  return args.some((argument) => TMUX_ID.test(argument));
}

/** The condition that is true only on the daemon a handle was read from. */
export function daemonCondition(daemon: DaemonGuard): string {
  const identity = `#{==:#{pid}/#{start_time},${daemon.pid}/${daemon.startTime}}`;
  return daemon.generation === undefined
    ? identity
    : `#{&&:${identity},#{==:#{${OWNERSHIP_GENERATION_OPTION}},${daemon.generation}}}`;
}

/**
 * Wrap an already-serialized command list so tmux runs all of it or none.
 *
 * The list stays one list inside the branch, so a failure part-way through
 * still removes what follows it — the semantics a sequence documents. Guarding
 * each command separately would lose that: an error inside an `if-shell` branch
 * does not reach commands outside it.
 */
function guardedChain(
  chain: string,
  daemon: DaemonGuard,
  refusal: string = uniqueUnknownCommand("daemon-restarted"),
): TmuxCommand {
  return Object.freeze(["if-shell", "-F", daemonCondition(daemon), chain, quoteCommand([refusal])]);
}

/**
 * Prepare a request and the detector for its exact refusal command.
 *
 * The random command must stay paired with its detector. Recognising any value
 * with the same prefix would misclassify an ordinary unknown command as a
 * daemon restart.
 */
export function guardRequest(request: CommandRequest): GuardedTmuxRequest {
  validateInvocation(request);
  const daemon = request.daemonGuard;
  if (daemon === undefined) {
    return Object.freeze({ request, checkResult: (result: RawCommandResult) => result });
  }
  if (request.stdin !== undefined) {
    throw new TmuxTransportError("a daemon-guarded command cannot carry stdin", {
      delivery: "not_started",
      kind: "protocol",
    });
  }
  const refusal = uniqueUnknownCommand("daemon-restarted");
  const first: TmuxCommand = [...request.commands[0]];
  const chain = request.commands.map((command) => quoteCommand(command)).join(" ; ");
  const commands: readonly [TmuxCommand] = Object.freeze([guardedChain(chain, daemon, refusal)]);
  const guarded: CommandRequest = Object.freeze({
    ...request,
    commands,
  });
  return Object.freeze({
    request: guarded,
    checkResult(result: RawCommandResult): RawCommandResult {
      if (refusedUnknownCommand(refusal, result, first[0])) {
        const error = new TmuxServerRestartedError(
          "tmux refused the command because its daemon check failed",
          {
            subcommand: first[0],
          },
        );
        refusedCommands.set(error, first);
        throw error;
      }
      return result;
    },
  });
}
