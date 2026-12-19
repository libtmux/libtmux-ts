import { types as nodeTypes } from "node:util";
import type { DeliveryStatus } from "./common.js";
import type { PaneCaptureObservation } from "./types.js";

/**
 * The criteria a lookup was given, carried on the error it raised.
 *
 * Kept as the caller wrote it rather than as a formatted sentence, so a
 * caller that built the criteria from a form or a config file can point at
 * the field that was wrong. The message renders it; this is the source.
 */
export type Query = Readonly<Record<string, unknown>>;

/** What any of these errors accepts: the cause, and the tmux command that ran. */
interface ExceptionOptions {
  readonly cause?: unknown;
  readonly subcommand?: string;
}

/** The criteria that found nothing, and an optional message replacing the built one. */
interface ObjectNotFoundOptions extends ExceptionOptions {
  readonly message?: string;
  readonly query?: Query;
}

/** The criteria that matched too much, with how many it matched when known. */
interface MultipleObjectsErrorOptions extends ObjectNotFoundOptions {
  readonly count?: number;
}

const maximumQueryFormatDepth = 256;
const maximumQueryDepthValue = JSON.stringify("[query value exceeds maximum depth]");

function sortedDataEntries(value: object): readonly (readonly [string, unknown])[] | null {
  try {
    if (nodeTypes.isProxy(value) || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value) as object | null;
    if (prototype !== Object.prototype && prototype !== null) return null;
    const entries: Array<readonly [string, unknown]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        return null;
      }
      entries.push([key, descriptor.value]);
    }
    return entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  } catch {
    return null;
  }
}

function dataArrayValues(value: object): readonly unknown[] | null {
  try {
    if (nodeTypes.isProxy(value) || !Array.isArray(value)) return null;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    if (
      Object.getPrototypeOf(value) !== Array.prototype ||
      lengthDescriptor === undefined ||
      !("value" in lengthDescriptor) ||
      lengthDescriptor.enumerable ||
      typeof lengthDescriptor.value !== "number" ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0 ||
      Reflect.ownKeys(value).length !== lengthDescriptor.value + 1
    ) {
      return null;
    }
    const values: unknown[] = [];
    for (let index = 0; index < lengthDescriptor.value; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        return null;
      }
      values.push(descriptor.value);
    }
    return values;
  } catch {
    return null;
  }
}

function formatDataValue(value: unknown, active: Set<object>, depth = 0): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return "null";
  }
  if (depth >= maximumQueryFormatDepth) return maximumQueryDepthValue;
  if (active.has(value)) return JSON.stringify("[circular query value]");
  active.add(value);
  try {
    const array = dataArrayValues(value);
    if (array !== null) {
      return `[${array.map((entry) => formatDataValue(entry, active, depth + 1)).join(",")}]`;
    }
    const entries = sortedDataEntries(value);
    if (entries === null) return JSON.stringify("[invalid query value]");
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${formatDataValue(entry, active, depth + 1)}`)
      .join(",")}}`;
  } finally {
    active.delete(value);
  }
}

function formatQuery(query: Query): string {
  const entries = sortedDataEntries(query);
  if (entries === null) return "";
  return entries
    .map(([key, value]) =>
      typeof value === "string"
        ? `${key}='${value}'`
        : `${key}=${formatDataValue(value, new Set())}`,
    )
    .join(", ");
}

/** What the tmux client established about the server during a failed invocation. */
export type TmuxEndpointFailure = "absent" | "exited" | "unreachable";

/**
 * What a failed `tmux` invocation reported, before it is turned into a message.
 *
 * `args` excludes the connection flags this library adds, so it reads as the
 * command a user would have typed.
 */
export interface TmuxCommandFailureOptions extends ExceptionOptions {
  /** The full argument vector, without the connection flags. */
  readonly args: readonly string[];
  readonly endpointFailure?: TmuxEndpointFailure;
  readonly exitCode: number;
  /** The signal reported by the engine, if the process was interrupted. */
  readonly signal?: string | null;
  readonly stderr: readonly string[];
  /** Whatever the command printed before it failed. */
  readonly stdout?: readonly string[];
  /** The `-t` target the command addressed, when it had one. */
  readonly target?: string | undefined;
}

