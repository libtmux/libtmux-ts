import { basename } from "node:path";
import type { DaemonGuard } from "../../engine.js";
import {
  TmuxServerRestartedError,
  TmuxTransportError,
  type TmuxEndpointFailure,
  VersionTooLowError,
} from "../../errors.js";
import { decodeBackslashReplace } from "../codec/backslash_replace.js";
import { parseTmuxVersion, releaseAtLeast, type TmuxVersion } from "../runtime/tmux_version.js";
import { refusedByDaemonGuard, sameDaemon } from "../transport/daemon_guard.js";
import { guardFeatures } from "../transport/features.js";
import { flattenInvocation } from "../transport/invocation.js";
import {
  endpointFailure,
  refusedUnknownCommand,
  uniqueUnknownCommand,
} from "../transport/refusal.js";
import { snapshotInvocationRequest } from "../transport/types.js";
import type { CommandRequest, CommandTransport, RawCommandResult } from "../transport/types.js";
import { MINIMUM_TMUX } from "./minimum.js";

export { MINIMUM_TMUX };

/**
 * Accept a version report for ordinary operations, or refuse it.
 *
 * Patch letters count, so `3.3` is below `3.3a`, and a candidate or
 * development build ranks below the release it names, so a 3.3 candidate or
 * `next-3.3` is refused, while either for 3.4 passes.
 */
export function requireCoreVersion(raw: string): TmuxVersion {
  if (!releaseAtLeast(raw, MINIMUM_TMUX)) throw belowMinimum(raw, canParse(raw));
  return parseTmuxVersion(raw);
}

/** A version check can fail before the first server starts. */
export function serverUpgradeRemedy(since: string): string {
  return `Start or restart the server with tmux ${since} or newer`;
}

function canParse(raw: string): boolean {
  try {
    parseTmuxVersion(raw);
    return true;
  } catch {
    return false;
  }
}

function belowMinimum(serverVersion: string, recognized = true): VersionTooLowError {
  return new VersionTooLowError({
    criteriaName: "libtmux",
    delivery: "not_started",
    recognized,
    remedy: serverUpgradeRemedy(MINIMUM_TMUX),
    serverVersion,
    since: MINIMUM_TMUX,
  });
}

/** The probe failed before any command from the caller ran. */
function probeFailure(
  detail: string,
  failure: TmuxEndpointFailure = "unreachable",
): TmuxTransportError {
  return new TmuxTransportError(`cannot reach tmux${detail === "" ? "" : `: ${detail}`}`, {
    delivery: "not_started",
    endpointFailure: failure,
    kind: "protocol",
    subcommand: "run-shell",
  });
}

/**
 * What tmux before 3.2 says to the probe, which none of them can read.
 *
 * A client without `-N` rejects the option, a daemon without `run-shell -C`
 * prints that command's usage, and a 3.0 daemon is refused by the client
 * itself. In each the daemon is older than the minimum.
 */
function olderThanProbe(stderr: string): string | undefined {
  if (/^[^\s:]+: unknown option -- N(?:\n|$)/u.test(stderr)) return "earlier than 3.2";
  if (/^usage: run-shell \[-b\] \[-t target-pane\] shell-command$/u.test(stderr))
    return "earlier than 3.2";
  if (clientRefusedDaemon(stderr)) return "older than its client supports";
  return undefined;
}

/** The client's own refusal of a daemon its protocol cannot talk to; nothing ran. */
function clientRefusedDaemon(stderr: string): boolean {
  return stderr === "server version is too old for client";
}

/** The commands carrying `CMD_STARTSERVER`; a prefix counts, since tmux resolves one. */
const STARTS_SERVER: readonly (readonly [canonical: string, alias?: string])[] = [
  ["new-session", "new"],
  ["start-server", "start"],
  ["attach-session", "attach"],
  ["list-keys", "lsk"],
  ["list-commands", "lscm"],
];

function startsServer(name: string): boolean {
  return STARTS_SERVER.some(
    ([canonical, alias]) => name === alias || (name !== "" && canonical.startsWith(name)),
  );
}

