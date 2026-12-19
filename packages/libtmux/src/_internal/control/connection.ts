import { spawn } from "node:child_process";
import type { PaneId } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import { LibTmuxError, VersionTooLowError } from "../../errors.js";
import type {
  AbortLike,
  ConnectionOptions,
  FormatSubscription,
  TmuxEventStream,
  TmuxPaneFlowEvent,
  WatchOptions,
} from "../../types.js";
import { assertSubscriptionFormat, assertSubscriptionName } from "../operations/names.js";
import { connectionArguments } from "../operations/request.js";
import type { TmuxConnection } from "../runtime/connection.js";
import { isSessionId } from "../runtime/ids.js";
import { MAX_TIMER_DELAY_MS, timerDelay } from "../timing.js";
import type { CommandTransport } from "../transport/types.js";
import { TmuxTransportError } from "../transport/types.js";
import { BlockTracker } from "./blocks.js";
import { ControlChildLifecycle, type ControlChild } from "./child.js";
import { completeUtf8Length, decodeOutputPayload, parseControlLine } from "./events.js";
import { LineFramer, MAX_CARRY_BYTES } from "./framing.js";
import {
  createEventStream,
  DEFAULT_BUFFER_SIZE,
  DEFAULT_OUTPUT_BYTES,
  type EventSink,
} from "./stream.js";

/**
 * Bounds on what one connection may hold in memory.
 *
 * A control line has to be whole before it can be classified. This ceiling
 * keeps a peer that never sends LF from growing the carry without bound.
 */
const MAX_CONTROL_LINE_BYTES = 64 * 1024 * 1024;

/** The `what` field of `refresh-client -B`; anything unrecognised is session scope. */
function subscriptionScope(scope: FormatSubscription["scope"]): string {
  if (scope === undefined) return "";
  if (scope === "all-panes") return "%*";
  if (scope === "all-windows") return "@*";
  return scope;
}

function checkedSubscription(subscription: FormatSubscription): FormatSubscription {
  const name = assertSubscriptionName(subscription.name);
  assertSubscriptionFormat(subscription.format);
  return Object.freeze({
    format: subscription.format,
    name,
    ...(subscription.scope === undefined ? {} : { scope: subscription.scope }),
  });
}

function sameSubscription(
  left: FormatSubscription | undefined,
  right: FormatSubscription | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.name === right.name &&
      left.format === right.format &&
      left.scope === right.scope)
  );
}

const MAX_DIAGNOSTIC_BYTES = 64 * 1024;
/** Kept only to explain an exit, so the tail is what matters. */
const MAX_STDERR_BYTES = 64 * 1024;
/** How long a closing process is given to leave before it is killed outright. */
const TERMINATION_GRACE_MS = 2_000;

/**
 * Say a broken pipe in this package's terms.
 *
 * Node reports stream failures as its own `Error`, outside this package's
 * exception hierarchy. Translate them before they reach subscribers.
 */
export function transportFailure(failure: Error): TmuxTransportError {
  if (failure instanceof TmuxTransportError) return failure;
  const code = (failure as { readonly code?: string }).code;
  return new TmuxTransportError(
    `tmux control connection broke${code === undefined ? "" : ` (${code})`}`,
    { cause: failure, delivery: "indeterminate", kind: "pipe" },
  );
}

interface ControlConnectionOptions extends ConnectionOptions {
  readonly pauseAfterSeconds?: number;
  readonly subscriptions?: readonly FormatSubscription[];
}

type ControlChildSpawner = () => ControlChild;

interface PendingAttachment {
  readonly kind: "pending";
  promise?: Promise<void>;
  settle?: { readonly reject: (error: Error) => void; readonly resolve: () => void };
}

type AttachmentState =
  | PendingAttachment
  | { readonly kind: "attached" }
  | { readonly error: Error; readonly kind: "failed" };

/** One successfully attached control client generation. */
export interface ControlObserverBinding {
  readonly clientPid: number;
  /** The daemon whose version was checked just before this client attached, which spawned commands are fenced to. */
  readonly daemon?: DaemonGuard;
}

/**
 * One `tmux -C` process carrying notifications and daemon-lifetime evidence.
 * Commands use process boundaries because control mode cannot frame arbitrary
 * alias-expanded or waiting command output truthfully.
 */
// A session id addresses exactly one session. A name is anchored, because tmux
// matches a bare -t name as a prefix and would attach to another session that
// merely starts with it.
function attachTarget(target: string): string {
  return isSessionId(target) ? target : `=${target}`;
}

