import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TmuxTransportError, type Pane } from "libtmux";
import {
  frame,
  parseFramedOutput,
  randomId,
  sawSourcingFailure,
  sourcingDispatch,
  withoutForeignFraming,
} from "./command_frame.js";
import { sameInputAuthority, type InputAuthority, type ToolContext } from "./context.js";
import { captureGridBounded } from "./grid_capture.js";
import { dispatchPaneKeys } from "./pane_input.js";
import { effectiveWaitMs, MAX_RESULT_BYTES } from "./policy.js";
import { shellQuote } from "./startup.js";

interface FramedResultBase {
  /** Whether the sole wrapper dispatch may have reached the pane. */
  readonly commandStarted: boolean;
  readonly effectiveTimeoutMs: number;
  /** Another writer was seen in this command's own output. */
  readonly foreignOutputSuspected: boolean;
  /** Output that fell out of the pane's buffer before this read reached it. */
  readonly missedBytes: number;
  readonly output: string;
  /** False when the start marker was gone and the returned output starts partway through. */
  readonly outputComplete: boolean;
  /** Settles when the wrapper ends or the pane can no longer run it. */
  readonly settled: Promise<void>;
}

export type FramedResult =
  | (FramedResultBase & { readonly exitStatus: number; readonly outcome: "completed" })
  | (FramedResultBase & {
      readonly exitStatus: null;
      readonly outcome: "cancelled" | "pane_died" | "timed_out";
    });

function beforeStartResult(
  effectiveTimeoutMs: number,
  outcome: "cancelled" | "pane_died" | "timed_out",
): FramedResult {
  return {
    commandStarted: false,
    effectiveTimeoutMs,
    exitStatus: null,
    foreignOutputSuspected: false,
    missedBytes: 0,
    outcome,
    output: "",
    outputComplete: true,
    settled: Promise.resolve(),
  };
}

function isCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface FramedCommandReservation {
  release(): void;
  settleWith(settled: Promise<void>): void;
}

export interface PaneInputConflict {
  readonly description: string;
  readonly kind: "input" | "run";
  readonly paneId: string;
}

export type PaneInputReservation = FramedCommandReservation | PaneInputConflict;

interface ActiveInput {
  readonly description: string;
  readonly kind: "input" | "run";
  readonly token: symbol;
}

const activeInputs = new Map<string, ActiveInput>();

function paneInputKey(authority: InputAuthority, paneId: string): string {
  return JSON.stringify([
    authority.endpointDevice,
    authority.endpointInode,
    authority.pid,
    authority.startTime,
    paneId,
  ]);
}

/** Describe the first unfinished command this server started in a pane. */
export function activeFramedCommand(authority: InputAuthority, paneId: string): string | undefined {
  const active = activeInputs.get(paneInputKey(authority, paneId));
  return active?.kind === "run" ? active.description : undefined;
}

/** Reserve a complete configured cohort without queueing behind another writer. */
export function reservePaneInput(
  authority: InputAuthority,
  paneIds: readonly string[],
  kind: "input" | "run",
  description: string,
): PaneInputReservation {
  const keys = [...new Set(paneIds)].map((paneId) => ({
    key: paneInputKey(authority, paneId),
    paneId,
  }));
  for (const { key, paneId } of keys) {
    const active = activeInputs.get(key);
    if (active !== undefined) return { description: active.description, kind: active.kind, paneId };
  }
  const token = Symbol(description);
  for (const { key } of keys) activeInputs.set(key, { description, kind, token });
  const release = (): void => {
    for (const { key } of keys) {
      if (activeInputs.get(key)?.token === token) activeInputs.delete(key);
    }
  };
  return {
    release,
    settleWith: (settled) => {
      // Both branches release: a rejection is settlement failing, not the
      // command succeeding, and either way nothing else ever frees this pane.
      void settled.then(release, release);
    },
  };
}

export function isPaneInputConflict(
  reservation: PaneInputReservation,
): reservation is PaneInputConflict {
  return "paneId" in reservation;
}

/** Reserve a pane until the command's framing proves that it settled. */
export function reserveFramedCommand(
  authority: InputAuthority,
  paneId: string,
  command: string,
): PaneInputReservation {
  return reservePaneInput(authority, [paneId], "run", JSON.stringify(command.slice(0, 80)));
}

