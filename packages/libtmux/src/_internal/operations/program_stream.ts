// A program's stream reads the pipe-pane copy with the run's end mark taken out.
import { Buffer } from "node:buffer";
import { open } from "node:fs/promises";
import {
  LibTmuxError,
  OutputLostError,
  StreamLimitError,
  TmuxTransportError,
} from "../../errors.js";
import type { Program } from "../../program.js";
import type { AbortLike } from "../../types.js";
import { interruptible } from "../interruptible.js";
import {
  cancelled,
  exists,
  isAborted,
  paneReplaced,
  SETTLE_MS,
  sleep,
  stateOf,
  waitProgram,
  type ProgramState,
  type StreamFiles,
} from "./program.js";

/** How long a stream waits, after the exit, for the copy to finish. */
const COPY_DRAIN_MS = 5000;
const STREAM_POLL_MS = 25;

/** The bytes the wrapper's printf writes for `mark`: ST, then OSC 7 ending in BEL. */
function markSequence(mark: string): string {
  return `\x1b\\\x1b]7;${mark}\x07`;
}

/** Each sequence the wrapper may end with: the mark, or the mark and why the program never ran. */
export function markSequences(mark: string): readonly Buffer[] {
  return [mark, `${mark}:not-found`, `${mark}:not-executable`, `${mark}:start-directory`].map(
    (value) => Buffer.from(markSequence(value)),
  );
}

const EMPTY = Buffer.alloc(0);

/**
 * Passes bytes that arrive in pieces up to the first of `marks`, holding back only a tail that
 * could start one, so a prompt passes at once. What follows is not the program's: a child of it
 * that outlives the program can write on.
 */
export class MarkFilter {
  #held: Buffer = EMPTY;
  #seen = false;
  readonly #marks: readonly Buffer[];
  readonly #longest: number;

  constructor(marks: readonly Buffer[]) {
    this.#marks = marks;
    this.#longest = Math.max(...marks.map((mark) => mark.length));
  }

  /** Whether the mark has gone by. */
  get seen(): boolean {
    return this.#seen;
  }

