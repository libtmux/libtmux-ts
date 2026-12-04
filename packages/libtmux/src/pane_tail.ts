import { randomUUID } from "node:crypto";
import { parsePaneId } from "./_internal/runtime/ids.js";
import type { PaneIdInput, SessionId } from "./common.js";
import type { AbortLike, TmuxEventStream } from "./types.js";

/** How much of a pane's output one tail retains. */
const DEFAULT_TAIL_BYTES = 256 * 1024;

/** The wire shape of a cursor returned by {@link PaneTail}. */
export const PANE_CURSOR_PATTERN: RegExp = /^ltxc1\.[0-9a-f]{32}\.(?:0|[1-9][0-9]*)$/u;

export type PaneTailChange = "cancelled" | "changed" | "closed" | "timed_out";

export type PaneTailEndReason =
  | "closed"
  | "connection_lost"
  | "events_dropped"
  | "expired"
  | "hub_closed"
  | "topology_changed";

export type PaneCursorProblem =
  | { readonly kind: "ahead"; readonly bytes: number }
  | { readonly kind: "different_stream" }
  | { readonly kind: "malformed" };

/** Retention for a live pane text tail. */
export interface PaneTailOptions {
  /** Maximum filtered UTF-8 bytes retained. Defaults to 256 KiB. */
  readonly maxBytes?: number;
}

/** Text retained after a cursor and any loss before it. */
export interface PaneTailRead {
  readonly cursor: string;
  readonly missedBytes: number;
  readonly text: string;
}

interface ParsedCursor {
  readonly generation: string;
  readonly offset: number;
}

function parseCursor(cursor: string): ParsedCursor | undefined {
  if (!PANE_CURSOR_PATTERN.test(cursor)) return undefined;
  const [, generation, rawOffset] = cursor.split(".");
  const offset = Number(rawOffset);
  if (generation === undefined || !Number.isSafeInteger(offset)) return undefined;
  return { generation, offset };
}

/**
 * A pane's output as readable text with an absolute UTF-8 byte cursor.
 *
 * The cursor counts bytes seen since the tail opened, so a reader that
 * says where it got to is told exactly what arrived after that and nothing
 * else. Anchoring on a live stream rather than on a grid line is what makes
 * this survive `history-limit` trimming, which invalidates a grid anchor
 * silently.
 *
 * What is stored has already been through {@link TextFilter}: the raw form is
 * escape sequences a reader cannot use, and filtering on the way in is what
 * keeps the filter's state in step with the stream.
 */
export class PaneTail implements AsyncDisposable {
  #chunks: Buffer[] = [];
  #chunkHead = 0;
  #bufferedBytes = 0;
  /** When something last read this tail, for deciding whether it is still wanted. */
  #touched = Date.now();
  /** Absolute byte offset of the first character still held. */
  #base = 0;
  #end = 0;
  #endReason: PaneTailEndReason | undefined;
  readonly #filter: TextFilter;
  readonly #generation = randomUUID().replaceAll("-", "");
  readonly #limit: number;
  readonly #waiters = new Set<(change: PaneTailChange) => void>();
  #events: TmuxEventStream | undefined;
  #collecting: Promise<void> | undefined;
  #sourceError: unknown;
  readonly paneId: string;