/**
 * Every value {@link LibTmuxError.code} can hold.
 *
 * A union rather than `string` so a comparison against a name this package
 * does not have is a type error rather than a branch that never runs.
 *
 * Each class declares this type rather than its own literal because the
 * hierarchy is three deep in places — `NoMatchError` extends
 * `ObjectNotFoundError` — and a literal on the parent makes the child's
 * declaration an illegal override. `instanceof` is the narrowing tool; this
 * is the one that survives a bundler and a serialization round trip.
 */
export type LibTmuxErrorCode =
  | "FormatProtocolError"
  | "LibTmuxError"
  | "MultipleMatchesError"
  | "MultipleObjectsError"
  | "NoMatchError"
  | "ObjectNotFoundError"
  | "PaneCaptureWaitError"
  | "QueryValidationError"
  | "OutputLostError"
  | "ProgramStartError"
  | "ServerNotLocalError"
  | "StreamLimitError"
  | "TmuxAcquisitionError"
  | "TmuxBatchError"
  | "TmuxCommandError"
  | "TmuxObjectNotFoundError"
  | "TmuxServerRestartedError"
  | "TmuxTransportError"
  | "UnsupportedCellCaptureError"
  | "VersionTooLowError"
  | "WaitTimeoutError";

/**
 * The base of every error this library raises.
 *
 * Catching this catches all of them, including the ones a future version
 * adds. `subcommand` names the tmux command that was running, and replaces
 * the class name in `toString()` when it is known — an error reading
 * `list-panes: …` says more than one reading `LibTmuxError: …`.
 */
export class LibTmuxError extends Error {
  /**
   * This class's identifier, declared once per class and written to both
   * {@link code} and `name` on every instance.
   *
   * It is a literal rather than `new.target.name` because a constructor's
   * `name` is its identifier, and a bundler that minifies identifiers renames
   * it: under `--minify`, `new WaitTimeoutError().name` read `"m"`. Anything a
   * consumer branches on has to survive their build, so every subclass
   * declares this and a gate holds each one to its own.
   */
  static readonly code: LibTmuxErrorCode = "LibTmuxError";

  /**
   * Which error this is, as a string that outlives minification, bundling and
   * a serialization round trip — the check to write when `instanceof` cannot
   * reach, across a worker boundary or two copies of the package.
   */
  readonly code: LibTmuxErrorCode;
  readonly subcommand: string | undefined;

  constructor(message = "", options: ExceptionOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    const declared = (new.target as typeof LibTmuxError).code;
    this.name = declared;
    this.code = declared;
    this.subcommand = options.subcommand;
  }

  override toString(): string {
    return this.subcommand === undefined
      ? `${this.name}: ${this.message}`
      : `${this.subcommand}: ${this.message}`;
  }
}

type BatchPhase = "command" | "snapshot" | "resolve";

/**
 * A batch stopped during its commands, its final snapshot, or result resolution.
 *
 * The count belongs to this invocation even when another batch throws the same
 * cause. The cause can be any JavaScript value.
 */
export class TmuxBatchError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "TmuxBatchError";

  /** The failure this batch encountered, kept by reference. */
  declare readonly cause: unknown;
  /** How many commands replied successfully before the failure. */
  readonly applied: number;
  /** The phase that failed. */
  readonly phase: BatchPhase;

  constructor(phase: BatchPhase, applied: number, cause: unknown) {
    const message: unknown = nodeTypes.isNativeError(cause)
      ? Object.getOwnPropertyDescriptor(cause, "message")?.value
      : cause;
    super(typeof message === "string" ? message : `batch failed during ${phase}`, {
      subcommand: "batch",
    });
    Object.defineProperty(this, "cause", { value: cause });
    this.applied = applied;
    this.phase = phase;
    Object.freeze(this);
  }
}

/** What went wrong between this process and tmux, as opposed to inside tmux. */
export type TmuxTransportErrorKind =
  | "cancelled"
  | "contract"
  | "pipe"
  | "protocol"
  | "spawn"
  | "timeout";

/**
 * A command did not complete, and this is how far it got.
 *
 * The reason this is on the error rather than inferred from it: after a
 * timeout, "did tmux run this?" has no default answer, and retrying a mutation
 * that already applied is how one `kill-session` becomes two. `not_started` is
 * the only status a caller may retry blindly.
 */
