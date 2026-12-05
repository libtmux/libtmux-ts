import { invocationStatus } from "./_internal/operations/request.js";
import type {
  DeliveryStatus,
  OperationStatus,
  TmuxInvocationObserver,
  TmuxInvocationReport,
} from "./common.js";
import { LibTmuxError, TmuxTransportError } from "./errors.js";
import type { DaemonIdentity } from "./server.js";
import type { TmuxEvent, TmuxEventStream } from "./types.js";

/**
 * Set a journal's source label, retention limits and text capture policy.
 *
 * The capture callback can keep or replace text. If the callback throws,
 * the journal discards that observation.
 *
 * ```ts
 * import { ActivityJournal, type ActivityJournalOptions } from "libtmux";
 * const settings: ActivityJournalOptions = {
 *   source: "build",
 *   maxEntries: 64,
 *   capture: (kind, text) =>
 *     kind === "output" && text.includes("BUILD OK") ? "BUILD OK" : undefined,
 * };
 * await using journal = new ActivityJournal(settings);
 * journal.read().retainedBytes; // 0
 * ```
 */
export interface ActivityJournalOptions {
  /** A caller-assigned label for the endpoint being observed. */
  readonly source: string;
  /** Identity at the start of observation, when the caller verified it. */
  readonly daemon?: DaemonIdentity;
  /** Maximum retained records. Defaults to 256. */
  readonly maxEntries?: number;
  /** Maximum combined UTF-8 bytes in the serialized records. Defaults to 65536. */
  readonly maxBytes?: number;
  /** Return the text to retain, or undefined to omit it. Without a callback no input, output or error message is kept. */
  readonly capture?: (kind: "argument" | "output" | "error", text: string) => string | undefined;
}

type JournalError = {
  readonly name: string;
  readonly code?: string;
  readonly kind?: string;
  readonly message?: string;
};
type Activity =
  | {
      readonly kind: "invocation";
      readonly delivery: DeliveryStatus;
      readonly status: OperationStatus;
      readonly durationMs: number;
      readonly queuedMs: number;
      readonly exitCode?: number;
      readonly error?: JournalError;
      readonly commandCount: number;
      readonly commands?: readonly (readonly (string | null)[])[];
    }
  | {
      readonly kind: "output";
      readonly paneId: string;
      readonly codeUnits: number;
      readonly text?: string;
    }
  | {
      readonly kind: "event";
      readonly event: TmuxEvent["kind"];
      readonly paneId?: string;
      readonly windowId?: string;
    }
  | {
      readonly kind: "gap";
      readonly reason:
        | "queue-overflow"
        | "source-end"
        | "reconnecting"
        | "reconnected"
        | "pause"
        | "continue";
      readonly paneId?: string;
      readonly count?: number;
      readonly error?: JournalError;
    };

/** One received observation. Epochs and sequence numbers belong to this recorder. */
export type JournalEntry = Activity & {
  readonly sequence: number;
  readonly epoch: number;
  readonly observedAtMs: number;
};

/** Version 1 exports contain the requested page and the recorder's retention counters. */
export interface ActivityJournalSnapshot {
  readonly version: 1;
  readonly source: string;
  readonly startingDaemon?: DaemonIdentity;
  readonly sequence: number;
  readonly closed: boolean;
  readonly retainedBytes: number;
  readonly discarded: {
    readonly evicted: number;
    readonly oversized: number;
    readonly redaction: number;
  };
  readonly entries: readonly JournalEntry[];
}

function integer(value: number, name: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new RangeError(`${name} must be an integer of at least ${String(minimum)}`);
  return value;
}

/**
 * Record selected tmux observations in memory. A journal opens no connection.
 * Pass its observer to a Server or give it an event subscription to consume.
 *
 * ```ts
 * import { ActivityJournal } from "libtmux";
 * const journal = new ActivityJournal({ source: "build" });
 * journal.read().entries.length; // 0
 * await journal.close();
 * ```
 */
export class ActivityJournal implements AsyncDisposable {
  readonly #source: string;
  readonly #startingDaemon: DaemonIdentity | undefined;
  readonly #capture: ActivityJournalOptions["capture"];
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #entries = new Map<number, { entry: JournalEntry; bytes: number }>();
  readonly #discarded = { evicted: 0, oversized: 0, redaction: 0 };
  #bytes = 0;
  #sequence = 0;
  #epoch = 1;
  #closed = false;
  #recording = false;
  #active: { stop(): Promise<void>; done: Promise<void> } | undefined;

