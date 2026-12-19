import { randomUUID } from "node:crypto";
import { isColdEndpoint, runCommands, stdoutAfterFailure } from "./_internal/operations/command.js";
import { showPaneUserOption } from "./_internal/operations/options.js";
import { planNewSession, planNewWindow, planSplitWindow } from "./_internal/operations/plans.js";
import { refreshedHandle } from "./_internal/operations/refreshed.js";
import {
  checkOptions,
  checkStringArg,
  rejectedOptions,
  COMMAND_OPTIONS,
  NEW_SESSION_OPTIONS,
  NEW_WINDOW_OPTIONS,
  SPLIT_OPTIONS,
  UNNAMED_SESSION_OPTIONS,
  UNNAMED_WINDOW_OPTIONS,
} from "./_internal/option_shapes.js";
import { runtimePrototype } from "./_internal/runtime/constructors.js";
import {
  createRuntimeContext,
  createServerWithRuntime,
  lastObservedDaemon,
  runtimeForServer,
  type RuntimeContext,
} from "./_internal/runtime/context.js";
import { originGraphForHandle, runtimeForHandle } from "./_internal/runtime/live_handle.js";
import { OWNERSHIP_GENERATION_OPTION as generationOption } from "./_internal/transport/daemon_guard.js";
import { quoteCommand } from "./_internal/transport/lexer.js";
import { uniqueUnknownCommand } from "./_internal/transport/refusal.js";
import type { CommandOptions, DeliveryStatus } from "./common.js";
import type { DaemonGuard } from "./engine.js";
import {
  LibTmuxError,
  type LibTmuxErrorCode,
  MultipleMatchesError,
  NoMatchError,
  TmuxTransportError,
} from "./errors.js";
import type { Pane } from "./pane.js";
import type { Server } from "./server.js";
import type { Session } from "./session.js";
import type {
  AbortLike,
  NewSessionOptions,
  NewWindowOptions,
  PlannedOperation,
  ServerSnapshot,
  SplitOptions,
} from "./types.js";
import type { Window } from "./window.js";

const generationFormat = `#{${generationOption}}`;
// Semicolons survive C-locale tmux output. The path is framed after the identity.
const identityFormat = `#{pid};#{start_time};${generationFormat};#{socket_path}`;
const validGeneration = `#{&&:#{==:#{n:${generationOption}},32},#{m/r:^[0-9a-fA-F]+$,${generationFormat}}}`;
const cleanupDeadlineMs = 30_000;
type ResourceKind = "session" | "window" | "pane";
const idPrefixes = { session: "$", window: "@", pane: "%" } as const;

/** The endpoint and daemon accepted in the invocation that identified the owned resource. */
export interface OwnershipReceipt {
  readonly daemon: DaemonGuard & { readonly generation: string };
  readonly id: string;
  readonly kind: ResourceKind;
  readonly socketPath: string;
}

/** Failed cleanup remains inspectable and can be retried with the same guarded identity. */
export type CleanupState =
  | { readonly status: "active" | "cleaned" | "released"; readonly attempts: number }
  | {
      readonly status: "failed";
      readonly attempts: number;
      readonly error: unknown;
      readonly delivery: DeliveryStatus | undefined;
    };

/**
 * Responsibility for remote destruction, separate from a borrowed handle or client connection.
 * Cleanup has its own deadline and ignores body cancellation. A successful repeat is a no-op;
 * failed attempts keep their error and permit another guarded attempt. Killing a window destroys
 * every link and pane in that window. Process exit and SIGKILL need an outer supervisor.
 */
export interface Owned<T> extends AsyncDisposable {
  /** The handle accepted with this ownership receipt. */
  readonly value: T;
  /** Immutable identity used by disposal; changing names or parents does not redirect it. */
  readonly receipt: OwnershipReceipt;
  /** The last cleanup outcome, including an uncertain transport delivery. */
  readonly state: CleanupState;
  /** Destroy the resource without reusing a body's aborted signal. Concurrent calls coalesce. */
  dispose(): Promise<void>;
  /** Leave the remote object alive and return its borrowed handle; refuses during cleanup. */
  release(): T;
}