/** How far back a fallback capture reads, so a marker that scrolled is still found. */
const FALLBACK_SCROLLBACK = 400;

/** How often the fallback re-reads the pane when no stream is available. */
const FALLBACK_POLL_MS = 60;

/** How often an already-returned command checks a streamless pane. */
const SETTLEMENT_POLL_MS = 1_000;

/** How often settlement confirms that a quiet pane still exists. */
const SETTLEMENT_LIVENESS_MS = 5_000;
/** How often a running command's pane is checked; a pane killed from outside sends nothing. */
const RUN_LIVENESS_MS = 1_000;

/** Remaining monotonic budget, rounded for positive integer timer options. */
function remainingRunMs(deadline: number): number {
  return Math.max(1, Math.ceil(deadline - performance.now()));
}

function observedPaneState(
  snapshot: Awaited<ReturnType<ToolContext["snapshot"]>>,
  paneId: string,
): "alive" | "gone" | "unknown" {
  const panes = snapshot.panes.toArray().filter((pane) => pane.id === paneId);
  if (panes.length === 0) return "gone";
  const dead = panes[0]?.dead;
  if (typeof dead !== "boolean" || panes.some((pane) => pane.dead !== dead)) return "unknown";
  return dead ? "gone" : "alive";
}

function localProcessEnded(rawPid: string): boolean {
  if (!/^[1-9][0-9]*$/u.test(rawPid)) return false;
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function capturedPaneState(
  context: ToolContext,
  paneId: string,
  authority?: InputAuthority,
  request?: { readonly deadline: number; readonly signal: AbortSignal | undefined },
): Promise<"alive" | "gone" | "unknown"> {
  // A check inside a call ends with its cancellation and budget; settlement, which
  // outlives the call, keeps only its own bound.
  const timeout = AbortSignal.timeout(
    request === undefined
      ? context.policy.commandTimeoutMs
      : Math.min(context.policy.commandTimeoutMs, remainingRunMs(request.deadline)),
  );
  const signal =
    request?.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]);
  try {
    if (authority !== undefined && typeof context.observeInput === "function") {
      const current = await context.observeInput(signal);
      if (!sameInputAuthority(authority, current.authority)) return "gone";
      return observedPaneState(current.snapshot, paneId);
    }
    return observedPaneState(await context.snapshot(signal), paneId);
  } catch {
    return authority !== undefined && localProcessEnded(authority.pid) ? "gone" : "unknown";
  }
}

/**
 * Read a bounded tail of the rendered grid when no live stream is available,
 * or `undefined` when the capture fails, as it does for a pane that is gone.
 */
async function fallbackStream(
  pane: Pane,
  options: { readonly signal?: AbortSignal; readonly timeoutMs?: number } = {},
): Promise<string | undefined> {
  const height =
    pane.height !== null && Number.isSafeInteger(pane.height) && pane.height > 0 ? pane.height : 1;
  return captureGridBounded(pane, {
    byteLimit: MAX_RESULT_BYTES,
    joinWrapped: true,
    lineLimit: Math.min(Number.MAX_SAFE_INTEGER, FALLBACK_SCROLLBACK + height),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    start: -FALLBACK_SCROLLBACK,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
    .then(({ lines }) => lines.join("\n"))
    .catch(() => undefined);
}

/**
 * Keep a timed-out pane reserved until its wrapper ends or its pane dies. A pane
 * that dies can no longer read the script, so `whenGone` removes it.
 */
async function waitForSettlement(
  context: ToolContext,
  pane: Pane,
  id: string,
  cursor: string | undefined,
  initialTail: Awaited<ReturnType<ToolContext["hub"]["tail"]>>,
  whenGone: () => Promise<void>,
  authority?: InputAuthority,
): Promise<void> {
  let tail = initialTail;
  let askedAlive = -Infinity;
  for (;;) {
    let stream: string;
    if (tail === undefined) {
      // eslint-disable-next-line no-await-in-loop -- each capture follows the previous observation.
      stream = (await fallbackStream(pane, { timeoutMs: context.policy.commandTimeoutMs })) ?? "";
    } else {
      stream = tail.read(cursor).text;
      if (tail.endReason !== undefined) tail = undefined;
    }
    if (parseFramedOutput(stream, id) !== undefined) return;

    if (performance.now() - askedAlive >= SETTLEMENT_LIVENESS_MS) {
      askedAlive = performance.now();
      // eslint-disable-next-line no-await-in-loop -- liveness is sampled over time.
      if ((await capturedPaneState(context, pane.id, authority)) === "gone") break;
    }

    if (tail === undefined) {
      // eslint-disable-next-line no-await-in-loop -- a streamless monitor polls serially.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SETTLEMENT_POLL_MS);
        timer.unref?.();
      });
      continue;
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- each wait follows the previous read.
      await tail.changed(SETTLEMENT_POLL_MS);
    } catch {
      tail = undefined;
    }
  }
  await whenGone();
}

