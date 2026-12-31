// The lease a program run holds: tmux ends the program unless the caller keeps renewing it.
import {
  TmuxCommandError,
  TmuxObjectNotFoundError,
  TmuxServerRestartedError,
} from "../../errors.js";
import type { DaemonIdentity, RuntimeContext } from "../runtime/context.js";
import { runCommands } from "./command.js";
import { PLACEHOLDER, readPane, type Owned } from "./program.js";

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
  paneId: string,
  owned: Owned | Owned["kind"],
  keep: boolean,
  files: boolean,
  token: number,
  seconds: number,
  mark: string,
): string[][] {
  const clear = files ? "(sleep 1; rm -rf -- ##{q:@libtmux-files}) >/dev/null 2>&1 &" : ":";
  // Bind both IDs when tmux schedules the first timer, before the creating list replies.
  // A later pane can have the same name or become the current pane if the old one is gone.
  const kind = typeof owned === "string" ? owned : owned.kind;
  const pane = typeof owned === "string" ? "#{pane_id}" : paneId;
  const target = typeof owned === "string" ? `#{${kind}_id}` : owned.target;
  const same = `##{==:##{pane_id},${pane}}`;
  const live = `##{&&:${same},##{==:##{@libtmux-lease},${String(token)}}}`;
  // The first timer is armed on the placeholder, before the run's own start command.
  const held = `##{&&:${same},##{m/r:(${PLACEHOLDER[1]}|${mark}),##{pane_start_command}}}`;
  const kill = `##{?${held},##{?pane_dead,:,kill -s KILL -- -##{pane_pid} 2>/dev/null},:}`;
  const remove = keep ? "" : ` ; if-shell -F -t '${pane}' '${held}' 'kill-${kind} -t ${target}'`;
  const expire = `if-shell -F -t '${pane}' "${live}" "run-shell -t '${pane}' '${kill}; ${clear}'${remove}"`;
  // The timer first: a renewal that stops between the two leaves the last token's timer standing.
  return [
    ["run-shell", "-b", "-t", paneId, "-d", seconds.toFixed(3), "-C", expire],
    ["set-option", "-p", "-t", paneId, "@libtmux-lease", String(token)],
  ];
}

/** What a lease covers: the pane, and what its expiry removes. */
export interface LeaseTarget {
  readonly files: boolean;
  readonly keep: boolean;
  /** The run's mark, which only the program's own start command carries. */
  readonly mark: string;
  readonly owned: Owned;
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
  const { daemon, files, keep, mark, owned, paneId, runtime } = target;
  try {
    await runCommands(
      runtime,
      leaseTimer(paneId, owned, keep, files, lease.token, lease.ms / 1000, mark),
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