function commandsStartServer(commands: CommandRequest["commands"]): boolean {
  return commands.some(([name]) => startsServer(name));
}

/** Whether the client answers this itself, without contacting any daemon. */
function isDiagnostic(globalArgs: readonly string[]): boolean {
  return globalArgs.some((argument) => argument === "-V" || argument === "-h");
}

/** What the version probe reports about a live daemon. */
export interface DaemonReading {
  readonly daemon: DaemonGuard;
  readonly rawVersion: string;
}

/** The probe's answer: a daemon, or the failure that proves there is none. */
export type ProbeOutcome =
  | { readonly kind: "absent"; readonly reason: string }
  | { readonly kind: "daemon"; readonly reading: DaemonReading };

/**
 * The endpoint a request addresses, without the commands it carries.
 *
 * Everything a probe needs to reach the same daemon the request would.
 */
export type EndpointRequest = Pick<
  CommandRequest,
  "environment" | "executable" | "globalArgs" | "signal" | "timeoutMs"
>;

function endpointFields(endpoint: EndpointRequest): Partial<CommandRequest> {
  return {
    ...(endpoint.environment === undefined ? {} : { environment: endpoint.environment }),
    ...(endpoint.signal === undefined ? {} : { signal: endpoint.signal }),
    ...(endpoint.timeoutMs === undefined ? {} : { timeoutMs: endpoint.timeoutMs }),
  };
}

/**
 * Read a daemon's version and identity through its native run-shell command.
 *
 * `run-shell -C` expands the format, then parses it as a command after the
 * command itself has returned, so no `after-*` or `command-error` hook fires.
 * tmux refuses the unknown command and names the expansion on stderr; `-N`
 * keeps the probe from starting a server. This assumes the native run-shell
 * spelling is unaliased; a configured override can execute server-defined code.
 */
export function daemonProbe(endpoint: EndpointRequest): {
  readonly marker: string;
  readonly request: CommandRequest;
} {
  const marker = `${uniqueUnknownCommand("version")}-`;
  const request = snapshotInvocationRequest({
    commands: [["run-shell", "-C", `${marker}#{version}/#{pid}/#{start_time}`]],
    executable: endpoint.executable,
    globalArgs: [...endpoint.globalArgs, "-N"],
    ...endpointFields(endpoint),
  });
  return { marker, request };
}

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

/** Read a daemon's identity from the probe's refusal, or say there is no daemon. */
export function interpretProbe(result: RawCommandResult, marker: string): ProbeOutcome {
  const stderr = decodeBackslashReplace(result.stderr).trimEnd();
  const reported = new RegExp(
    `^unknown command: ${escapeRegExp(marker)}(?<version>[^/\\s]+)/(?<pid>[1-9]\\d*)/(?<start>[1-9]\\d*)$`,
    "u",
  ).exec(stderr);
  if (result.exitCode === 1 && result.signal === null && reported?.groups !== undefined) {
    const { pid, start, version } = reported.groups;
    return {
      kind: "daemon",
      reading: { daemon: { pid: pid!, startTime: start! }, rawVersion: version! },
    };
  }
  const failure = endpointFailure(result, stderr);
  if (failure === "absent") return { kind: "absent", reason: stderr };
  if (failure === "exited") throw probeFailure(stderr, failure);
  const older = olderThanProbe(stderr);
  if (older !== undefined) throw belowMinimum(older);
  throw probeFailure(stderr === "" ? `it exited with status ${String(result.exitCode)}` : stderr);
}

/** A failed version check leaves the caller's command unsent. */
async function executeProbe(
  transport: CommandTransport,
  probe: CommandRequest,
  command: CommandRequest = probe,
): Promise<RawCommandResult> {
  try {
    return await transport.execute(probe);
  } catch (error) {
    throw error instanceof TmuxTransportError ? unavailable(command, error) : error;
  }
}

function versionDeadline(request: CommandRequest): number | undefined {
  return request.timeoutMs === undefined ? undefined : performance.now() + request.timeoutMs;
}

