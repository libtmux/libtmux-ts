import { randomUUID } from "node:crypto";
import { parsePaneId } from "./_internal/runtime/ids.js";
import { timerDelay } from "./_internal/timing.js";
import type { PaneIdInput, SessionId } from "./common.js";
import type { AbortLike, TmuxEventStream } from "./types.js";

/** How much of a pane's output one tail retains. */
const DEFAULT_TAIL_BYTES = 256 * 1024;

/** The wire shape of a cursor returned by {@link PaneTail}. */
export const PANE_CURSOR_PATTERN: RegExp = /^ltxc1\.[0-9a-f]{32}\.(?:0|[1-9][0-9]*)$/u;

/**
 * What woke a wait for new tail output.
 *
 * `changed` means readable text arrived. `closed` means collection stopped.
 * A timeout or cancellation ends the wait while collection can continue.
 */
export type PaneTailChange = "cancelled" | "changed" | "closed" | "timed_out";

/**
 * Why the tail stopped collecting output.
 *
 * A caller can close or expire a tail, or close the hub that owns it.
 * A live tail ends when the connection is lost, output events are dropped,
 * or the control client changes sessions.
 */
export type PaneTailEndReason =
  | "closed"
  | "connection_lost"
  | "events_dropped"
  | "expired"
  | "hub_closed"
  | "topology_changed";

