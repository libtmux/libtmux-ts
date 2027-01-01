/**
 * Programs that outlive one call: this server ends each at its lifetime, and
 * the library's lease has tmux do it should this server die.
 */

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  isServerGone,
  ObjectNotFoundError,
  ProgramStartError,
  ServerNotLocalError,
  StreamLimitError,
  TmuxTransportError,
  type Program,
  type ProgramExit,
} from "libtmux";
import { TextFilter } from "libtmux/pane-tail";
import { z } from "zod";
import type { ToolContext } from "../context.js";
import { DEFAULT_BLOCKING_WAIT_MS, effectiveWaitMs, INLINE_RESULT_CHARS } from "../policy.js";
import { toolOffered, type ToolRegistrar } from "../register.js";
import { fail, ok } from "../results.js";
import { inlineRequestText, paneIdSchema } from "../schemas.js";
import { isFailure } from "../target_resolution.js";
import { besidePane, programArgv, programLaunchFailure } from "./input.js";

/** How long a started program runs unless told otherwise, and at most. */
const DEFAULT_LIFETIME_MS = 600_000;
const MAX_LIFETIME_MS = 3_600_000;
const MAX_LIVE_PROGRAMS = 16;
/** Ended programs whose text stays readable; the oldest is forgotten first. */
const MAX_ENDED_PROGRAMS = 16;
/** How soon tmux ends a program after this server stops renewing its lease. */
const ORPHAN_AFTER_MS = 30_000;
/** How often a program is asked for again while tmux does not say how it stands. */
const RETRY_MS = 1_000;
/** What a read's result carries besides its text: the other fields and the protocol envelope. */
const ENVELOPE_CHARS = 1_000;
/** Each program's copy and readable text stop here; the program runs on. */
const MAX_COPY_BYTES = 4 * 1024 * 1024;

type EndedBy = "exited" | "gone" | "lifetime" | "stopped";

interface Entry {
  readonly program: Program;
  /** Whether it runs beside a person's pane, where its last screen stays until a stop or its lifetime. */
  readonly beside: boolean;
  /** The readable text so far, as UTF-8, in arrival order. */
  readonly chunks: Buffer[];
  size: number;
  /** Why the text lacks part of the output: the copy hit its cap, or the end was lost. */
  missing: "cut" | "lost" | "stopped" | undefined;
  /** Whether the copy has ended, so `chunks` and `missing` are final. */
  streamed: boolean;
  exit: ProgramExit | undefined;
  /** Why the program never ran, which its copy ended with. */
  startError: ProgramStartError | undefined;
  /** What is to end it, from the first try on. A program whose end failed still runs. */
  ending: "lifetime" | "stopped" | undefined;
  /** Set only once it has ended. */
  endedBy: EndedBy | undefined;
  /** When it ended, which orders the ended programs kept readable. */
  endedAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly wakers: Set<() => void>;
}

function wake(entry: Entry): void {
  for (const waker of entry.wakers) waker();
}

