/** Match new pane output on a live stream or by comparing successive captures. */

import { setTimeout as delay } from "node:timers/promises";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  compileBoundedRegex,
  ObjectNotFoundError,
  TmuxTransportError,
  WaitTimeoutError,
} from "libtmux";
import { z } from "zod";
import { readServerAuthority } from "../caller.js";
import { requireLiveCursor, type ToolContext } from "../context.js";
import type { LiveTailEndReason } from "../live_tail.js";
import { liveEcho, liveEchoRecords, withoutEchoes, type PaneServerIdentity } from "../pane_echo.js";
import {
  DEFAULT_BLOCKING_WAIT_MS,
  effectiveResultLines,
  effectiveWaitMs,
  MAX_RESULT_BYTES,
} from "../policy.js";
import { PollingScreen, type ScreenChange } from "../poll_screen.js";
import { toolOffered, type ToolRegistrar } from "../register.js";
import { boundText, ok, renderBoundedText } from "../results.js";
import { paneCursorSchema, paneIdSchema, requestTextArray } from "../schemas.js";
import { isFailure, requirePane, type ReadablePane } from "../target_resolution.js";

const waitOutcome = z.enum([
  "matched",
  "timed_out",
  "pane_died",
  "cancelled",
  "output_lost",
  "stream_lost",
]);
type WaitOutcome = z.infer<typeof waitOutcome>;

interface WaitReport {
  readonly cursor: string | null;
  readonly effectiveTimeoutMs: number;
  readonly matched: string | null;
  readonly missedBytes: number;
  readonly outcome: WaitOutcome;
  readonly output: string;
  readonly streamFailure: LiveTailEndReason | null;
}

type MatchOutput = (text: string, change?: ScreenChange) => string | undefined;

/** How long a quiet stream is left alone before the loop looks again. */
const IDLE_WAKE_MS = 500;

/**
 * How often a wait that is hearing nothing checks that its pane still exists.
 *
 * A pane's death is not output, so nothing wakes the wait to announce it and
 * the only way to hear about it is to ask. Asking on every idle wake would
 * spend a snapshot twice a second, so a quiet wait asks on this interval
 * instead, and a wait that is hearing output never asks at all.
 */
const LIVENESS_MS = 5_000;

function isCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Whether the watched pane is still there to be read.
 *
 * A server that no longer answers has no panes, so a failed snapshot against
 * a dead daemon is the pane's end, not an error the caller can act on. Any
 * other failure, and a cancelled read, still propagates.
 */
async function paneExists(
  context: ToolContext,
  pane: ReadablePane,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  try {
    const current = (await context.snapshot(signal)).panes.first({ id: pane.id });
    return current !== undefined && current.dead !== true;
  } catch (error) {
    if (isCancelled(signal) || (await context.tmux.isAlive())) throw error;
    return false;
  }
}

/**
 * Get this server's typed text to remove from candidate output.
 *
 * `pending` (the line still being edited) is read fresh every call: a key this
 * server cannot model invalidates it immediately (`pane_echo.ts`), and a wait
 * already in progress must see that right away rather than keep discounting
 * text that may no longer describe the line. `recentSoFar` instead only ever
 * grows across one wait's whole loop: a submitted line's echo ages out of the
 * shared store on a fixed TTL, but the bytes it discounts are already sitting
 * in this wait's own buffered tail, unmoved by wall-clock time — a wait still
 * reading them must keep discounting a line it once saw, even past the TTL
 * that bounds how long a *new* wait would still discount it.
 */
function waitEchoes(
  paneId: string,
  identity: PaneServerIdentity,
  recentSoFar: Set<string>,
): Iterable<string> {
  const echo = liveEcho(paneId, identity);
  for (const line of echo.recent) recentSoFar.add(line);
  return echo.pending === "" ? recentSoFar : [echo.pending, ...recentSoFar];
}

function captureWaitScreen(context: ToolContext, pane: ReadablePane, signal?: AbortSignal) {
  return pane.captureBounded({
    byteLimit: MAX_RESULT_BYTES,
    joinWrapped: true,
    lineLimit: effectiveResultLines(context.policy, undefined),
    ...(signal === undefined ? {} : { signal }),
  });
}

const POLL_MS = 100;