/**
 * Why a cursor cannot resume reading this tail.
 *
 * An ahead cursor counts bytes past the current end. A different stream used
 * another generation. A malformed cursor has an invalid wire representation.
 */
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
 * Follow a pane's filtered output with a bounded buffer and a resumable cursor.
 *
 * Cursors count UTF-8 bytes after {@link TextFilter} and survive tmux history
 * trimming. {@link read} reports any bytes a saved cursor can no longer reach.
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

  /**
   * The canonical ID of a live tail or the label of a manually fed tail.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * console.log(tail.paneId); // "%1"
   * ```
   */
  declare readonly paneId: string;

  /**
   * Construct a tail and feed output with {@link append}.
   *
   * The caller tracks continuity and closes the tail when its source stops.
   * @throws RangeError when the byte limit is negative or not a safe integer.
   */
  constructor(paneId: string, limit: number = DEFAULT_TAIL_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new RangeError("pane tail limit must be a non-negative safe integer");
    }
    Object.defineProperty(this, "paneId", { enumerable: true, value: paneId });
    this.#limit = limit;
    this.#filter = new TextFilter(limit);
  }

  /**
   * Start collecting live pane output from a control stream.
   *
   * Pass a fresh stream from `Server.watch` or `ConnectedServer.subscribe`
   * attached to the pane's session. Opening canonicalizes the pane ID and
   * waits for the stream to be ready. The tail receives the pane's output
   * when the attached session can see it, and closes the stream on disposal
   * or loss of continuity.
   * Control mode requires tmux 3.7 or newer.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * if (await server.versionAtLeast("3.7")) {
   *   const events = server.watch({ target: session.id });
   *   await using tail = await PaneTail.open(events, pane.id);
   *   const before = tail.cursor;
   *   const update = tail.changed(1_000);
   *   await pane.sendKeys("printf '%s\\n' tail-ready");
   *   if (await update === "changed") console.log(tail.read(before).text);
   * } else {
   *   console.log((await pane.capture()).join("\n"));
   * }
   * ```
   *
   * @throws QueryValidationError when the pane ID is invalid.
   * @throws RangeError when the retention limit is negative or not a safe integer.
   * @throws VersionTooLowError when the daemon is older than tmux 3.7.
   * @throws AggregateError when setup and stream cleanup both fail.
   */
  static async open(
    events: TmuxEventStream,
    paneId: PaneIdInput,
    options: PaneTailOptions = {},
  ): Promise<PaneTail> {
    let tail: PaneTail;
    try {
      const canonicalId = parsePaneId(paneId).replace(/^%0+(?=\d)/u, "%");
      tail = new PaneTail(canonicalId, options.maxBytes);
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

  /**
   * A bookmark at the current end of this tail's filtered output.
   *
   * Save it before waiting and pass it to {@link read} to resume from that point.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * const before = tail.cursor;
   * tail.append("ready");
   * console.log(tail.read(before).text); // "ready"
   * ```
   */
  get cursor(): string {
    return `ltxc1.${this.#generation}.${String(this.#end)}`;
  }

  /**
   * Why collection stopped. A running tail has no end reason.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * tail.close("expired");
   * console.log(tail.endReason); // "expired"
   * ```
   */
  get endReason(): PaneTailEndReason | undefined {
    return this.#endReason;
  }

  /**
   * The error recorded while reading or closing the source, if any.
   *
   * Await disposal before checking for errors during shutdown.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * if (await server.versionAtLeast("3.7")) {
   *   const failure = new Error("source read failed");
   *   const events = server.watch({ target: session.id });
   *   const source = Object.assign(events, {
   *     [Symbol.asyncIterator]() {
   *       throw failure;
   *     },
   *   });
   *   await using tail = await PaneTail.open(source, pane.id);
   *   await tail[Symbol.asyncDispose]();
   *   console.log(tail.sourceError === failure); // true
   * }
   * ```
   */
  get sourceError(): unknown {
    return this.#sourceError;
  }

  /**
   * Feed terminal output into a manually owned tail.
   *
   * Readable text wakes pending readers. A closed tail ignores further output.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * tail.append("\x1b[32mready\x1b[0m");
   * console.log(tail.read().text); // "ready"
   * ```
   */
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

  /**
   * End collection and wake pending readers with `"closed"`.
   *
   * Retained text stays readable. Use `await using` to wait for the source to
   * finish closing at the end of the scope.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * const update = tail.changed(1_000);
   * tail.close();
   * console.log(await update); // "closed"
   * ```
   */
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

  /**
   * Close the tail and wait for its output collector to finish.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * {
   *   await using output = tail;
   *   output.append("ready");
   * }
   * console.log(tail.read().text); // "ready"
   * ```
   */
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
   * Wait for the next chunk of readable text.
   *
   * Begin the wait before producing output. A delay of zero races output
   * against the next timer turn. Aborting ends only this wait.
   *
   * An already aborted signal returns `"cancelled"`. A closed tail returns
   * `"closed"`. Both settle before checking the delay.
   *
   * @throws TypeError when an active wait's delay is outside 0 to 2147483647
   * milliseconds or is not a whole number.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * const update = tail.changed(1_000);
   * tail.append("ready");
   * console.log(await update); // "changed"
   * ```
   */
  changed(timeoutMs: number, signal?: AbortLike): Promise<PaneTailChange> {
    this.#touched = Date.now();
    if (signal?.aborted === true) return Promise.resolve("cancelled");
    if (this.#endReason !== undefined) return Promise.resolve("closed");
    return new Promise((resolve) => {
      const delay = timerDelay("timeoutMs", timeoutMs);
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
      const timer = setTimeout(() => finish("timed_out"), delay);
      signal?.addEventListener("abort", cancelled, { once: true });
      this.#waiters.add(wake);
    });
  }

  /**
   * Measure reader inactivity in milliseconds using `Date.now()`.
   *
   * Reading or starting a wait resets the idle time. A pending wait reports
   * zero, and incoming pane output leaves the idle time alone.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1");
   * const update = tail.changed(1_000);
   * console.log(tail.idleMs(Date.now())); // 0
   * tail.close();
   * await update;
   * ```
   */
  idleMs(now: number): number {
    return this.#waiters.size > 0 ? 0 : now - this.#touched;
  }

  /**
   * Check a cursor before passing it to {@link read}.
   *
   * A missing cursor or one from this tail at or before its end is usable.
   * {@link read} reports any bytes that fell out of retention.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const saved = new PaneTail("%1").cursor;
   * const next = new PaneTail("%1");
   * console.log(next.cursorProblem(saved)?.kind); // "different_stream"
   * ```
   */
  cursorProblem(from: string | undefined): PaneCursorProblem | undefined {
    if (from === undefined) return undefined;
    const parsed = parseCursor(from);
    if (parsed === undefined) return { kind: "malformed" };
    if (parsed.generation !== this.#generation) return { kind: "different_stream" };
    if (parsed.offset > this.#end) return { bytes: parsed.offset - this.#end, kind: "ahead" };
    return undefined;
  }

  /**
   * Read retained text after a cursor, or start at the oldest retained byte.
   *
   * Save the returned cursor for the next read. `missedBytes` counts filtered
   * UTF-8 bytes lost to retention or skipped to reach a character boundary.
   *
   * ```ts
   * import { PaneTail } from "libtmux";
   * const tail = new PaneTail("%1", 2);
   * const before = tail.cursor;
   * tail.append("éOK");
   * const { cursor, missedBytes, text } = tail.read(before);
   * console.log(text, missedBytes); // OK 2
   * console.log(tail.read(cursor).text.length); // 0
   * ```
   *
   * @throws RangeError when the cursor is malformed, from another tail, or ahead.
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

/**
 * Filter terminal escapes from successive chunks of pane output.
 *
 * Text stays in write order, with carriage-return redraws on separate lines.
 * Use `Pane.capture()` for the rendered grid.
 */
export class TextFilter {
  #state: State = "text";
  /** The readable code points on the line currently being emitted. */
  readonly #line: string[] = [];
  #lineBytes = 0;
  #lineHead = 0;
  readonly #lineLimit: number;
  /** Whether the last byte was a carriage return, which decides the next break. */
  #pendingReturn = false;

  /**
   * Bound the UTF-8 bytes retained for editing the current line.
   *
   * @throws RangeError when the line limit is negative or not a safe integer.
   */
  constructor(lineLimit: number = 256 * 1024) {
    if (!Number.isSafeInteger(lineLimit) || lineLimit < 0) {
      throw new RangeError("text filter line limit must be a non-negative safe integer");
    }
    this.#lineLimit = lineLimit;
  }

  /**
   * Emit readable text and keep partial escape sequences for the next chunk.
   *
   * Use the same filter for the life of a stream.
   *
   * ```ts
   * import { TextFilter } from "libtmux/pane-tail";
   * const filter = new TextFilter();
   * const start = filter.push("\x1b[3");
   * const end = filter.push("2mready\x1b[0m");
   * console.log(start + end); // "ready"
   * ```
   */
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