/** Resolve when the entry changes, `ms` pass, or `signal` aborts. */
async function changed(entry: Entry, ms: number, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      entry.wakers.delete(done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    entry.wakers.add(done);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}

/** Bytes `[start, end)` of text held as chunks. */
function slice(chunks: readonly Buffer[], start: number, end: number): Buffer {
  const parts: Buffer[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const next = offset + chunk.length;
    if (next > start && offset < end) {
      parts.push(chunk.subarray(Math.max(0, start - offset), Math.min(chunk.length, end - offset)));
    }
    offset = next;
  }
  return Buffer.concat(parts);
}

/** Where to cut `text` to at most `room` bytes without splitting a character. */
function characterCut(text: Buffer, room: number): number {
  let end = Math.min(room, text.length);
  while (end > 0 && end < text.length && ((text[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return end;
}

/** Record that the program has ended, and how. */
function settle(entry: Entry, by: EndedBy): void {
  entry.endedBy ??= by;
  entry.endedAt ||= performance.now();
  wake(entry);
}

/** Wait for the program's end, keeping its exit. */
async function howItEnded(entry: Entry): Promise<"exited" | "gone"> {
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- asked again only without an answer.
      entry.exit = await entry.program.wait();
      return "exited";
    } catch (error) {
      // One that never ran exited, with the reason its copy ended with.
      if (error instanceof ProgramStartError) return "exited";
      // Any other error but a silent tmux means its pane was removed or respawned from outside.
      if (!(error instanceof TmuxTransportError) || isServerGone(error)) return "gone";
    }
    // eslint-disable-next-line no-await-in-loop -- as above.
    await delay(RETRY_MS, undefined, { ref: false });
  }
}

/** Copy the program's output in as it is written, then record how it ended. */
async function pump(entry: Entry): Promise<void> {
  const filter = new TextFilter();
  try {
    for await (const chunk of entry.program.stream()) {
      let text = Buffer.from(filter.push(chunk), "utf8");
      // The filter can yield more than it read, as a late backspace re-emits the line it edits,
      // so what is kept has a cap of its own beside the copy's.
      if (entry.size + text.length > MAX_COPY_BYTES) {
        text = text.subarray(0, characterCut(text, MAX_COPY_BYTES - entry.size));
        entry.missing = "cut";
      }
      if (text.length > 0) {
        entry.chunks.push(text);
        entry.size += text.length;
      }
      wake(entry);
      // Leaving the loop ends the copy; the program runs on, and its end is still waited for.
      if (entry.missing === "cut") break;
    }
  } catch (error) {
    // A program that never ran ends its copy with the reason, after the shell's complaint.
    if (error instanceof ProgramStartError) entry.startError = error;
    else if (error instanceof StreamLimitError) entry.missing = "cut";
    // A stop or the lifetime ends the copy with the program, so its last output may be unread.
    else if (entry.ending !== undefined) entry.missing = "stopped";
    // tmux never read the end, the pane was removed from outside before it was, or tmux did
    // not say how the program stands.
    else entry.missing = "lost";
  }
  entry.streamed = true;
  wake(entry);
  const how = await howItEnded(entry);
  settle(entry, entry.ending ?? how);
  if (entry.beside) return;
  clearTimeout(entry.timer);
  // Its text is held here, so the pane, its lease and its copy can go now.
  await entry.program.kill().catch(() => undefined);
}

/** The text a reader sees, ending on a whole character: a cut never splits one. */
export function readable(
  chunks: readonly Buffer[],
  size: number,
  start: number,
  limit: number,
): { readonly end: number; readonly text: string } {
  let end = Math.min(size, start + limit);
  // Step back while the byte the cut would start the next read on continues a character.
  while (end > start && end < size && ((slice(chunks, end, end + 1)[0] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return { end, text: slice(chunks, start, end).toString("utf8") };
}

/** Characters a page's text takes in a JSON result, which is also what a client counts. */
function jsonWidth(char: string): number {
  return JSON.stringify(char).length - 2;
}

/**
 * Where in `text` a page ends: after `maxLines` lines, or before the text takes more than
 * `room` characters of JSON. A page cut by `room` ends on a line break when it has one.
 */
function pageCut(text: string, maxLines: number, room: number): number {
  let cost = 0;
  let lines = 0;
  let index = 0;
  let lineEnd = 0;
  for (const char of text) {
    cost += jsonWidth(char);
    if (cost > room) return lineEnd > 0 ? lineEnd : index;
    index += char.length;
    if (char === "\n") {
      lineEnd = index;
      lines += 1;
      if (lines === maxLines) return index;
    }
  }
  return index;
}

/** Ends every live started program; the server calls it as it closes. */
export interface StartedPrograms {
  close(): Promise<void>;
}

export function registerPrograms(mcp: ToolRegistrar, context: ToolContext): StartedPrograms {
  const entries = new Map<string, Entry>();
  /** Starts past the capacity check whose program is not in `entries` yet. */
  let starting = 0;
  let closing = false;
  const inFlight = new Set<Promise<unknown>>();
  const live = (): number =>
    [...entries.values()].filter((entry) => entry.endedBy === undefined).length + starting;

  /** Forget the oldest ended programs past the ones kept readable. */
  function trim(): void {
    const ended = [...entries]
      .filter(([, entry]) => entry.endedBy !== undefined)
      .toSorted(([, left], [, right]) => left.endedAt - right.endedAt);
    for (const [id, entry] of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_PROGRAMS))) {
      entries.delete(id);
      clearTimeout(entry.timer);
      // A pane kept beside a person's goes with the program it showed.
      void entry.program.kill().catch(() => undefined);
    }
  }

  /** End the program and remove its pane. Rejects if tmux did not say that it has ended. */
  async function end(entry: Entry, by: "lifetime" | "stopped"): Promise<void> {
    clearTimeout(entry.timer);
    entry.ending ??= by;
    await entry.program.kill();
    settle(entry, entry.ending);
  }

  mcp.registerTool(
    "start_program",
    {
      description:
        "Start a program in a pane of its own and return at once with a programId. Use it " +
        "for a program that runs longer than one wait, such as a build or a server, or one " +
        "that needs keys between reads; run_program is the one-call form. read_program " +
        "reads its output as it is written and reports its exit; send_keys reaches its " +
        "paneId; stop_program ends it. This server ends it and removes its pane when " +
        "lifetimeMs runs out, even if no later call arrives, and tmux does if this server dies. " +
        "No shell parses argv, and PAGER and GIT_PAGER are cat. It takes no input, keep, " +
        "inheritShell or separateStderr: for those, use run_program. Requires tmux 3.8 or newer.",
      inputSchema: {
        argv: programArgv,
        fromPaneId: paneIdSchema
          .optional()
          .describe("Run beside this pane, in its directory and session, as run_program does."),
        height: z
          .number()
          .int()
          .positive()
          .max(10_000)
          .optional()
          .describe("Rows of the program's terminal. Defaults to tmux's default-size."),
        placement: z
          .enum(["window", "split"])
          .optional()
          .describe(
            'With fromPaneId: "window", the default, or "split" beside the pane, where a ' +
              "person watching it sees the program. Focus stays put.",
          ),
        startDirectory: inlineRequestText("startDirectory")
          .optional()
          .describe(
            "Directory the program starts in, taken literally; one that cannot be entered " +
              "means the program never runs, and read_program reports not_started.",
          ),
        lifetimeMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "How long the program may run: it is ended and its pane removed this long after the " +
              `start. ${String(DEFAULT_LIFETIME_MS / 60_000)} minutes by default; longer than ` +
              `${String(MAX_LIFETIME_MS / 60_000)} is cut to that.`,
          ),
        width: z
          .number()
          .int()
          .positive()
          .max(10_000)
          .optional()
          .describe("Columns of the program's terminal."),
      },
      outputSchema: {
        effectiveLifetimeMs: z.number().int().describe("The lifetime enforced."),
        paneId: paneIdSchema.describe("The program's pane, for send_keys or capture_pane."),
        programId: z.string().describe("Pass to read_program and stop_program."),
      },
      title: "Start a program",
    },
    async (
      { argv, fromPaneId, height, lifetimeMs: asked, placement, startDirectory, width },
      extra,
    ) => {
      if (closing) return fail({ reason: "This server is closing; no program was started." });
      if (live() >= MAX_LIVE_PROGRAMS) {
        return fail({
          hint: "stop_program ends one you no longer need.",
          reason: `${String(MAX_LIVE_PROGRAMS)} started programs are already running.`,
        });
      }
      // Held from the check to the map, so concurrent starts cannot pass the cap together.
      starting += 1;
      let program: Program;
      const lifetimeMs = Math.min(asked ?? DEFAULT_LIFETIME_MS, MAX_LIFETIME_MS);
      try {
        const from = await besidePane(context, { fromPaneId, height, placement, width });
        if (isFailure(from)) return from;
        // A close that began while the pane was looked up starts nothing more.
        if (closing) return fail({ reason: "This server is closing; no program was started." });
        const spawning = context.tmux.spawn(argv, {
          // Pagers print instead of waiting for keys, as in run_program.
          environment: { GIT_PAGER: "cat", PAGER: "cat" },
          ...(from === undefined ? {} : { from }),
          ...(height === undefined ? {} : { height }),
          maxStreamBytes: MAX_COPY_BYTES,
          orphanAfterMs: ORPHAN_AFTER_MS,
          ...(placement === undefined ? {} : { placement }),
          // A cancelled request stops setup; once started, the lifetime ends the program.
          signal: extra.signal,
          ...(startDirectory === undefined ? {} : { startDirectory }),
          stream: true,
          ...(width === undefined ? {} : { width }),
        });
        inFlight.add(spawning);
        try {
          program = await spawning;
        } finally {
          inFlight.delete(spawning);
        }
        // A close that began while this start resolved its pane has already swept.
        if (closing) {
          await program.kill().catch(() => undefined);
          return fail({ reason: "This server is closing; the program was ended." });
        }
      } catch (error) {
        if (error instanceof ServerNotLocalError) {
          return fail({
            hint: toolOffered(context.policy, "run_program")
              ? "Use run_program without input or separateStderr, or use a local tmux server."
              : "Use a tmux server that shares this MCP server's temporary directory.",
            reason: error.message,
          });
        }
        return programLaunchFailure(context, error);
      } finally {
        starting -= 1;
      }
      const id = `program-${randomUUID().slice(0, 8)}`;
      const entry: Entry = {
        beside: fromPaneId !== undefined,
        chunks: [],
        endedAt: 0,
        endedBy: undefined,
        ending: undefined,
        missing: undefined,
        streamed: false,
        exit: undefined,
        program,
        size: 0,
        startError: undefined,
        timer: undefined,
        wakers: new Set(),
      };
      entry.timer = setTimeout(
        // A kill that failed no longer renews the lease, so tmux ends the program.
        () => void end(entry, "lifetime").catch(() => undefined),
        lifetimeMs,
      );
      entry.timer.unref();
      entries.set(id, entry);
      void pump(entry).then(trim);
      return ok(
        { effectiveLifetimeMs: lifetimeMs, paneId: program.pane.id, programId: id },
        `[started ${id} in ${program.pane.id}; it is ended after ${String(lifetimeMs)}ms]`,
      );
    },
  );

  mcp.registerTool(
    "read_program",
    {
      description:
        "Read what a started program printed after cursor, waiting up to timeoutMs for new " +
        "output or its end, and report whether it has ended and how. Omit cursor on the " +
        "first read and pass back the one returned; a read returns up to about 24,000 " +
        "characters of text, ending on a line break, or maxLines lines when fewer, so call " +
        "again with the cursor for the rest; a read that times out returns no text, " +
        "and the next read with the same cursor carries on. The text is the byte stream " +
        "with escape sequences removed, in write order, and a carriage return on its own " +
        "starts a new line, so each state of a progress line is a line; capture_pane on " +
        "its paneId shows the screen while it runs, and after the end for one beside " +
        "fromPaneId, whose pane stays until stop_program or its lifetime. Output stays " +
        "readable after the end until " +
        "stop_program, or until enough programs have ended after it.",
      inputSchema: {
        cursor: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("The cursor the previous read_program returned. Omit to read from the start."),
        maxLines: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Return at most this many lines from cursor. A page also stops at about " +
              "24,000 characters, so fewer lines come back when they are long.",
          ),
        programId: z.string().min(1).max(64).describe("The id start_program returned."),
        timeoutMs: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            "How long to wait for something new: 0 returns at once, and omitted is " +
              `${String(DEFAULT_BLOCKING_WAIT_MS / 1000)} seconds. Clamped by the server ceiling.`,
          ),
      },
      outputSchema: {
        cursor: z.number().int().describe("Pass to the next read_program."),
        effectiveTimeoutMs: z.number().int().describe("The wait allowed."),
        ended: z
          .boolean()
          .describe(
            "Whether it has ended and every byte it wrote has been returned. Until it is " +
              "true, call again with cursor.",
          ),
        exitStatus: z
          .number()
          .int()
          .nullable()
          .describe(
            "The exit status once it completed, or 127 or 126 when not_started; null for " +
              "a program a signal ended (see signal) or one still running.",
          ),
        lostEnd: z
          .boolean()
          .describe(
            "True when the end of the output may be missing: tmux closed the pane before " +
              "reading it, or stopped saying how the program stands.",
          ),
        outcome: z
          .enum(["running", "completed", "not_started", "expired", "stopped", "gone"])
          .describe(
            "How the program stands, set from the first read after it ends, while ended " +
              "stays false until its output is all read. running: it still runs. completed: " +
              "it ended on its own, as exitStatus or signal says. not_started: it never ran, " +
              "because argv[0] was not found or is not executable, or startDirectory could " +
              "not be entered; text says which. " +
              "expired: its lifetime ended it; start it again with a longer lifetimeMs. " +
              "stopped: stop_program ended it while this read waited. gone: its pane was " +
              "removed or respawned from outside, with no status.",
          ),
        outputComplete: z
          .boolean()
          .describe(
            "True once ended is true and nothing is missing. False while it runs, when " +
              "outputCut or lostEnd is true, or when a stop or the lifetime ended the program " +
              "before its output was read to the end.",
          ),
        outputCut: z
          .boolean()
          .describe("True once the copy stopped at its limit; later output is not kept."),
        signal: z
          .string()
          .nullable()
          .describe(
            'The signal that ended the program, such as "SIGTERM"; otherwise null. A ' +
              "program that exits 130 on its own reads as SIGINT, as that status means.",
          ),
        text: z.string().describe("What it printed after cursor."),
      },
      title: "Read a started program",
    },
    async ({ cursor, maxLines, programId, timeoutMs }, extra) => {
      const entry = entries.get(programId);
      if (entry === undefined) {
        return fail({
          hint:
            "start_program starts one. stop_program forgets an id, and an ended program is " +
            "forgotten once enough newer ones end; its last read reported how it ended.",
          reason: `No started program ${programId}.`,
        });
      }
      const effectiveTimeoutMs = effectiveWaitMs(context.policy, timeoutMs);
      const after = cursor ?? 0;
      const deadline = performance.now() + effectiveTimeoutMs;
      // A stop cuts the copy at once; the program ends a moment later.
      const settled = (): boolean => entry.streamed && entry.endedBy !== undefined;
      while (entry.size <= after && !settled() && !extra.signal.aborted) {
        const left = Math.ceil(deadline - performance.now());
        if (left <= 0) break;
        // eslint-disable-next-line no-await-in-loop -- each wait follows the last change.
        await changed(entry, left, extra.signal);
      }
      // A cursor past the text read so far stays put rather than starting over. The text is sent
      // twice, in structuredContent and in the content block, so a page takes half of what a
      // client shows inline, less the status line and the rest of the envelope.
      const status = 256 + JSON.stringify(entry.startError?.message ?? "").length;
      const room = Math.floor((INLINE_RESULT_CHARS - ENVELOPE_CHARS - status) / 2);
      const start = Math.min(after, entry.size);
      // A character takes at most four bytes, so this window holds every page.
      const window = readable(entry.chunks, entry.size, start, room * 4);
      const text = window.text.slice(
        0,
        pageCut(window.text, maxLines ?? Number.POSITIVE_INFINITY, room),
      );
      const end = start + Buffer.byteLength(text);
      // How it ended is known once the copy settles; ended waits for every byte as well.
      const over = settled();
      const finished = over && end === entry.size;
      // How it ended decides first: a stop's SIGTERM can also leave an exit status behind.
      const stopped = entry.endedBy === "stopped" || entry.endedBy === "lifetime";
      const exit = over && !stopped ? entry.exit : undefined;
      const unstarted = over ? entry.startError : undefined;
      let outcome: "completed" | "expired" | "gone" | "not_started" | "running" | "stopped" =
        "running";
      let headline = `running; cursor ${String(end)}`;
      if (over && stopped) {
        outcome = entry.endedBy === "lifetime" ? "expired" : "stopped";
        headline = entry.endedBy === "lifetime" ? "ended at its lifetime" : "stopped";
      } else if (unstarted !== undefined) {
        outcome = "not_started";
        headline = `never ran: ${unstarted.message}`;
      } else if (exit !== undefined) {
        outcome = "completed";
        headline =
          exit.signalCode === null
            ? `exit ${String(exit.exitCode)}`
            : `ended by ${exit.signalCode}`;
      } else if (over) {
        outcome = "gone";
        headline = "its pane is gone, with no exit status";
      }
      if (over && !finished) headline += `; more output after cursor ${String(end)}`;
      let note = "";
      if (entry.missing === "cut") note = "\n[output past the copy limit is not kept]";
      if (entry.missing === "lost") note = "\n[the end of its output may be missing]";
      if (entry.missing === "stopped")
        note = "\n[output from its stop or lifetime on may be missing]";
      return ok(
        {
          cursor: end,
          effectiveTimeoutMs,
          ended: finished,
          exitStatus: exit?.exitCode ?? unstarted?.exitCode ?? null,
          lostEnd: entry.missing === "lost",
          outcome,
          outputComplete: finished && entry.missing === undefined,
          outputCut: entry.missing === "cut",
          signal: exit?.signalCode ?? null,
          text,
        },
        `${text}\n\n[${headline}]${note}`,
      );
    },
  );

  mcp.registerTool(
    "stop_program",
    {
      description:
        "End a started program and remove its pane now: SIGTERM, then SIGKILL two seconds " +
        "later. A pane respawned with another command is left as it is. Its id is " +
        "forgotten, so read what you need with read_program first.",
      inputSchema: {
        programId: z.string().min(1).max(64).describe("The id start_program returned."),
      },
      outputSchema: {
        programId: z
          .string()
          .describe(
            "The id, now forgotten: its program has ended, or its pane was respawned and left " +
              "as it is. Output read_program had not returned is gone.",
          ),
      },
      title: "Stop a started program",
    },
    async ({ programId }) => {
      const entry = entries.get(programId);
      if (entry === undefined) {
        return fail({
          hint: "A stop forgets the id; read_program reads one its lifetime ended.",
          reason: `No started program ${programId}.`,
        });
      }
      try {
        await end(entry, "stopped");
      } catch (error) {
        return fail({
          hint: "Call stop_program again with the same programId.",
          reason: `${programId} may still be running: ${error instanceof Error ? error.message : String(error)}.`,
        });
      }
      // Forgotten only now, so a stop that failed can be tried again.
      entries.delete(programId);
      // The kill kept the exit it read; without one, the pane was no longer the program's.
      const gone = await entry.program.wait({ timeoutMs: 1000 }).then(
        () => false,
        (error: unknown) => error instanceof ObjectNotFoundError,
      );
      return ok(
        { programId },
        gone
          ? `[forgot ${programId}; its pane had been removed or respawned, so no exit was read]`
          : `[stopped ${programId}; its pane is removed]`,
      );
    },
  );

  return {
    async close() {
      closing = true;
      await Promise.allSettled(inFlight);
      await Promise.allSettled([...entries.values()].map((entry) => end(entry, "stopped")));
    },
  };
}