  push(bytes: Buffer): Buffer {
    if (this.#seen) return EMPTY;
    const pending = this.#held.length === 0 ? bytes : Buffer.concat([this.#held, bytes]);
    this.#held = EMPTY;
    for (const mark of this.#marks) {
      const at = pending.indexOf(mark);
      if (at !== -1) {
        this.#seen = true;
        return pending.subarray(0, at);
      }
    }
    for (let length = Math.min(this.#longest - 1, pending.length); length > 0; length -= 1) {
      const tail = pending.subarray(-length);
      if (
        this.#marks.some((mark) => mark.length > length && mark.subarray(0, length).equals(tail))
      ) {
        // The next file read reuses the buffer.
        this.#held = Buffer.from(tail);
        return pending.subarray(0, -length);
      }
    }
    return pending;
  }

  /** What is still held once nothing more will arrive. */
  end(): Buffer {
    const held = this.#held;
    this.#held = EMPTY;
    return held;
  }
}

/** The program's output as UTF-8 text, as it is written, until it exits; misuse throws at once. */
export function streamProgram(
  program: Program,
  signal?: AbortLike,
): AsyncGenerator<string, void, undefined> {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  return openStream<string>(program, signal, (bytes, streaming) => {
    const text = decoder.decode(bytes, { stream: streaming });
    return text === "" ? undefined : text;
  });
}

export function streamProgramBytes(
  program: Program,
  signal?: AbortLike,
): AsyncGenerator<Uint8Array, void, undefined> {
  return openStream<Uint8Array>(program, signal, (bytes) =>
    bytes.length === 0 ? undefined : new Uint8Array(bytes),
  );
}

function openStream<Chunk>(
  program: Program,
  signal: AbortLike | undefined,
  chunkOf: (bytes: Buffer, streaming: boolean) => Chunk | undefined,
): AsyncGenerator<Chunk, void, undefined> {
  const state = stateOf(program);
  const files = state.files?.stream;
  if (files === undefined) {
    throw new TypeError("spawn the program with { stream: true } to stream its output");
  }
  const copy: Copy = { stop: new AbortController() };
  const stream = readStream(state, files, signal, copy, chunkOf);
  // Keyed on the generator, which only its reader holds: the exit wait keeps the
  // generator's own scope alive for as long as the program runs.
  abandoned.register(stream, copy, copy);
  return interruptible(stream, () => copy.stop.abort());
}

/** What a dropped stream leaves to close: its exit wait, and its copy once open. */
interface Copy {
  readonly stop: AbortController;
  handle?: Awaited<ReturnType<typeof open>>;
}

/**
 * Closes the copy of a stream whose reader stopped reading and let it go: such a
 * generator never reaches its `finally`, and Bun raises on collecting an open file.
 */
const abandoned = new FinalizationRegistry<Copy>((copy) => {
  copy.stop.abort();
  void copy.handle?.close().catch(() => undefined);
});

async function* readStream<Chunk>(
  program: ProgramState,
  files: StreamFiles,
  signal: AbortLike | undefined,
  copy: Copy,
  chunkOf: (bytes: Buffer, streaming: boolean) => Chunk | undefined,
): AsyncGenerator<Chunk, void, undefined> {
  if (program.replaced) throw paneReplaced(program.paneId);
  if (program.killing !== undefined) {
    throw new LibTmuxError("the program was killed, and its copied output with it");
  }
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(files.out, "r");
  } catch (error) {
    // A kill that landed between the check above and this open removed the copy.
    if (program.killing !== undefined) {
      throw new LibTmuxError("the program was killed, and its copied output with it");
    }
    throw error;
  }
  copy.handle = handle;
  // Stopped when the consumer leaves early or cancels, so no wait outlives the loop.
  const { stop } = copy;
  const onAbort = (): void => stop.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (isAborted(signal)) stop.abort();
  let ended = false;
  let drainUntil = Infinity;
  const end = (): void => {
    ended = true;
    drainUntil = performance.now() + (program.open ? SETTLE_MS : COPY_DRAIN_MS);
  };
  let lost: unknown;
  const exitWait = waitProgram(program, { signal: stop.signal }).then(end, (error: unknown) => {
    end();
    if (
      stop.signal.aborted &&
      error instanceof TmuxTransportError &&
      error.kind === "cancelled" &&
      error.cause === stop.signal.reason
    )
      return;
    lost = error;
  });
  const marks = new MarkFilter(markSequences(program.mark));
  // The limit counts the program's bytes, with the mark already taken out.
  let allowance = files.limit ?? Infinity;
  const limited = (): StreamLimitError =>
    new StreamLimitError(
      `the program wrote more than maxStreamBytes (${String(files.limit)}); the copy stopped there`,
    );
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    // How much of the copy is still read, once no more of it is waited for.
    let arrived = Infinity;
    while (!stop.signal.aborted) {
      // Wait for the mark, or until `cat` exits with the pane, for as long as that may take. A
      // respawned pane keeps its pipe, which then copies the other program: nothing is waited for.
      const complete =
        ended &&
        (marks.seen ||
          program.replaced ||
          performance.now() >= drainUntil ||
          // eslint-disable-next-line no-await-in-loop -- decided before the read that may be the last.
          (await exists(files.done)));
      let read: number;
      do {
        if (arrived === Infinity && (complete || performance.now() >= drainUntil)) {
          // eslint-disable-next-line no-await-in-loop -- once.
          arrived = (await handle.stat()).size;
        }
        // eslint-disable-next-line no-await-in-loop -- read what has arrived, in order.
        ({ bytesRead: read } = await handle.read(buffer, 0, buffer.length, offset));
        if (stop.signal.aborted) break;
        offset += read;
        if (read > 0) {
          const bytes = marks.push(buffer.subarray(0, read));
          const kept = bytes.subarray(0, allowance);
          allowance -= kept.byteLength;
          const chunk = chunkOf(kept, true);
          if (chunk !== undefined) yield chunk;
          if (kept.byteLength < bytes.byteLength) throw limited();
        }
      } while (read > 0 && offset < arrived && !stop.signal.aborted);
      if (program.killing !== undefined) {
        throw new LibTmuxError("the program was killed while its output streamed");
      }
      if (complete || offset >= arrived || stop.signal.aborted) break;
      // Not raced with the exit wait, which would gain a reaction every poll.
      // eslint-disable-next-line no-await-in-loop -- wait for more output or the exit.
      await sleep(ended ? 5 : STREAM_POLL_MS, stop.signal);
    }
    if (stop.signal.aborted) {
      await exitWait;
      if (isAborted(signal)) {
        throw cancelled(signal, "the stream was cancelled; the program runs on", "replied");
      }
      if (lost !== undefined) throw lost;
      return;
    }
    const tail = marks.end();
    const exceeded = tail.byteLength > allowance;
    const chunk = chunkOf(tail.subarray(0, allowance), exceeded);
    if (chunk !== undefined) yield chunk;
    if (exceeded) throw limited();
    // A pane removed from outside ends the copy too; say so after what arrived.
    if (lost !== undefined) throw lost;
    if (!marks.seen && program.exit !== undefined) {
      throw new OutputLostError(
        "the output ended without the run's end mark: tmux removed the pane before reading its end, or its process group was killed",
      );
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    stop.abort();
    abandoned.unregister(copy);
    await Promise.all([handle.close(), exitWait]);
  }
}
