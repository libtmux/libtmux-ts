// The lease a program run holds: tmux ends the program unless the caller keeps renewing it.
import {
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
} from "../../errors.js";
import type { DaemonIdentity } from "../runtime/context.js";
import { quoteCommand } from "../transport/lexer.js";
import { literalFormat, runCommands } from "./command.js";
import { endCommand, fromOwnClient, readPane, type PaneEnd, type ProgramPane } from "./program.js";
import { shellQuote } from "./shell_quote.js";

/** A lease tmux holds on the program; see {@link leaseTimer}. */
export interface Lease {
  readonly ms: number;
  token: number;
  renewing: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
}

/** What a lease covers: the run's pane, and what its expiry removes. */
export interface LeaseTarget extends Omit<PaneEnd, "runtime">, ProgramPane {
  /** The program's daemon: a renewal elsewhere would lease another server's pane of that id. */
  readonly daemon: DaemonIdentity;
  /** The run's private directory, if it has one. */
  readonly directory: string | undefined;
}

/**
 * tmux's side of a lease: in `seconds`, unless renewed past `token`, SIGKILL the program and
 * remove its pane and files. A pane someone respawned by then loses only the run's files. The
 * timer fires again a second later, since tmux can cut a condition short and so skip it once,
 * and then also from a client of its own, as {@link fromOwnClient} has it.
 */
export function leaseTimer(
  target: PaneEnd & Pick<LeaseTarget, "directory">,
  token: number,
  seconds: number,
): string[][] {
  const { directory, paneId, runtime } = target;
  // The stream's copy can still be writing, and tmux stops its own jobs as it exits.
  const clear = (path: string): string[] => [
    "run-shell",
    literalFormat(`(sleep 1; rm -rf -- ${shellQuote(path)}) >/dev/null 2>&1 &`),
  ];
  const expire = [
    "if-shell",
    "-F",
    "-t",
    paneId,
    `#{==:#{@libtmux-lease},${String(token)}}`,
    [...(directory === undefined ? [] : [clear(directory)]), endCommand(target)]
      .map(quoteCommand)
      .join(" ; "),
  ];
  const timer = (delay: number, ...what: string[]): string[] => [
    "run-shell",
    "-b",
    "-t",
    paneId,
    "-d",
    delay.toFixed(3),
    ...what,
  ];
  // tmux expands what `-C` takes as it sets the timer; the reads are for when it fires.
  const queued = ["-C", literalFormat(quoteCommand(expire))];
  // The timers first: a renewal that stops before the last leaves the last token's standing.
  return [
    timer(seconds, ...queued),
    timer(seconds + 1, ...queued),
    timer(seconds + 1, `${fromOwnClient(runtime, expire)} :`),
    ["set-option", "-p", "-t", paneId, "@libtmux-lease", String(token)],
  ];
}

/** What a renewal needs beside its lease. */
export interface Renewal extends LeaseTarget {
  /** Stops the exit watch, which a pane removed from outside never ends. */
  readonly watcher: AbortController;
}

/** Move the lease on; a renewal still in flight is not overtaken, so tokens arrive in order. */
async function renew(target: Renewal, lease: Lease): Promise<void> {
  if (lease.renewing) return;
  lease.renewing = true;
  lease.token += 1;
  const { daemon, paneId, runtime } = target;
  try {
    await runCommands(runtime, leaseTimer(target, lease.token, lease.ms / 1000), { daemon });
  } catch (error) {
    // Stop renewing once the pane or daemon is gone; retry transient failures until expiry.
    const gone =
      error instanceof TmuxServerRestartedError ||
      (error instanceof TmuxCommandError &&
        (await readPane(runtime, paneId, [], { daemon }).then(
          () => false,
          (failure: unknown) =>
            failure instanceof TmuxObjectNotFoundError ||
            failure instanceof TmuxServerRestartedError,
        )));
    if (gone) {
      clearInterval(lease.timer);
      target.watcher.abort();
    }
  } finally {
    lease.renewing = false;
  }
}

/**
 * Renew the lease every third of its length. Unreferenced, so the lease keeps
 * no process alive; the exit watch does, until the program ends.
 */
export function startRenewal(target: Renewal, lease: Lease): void {
  lease.timer = setInterval(() => void renew(target, lease), lease.ms / 3);
  lease.timer.unref();
}