export class TmuxTransportError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "TmuxTransportError";

  readonly #stderr: Uint8Array;
  readonly #stdout: Uint8Array;
  /** How far the command got before this failure. */
  readonly delivery: DeliveryStatus;
  /**
   * What a failed connection established about the socket.
   *
   * `"absent"` means no server was listening. A server that exited during
   * the request reports `"exited"`. With `"unreachable"` the server's state
   * is unknown. Other transport errors leave this field undefined.
   */
  readonly endpointFailure: TmuxEndpointFailure | undefined;
  /** Which part of reaching tmux failed. */
  readonly kind: TmuxTransportErrorKind;
  /**
   * The signal that ended the process, when one did.
   *
   * A plain string rather than Node's `NodeJS.Signals`: these declarations are
   * gated to compile with no ambient Node types, and a consumer compares this
   * against `"SIGKILL"` either way.
   */
  readonly signal: string | null | undefined;

  constructor(message: string, options: TmuxTransportErrorOptions) {
    super(message, {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
      ...(options.subcommand === undefined ? {} : { subcommand: options.subcommand }),
    });
    this.delivery = options.delivery;
    this.endpointFailure = options.endpointFailure;
    this.kind = options.kind;
    this.signal = options.signal;
    this.#stderr = new Uint8Array(options.stderr ?? []);
    this.#stdout = new Uint8Array(options.stdout ?? []);
  }

  /** Whatever tmux wrote to stderr before the failure, copied. */
  get stderr(): Uint8Array {
    return new Uint8Array(this.#stderr);
  }

  /** Whatever tmux wrote to stdout before the failure, copied. */
  get stdout(): Uint8Array {
    return new Uint8Array(this.#stdout);
  }
}

/**
 * What the transport observed when a command did not come back.
 *
 * `delivery` says how far the command got, which is the part a caller needs
 * to decide whether retrying is safe.
 */
export interface TmuxTransportErrorOptions extends ExceptionOptions {
  readonly delivery: DeliveryStatus;
  readonly endpointFailure?: TmuxEndpointFailure;
  readonly kind: TmuxTransportErrorKind;
  readonly signal?: string | null;
  readonly stderr?: Uint8Array;
  readonly stdout?: Uint8Array;
}

/**
 * A lookup that required one object found none.
 *
 * The criteria are on {@link ObjectNotFoundError.query} as they were written,
 * and rendered into the message. Raised by the strict lookups; the lenient
 * ones return `undefined` instead.
 */
export class ObjectNotFoundError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "ObjectNotFoundError";

  readonly query: Query | undefined;

  constructor(options: ObjectNotFoundOptions = {}) {
    const formattedQuery = options.query === undefined ? "" : formatQuery(options.query);
    const message =
      options.message ??
      (formattedQuery === "" ? "No objects found" : `No objects found: ${formattedQuery}`);
    super(message, options);
    this.query = options.query;
  }
}

/**
 * A lookup that required one object found several.
 *
 * `count` is how many, when the lookup counted them. Distinct from
 * {@link ObjectNotFoundError} because the two want opposite fixes: this one
 * needs narrower criteria, that one needs wider.
 */
export class MultipleObjectsError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "MultipleObjectsError";

  readonly count: number | undefined;
  readonly query: Query | undefined;

  constructor(options: MultipleObjectsErrorOptions = {}) {
    const parts = ["Multiple objects returned"];
    if (options.count !== undefined) parts.push(`(${options.count})`);
    const formattedQuery = options.query === undefined ? "" : formatQuery(options.query);
    const message =
      options.message ?? `${parts.join(" ")}${formattedQuery === "" ? "" : `: ${formattedQuery}`}`;
    super(message, options);
    this.count = options.count;
    this.query = options.query;
  }
}

/**
 * A tmux object named by id was not in the list tmux returned.
 *
 * Its message names the listing command that was run, or is the `message`
 * given for an object no listing names.
 */
export class TmuxObjectNotFoundError extends ObjectNotFoundError {
  static override readonly code: LibTmuxErrorCode = "TmuxObjectNotFoundError";

