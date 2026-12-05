import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  frame,
  inlineFrameScope,
  parseFramedOutput,
  randomId,
  sawSourcingFailure,
  sourcingDispatch,
  withoutForeignFraming,
} from "./_internal/operations/shell_command_frame.js";
import { shellQuote } from "./_internal/operations/shell_quote.js";
import { timerDuration } from "./_internal/timing.js";
import { MAX_PACKED_ARGV_BYTES } from "./_internal/transport/invocation.js";
import type { CommandOptions, DeliveryStatus } from "./common.js";
import { TmuxTransportError } from "./errors.js";
import type { Pane } from "./pane.js";
import type { Server } from "./server.js";
import type { AbortLike, CaptureOptions } from "./types.js";

const POSIX_SHELLS = new Set(["ash", "bash", "dash", "ksh", "mksh", "sh", "zsh"]);
const OTHER_SHELLS = new Set(["csh", "elvish", "fish", "ion", "nu", "pwsh", "tcsh", "xonsh"]);

/** Classify tmux's foreground program name for the POSIX framing. */
export function shellCommandSupport(command: string | null | undefined): {
  readonly kind: "supported" | "unsupported" | "other";
  readonly name: string;
} {
  const name = command?.replace(/^-/, "") ?? "";
  const kind = POSIX_SHELLS.has(name)
    ? "supported"
    : OTHER_SHELLS.has(name)
      ? "unsupported"
      : "other";
  return { kind, name } as const;
}

/** Allow for octal encoding, its framing, and tmux's argument quoting. */
export const MAX_FRAMED_COMMAND_BYTES: number = Math.floor(MAX_PACKED_ARGV_BYTES / 8);

/** Options for a framed command in an existing pane shell. */
export interface ShellCommandOptions {
  /** Stop waiting, even if tmux may have accepted the input. */
  readonly signal?: AbortLike;
  /** Prefix the input with a space for shells configured to omit it from history. Defaults to true. */
  readonly suppressHistory?: boolean;
  /** Overall command deadline in milliseconds. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
}

interface ShellCommandEvidence {
  /** Whether the command input may have reached tmux. */
  readonly commandStarted: boolean;
  readonly delivery: DeliveryStatus;
  readonly effectiveTimeoutMs: number;
  /** A foreign framing marker or dispatch appeared in the retained output. */
  readonly foreignOutputSuspected: boolean;
  /** Bytes that fell out of the observation buffer, before Unicode normalization. */
  readonly missedBytes: number;
  /** Whether the live transcript also contained an OSC 133 D, which may be foreign. */
  readonly osc133CompletionSeen: boolean;
  /** Framed text. An interrupted command needs its start marker before returning output. */
  readonly output: string;
  /** Whether framing and retention cover the start and end of the output. */
  readonly outputComplete: boolean;
}

/**
 * The outcome and bounded output of a command run in an existing pane shell.
 *
 * A completed result carries the exit status from the command's own frame.
 * A timeout or cancellation can leave accepted input for the shell to run.
 * Check `outputComplete` before using the output as a full transcript.
 *
 * ```ts
 * import { ownSession, type ShellCommandResult } from "libtmux";
 * await using owned = await ownSession(server, { shellCommand: "exec sh -i" });
 * const pane = owned.value.panes.one();
 * const result: ShellCommandResult = await pane.runCommand("printf 'ready'");
 * if (result.outcome === "completed") result.exitStatus; // 0
 * ```
 */
export type ShellCommandResult = ShellCommandEvidence &
  (
    | { readonly exitStatus: number; readonly outcome: "completed" }
    | {
        readonly exitStatus: null;
        readonly outcome: "cancelled" | "pane_died" | "timed_out";
      }
  );

interface FramedSettlement {
  readonly pending?: {
    /** Whether the shell printed this invocation's authenticated start marker. */
    readonly startObserved: boolean;
    /** Finish observation once the pane process can no longer run this frame. */
    stop(): void;
  };
  readonly settled: Promise<void>;
}

