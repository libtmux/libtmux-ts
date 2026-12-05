import type { PaneId } from "../../common.js";
import { OutputLostError, TmuxTransportError, WaitTimeoutError } from "../../errors.js";
import type { AbortLike, ArmedPaneTextMatch, TmuxEvent, TmuxOutputEvent } from "../../types.js";

/** Follow shorter prefixes until the next code unit fits. */
function advance(text: string, prefixes: Uint16Array, length: number, unit: number): number {
  while (length > 0 && text.charCodeAt(length) !== unit) length = prefixes[length - 1]!;
  return text.charCodeAt(length) === unit ? length + 1 : length;
}

/** Match across notifications while retaining only the length of a partial match. */
export class PaneTextMatch {
  readonly #armed = Promise.withResolvers<ArmedPaneTextMatch>();
  readonly #matched = Promise.withResolvers<TmuxOutputEvent>();
  readonly #prefixes: Uint16Array;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #abort: () => void;
  readonly #paneId: PaneId;
  readonly #text: string;
  readonly #signal: AbortLike | undefined;
  readonly #remove: (match: PaneTextMatch) => void;
  #length = 0;
  #active = false;
  #settled = false;

  constructor(
    paneId: PaneId,
    text: string,
    timeoutMs: number,
    signal: AbortLike | undefined,
    remove: (match: PaneTextMatch) => void,
  ) {
    this.#paneId = paneId;
    this.#text = text;
    this.#signal = signal;
    this.#remove = remove;
    this.#prefixes = new Uint16Array(text.length);
    for (let index = 1; index < text.length; index += 1) {
      this.#prefixes[index] = advance(
        text,
        this.#prefixes,
        this.#prefixes[index - 1]!,
        text.charCodeAt(index),
      );
    }
    this.#timer = setTimeout(() => {
      this.reject(
        new WaitTimeoutError(`pane ${paneId} text match timed out after ${timeoutMs} ms`),
      );
    }, timeoutMs);
    this.#abort = () => {
      this.reject(
        new TmuxTransportError(`pane ${paneId} text match cancelled`, {
          cause: signal?.reason,
          delivery: "not_started",
          kind: "cancelled",
        }),
      );
    };
    // A failure may happen before the caller receives the result promise.
    void this.#matched.promise.catch(() => undefined);
  }

  arm(): Promise<ArmedPaneTextMatch> {
    this.#signal?.addEventListener("abort", this.#abort, { once: true });
    if (this.#signal?.aborted === true) this.#abort();
    return this.#armed.promise;
  }

  activate(): void {
    if (this.#active || this.#settled) return;
    this.#active = true;
    this.#armed.resolve(Object.freeze<ArmedPaneTextMatch>({ matched: this.#matched.promise }));
  }

  push(event: TmuxEvent): void {
    if (!this.#active) return;
    if (event.kind === "reconnecting" || event.kind === "session-changed") {
      this.reject(new OutputLostError(`pane ${this.#paneId} output observer lost continuity`));
    } else if (event.kind === "pause" && event.paneId === this.#paneId) {
      this.reject(new OutputLostError(`tmux paused output from pane ${this.#paneId}`));
    } else if (event.kind === "output" && event.paneId === this.#paneId) {
      this.#match(event);
    }
  }

  #match(event: TmuxOutputEvent): void {
    for (let index = 0; index < event.data.length; index += 1) {
      this.#length = advance(
        this.#text,
        this.#prefixes,
        this.#length,
        event.data.charCodeAt(index),
      );
      if (this.#length === this.#text.length) {
        if (this.#finish()) this.#matched.resolve(event);
        return;
      }
    }
  }

  reject(reason: unknown): void {
    if (!this.#finish()) return;
    this.#armed.reject(reason);
    this.#matched.reject(reason);
  }

  #finish(): boolean {
    if (this.#settled) return false;
    this.#settled = true;
    clearTimeout(this.#timer);
    this.#signal?.removeEventListener("abort", this.#abort);
    this.#remove(this);
    return true;
  }
}