export class ControlConnection {
  readonly #children: ControlChildLifecycle;
  /** The child whose attach sequence has already run. */
  #configured: ControlChild | undefined;
  readonly #argv: readonly string[];
  readonly #commandPrefix: readonly string[];
  readonly #executable: string;
  readonly #environment: Readonly<Record<string, string | undefined>>;
  readonly #reconnect: { readonly attempts: number; readonly delayMs?: number } | undefined;
  #attempt = 0;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether the process is gone and a replacement is on its way.
   *
   * Writing to the old process during this window goes nowhere: the pipe
   * accepts the bytes and no reply ever comes, so the command waits out its
   * deadline, or forever if it has none.
   */
  #reopening = false;
  readonly #streamEndsConnection: boolean;
  readonly #sinks = new Set<EventSink>();
  readonly #bufferSize: number;
  readonly #outputBytes: boolean;
  readonly #maxOutputBytes: number;
  readonly #framer: LineFramer;
  /**
   * The tail of a character split across two `%output` notifications, per pane.
   *
   * An entry only exists between the halves of one character, so the map holds
   * at most one short remainder per pane that is mid-sequence, and the entry is
   * dropped as soon as the continuation arrives.
   */
  readonly #partial = new Map<string, Uint8Array>();
  readonly #blocks = new BlockTracker();
  #diagnostic: string[] = [];
  #diagnosticBytes = 0;
  #reason: string | undefined;
  /** Initial retries share an attachment; each post-attach reconnect creates a new one. */
  #attachment: AttachmentState = { kind: "pending" };
  #outputEpoch = 1;
  #outputSequence = 0;
  #closed = false;
  #closePromise: Promise<void> | undefined;
  readonly #lifetimeAbort = new AbortController();
  #terminalError: Error | undefined;
  #onAbort: (() => void) | undefined;
  readonly #signal: AbortLike | undefined;
  readonly #stderr: Buffer[] = [];
  #stderrBytes = 0;
  /**
   * Seconds tmux may hold a pane's output before pausing it.
   *
   * Undefined leaves tmux's own remedy: at five minutes behind it kills the
   * client with "too far behind".
   */
  readonly #pauseAfterSeconds: number | undefined;
  /** Panes tmux has paused and this connection has not yet asked back. */
  readonly #paused = new Set<PaneId>();
  /**
   * Subscriptions by name, so a reconnect can re-issue them.
   *
   * tmux keeps these on the control client, which a reconnect replaces. The
   * replacement starts with none, so a connection that did not re-issue would
   * recover its stream and quietly stop reporting formats.
   */
  readonly #subscriptions = new Map<string, FormatSubscription>();
  /** Public changes by name, held across attach retries so calls cannot overtake. */
  readonly #subscriptionTurns = new Map<string, Promise<void>>();
  /** Which reconnect attempt is in flight, so `reconnected` can name it once tmux answers. */
  #reconnectingAttempt: number | undefined;
  #observerBinding: ControlObserverBinding | undefined;

  /**
   * Commands that target this observer, such as pause and resume requests.
   */
  readonly #observerCommands: CommandTransport | undefined;

  /** Run before every attach, so the daemon is judged before a client joins it. */
  readonly #checkVersion: (() => Promise<DaemonGuard | undefined>) | undefined;
  #checkedDaemon: DaemonGuard | undefined;