/** The framed result and settlement used by an adapter that reserves its pane. */
export type FramedResult = ShellCommandResult & FramedSettlement;

interface TranscriptRead {
  readonly incomplete?: boolean;
  readonly missedBytes: number;
  readonly osc133CompletionSeen?: boolean;
  readonly text: string;
}

export interface CommandTranscript {
  changed(timeoutMs: number, signal?: AbortLike): Promise<unknown>;
  ended(): boolean;
  read(): TranscriptRead;
}

/** Observation and input policy supplied by the caller that owns the pane. */
export interface FramedCommandDriver {
  readonly beforeDispatch?: (signal: AbortLike) => Promise<Pane>;
  /** Staging also requires a reservation through settlement. */
  readonly buffers?: Pick<Server, "deleteBuffer" | "loadBuffer" | "saveBuffer" | "versionAtLeast">;
  readonly checkPane: (signal: AbortLike) => Promise<"alive" | "gone" | "unknown">;
  readonly dispatch: (pane: Pane, line: string, options: CommandOptions) => Promise<void>;
  readonly openTranscript: (signal: AbortLike) => Promise<CommandTranscript | undefined>;
  readonly settlementProbeTimeoutMs?: number;
}

const FALLBACK_SCROLLBACK = 400;
const FALLBACK_POLL_MS = 60;
const RUN_LIVENESS_MS = 1_000;
const SETTLEMENT_POLL_MS = 1_000;
const SETTLEMENT_LIVENESS_MS = 5_000;
const CAPTURE_BYTES = 1_000_000;

type ShellStop = "cancelled" | "timed_out";

function stoppedBeforeStart(effectiveTimeoutMs: number, outcome: ShellStop): FramedResult {
  return {
    commandStarted: false,
    delivery: "not_started",
    effectiveTimeoutMs,
    exitStatus: null,
    foreignOutputSuspected: false,
    missedBytes: 0,
    osc133CompletionSeen: false,
    outcome,
    output: "",
    outputComplete: true,
    settled: Promise.resolve(),
  };
}

function fallbackStream(pane: Pane, timeoutMs: number, signal?: AbortSignal) {
  const height =
    pane.height !== null && Number.isSafeInteger(pane.height) && pane.height > 0 ? pane.height : 1;
  return captureGridBounded(pane, {
    byteLimit: CAPTURE_BYTES,
    joinWrapped: true,
    lineLimit: Math.min(Number.MAX_SAFE_INTEGER, FALLBACK_SCROLLBACK + height),
    ...(signal === undefined ? {} : { signal }),
    start: -FALLBACK_SCROLLBACK,
    timeoutMs,
  }).then(
    ({ lines }) => lines.join("\n"),
    () => undefined,
  );
}

async function waitForSettlement(
  driver: FramedCommandDriver,
  pane: Pane,
  id: string,
  transcript: CommandTranscript | undefined,
  removeScript: () => Promise<void>,
  probeTimeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  let tail = transcript;
  let askedAlive = -Infinity;
  while (!signal.aborted) {
    // eslint-disable-next-line no-await-in-loop -- wait for this invocation's own marker.
    const text = tail?.read().text ?? (await fallbackStream(pane, probeTimeoutMs, signal)) ?? "";
    if (parseFramedOutput(text, id) !== undefined) break;
    if (tail?.ended() === true) tail = undefined;
    if (performance.now() - askedAlive >= SETTLEMENT_LIVENESS_MS) {
      askedAlive = performance.now();
      const probe = AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]);
      // eslint-disable-next-line no-await-in-loop -- each sample follows the last.
      if ((await driver.checkPane(probe)) === "gone") break;
    }
    if (tail === undefined) {
      // eslint-disable-next-line no-await-in-loop -- streamless settlement polls after each sample.
      await delay(SETTLEMENT_POLL_MS, undefined, { ref: false, signal }).catch(() => undefined);
    } else {
      try {
        // eslint-disable-next-line no-await-in-loop -- each wait follows the last read.
        await tail.changed(SETTLEMENT_POLL_MS, signal);
      } catch {
        tail = undefined;
      }
    }
  }
  await removeScript();
}

