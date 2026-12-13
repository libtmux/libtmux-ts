/** Read a rendered pane or follow new output from a live cursor. */

import { z } from "zod";
import { requireActive } from "../abort.js";
import { requireLiveCursor, type ToolContext } from "../context.js";
import { effectiveResultLines, MAX_RESULT_BYTES } from "../policy.js";
import { toolOffered, type ToolRegistrar } from "../register.js";
import { boundText, fail, ok, renderBoundedText, tailBytes, tailLines } from "../results.js";
import { paneCursorSchema, paneIdSchema } from "../schemas.js";
import { isFailure, requirePane } from "../target_resolution.js";

/** How much of a first observation is seeded from the pane's visible screen. */
const SEED_LINES = 100;

export function registerCapture(mcp: ToolRegistrar, context: ToolContext): void {
  const live = context.policy.liveEnabled;
  const canCapture = toolOffered(context.policy, "capture_pane");
  const narrow = canCapture
    ? "use capture_pane with a narrower range"
    : "raise maxLines up to the server limit";

  mcp.registerTool(
    "capture_pane",
    {
      description:
        "The text a pane is showing, or its scrollback. Negative `start` reaches " +
        "back into history (-100 is a hundred lines above the top of the screen)." +
        (live && toolOffered(context.policy, "capture_since")
          ? " For repeated reads on tmux 3.7 or newer, use capture_since with its returned cursor."
          : ""),
      inputSchema: {
        end: z
          .number()
          .int()
          .optional()
          .describe(
            "Last line, on the same scale as start: 0 is the top of the visible " +
              "screen and negative reaches back into history. It does not count " +
              "back from the bottom, so end:-1 is one line above the screen top, " +
              "not the last line of output.",
          ),
        joinWrapped: z.boolean().optional().describe("Rejoin lines tmux wrapped."),
        maxLines: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Keep at most this many lines, from the end. Defaults to the server limit."),
        paneId: paneIdSchema,
        start: z
          .number()
          .int()
          .optional()
          .describe("First line; negative reaches into scrollback."),
      },
      outputSchema: {
        byteClamped: z.boolean().describe("Whether the byte ceiling shortened the capture."),
        droppedLines: z.number().int().describe("Lines cut from the front to fit maxLines."),
        effectiveEnd: z.number().int().nullable(),
        effectiveStart: z.number().int().nullable(),
        omittedBytes: z.number().int(),
        paneId: paneIdSchema,
        rangeClamped: z.boolean().describe("Whether a result ceiling shortened the range."),
        returnedBytes: z.number().int(),
        text: z.string(),
        totalLines: z.number().int().describe("How many lines the capture held before trimming."),
      },
      title: "Capture pane",
    },
    async ({ end, joinWrapped, maxLines, paneId, start }, extra) => {
      const snapshot = await context.snapshot(extra.signal);
      const pane = requirePane(snapshot, paneId);
      if (isFailure(pane)) return pane;

      const limit = effectiveResultLines(context.policy, maxLines);
      const bounded = await pane.captureBounded({
        signal: extra.signal,
        byteLimit: MAX_RESULT_BYTES,
        ...(end === undefined ? {} : { end }),
        ...(joinWrapped === undefined ? {} : { joinWrapped }),
        lineLimit: limit,
        ...(start === undefined ? {} : { start }),
      });
      const { lines: captured, range } = bounded;
      const trimmed = tailLines(captured, limit);
      const byteTrimmed = tailBytes(trimmed.lines.join("\n"), MAX_RESULT_BYTES);
      const byteClamped = bounded.byteClamped || byteTrimmed.droppedBytes > 0;
      const structured = {
        byteClamped,
        droppedLines: trimmed.droppedLines,
        effectiveEnd: range.end ?? null,
        effectiveStart: range.start ?? null,
        omittedBytes: byteTrimmed.droppedBytes,
        paneId,
        rangeClamped: range.clamped,
        returnedBytes: Buffer.byteLength(byteTrimmed.text, "utf8"),
        text: byteTrimmed.text,
        totalLines: captured.length,
      };

      const rangeNotice = range.clamped
        ? bounded.byteClamped && range.start === undefined && range.end === undefined
          ? `[capture omitted: no complete row fits the ${String(MAX_RESULT_BYTES)}-byte result ceiling]`
          : `[capture range clamped: ${String(range.start)} through ${String(range.end)}]`
        : "";
      const byteNotice =
        byteTrimmed.droppedBytes === 0
          ? ""
          : `[${String(byteTrimmed.droppedBytes)} earlier bytes omitted; narrow the requested range]`;
      const lineNotice =
        trimmed.droppedLines === 0
          ? ""
          : `[${String(trimmed.droppedLines)} earlier lines omitted; raise maxLines within the server limit]`;
      return {
        content: [
          {
            text: [rangeNotice, lineNotice, byteNotice, byteTrimmed.text]
              .filter((part) => part !== "")
              .join("\n"),
            type: "text",
          },
        ],
        structuredContent: structured,
      };
    },
  );

  mcp.registerTool(
    "capture_since",
    {
      description: live
        ? "On tmux 3.7 or newer, omit cursor to read the screen. Pass the returned cursor " +
          "to read new output in write order. Set waitMs to wait for more. " +
          "Without a live stream, each call returns a bounded screen capture and a null cursor." +
          (canCapture
            ? " Use capture_pane for a rendered view of progress bars and full-screen programs."
            : "")
        : "Read the current screen. Live streaming is disabled. Each call returns immediately with a null cursor.",
      inputSchema: {
        cursor: paneCursorSchema
          .optional()
          .describe(
            live
              ? "The cursor from your previous capture_since. Omit on the first call."
              : "Ignored while live streaming is disabled.",
          ),
        maxLines: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Keep at most this many lines, from the end. Defaults to the server limit."),
        paneId: paneIdSchema,
        waitMs: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            live
              ? "Wait up to this long for new output before answering. Default 0."
              : "Ignored while live streaming is disabled. effectiveTimeoutMs is 0.",
          ),
      },
      outputSchema: {
        byteClamped: z.boolean().describe("Whether the byte ceiling shortened this result."),
        cursor: paneCursorSchema
          .nullable()
          .describe(
            live
              ? "Pass this to the next capture_since call; null means streaming was unavailable."
              : "Always null while live streaming is disabled.",
          ),
        droppedLines: z.number().int(),
        effectiveTimeoutMs: z
          .number()
          .int()
          .describe("The wait ceiling applied; zero when this call did not wait on a live stream."),
        missedBytes: z
          .number()
          .int()
          .describe(
            "Output that scrolled past before this read reached it. Non-zero means you fell behind.",
          ),
        paneId: paneIdSchema,
        omittedBytes: z.number().int().describe("Result bytes omitted after capture or streaming."),
        rangeClamped: z.boolean().describe("Whether result limits shortened a grid capture."),
        returnedBytes: z.number().int(),
        seeded: z
          .boolean()
          .describe(
            live
              ? "True when this call started the watch and returned the screen."
              : "Always true because each call returns a fresh screen capture.",
          ),
        streaming: z
          .boolean()
          .describe(
            live
              ? "False when no control connection was available and this fell back to capturing."
              : "Always false while live streaming is disabled.",
          ),
        text: z.string(),
      },
      title: live ? "Observe new output" : "Capture current pane",
    },
    async ({ cursor, maxLines, paneId, waitMs }, extra) => {
      const snapshot = await context.snapshot(extra.signal);
      const pane = requirePane(snapshot, paneId);
      if (isFailure(pane)) return pane;
      const sessionId = pane.format.session_id;

      // Whether to seed is a question about the call, not about the server:
      // deciding it on whether a tail happened to exist handed the second
      // caller the whole retained buffer and told it it had not been seeded.
      const seeding = cursor === undefined;
      const tail = context.policy.liveEnabled
        ? await context.hub.tail(sessionId, paneId, extra.signal)
        : undefined;
      requireActive(extra.signal);

      if (tail === undefined) {
        const limit = effectiveResultLines(context.policy, maxLines);
        const captured = await pane.captureBounded({
          signal: extra.signal,
          byteLimit: MAX_RESULT_BYTES,
          lineLimit: limit,
        });
        const bounded = boundText(captured.lines, limit, MAX_RESULT_BYTES);
        return ok(
          {
            byteClamped: captured.byteClamped || bounded.omittedBytes > 0,
            cursor: null,
            droppedLines: bounded.droppedLines,
            effectiveTimeoutMs: 0,
            missedBytes: 0,
            omittedBytes: bounded.omittedBytes,
            paneId,
            rangeClamped: captured.range.clamped,
            returnedBytes: bounded.returnedBytes,
            seeded: true,
            streaming: false,
            text: bounded.text,
          },
          renderBoundedText(bounded, narrow),
        );
      }

      const stale = requireLiveCursor(tail, cursor, paneId);
      if (stale !== undefined) return stale;

      if (seeding) {
        // Mark the stream before capturing. Output racing the capture may be
        // repeated on the next call, but it can never disappear between them.
        const seededCursor = tail.cursor;
        const limit = effectiveResultLines(context.policy, maxLines);
        const captured = await pane.captureBounded({
          signal: extra.signal,
          byteLimit: MAX_RESULT_BYTES,
          lineLimit: limit,
          start: -SEED_LINES,
        });
        const ended = requireLiveCursor(tail, seededCursor, paneId);
        if (ended !== undefined) return ended;
        const bounded = boundText(captured.lines, limit, MAX_RESULT_BYTES);
        return ok(
          {
            byteClamped: captured.byteClamped || bounded.omittedBytes > 0,
            cursor: seededCursor,
            droppedLines: bounded.droppedLines,
            effectiveTimeoutMs: 0,
            missedBytes: 0,
            omittedBytes: bounded.omittedBytes,
            paneId,
            rangeClamped: captured.range.clamped,
            returnedBytes: bounded.returnedBytes,
            seeded: true,
            streaming: true,
            text: bounded.text,
          },
          `${renderBoundedText(bounded, narrow)}\n\n[watching ${paneId}; pass cursor=${seededCursor} next time]`,
        );
      }

      const wait = Math.min(waitMs ?? 0, context.policy.blockingWaitMaxMs);
      const deadline = performance.now() + wait;
      let delta = tail.read(cursor);
      // Waits on the stream itself rather than re-reading it on a timer, so a
      // pane that stays quiet costs nothing and one that speaks is answered as
      // soon as tmux says so.
      while (delta.text === "" && extra.signal.aborted !== true) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) break;
        // eslint-disable-next-line no-await-in-loop -- each read follows its wait.
        const change = await tail.changed(remaining, extra.signal);
        if (change === "closed") {
          return requireLiveCursor(tail, cursor, paneId) ?? fail({ reason: "Live stream ended." });
        }
        delta = tail.read(cursor);
      }

      const bounded = boundText(
        delta.text === "" ? [] : delta.text.split("\n"),
        effectiveResultLines(context.policy, maxLines),
        MAX_RESULT_BYTES,
      );
      const body =
        delta.text === ""
          ? `[nothing new on ${paneId} since cursor ${String(cursor ?? "start")}]`
          : renderBoundedText(bounded, "read more often to keep each delta smaller");
      const missed =
        delta.missedBytes === 0
          ? ""
          : `\n[${String(delta.missedBytes)} bytes scrolled past before this read. Omit cursor for a fresh screen]`;

      return ok(
        {
          byteClamped: bounded.omittedBytes > 0,
          cursor: delta.cursor,
          droppedLines: bounded.droppedLines,
          effectiveTimeoutMs: wait,
          missedBytes: delta.missedBytes,
          omittedBytes: bounded.omittedBytes,
          paneId,
          rangeClamped: false,
          returnedBytes: bounded.returnedBytes,
          seeded: false,
          streaming: true,
          text: bounded.text,
        },
        `${body}${missed}`,
      );
    },
  );
}
