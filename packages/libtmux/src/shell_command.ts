import { Buffer } from "node:buffer";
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
import { checkOptions, SHELL_COMMAND_OPTIONS } from "./_internal/option_shapes.js";
import { timerDuration } from "./_internal/timing.js";
import { MAX_PACKED_ARGV_BYTES } from "./_internal/transport/invocation.js";
import type { CommandOptions, DeliveryStatus } from "./common.js";
import { TmuxTransportError } from "./errors.js";
import type { Pane } from "./pane.js";
import type { Server } from "./server.js";
import type { AbortLike } from "./types.js";

const POSIX_SHELLS = new Set(["ash", "bash", "dash", "ksh", "mksh", "sh", "zsh"]);
const OTHER_SHELLS = new Set(["csh", "elvish", "ion", "nu", "pwsh", "tcsh", "xonsh"]);

/** Framing dialects implemented for interactive pane shells. */
export type ShellDialect = "fish" | "posix";

/** Classify tmux's foreground program name for framed shell execution. */
export function shellCommandSupport(
  command: string | null | undefined,
):
  | { readonly dialect: ShellDialect; readonly kind: "supported"; readonly name: string }
  | { readonly kind: "other" | "unsupported"; readonly name: string } {
  const name = command?.replace(/^-/, "") ?? "";
  if (POSIX_SHELLS.has(name)) {
    return { dialect: "posix", kind: "supported", name };
  }
  if (name === "fish") {
    return { dialect: "fish", kind: "supported", name };
  }
  const kind = OTHER_SHELLS.has(name) ? "unsupported" : "other";
  return { kind, name };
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
 * import type { ShellCommandResult } from "libtmux";
 * const session = await server.newSession({ shellCommand: "exec sh -i" });
 * try {
 *   const pane = session.panes.one();
 *   const result: ShellCommandResult = await pane.runCommand("printf ready");
 *   if (result.outcome === "completed" && result.outputComplete) {
 *     console.log(result.output);
 *   }
 * } finally {
 *   await session.kill();
 * }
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
  readonly beforeDispatch?: (
    signal: AbortLike,
  ) => Promise<Pane | { readonly dialect: ShellDialect; readonly pane: Pane }>;
  /** Staging also requires a reservation through settlement. */
  readonly buffers?: Pick<Server, "deleteBuffer" | "loadBuffer" | "saveBuffer" | "versionAtLeast">;
  readonly checkPane: (signal: AbortLike) => Promise<"alive" | "gone" | "unknown">;
  readonly dialect?: ShellDialect;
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
  return pane
    .captureBounded({
      byteLimit: CAPTURE_BYTES,
      joinWrapped: true,
      lineLimit: Math.min(Number.MAX_SAFE_INTEGER, FALLBACK_SCROLLBACK + height),
      ...(signal === undefined ? {} : { signal }),
      start: -FALLBACK_SCROLLBACK,
      timeoutMs,
    })
    .then(
      ({ lines }) => lines.join("\n"),
      () => undefined,
    );
}

async function waitForSettlement(
  driver: FramedCommandDriver,
  pane: Pane,
  id: string,
  transcript: CommandTranscript | undefined,
  scriptDirectory: string | undefined,
  probeTimeoutMs: number,
  signal: AbortSignal,
): Promise<void> {
  let tail = transcript;
  let askedAlive = -Infinity;
  let removal: Promise<void> | undefined;
  try {
    while (!signal.aborted) {
      // eslint-disable-next-line no-await-in-loop -- wait for this invocation's own marker.
      const text = tail?.read().text ?? (await fallbackStream(pane, probeTimeoutMs, signal)) ?? "";
      if (parseFramedOutput(text, id) !== undefined) break;
      if (scriptDirectory !== undefined && text.includes(`${id}_S`))
        removal ??= removeScript(scriptDirectory);
      if (tail?.ended() === true) tail = undefined;
      if (performance.now() - askedAlive >= SETTLEMENT_LIVENESS_MS) {
        askedAlive = performance.now();
        const probe = AbortSignal.any([signal, AbortSignal.timeout(probeTimeoutMs)]);
        // eslint-disable-next-line no-await-in-loop -- each sample follows the last.
        if ((await driver.checkPane(probe)) === "gone") break;
      }
      if (tail === undefined) {
        // eslint-disable-next-line no-await-in-loop -- streamless settlement polls after each sample.
        await delay<void>(SETTLEMENT_POLL_MS, undefined, { ref: false, signal }).catch(
          () => undefined,
        );
      } else {
        try {
          // eslint-disable-next-line no-await-in-loop -- each wait follows the last read.
          await tail.changed(SETTLEMENT_POLL_MS, signal);
        } catch {
          tail = undefined;
        }
      }
    }
  } finally {
    await (removal ?? removeScript(scriptDirectory));
  }
}