function remainingBudget(
  request: CommandRequest,
  deadline: number | undefined,
): { readonly timeoutMs?: number } {
  checkCancellation(request);
  if (deadline === undefined) return {};
  const timeoutMs = Math.ceil(deadline - performance.now());
  if (timeoutMs <= 0) {
    throw new TmuxTransportError("command timed out during the tmux version check", {
      delivery: "not_started",
      kind: "timeout",
      subcommand: request.commands[0][0],
    });
  }
  return { timeoutMs };
}

/** A client can exit with no reply, and tmux can stop before any field at its time limit. */
function incompleteProbe(result: RawCommandResult, marker: string): boolean {
  if (result.exitCode !== 1 || result.signal !== null || result.stdout.length !== 0) return false;
  const stderr = decodeBackslashReplace(result.stderr);
  const prefix = `unknown command: ${marker}`;
  return (
    stderr === "" ||
    (stderr.startsWith(prefix) &&
      /^(?:[^/\s]+\/(?:[1-9]\d*\/)?)?\n?$/u.test(stderr.slice(prefix.length)))
  );
}

/** Repeat only our read, once, with a fresh marker and the time still available. */
export async function readDaemonProbe(
  transport: CommandTransport,
  endpoint: EndpointRequest,
  command?: CommandRequest,
): Promise<{ readonly marker: string; readonly result: RawCommandResult }> {
  const { marker, request } = daemonProbe(endpoint);
  const deadline = versionDeadline(request);
  const result = await executeProbe(transport, request, command);
  if (!incompleteProbe(result, marker)) return { marker, result };
  const next = daemonProbe({ ...endpoint, ...remainingBudget(command ?? request, deadline) });
  return { marker: next.marker, result: await executeProbe(transport, next.request, command) };
}

/** Ask this endpoint directly, even if a previous call reached a daemon. */
export async function probeDaemon(
  transport: CommandTransport,
  endpoint: EndpointRequest,
  command?: CommandRequest,
): Promise<ProbeOutcome> {
  const { marker, result } = await readDaemonProbe(transport, endpoint, command);
  return interpretProbe(result, marker);
}

/** Read a live daemon afresh and refuse one below the floor; an absent endpoint is an error. */
export async function checkDaemonVersion(
  transport: CommandTransport,
  endpoint: EndpointRequest,
): Promise<DaemonReading> {
  const outcome = await probeDaemon(transport, endpoint);
  if (outcome.kind === "absent") throw probeFailure(outcome.reason, "absent");
  requireCoreVersion(outcome.reading.rawVersion);
  return outcome.reading;
}

/** Read the version a client reports; 3.3a prints its executable's name in place of `tmux`. */
function executableVersion(result: RawCommandResult, executable: string): string {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(result.stdout);
  const name = basename(executable);
  const prefix = [`${name} `, "tmux "].find((candidate) => text.startsWith(candidate));
  const version = prefix === undefined ? undefined : text.slice(prefix.length).trimEnd();
  if (result.exitCode !== 0 || version === undefined || version === "" || /\s/u.test(version)) {
    throw probeFailure("cannot establish the version of the configured tmux executable");
  }
  return version;
}

function incompleteExecutableProbe(result: RawCommandResult): boolean {
  return (
    result.exitCode === 0 &&
    result.signal === null &&
    result.stdout.length === 0 &&
    result.stderr.length === 0
  );
}

/** Ask the configured client for its version without starting a server. */
export async function probeExecutable(
  transport: CommandTransport,
  endpoint: EndpointRequest,
  command?: CommandRequest,
): Promise<string> {
  const endpointRequest = (budget: { readonly timeoutMs?: number } = {}): CommandRequest =>
    snapshotInvocationRequest({
      commands: [["display-message", "-p", "#{version}"]],
      executable: endpoint.executable,
      globalArgs: ["-V"],
      ...endpointFields(endpoint),
      ...budget,
    });
  const request = endpointRequest();
  const deadline = versionDeadline(request);
  let result = await executeProbe(transport, request, command);
  if (incompleteExecutableProbe(result)) {
    const retry = endpointRequest(remainingBudget(command ?? request, deadline));
    result = await executeProbe(transport, retry, command);
  }
  return executableVersion(result, endpoint.executable);
}

