// The lease a program run holds: tmux ends the program unless the caller keeps renewing it.
import {
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
} from "../../errors.js";
import type { DaemonIdentity, RuntimeContext } from "../runtime/context.js";
import { isPaneId } from "../runtime/ids.js";
import { runCommands } from "./command.js";
import { isRunPane, readPane } from "./program.js";

/** A lease tmux holds on the program; see {@link leaseTimer}. */
export interface Lease {
  readonly ms: number;
  token: number;
  renewing: boolean;
  timer: ReturnType<typeof setInterval> | undefined;
}

/**
 * tmux's side of a lease: in `seconds`, unless renewed past `token`, SIGKILL the
 * program and remove its pane and files. `##` defers each read to that moment.
 * A pane someone respawned by then loses only the run's files.
 */
export function leaseTimer(
  target: string,
  keep: boolean,
  files: boolean,
  token: number,
  seconds: number,
  mark: string,
): string[][] {
  const clear = files ? "(sleep 1; rm -rf -- ##{q:@libtmux-files}) >/dev/null 2>&1 &" : ":";
  // tmux binds the first timer to the pane's ID when it schedules it, before the creating list
  // replies. A later pane can have the same name or become the current pane if that one is gone.
  const pane = isPaneId(target) ? target : "#{pane_id}";
  const live = `##{&&:##{==:##{pane_id},${pane}},##{==:##{@libtmux-lease},${String(token)}}}`;
  // The first timer is armed on the placeholder, before the run's own start command.
  const held = isRunPane(pane, mark, "##");
  const kill = `##{?${held},##{?pane_dead,:,kill -s KILL -- -##{pane_pid} 2>/dev/null},:}`;
  const remove = keep ? "" : ` ; if-shell -F -t '${pane}' '${held}' 'kill-pane -t ${pane}'`;
  const expire = `if-shell -F -t '${pane}' "${live}" "run-shell -t '${pane}' '${kill}; ${clear}'${remove}"`;
  // The timer first: a renewal that stops between the two leaves the last token's timer standing.
  return [
    ["run-shell", "-b", "-t", target, "-d", seconds.toFixed(3), "-C", expire],
    ["set-option", "-p", "-t", target, "@libtmux-lease", String(token)],
  ];
}

/** What a lease covers: the pane, and whether its expiry removes that and the files. */
export interface LeaseTarget {
  readonly files: boolean;
  readonly keep: boolean;
  /** The run's mark, which only the program's own start command carries. */
  readonly mark: string;
  readonly paneId: string;
  /** The program's daemon: a renewal elsewhere would lease another server's pane of that id. */
  readonly daemon: DaemonIdentity;
  readonly runtime: RuntimeContext;
  /** Stops the exit watch, which a pane removed from outside never ends. */
  readonly watcher: AbortController;
}

/** Move the lease on; a renewal still in flight is not overtaken, so tokens arrive in order. */
async function renew(target: LeaseTarget, lease: Lease): Promise<void> {
  if (lease.renewing) return;
  lease.renewing = true;
  lease.token += 1;
  const { daemon, files, keep, mark, paneId, runtime } = target;
  try {
    await runCommands(
      runtime,
      leaseTimer(paneId, keep, files, lease.token, lease.ms / 1000, mark),
      { daemon },
    );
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
export function startRenewal(target: LeaseTarget, lease: Lease): void {
  lease.timer = setInterval(() => void renew(target, lease), lease.ms / 3);
  lease.timer.unref();
}