async function removeScript(directory: string | undefined): Promise<void> {
  if (directory !== undefined) {
    await rm(directory, { force: true, recursive: true }).catch(() => undefined);
  }
}

/** Stage the frame on the tmux host so the line editor sees only a short source command. */
async function stageScript(
  buffers: NonNullable<FramedCommandDriver["buffers"]>,
  source: string,
  id: string,
  dialect: ShellDialect,
  suppressHistory: boolean,
  request: () => CommandOptions,
): Promise<{ readonly directory: string; readonly line: string }> {
  const directory = await mkdtemp(join(tmpdir(), "ltx-"));
  const path = join(directory, `${id}.${dialect === "fish" ? "fish" : "sh"}`);
  try {
    // The 0700 directory protects the script even if an older tmux writes a public file.
    await buffers.loadBuffer(id, source, request());
    await buffers.saveBuffer(id, path, request());
    const prefix = suppressHistory ? " " : "";
    return { directory, line: `${prefix}${sourcingDispatch(path, id, dialect)}` };
  } catch (error) {
    await removeScript(directory);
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
  checkOptions("runFramedShellCommand", options, SHELL_COMMAND_OPTIONS);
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
  const normalized = command.replace(/\r\n?/gu, "\n");
  if (normalized.includes("\0")) throw new TypeError("command must not contain NUL bytes");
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
  const stopped = (): boolean => {
    if (performance.now() >= deadline) expire();
    return stop.signal.aborted;
  };
  const settlement = driver.settlementProbeTimeoutMs;
  let dispatched = false;
  try {
    let tail = await driver.openTranscript(stop.signal);
    if (stopped()) return stoppedBeforeStart(budget, stoppedBy);
    const prepared = await driver.beforeDispatch?.(stop.signal);
    const target = prepared === undefined ? pane : "pane" in prepared ? prepared.pane : prepared;
    const inferred = shellCommandSupport(target.currentCommand);
    const dialect: ShellDialect =
      prepared !== undefined && "dialect" in prepared
        ? prepared.dialect
        : (driver.dialect ?? (inferred.kind === "supported" ? inferred.dialect : "posix"));
    if (stopped()) return stoppedBeforeStart(budget, stoppedBy);

    const suppressHistory = options.suppressHistory !== false;
    const source = frame(command, id, suppressHistory, dialect);
    const scope = inlineFrameScope(source);
    let line = source;
    if (
      settlement !== undefined &&
      driver.buffers !== undefined &&
      (await driver.buffers.versionAtLeast("3.4", { signal: stop.signal }))
    ) {
      const staged = await stageScript(
        driver.buffers,
        source,
        id,
        dialect,
        suppressHistory,
        request,
      );
      line = staged.line;
      scriptDirectory = staged.directory;
    }
    if (stopped()) return stoppedBeforeStart(budget, stoppedBy);

    let delivery: DeliveryStatus = "replied";
    try {
      dispatched = true;
      await driver.dispatch(target, line, request());
    } catch (error) {
      if (!(error instanceof TmuxTransportError) || error.delivery === "not_started") {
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
      const fallback = !inline && !startObserved && sawSourcingFailure(stream, id);
      if (scriptDirectory !== undefined && (startObserved || fallback)) {
        // eslint-disable-next-line no-await-in-loop -- the shell has opened the file or refused it.
        await removeScript(scriptDirectory);
        scriptDirectory = undefined;
      }
      if (stopped()) break;
      if (fallback) {
        inline = true;
        usedFallback = true;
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
    let monitored: FramedSettlement = { settled: Promise.resolve() };
    if (settlement !== undefined && !paneGone) {
      const controller = new AbortController();
      // An unread dispatch still needs its path after cancellation.
      monitored = {
        pending: { startObserved, stop: () => controller.abort() },
        settled: waitForSettlement(
          driver,
          target,
          id,
          tail,
          scriptDirectory,
          settlement,
          controller.signal,
        ),
      };
      scriptDirectory = undefined;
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
    if (scriptDirectory !== undefined) await removeScript(scriptDirectory);
  }
}