function hasNewLiteralMatch(text: string, pattern: string, change: ScreenChange): boolean {
  for (let start = text.indexOf(pattern); start !== -1; start = text.indexOf(pattern, start + 1)) {
    if (change.includes(start, start + pattern.length)) return true;
  }
  return false;
}

function hasNewRegexMatch(text: string, expression: RegExp, change: ScreenChange): boolean {
  for (const { 0: match, index } of text.matchAll(expression)) {
    if (index !== undefined && change.includes(index, index + match.length)) return true;
  }
  return false;
}

/**
 * Wait by reading the screen, for a daemon that cannot be watched.
 *
 * A match requires a new occurrence between captures. An unchanged grid gives
 * no evidence of another write and has no stream position to resume.
 */
async function pollForOutput(
  context: ToolContext,
  pane: ReadablePane,
  entryScreen: readonly string[],
  options: {
    readonly matches: MatchOutput;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
  },
): Promise<WaitReport> {
  const deadline = performance.now() + options.timeoutMs;
  let output = "";
  const report = (outcome: WaitReport["outcome"], matched: string | null): WaitReport => ({
    cursor: null,
    effectiveTimeoutMs: options.timeoutMs,
    matched,
    missedBytes: 0,
    outcome,
    output,
    streamFailure: null,
  });
  const identity = await readServerAuthority(context.tmux, options.signal).catch(
    (error: unknown) => {
      if (isCancelled(options.signal)) return undefined;
      throw error;
    },
  );
  if (identity === undefined) return report("cancelled", null);
  const screen = new PollingScreen();
  screen.observe(entryScreen, liveEchoRecords(pane.id, identity));
  for (;;) {
    if (isCancelled(options.signal)) return report("cancelled", null);
    // Rows joined on the wrap flag, as the control stream presents them, so a
    // match straddling the pane's last column is found. A pane that vanished
    // mid-read fails the capture; it ended the wait, so it answers as that.
    // eslint-disable-next-line no-await-in-loop -- each read follows the last.
    const capture = await captureWaitScreen(context, pane, options.signal).catch(
      async (error: unknown) => {
        if (isCancelled(options.signal)) return undefined;
        if (!(await paneExists(context, pane, options.signal))) return undefined;
        throw error;
      },
    );
    if (isCancelled(options.signal)) return report("cancelled", null);
    if (capture === undefined) return report("pane_died", null);
    const change = screen.observe(capture.lines, liveEchoRecords(pane.id, identity));
    output = change.output;
    const hit = change.text === "" ? undefined : options.matches(change.text, change);
    if (hit !== undefined) return report("matched", hit);
    if (performance.now() >= deadline) {
      // eslint-disable-next-line no-await-in-loop -- reached once, on the way out.
      const alive = await paneExists(context, pane, options.signal);
      return report(alive ? "timed_out" : "pane_died", null);
    }
    // eslint-disable-next-line no-await-in-loop -- the poll follows its read.
    await delay(
      Math.min(POLL_MS, Math.max(1, deadline - performance.now())),
      undefined,
      options.signal === undefined ? undefined : { signal: options.signal },
    ).catch(() => undefined);
  }
}

/**
 * Wait for a pane to print something matching, and report why the wait ended.
 *
 * Subscribes before it looks. A control client is told nothing that happened
 * before it attached, so reading first and subscribing second waits forever on
 * text that already arrived.
 *
 * A fresh subscribe's first match is not allowed to be either of two things:
 * text already on the screen when this wait started, or this server's own
 * not-yet-submitted type-ahead. A pane's line editor re-prints a pending line
 * once it starts reading, and that re-print is genuinely new bytes arriving
 * after subscribe — indistinguishable from real output by timing alone, so
 * both are excluded by what they are rather than when they arrived. A wait
 * continued from an earlier `cursor` carries no such ambiguity — the cursor
 * already names exactly which bytes are new — so only a fresh subscribe
 * pays for the entry screen or excludes against it.
 */