/** The script name inside its own private directory. */
function framedScriptName(id: string): string {
  return `${id}.sh`;
}

/**
 * Hand the framed script to the pane without typing its body through the
 * shell's line editor.
 *
 * `send-keys -l` writes a string to the pty in one syscall, but a shell with
 * a heavy line editor (zsh with syntax-highlighting or autosuggestion
 * plugins) still processes every byte of an arriving line individually —
 * that is what makes the framing's trap/octal/nonce machinery flash across
 * the screen and turn a trivial command into a multi-second wait. Neither
 * traces to how fast the bytes arrive, only to typing the
 * payload at all. Writing it to a file on the tmux server's host — the
 * pane's own host, by construction — and typing only a short `. <path>` line
 * removes both: nothing but a generic path is ever typed, and the shell
 * reads the payload as its own file I/O, never through the line editor.
 *
 * `save-buffer` creates its target however the umask says — world-readable
 * under an ordinary 022, regardless of the path — so the command text
 * (secrets and all) must never land somewhere another local user can read
 * it. `mkdtemp` makes a directory only this user can even traverse (0700 on
 * POSIX, unconditionally, unlike a file's mode which follows the umask), so
 * the file's own readable mode stops mattering: nobody else can reach the
 * name to open it. This is the same shape as libtmux-go's `observePane`
 * (`control_observation.go`), which hits the identical save-buffer gap.
 * `os.tmpdir()` honours `TMPDIR`, and the directory has to be on the tmux
 * server's own host for `save-buffer` and `.` to agree on what the path
 * names. That is a new requirement rather than one the framing already had:
 * the trap-capture directory in `command_frame.ts` is created by the pane's
 * own shell and so lives wherever that shell does, while this file is written
 * by the tmux server. A pane running `ssh`, a container, or another user's
 * `su` cannot open it — which is why the dispatch tests for the file and
 * `runFramedCommand` types the script itself when the answer is no. Both the
 * sourcing line and the trailing `rm -rf` quote that
 * path with `shellQuote` (`startup.ts`): an operator's `TMPDIR` is not this
 * process's to trust, and an unescaped `'` inside it once left a pane sitting
 * at an open shell quote until someone closed it by hand.
 *
 * The trailing `rm -rf` removes the file and its directory together, and
 * runs only once the sourced group exits — appended outside `frame()`'s own
 * subshell, not inside it. A call that returns first, once the shell holds the
 * script open, or that finds the pane gone, removes the directory itself: a
 * pane that dies never runs the trailer. A directory orphaned by a hard crash
 * outlives this server, bounded the same way libtmux-go's is: by the OS's own
 * temp-directory hygiene, not by anything this process can guarantee once it
 * no longer exists to run a defer.
 */