  /**
   * @param streamEndsConnection
   *   Whether draining the event stream ends the process. A stream opened by
   *   `watch()` is the only holder, so it does; a stream reached through a
   *   connected server owns the process separately, so ending iteration there
   *   must not close its daemon-lifetime observer.
   */
  constructor(
    connection: TmuxConnection,
    options: ControlConnectionOptions = {},
    streamEndsConnection = true,
    observerCommands?: CommandTransport,
    spawnChild?: ControlChildSpawner,
    checkVersion?: () => Promise<DaemonGuard | undefined>,
  ) {
    this.#observerCommands = observerCommands;
    this.#checkVersion = checkVersion;
    const bufferSize = options.bufferSize ?? DEFAULT_BUFFER_SIZE;
    // Validated before the spawn, so a rejected size cannot leak a process.
    if (!Number.isInteger(bufferSize) || bufferSize < 1) {
      throw new TypeError("bufferSize must be a positive integer");
    }
    const outputBytes = options.outputBytes ?? false;
    if (typeof outputBytes !== "boolean") throw new TypeError("outputBytes must be a boolean");
    const maxOutputBytes = options.maxBufferedOutputBytes ?? DEFAULT_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
      throw new TypeError("maxBufferedOutputBytes must be a positive safe integer");
    }
    if (!outputBytes && options.maxBufferedOutputBytes !== undefined) {
      throw new TypeError("maxBufferedOutputBytes requires outputBytes");
    }
    this.#outputBytes = outputBytes;
    this.#maxOutputBytes = outputBytes ? maxOutputBytes : Infinity;
    const pauseAfterSeconds = options.pauseAfterSeconds;
    const reconnect = options.reconnect;
    if (
      pauseAfterSeconds !== undefined &&
      (!Number.isInteger(pauseAfterSeconds) || pauseAfterSeconds < 1)
    ) {
      throw new TypeError("pauseAfterSeconds must be a positive integer");
    }
    if (reconnect !== undefined) {
      if (!Number.isSafeInteger(reconnect.attempts) || reconnect.attempts < 1) {
        throw new TypeError("reconnect.attempts must be a positive safe integer");
      }
      const delayMs = reconnect.delayMs ?? 50;
      timerDelay("reconnect.delayMs", delayMs);
      if (delayMs > 0 && reconnect.attempts > Math.floor(MAX_TIMER_DELAY_MS / delayMs)) {
        throw new TypeError("reconnect.delayMs exceeds the timer range across its attempts");
      }
    }
    this.#framer = new LineFramer(Math.max(MAX_CARRY_BYTES, MAX_CONTROL_LINE_BYTES));
    this.#pauseAfterSeconds = pauseAfterSeconds;
    for (const subscription of options.subscriptions ?? []) {
      const checked = checkedSubscription(subscription);
      this.#subscriptions.set(checked.name, checked);
    }
    const globals = connectionArguments(connection);
    this.#commandPrefix = Object.freeze([...globals]);
    this.#signal = options.signal;

    // A bare `tmux -C` is a control client that never attached, and tmux sends
    // it no %output at all. Attaching is what makes the pane stream arrive.
    const argv = [
      ...globals,
      // Watching observes a server; it must never bring one into being. Without
      // this, attaching to a socket whose server has gone away creates a socket
      // at that path and starts a server behind it, only to report "no
      // sessions" — leaving a stray server and a path that no longer belongs to
      // whoever owned it.
      "-N",
      "-C",
      "attach-session",
      // Without this, tmux 3.8 and later hand a control client the classic
      // `window_layout` string in both `%layout-change` and every format this
      // connection reads, while a plain (non-control) client on the same
      // socket already gets JSON — so a snapshot and an event describing the
      // identical arrangement would carry two different strings. Setting the
      // flag on attach, rather than after, closes the window in which an
      // early notification could still arrive classic. `server_client_set_flags`
      // skips a token it does not recognise rather than failing the command,
      // so this is a silent no-op on every tmux below 3.8 (verified on
      // 3.3a: the attach still succeeds and `#{client_flags}` omits
      // `new-layouts`).
      "-f",
      "new-layouts",
      ...(options.target === undefined ? [] : ["-t", attachTarget(options.target)]),
    ];
    this.#argv = Object.freeze(argv);
    this.#executable = connection.executable;
    this.#environment = connection.environment;
    this.#reconnect =
      reconnect === undefined
        ? undefined
        : Object.freeze({
            attempts: reconnect.attempts,
            ...(reconnect.delayMs === undefined ? {} : { delayMs: reconnect.delayMs }),
          });
    this.#children = new ControlChildLifecycle(spawnChild ?? (() => this.#spawn()));

    this.#bufferSize = bufferSize;
    this.#streamEndsConnection = streamEndsConnection;
    if (this.#signal !== undefined) {
      this.#onAbort = () => void this.close();
      if (this.#signal.aborted) this.#onAbort();
      else this.#signal.addEventListener("abort", this.#onAbort, { once: true });
    }
    if (!this.#closed) this.#attach();
  }

  /** Attach once the daemon's version is checked. */
  #attach(): void {
    const checkVersion = this.#checkVersion;
    if (checkVersion === undefined) {
      this.#openChild();
      return;
    }
    checkVersion().then(
      (daemon) => {
        if (this.#closed) return;
        this.#checkedDaemon = daemon;
        try {
          this.#openChild();
        } catch (error) {
          this.#fail(error instanceof Error ? error : new Error("tmux control mode did not start"));
        }
      },
      (error: unknown) => {
        // A refusal is final; an endpoint that is not there yet is what reconnecting waits for.
        this.#fail(
          error instanceof Error ? error : new Error("tmux control mode was refused"),
          !(error instanceof VersionTooLowError),
        );
      },
    );
  }

