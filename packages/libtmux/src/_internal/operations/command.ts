import type { CommandOptions, CommandResult } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import {
  LibTmuxError,
  TmuxCommandError,
  TmuxServerRestartedError,
  TmuxTransportError,
} from "../../errors.js";
import type { TmuxVersionProbe } from "../../types.js";
import { lastObservedDaemon, observeDaemonRefusal } from "../runtime/context.js";
import type { RuntimeContext } from "../runtime/context.js";
import {
  executableProbe,
  executableVersion,
  probeDaemon,
  requireCoreVersion,
} from "../support/versions.js";
import { reachesUnboundedCommand } from "../transport/bounded_transport.js";
import { carriesTmuxId } from "../transport/daemon_guard.js";
import type { CommandScheduling, RawCommandResult } from "../transport/types.js";
import {
  adaptRawResult,
  connectionArguments,
  prepareCommandRequest,
  prepareInvocationRequest,
} from "./request.js";

/** Encode a literal for a tmux argument that expands formats. */
export function literalFormat(value: string): string {
  return value.replaceAll("#", "##");
}

/**
 * The deadline one invocation runs under.
 *
 * The call's own wins, `null` meaning none. Otherwise the server's applies,
 * unless a command in the invocation waits on a person: a default would cut
 * them off mid-prompt. One such command exempts the whole invocation, where
 * the `maxInFlight` rule needs the invocation to end in one — a deadline kills
 * the process, which ends every command in it.
 */
function deadlineFor(
  runtime: RuntimeContext,
  commands: readonly (readonly string[])[],
  timeoutMs: number | null | undefined,
): number | undefined {
  if (timeoutMs !== undefined) return timeoutMs ?? undefined;
  const waitsOnPerson = commands.some(
    ([name]) => name !== undefined && reachesUnboundedCommand(name),
  );
  return waitsOnPerson ? undefined : runtime.timeoutMs;
}

/** Options for a command meant for one daemon, whichever this runtime last reached. */
export interface PinnedCommandOptions extends CommandOptions {
  /**
   * The daemon the command's targets belong to: tmux refuses it on any other,
   * whether or not it names them by id. Without it, a command naming a raw id
   * is guarded by the daemon this runtime last observed.
   */
  readonly daemon?: DaemonGuard | undefined;
}

/** The daemon a command must run on, if any. */
function guardFor(
  runtime: RuntimeContext,
  args: readonly string[],
  pinned: DaemonGuard | undefined,
): DaemonGuard | undefined {
  return pinned ?? (carriesTmuxId(args) ? lastObservedDaemon(runtime) : undefined);
}

async function executeCommand(
  runtime: RuntimeContext,
  args: readonly string[],
  options: PinnedCommandOptions,
  rawOutput = false,
): Promise<RawCommandResult> {
  const { timeoutMs, ...rest } = options;
  const deadline = deadlineFor(runtime, [args], timeoutMs);
  const daemon = guardFor(runtime, args, options.daemon);
  let raw: RawCommandResult;
  try {
    raw = await runtime.transport.execute(
      prepareCommandRequest(runtime.connection, args, {
        ...rest,
        ...(daemon === undefined ? {} : { daemonGuard: daemon }),
        ...(deadline === undefined ? {} : { timeoutMs: deadline }),
        ...(rawOutput ? { rawOutput: true as const } : {}),
      }),
    );
  } catch (error) {
    if (error instanceof TmuxServerRestartedError) observeDaemonRefusal(runtime, daemon);
    throw error;
  }
  if (raw.exitCode !== 0) {
    const result = adaptRawResult(raw);
    const target = args.indexOf("-t");
    throw new TmuxCommandError({
      args,
      exitCode: result.exitCode,
      stderr: result.stderr,
      stdout: result.stdout,
      ...(target === -1 ? {} : { target: args[target + 1] }),
    });
  }
  return raw;
}

/**
 * Run one tmux command and return its stdout lines, raising on failure.
 *
 * Operations that only care about success ignore the return value. Reporting
 * tmux's own stderr rather than a synthesized message keeps the cause visible;
 * tmux is far more specific about why a target or option was rejected than any
 * wrapper could be.
 *
 * A command addressing an object by its raw id carries the daemon that id was
 * read from, so tmux refuses it after a restart rather than applying it to
 * whatever now holds that id. The check is inside tmux's command queue, which
 * is the only place with no gap between asking and acting.
 */
export async function runCommand(
  runtime: RuntimeContext,
  args: readonly string[],
  options: PinnedCommandOptions = {},
): Promise<readonly string[]> {
  return (await runCommandResult(runtime, args, options)).stdout;
}