async function deliverFramedScript(
  context: ToolContext,
  pane: Pane,
  source: string,
  id: string,
  authority: InputAuthority | undefined,
): Promise<string | undefined> {
  // Staging uses a named buffer that has to be deleted, which tmux before 3.4
  // cannot do safely, so those servers are given the script as typed input.
  if (!(await context.tmux.versionAtLeast("3.4"))) {
    await dispatchPaneKeys(pane, source, {
      ...(authority === undefined ? {} : { identity: authority }),
      literal: true,
    });
    return undefined;
  }
  const directory = await mkdtemp(join(tmpdir(), "ltx-"));
  const path = join(directory, framedScriptName(id));
  try {
    await context.tmux.loadBuffer(id, `${source}; command rm -rf -- ${shellQuote(directory)}`);
    try {
      await context.tmux.saveBuffer(id, path);
    } finally {
      await context.tmux.deleteBuffer(id).catch(() => undefined);
    }
  } catch (error) {
    // Nothing was ever typed, so nothing else will ever run the trailer.
    await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    throw error;
  }
  try {
    await dispatchPaneKeys(pane, sourcingDispatch(path, id), {
      ...(authority === undefined ? {} : { identity: authority }),
      literal: true,
    });
  } catch (error) {
    // The file was written but the pane never received the line that would
    // source it, so nothing else will ever remove it. This process made the
    // directory, so it removes it directly rather than routing through the
    // tmux server that never got a chance to run the trailer.
    if (error instanceof TmuxTransportError && error.delivery === "not_started") {
      await rm(directory, { force: true, recursive: true }).catch(() => undefined);
    }
    throw error;
  }
  return directory;
}

/**
 * Run `command` in `pane` and wait for it to finish.
 *
 * Streams tmux's notifications when a control connection can be had, and falls
 * back to re-reading the pane when it cannot — the framing makes both correct,
 * so the difference is cost rather than accuracy.
 */