  /**
   * Resolve once tmux has accepted the current attach, or reject with its reason.
   *
   * tmux answers an attach with a block of its own: empty on success, and
   * carrying its explanation on failure — "no sessions" for an empty server,
   * "can't find session" for a target that is not there. Waiting for it here
   * means a caller learns why at the point they asked to connect, rather than
   * finding out through whichever command happens to run first.
   */
  ready(): Promise<void> {
    const attachment = this.#attachment;
    if (attachment.kind === "attached") return Promise.resolve();
    if (attachment.kind === "failed") return Promise.reject(attachment.error);
    if (attachment.promise === undefined) {
      if (this.#closed) {
        attachment.promise = Promise.reject(
          new Error(this.#reason ?? "tmux control connection is closed"),
        );
        return attachment.promise;
      }
      const { promise, reject, resolve } = Promise.withResolvers<void>();
      attachment.promise = promise;
      attachment.settle = { reject, resolve };
    }
    return attachment.promise;
  }

  /**
   * Open an independent view of this connection's notifications.
   *
   * Each subscriber gets its own buffer, so one falling behind drops its own
   * events rather than everyone's, and a caller's `for await` can run beside a
   * `waitFor` without either stealing from the other. A stream consumes what it
   * is given, so sharing one would make the two silently take turns.
   */
  subscribe(): TmuxEventStream {
    const sink: EventSink = createEventStream(
      async () => {
        // Forget the subscriber before anything else: every notification is
        // pushed to every sink and buffered there, so one left behind keeps
        // filling. `waitFor` subscribes internally, so a long-lived connection
        // accumulates one per wait.
        this.#sinks.delete(sink);
        if (this.#streamEndsConnection) await this.close();
      },
      this.#bufferSize,
      () => this.ready(),
      this.#maxOutputBytes,
    );
    this.#sinks.add(sink);
    if (this.#closed) sink.finish(undefined);
    return sink.stream;
  }

  #spawn(): ControlChild {
    return spawn(this.#executable, [...this.#argv], {
      // Exactly the environment the connection was given, as the spawning
      // transport does. Overlaying it on `process.env` would make
      // `ServerOptions.environment` mean one thing per transport, and hand the
      // whole ambient environment to the tmux server.
      env: this.#environment,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  #openChild(): ControlChild {
    return this.#children.open({
      close: (code) => {
        const message = this.#reason ?? Buffer.concat(this.#stderr).toString("utf8").trim();
        this.#fail(
          code === 0 || code === null || this.#closed
            ? undefined
            : new TmuxTransportError(
                message === ""
                  ? `tmux control mode exited with ${String(code)}`
                  : `tmux control mode could not attach: ${message}`,
                { delivery: "indeterminate", kind: "pipe" },
              ),
        );
      },
      error: (error) => this.#fail(error),
      stderr: (chunk) => {
        // Only ever read to explain an exit, so keep the tail and drop the rest
        // rather than let a chatty tmux hold the heap.
        this.#stderr.push(chunk);
        this.#stderrBytes += chunk.length;
        while (this.#stderrBytes > MAX_STDERR_BYTES) {
          const first = this.#stderr[0];
          if (first === undefined) break;
          const excess = this.#stderrBytes - MAX_STDERR_BYTES;
          if (first.length <= excess) {
            this.#stderr.shift();
            this.#stderrBytes -= first.length;
          } else {
            this.#stderr[0] = Buffer.from(first.subarray(excess));
            this.#stderrBytes -= excess;
          }
        }
      },
      stdinDrain: () => undefined,
      // The child callback reports a broken process. This stream listener keeps
      // Node from throwing the pipe error first.
      stdinError: () => undefined,
      stdout: (chunk) => this.#consume(chunk),
    });
  }