  constructor(
    options: {
      readonly list_cmd?: string;
      readonly list_extra_args?: readonly string[];
      /** Replaces the message built from the listing, for an object no listing names. */
      readonly message?: string;
      readonly obj_id?: string;
      readonly obj_key?: string;
    } = {},
  ) {
    const { list_cmd, list_extra_args, obj_id, obj_key } = options;
    super({
      message:
        options.message ??
        (list_cmd === undefined ||
        list_extra_args === undefined ||
        obj_id === undefined ||
        obj_key === undefined
          ? "Could not find object"
          : `Could not find ${obj_key}=${obj_id} for ${list_cmd} (${list_extra_args.map((value) => `'${value}'`).join(", ")})`),
    });
  }
}

/**
 * A tmux too old for the operation, or a version libtmux does not recognize.
 *
 * It can be constructed bare, and then carries no message. This package
 * constructs it with its parts, so a caller filtering on a field their tmux
 * predates is told which field, which release has it, and which release
 * answered — rather than being handed an empty result that reads as "no object
 * has this".
 *
 * A version check that prevents the operation from starting reports
 * `delivery` of `not_started`. A program may already have run when a
 * later check fails. Read `delivery` before retrying and `remedy` for
 * the tmux version needed to start or restart the server.
 */
export class VersionTooLowError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "VersionTooLowError";

  /** The criteria key the caller wrote, when this came from a query. */
  readonly criteriaName?: string;
  /** The version reported by the daemon, executable or caller. */
  readonly serverVersion?: string;
  /** The first supported tmux release for the operation or field. */
  readonly since?: string;
  /** `not_started` when tmux was refused before the operation could run. */
  readonly delivery?: DeliveryStatus;
  /** What to do about it, when the refusal has a fix the caller controls. */
  readonly remedy?: string;
  /** What was refused, without the remedy: the message up to where `remedy` begins. */
  readonly reason: string;
  /**
   * `false` when the version report names no release libtmux can place, such
   * as `master`, rather than one below the minimum.
   */
  readonly recognized: boolean;

  constructor(options?: {
    readonly criteriaName: string;
    readonly delivery?: DeliveryStatus;
    /** `false` when `serverVersion` is a report libtmux cannot place, such as `master`. */
    readonly recognized?: boolean;
    readonly remedy?: string;
    readonly serverVersion: string;
    readonly since: string;
  }) {
    const reason =
      options === undefined
        ? ""
        : options.recognized === false
          ? `${options.criteriaName} needs tmux ${options.since} or newer. The reported version "${options.serverVersion}" is unrecognized`
          : `${options.criteriaName} needs tmux ${options.since} or newer. The reported version is ${options.serverVersion}`;
    super(options?.remedy === undefined ? reason : `${reason}. ${options.remedy}`);
    this.reason = reason;
    this.recognized = options?.recognized !== false;
    if (options === undefined) return;
    this.criteriaName = options.criteriaName;
    this.serverVersion = options.serverVersion;
    this.since = options.since;
    if (options.delivery !== undefined) this.delivery = options.delivery;
    if (options.remedy !== undefined) this.remedy = options.remedy;
  }
}

/**
 * A wait reached its deadline with the condition still unmet.
 *
 * Says nothing about the condition — it may have become true immediately
 * after. A caller that needs to know must read the state again.
 */
export class WaitTimeoutError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "WaitTimeoutError";
}

/** A failed pane capture wait, with its original cause and latest sample. */
export class PaneCaptureWaitError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "PaneCaptureWaitError";

  readonly lastObservation: PaneCaptureObservation | undefined;

  constructor(message: string, cause: unknown, lastObservation?: PaneCaptureObservation) {
    super(message, { cause });
    this.lastObservation = lastObservation;
  }
}

/** Cell capture requires a qualified native export and its bounded local transport. */
export class UnsupportedCellCaptureError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "UnsupportedCellCaptureError";
}

/**
 * A program's stream copy reached `maxStreamBytes` and stopped. Everything up
 * to the limit was yielded first; the program runs on, uncopied.
 */
export class StreamLimitError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "StreamLimitError";
}

/**
 * A program's output copy ended early or a pane text match lost continuity.
 * For a program, the stream yields all received output before raising.
 */
export class OutputLostError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "OutputLostError";
}

/** Why a program never ran. */
export type ProgramStartFailure = "not-found" | "not-executable" | "start-directory";

/**
 * A program never ran: `argv[0]` was not found on its `PATH` or is not an
 * executable file, or its `startDirectory` could not be entered. `exitCode`
 * is the status a shell reports for the same failure, 127 or 126.
 */