/** The identity of one endpoint, as far as which daemon it reaches is concerned. */
function endpointKey(request: CommandRequest): string {
  return JSON.stringify([request.executable, request.globalArgs.filter((flag) => flag !== "-N")]);
}

const PROBE_PREFIX = /^libtmux-version-[0-9a-f]{32}-#\{version\}\/#\{pid\}\/#\{start_time\}$/u;

/** The marker of {@link daemonProbe}'s request, which establishes the version check rather than needing it. */
function isDaemonProbe(request: CommandRequest): string | undefined {
  const [command] = request.commands;
  const [name, flag, format] = command;
  if (request.commands.length !== 1 || name !== "run-shell" || flag !== "-C") return undefined;
  if (command.length !== 3 || format === undefined || !PROBE_PREFIX.test(format)) return undefined;
  return format.slice(0, format.indexOf("#"));
}

function checkCancellation(request: CommandRequest): void {
  if (request.signal?.aborted === true) {
    throw new TmuxTransportError("command cancelled during the tmux version check", {
      ...(request.signal.reason === undefined ? {} : { cause: request.signal.reason }),
      delivery: "not_started",
      kind: "cancelled",
      subcommand: request.commands[0][0],
    });
  }
}

function unavailable(request: CommandRequest, error: TmuxTransportError): TmuxTransportError {
  return new TmuxTransportError(error.message, {
    ...(error.cause === undefined ? {} : { cause: error.cause }),
    delivery: "not_started",
    ...(error.kind === "cancelled" || error.kind === "contract"
      ? {}
      : { endpointFailure: error.endpointFailure ?? "unreachable" }),
    kind: error.kind,
    ...(error.signal === undefined ? {} : { signal: error.signal }),
    stderr: error.stderr,
    stdout: error.stdout,
    subcommand: request.commands[0][0],
  });
}

async function checkedInvocation(
  transport: CommandTransport,
  request: CommandRequest,
  version: string,
  live: boolean,
): Promise<
  | { readonly result: RawCommandResult }
  | { readonly refusal: TmuxServerRestartedError; readonly canRecheck: boolean }
> {
  const refusal = uniqueUnknownCommand("version");
  const condition = `#{==:#{version},${version}}`;
  const fenced = snapshotInvocationRequest({
    ...request,
    commands: [["if-shell", "-F", condition, "", refusal], ...request.commands],
    globalArgs: live ? [...request.globalArgs, "-N"] : request.globalArgs,
  });
  let result: RawCommandResult;
  try {
    result = await transport.execute(fenced);
  } catch (error) {
    if (
      refusedByDaemonGuard(error, fenced.commands[0]) &&
      request.daemonGuard !== undefined &&
      request.daemonGuard.generation === undefined
    ) {
      return { refusal: error, canRecheck: true };
    }
    throw error;
  }
  const refused = refusedUnknownCommand(refusal, result, request.commands[0][0]);
  if (
    refused ||
    (result.exitCode === 1 && clientRefusedDaemon(decodeBackslashReplace(result.stderr).trimEnd()))
  ) {
    return {
      canRecheck: refused,
      refusal: new TmuxServerRestartedError(
        "tmux changed after its version was checked; the requested operation did not run",
        { subcommand: request.commands[0][0] },
      ),
    };
  }
  return { result };
}

/**
 * Check each invocation against the daemon that will run it, before it runs.
 *
 * The transport caches the daemon's version per endpoint. Each invocation
 * carries a fence tmux evaluates in its own command queue: a daemon of another
 * release makes the fence name an unknown command and the list never runs.
 * Live endpoints get `-N`. At an absent endpoint a command that cannot start a
 * server gets the failure the probe saw; one that can runs only after the
 * client executable reports a supported release. `-V` and `-h` pass through.
 */
export class VersionCheckTransport implements CommandTransport {
  readonly #checked = new Map<string, DaemonReading>();
  readonly #inner: CommandTransport;

  constructor(inner: CommandTransport) {
    this.#inner = inner;
  }