  #consume(chunk: Buffer): void {
    const lines = this.#framer.push(chunk);
    if (lines === undefined) {
      this.#fail(
        new TmuxTransportError("tmux control mode sent an unterminated line", {
          delivery: "indeterminate",
          kind: "protocol",
        }),
      );
      return;
    }
    for (const line of lines) this.#route(line);
  }

  /**
   * Decode a pane's output, carrying an incomplete character to its next line.
   *
   * tmux splits on whatever it read from the pty, not on character boundaries,
   * so decoding each notification alone turns a split character into
   * replacement bytes.
   */
  #decodeOutput = (paneId: PaneId, payload: Uint8Array): string => {
    const held = this.#partial.get(paneId);
    let bytes = payload;
    if (held !== undefined) {
      const joined = new Uint8Array(held.length + payload.length);
      joined.set(held);
      joined.set(payload, held.length);
      bytes = joined;
      this.#partial.delete(paneId);
    }
    const complete = completeUtf8Length(bytes);
    if (complete < bytes.length) {
      // Copied out, so the remainder does not retain the whole read.
      this.#partial.set(paneId, new Uint8Array(bytes.subarray(complete)));
    }
    return decodeOutputPayload(paneId, bytes.subarray(0, complete));
  };

  #route(line: Uint8Array): void {
    // A body can forge `%output`; do not let it mutate a pane's UTF-8 carry.
    const parsed = this.#blocks.inBlock
      ? parseControlLine(line)
      : parseControlLine(line, this.#decodeOutput, this.#outputBytes);
    const position = this.#blocks.position(parsed);
    switch (position.kind) {
      case "begin":
        return;
      case "body":
        this.#routeBlockBody(line);
        return;
      case "end":
        this.#closeBlock(position.fromClient, position.failed);
        return;
      case "notification":
        if (position.event.kind === "pause" || position.event.kind === "continue") {
          this.#routeFlowControl(position.event);
          return;
        }
        const event = position.event;
        const delivery =
          event.kind === "output" && event.bytes !== undefined
            ? { ...event, outputEpoch: this.#outputEpoch, outputSequence: ++this.#outputSequence }
            : event;
        for (const sink of this.#sinks) sink.push(delivery);
        break;
      default:
        break;
    }
  }

  /**
   * Take one line of a command's response.
   *
   * Inside a block every line is the command's output, whatever it starts with.
   * A pane id is `%1`, which is indistinguishable from a notification by its
   * first character, so position decides and not shape.
   */
  #routeBlockBody(line: Uint8Array): void {
    if (this.#diagnostic.length >= 64 || this.#diagnosticBytes >= MAX_DIAGNOSTIC_BYTES) return;
    const retained = line.subarray(0, MAX_DIAGNOSTIC_BYTES - this.#diagnosticBytes);
    this.#diagnostic.push(new TextDecoder().decode(retained));
    this.#diagnosticBytes += retained.length;
  }

  #closeBlock(fromClient: boolean, failed: boolean): void {
    if (!fromClient && !failed) {
      // The attach emits one such block, and it is not the only thing that
      // can: tmux frames a hook's own commands and anything it runs for
      // itself the same way, with `fromClient` false. Without this the whole
      // sequence — `refresh-client -f`, then every format subscription — went
      // out again on each one, against a client already carrying them.
      const child = this.#children.active();
      if (child !== undefined && child !== this.#configured) {
        this.#configured = child;
        void this.#finishAttach(child);
      }
    }
    if (!fromClient && failed && this.#diagnostic.length > 0) {
      this.#reason = this.#diagnostic.join("; ");
    }
    this.#diagnostic = [];
    this.#diagnosticBytes = 0;
  }

  async #finishAttach(child: ControlChild): Promise<void> {
    try {
      await this.#requestPauseAfter(child);
      // Subscriptions belong to the control client, and a reconnect replaced
      // it. Re-issued here, where the attach that would otherwise have lost
      // them has just been accepted.
      for (const [name, subscription] of this.#subscriptions) {
        if (this.#children.active() !== child || this.#closed) return;
        // eslint-disable-next-line no-await-in-loop -- one refusal names one subscription.
        await this.#issueSubscription(child, name, subscription);
      }
    } catch (error) {
      if (this.#children.active() === child) {
        this.#fail(
          error instanceof Error ? error : new Error("tmux refused this client's configuration"),
        );
      }
      return;
    }
    if (this.#children.active() !== child || this.#closed) return;
    if (child.pid === undefined) {
      this.#fail(new Error("tmux control client has no process id"));
      return;
    }

    // A reconnect is usable only after tmux accepts the attach and restores
    // the observer's flow-control flag on the replacement client.
    this.#observerBinding = Object.freeze({
      clientPid: child.pid,
      ...(this.#checkedDaemon === undefined ? {} : { daemon: this.#checkedDaemon }),
    });
    const attachment = this.#attachment;
    if (attachment.kind === "pending") {
      this.#attachment = { kind: "attached" };
      attachment.settle?.resolve();
    }
    this.#reopening = false;
    const recovered = this.#reconnectingAttempt;
    if (recovered !== undefined) {
      this.#reconnectingAttempt = undefined;
      for (const sink of this.#sinks) sink.push({ attempts: recovered, kind: "reconnected" });
    }
    // The budget is per outage. A connection that recovered yesterday may use
    // the same policy again after a new drop today.
    this.#attempt = 0;
  }

  /**
   * Reopen after an unexpected drop.
   *
   * Only the event connection is restored. Commands use separate tmux clients.
   */
  #tryReconnect(): boolean {
    const policy = this.#reconnect;
    if (policy === undefined || this.#closed || this.#reconnectTimer !== undefined) return false;
    if (this.#attempt >= policy.attempts) return false;
    this.#attempt += 1;
    const attempt = this.#attempt;
    if (this.#attachment.kind === "attached") {
      this.#attachment = { kind: "pending" };
      this.#outputEpoch += 1;
    }
    this.#reconnectingAttempt = attempt;
    for (const sink of this.#sinks) sink.push({ attempts: attempt, kind: "reconnecting" });
    this.#reconnectTimer = setTimeout(
      () => {
        this.#reconnectTimer = undefined;
        if (this.#closed) return;
        this.#framer.reset();
        this.#partial.clear();
        this.#blocks.reset();
        this.#diagnostic = [];
        this.#diagnosticBytes = 0;
        this.#reason = undefined;
        this.#stderr.length = 0;
        this.#stderrBytes = 0;
        this.#paused.clear();
        this.#attach();
      },
      (policy.delayMs ?? 50) * attempt,
    );
    return true;
  }

  #fail(raw: Error | undefined, retry = true): void {
    const failure =
      raw === undefined ? undefined : raw instanceof LibTmuxError ? raw : transportFailure(raw);
    this.#observerBinding = undefined;
    this.#children.retire();
    if (retry && this.#tryReconnect()) {
      this.#reopening = true;
      return;
    }
    this.#closed = true;
    this.#releaseAbort();
    const reason = failure ?? new Error("tmux control connection closed");
    this.#terminalError ??= reason;
    this.#lifetimeAbort.abort(this.#terminalError);
    const attachment = this.#attachment;
    if (attachment.kind !== "failed") {
      this.#attachment = { error: reason, kind: "failed" };
      if (attachment.kind === "pending") attachment.settle?.reject(reason);
    }
    for (const sink of this.#sinks) sink.finish(failure);
  }

  /**
   * Issue one `refresh-client -B`, or the unsubscribe form when there is no
   * subscription under that name.
   *
   * Travels on a spawned command targeted at the observer, like pause-after:
   * sending it down the observer's own stream would put the reply where a
   * notification is read.
   */
  async #issueSubscription(
    child: ControlChild,
    name: string,
    subscription: FormatSubscription | undefined,
  ): Promise<void> {
    const fallback = this.#observerCommands;
    if (fallback === undefined || child.pid === undefined) {
      throw new Error("watch observer has no spawning transport");
    }
    const argument =
      subscription === undefined
        ? name
        : `${name}:${subscriptionScope(subscription.scope)}:${subscription.format}`;
    const result = await this.#untilClosed(
      fallback.execute({
        commands: [["refresh-client", "-t", `client-${String(child.pid)}`, "-B", argument]],
        executable: this.#executable,
        environment: this.#environment,
        globalArgs: this.#commandPrefix,
        signal: this.#lifetimeAbort.signal,
        timeoutMs: 30_000,
      }),
    );
    if (result.exitCode !== 0) {
      throw new TmuxTransportError("tmux refused a format subscription", {
        delivery: "replied",
        kind: "protocol",
      });
    }
  }

  async #untilClosed<T>(operation: Promise<T>): Promise<T> {
    const stopped = Promise.withResolvers<never>();
    const stop = (): void => {
      stopped.reject(this.#terminalError ?? new Error("tmux control connection closed"));
    };
    this.#lifetimeAbort.signal.addEventListener("abort", stop, { once: true });
    const raced = Promise.race([operation, stopped.promise]);
    if (this.#lifetimeAbort.signal.aborted) stop();
    try {
      return await raced;
    } finally {
      this.#lifetimeAbort.signal.removeEventListener("abort", stop);
    }
  }

  /**
   * Issue one subscription change only while the current child is attached.
   *
   * A replacement child exists before tmux knows its client id. Undefined
   * keeps the public change pending until an attached child can accept it.
   */
  async #issueWhenAttached(
    name: string,
    subscription: FormatSubscription | undefined,
  ): Promise<ControlChild | undefined> {
    const child = this.#children.active();
    if (this.#closed || this.#reopening || child === undefined) return undefined;
    if (this.#attachment.kind !== "attached") return undefined;
    try {
      await this.#issueSubscription(child, name, subscription);
    } catch (error) {
      if (this.#closed) throw error;
      if (
        this.#children.active() !== child ||
        this.#reopening ||
        this.#attachment.kind !== "attached"
      ) {
        return undefined;
      }
      if (
        !(error instanceof TmuxTransportError) ||
        error.delivery === "written" ||
        error.delivery === "indeterminate"
      ) {
        this.#fail(
          error instanceof Error
            ? error
            : new Error("format subscription delivery became uncertain"),
        );
        if (!this.#closed) return undefined;
      }
      throw error;
    }
    return child;
  }

  async #serializeSubscription(name: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.#subscriptionTurns.get(name) ?? Promise.resolve();
    const turn = Promise.withResolvers<void>();
    this.#subscriptionTurns.set(name, turn.promise);
    await previous;
    try {
      await operation();
    } finally {
      turn.resolve();
      if (this.#subscriptionTurns.get(name) === turn.promise) {
        this.#subscriptionTurns.delete(name);
      }
    }
  }

  #storeSubscription(name: string, subscription: FormatSubscription | undefined): void {
    if (subscription === undefined) this.#subscriptions.delete(name);
    else this.#subscriptions.set(name, subscription);
  }

  async #changeSubscription(
    name: string,
    subscription: FormatSubscription | undefined,
  ): Promise<void> {
    await this.#serializeSubscription(name, async () => {
      await this.#applySubscriptionChange(name, subscription);
    });
  }

  async #applySubscriptionChange(
    name: string,
    subscription: FormatSubscription | undefined,
  ): Promise<void> {
    await this.ready();
    if (
      this.#children.active() === undefined ||
      this.#closed ||
      this.#reopening ||
      this.#attachment.kind !== "attached"
    ) {
      await this.#applySubscriptionChange(name, subscription);
      return;
    }
    if (sameSubscription(this.#subscriptions.get(name), subscription)) return;
    const issuedTo = await this.#issueWhenAttached(name, subscription);
    if (
      issuedTo === undefined ||
      this.#children.active() !== issuedTo ||
      this.#closed ||
      this.#reopening ||
      this.#attachment.kind !== "attached"
    ) {
      await this.#applySubscriptionChange(name, subscription);
      return;
    }
    this.#storeSubscription(name, subscription);
  }

  /** Add or replace a subscription, and issue it if a client can take it. */
  async subscribeFormat(subscription: FormatSubscription): Promise<void> {
    const checked = checkedSubscription(subscription);
    await this.#changeSubscription(checked.name, checked);
  }

  /**
   * Forget a subscription, and tell tmux to stop reporting it.
   *
   * A reconnect in flight needs no unsubscribe sent after it: the replacement
   * client starts with none, and this name is already gone from what
   * `#finishAttach` will re-issue.
   */
  async unsubscribeFormat(name: string): Promise<void> {
    await this.#changeSubscription(assertSubscriptionName(name), undefined);
  }

  /**
   * Ask tmux to pause a pane rather than kill this client when it falls behind.
   *
   * This travels on a spawned command targeted at the observer. Sharing the
   * observer's stream would make a literal `%pause` command result impossible
   * to distinguish from a notification.
   */
  async #requestPauseAfter(child: ControlChild): Promise<void> {
    const seconds = this.#pauseAfterSeconds;
    if (seconds === undefined) return;
    const fallback = this.#observerCommands;
    if (fallback === undefined || child.pid === undefined) {
      throw new Error("watch observer has no spawning transport");
    }
    // Signalled and raced against close, as every observer command must be.
    // These share the server's transport, so they can sit queued behind
    // unrelated work for their whole deadline — and an unsignalled one then
    // runs after the caller disposed the watch, against a client already
    // retired, reporting a failure for a connection nobody is holding.
    const result = await this.#untilClosed(
      fallback.execute({
        commands: [
          [
            "refresh-client",
            "-t",
            `client-${String(child.pid)}`,
            "-f",
            `pause-after=${String(seconds)}`,
          ],
        ],
        executable: this.#executable,
        environment: this.#environment,
        globalArgs: this.#commandPrefix,
        signal: this.#lifetimeAbort.signal,
        timeoutMs: 30_000,
      }),
    );
    if (result.exitCode !== 0) {
      throw new TmuxTransportError("tmux refused pause-after", {
        delivery: "replied",
        kind: "protocol",
      });
    }
  }

  /**
   * Publish a pause or resume, and ask a paused pane back.
   *
   * Every `%pause` this connection observes gets resumed here, regardless of
   * who or what paused it - see {@link TmuxPaneFlowEvent}'s doc comment.
   */
  #routeFlowControl(event: TmuxPaneFlowEvent): void {
    this.#partial.delete(event.paneId);
    if (event.kind === "pause") this.#paused.add(event.paneId);
    else this.#paused.delete(event.paneId);
    for (const sink of this.#sinks) sink.push(event);
    // tmux sends nothing more for a paused pane until told otherwise.
    if (event.kind === "pause") this.#resumePane(event.paneId);
  }

  /** Ask tmux to resume a pane it paused. tmux answers with `%continue`. */
  #resumePane(paneId: PaneId): void {
    const fallback = this.#observerCommands;
    const child = this.#children.active();
    if (fallback === undefined || child?.pid === undefined) return;
    const request = {
      commands: [
        ["refresh-client", "-t", `client-${String(child.pid)}`, "-A", `${paneId}:continue`],
      ] as const,
      executable: this.#executable,
      environment: this.#environment,
      globalArgs: this.#commandPrefix,
      signal: this.#lifetimeAbort.signal,
      timeoutMs: 30_000,
    };
    const isCurrent = (): boolean =>
      !this.#closed && this.#children.active() === child && this.#paused.has(paneId);
    void Promise.resolve()
      .then(() => fallback.execute(request))
      .then(
        (result) => {
          if (!isCurrent() || result.exitCode === 0) return;
          this.#fail(
            new TmuxTransportError("tmux refused pane resume", {
              delivery: "replied",
              kind: "protocol",
              signal: result.signal,
              stderr: result.stderr,
              stdout: result.stdout,
            }),
          );
        },
        (error: unknown) => {
          if (!isCurrent()) return;
          this.#fail(error instanceof Error ? error : new Error("pane resume command failed"));
        },
      );
  }

  /** Refuse work while this observer cannot vouch for its connected server. */
  #assertAvailable(): void {
    if (this.#closed) {
      throw new TmuxTransportError("tmux control connection is closed", {
        delivery: "not_started",
        kind: "pipe",
      });
    }
    if (this.#reopening) {
      throw new TmuxTransportError("tmux control connection is reconnecting", {
        delivery: "not_started",
        kind: "pipe",
      });
    }
  }

  /** The attached control client a spawned command must see on its daemon. */
  observerBinding(): ControlObserverBinding {
    this.#assertAvailable();
    if (this.#observerBinding === undefined) {
      throw new TmuxTransportError("tmux control connection is not attached", {
        delivery: "not_started",
        kind: "pipe",
      });
    }
    return this.#observerBinding;
  }

  #releaseAbort(): void {
    if (this.#signal === undefined || this.#onAbort === undefined) return;
    this.#signal.removeEventListener("abort", this.#onAbort);
    this.#onAbort = undefined;
  }

  #waitForRetirement(child: ControlChild): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      // The lifecycle escalates after one grace period. A second bounds close
      // even when descendants keep inherited pipes open after SIGKILL.
      const timer = setTimeout(resolve, TERMINATION_GRACE_MS * 2);
      timer.unref?.();
      const settled = (): void => {
        clearTimeout(timer);
        resolve();
      };
      child.once("close", settled);
      child.once("error", settled);
    });
  }

  close(): Promise<void> {
    return (this.#closePromise ??= this.#close());
  }

  async #close(): Promise<void> {
    this.#releaseAbort();
    if (this.#closed) return;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    const child = this.#children.active();
    const retired = child === undefined ? Promise.resolve() : this.#waitForRetirement(child);
    this.#closed = true;
    for (const sink of this.#sinks) sink.cancel();
    // Said before #fail, which cannot tell this from the connection dropping:
    // a subscriber ending because its caller closed is an answer to a wait, not
    // a failure of one.
    this.#fail(undefined);
    await retired;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/**
 * Open a control-mode event stream against a server.
 *
 * The transport is the server's own, not a fresh one: the commands a watch
 * issues for itself — `refresh-client -f`, the pause-after flag, each format
 * subscription, a pane resume — are commands this server ran, so they belong
 * under the same `maxInFlight` ceiling and the same `onInvocation` observer as
 * every other. Building one here made them invisible to both.
 */
export function watchServer(
  connection: TmuxConnection,
  options: WatchOptions | undefined,
  commands: CommandTransport,
  checkVersion?: () => Promise<DaemonGuard | undefined>,
): TmuxEventStream {
  return new ControlConnection(
    connection,
    options,
    true,
    commands,
    undefined,
    checkVersion,
  ).subscribe();
}
