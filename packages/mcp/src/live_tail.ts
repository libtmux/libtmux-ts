import type { AbortLike } from "libtmux";
import {
  PaneTail,
  type PaneCursorProblem,
  type PaneTailChange,
  type PaneTailEndReason,
  type PaneTailRead,
} from "libtmux/pane-tail";

type RetiredTailReason = "expired" | "hub_closed";
export type LiveTailEndReason = PaneTailEndReason | RetiredTailReason;

export type LiveTail = Pick<PaneTail, "changed" | "cursor" | "cursorProblem" | "read"> & {
  readonly endReason: LiveTailEndReason | undefined;
};

/** A buffer fed by the hub's shared link, with an idle clock for its readers. */
export class ManagedTail implements LiveTail {
  readonly #buffer: PaneTail;
  #lastRead = performance.now();
  #waiting = 0;
  #retired: RetiredTailReason | undefined;

  constructor(paneId: string) {
    this.#buffer = new PaneTail(paneId);
  }

  get cursor(): string {
    return this.#buffer.cursor;
  }

  get endReason(): LiveTailEndReason | undefined {
    return this.#retired ?? this.#buffer.endReason;
  }

  touch(): void {
    this.#lastRead = performance.now();
  }

  append(data: string): void {
    this.#buffer.append(data);
  }

  close(reason: LiveTailEndReason): void {
    if (this.endReason !== undefined) return;
    if (reason === "expired" || reason === "hub_closed") {
      this.#retired = reason;
      this.#buffer.close();
    } else {
      this.#buffer.close(reason);
    }
  }

  async changed(timeoutMs: number, signal?: AbortLike): Promise<PaneTailChange> {
    this.#waiting += 1;
    try {
      return await this.#buffer.changed(timeoutMs, signal);
    } finally {
      this.#waiting -= 1;
      this.touch();
    }
  }

  cursorProblem(cursor: string | undefined): PaneCursorProblem | undefined {
    return this.#buffer.cursorProblem(cursor);
  }

  read(cursor?: string): PaneTailRead {
    this.touch();
    return this.#buffer.read(cursor);
  }

  idleMs(now: number): number {
    return this.#waiting === 0 ? now - this.#lastRead : 0;
  }
}
