import type { TmuxCommand, TmuxInvocationRequest } from "../../engine.js";
import { TmuxTransportError } from "../../errors.js";

/**
 * The most command bytes tmux will pack into one client message.
 *
 * The frame is 16384 bytes including a 16-byte header and the four-byte
 * argument count, which leaves this. Measured rather than derived: a packed
 * command of 16364 bytes is accepted by 3.3a and 3.7c alike, 16365 through
 * 16380 report `failed to send command`, and more reports `command too long`.
 *
 * What counts is the command alone. tmux parses its own global flags and the
 * executable is the process, so neither reaches the packed payload — charging
 * a caller for a long socket path refused commands tmux would have run.
 */
export const MAX_PACKED_ARGV_BYTES = 16_364;

/**
 * The most arguments tmux will pack into one client message.
 *
 * A separate bound from the byte one, and reachable well inside it: 999
 * arguments spelling short commands are about 6KB.
 *
 * Measured: tmux 3.7 and later parse 1000 packed arguments and refuse 1001 as
 * `command too long`. Releases 3.3a through 3.6b carry no such check and
 * accepted 1599. Enforced on every supported server regardless, because a
 * command the newest tmux refuses is not one this package should build — the
 * cost is refusing a large batch that an older server would have run.
 */
export const MAX_PACKED_ARGV_COUNT = 1000;

/** What tmux counts: every argument plus its terminating NUL. */
function packedArgvBytes(argv: readonly string[]): number {
  let total = 0;
  for (const argument of argv) total += Buffer.byteLength(argument, "utf8") + 1;
  return total;
}

function protocolError(message: string): TmuxTransportError {
  return new TmuxTransportError(message, { delivery: "not_started", kind: "protocol" });
}

/** Snapshot a dynamically built command after proving its nonempty shape. */
export function tmuxCommand(args: readonly string[]): TmuxCommand {
  const [name, ...rest] = args;
  if (name === undefined || name === "") {
    throw protocolError("tmux invocation contains an empty command");
  }
  return Object.freeze([name, ...rest]);
}

/** Whether a command is the version fence that the version check puts ahead of a request. */
export function isVersionFence(command: TmuxCommand | undefined): boolean {
  return (
    command?.length === 5 &&
    command[0] === "if-shell" &&
    command[1] === "-F" &&
    command[3] === "" &&
    /^libtmux-version-[0-9a-f]{32}$/u.test(command[4]!)
  );
}

/** Validate the string and whole-invocation invariants of an engine request. */
export function validateInvocation(request: TmuxInvocationRequest): void {
  if (request.commands.length === 0) throw protocolError("tmux invocation has no commands");
  for (const command of request.commands) {
    if (command.length === 0 || command[0] === "") {
      throw protocolError("tmux invocation contains an empty command");
    }
  }
  const carried =
    request.commands.length === 1 ||
    (request.commands.length === 2 && isVersionFence(request.commands[0]));
  if (request.stdin !== undefined && !carried) {
    throw protocolError("a tmux command list cannot carry stdin");
  }
  if (request.stdin !== undefined && request.daemonGuard !== undefined) {
    throw protocolError("a daemon-guarded invocation cannot carry stdin");
  }
  const generation = request.daemonGuard?.generation;
  if (generation !== undefined && !/^[0-9a-fA-F]{32}$/u.test(generation)) {
    throw protocolError("a daemon ownership generation must be 32 hexadecimal characters");
  }

  const environment = Object.entries(request.environment ?? {}).flatMap(([name, value]) =>
    value === undefined ? [name] : [name, value],
  );
  const daemon =
    request.daemonGuard === undefined
      ? []
      : [request.daemonGuard.pid, request.daemonGuard.startTime];
  for (const command of request.commands) {
    for (const [index, value] of command.entries()) {
      if (typeof value !== "string") {
        const kind = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
        throw new TypeError(
          `${String(command[0])}: argument ${String(index)} must be a string, not ${kind}`,
        );
      }
    }
  }
  const strings = [
    request.executable,
    ...request.globalArgs,
    ...request.commands.flat(),
    ...environment,
    ...daemon,
  ];
  if (strings.some((value) => value.includes("\0"))) {
    throw protocolError("tmux invocation contains NUL");
  }
}

function flattenCommand(command: TmuxCommand): readonly string[] {
  return command.map((argument) =>
    argument.endsWith(";") ? `${argument.slice(0, -1)}\\;` : argument,
  );
}

/** Flatten a structured request while keeping literal and structural semicolons distinct. */
export function flattenInvocation(request: TmuxInvocationRequest): readonly string[] {
  validateInvocation(request);
  return Object.freeze([...request.globalArgs, ...flattenCommands(request.commands)]);
}

/** The command portion, with the separators tmux packs between commands. */
function flattenCommands(commands: TmuxInvocationRequest["commands"]): string[] {
  const argv: string[] = [];
  for (const [index, command] of commands.entries()) {
    if (index > 0) argv.push(";");
    argv.push(...flattenCommand(command));
  }
  return argv;
}

/** What one invocation costs against {@link MAX_PACKED_ARGV_BYTES}. */
export function packedCommandBytes(request: TmuxInvocationRequest): number {
  return packedArgvBytes(flattenCommands(request.commands));
}

/** What one invocation costs against {@link MAX_PACKED_ARGV_COUNT}. */
export function packedCommandCount(request: TmuxInvocationRequest): number {
  return flattenCommands(request.commands).length;
}