/**
 * Acquisition failed after a mutation might have run. `cause` retains the initial failure.
 * A known receipt is rolled back without the caller's signal; `cleanupError` records a failed
 * rollback. `retryCleanup` repeats only that receipt's guarded cleanup. An unknown result has
 * no such authority: inspect the endpoint or use an independently owned outer fixture.
 */
export class TmuxAcquisitionError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "TmuxAcquisitionError";
  readonly outcome: "unknown" | "rolled_back" | "rollback_failed";
  readonly receipt: OwnershipReceipt | undefined;
  readonly cleanupError: unknown;
  readonly #cleanup: (() => Promise<void>) | undefined;

  constructor(options: {
    readonly cause: unknown;
    readonly outcome: "unknown" | "rolled_back" | "rollback_failed";
    readonly receipt?: OwnershipReceipt;
    readonly cleanupError?: unknown;
    readonly cleanup?: () => Promise<void>;
  }) {
    super(`tmux acquisition failed (${options.outcome})`, { cause: options.cause });
    this.outcome = options.outcome;
    this.receipt = options.receipt;
    this.cleanupError = options.cleanupError;
    this.#cleanup = options.cleanup;
  }

  /** Retry a failed rollback; unknown acquisition results have no known cleanup target. */
  retryCleanup(): Promise<void> {
    if (this.#cleanup === undefined)
      return Promise.reject(new TypeError("no known resource can be cleaned"));
    return this.#cleanup();
  }
}

function cancellationError(signal: AbortLike): TmuxTransportError {
  return new TmuxTransportError("ownership acquisition cancelled", {
    cause: signal.reason,
    delivery: "not_started",
    kind: "cancelled",
  });
}

function cancelled(signal: AbortLike | undefined): void {
  if (signal?.aborted === true) throw cancellationError(signal);
}

function snapshotOptions(signal: AbortLike | undefined): { readonly signal?: AbortLike } {
  return signal === undefined ? {} : { signal };
}

