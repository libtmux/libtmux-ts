import { PANE_CURSOR_PATTERN } from "libtmux/pane-tail";
import { MAX_FRAMED_COMMAND_BYTES } from "libtmux/shell-command";
import { z } from "zod";
import {
  MAX_INLINE_REQUEST_BYTES,
  MAX_REQUEST_BYTES,
  MAX_REQUEST_ITEMS,
  PANE_IDLE_MS,
} from "./policy.js";

interface InlineRequestOptions {
  readonly literalFormat?: boolean;
}

/** Bytes the daemon guard needs after quoting one argument. */
function inlineRequestBytes(value: string, options: InlineRequestOptions): number {
  let overhead = 2;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === "'") overhead += 3;
    else if (options.literalFormat && value[index] === "#") overhead += 1;
  }
  return Buffer.byteLength(value, "utf8") + overhead;
}

/** Whether quoted values leave half of a tmux invocation for fixed arguments. */
export function fitsInlineRequest(
  values: readonly (string | undefined)[],
  options: InlineRequestOptions = {},
): boolean {
  let bytes = 0;
  for (const value of values) {
    if (value !== undefined) bytes += inlineRequestBytes(value, options);
  }
  return bytes <= MAX_INLINE_REQUEST_BYTES;
}

/** Validate text quoted into a tmux invocation without copying it into the diagnostic. */
export function inlineRequestText(label: string, options: InlineRequestOptions = {}) {
  return z.string().refine((value) => fitsInlineRequest([value], options), {
    message: `${label} is too large after tmux quoting; the limit is ${String(MAX_INLINE_REQUEST_BYTES)} bytes.`,
  });
}

export const TMUX_FORMAT_SCHEMA_KEY = "x-libtmux-tmux-format";
export const TMUX_FORMAT_LITERALIZATION = "literalized-once";
export const TMUX_FORMAT_VALIDATED_VARIABLE = "validated-variable-name";

/** Account for format escaping when libtmux builds the command. */
export function literalTmuxText(label: string) {
  return inlineRequestText(label, { literalFormat: true }).meta({
    [TMUX_FORMAT_SCHEMA_KEY]: TMUX_FORMAT_LITERALIZATION,
  });
}

/** Validate a command before the shell wrapper expands every byte fivefold. */
export function framedCommandText(label: string) {
  return z
    .string()
    .refine((value) => Buffer.byteLength(value, "utf8") <= MAX_FRAMED_COMMAND_BYTES, {
      message: `${label} must not exceed ${String(MAX_FRAMED_COMMAND_BYTES)} UTF-8 bytes.`,
    });
}

/** Validate request text kept out of argv. */
export function requestText(label: string) {
  return z.string().refine((value) => Buffer.byteLength(value, "utf8") <= MAX_REQUEST_BYTES, {
    message: `${label} must not exceed ${String(MAX_REQUEST_BYTES)} UTF-8 bytes.`,
  });
}

/** Bound the count and combined encoded size of repeated request text. */
export function requestTextArray(itemLabel: string, listLabel: string) {
  return z
    .array(requestText(itemLabel).min(1))
    .max(MAX_REQUEST_ITEMS, `${listLabel} must contain at most ${String(MAX_REQUEST_ITEMS)} items.`)
    .refine(
      (values) =>
        values.reduce((bytes, value) => bytes + Buffer.byteLength(value, "utf8"), 0) <=
        MAX_REQUEST_BYTES,
      {
        message: `${listLabel} must not exceed ${String(MAX_REQUEST_BYTES)} UTF-8 bytes in total.`,
      },
    );
}

/** Shared wire contracts for identifiers accepted by MCP tools. */
export const paneIdSchema = inlineRequestText("paneId")
  .regex(/^%\d+$/u, "Expected a pane id such as %1.")
  .describe("Stable pane id, e.g. %1.");

export const windowIdSchema = inlineRequestText("windowId")
  .regex(/^@\d+$/u, "Expected a window id such as @1.")
  .describe("Stable window id, e.g. @1.");

export const sessionIdSchema = inlineRequestText("sessionId")
  .regex(/^\$\d+$/u, "Expected a session id such as $1.")
  .describe("Stable session id, e.g. $1.");

export const paneCursorSchema = requestText("cursor").regex(
  PANE_CURSOR_PATTERN,
  "Expected a cursor from a live capture or wait.",
);

export function paneCursorInput(live: boolean) {
  return paneCursorSchema
    .optional()
    .describe(
      live
        ? "Resume from a live capture or wait on this pane. Omit cursor on the first call " +
            `or after ${String(PANE_IDLE_MS / 1000)} seconds without a reader.`
        : "Ignored while live streaming is disabled.",
    );
}