async function waitForOutput(
  context: ToolContext,
  pane: ReadablePane,
  options: {
    readonly cursor?: string;
    readonly matches: MatchOutput;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
  },
): Promise<WaitReport> {
  const sessionId = pane.format.session_id;
  const entryRows =
    options.cursor === undefined
      ? ((await captureWaitScreen(context, pane, options.signal).catch(() => undefined))?.lines ??
        [])
      : [];
  // Control is chosen before it is attempted: below 3.7 no client attaches and
  // the wait polls the pane, as it does when live observation is switched off.
  const controlAllowed =
    !isCancelled(options.signal) &&
    context.policy.liveEnabled &&
    (await context.tmux.versionAtLeast("3.7"));
  const tail = controlAllowed
    ? await context.hub.tail(sessionId, pane.id, options.signal)
    : undefined;
  if (isCancelled(options.signal)) {
    return {
      cursor: null,
      effectiveTimeoutMs: options.timeoutMs,
      matched: null,
      missedBytes: 0,
      outcome: "cancelled",
      output: "",
      streamFailure: null,
    };
  }
  if (tail === undefined) return pollForOutput(context, pane, entryRows, options);
  const entryScreen = entryRows.join("\n");

  // Fetched once, not per loop iteration: the pane-input paths that record an
  // echo already have their own authenticated authority on hand, and a wait
  // only needs enough of one round trip to find the same server-keyed record.
  const identity = await readServerAuthority(context.tmux, options.signal);
  const recentSoFar = new Set<string>();
  const from = options.cursor ?? tail.cursor;
  const deadline = performance.now() + options.timeoutMs;
  let askedAlive = performance.now();
  // Whether a genuine push notification — not the first read after subscribe,
  // where a screen-at-entry replay is indistinguishable from fresh bytes by
  // timing alone — has arrived on this stream yet.
  let freshOutputSeen = false;
  for (;;) {
    const seen = tail.read(from);
    const candidate = withoutEchoes(seen.text, waitEchoes(pane.id, identity, recentSoFar));
    const hit = options.matches(candidate);
    // A hit that is only ever a replay of what the entry screen already showed
    // is not counted until real output has been observed at least once. Moot
    // once `options.cursor` was given: `entryScreen` is already empty then.
    const echoOnly = hit !== undefined && !freshOutputSeen && entryScreen.includes(hit);
    if (hit !== undefined && !echoOnly) {
      return {
        cursor: seen.cursor,
        effectiveTimeoutMs: options.timeoutMs,
        matched: hit,
        missedBytes: seen.missedBytes,
        outcome: "matched",
        output: seen.text,
        streamFailure: null,
      };
    }
    if (seen.missedBytes > 0) {
      return {
        cursor: null,
        effectiveTimeoutMs: options.timeoutMs,
        matched: null,
        missedBytes: seen.missedBytes,
        outcome: "output_lost",
        output: seen.text,
        streamFailure: null,
      };
    }
    // A caller that has gone away is not owed the rest of its deadline, and the
    // connection it was holding is wanted by somebody else.
    if (isCancelled(options.signal)) {
      return {
        cursor: seen.cursor,
        effectiveTimeoutMs: options.timeoutMs,
        matched: null,
        missedBytes: 0,
        outcome: "cancelled",
        output: seen.text,
        streamFailure: null,
      };
    }
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) {
      // A dead pane and a quiet one look the same from the stream, and only one
      // of them is worth waiting on again.
      // eslint-disable-next-line no-await-in-loop -- reached once, on the way out.
      const alive = await paneExists(context, pane, options.signal);
      return {
        cursor: seen.cursor,
        effectiveTimeoutMs: options.timeoutMs,
        matched: null,
        missedBytes: 0,
        outcome: alive ? "timed_out" : "pane_died",
        output: seen.text,
        streamFailure: null,
      };
    }
    // eslint-disable-next-line no-await-in-loop -- each wait follows its read.
    const change = await tail.changed(Math.min(remaining, IDLE_WAKE_MS), options.signal);
    if (change === "closed") {
      const last = tail.read(from);
      // A stream also ends because its pane did. Waiting again cannot help
      // then, so the answer is the one the poll gives, not "start again".
      // eslint-disable-next-line no-await-in-loop -- reached once, on the way out.
      if (!(await paneExists(context, pane, options.signal))) {
        return {
          cursor: null,
          effectiveTimeoutMs: options.timeoutMs,
          matched: null,
          missedBytes: last.missedBytes,
          outcome: "pane_died",
          output: last.text,
          streamFailure: null,
        };
      }
      return {
        cursor: null,
        effectiveTimeoutMs: options.timeoutMs,
        matched: null,
        missedBytes: last.missedBytes,
        outcome: "stream_lost",
        output: last.text,
        streamFailure: tail.endReason ?? "connection_lost",
      };
    }
    if (change === "changed") freshOutputSeen = true;
    if (
      change === "changed" ||
      change === "cancelled" ||
      performance.now() - askedAlive < LIVENESS_MS
    ) {
      continue;
    }

    // Nothing arrived, and a pane that has died will never make anything
    // arrive. Waiting out the deadline reports the death long after it mattered.
    askedAlive = performance.now();
    // eslint-disable-next-line no-await-in-loop -- only a wait hearing nothing pays this.
    if (!(await paneExists(context, pane, options.signal))) {
      const last = tail.read(from);
      return {
        cursor: last.cursor,
        effectiveTimeoutMs: options.timeoutMs,
        matched: null,
        missedBytes: last.missedBytes,
        outcome: "pane_died",
        output: last.text,
        streamFailure: null,
      };
    }
  }
}

