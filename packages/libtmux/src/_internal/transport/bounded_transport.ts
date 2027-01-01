import type { DeliveryStatus, TmuxInvocationObserver } from "../../common.js";
import { TmuxTransportError, VersionTooLowError } from "../../errors.js";
import type {
  CommandRequest,
  CommandScheduling,
  CommandTransport,
  RawCommandResult,
} from "./types.js";

/** How many invocations one server runs at once when nothing says otherwise. */
export const DEFAULT_MAX_IN_FLIGHT = 16;

/**
 * Commands that block until something outside this invocation releases them.
 *
 * Each returns `CMD_RETURN_WAIT` and then waits on a second command or on a
 * person: `wait-for <channel>` on `wait-for -S <channel>`, a popup or menu on
 * its dismissal, a prompt on an answer. Counting one against the ceiling
 * would make it hold the permit that its own release needs to run:
 * one wait deadlocks the pair at a ceiling of one, and sixteen popups deadlock
 * it at the default. So they are exempt. They occupy a tmux client and no
 * throughput, which is the opposite of what the ceiling exists to bound.
 *
 * The trade is real and deliberate: being exempt, they are not bounded by
 * anything, so a caller that opens very many at once pays in processes and
 * descriptors where a bounded command would have queued. Deadlocking the
 * release is the worse failure, and it is the certain one.
 *
 * The same list exempts them from the server's default deadline, for the
 * same reason read the other way: a wait the library cut short would be one
 * the person had not finished.
 *
 * Naming the command rather than the flag is what
 * lets the release through too, since `wait-for -S` and `display-popup -C`
 * are the same command as the thing they end.
 *
 * Each command's built-in short name is here too, because tmux resolves
 * `wait` to `wait-for` and `popup` to `display-popup` after this sees the
 * argument list. What this cannot see through is a blocking command wrapped
 * in another one — `if-shell 'wait-for x'` reads as `if-shell` — so a caller
 * who buries a wait inside a command owns the bound on it.
 *
 * Commands that wait on tmux doing work — `run-shell`, `source-file`,
 * `load-buffer` — are not here. They finish on their own, and bounding them
 * is the point.
 */
const UNBOUNDED_COMMANDS: ReadonlySet<string> = new Set([
  "command-prompt",
  "confirm-before",
  "display-menu",
  "display-panes",
  "display-popup",
  "wait-for",
]);

/** Their built-in short names, which tmux matches whole rather than by prefix. */
const UNBOUNDED_ALIASES: ReadonlySet<string> = new Set([
  "confirm",
  "displayp",
  "menu",
  "popup",
  "wait",
]);

/**
 * Whether `name` reaches one of those commands, abbreviations included.
 *
 * tmux resolves any unambiguous prefix of a canonical name, so `wa` runs
 * `wait-for` and would otherwise be counted while its release was not. An
 * alias is not prefix-matched — tmux compares those whole — so treating one as
 * a candidate would make `wa` look ambiguous between `wait` and `wait-for`
 * when tmux sees only the second. Ambiguity is judged within this set, so the
 * worst a prefix can do is exempt a command that blocks anyway.
 */
export function reachesUnboundedCommand(name: string): boolean {
  if (UNBOUNDED_ALIASES.has(name) || UNBOUNDED_COMMANDS.has(name)) return true;
  let found: string | undefined;
  for (const candidate of UNBOUNDED_COMMANDS) {
    if (!candidate.startsWith(name)) continue;
    if (found !== undefined) return false;
    found = candidate;
  }
  return found !== undefined;
}

function deliveryOf(error: unknown): DeliveryStatus {
  if (error instanceof TmuxTransportError) return error.delivery;
  if (error instanceof VersionTooLowError) return error.delivery ?? "indeterminate";
  return "indeterminate";
}

/**
 * Whether an invocation ends waiting on something outside it, as a program's
 * start list does. Work after the wait still counts; work before it does not.
 */
function waitsOnSomethingElse(request: CommandRequest): boolean {
  const last = request.commands.at(-1);
  return last !== undefined && reachesUnboundedCommand(last[0]);
}

function contractError(request: CommandRequest, message: string): TmuxTransportError {
  return new TmuxTransportError(message, {
    delivery: "indeterminate",
    kind: "contract",
    subcommand: request.commands[0][0],
  });
}

/**
 * Prove the engine resolved the shape every caller above assumes.
 *
 * A custom `TmuxEngine` is unchecked at this boundary: nothing stops a build
 * still targeting the pre-rename `returncode` field from resolving here with
 * `exitCode` missing, which every caller reads as `undefined !== 0` and
 * reports a live server as dead. Failing loudly here beats every caller
 * re-deriving the same check.
 */