export async function runFramedCommand(
  context: ToolContext,
  pane: Pane,
  command: string,
  timeoutMs: number | undefined,
  signal?: AbortSignal,
  suppressHistory = true,
  beforeDispatch?: () => Promise<Pane>,
  authority?: InputAuthority,
): Promise<FramedResult> {
  const budget = effectiveWaitMs(context.policy, timeoutMs);
  if (isCancelled(signal)) return beforeStartResult(budget, "cancelled");
  const id = `ltx${randomId()}`;
  const source = frame(command, id, suppressHistory);
  const sessionId = pane.format.session_id;

  let tail = context.policy.liveEnabled
    ? await context.hub.tail(sessionId, pane.id, signal)
    : undefined;
  if (isCancelled(signal)) return beforeStartResult(budget, "cancelled");

  // Read the stream position before sending: output printed between the send
  // and the first read would otherwise be attributed to whatever came before.
  const cursor = tail?.cursor;
  const deadline = performance.now() + budget;
  let missedBytes = 0;
  let commandStarted = false;
  let scriptDirectory: string | undefined;
  let retypedInline = false;
  // Whether the shell has started the script, and so holds it open.
  let started = false;
  let askedAlive = performance.now();
  let usedFallback = tail === undefined;
  const dispatchPane = beforeDispatch === undefined ? pane : await beforeDispatch();
  if (isCancelled(signal) || performance.now() >= deadline) {
    return beforeStartResult(budget, isCancelled(signal) ? "cancelled" : "timed_out");
  }
  try {
    scriptDirectory = await deliverFramedScript(context, dispatchPane, source, id, authority);
    commandStarted = true;
    if (scriptDirectory === undefined) {
      retypedInline = true;
      usedFallback = true;
    }
  } catch (error) {
    if (!(error instanceof TmuxTransportError) || error.delivery === "not_started") {
      throw error;
    }
    // The pane may have received the only dispatch even though its reply was
    // lost. Treat it as started until a marker or authenticated disappearance
    // proves otherwise.
    commandStarted = true;
  }
  // The last text read stays the answer for a pane that dies, which nothing can read again.
  let stream = "";
  for (;;) {
    if (tail === undefined) {
      usedFallback = true;
      // eslint-disable-next-line no-await-in-loop -- each read follows the last.
      const read = await fallbackStream(pane, {
        ...(signal === undefined ? {} : { signal }),
        timeoutMs: remainingRunMs(deadline),
      });
      stream = read ?? stream;
    } else {
      const reading = tail.read(cursor);
      stream = reading.text;
      missedBytes = Math.max(missedBytes, reading.missedBytes);
      if (tail.endReason !== undefined) {
        tail = undefined;
      }
    }
    started ||= stream.includes(`${id}_S`);
    const found = parseFramedOutput(stream, id);
    if (found !== undefined) {
      return {
        commandStarted: true,
        effectiveTimeoutMs: budget,
        missedBytes,
        ...found,
        outcome: "completed",
        outputComplete: found.outputComplete && !usedFallback,
        settled: Promise.resolve(),
      };
    }
    // The pane's shell could not read the script. It is on the tmux server's
    // host, and this pane's shell is somewhere else — inside `ssh`, a
    // container, or another user — so waiting out the budget would report a
    // timeout for a run that never started. Type the script itself instead,
    // which is what the pane can always read, and let the same loop carry on.
    if (!retypedInline && sawSourcingFailure(stream, id)) {
      retypedInline = true;
      usedFallback = true;
      if (scriptDirectory !== undefined) {
        // The trailer that would have removed this runs only from inside the
        // sourced script, and nothing sourced it.
        // eslint-disable-next-line no-await-in-loop -- the removal follows the failure it answers.
        await rm(scriptDirectory, { force: true, recursive: true }).catch(() => undefined);
        scriptDirectory = undefined;
      }
      // eslint-disable-next-line no-await-in-loop -- the retry follows the failure it answers.
      await dispatchPaneKeys(dispatchPane, source, {
        ...(authority === undefined ? {} : { identity: authority }),
        literal: true,
      });
      continue;
    }
    if (performance.now() >= deadline || isCancelled(signal)) break;
    if (performance.now() - askedAlive >= RUN_LIVENESS_MS) {
      askedAlive = performance.now();
      // eslint-disable-next-line no-await-in-loop -- liveness is sampled over time.
      if ((await capturedPaneState(context, pane.id, authority, { deadline, signal })) === "gone") {
        break;
      }
    }
    if (tail === undefined) {
      try {
        // eslint-disable-next-line no-await-in-loop -- the poll follows its read.
        await delay(
          Math.min(FALLBACK_POLL_MS, remainingRunMs(deadline)),
          undefined,
          signal === undefined ? undefined : { signal },
        );
      } catch (error) {
        if (!isCancelled(signal)) throw error;
      }
    } else {
      try {
        // eslint-disable-next-line no-await-in-loop -- the wait follows its read.
        await tail.changed(Math.min(FALLBACK_POLL_MS * 4, remainingRunMs(deadline)), signal);
      } catch {
        tail = undefined;
      }
    }
  }
  const cancelled = isCancelled(signal);
  if (!commandStarted) return beforeStartResult(budget, cancelled ? "cancelled" : "timed_out");
  const removeScript = async (): Promise<void> => {
    if (scriptDirectory !== undefined) {
      await rm(scriptDirectory, { force: true, recursive: true }).catch(() => undefined);
    }
  };
  if (cancelled) {
    if (started) await removeScript();
    return {
      commandStarted: true,
      effectiveTimeoutMs: budget,
      exitStatus: null,
      foreignOutputSuspected: false,
      missedBytes,
      outcome: "cancelled",
      output: "",
      outputComplete: false,
      settled: waitForSettlement(context, pane, id, cursor, tail, removeScript, authority),
    };
  }

  // Timed out, or the pane died under it — which is a different answer, and the
  // only one where calling again would wait on something that cannot arrive.
  const partial =
    tail === undefined
      ? ((await fallbackStream(pane, { timeoutMs: context.policy.commandTimeoutMs })) ?? stream)
      : tail.read(cursor).text;
  const startAt = partial.indexOf(`${id}_S`);
  const afterStart = startAt < 0 ? -1 : partial.indexOf("\n", startAt);
  const output = afterStart < 0 ? partial : partial.slice(afterStart + 1);
  // The same cleaning as the completed path: a command that timed out has been
  // sharing the pane for longer, not less.
  const cleaned = withoutForeignFraming(output.replaceAll("\r\n", "\n"), id);

  // Present is not alive: a pane kept by remain-on-exit still exists, and
  // reporting timed_out for it says the command may yet finish.
  const state = await capturedPaneState(context, pane.id, authority);
  const alive = state !== "gone";
  if (started || startAt >= 0 || !alive) await removeScript();
  return {
    commandStarted: true,
    effectiveTimeoutMs: budget,
    exitStatus: null,
    foreignOutputSuspected: cleaned.foreignOutputSuspected,
    missedBytes,
    outcome: alive ? "timed_out" : "pane_died",
    output: cleaned.text,
    outputComplete: startAt >= 0 && missedBytes === 0 && !usedFallback,
    settled: alive
      ? waitForSettlement(context, pane, id, cursor, tail, removeScript, authority)
      : Promise.resolve(),
  };
}