function waitNote(report: WaitReport, describe: string, alreadyOnScreen: boolean): string {
  switch (report.outcome) {
    case "matched":
      return `matched ${describe}`;
    case "cancelled":
      return "cancelled before it matched";
    case "pane_died":
      return "the pane exited before it matched";
    case "stream_lost":
      return `the live stream ended (${report.streamFailure ?? "connection_lost"}). Omit cursor to start again`;
    case "output_lost":
      return "output passed the retained tail before it could be checked. Omit cursor to start a fresh wait";
    case "timed_out": {
      const reason = alreadyOnScreen
        ? `${describe} is on screen. The wait saw no new match`
        : `no match in ${String(report.effectiveTimeoutMs)}ms`;
      const retry =
        report.cursor === null
          ? "omit cursor for a fresh wait"
          : `pass cursor=${report.cursor} to resume`;
      return `${reason}. On retry, ${retry}`;
    }
  }
}

/** A miss includes the current screen so the caller can check earlier output. */
async function renderWait(
  context: ToolContext,
  pane: ReadablePane,
  report: WaitReport,
  maxLines: number | undefined,
  describe: string,
  matches: MatchOutput,
  signal?: AbortSignal,
): Promise<CallToolResult> {
  const paneId = pane.id;
  const limit = effectiveResultLines(context.policy, maxLines);
  const output = boundText(
    report.output === "" ? [] : report.output.split("\n"),
    limit,
    MAX_RESULT_BYTES,
  );
  const screenBudget = MAX_RESULT_BYTES - output.returnedBytes;
  const capture =
    report.outcome === "matched" || report.outcome === "cancelled"
      ? undefined
      : await pane
          .captureBounded({
            byteLimit: screenBudget,
            lineLimit: limit,
            ...(signal === undefined ? {} : { signal }),
          })
          .catch(() => undefined);
  const boundedScreen = boundText(capture?.lines ?? [], limit, screenBudget);
  const screen = boundedScreen.text;
  const screenClamped =
    capture !== undefined &&
    (capture.byteClamped || capture.range.clamped || boundedScreen.omittedBytes > 0);

  const alreadyOnScreen = screen !== "" && matches(screen) !== undefined;
  const note = waitNote(report, describe, alreadyOnScreen);
  const outputText = renderBoundedText(output, "use shorter waits to collect smaller results");
  const screenText =
    screen === ""
      ? screenClamped
        ? "[pane screen omitted by the result limits]"
        : ""
      : `${screenClamped ? "[pane screen shortened by the result limits]\n" : ""}${screen}`;
  const body =
    screenText === "" ? outputText : `${outputText}\n\n[the pane currently shows]\n${screenText}`;
  const missed =
    report.missedBytes === 0
      ? ""
      : `\n\n[${String(report.missedBytes)} retained bytes were lost before this read; the result is incomplete]`;

  return ok(
    {
      alreadyOnScreen,
      cursor: report.cursor,
      droppedLines: output.droppedLines,
      effectiveTimeoutMs: report.effectiveTimeoutMs,
      matched: report.matched,
      missedBytes: report.missedBytes,
      omittedBytes: output.omittedBytes,
      outcome: report.outcome,
      output: output.text,
      paneId,
      returnedBytes: output.returnedBytes + boundedScreen.returnedBytes,
      screen,
      screenClamped,
      streamFailure: report.streamFailure,
    },
    `${body}${missed}\n\n[${note}]`,
  );
}