  /** @throws RangeError when a bound is not a positive safe integer. */
  constructor(options: ActivityJournalOptions) {
    if (!options.source) throw new TypeError("source must name the observation");
    this.#source = options.source;
    this.#startingDaemon = options.daemon && Object.freeze({ ...options.daemon });
    this.#capture = options.capture;
    this.#maxEntries = integer(options.maxEntries ?? 256, "maxEntries", 1);
    this.#maxBytes = integer(options.maxBytes ?? 65536, "maxBytes", 1);
  }

  #error(cause: unknown): JournalError {
    const message = cause instanceof Error ? this.#capture?.("error", cause.message) : undefined;
    return Object.freeze({
      name: cause instanceof Error ? cause.name : typeof cause,
      ...(cause instanceof LibTmuxError ? { code: cause.code } : {}),
      ...(cause instanceof TmuxTransportError ? { kind: cause.kind } : {}),
      ...(message === undefined ? {} : { message }),
    });
  }

  #record(make: () => Activity, final = false): void {
    if (this.#closed && !final) return;
    if (this.#recording) {
      this.#discarded.redaction++;
      return;
    }
    this.#recording = true;
    let activity: Activity;
    try {
      activity = make();
    } catch {
      this.#sequence++;
      this.#discarded.redaction++;
      return;
    } finally {
      this.#recording = false;
    }
    if (this.#closed && !final) return;
    const sequence = ++this.#sequence;
    const entry = Object.freeze({
      ...activity,
      sequence,
      epoch: this.#epoch,
      observedAtMs: Date.now(),
    });
    const bytes = Buffer.byteLength(JSON.stringify(entry), "utf8");
    if (bytes > this.#maxBytes) {
      this.#discarded.oversized++;
      return;
    }
    while (this.#entries.size >= this.#maxEntries || bytes + this.#bytes > this.#maxBytes) {
      const oldest = this.#entries.entries().next().value;
      if (!oldest) break;
      this.#entries.delete(oldest[0]);
      this.#bytes -= oldest[1].bytes;
      this.#discarded.evicted++;
    }
    this.#bytes += bytes;
    this.#entries.set(sequence, { entry, bytes });
  }

  /**
   * Pass this function directly as `ServerOptions.onInvocation`. Captured arguments
   * are copied after the invocation completes. Calls after close are ignored.
   *
   * ```ts
   * import { ActivityJournal } from "libtmux";
   * const journal = new ActivityJournal({ source: "build" });
   * const tracked = new Server({ onInvocation: journal.onInvocation });
   * await journal.close();
   * ```
   */
  readonly onInvocation: TmuxInvocationObserver = (report: TmuxInvocationReport) => {
    this.#record(() => {
      const { commands, delivery, durationMs, queuedMs, exitCode, error } = report;
      const status = invocationStatus(delivery, exitCode, error);
      const capture = this.#capture;
      return {
        kind: "invocation",
        delivery,
        status,
        durationMs,
        queuedMs,
        commandCount: commands.length,
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(error === undefined ? {} : { error: this.#error(error) }),
        ...(capture
          ? {
              commands: Object.freeze(
                commands.map((words) =>
                  Object.freeze(words.map((word) => capture("argument", word) ?? null)),
                ),
              ),
            }
          : {}),
      };
    });
  };

  #event(event: TmuxEvent): void {
    if (this.#closed) return;
    if (event.kind === "reconnected" || event.kind === "reconnecting") {
      this.#epoch++;
      this.#record(() => ({ kind: "gap", reason: event.kind }));
    } else if (event.kind === "pause" || event.kind === "continue") {
      this.#epoch++;
      this.#record(() => ({ kind: "gap", reason: event.kind, paneId: event.paneId }));
    } else if (event.kind === "output") {
      this.#record(() => {
        const text = this.#capture?.("output", event.data);
        return {
          kind: "output",
          paneId: event.paneId,
          codeUnits: event.data.length,
          ...(text === undefined ? {} : { text }),
        };
      });
    } else {
      this.#record(() => ({
        kind: "event",
        event: event.kind,
        ...("paneId" in event && event.paneId !== undefined ? { paneId: event.paneId } : {}),
        ...("windowId" in event && event.windowId !== undefined
          ? { windowId: event.windowId }
          : {}),
      }));
    }
  }

  /**
   * Take ownership of one subscription and drain it until it ends. A connection's
   * other subscriptions and the tmux server remain owned by their callers.
   * Await the stream's `ready()` before producing an event that must be seen.
   * @throws Error when closed, already consuming a stream, or when the source fails.
   *
   * ```ts
   * import { ActivityJournal } from "libtmux";
   * const journal = new ActivityJournal({ source: "build" });
   * const stream = server.watch();
   * const done = journal.consume(stream);
   * await stream.ready();
   * await journal.close();
   * await done;
   * ```
   */
  consume(stream: TmuxEventStream): Promise<void> {
    if (this.#closed || this.#active)
      throw new Error("journal is closed or already consuming a stream");
    let closing: Promise<void> | undefined;
    const stop = () => (closing ??= Promise.resolve().then(() => stream.close()));
    const done = this.#consume(stream)
      .then(stop, async (cause: unknown) => {
        try {
          await stop();
        } catch (cleanup) {
          throw new AggregateError([cause, cleanup], "journal source and cleanup failed", {
            cause: cleanup,
          });
        }
        throw cause;
      })
      .finally(() => {
        this.#active = undefined;
      });
    this.#active = { stop, done };
    return done;
  }

  async #consume(stream: TmuxEventStream): Promise<void> {
    let dropped = 0;
    const observeDrops = () => {
      const count = stream.dropped - dropped;
      dropped = stream.dropped;
      if (count > 0) {
        this.#epoch++;
        // A closing subscription can report its last loss after payload recording stops.
        this.#record(() => ({ kind: "gap", reason: "queue-overflow", count }), true);
      }
    };
    let failure: unknown;
    try {
      for await (const event of stream) {
        observeDrops();
        this.#event(event);
      }
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      observeDrops();
      this.#record(
        () => ({
          kind: "gap",
          reason: "source-end",
          ...(failure === undefined ? {} : { error: this.#error(failure) }),
        }),
        true,
      );
      this.#epoch++;
    }
  }

  /**
   * Return at most `limit` retained records after an exclusive sequence number.
   * `retainedBytes` covers all retained records, including those outside this page.
   * Consumers can skip unknown kinds within version 1.
   * @throws RangeError for negative or noninteger cursors and limits.
   *
   * ```ts
   * import { ActivityJournal } from "libtmux";
   * await using journal = new ActivityJournal({ source: "build" });
   * const page = journal.read({ after: 0, limit: 10 });
   * page.version; // 1
   * ```
   */
  read(
    options: { readonly after?: number; readonly limit?: number } = {},
  ): ActivityJournalSnapshot {
    const after = integer(options.after ?? 0, "after", 0);
    const limit = integer(options.limit ?? this.#maxEntries, "limit", 0);
    const entries: JournalEntry[] = [];
    for (const { entry } of this.#entries.values()) {
      if (entries.length === limit) break;
      if (entry.sequence > after) entries.push(entry);
    }
    return Object.freeze({
      version: 1,
      source: this.#source,
      ...(this.#startingDaemon ? { startingDaemon: this.#startingDaemon } : {}),
      sequence: this.#sequence,
      closed: this.#closed,
      retainedBytes: this.#bytes,
      discarded: Object.freeze({ ...this.#discarded }),
      entries: Object.freeze(entries),
    });
  }

  /**
   * Stop recording and release the subscription. Its final loss count and source-end
   * marker remain readable with the retained records.
   * @throws Error when the active source or its cleanup fails.
   *
   * ```ts
   * import { ActivityJournal } from "libtmux";
   * const journal = new ActivityJournal({ source: "build" });
   * await journal.close();
   * journal.read().closed; // true
   * ```
   */
  async close(): Promise<void> {
    this.#closed = true;
    const active = this.#active;
    if (active) await Promise.all([active.stop(), active.done]);
  }

  /**
   * Release the journal at the end of an async disposal scope.
   *
   * ```ts
   * import { ActivityJournal } from "libtmux";
   * await using journal = new ActivityJournal({ source: "worker" });
   * journal.read().sequence;
   * ```
   */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
