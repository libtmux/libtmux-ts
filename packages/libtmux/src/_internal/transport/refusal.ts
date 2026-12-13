import { randomUUID } from "node:crypto";
import { TmuxTransportError, type TmuxEndpointFailure } from "../../errors.js";
import { decodeBackslashReplace } from "../codec/backslash_replace.js";
import type { RawCommandResult } from "./types.js";

const decoder = new TextDecoder("utf-8", { fatal: false });

/** An unknown tmux command whose name cannot be configured ahead of time. */
export function uniqueUnknownCommand(reason: string): string {
  return `libtmux-${reason}-${randomUUID().replaceAll("-", "")}`;
}

/** Accept a refusal only when the rest of the reply agrees that nothing ran. */
export function refusedUnknownCommand(
  command: string,
  result: RawCommandResult,
  subcommand: string,
): boolean {
  if (result.stderr.length === 0) return false;
  const expected = `unknown command: ${command}`;
  const stderr = decoder.decode(result.stderr);
  if (!stderr.split(/\r?\n/u).includes(expected)) return false;
  if (
    result.exitCode === 1 &&
    result.signal === null &&
    result.stdout.length === 0 &&
    stderr.replace(/\r?\n$/u, "") === expected
  )
    return true;
  throw new TmuxTransportError("tmux returned conflicting evidence about command delivery", {
    delivery: "indeterminate",
    kind: "protocol",
    signal: result.signal,
    stderr: result.stderr,
    stdout: result.stdout,
    subcommand,
  });
}

/** A client can lose its daemon after output. Only an empty reply can establish absence. */
export function endpointFailure(
  result: RawCommandResult,
  stderr: string = decodeBackslashReplace(result.stderr).trimEnd(),
): TmuxEndpointFailure | undefined {
  if (result.signal !== null || result.exitCode !== 1) return undefined;
  if (stderr === "server exited unexpectedly") return "exited";
  if (result.stdout.length !== 0) return undefined;
  if (/^no server running on [^\r\n]+$/u.test(stderr)) return "absent";
  const reason = /^error connecting to [^\r\n]+ \((?<reason>[^\r\n]+)\)$/u.exec(stderr)?.groups
    ?.reason;
  if (reason === undefined) return undefined;
  return reason === "No such file or directory" || reason === "Connection refused"
    ? "absent"
    : "unreachable";
}