/** Run one guarded command while retaining its native result for an operation report. */
export async function runCommandResult(
  runtime: RuntimeContext,
  args: readonly string[],
  options: PinnedCommandOptions = {},
): Promise<CommandResult> {
  return adaptRawResult(await executeCommand(runtime, args, options));
}

/** Run one tmux command and return its unmodified stdout bytes. */
export async function runCommandBytes(
  runtime: RuntimeContext,
  args: readonly string[],
  options: PinnedCommandOptions = {},
): Promise<Uint8Array> {
  return new Uint8Array((await executeCommand(runtime, args, options, true)).stdout);
}

/**
 * Run several tmux commands as one invocation, raising on the first failure.
 *
 * tmux runs them in order on its own command queue, so nothing interleaves
 * between them. That is what a caller reaches for when two commands have to
 * describe one state change — the state cannot be observed halfway.
 */
export async function runCommands(
  runtime: RuntimeContext,
  commands: readonly (readonly string[])[],
  options: PinnedCommandOptions = {},
  startup?: "no-start",
): Promise<readonly string[]> {
  return (await runCommandsResult(runtime, commands, options, undefined, startup)).stdout;
}

/** Run one guarded invocation while retaining its native result. */
export async function runCommandsResult(
  runtime: RuntimeContext,
  commands: readonly (readonly string[])[],
  options: PinnedCommandOptions = {},
  scheduling?: CommandScheduling,
  startup?: "no-start",
): Promise<CommandResult> {
  const { timeoutMs, ...rest } = options;
  const deadline = deadlineFor(runtime, commands, timeoutMs);
  const flat = commands.flat();
  const daemon = guardFor(runtime, flat, options.daemon);
  let raw: RawCommandResult;
  try {
    raw = await runtime.transport.execute(
      prepareInvocationRequest(
        runtime.connection,
        commands,
        {
          ...rest,
          ...(daemon === undefined ? {} : { daemonGuard: daemon }),
          ...(deadline === undefined ? {} : { timeoutMs: deadline }),
        },
        startup,
      ),
      scheduling,
    );
  } catch (error) {
    if (error instanceof TmuxServerRestartedError) observeDaemonRefusal(runtime, daemon);
    throw error;
  }
  const result = adaptRawResult(raw);
  if (result.exitCode !== 0) {
    const target = flat.indexOf("-t");
    throw new TmuxCommandError({
      args: flat,
      exitCode: result.exitCode,
      stderr: result.stderr,
      stdout: result.stdout,
      ...(target === -1 ? {} : { target: flat[target + 1] }),
    });
  }
  return result;
}

/** Check the daemon or, only when the socket is empty, the executable that would start it. */
export async function probeVersion(
  runtime: RuntimeContext,
  options: CommandOptions = {},
): Promise<TmuxVersionProbe> {
  const timeoutMs =
    options.timeoutMs === undefined ? runtime.timeoutMs : (options.timeoutMs ?? undefined);
  const endpoint = {
    environment: runtime.connection.environment,
    executable: runtime.connection.executable,
    globalArgs: connectionArguments(runtime.connection),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
  const outcome = await probeDaemon(runtime.transport, endpoint);
  if (outcome.kind === "daemon") {
    return Object.freeze({
      source: "daemon",
      version: requireCoreVersion(outcome.reading.rawVersion),
    });
  }
  const result = await runtime.transport.execute(executableProbe(endpoint));
  const version = requireCoreVersion(executableVersion(result, endpoint.executable));
  return Object.freeze({ source: "executable", version });
}

function endpointFailureReason(error: unknown): string {
  if (error instanceof TmuxCommandError) return error.stderr.join("\n").trim();
  if (error instanceof LibTmuxError) return error.message.replace(/^cannot reach tmux: /u, "");
  return "";
}

function absentEndpointReason(reason: string): boolean {
  return (
    reason.startsWith("no server running on ") ||
    (reason.startsWith("error connecting to ") && reason.endsWith(" (No such file or directory)"))
  );
}

/**
 * Whether a command failed only because no daemon is listening on the socket,
 * as opposed to a daemon that answered and refused the command, or a socket a
 * caller has no permission to reach.
 */
export function isColdEndpoint(error: unknown): boolean {
  return absentEndpointReason(endpointFailureReason(error));
}

/** Whether a command failed because its daemon was gone, before it connected or after. */
export function isServerGone(error: unknown): boolean {
  const reason = endpointFailureReason(error);
  return (
    absentEndpointReason(reason) ||
    (reason === "server exited unexpectedly" &&
      (!(error instanceof TmuxTransportError) || error.kind === "protocol"))
  );
}