const waitOutputSchema = {
  alreadyOnScreen: z
    .boolean()
    .describe("The pattern appears in the returned screen. A wait only matches new output."),
  cursor: paneCursorSchema
    .nullable()
    .describe("Pass a cursor string to resume. If null, omit cursor to start a fresh wait."),
  droppedLines: z.number().int().describe("Output lines omitted by the result limit."),
  effectiveTimeoutMs: z.number().int().describe("The timeout actually enforced, after clamping."),
  matched: z.string().nullable().describe("The text that matched, or null."),
  missedBytes: z
    .number()
    .int()
    .describe("Retained output lost before this read; non-zero means the result is incomplete."),
  omittedBytes: z.number().int().describe("Output bytes omitted by the result ceiling."),
  outcome: waitOutcome.describe("Why the wait ended."),
  output: z.string().describe("The bounded tail of what the pane printed while waiting."),
  paneId: paneIdSchema,
  returnedBytes: z.number().int().describe("UTF-8 bytes returned across output and screen."),
  screen: z
    .string()
    .describe(
      "What the pane shows now after a miss, unless result limits omit it; see screenClamped.",
    ),
  screenClamped: z.boolean().describe("Whether result limits shortened the pane screen."),
  streamFailure: z
    .enum(["connection_lost", "events_dropped", "expired", "hub_closed", "topology_changed"])
    .nullable()
    .describe("Why the live stream ended, or null while it remained valid."),
};