function validateRawResult(raw: unknown, request: CommandRequest): RawCommandResult {
  if (raw === null || typeof raw !== "object") {
    throw contractError(
      request,
      `tmux engine resolved ${JSON.stringify(raw)} instead of a command result`,
    );
  }
  const candidate = raw as Partial<Record<keyof RawCommandResult, unknown>>;
  if (!Number.isInteger(candidate.exitCode)) {
    const hint =
      "returncode" in candidate
        ? ` — TmuxEngine.execute resolves "exitCode", not "returncode"`
        : "";
    throw contractError(
      request,
      `tmux engine resolved a non-numeric exitCode (${JSON.stringify(candidate.exitCode)})${hint}`,
    );
  }
  if (!(candidate.stdout instanceof Uint8Array) || !(candidate.stderr instanceof Uint8Array)) {
    throw contractError(request, "tmux engine did not resolve stdout and stderr as Uint8Array");
  }
  if (!Array.isArray(candidate.cmd)) {
    throw contractError(request, "tmux engine did not resolve cmd as an array");
  }
  return raw as RawCommandResult;
}

interface Waiter {
  /**
   * Offer this waiter the permit a finished invocation released.
   *
   * Answers whether it took it. A waiter whose deadline passed while it
   * queued refuses instead, and the permit has to reach the next one rather
   * than evaporate with it.
   */
  grant(): boolean;
}

/**
 * Bound how many tmux invocations one server has in flight.
 *
 * Every invocation is a tmux client process with its own pipes, so a caller
 * that fans out — an agent driving every pane, a reconciler sweeping a server
 * — turns its own concurrency into process and descriptor pressure. It buys
 * nothing for it: tmux runs commands on one thread, and `bench-modes.ts`
 * measures twelve concurrent creations costing the same twenty-five
 * invocations as twelve sequential ones — twenty-four either way, plus the
 * query that reads the result back — and arriving out of order.
 *
 * Waiting for a permit spends the caller's deadline rather than extending it:
 * the inner engine gets what is left of `timeoutMs`, not a fresh copy of it,
 * so queueing cannot make a bounded command outlive its bound. A request that
 * never gets a slot fails `not_started`, the one status a mutation may retry
 * blindly.
 *
 * No `endpoint`: server equality reads the engine a caller supplied, not the
 * transport wrapped around it, so carrying one here would be a second answer
 * to a question nothing asks of this object.
 */
export class BoundedTransport implements CommandTransport {
  readonly #inner: CommandTransport;
  readonly #limit: number;
  readonly #observe: TmuxInvocationObserver | undefined;
  #active = 0;
  readonly #waiting: Waiter[] = [];