export class ProgramStartError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "ProgramStartError";
  readonly reason: ProgramStartFailure;
  readonly exitCode: 126 | 127;

  constructor(message: string, reason: ProgramStartFailure) {
    super(message);
    this.reason = reason;
    this.exitCode = reason === "not-found" ? 127 : 126;
  }
}

/**
 * An option needs a tmux server that shares this process's temporary
 * directory, and a file its shell wrote there never arrived: the server is on
 * another machine, in a container, or under another user. The program was not
 * started, and its pane was removed.
 */
export class ServerNotLocalError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "ServerNotLocalError";
}

/** A selection that required exactly one match found none. */
export class NoMatchError extends ObjectNotFoundError {
  static override readonly code: LibTmuxErrorCode = "NoMatchError";
}
/** A selection that required exactly one match found several. */
export class MultipleMatchesError extends MultipleObjectsError {
  static override readonly code: LibTmuxErrorCode = "MultipleMatchesError";
}

/** @deprecated Use {@link QueryValidationReason}. Exported in 0.1.x; no removal is scheduled. */
export type QueryValidationErrorCode = QueryValidationReason;

/**
 * Which half of a lookup was malformed: the id, or the criteria around it.
 */
export type QueryValidationReason = "invalid-id" | "invalid-query";

/**
 * Criteria that could not be evaluated, rejected before any command ran.
 *
 * This is a caller mistake rather than a tmux one, so nothing was sent and
 * nothing needs undoing. {@link QueryValidationError.reason} separates a bad id
 * from bad criteria, and the path locates the field.
 */
export class QueryValidationError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "QueryValidationError";

  readonly reason: QueryValidationReason;
  /**
   * Where in the criteria the problem is, as keys and array indices.
   *
   * `["windows", "some", "name", "startsWith"]` reads as
   * `windows.some.name.startsWith`, which is what the message renders. Kept
   * apart from the message so a caller that built the criteria from somewhere
   * else — a form, a config file, an MCP client — can point at the right field
   * rather than parse a sentence. Empty when the criteria themselves are not an
   * object at all.
   */
  readonly path: readonly (string | number)[];

  constructor({
    cause,
    reason,
    message,
    path = [],
  }: {
    readonly cause?: unknown;
    readonly reason: QueryValidationReason;
    readonly message: string;
    readonly path?: readonly (string | number)[];
  }) {
    super(message, { cause });
    this.reason = reason;
    this.path = Object.freeze([...path]);
  }
}

/**
 * A handle outlived the daemon that issued its id.
 *
 * tmux numbers a restarted daemon's objects from the start, so `%1` from before
 * the restart names a pane that exists and belongs to somebody else. Raised
 * from two places for one reason: the local check, when an acquisition has
 * already seen the new daemon, and tmux itself, when it has not — the command
 * carries a condition on the daemon's pid and start time and takes a branch
 * that refuses instead of running.
 *
 * A refusal before a command runs has `delivery: "not_started"`. When a
 * direct creation (`Server.newSession`, `Session.newWindow`, `Window.split`,
 * `Pane.split`) or a batch replies and its resolving snapshot comes from a
 * replacement daemon, this error has `delivery: "replied"` (wrapped in
 * {@link TmuxBatchError} for batches).
 *
 * A program launch can reach tmux just before a restart. If the new daemon
 * refuses the start acknowledgment, `delivery` is `"indeterminate"`. The
 * program may already have run. A restart detected after acknowledgment
 * gives `"replied"`.
 *
 * ```ts
 * try {
 *   await pane.kill();
 * } catch (error) {
 *   if (error instanceof TmuxServerRestartedError) {
 *     // Read the server again; this pane's id belongs to another daemon now.
 *   }
 * }
 * ```
 */
export class TmuxServerRestartedError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "TmuxServerRestartedError";

  /** How far the command got before the restart was detected. */
  readonly delivery: DeliveryStatus;

  constructor(
    message: string,
    options: ExceptionOptions & {
      readonly delivery?: "not_started" | "indeterminate" | "replied";
    } = {},
  ) {
    super(message, options);
    this.delivery = options.delivery ?? "not_started";
  }
}

/**
 * A tmux command that exited non-zero.
 *
 * The parts are fields rather than a formatted sentence so callers can branch
 * on them. Matching a message substring is the failure mode this replaces: it
 * breaks silently when tmux rewords, and it cannot distinguish "already in the
 * requested state" from a genuine error.
 */