  /** Pass a probe through, keeping a supported answer for the commands after it. */
  async #relayProbe(request: CommandRequest, marker: string): Promise<RawCommandResult> {
    const result = await this.#inner.execute(request);
    try {
      const outcome = interpretProbe(result, marker);
      if (outcome.kind === "daemon") {
        requireCoreVersion(outcome.reading.rawVersion);
        this.#checked.set(endpointKey(request), outcome.reading);
      }
    } catch {
      // The caller that asked for the probe reports what it could not read.
    }
    return result;
  }

  async execute(input: CommandRequest): Promise<RawCommandResult> {
    const request = snapshotInvocationRequest(input);
    checkCancellation(request);
    if (isDiagnostic(request.globalArgs)) return this.#inner.execute(request);
    const probing = isDaemonProbe(request);
    if (probing !== undefined) return this.#relayProbe(request, probing);
    const deadline = versionDeadline(request);
    let spent = false;
    const budget = (): { readonly timeoutMs?: number } => {
      if (spent) return remainingBudget(request, deadline);
      return request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs };
    };

    const key = endpointKey(request);
    const starts = commandsStartServer(request.commands);
    let reading = starts ? undefined : this.#checked.get(key);
    let version = reading?.rawVersion;

    if (version === undefined) {
      const outcome = await probeDaemon(this.#inner, { ...request, ...budget() }, request);
      spent = true;
      if (outcome.kind === "daemon") {
        requireCoreVersion(outcome.reading.rawVersion);
        version = outcome.reading.rawVersion;
        reading = outcome.reading;
        this.#checked.set(key, reading);
      } else if (!starts) {
        // No daemon is listening and this command cannot start one. The
        // failure it would report is the probe's own.
        return {
          cmd: Object.freeze([request.executable, ...flattenInvocation(request)]),
          exitCode: 1,
          signal: null,
          stderr: new TextEncoder().encode(`${outcome.reason}\n`),
          stdout: new Uint8Array(),
        };
      } else {
        version = await probeExecutable(this.#inner, { ...request, ...budget() }, request);
        requireCoreVersion(version);
      }
    }

    guardFeatures(parseTmuxVersion(version), request.commands);

    // A slow format can expand to an empty condition on the original daemon.
    // Only a refusal before dispatch permits another check, on the same budget.
    const expected = request.daemonGuard ?? reading?.daemon;
    const dispatch = async (attempt: CommandRequest) => {
      const outcome = await checkedInvocation(
        this.#inner,
        { ...attempt, ...budget() },
        version,
        reading !== undefined,
      );
      if ("result" in outcome) return outcome;

      this.#checked.delete(key);
      spent = true;
      let replaced: ProbeOutcome;
      try {
        replaced = await probeDaemon(this.#inner, { ...request, ...budget() }, request);
        if (replaced.kind === "daemon") requireCoreVersion(replaced.reading.rawVersion);
      } catch (error) {
        if (error instanceof VersionTooLowError) throw error;
        if (
          error instanceof TmuxTransportError &&
          (error.kind === "cancelled" || error.kind === "timeout")
        )
          throw error;
        throw outcome.refusal;
      }
      if (
        !outcome.canRecheck ||
        expected === undefined ||
        expected.generation !== undefined ||
        replaced.kind !== "daemon" ||
        replaced.reading.rawVersion !== version ||
        !sameDaemon(expected, replaced.reading.daemon)
      ) {
        throw outcome.refusal;
      }
      reading = replaced.reading;
      this.#checked.set(key, reading);
      return { refusal: outcome.refusal, daemon: expected };
    };

    let outcome = await dispatch(request);
    if ("refusal" in outcome && request.stdin === undefined) {
      // Even a name-only command must reach the daemon we just checked.
      outcome = await dispatch({ ...request, daemonGuard: outcome.daemon });
    }
    if ("refusal" in outcome) {
      throw new TmuxTransportError("tmux could not confirm the command on the original daemon", {
        cause: outcome.refusal,
        delivery: "not_started",
        kind: "protocol",
        subcommand: request.commands[0][0],
      });
    }
    return {
      ...outcome.result,
      cmd: Object.freeze([request.executable, ...flattenInvocation(request)]),
    };
  }
}