export function registerWait(mcp: ToolRegistrar, context: ToolContext): void {
  const inputSchema = {
    cursor: paneCursorSchema
      .optional()
      .describe(
        context.policy.liveEnabled
          ? "Resume from a live cursor returned by an earlier capture or wait."
          : "Ignored when live streaming is disabled.",
      ),
    maxLines: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Keep at most this many lines, from the end. Defaults to the server limit."),
    paneId: paneIdSchema,
    patterns: requestTextArray("pattern", "patterns")
      .optional()
      .describe("Any one of these ends the wait. Omit to wait for any output at all."),
    regex: z
      .boolean()
      .optional()
      .describe("Interpret patterns using libtmux's bounded regular-expression grammar."),
    timeoutMs: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Clamped by the server ceiling; the result reports what was used."),
  };

  const description =
    "Wait for new output from another process or person. " +
    (context.policy.liveEnabled
      ? "Uses tmux notifications on 3.7 or newer when available. Otherwise polls the pane. "
      : "Polls the pane for visible changes. ") +
    "Polling can miss text erased between captures and returns a null cursor. " +
    "Check outcome after a timeout. An old match may still be on screen. " +
    "The wait discounts this server's unsubmitted input and ten seconds of submitted echoes. " +
    "Wait for a prompt before typing into a new shell." +
    (toolOffered(context.policy, "run_shell_command")
      ? " Use run_shell_command for the exit status of a command you send."
      : "");

  function buildMatcher(patterns: readonly string[] | undefined, regex: boolean): MatchOutput {
    if (patterns === undefined || patterns.length === 0) {
      return (text, change) =>
        change === undefined ? text.slice(-80) || undefined : change.excerpt();
    }
    if (!regex) {
      return (text, change) =>
        patterns.find((pattern) =>
          change === undefined ? text.includes(pattern) : hasNewLiteralMatch(text, pattern, change),
        );
    }
    const compiled = patterns.map((pattern) => {
      const checked = compileBoundedRegex(pattern);
      return { expression: new RegExp(checked.source, `${checked.flags}g`), pattern };
    });
    return (text, change) => {
      if (change === undefined) {
        return compiled.find(({ expression }) => text.search(expression) !== -1)?.pattern;
      }
      return compiled.find(({ expression }) => hasNewRegexMatch(text, expression, change))?.pattern;
    };
  }

  async function run(
    signal: AbortSignal | undefined,
    args: {
      cursor?: string | undefined;
      maxLines?: number | undefined;
      paneId: string;
      patterns?: string[] | undefined;
      regex?: boolean | undefined;
      timeoutMs?: number | undefined;
    },
  ): Promise<CallToolResult> {
    const matcher = buildMatcher(args.patterns, args.regex === true);

    const snapshot = await context.snapshot(signal);
    const pane = requirePane(snapshot, args.paneId);
    if (isFailure(pane)) return pane;

    if (context.policy.liveEnabled && args.cursor !== undefined) {
      const tail = await context.hub.tail(pane.format.session_id, pane.id, signal);
      const stale =
        tail === undefined ? undefined : requireLiveCursor(tail, args.cursor, args.paneId);
      if (stale !== undefined) return stale;
    }

    const report = await waitForOutput(context, pane, {
      ...(args.cursor === undefined ? {} : { cursor: args.cursor }),
      matches: matcher,
      ...(signal === undefined ? {} : { signal }),
      timeoutMs: effectiveWaitMs(context.policy, args.timeoutMs),
    });
    return renderWait(
      context,
      pane,
      report,
      args.maxLines,
      args.patterns === undefined || args.patterns.length === 0
        ? "new output"
        : args.patterns.join(" or "),
      matcher,
      signal,
    );
  }

  mcp.registerTool(
    "wait_for_text",
    {
      description,
      inputSchema,
      outputSchema: waitOutputSchema,
      title: "Wait for output",
    },
    (args, extra) => run(extra.signal, args),
  );

  mcp.registerTool(
    "wait_for_exit",
    {
      description:
        "Wait until the program in a pane exits and return its exit status or signal. Use " +
        "it for a pane you did not start, such as a person's build or a server someone " +
        "launched; for run_program and start_program, their own results report the exit. " +
        "A pane that closes on exit still reports its status; a pane killed from outside " +
        "during the wait has none and answers gone within about two seconds, and a pane id " +
        "that is already gone is not found. A pane at a " +
        "shell prompt exits only when the shell does: for a command typed into it, use " +
        "run_shell_command or wait_for_text. Requires tmux 3.8 or newer.",
      inputSchema: {
        paneId: paneIdSchema,
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            `How long to wait for the exit: ${String(DEFAULT_BLOCKING_WAIT_MS / 1000)} seconds ` +
              "when omitted, clamped by the server ceiling; the result reports what was used, " +
              "and timed_out leaves the program running.",
          ),
      },
      outputSchema: {
        effectiveTimeoutMs: z.number().int().describe("The timeout enforced."),
        exitStatus: z
          .number()
          .int()
          .nullable()
          .describe(
            "The exit status, as tmux read it from the pane's process: null when a signal " +
              "ended it, with signal set, or when it has not exited.",
          ),
        outcome: z
          .enum(["completed", "timed_out", "gone", "cancelled"])
          .describe(
            "completed: the program ended; exitStatus holds its status, or is null with " +
              "signal set. timed_out: it still runs; call again to keep waiting. gone: the " +
              "pane was removed without an exit status. cancelled: the request was cancelled.",
          ),
        signal: z
          .string()
          .nullable()
          .describe('The signal that ended the program, such as "SIGTERM"; otherwise null.'),
      },
      title: "Wait for a pane's program to exit",
    },
    async ({ paneId, timeoutMs }, extra) => {
      const pane = requirePane(await context.snapshot(), paneId);
      if (isFailure(pane)) return pane;
      const effectiveTimeoutMs = effectiveWaitMs(context.policy, timeoutMs);
      const answer = (
        outcome: "cancelled" | "completed" | "gone" | "timed_out",
        exitStatus: number | null,
        signal: string | null,
        headline: string,
      ): CallToolResult => ok({ effectiveTimeoutMs, exitStatus, outcome, signal }, `[${headline}]`);
      try {
        const exit = await pane.waitForExit({
          signal: extra.signal,
          timeoutMs: effectiveTimeoutMs,
        });
        return answer(
          "completed",
          exit.exitCode,
          exit.signalCode,
          exit.signalCode === null
            ? `exit ${String(exit.exitCode)}`
            : `ended by ${exit.signalCode}`,
        );
      } catch (error) {
        if (error instanceof WaitTimeoutError) {
          return answer(
            "timed_out",
            null,
            null,
            `still running after ${String(effectiveTimeoutMs)}ms`,
          );
        }
        if (error instanceof ObjectNotFoundError) {
          return answer("gone", null, null, `${paneId} was removed without an exit status`);
        }
        if (error instanceof TmuxTransportError && error.kind === "cancelled") {
          return answer("cancelled", null, null, "request cancelled; the program still runs");
        }
        throw error;
      }
    },
  );
}