/** Stage the frame on the tmux host so the line editor sees only a short source command. */
async function stageScript(
  buffers: NonNullable<FramedCommandDriver["buffers"]>,
  source: string,
  id: string,
  request: () => CommandOptions,
): Promise<{ readonly directory: string; readonly line: string }> {
  const directory = await mkdtemp(join(tmpdir(), "ltx-"));
  const path = join(directory, `${id}.sh`);
  try {
    // The 0700 directory protects the script even if an older tmux writes a public file.
    await buffers.loadBuffer(
      id,
      `${source}; command rm -rf -- ${shellQuote(directory)}`,
      request(),
    );
    await buffers.saveBuffer(id, path, request());
    return { directory, line: sourcingDispatch(path, id) };
  } catch (error) {
    await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  } finally {
    const options = request();
    const cleanup = (): Promise<void> =>
      buffers.deleteBuffer(id, { timeoutMs: 1000 }).catch(() => undefined);
    if (options.signal?.aborted === true) void cleanup();
    else await buffers.deleteBuffer(id, options).catch(() => void cleanup());
  }
}

/**
 * Run the framing with the host's observation and input policy. Pane callers
 * use `Pane.runCommand`. An adapter can supply its own already authorized pane
 * and retain its reservation until `settled`.
 */
export async function runFramedShellCommand(
  pane: Pane,
  command: string,
  options: ShellCommandOptions,
  driver: FramedCommandDriver,
): Promise<FramedResult> {
  const budget = timerDuration("timeoutMs", options.timeoutMs ?? 30_000);
  const { signal } = options;
  if (signal?.aborted === true) return stoppedBeforeStart(budget, "cancelled");
  if (typeof command !== "string" || command.trim() === "") {
    throw new TypeError("command must be a non-empty string");
  }
  if (Buffer.byteLength(command, "utf8") > MAX_FRAMED_COMMAND_BYTES) {
    throw new TypeError(`command must not exceed ${String(MAX_FRAMED_COMMAND_BYTES)} UTF-8 bytes`);
  }
  const id = `ltx${randomId()}`;
  const source = frame(command, id, options.suppressHistory !== false);
  const scope = inlineFrameScope(source);
  const stop = new AbortController();
  const deadline = performance.now() + budget;
  let stoppedBy: ShellStop = "timed_out";
  const stopWith = (outcome: ShellStop, cause?: unknown): void => {
    if (stop.signal.aborted) return;
    stoppedBy = outcome;
    stop.abort(cause);
  };
  const expire = (): void => stopWith("timed_out");
  const onAbort = (): void => {
    if (performance.now() >= deadline) expire();
    else stopWith("cancelled", signal?.reason);
  };
  const timer = setTimeout(expire, budget);
  signal?.addEventListener("abort", onAbort, { once: true });
  const remaining = (): number => Math.max(1, Math.ceil(deadline - performance.now()));
  const request = (): CommandOptions => ({ signal: stop.signal, timeoutMs: remaining() });
  let scriptDirectory: string | undefined;
  const removeScript = async (): Promise<void> => {
    if (scriptDirectory !== undefined) {
      const owned = scriptDirectory;
      scriptDirectory = undefined;
      await rm(owned, { force: true, recursive: true }).catch(() => undefined);
    }
  };
  const stopped = (): boolean => {
    if (performance.now() >= deadline) expire();
    return stop.signal.aborted;
  };
  const settlement = driver.settlementProbeTimeoutMs;
  let dispatched = false;
  try {
    let tail = await driver.openTranscript(stop.signal);
    if (stopped()) return stoppedBeforeStart(budget, stoppedBy);
    const target = (await driver.beforeDispatch?.(stop.signal)) ?? pane;
    if (stopped()) return stoppedBeforeStart(budget, stoppedBy);

    let line = source;
    if (
      settlement !== undefined &&
      driver.buffers !== undefined &&
      (await driver.buffers.versionAtLeast("3.4", { signal: stop.signal }))
    ) {
      const staged = await stageScript(driver.buffers, source, id, request);
      line = staged.line;
      scriptDirectory = staged.directory;
    }
    if (stopped()) {
      await removeScript();
      return stoppedBeforeStart(budget, stoppedBy);
    }

    let delivery: DeliveryStatus = "replied";
    try {
      dispatched = true;
      await driver.dispatch(target, line, request());
    } catch (error) {
      if (!(error instanceof TmuxTransportError) || error.delivery === "not_started") {
        await removeScript();
        throw error;
      }
      // Only the matching shell marker can resolve an uncertain acknowledgement.
      delivery = error.delivery;
    }

    let inline = line === source;
    let usedFallback = tail === undefined;
    let missedBytes = 0;
    let stream = "";
    let osc133CompletionSeen = false;
    let paneGone = false;
    let startObserved = false;
    let askedAlive = performance.now();
    for (;;) {
      if (tail !== undefined) {
        const read = tail.read();
        stream = read.text;
        missedBytes = Math.max(missedBytes, read.missedBytes);
        usedFallback ||= read.incomplete === true;
        osc133CompletionSeen ||= read.osc133CompletionSeen === true;
        if (tail.ended()) tail = undefined;
      } else if (!stopped()) {
        usedFallback = true;
        // eslint-disable-next-line no-await-in-loop -- each capture follows the last read.
        stream = (await fallbackStream(target, remaining(), stop.signal)) ?? stream;
      }
      startObserved ||= stream.includes(`${id}_S`);
      const found = parseFramedOutput(stream, id, scope);
      if (found !== undefined) {
        return {
          ...found,
          commandStarted: true,
          delivery: "replied",
          effectiveTimeoutMs: budget,
          missedBytes,
          osc133CompletionSeen,
          outcome: "completed",
          outputComplete: found.outputComplete && missedBytes === 0 && !usedFallback,
          settled: Promise.resolve(),
        };
      }
      if (stopped()) break;
      if (!inline && !stream.includes(`${id}_S`) && sawSourcingFailure(stream, id)) {
        inline = true;
        usedFallback = true;
        // eslint-disable-next-line no-await-in-loop -- the shell proved it could not run this file.
        await removeScript();
        if (stopped()) break;
        try {
          // eslint-disable-next-line no-await-in-loop -- send only when the earlier source never ran.
          await driver.dispatch(target, source, request());
          delivery = "replied";
        } catch (error) {
          if (!(error instanceof TmuxTransportError) || error.delivery === "not_started")
            throw error;
          delivery = error.delivery;
        }
        continue;
      }
      if (performance.now() - askedAlive >= RUN_LIVENESS_MS) {
        askedAlive = performance.now();
        // eslint-disable-next-line no-await-in-loop -- liveness is sampled over time.
        paneGone = (await driver.checkPane(stop.signal)) === "gone";
        if (paneGone) break;
      }
      try {
        if (tail === undefined) {
          // eslint-disable-next-line no-await-in-loop -- poll only while waiting for a rendered marker.
          await delay(Math.min(FALLBACK_POLL_MS, remaining()), undefined, { signal: stop.signal });
        } else {
          // eslint-disable-next-line no-await-in-loop -- a live wake follows the last read.
          await tail.changed(Math.min(FALLBACK_POLL_MS * 4, remaining()), stop.signal);
        }
      } catch {
        if (!stopped()) tail = undefined;
      }
    }

    const startAt = stream.indexOf(`${id}_S`);
    const bodyStart = startAt < 0 ? -1 : stream.indexOf("\n", startAt);
    const output = bodyStart < 0 ? "" : stream.slice(bodyStart + 1);
    const partial = withoutForeignFraming(output.replaceAll("\r\n", "\n"), id, scope);
    if (startObserved || paneGone) await removeScript();
    let monitored: FramedSettlement = { settled: Promise.resolve() };
    if (settlement !== undefined && !paneGone) {
      const controller = new AbortController();
      monitored = {
        pending: { startObserved, stop: () => controller.abort() },
        settled: waitForSettlement(
          driver,
          target,
          id,
          tail,
          removeScript,
          settlement,
          controller.signal,
        ),
      };
    }
    return {
      commandStarted: true,
      delivery,
      effectiveTimeoutMs: budget,
      exitStatus: null,
      foreignOutputSuspected: partial.foreignOutputSuspected,
      missedBytes,
      osc133CompletionSeen,
      outcome: paneGone ? "pane_died" : stoppedBy,
      output: partial.text,
      outputComplete: false,
      ...monitored,
    };
  } catch (error) {
    if (
      stopped() &&
      (!dispatched || (error instanceof TmuxTransportError && error.delivery === "not_started"))
    ) {
      return stoppedBeforeStart(budget, stoppedBy);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** tmux stores at most this many UTF-8 bytes in one grid cell. */
const MAX_GRID_CELL_BYTES = 32;

export interface CaptureRange {
  readonly clamped: boolean;
  readonly end: number | undefined;
  readonly start: number | undefined;
}

export interface BoundedGridCapture {
  readonly byteClamped: boolean;
  readonly lines: readonly string[];
  readonly range: CaptureRange;
}

/** Preserve the tail of a requested range without asking tmux for an unbounded grid. */
export function boundedCaptureRange(
  paneHeight: number | null,
  start: number | undefined,
  end: number | undefined,
  limit: number,
): CaptureRange {
  const first = start ?? 0;
  const knownHeight =
    paneHeight !== null && Number.isSafeInteger(paneHeight) && paneHeight > 0
      ? paneHeight
      : undefined;
  const unknownEnd = end === undefined && knownHeight === undefined;
  const last = end ?? (knownHeight === undefined ? Math.max(first, 0) : knownHeight - 1);
  if (last < first || last - first < limit) {
    return unknownEnd ? { clamped: true, end: last, start: first } : { clamped: false, end, start };
  }
  return { clamped: true, end: last, start: last - limit + 1 };
}

/** Bound rows before tmux serializes a grid into the command response. */
export function captureRowLimit(
  paneWidth: number | null,
  lineLimit: number,
  byteLimit: number,
): number {
  if (
    paneWidth === null ||
    !Number.isSafeInteger(paneWidth) ||
    paneWidth <= 0 ||
    !Number.isSafeInteger(lineLimit) ||
    lineLimit <= 0 ||
    !Number.isSafeInteger(byteLimit) ||
    byteLimit <= 0
  ) {
    return 0;
  }
  const rowBytes = paneWidth * MAX_GRID_CELL_BYTES + 1;
  if (!Number.isSafeInteger(rowBytes) || rowBytes > byteLimit) return 0;
  return Math.min(lineLimit, Math.floor(byteLimit / rowBytes));
}

/** Capture only rows that can fit both the line and UTF-8 byte ceilings. */
export async function captureGridBounded(
  pane: Pick<Pane, "capture" | "height" | "width">,
  options: {
    readonly byteLimit: number;
    readonly end?: number;
    readonly joinWrapped?: boolean;
    readonly lineLimit: number;
    readonly signal?: CaptureOptions["signal"];
    readonly start?: number;
    readonly timeoutMs?: number;
  },
): Promise<BoundedGridCapture> {
  const requested = boundedCaptureRange(pane.height, options.start, options.end, options.lineLimit);
  const rowLimit = captureRowLimit(pane.width, options.lineLimit, options.byteLimit);
  const range =
    rowLimit === 0
      ? { clamped: true, end: undefined, start: undefined }
      : boundedCaptureRange(pane.height, options.start, options.end, rowLimit);
  const byteClamped =
    rowLimit === 0 || range.end !== requested.end || range.start !== requested.start;
  const lines =
    rowLimit === 0
      ? []
      : await pane.capture({
          ...(range.end === undefined ? {} : { end: range.end }),
          ...(options.joinWrapped === undefined ? {} : { joinWrapped: options.joinWrapped }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(range.start === undefined ? {} : { start: range.start }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        });
  return { byteClamped, lines, range };
}