export class TmuxCommandError extends LibTmuxError {
  static override readonly code: LibTmuxErrorCode = "TmuxCommandError";

  readonly args: readonly string[];
  /** A connection failure established before adapting the command's output. */
  readonly endpointFailure: TmuxEndpointFailure | undefined;
  readonly exitCode: number;
  /** The signal that interrupted the command, or null for an ordinary exit. */
  readonly signal: string | null;
  readonly stderr: readonly string[];
  /**
   * Whatever the command printed before it failed.
   *
   * tmux writes as it goes, so a command that fails part-way has usually said
   * something first. Dropping it loses the only record of how far it got.
   */
  readonly stdout: readonly string[];
  readonly target: string | undefined;

  constructor(options: TmuxCommandFailureOptions) {
    const subcommand = options.args[0] ?? "tmux";
    super(`${subcommand} failed: ${options.stderr.join("; ")}`, {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
      subcommand,
    });
    this.args = Object.freeze([...options.args]);
    this.endpointFailure = options.endpointFailure;
    this.exitCode = options.exitCode;
    this.signal = options.signal ?? null;
    this.stderr = Object.freeze([...options.stderr]);
    this.stdout = Object.freeze([...(options.stdout ?? [])]);
    this.target = options.target;
  }

  /** Whether tmux's own message contains a phrase, without message parsing at call sites. */
  stderrIncludes(phrase: string): boolean {
    return this.stderr.some((line) => line.includes(phrase));
  }
}

/**
 * Narrow a command or transport error to a known failure to reach the server.
 *
 * An empty socket permits a first session. An exit during a command or an
 * inaccessible socket cannot establish whether that command ran.
 *
 * ```ts
 * import { isTmuxEndpointError } from "libtmux";
 * try {
 *   await server.snapshot();
 * } catch (error) {
 *   if (!isTmuxEndpointError(error)) throw error;
 *   console.log(error.endpointFailure, error.message);
 * }
 * ```
 */
export function isTmuxEndpointError(error: unknown): error is (
  | TmuxTransportError
  | TmuxCommandError
) & {
  readonly endpointFailure: TmuxEndpointFailure;
} {
  return (
    (error instanceof TmuxTransportError || error instanceof TmuxCommandError) &&
    error.endpointFailure !== undefined
  );
}

/**
 * Check whether tmux reported an empty socket or an exit during the command.
 *
 * A timeout or an inaccessible socket leaves the server's state unknown.
 * Check `error.endpointFailure === "absent"` if only an empty socket
 * permits the next operation.
 *
 * ```ts
 * import { isServerGone } from "libtmux";
 * try {
 *   await server.snapshot();
 * } catch (error) {
 *   if (!isServerGone(error)) throw error;
 *   console.log("The server stopped");
 * }
 * ```
 */
export function isServerGone(error: unknown): boolean {
  return (
    isTmuxEndpointError(error) &&
    (error.endpointFailure === "absent" || error.endpointFailure === "exited")
  );
}

/** @deprecated Use {@link LibTmuxError}. Exported in 0.1.x; no removal is scheduled. */
export { LibTmuxError as LibTmuxException };
/** @deprecated Use {@link ObjectNotFoundError}. Exported in 0.1.x; no removal is scheduled. */
export { ObjectNotFoundError as ObjectDoesNotExist };
/** @deprecated Use {@link MultipleObjectsError}. Exported in 0.1.x; no removal is scheduled. */
export { MultipleObjectsError as MultipleObjectsReturned };
/** @deprecated Use {@link TmuxObjectNotFoundError}. Exported in 0.1.x; no removal is scheduled. */
export { TmuxObjectNotFoundError as TmuxObjectDoesNotExist };
/** @deprecated Use {@link VersionTooLowError}. Exported in 0.1.x; no removal is scheduled. */
export { VersionTooLowError as VersionTooLow };
/** @deprecated Use {@link WaitTimeoutError}. Exported in 0.1.x; no removal is scheduled. */
export { WaitTimeoutError as WaitTimeout };
/** @deprecated Use {@link TmuxServerRestartedError}. Exported in 0.1.x; no removal is scheduled. */
export { TmuxServerRestartedError as TmuxServerRestarted };