  /** Construct a tail whose owner supplies its output and continuity. */
  constructor(paneId: string, limit: number = DEFAULT_TAIL_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("pane tail limit must be a non-negative safe integer");
    }
    this.paneId = paneId;
    this.#limit = limit;
    this.#filter = new TextFilter(limit);
  }

  /**
   * Retain decoded output from a stream attached to the pane's session.
   *
   * Give it a fresh stream from `Server.watch` or `ConnectedServer.subscribe`.
   * The tail consumes the stream and closes it when disposed or when it
   * detects loss. Use `pane.capture()` for a separate snapshot of the screen.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * await using tail = await PaneTail.open(server.watch({ target: session.id }), pane.id);
   * const before = tail.cursor;
   * await pane.sendKeys("hello");
   * await tail.changed(5_000);
   * tail.read(before);
   * ```
   */
  static async open(
    events: TmuxEventStream,
    paneId: PaneIdInput,
    options: PaneTailOptions = {},
  ): Promise<PaneTail> {
    let tail: PaneTail;
    try {
      tail = new PaneTail(parsePaneId(paneId), options.maxBytes);
      await events.ready();
    } catch (error) {
      await events.close().catch((cleanup: unknown) => {
        throw new AggregateError(
          [error, cleanup],
          "pane tail could not attach or close its stream",
          { cause: error },
        );
      });
      throw error;
    }
    tail.#events = events;
    tail.#collecting = tail.#collect(events);
    return tail;
  }

  async #collect(events: TmuxEventStream): Promise<void> {
    let reason: PaneTailEndReason = "connection_lost";
    let session: SessionId | undefined;
    try {
      for await (const event of events) {
        if (events.dropped > 0 || (event.kind === "pause" && event.paneId === this.paneId)) {
          reason = "events_dropped";
          break;
        }
        if (event.kind === "reconnecting" || event.kind === "reconnected") break;
        if (event.kind === "session-changed") {
          // A fresh watch buffers its initial session announcement during attach.
          if (event.sessionId !== session && (session !== undefined || this.#end > 0)) {
            reason = "topology_changed";
            break;
          }
          session = event.sessionId;
        }
        if (event.kind === "output" && event.paneId === this.paneId) this.append(event.data);
      }
    } catch (error) {
      this.#sourceError = error;
    } finally {
      this.close(events.dropped > 0 ? "events_dropped" : reason);
      await events.close().catch((error: unknown) => {
        this.#sourceError ??= error;
      });
      this.#events = undefined;
    }
  }

  /** The offset a reader should quote to be told only what comes next. */
  get cursor(): string {
    return `ltxc1.${this.#generation}.${String(this.#end)}`;
  }

  /** Why this tail can no longer receive output, if it has ended. */
  get endReason(): PaneTailEndReason | undefined {
    return this.#endReason;
  }

  /** The underlying observer failure, when the stream supplied one. */
  get sourceError(): unknown {
    return this.#sourceError;
  }

  append(raw: string): void {
    if (this.#endReason !== undefined) return;
    const data = this.#filter.push(raw);
    if (data === "") return;
    const bytes = Buffer.from(data, "utf8");
    this.#chunks.push(bytes);
    this.#bufferedBytes += bytes.length;
    this.#end += bytes.length;
    this.#trim();
    const waiting = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiting) wake("changed");
  }

  /** End this stream and release every reader waiting on it. */
  close(reason: PaneTailEndReason = "closed"): void {
    if (this.#endReason !== undefined) return;
    this.#endReason = reason;
    const waiting = [...this.#waiters];
    this.#waiters.clear();
    for (const wake of waiting) wake("closed");
    void this.#events?.close().catch((error: unknown) => {
      this.#sourceError ??= error;
    });
  }

  /** End the tail and join its observer. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.#collecting;
  }

  /** Keep a UTF-8 boundary at the start while holding no more than the limit. */
  #trim(): void {
    let excess = this.#bufferedBytes - this.#limit;
    while (excess > 0 && this.#chunkHead < this.#chunks.length) {
      const chunk = this.#chunks[this.#chunkHead];
      if (chunk === undefined) break;
      if (excess >= chunk.length) {
        this.#chunks[this.#chunkHead] = Buffer.alloc(0);
        this.#chunkHead += 1;
        this.#base += chunk.length;
        this.#bufferedBytes -= chunk.length;
        excess -= chunk.length;
        continue;
      }

      let cut = excess;
      while (cut < chunk.length && (chunk[cut]! & 0xc0) === 0x80) cut += 1;
      this.#chunks[this.#chunkHead] = Buffer.from(chunk.subarray(cut));
      this.#base += cut;
      this.#bufferedBytes -= cut;
      excess -= cut;
    }

    if (this.#chunkHead === this.#chunks.length) {
      this.#chunks = [];
      this.#chunkHead = 0;
    } else if (this.#chunkHead >= 64 && this.#chunkHead * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#chunkHead);
      this.#chunkHead = 0;
    }
  }

  /**
   * Resolve when more output arrives, when `timeoutMs` passes, or when `signal`
   * aborts.
   *
   * Lets a reader wait on the stream itself rather than re-asking it, which is
   * what makes a wait cost nothing while nothing is happening. The signal is
   * what lets a caller that has gone away stop it early.
   *
   * The result distinguishes output, timeout, cancellation, and a stream that
   * ended. A reader must not infer those states from an unchanged cursor.
   */
  changed(timeoutMs: number, signal?: AbortLike): Promise<PaneTailChange> {
    this.#touched = Date.now();
    if (signal?.aborted === true) return Promise.resolve("cancelled");
    if (this.#endReason !== undefined) return Promise.resolve("closed");
    return new Promise((resolve) => {
      let settled = false;
      const finish = (change: PaneTailChange): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#waiters.delete(wake);
        signal?.removeEventListener("abort", cancelled);
        resolve(change);
      };
      const wake = (change: PaneTailChange): void => {
        finish(change);
      };
      const cancelled = (): void => {
        finish("cancelled");
      };
      const timer = setTimeout(() => finish("timed_out"), timeoutMs);
      signal?.addEventListener("abort", cancelled, { once: true });
      this.#waiters.add(wake);
    });
  }

  /**
   * How long since anything read this tail.
   *
   * Reading is what keeps a tail alive; a pane writing into one nobody is
   * watching is not a reason to hold a connection open for it.
   */
  idleMs(now: number): number {
    return this.#waiters.size > 0 ? 0 : now - this.#touched;
  }

  cursorProblem(from: string | undefined): PaneCursorProblem | undefined {
    if (from === undefined) return undefined;
    const parsed = parseCursor(from);
    if (parsed === undefined) return { kind: "malformed" };
    if (parsed.generation !== this.#generation) return { kind: "different_stream" };
    if (parsed.offset > this.#end) return { bytes: parsed.offset - this.#end, kind: "ahead" };
    return undefined;
  }

  /**
   * What arrived after `from`.
   *
   * `missedBytes` is what could not be returned before this read reached it —
   * normally because it fell out of the buffer. A caller-supplied cursor inside
   * a multibyte character also skips to the next boundary instead of returning
   * replacement text. Cursors returned by this class are always boundaries.
   */
  read(from?: string): PaneTailRead {
    this.#touched = Date.now();
    const problem = this.cursorProblem(from);
    if (problem !== undefined) {
      const reason =
        problem.kind === "different_stream"
          ? "cursor belongs to a different pane tail"
          : problem.kind === "ahead"
            ? "cursor is past this pane tail"
            : "malformed pane-tail cursor";
      throw new RangeError(reason);
    }
    const start = from === undefined ? this.#base : (parseCursor(from)?.offset ?? this.#base);
    let missed = Math.max(0, this.#base - start);
    let skip = Math.max(0, start - this.#base);
    const parts: Buffer[] = [];
    let size = 0;
    for (let index = this.#chunkHead; index < this.#chunks.length; index += 1) {
      const chunk = this.#chunks[index];
      if (chunk === undefined || chunk.length === 0) continue;
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      let offset = skip;
      skip = 0;
      while (offset < chunk.length && (chunk[offset]! & 0xc0) === 0x80) {
        offset += 1;
        missed += 1;
      }
      if (offset >= chunk.length) continue;
      const part = chunk.subarray(offset);
      parts.push(part);
      size += part.length;
    }
    return Object.freeze({
      cursor: this.cursor,
      missedBytes: missed,
      text: Buffer.concat(parts, size).toString("utf8"),
    });
  }
}

/**
 * Turning a pane's byte stream into text worth reading.
 *
 * A pane writes for a terminal, not for a reader: the bytes carry cursor
 * movement, colour, and repaint alongside the characters. A shell that colours
 * its input puts an escape between every pair of letters, so a pattern matched
 * against the raw stream matches only when nothing coloured it.
 *
 * This is not a terminal. It removes the sequences that sit between characters
 * and turns carriage returns into line breaks, so a line rewritten in place
 * reads as a later line rather than running into the one it replaced. What it
 * cannot do is resolve cursor addressing: a program that draws by moving the
 * cursor comes out here in the order it was written, not the order it appears.
 * `capture_pane` reads tmux's rendered grid and is the answer when that matters.
 *
 * Ported from the same filter in libtmux-rs, which this shares a wire format
 * with. Stateful on purpose — tmux splits its notifications wherever it likes,
 * so an escape sequence can straddle two of them.
 */

const ESCAPE = 0x1b;
const BELL = 0x07;
const BACKSPACE = 0x08;

/** An escape sequence's intermediate bytes, which precede its final one. */
function isIntermediate(code: number): boolean {
  return code >= 0x20 && code <= 0x2f;
}

type State =
  | "control-sequence"
  | "escape"
  | "escape-intermediate"
  | "string"
  | "string-escape"
  | "text";

/** Strips escape sequences from a pane's output, across chunk boundaries. */
export class TextFilter {
  #state: State = "text";
  /** The readable code points on the line currently being emitted. */
  readonly #line: string[] = [];
  #lineBytes = 0;
  #lineHead = 0;
  readonly #lineLimit: number;
  /** Whether the last byte was a carriage return, which decides the next break. */
  #pendingReturn = false;

  constructor(lineLimit: number = 256 * 1024) {
    if (!Number.isSafeInteger(lineLimit) || lineLimit < 0) {
      throw new RangeError("text filter line limit must be a non-negative safe integer");
    }
    this.#lineLimit = lineLimit;
  }

  /** The readable text of one chunk. */
  push(chunk: string): string {
    let out = "";
    for (const character of chunk) {
      out = this.#pushCharacter(character, out);
    }
    return out;
  }

  #pushCharacter(character: string, out: string): string {
    const code = character.codePointAt(0) ?? 0;
    switch (this.#state) {
      case "text": {
        return this.#pushTextCharacter(character, code, out);
      }
      case "escape": {
        if (character === "[") this.#state = "control-sequence";
        // OSC, APC, PM and DCS all run to a string terminator.
        else if (character === "]" || character === "_" || character === "^" || character === "P") {
          this.#state = "string";
        }
        // An intermediate byte means the final one is still to come. Treating
        // it as the end emitted the final byte as text, and `ESC ( B` is how
        // xterm's `sgr0` starts — so a `tput sgr0` left a `B` in the output.
        else if (isIntermediate(code)) this.#state = "escape-intermediate";
        else this.#state = "text";
        return out;
      }
      case "escape-intermediate": {
        // Intermediates may repeat; the first byte that is not one ends the
        // sequence and is consumed with it.
        if (!isIntermediate(code)) this.#state = "text";
        return out;
      }
      case "control-sequence": {
        if (code >= 0x40 && code <= 0x7e) this.#state = "text";
        return out;
      }
      case "string": {
        if (code === BELL) this.#state = "text";
        else if (code === ESCAPE) this.#state = "string-escape";
        return out;
      }
      case "string-escape": {
        // `ESC \` ends the string; any other ESC-something goes back to waiting
        // for a terminator rather than ending it.
        this.#state = character === "\\" ? "text" : "string";
        return out;
      }
    }
  }

  #pushTextCharacter(character: string, code: number, out: string): string {
    if (code === ESCAPE) {
      this.#state = "escape";
      return out;
    }
    if (character === "\r") {
      // Held: `\r\n` is one line break, and a lone `\r` is a line rewritten in
      // place, which reads better as another line than as text over the old.
      this.#pendingReturn = true;
      return out;
    }
    if (character === "\n") {
      this.#pendingReturn = false;
      this.#clearLine();
      return `${out}\n`;
    }
    if (code === BACKSPACE) {
      // A backspace is how a shell erases; dropping the erased character keeps
      // a re-edited command line from reading as both versions at once.
      const flushed = this.#flushReturn(out);
      if (!this.#popLine()) return flushed;
      const local = flushed.slice(flushed.lastIndexOf("\n") + 1);
      if (local !== "") return withoutLastCodePoint(flushed);
      // Text returned by an earlier push cannot be retracted. Emit the corrected
      // line as a later terminal rewrite instead of corrupting or ignoring it.
      return `${flushed}\n${this.#line.slice(this.#lineHead).join("")}`;
    }
    const flushed = this.#flushReturn(out);
    this.#appendLine(character);
    return flushed + character;
  }

  #flushReturn(out: string): string {
    if (!this.#pendingReturn) return out;
    this.#pendingReturn = false;
    this.#clearLine();
    return `${out}\n`;
  }

  #appendLine(character: string): void {
    const bytes = Buffer.byteLength(character, "utf8");
    this.#line.push(character);
    this.#lineBytes += bytes;
    while (this.#lineBytes > this.#lineLimit && this.#lineHead < this.#line.length) {
      const removed = this.#line[this.#lineHead] ?? "";
      this.#line[this.#lineHead] = "";
      this.#lineHead += 1;
      this.#lineBytes -= Buffer.byteLength(removed, "utf8");
    }
    if (this.#lineHead >= 64 && this.#lineHead * 2 >= this.#line.length) {
      this.#line.splice(0, this.#lineHead);
      this.#lineHead = 0;
    }
  }

  #clearLine(): void {
    this.#line.length = 0;
    this.#lineBytes = 0;
    this.#lineHead = 0;
  }

  #popLine(): boolean {
    if (this.#lineHead >= this.#line.length) return false;
    const removed = this.#line.pop();
    this.#lineBytes -= Buffer.byteLength(removed ?? "", "utf8");
    if (this.#lineHead >= this.#line.length) this.#clearLine();
    return true;
  }
}

function withoutLastCodePoint(value: string): string {
  if (value === "") return value;
  const last = value.charCodeAt(value.length - 1);
  const paired =
    last >= 0xdc00 &&
    last <= 0xdfff &&
    value.length >= 2 &&
    value.charCodeAt(value.length - 2) >= 0xd800 &&
    value.charCodeAt(value.length - 2) <= 0xdbff;
  return value.slice(0, paired ? -2 : -1);
}