async function waitForTurn(before: Promise<void>, signal?: AbortLike): Promise<void> {
  if (signal === undefined) return before;
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(cancellationError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    await Promise.race([before, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function capturedServer(server: Server, daemon: OwnershipReceipt["daemon"]): Server {
  const runtime = runtimeForServer(server);
  const transport = runtime.transport;
  const bound = createRuntimeContext({
    connection: runtime.connection,
    connectionAlias: runtime.connectionAlias,
    daemonEpoch: runtime.daemonEpoch,
    ...(runtime.engine === undefined ? {} : { engine: runtime.engine }),
    ...(runtime.timeoutMs === undefined ? {} : { timeoutMs: runtime.timeoutMs }),
    transport: {
      execute(request) {
        return transport.execute({
          ...request,
          globalArgs: ["-N", ...request.globalArgs],
          daemonGuard: daemon,
        });
      },
    },
  });
  return createServerWithRuntime(bound, {
    server: runtimePrototype(server, "server"),
    session: runtimePrototype(server, "session"),
    window: runtimePrototype(server, "window"),
    pane: runtimePrototype(server, "pane"),
    client: runtimePrototype(server, "client"),
  });
}

function initGeneration(): readonly string[] {
  // -o preserves even an existing empty value; the following guard rejects it.
  return ["set-option", "-s", "-o", "-q", generationOption, randomUUID().replaceAll("-", "")];
}

function checkedGeneration(commands: readonly (readonly string[])[]): readonly string[] {
  return [
    "if-shell",
    "-F",
    validGeneration,
    commands.map(quoteCommand).join(" ; "),
    quoteCommand([uniqueUnknownCommand("invalid-owner-generation")]),
  ];
}

function receiptFrom(
  lines: readonly string[],
  kind: ResourceKind,
  marker: string,
): OwnershipReceipt | undefined {
  const prefix = `${marker};`;
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start === -1) return undefined;

  // The trailing marker distinguishes the complete receipt from partial stdout.
  // The path is last so a semicolon in it stays part of the endpoint.
  const reply = lines.slice(start).join("\n");
  const end = reply.indexOf(`;${marker}`, prefix.length);
  const [id, pid, startTime, generation, ...path] = reply.slice(prefix.length, end).split(";");
  const socketPath = path.join(";");
  if (
    end === -1 ||
    (reply.length !== end + prefix.length && reply[end + prefix.length] !== "\n") ||
    id === undefined ||
    !new RegExp(`^[${idPrefixes[kind]}][0-9]+$`, "u").test(id) ||
    pid === undefined ||
    !/^[1-9][0-9]*$/u.test(pid) ||
    startTime === undefined ||
    !/^[1-9][0-9]*$/u.test(startTime) ||
    generation === undefined ||
    !/^[0-9a-fA-F]{32}$/u.test(generation) ||
    socketPath === ""
  ) {
    throw new LibTmuxError("ownership reply contains an invalid identity receipt");
  }
  return Object.freeze({
    kind,
    id,
    socketPath,
    daemon: Object.freeze({ pid, startTime, generation }),
  });
}

function receiptAfterFailure(
  error: unknown,
  kind: ResourceKind,
  marker: string,
): OwnershipReceipt | undefined {
  try {
    return receiptFrom(stdoutAfterFailure(error), kind, marker);
  } catch (invalidReceipt) {
    throw new TmuxAcquisitionError({
      cause: new AggregateError([error, invalidReceipt], "invalid partial acquisition receipt"),
      outcome: "unknown",
    });
  }
}

async function destroy(runtime: RuntimeContext, receipt: OwnershipReceipt): Promise<void> {
  const { daemon, id, kind } = receipt;
  const options = { daemon, timeoutMs: cleanupDeadlineMs };
  // IDs are not reissued within one daemon. A guarded absence also resolves an uncertain retry.
  const listing = [`list-${kind}s`, ...(kind === "session" ? [] : ["-a"]), "-F", `#{${kind}_id}`];
  if ((await runCommands(runtime, [listing], options, "no-start")).includes(id)) {
    await runCommands(runtime, [[`kill-${kind}`, "-t", id]], options, "no-start");
  }
}

class ResourceOwner<T> implements Owned<T> {
  readonly value: T;
  readonly receipt: OwnershipReceipt;
  readonly #runtime: RuntimeContext;
  #state: CleanupState = Object.freeze({ status: "active", attempts: 0 });
  #pending: Promise<void> | undefined;

  constructor(value: T, runtime: RuntimeContext, receipt: OwnershipReceipt) {
    this.value = value;
    this.#runtime = runtime;
    this.receipt = receipt;
    Object.freeze(this);
  }

  get state(): CleanupState {
    return this.#state;
  }

  dispose(): Promise<void> {
    if (this.#pending !== undefined) return this.#pending;
    if (this.#state.status === "cleaned" || this.#state.status === "released")
      return Promise.resolve();
    const attempts = this.#state.attempts + 1;
    const pending = destroy(this.#runtime, this.receipt).then(
      () => {
        this.#state = Object.freeze({ status: "cleaned", attempts });
      },
      (error: unknown) => {
        this.#state = Object.freeze({
          status: "failed",
          attempts,
          error,
          delivery: error instanceof TmuxTransportError ? error.delivery : undefined,
        });
        throw error;
      },
    );
    this.#pending = pending;
    void pending.then(
      () => {
        this.#pending = undefined;
      },
      () => {
        this.#pending = undefined;
      },
    );
    return pending;
  }

  release(): T {
    if (this.#pending !== undefined) throw new TypeError("cannot release during cleanup");
    if (this.#state.status === "cleaned") throw new TypeError("cannot release a cleaned resource");
    this.#state = Object.freeze({ status: "released", attempts: this.#state.attempts });
    return this.value;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}

async function failedAcquisition(
  runtime: RuntimeContext,
  error: unknown,
  receipt: OwnershipReceipt | undefined,
): Promise<never> {
  if (receipt === undefined) {
    if (error instanceof TmuxTransportError && error.delivery !== "not_started") {
      throw new TmuxAcquisitionError({ cause: error, outcome: "unknown" });
    }
    throw error;
  }
  const cleanup = (): Promise<void> => destroy(runtime, receipt);
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new TmuxAcquisitionError({
      cause: error,
      outcome: "rollback_failed",
      receipt,
      cleanupError,
      cleanup,
    });
  }
  throw new TmuxAcquisitionError({ cause: error, outcome: "rolled_back", receipt, cleanup });
}

async function completeOwner<T>(
  server: Server,
  runtime: RuntimeContext,
  receipt: OwnershipReceipt,
  resolve: (server: Server) => Promise<T>,
  signal?: AbortLike,
): Promise<Owned<T>> {
  try {
    cancelled(signal);
    const value = await resolve(capturedServer(server, receipt.daemon));
    cancelled(signal);
    return new ResourceOwner(value, runtime, receipt);
  } catch (error) {
    return failedAcquisition(runtime, error, receipt);
  }
}

async function createOwned<T>(
  server: Server,
  runtime: RuntimeContext,
  kind: ResourceKind,
  plan: PlannedOperation<T>,
  options: CommandOptions,
  afterCreate?: (receipt: OwnershipReceipt) => Promise<void>,
): Promise<Owned<T>> {
  cancelled(options.signal);
  const marker = `ltx-owned-${randomUUID()}`;
  const argv = [...plan.argv];
  const formatIndex = argv.indexOf("-F") + 1;
  argv[formatIndex] = `${marker};#{${kind}_id};${identityFormat};${marker}`;
  const commands = [initGeneration(), checkedGeneration([argv])];
  const daemon = lastObservedDaemon(runtime);
  const start = kind === "session" && daemon === undefined;
  if (start) commands.unshift(["start-server"]);
  let receipt: OwnershipReceipt | undefined;
  let receivedReply = false;
  try {
    const lines = await runCommands(
      runtime,
      commands,
      { ...options, daemon },
      start ? undefined : "no-start",
    );
    receivedReply = true;
    receipt = receiptFrom(lines, kind, marker);
    if (receipt === undefined)
      throw new TmuxAcquisitionError({
        cause: new LibTmuxError("creation returned no identity receipt"),
        outcome: "unknown",
      });
  } catch (error) {
    receipt ??= receiptAfterFailure(error, kind, marker);
    if (receivedReply && receipt === undefined && !(error instanceof TmuxAcquisitionError)) {
      throw new TmuxAcquisitionError({ cause: error, outcome: "unknown" });
    }
    return failedAcquisition(runtime, error, receipt);
  }
  return completeOwner(
    server,
    runtime,
    receipt,
    async (bound) => {
      await afterCreate?.(receipt);
      return plan.needsSnapshot === false
        ? plan.resolve(undefined, [receipt.id])
        : plan.resolve(await bound.snapshot(snapshotOptions(options.signal)), [receipt.id]);
    },
    options.signal,
  );
}

/**
 * Create a session and destroy it at scope exit, including its windows and panes.
 * Readback or cancellation after receiving an ID rolls back that ID on its creating daemon.
 *
 * ```ts
 * import { Server, ownSession } from "libtmux";
 * const name = `work-${crypto.randomUUID()}`;
 * await using owned = await ownSession(new Server(), { name });
 * console.log(owned.value.id);
 * ```
 */
export async function ownSession(
  server: Server,
  options: NewSessionOptions = {},
): Promise<Owned<Session>> {
  checkOptions("ownSession", options, NEW_SESSION_OPTIONS);
  return createOwned(server, runtimeForServer(server), "session", planNewSession(options), options);
}

/**
 * Create a window owned until disposal, which destroys all of its links and panes.
 *
 * ```ts
 * import { Server, ownSession, ownWindow } from "libtmux";
 * await using session = await ownSession(new Server());
 * await using window = await ownWindow(session.value, { name: "build" });
 * console.log(window.value.id);
 * ```
 */
export async function ownWindow(
  session: Session,
  options: NewWindowOptions = {},
): Promise<Owned<Window>> {
  checkOptions("ownWindow", options, NEW_WINDOW_OPTIONS);
  return createOwned(
    session.server,
    runtimeForHandle(session),
    "window",
    planNewWindow(session.id, options),
    options,
  );
}

/**
 * Split a pane or window, owning the new pane until disposal.
 *
 * ```ts
 * import { Server, ownSession, ownPane } from "libtmux";
 * await using session = await ownSession(new Server());
 * await using pane = await ownPane(session.value.windows.one());
 * console.log(pane.value.id);
 * ```
 */
export async function ownPane(
  parent: Pane | Window,
  options: SplitOptions = {},
): Promise<Owned<Pane>> {
  checkOptions("ownPane", options, SPLIT_OPTIONS);
  return createOwned(
    parent.server,
    runtimeForHandle(parent),
    "pane",
    planSplitWindow(parent, options),
    options,
  );
}

async function adopt<T>(
  server: Server,
  kind: ResourceKind,
  id: string,
  select: (server: Server) => Promise<T>,
  options: CommandOptions,
): Promise<Owned<T>> {
  cancelled(options.signal);
  if (!new RegExp(`^[${idPrefixes[kind]}][0-9]+$`, "u").test(id)) {
    throw new TypeError(`adoption requires an exact ${kind} ID`);
  }
  const runtime = runtimeForServer(server);
  const marker = `ltx-adopt-${randomUUID()}`;
  const format = `${marker};#{${kind}_id};${identityFormat};${marker}`;
  let receipt: OwnershipReceipt | undefined;
  try {
    const lines = await runCommands(
      runtime,
      [initGeneration(), checkedGeneration([["display-message", "-p", "-t", id, format]])],
      options,
      "no-start",
    );
    receipt = receiptFrom(lines, kind, marker);
  } catch (error) {
    receipt = receiptAfterFailure(error, kind, marker);
    if (receipt !== undefined && receipt.id === id)
      return failedAcquisition(runtime, error, receipt);
    throw error;
  }
  if (receipt === undefined || receipt.id !== id)
    throw new LibTmuxError("adoption returned a different resource identity");
  return completeOwner(server, runtime, receipt, select, options.signal);
}

/**
 * Accept destruction of the current endpoint's exact session ID, including its windows and panes.
 * The ID selects the object at adoption time; passing an old handle's ID does not prove it is
 * still the old object. Use the returned receipt for subsequent cleanup.
 *
 * ```ts
 * import { Server, adoptSession } from "libtmux";
 * const server = new Server();
 * const existing = await server.newSession();
 * await using owned = await adoptSession(server, existing.id);
 * console.log(owned.value.name);
 * ```
 */
export function adoptSession(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Session>> {
  const refused = rejectedOptions("adoptSession", options, COMMAND_OPTIONS);
  if (refused !== undefined) return refused;
  return adopt(
    server,
    "session",
    id,
    async (bound) => (await bound.snapshot(snapshotOptions(options.signal))).sessions.one({ id }),
    options,
  );
}

/**
 * Accept destruction of this endpoint's exact window ID, all links, and all its panes.
 *
 * ```ts
 * import { Server, ownSession, adoptWindow } from "libtmux";
 * await using session = await ownSession(new Server());
 * const existing = await session.value.newWindow({ name: "adopted" });
 * await using window = await adoptWindow(session.value.server, existing.id);
 * console.log(window.value.name);
 * ```
 */
export function adoptWindow(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Window>> {
  const refused = rejectedOptions("adoptWindow", options, COMMAND_OPTIONS);
  if (refused !== undefined) return refused;
  return adopt(
    server,
    "window",
    id,
    async (bound) =>
      (await bound.snapshot(snapshotOptions(options.signal))).windows
        .filter((window) => window.id === id)
        .first() ?? missing(id),
    options,
  );
}

/**
 * Accept destruction of this endpoint's exact pane ID even if it later moves to another window.
 *
 * ```ts
 * import { Server, ownSession, adoptPane } from "libtmux";
 * await using session = await ownSession(new Server());
 * const pane = await session.value.windows.one().split();
 * await using owned = await adoptPane(session.value.server, pane.id);
 * console.log(owned.value.id);
 * ```
 */
export function adoptPane(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Pane>> {
  const refused = rejectedOptions("adoptPane", options, COMMAND_OPTIONS);
  if (refused !== undefined) return refused;
  return adopt(
    server,
    "pane",
    id,
    async (bound) =>
      (await bound.snapshot(snapshotOptions(options.signal))).panes
        .filter((pane) => pane.id === id)
        .first() ?? missing(id),
    options,
  );
}

function missing(id: string): never {
  throw new NoMatchError({ message: `owned resource ${id} disappeared during acquisition` });
}

/**
 * Run a body and dispose on return or throw. A combined failure raises AggregateError with the
 * body first and cleanup second. This block idiom also works without native await-using syntax.
 *
 * ```ts
 * import { Server, ownSession, withOwned } from "libtmux";
 * const owner = await ownSession(new Server());
 * await withOwned(owner, async (session) => console.log(session.id));
 * ```
 */
export async function withOwned<T, R>(owned: Owned<T>, body: (value: T) => Promise<R>): Promise<R> {
  let result: R;
  try {
    result = await body(owned.value);
  } catch (bodyError) {
    try {
      await owned.dispose();
    } catch (cleanupError) {
      throw new AggregateError([bodyError, cleanupError], "body and owned cleanup failed", {
        cause: cleanupError,
      });
    }
    throw bodyError;
  }
  await owned.dispose();
  return result;
}

/** A reused object carries no owner. Only a confirmed creation grants cleanup responsibility. */
export type FindOrCreateResult<T> =
  | { readonly created: true; readonly value: T; readonly owner: Owned<T> }
  | { readonly created: false; readonly value: T };

function created<T>(owner: Owned<T>): FindOrCreateResult<T> {
  return Object.freeze({ created: true, value: owner.value, owner });
}
function reused<T>(value: T): FindOrCreateResult<T> {
  return Object.freeze({ created: false, value });
}

const queues = new WeakMap<object, Promise<void>>();
async function serialized<T>(
  parent: object,
  signal: AbortLike | undefined,
  body: () => Promise<T>,
): Promise<T> {
  cancelled(signal);
  const before = queues.get(parent) ?? Promise.resolve();
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  // A cancelled waiter settles immediately, but its place still follows its predecessor.
  // Otherwise a third caller could overtake the request that is currently running.
  const after = before.then(() => done);
  queues.set(parent, after);
  void after.then(() => {
    if (queues.get(parent) === after) queues.delete(parent);
  });
  try {
    await waitForTurn(before, signal);
    cancelled(signal);
    return await body();
  } finally {
    finish();
  }
}

function oneOrNone<T>(values: readonly T[], description: string): T | undefined {
  if (values.length > 1)
    throw new MultipleMatchesError({ count: values.length, message: `ambiguous ${description}` });
  return values[0];
}

/**
 * Match one exact session name, creating that name when absent. Calls sharing this Server
 * serialize; another client can win tmux's native duplicate-name check, which remains an error.
 *
 * ```ts
 * import { Server, findOrCreateSession } from "libtmux";
 * const name = `work-${crypto.randomUUID()}`;
 * const result = await findOrCreateSession(new Server(), name);
 * if (result.created) {
 *   await using owner = result.owner;
 *   console.log(true, owner.value.id);
 * } else console.log(false, result.value.id);
 * ```
 */
export async function findOrCreateSession(
  server: Server,
  name: string,
  options: Omit<NewSessionOptions, "name"> = {},
): Promise<FindOrCreateResult<Session>> {
  checkOptions("findOrCreateSession", options, UNNAMED_SESSION_OPTIONS);
  checkStringArg("findOrCreateSession", "name", name);
  const plan = planNewSession({ ...options, name });
  return serialized(server, options.signal, async () => {
    let snapshot: ServerSnapshot | undefined;
    try {
      snapshot = await server.snapshot(snapshotOptions(options.signal));
    } catch (error) {
      if (!isColdEndpoint(error)) throw error;
    }
    const existing = oneOrNone(
      snapshot?.sessions.filter((session) => session.name === name).toArray() ?? [],
      `session name ${name}`,
    );
    if (existing !== undefined) {
      cancelled(options.signal);
      return reused(existing);
    }
    return created(await createOwned(server, runtimeForServer(server), "session", plan, options));
  });
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * Match a window's exact name within this session. Duplicate names raise MultipleMatchesError.
 * Calls sharing this Session object serialize; other handles and external clients can race.
 *
 * ```ts
 * import { Server, ownSession, findOrCreateWindow } from "libtmux";
 * await using session = await ownSession(new Server());
 * const result = await findOrCreateWindow(session.value, "build");
 * if (result.created) {
 *   await using owner = result.owner;
 *   console.log(true, owner.value.id);
 * } else console.log(false, result.value.id);
 * ```
 */
export async function findOrCreateWindow(
  session: Session,
  name: string,
  options: DistributiveOmit<NewWindowOptions, "name"> = {},
): Promise<FindOrCreateResult<Window>> {
  checkOptions("findOrCreateWindow", options, UNNAMED_WINDOW_OPTIONS);
  checkStringArg("findOrCreateWindow", "name", name);
  const plan = planNewWindow(session.id, { ...options, name });
  return serialized(session, options.signal, async () => {
    const runtime = runtimeForHandle(session);
    const current = await refreshedHandle(session, runtime, options.signal);
    cancelled(options.signal);
    const existing = oneOrNone(
      current.windows.filter((window) => window.name === name).toArray(),
      `window name ${name}`,
    );
    if (existing !== undefined) {
      cancelled(options.signal);
      return reused(existing);
    }
    return created(await createOwned(session.server, runtime, "window", plan, options));
  });
}

/** A nonempty application value in a pane user option, scoped to the selected window. */
export interface PaneIdentity {
  readonly option: string;
  readonly value: string;
}

/**
 * Match a pane user-option value inside this window. Creation writes that identity before
 * returning; write/readback failures roll back the known pane. Duplicate matches raise
 * MultipleMatchesError. Calls sharing this Window object serialize, but another client can
 * observe the pane before its identity write or create a duplicate concurrently.
 *
 * ```ts
 * import { Server, ownSession, findOrCreatePane } from "libtmux";
 * await using session = await ownSession(new Server());
 * const result = await findOrCreatePane(session.value.windows.one(), {
 *   option: "@app_role",
 *   value: "worker",
 * });
 * if (result.created) {
 *   await using owner = result.owner;
 *   console.log(true, owner.value.id);
 * } else console.log(false, result.value.id);
 * ```
 */
export async function findOrCreatePane(
  window: Window,
  identity: PaneIdentity,
  options: SplitOptions = {},
): Promise<FindOrCreateResult<Pane>> {
  checkOptions("findOrCreatePane", options, SPLIT_OPTIONS);
  const { option, value } = identity;
  if (
    !/^@[A-Za-z0-9_]+$/u.test(option) ||
    option === generationOption ||
    value === "" ||
    value.includes("\0")
  )
    throw new TypeError(
      "pane identity requires a non-reserved user option and a nonempty value without NUL",
    );
  const plan = planSplitWindow(window, options);
  return serialized(window, options.signal, async () => {
    const runtime = runtimeForHandle(window);
    const current = await refreshedHandle(window, runtime, options.signal);
    cancelled(options.signal);
    const panes = current.panes.toArray();
    const values = await showPaneUserOption(
      runtime,
      panes.map((pane) => pane.id),
      option,
      originGraphForHandle(current).capture,
      options,
    );
    const matches = panes.filter((pane) => values.get(pane.id) === value);
    const existing = oneOrNone(matches, `pane identity ${option}=${value}`);
    if (existing !== undefined) {
      cancelled(options.signal);
      return reused(existing);
    }
    const owner = await createOwned(
      window.server,
      runtime,
      "pane",
      plan,
      options,
      async (receipt) => {
        await runCommands(
          runtime,
          [["set-option", "-p", "-t", receipt.id, option, value]],
          { ...options, daemon: receipt.daemon },
          "no-start",
        );
      },
    );
    return created(owner);
  });
}