  constructor(inner: CommandTransport, limit: number, observe?: TmuxInvocationObserver) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError("maxInFlight must be a positive safe integer");
    }
    this.#inner = inner;
    this.#limit = limit;
    this.#observe = observe;
  }

  /** How many invocations run at once. */
  get limit(): number {
    return this.#limit;
  }

  /**
   * Hand one finished invocation to the caller's observer.
   *
   * Every command reaches tmux through `#run`, a custom engine's included, so
   * this is the one place that sees all of them. It throws nothing: a command
   * must not fail on account of the code watching it, and an observer that
   * does throw has no way to say so that is not worse.
   */
  #report(
    request: CommandRequest,
    startedAt: number,
    queuedMs: number,
    outcome: { readonly error?: unknown; readonly exitCode?: number },
  ): void {
    const observe = this.#observe;
    if (observe === undefined) return;
    try {
      const watching: unknown = observe({
        commands: request.commands,
        // Only `TmuxTransportError` carries exact `delivery`; unknown throws never read as `replied`.
        delivery: outcome.error === undefined ? "replied" : deliveryOf(outcome.error),
        durationMs: performance.now() - startedAt,
        ...(outcome.error === undefined ? {} : { error: outcome.error }),
        ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
        queuedMs,
      });
      // Swallow rejections from async observers (`void` is bivariant) so they cannot crash Node.
      if (typeof (watching as PromiseLike<void> | undefined)?.then === "function") {
        (watching as PromiseLike<void>).then(undefined, () => undefined);
      }
    } catch {
      // Deliberately swallowed; see above.
    }
  }

  execute(request: CommandRequest, scheduling?: CommandScheduling): Promise<RawCommandResult> {
    if (scheduling === "external-wait" || waitsOnSomethingElse(request)) return this.#run(request);
    // Dispatch synchronously when a slot is free so uncontended calls incur no extra await tick.
    if (this.#active < this.#limit) {
      this.#active += 1;
      return this.#dispatchWaited(request, 0);
    }
    return this.#waitThenDispatch(request);
  }

  async #run(request: CommandRequest, queuedMs = 0): Promise<RawCommandResult> {
    const startedAt = performance.now();
    try {
      const result = validateRawResult(await this.#inner.execute(request), request);
      this.#report(request, startedAt, queuedMs, { exitCode: result.exitCode });
      return result;
    } catch (error) {
      this.#report(request, startedAt, queuedMs, { error });
      throw error;
    }
  }

  async #waitThenDispatch(request: CommandRequest): Promise<RawCommandResult> {
    // Notify the observer for queued refusals too (`delivery: "not_started"` with `queuedMs`).
    const waitedFrom = performance.now();
    let queuedAt = 0;
    try {
      queuedAt = await this.#acquire(request);
    } catch (error) {
      // Leave `durationMs` zero here because queued wait time belongs solely in `queuedMs`.
      const refusedAt = performance.now();
      this.#report(request, refusedAt, refusedAt - waitedFrom, { error });
      throw error;
    }
    const queuedMs = performance.now() - waitedFrom;
    let waited: CommandRequest;
    try {
      waited = afterWaiting(request, queuedAt);
    } catch (error) {
      this.#active -= 1;
      this.#handOn();
      this.#report(request, performance.now(), queuedMs, { error });
      throw error;
    }
    return this.#dispatchWaited(waited, queuedMs);
  }

  async #dispatchWaited(request: CommandRequest, queuedMs: number): Promise<RawCommandResult> {
    try {
      return await this.#run(request, queuedMs);
    } finally {
      this.#active -= 1;
      this.#handOn();
    }
  }

  /** Give the freed permit to the first waiter that can still use it. */
  #handOn(): void {
    for (;;) {
      const next = this.#waiting.shift();
      if (next === undefined || next.grant()) return;
    }
  }

  /**
   * Answers when the caller started waiting, or zero if it never did.
   *
   * A timestamp rather than a duration: the continuation that resumes after
   * this can itself be delayed, and only the moment of dispatch knows how much
   * of the deadline is left by then.
   */
  #acquire(request: CommandRequest): Promise<number> {
    // Use monotonic `performance.now()` (matching `observer_transport`) so clock jumps do not skew waits.
    const queuedAt = performance.now();
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      // Hoist `leave` so `abort` and listener cleanup reference each other;
      // `dequeued` skips linear scans when draining large bursts.
      function leave(
        queue: Waiter[],
        waiter: Waiter,
        signal: CommandRequest["signal"],
        dequeued = false,
      ): boolean {
        if (settled) return false;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!dequeued) {
          const at = queue.indexOf(waiter);
          if (at !== -1) queue.splice(at, 1);
        }
        return true;
      }

      function refuse(kind: "cancelled" | "timeout", message: string): void {
        reject(
          new TmuxTransportError(message, {
            // Preserve the caller's abort reason while queued under `maxInFlight`, matching mid-flight aborts.
            ...(kind === "cancelled" && request.signal?.reason !== undefined
              ? { cause: request.signal.reason }
              : {}),
            delivery: "not_started",
            kind,
            subcommand: request.commands[0][0],
          }),
        );
      }

      const queue = this.#waiting;
      const deadline =
        request.timeoutMs === undefined ? undefined : performance.now() + request.timeoutMs;
      const waiter: Waiter = {
        grant: () => {
          // Reached only from `#handOn`, which has already shifted this off.
          if (!leave(queue, waiter, request.signal, true)) return false;
          // Re-check deadline with monotonic `performance.now()` in case a busy loop delayed the timer;
          // `Date.now()` would compare epoch time against a process-relative clock.
          if (deadline !== undefined && performance.now() >= deadline) {
            refuse("timeout", "timed out waiting for a tmux invocation slot");
            return false;
          }
          this.#active += 1;
          resolve(queuedAt);
          return true;
        },
      };

      function abort(): void {
        if (leave(queue, waiter, request.signal)) {
          refuse("cancelled", "cancelled while waiting for a tmux invocation slot");
        }
      }

      if (request.signal?.aborted === true) {
        abort();
        return;
      }
      request.signal?.addEventListener("abort", abort, { once: true });
      if (request.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          if (leave(queue, waiter, request.signal)) {
            refuse("timeout", "timed out waiting for a tmux invocation slot");
          }
        }, request.timeoutMs);
      }
      queue.push(waiter);
    });
  }
}

/**
 * Charge the wait to the caller's deadline before the engine starts timing.
 *
 * Without this a queued request starts a fresh timer on arrival, so waiting
 * behind another invocation extends the deadline instead of spending it and
 * `timeoutMs` silently becomes execution time rather than wall clock. A
 * request that never queued owes nothing and is handed on untouched, so the
 * uncontended path carries exactly the deadline it was given.
 *
 * Measured here rather than at the grant, because the continuation between
 * the two is an ordinary task and a busy loop delays it: a request granted
 * inside its deadline can still reach this line outside it, and starting a
 * mutation whose caller has already given up is the thing worth refusing.
 */
function afterWaiting(request: CommandRequest, queuedAt: number): CommandRequest {
  if (queuedAt === 0 || request.timeoutMs === undefined) return request;
  const remaining = Math.ceil(request.timeoutMs - (performance.now() - queuedAt));
  if (remaining <= 0) {
    throw new TmuxTransportError("timed out waiting for a tmux invocation slot", {
      delivery: "not_started",
      kind: "timeout",
      subcommand: request.commands[0][0],
    });
  }
  return { ...request, timeoutMs: remaining };
}
