import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupFormatField } from "./_internal/codec/format_registry.js";
import { createConnectedServer } from "./_internal/control/connected_server.js";
import { ControlConnection, watchServer } from "./_internal/control/connection.js";
import { observerBoundTransport } from "./_internal/control/observer_transport.js";
import {
  acquireServerCapabilities,
  acquireServerGraph,
  acquireServerVersion,
} from "./_internal/operations/acquire.js";
import { isColdEndpoint } from "./_internal/operations/command.js";
import {
  getEnvironment,
  removeEnvironment,
  setEnvironment,
  showEnvironment,
  unsetEnvironment,
} from "./_internal/operations/environment.js";
import { armEvent, fireEvent } from "./_internal/operations/events.js";
import { createFormatMonitor, showFormatMonitors } from "./_internal/operations/format_monitors.js";
import { setHook, showHooks, unsetHook } from "./_internal/operations/hooks.js";
import { validateLayouts } from "./_internal/operations/layout.js";
import { killServer, newSession } from "./_internal/operations/mutations.js";
import {
  setOption,
  showOptions,
  showResolvedOptions,
  unsetOption,
} from "./_internal/operations/options.js";
import { runPipeline, runPlans } from "./_internal/operations/pipeline.js";
import { resolvePlan } from "./_internal/operations/plans.js";
import { runProgram, spawnProgram } from "./_internal/operations/program_start.js";
import { runRawCommand } from "./_internal/operations/raw.js";
import { connectionArguments } from "./_internal/operations/request.js";
import {
  deleteBuffer,
  isAlive,
  checkAlive,
  hasSession,
  listBuffers,
  listCommands,
  loadBuffer,
  saveBuffer,
  setBuffer,
  showBuffer,
  showBufferBytes,
  sourceFile,
} from "./_internal/operations/server_utils.js";
import { ifShell, runShell } from "./_internal/operations/shell.js";
import { buildServerSnapshot } from "./_internal/operations/snapshot.js";
import {
  socketFromEnvironment,
  TmuxConnection,
  type EnvironmentSocket,
} from "./_internal/runtime/connection.js";
import type { RuntimeConstructors } from "./_internal/runtime/constructors.js";
import {
  createRuntimeContext,
  registerServerRuntime,
  runtimeForServer,
  runtimeForServerValue,
  sameDaemon,
  serverAddress,
  type RuntimeContext,
} from "./_internal/runtime/context.js";
import {
  parseTmuxVersion,
  releaseAtLeast,
  tmuxVersionAtLeast,
} from "./_internal/runtime/tmux_version.js";
import { capabilitySince } from "./_internal/support/capabilities.js";
import { checkDaemonVersion, VersionCheckTransport } from "./_internal/support/versions.js";
import {
  BoundedTransport,
  DEFAULT_MAX_IN_FLIGHT,
} from "./_internal/transport/bounded_transport.js";
import { NodeSpawnTransport } from "./_internal/transport/node_spawn_transport.js";
import type { CommandTransport } from "./_internal/transport/types.js";
import type { TmuxOptionInput, TmuxOptionMap } from "./capabilities.js";
import { Client } from "./client.js";
import type {
  CommandOptions,
  ConnectionAlias,
  DaemonEpoch,
  TmuxInvocationObserver,
} from "./common.js";
import type { DaemonGuard, TmuxEngine } from "./engine.js";
import {
  LibTmuxError,
  TmuxBatchError,
  TmuxServerRestartedError,
  VersionTooLowError,
} from "./errors.js";
import type { FormatFieldName } from "./field_types.js";
import { Pane } from "./pane.js";
import type { Program } from "./program.js";
import type { Selection } from "./selection.js";
import { Session } from "./session.js";
import type {
  ArmedEventWait,
  BatchResults,
  CreateFormatMonitorOptions,
  EventFireOptions,
  EventWaitOptions,
  FormatMonitor,
  FormatMonitorInfo,
  FormatMonitorScope,
  UserEventName,
  CmdOptions,
  ConnectOptions,
  ConnectedServer,
  EnvironmentValue,
  IfShellOptions,
  NewSessionOptions,
  PlannedOperation,
  ProgramResult,
  RunOptions,
  RunShellOptions,
  ServerCapabilities,
  ServerSnapshot,
  SnapshotOptions,
  SaveBufferOptions,
  SetEnvironmentOptions,
  SetHookOptions,
  SetOptionOptions,
  SpawnOptions,
  TmuxEventStream,
  TmuxFormatSupport,
  TmuxVersion,
  WatchOptions,
  HookBindingName,
  HookName,
} from "./types.js";
import { Window } from "./window.js";

/**
 * Which tmux daemon answered, as tmux itself reports it.
 *
 * A socket path names a place, not a process: `kill-server` and a restart give
 * a new daemon the same path, and that daemon numbers its panes from `%0`
 * again. The pid alone is not enough — pids are reused — so the start time goes
 * with it.
 */
export type DaemonIdentity = DaemonGuard;

// The same bound the MCP server and `waitFor` already use, so one number
// answers "how long before this library gives up on tmux".
const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * How to reach a tmux server, and what to assume when it is quiet.
 *
 * Every field is optional and every default is tmux's own, except
 * {@link ServerOptions.environment}, which replaces the process environment
 * rather than extending it, and the socket, which `LIBTMUX_SOCKET_PATH` or
 * `LIBTMUX_SOCKET` choose when neither `socketName` nor `socketPath` is given.
 * Those two name the same thing two ways and are mutually exclusive.
 */
export interface ServerOptions {
  readonly colors?: 256;
  readonly configFile?: string;
  /**
   * The complete environment passed to every spawned `tmux` process.
   *
   * This replaces `process.env`; it is not overlaid on it. Include inherited
   * entries such as `PATH` explicitly when tmux or its shell needs them. Leave
   * this unset to inherit the current process environment unchanged.
   */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /**
   * How many tmux invocations this server runs at once. Defaults to 16.
   *
   * Every invocation is a tmux client process with its own pipes, so a caller
   * that fans out over a whole server turns its own concurrency into process
   * and descriptor pressure. tmux runs commands on one thread: `bench-modes.ts`
   * measures twelve concurrent creations costing the same twenty-five
   * invocations as twelve sequential ones — twenty-four either way, plus the
   * query that reads the result back — and arriving out of order, so the
   * ceiling bounds the cost without bounding the work. Waiting for a slot spends the request's own deadline,
   * and a request that never gets one fails `not_started`. An invocation that
   * ends in a wait (`wait-for`, a popup or a prompt) takes no slot: it holds a
   * client for as long as the wait, and its release may need one. A program's
   * run is one.
   */
  readonly maxInFlight?: number;
  /**
   * The socket name, passed to tmux as `-L`.
   *
   * With neither `socketName` nor `socketPath` given, the server reads
   * `LIBTMUX_SOCKET_PATH`, else `LIBTMUX_SOCKET`, from
   * {@link ServerOptions.environment}; a variable that is empty or only
   * whitespace counts as unset. With none set it passes tmux no socket, and tmux
   * picks the server: the one `TMUX` names inside tmux, otherwise its default
   * socket. A socket given here is never overridden by either variable.
   */
  readonly socketName?: string;
  /**
   * The socket path, passed to tmux as `-S`.
   *
   * Takes the place of `socketName`; the two are mutually exclusive. See
   * {@link ServerOptions.socketName} for what is used when neither is given.
   */
  readonly socketPath?: string;
  /**
   * Default deadline, in milliseconds, for every command this server runs:
   * 30 seconds unless set. `null` removes it, so commands wait as long as tmux
   * takes.
   *
   * Must be a positive timer-safe integer or `null`. A single call can
   * override it either way. Commands that wait on a person — `display-popup`,
   * `display-menu`, `command-prompt`, `confirm-before`, `display-panes` and
   * `wait-for` — get no default, since bounding them would cut the person off;
   * a deadline passed on the call itself still applies to them.
   */
  readonly timeoutMs?: number | null;
  readonly tmuxBin?: string;
  /**
   * Called once per tmux invocation, after it answers or fails.
   *
   * The seam for logs, traces and metrics. Every command this server runs
   * reports here, a custom engine's included, and an observer cannot change
   * what a command does — see {@link TmuxInvocationObserver}.
   *
   * ```ts
   * const traced = new Server({
   *   onInvocation: ({ commands, durationMs, delivery }) => {
   *     console.log(commands[0]?.[0], durationMs, delivery);
   *   },
   * });
   * ```
   */
  readonly onInvocation?: TmuxInvocationObserver;
  /**
   * Run this server's commands somewhere other than a local `tmux`.
   *
   * The built-in engine spawns a process per command; supplying one moves every
   * layer above it — snapshots, queries, handles — to a tmux reached however
   * you reach it. See `libtmux/engine` for what an engine owes its caller.
   *
   * {@link Server.watch} and {@link Server.connect} refuse when an engine is
   * present because their observer is a local tmux process.
   */
  readonly engine?: TmuxEngine;
}

/**
 * Refuse a call that can only reach a tmux this process can spawn.
 *
 * Control mode is a `tmux -C attach` child of this process. An engine exists
 * because tmux is somewhere this process cannot spawn it, so spawning anyway
 * would attach to whatever local tmux happens to be there — and every command
 * afterwards would succeed against the wrong server.
 */
function refuseWithoutLocalTmux(runtime: RuntimeContext, method: string): void {
  if (runtime.engine === undefined) return;
  throw new LibTmuxError(
    `${method}() holds a local tmux control process open, which a server built with an engine has no way to reach. Use snapshot() and the mutating methods, which travel through the engine, or build a Server without one to watch a local daemon.`,
  );
}

/** Judge the daemon a control client is about to join, whatever an earlier answer said. */
async function checkServerVersion(runtime: RuntimeContext): Promise<DaemonGuard> {
  const { daemon, rawVersion } = await checkDaemonVersion(runtime.transport, {
    environment: runtime.connection.environment,
    executable: runtime.connection.executable,
    globalArgs: connectionArguments(runtime.connection),
    ...(runtime.timeoutMs === undefined ? {} : { timeoutMs: runtime.timeoutMs }),
  });
  // Earlier servers can crash or hang while a control client attaches, so the
  // decision is made before any client does.
  if (!releaseAtLeast(rawVersion, capabilitySince("control-mode").raw)) {
    throw new VersionTooLowError({
      criteriaName: "control mode",
      delivery: "not_started",
      serverVersion: rawVersion,
      since: capabilitySince("control-mode").raw,
    });
  }
  return daemon;
}

/**
 * One tmux server, addressed by the socket it listens on.
 *
 * Constructing this starts no process. tmux spawns the daemon on the first
 * command that needs one, and a daemon already listening on that socket is
 * used rather than replaced, so two `Server` values built from the same
 * options address the same tmux.
 *
 * Every command runs only on a daemon of tmux 3.3a or newer, judged by the
 * daemon's own version rather than the client's. A daemon of an earlier
 * release, or an executable that would start one, is refused with
 * {@link VersionTooLowError} before the command has any effect, and a daemon
 * that is replaced after the version check is refused with
 * {@link TmuxServerRestartedError}.
 *
 * Sessions, windows and panes are reached from here and carry the server with
 * them. Handles taken from one daemon do not survive its restart: the
 * replacement numbers panes from `%0` again — see {@link DaemonIdentity}.
 *
 * **What is on here.** A tmux server does a great many things, so this class
 * has a great many members. They fall into a few groups:
 *
 * **Connecting.** `new Server()` passes tmux no socket unless
 * `LIBTMUX_SOCKET_PATH` or `LIBTMUX_SOCKET` is set, and {@link ServerOptions}
 * names another with `socketName` or `socketPath`, which the variables never
 * override. One liveness check answers `false` when nothing is listening, where
 * the other rejects with tmux's reason. A restart on the same socket puts a
 * different daemon there, which the daemon identity tells apart. The
 * control-mode methods need tmux 3.7, each shows up in tmux as an attached
 * client while it is open, and each refuses a server built with an `engine`.
 *
 * - Alive: {@link Server.isAlive}, {@link Server.checkAlive}
 * - Version: {@link Server.version}, {@link Server.versionAtLeast}, {@link Server.formatSupport}
 * - Daemon: {@link Server.daemonIdentity}
 * - Built from: {@link Server.socketName}, {@link Server.socketPath},
 *   {@link Server.configFile}, {@link Server.colors}, {@link Server.tmuxBin}
 * - Compare: {@link Server.equals}
 * - Describe: {@link Server.toString}
 * - Control mode: {@link Server.watch}, {@link Server.connect},
 *   {@link Server.withConnection}
 *
 * **Finding one thing.** The existence check takes an exact name and answers
 * `false` when no server is running. To get the object, read a
 * {@link Selection} and ask it for one: `one` throws `NoMatchError` or
 * `MultipleMatchesError` unless exactly one member matches, `oneOrUndefined`
 * answers `undefined` when none does and still throws `MultipleMatchesError`
 * for several, and `first` answers `undefined` for no match and takes the head
 * of several.
 *
 * - Exists: {@link Server.hasSession}
 * - One: {@link Selection.one}, {@link Selection.oneOrUndefined},
 *   {@link Selection.first}
 *
 * **Listing everything.** Each listing resolves to a {@link Selection}, reads
 * tmux afresh, and rejects when the server cannot be reached, so an outage does
 * not read as an empty server. Calling several in a row describes several
 * different instants; a snapshot reads all of them at one instant, which is
 * cheaper and consistent.
 *
 * - Listings: {@link Server.sessions}, {@link Server.windows},
 *   {@link Server.panes}, {@link Server.clients}
 * - At one instant: {@link Server.snapshot}
 *
 * **Querying things and getting around.** A {@link Selection} answers
 * synchronously and issues no tmux command; it describes the instant it was
 * read. Its `where` throws `VersionTooLowError` when a criterion names a field
 * the running tmux lacks. Moving between levels reads nothing either: each step
 * resolves against the snapshot its handle came from, and the way up and across
 * answers `undefined` when nothing is there.
 *
 * - Narrow: {@link Selection.where}, {@link Selection.filter}
 * - Ask: {@link Selection.exists}, {@link Selection.count}
 * - By index: {@link Selection.at}
 * - Leave the selection: {@link Selection.map}, {@link Selection.toArray}
 * - Down: {@link Session.windows}, {@link Session.panes}, {@link Window.panes}
 * - Up: {@link Pane.window}, {@link Pane.session}, {@link Window.session}
 * - Across: {@link Session.activeWindow}, {@link Session.activePane},
 *   {@link Window.activePane}
 *
 * **Changing things.** A new session is detached and resolves to its handle,
 * and a kill terminates the server and every session on it. A batch runs
 * mutations planned through a handle's `plan`, such as {@link Session.plan}, in
 * order and resolves each to what it made, all from one final snapshot. It is
 * not atomic: tmux stops at the first failure and leaves everything before it
 * applied. A raw {@link Server.cmd} call can reject with
 * {@link TmuxCommandError}, which carries tmux's stderr. Batch validation
 * throws its own error. A later failure gives {@link TmuxBatchError} with the
 * original failure and the count of successful command replies.
 *
 * {@link Server.newSession}, {@link Server.kill}, and {@link Server.batch}
 *
 * **Running a program.** A program gets a pane of its own with a real
 * terminal, and no shell parses its `argv`. One method resolves with what the
 * program printed once it ends; the other returns the running {@link Program},
 * which owns its pane and ends and removes it on `await using` or
 * {@link Program.kill}. Both need tmux 3.8 and reject with
 * {@link VersionTooLowError} below it.
 *
 * {@link Server.run} and {@link Server.spawn}
 *
 * **Options and hooks.** Reads cover the server's own options, with the values
 * it inherits added on request. The defaults that sessions and windows inherit
 * take a `"session"` or `"window"` scope, and unsetting falls back to tmux's
 * built-in value. Hooks read as a map from name to commands, and setting one
 * replaces its commands unless `append` is set. `getEnvironment` answers
 * `undefined` when tmux carries no entry, and where `unsetEnvironment` drops an
 * entry, `removeEnvironment` keeps it and marks it for removal from the
 * processes tmux starts.
 *
 * - Server options: {@link Server.showOptions},
 *   {@link Server.showResolvedOptions}, {@link Server.setOption},
 *   {@link Server.unsetOption}
 * - Inherited defaults: {@link Server.showGlobalOptions},
 *   {@link Server.setGlobalOption}, {@link Server.unsetGlobalOption}
 * - Hooks: {@link Server.showHooks}, {@link Server.setHook},
 *   {@link Server.unsetHook}
 * - Environment: {@link Server.showEnvironment}, {@link Server.getEnvironment},
 *   {@link Server.setEnvironment}, {@link Server.unsetEnvironment},
 *   {@link Server.removeEnvironment}
 *
 * **Everything else tmux keeps.** A paste buffer reads as lines or as untouched
 * bytes, is stored from a string, is fed through stdin when the data is large
 * or binary, or is written by tmux to a file. A shell command returns the lines
 * it printed, and a condition runs a tmux command when a shell test succeeds.
 * Planned window layouts are checked before anything is created.
 *
 * - Buffers: {@link Server.listBuffers}, {@link Server.showBuffer},
 *   {@link Server.showBufferBytes}, {@link Server.setBuffer},
 *   {@link Server.loadBuffer}, {@link Server.saveBuffer},
 *   {@link Server.deleteBuffer}
 * - Configuration: {@link Server.sourceFile}, {@link Server.listCommands},
 *   {@link Server.validateLayouts}
 * - Shell: {@link Server.runShell}, {@link Server.ifShell}
 *
 * **Things that need a terminal.** Popups, menus, and choosers draw on an
 * attached client, so they live on the pane they open over rather than on the
 * server. With no client attached, the popup and the menu reject because tmux
 * has no current client, while the chooser and search modes do nothing and
 * report success.
 *
 * {@link Pane.displayPopup}, {@link Pane.displayMenu}, {@link Pane.chooseTree},
 * {@link Pane.chooseBuffer}, and {@link Pane.findWindow}
 *
 * Anything tmux can do that is not here is reachable through
 * {@link Server.cmd}, which runs one command and resolves to the lines it
 * printed, or {@link Server.pipeline}, which runs several in order and is not
 * atomic.
 *
 * Save this complete program as `server.ts`. With Bun 1.4.2 or newer,
 * tmux 3.3a or newer, and `libtmux` installed, run `bun run server.ts`.
 * It creates and stops a private tmux server. A failed operation or cleanup
 * exits with an error; a cleanup error names the retained socket directory.
 *
 * ```ts
 * import { strict as assert } from "node:assert";
 * import { mkdtemp, readdir, rm } from "node:fs/promises";
 * import { tmpdir } from "node:os";
 * import { join } from "node:path";
 * import { Server } from "libtmux";
 *
 * const directory = await mkdtemp(join(tmpdir(), "ltx-example-"));
 * const server = new Server({
 *   socketPath: join(directory, "tmux.sock"),
 *   configFile: "/dev/null",
 *   timeoutMs: 5_000,
 * });
 * const failures: unknown[] = [];
 * try {
 *   assert.equal(await server.hasSession("work"), false);
 *   const session = await server.newSession({
 *     name: "work",
 *     windowName: "editor",
 *     shellCommand: "cat",
 *   });
 *   assert.equal(await server.hasSession("work"), true);
 *   const snapshot = await server.snapshot();
 *   assert.equal(snapshot.sessions.one({ name: "work" }).id, session.id);
 *   assert.equal(snapshot.windows.count(), 1);
 *   assert.equal(snapshot.panes.count(), 1);
 *   console.log("work: 1 session, 1 window, 1 pane");
 * } catch (error) {
 *   failures.push(error);
 * } finally {
 *   try {
 *     if ((await readdir(directory)).includes("tmux.sock")) {
 *       await server.kill();
 *     }
 *     await rm(directory, { recursive: true });
 *   } catch (error) {
 *     failures.push(
 *       new Error(`Cleanup failed; inspect ${directory}`, { cause: error }),
 *     );
 *   }
 * }
 * if (failures.length > 0) {
 *   throw new AggregateError(failures, "Example failed");
 * }
 * ```
 *
 * @throws TypeError if both `socketName` and `socketPath` are given.
 */
export class Server {
  declare private readonly serverBrand: undefined;

  /**
   * Run a callback against a new private local socket. The callback starts
   * the daemon with its first session. The scope stops it and removes the
   * temporary directory on success or failure. A cleanup failure retains the
   * directory and its path.
   *
   * @throws Error when the callback or cleanup fails.
   *
   * ```ts
   * const name = await Server.withPrivate(async (privateServer) => {
   *   const session = await privateServer.newSession({ name: "work" });
   *   return session.name;
   * });
   * ```
   */
  static async withPrivate<Result>(
    body: (server: Server) => Promise<Result>,
    options: Pick<ServerOptions, "tmuxBin" | "maxInFlight"> = {},
  ): Promise<Result> {
    const directory = await mkdtemp(join(tmpdir(), "ltx-"));
    const socketPath = join(directory, "s");
    // The site parser skips Server if the type goes on `await using` (docs-typed-using).
    const cleanup: AsyncDisposable & { server?: Server } = {
      async [Symbol.asyncDispose](): Promise<void> {
        try {
          if (this.server && (await readdir(directory)).includes("s")) {
            try {
              await this.server.kill();
            } catch (error) {
              if (!isColdEndpoint(error)) throw error;
            }
          }
          await rm(directory, { recursive: true });
        } catch (cause) {
          throw new Error(`could not clean up private tmux server in ${directory}`, { cause });
        }
      },
    };
    await using scope = cleanup;
    scope.server = new Server({
      configFile: "/dev/null",
      socketPath,
      ...(options.tmuxBin === undefined ? {} : { tmuxBin: options.tmuxBin }),
      ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
    });
    return await body(scope.server);
  }

  constructor(...[options]: [options?: ServerOptions]) {
    if (!(this instanceof Server)) {
      throw new TypeError("Server constructor requires a Server instance");
    }
    if (options?.socketName !== undefined && options.socketPath !== undefined) {
      throw new TypeError("socketName and socketPath are mutually exclusive");
    }

    const environment = options?.environment ?? process.env;
    const fromEnvironment: EnvironmentSocket =
      options?.socketName === undefined && options?.socketPath === undefined
        ? socketFromEnvironment(environment)
        : {};
    const socketName = options?.socketName ?? fromEnvironment.socketName;
    const socketPath = options?.socketPath ?? fromEnvironment.socketPath;

    const connection = new TmuxConnection({
      executable: options?.tmuxBin ?? "tmux",
      environment,
      ...(options?.colors === undefined ? {} : { colors: options.colors }),
      ...(options?.configFile === undefined ? {} : { configFile: options.configFile }),
      ...(socketName === undefined ? {} : { socketName }),
      ...(socketPath === undefined ? {} : { socketPath }),
    });
    const runtime = createRuntimeContext({
      connection,
      connectionAlias: randomUUID() as ConnectionAlias,
      daemonEpoch: 0 as DaemonEpoch,
      ...(options?.engine === undefined ? {} : { engine: options.engine }),
      ...(options?.timeoutMs === null
        ? {}
        : { timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS }),
      transport: new BoundedTransport(
        new VersionCheckTransport(options?.engine ?? new NodeSpawnTransport()),
        options?.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT,
        options?.onInvocation,
      ),
    });
    registerServerRuntime(this, runtime, runtimeConstructors);
  }

  /**
   * Run `body` against a connected server, closing it afterwards.
   *
   * The scoped form of {@link connect}, for code that cannot use `await using`
   * — it needs `Symbol.asyncDispose` in the consumer's `lib` — or would rather
   * not manage the lifetime by hand. The connection closes on the way out
   * whether `body` returns or throws.
   *
   * ```ts
   * const opened = await server.withConnection(async (live) => {
   *   await session.newWindow({ name: "build" });
   *   return live.waitFor((state) => state.windows.exists({ name: "build" }));
   * });
   * opened.windows.count({ name: "build" }); // 1
   * ```
   */
  async withConnection<T>(
    body: (live: ConnectedServer) => Promise<T>,
    options?: ConnectOptions,
  ): Promise<T> {
    const live = await this.connect(options);
    try {
      return await body(live);
    } finally {
      await live.close();
    }
  }

  /**
   * The terminal color override; undefined leaves detection to tmux.
   *
   * ```ts
   * new Server({ colors: 256 }).colors; // 256
   * ```
   */
  get colors(): 256 | undefined {
    return runtimeForServerValue(this)?.connection.colors;
  }

  /**
   * The configuration file this server was pointed at, if any.
   *
   * ```ts
   * new Server({ configFile: "~/.tmux.conf" }).configFile;
   * ```
   *
   * ```ts
   * new Server({ configFile: "~/.tmux.conf" }).configFile;
   * ```
   */
  get configFile(): string | undefined {
    return runtimeForServerValue(this)?.connection.configFile;
  }

  /**
   * The socket name this server addresses, if it was named rather than pathed.
   *
   * ```ts
   * new Server({ socketName: "work" }).socketName; // "work"
   * ```
   *
   * ```ts
   * new Server({ socketName: "work" }).socketName; // "work"
   * ```
   */
  get socketName(): string | undefined {
    return runtimeForServerValue(this)?.connection.socketName;
  }

  /**
   * The socket path this server addresses, if it was given one.
   *
   * ```ts
   * new Server({ socketPath: "/tmp/tmux-1000/work" }).socketPath;
   * ```
   *
   * ```ts
   * new Server({ socketPath: "/tmp/tmux-1000/work" }).socketPath;
   * ```
   */
  get socketPath(): string | undefined {
    return runtimeForServerValue(this)?.connection.socketPath;
  }

  /**
   * The tmux executable this server runs.
   *
   * ```ts
   * new Server().tmuxBin; // "tmux"
   * ```
   *
   * ```ts
   * new Server().tmuxBin; // "tmux"
   * ```
   */
  get tmuxBin(): string {
    return runtimeForServerValue(this)?.connection.executable ?? "tmux";
  }

  /**
   * How this server renders in a log line or an error.
   *
   * A server is identified by the socket it talks to, so that is what the
   * description carries; without one the default rendering is `[object Object]`,
   * which says nothing about which of several servers a message is about.
   */
  toString(): string {
    return `Server(${this.socketPath ?? this.socketName ?? "default"})`;
  }

  /**
   * Stream tmux's control-mode notifications until the stream is disposed.
   *
   * A snapshot answers what is true now; this answers what changed. The stream
   * holds one `tmux -C attach-session` process for its lifetime, so it reports
   * events without polling and without a command per read.
   * That process is a tmux-visible attached client until the stream closes; it
   * affects client listings, attachment state, hooks, and related policy.
   *
   * ```ts
   * await using events = server.watch();
   * for await (const event of events) {
   *   if (event.kind === "window-add") console.log(event.windowId);
   * }
   * ```
   *
   * Requires a daemon of tmux 3.7 or newer: earlier servers can crash or hang
   * while a control client attaches. On an earlier daemon iterating the stream
   * raises {@link VersionTooLowError} and no client attaches; poll
   * {@link snapshot} there.
   *
   * The daemon's version is checked just before the client attaches, and an
   * attach cannot carry the version fence, so a daemon replaced in that window
   * is attached to; `-N` keeps the client from starting one.
   *
   * tmux sends a control client no pane output until it attaches, so this
   * attaches to a session; a server with no sessions has nothing to watch.
   *
   * Name that session with `target` when reading pane output. Structural
   * notifications reach the client wherever it attached, but output arrives
   * only for the attached session, and an untargeted watch lands on whichever
   * session tmux considers current. With two sessions on the server that is
   * silence rather than an error.
   */
  watch(options?: WatchOptions): TmuxEventStream {
    const runtime = runtimeForServer(this);
    refuseWithoutLocalTmux(runtime, "watch");
    return watchServer(runtime.connection, options, runtime.transport, () =>
      checkServerVersion(runtime),
    );
  }

  /**
   * Bind this server to one control-mode connection and return it.
   *
   * The returned server has the same API and shares one control connection for
   * events and daemon-lifetime tracking. Commands use ordinary tmux processes:
   * control mode cannot frame arbitrary command output truthfully when aliases
   * and waiting commands are allowed.
   * The connection has the attached-client lifecycle described by
   * {@link watch} until it closes.
   *
   * ```ts
   * await using live = await server.connect();
   * for await (const event of live.subscribe()) {
   *   if (event.kind === "window-add") {
   *     console.log((await live.snapshot()).windows.count());
   *   }
   * }
   * ```
   *
   * Requires a daemon of tmux 3.7 or newer, and rejects with
   * {@link VersionTooLowError} on an earlier one before any client attaches.
   *
   * The version check and the attach are two steps, as for {@link watch}.
   *
   * Each snapshot acquisition remains one atomic tmux invocation containing
   * its daemon identity read and all four listings. The first connected
   * snapshot also follows the observer authentication and version probes.
   */
  async connect(options?: ConnectOptions): Promise<ConnectedServer> {
    if (options !== undefined && "pauseAfterSeconds" in options) {
      throw new TypeError("pauseAfterSeconds belongs to Server.watch(), not Server.connect()");
    }
    for (const removed of ["maxCommandBytes", "maxPendingCommands"] as const) {
      if (options !== undefined && removed in options) {
        throw new TypeError(
          `${removed} was removed; Server.connect() observes events and commands use the server engine`,
        );
      }
    }
    const runtime = runtimeForServer(this);
    refuseWithoutLocalTmux(runtime, "connect");
    const commands = runtime.transport;
    const connection = new ControlConnection(
      runtime.connection,
      options,
      false,
      commands,
      undefined,
      () => checkServerVersion(runtime),
    );
    try {
      await connection.ready();
    } catch (error) {
      await connection.close();
      if (error instanceof VersionTooLowError) throw error;
      throw new LibTmuxError(
        error instanceof Error ? error.message : "tmux control mode could not attach",
        { cause: error },
      );
    }
    const connectedCommands: CommandTransport = observerBoundTransport({
      commands,
      connection: runtime.connection,
      observer: connection,
    });
    const boundRuntime = createRuntimeContext({
      connection: runtime.connection,
      connectionAlias: randomUUID() as ConnectionAlias,
      daemonEpoch: 0 as DaemonEpoch,
      endpointTransport: runtime.endpointTransport,
      ...(runtime.timeoutMs === undefined ? {} : { timeoutMs: runtime.timeoutMs }),
      transport: connectedCommands,
    });
    return createConnectedServer(boundRuntime, runtimeConstructors, connection);
  }

  /**
   * Acquire an immutable view of the server at this instant.
   *
   * Acquisition is the only step that talks to tmux. Everything reachable from
   * the returned value resolves locally, so traversal and filtering issue no
   * commands and an earlier snapshot keeps reporting its own instant.
   * `daemonIdentity` identifies the daemon captured with these collections.
   *
   * ```ts
   * const now = await server.snapshot();
   * now.daemonIdentity.pid;
   * now.windows.count();
   * ```
   */
  snapshot(options: SnapshotOptions = {}): Promise<ServerSnapshot> {
    return buildServerSnapshot(this, runtimeForServer(this), options.signal);
  }

  /**
   * Every session on the server, read now.
   *
   * This and its three siblings each take a snapshot of their own — one daemon
   * identity read and four listings per call — so calling several in a row
   * describes several different instants and pays for each. Inside a loop that
   * is an N+1: prefer one
   * {@link snapshot} and read `sessions`, `windows`, `panes`, and `clients`
   * off it, which is both cheaper and consistent.
   *
   * Save this complete program as `sessions.ts`. With Bun 1.4.2 or newer,
   * tmux 3.3a or newer, and `libtmux` installed, run `bun run sessions.ts`.
   * It creates and stops a private tmux server. A failed operation or cleanup
   * exits with an error; a cleanup error names the retained socket directory.
   *
   * ```ts
   * import { strict as assert } from "node:assert";
   * import { mkdtemp, readdir, rm } from "node:fs/promises";
   * import { tmpdir } from "node:os";
   * import { join } from "node:path";
   * import { Server, NoMatchError } from "libtmux";
   *
   * const directory = await mkdtemp(join(tmpdir(), "ltx-example-"));
   * const server = new Server({
   *   socketPath: join(directory, "tmux.sock"),
   *   configFile: "/dev/null",
   *   timeoutMs: 5_000,
   * });
   * const failures: unknown[] = [];
   * try {
   *   await server.newSession({ name: "prod-api", shellCommand: "cat" });
   *   await server.newSession({ name: "dev-api", shellCommand: "cat" });
   *   const sessions = await server.sessions();
   *   assert.equal(sessions.count(), 2);
   *   console.log(
   *     "sessions:",
   *     sessions
   *       .map((item) => item.name)
   *       .sort()
   *       .join(", "),
   *   );
   *   const prod = sessions.where({ name: { startsWith: "prod-" } }).one();
   *   assert.equal(prod.name, "prod-api");
   *   console.log("production:", prod.name);
   *   assert.equal(sessions.oneOrUndefined({ name: "missing" }), undefined);
   *   try {
   *     sessions.one({ name: "missing" });
   *     throw new Error("Expected the missing session to fail lookup");
   *   } catch (error) {
   *     if (!(error instanceof NoMatchError)) throw error;
   *     console.log("missing:", error.code);
   *   }
   * } catch (error) {
   *   failures.push(error);
   * } finally {
   *   try {
   *     if ((await readdir(directory)).includes("tmux.sock")) {
   *       await server.kill();
   *     }
   *     await rm(directory, { recursive: true });
   *   } catch (error) {
   *     failures.push(
   *       new Error(`Cleanup failed; inspect ${directory}`, { cause: error }),
   *     );
   *   }
   * }
   * if (failures.length > 0) {
   *   throw new AggregateError(failures, "Example failed");
   * }
   * ```
   */
  async sessions(): Promise<Selection<Session>> {
    return (await this.snapshot()).sessions;
  }

  /**
   * Every window on the server, including each placement of a linked window.
   *
   * Save this complete program as `windows.ts`. With Bun 1.4.2 or newer,
   * tmux 3.3a or newer, and `libtmux` installed, run `bun run windows.ts`.
   * It creates and stops a private tmux server. A failed operation or cleanup
   * exits with an error; a cleanup error names the retained socket directory.
   *
   * ```ts
   * import { strict as assert } from "node:assert";
   * import { mkdtemp, readdir, rm } from "node:fs/promises";
   * import { tmpdir } from "node:os";
   * import { join } from "node:path";
   * import { Server, MultipleMatchesError } from "libtmux";
   *
   * const directory = await mkdtemp(join(tmpdir(), "ltx-example-"));
   * const server = new Server({
   *   socketPath: join(directory, "tmux.sock"),
   *   configFile: "/dev/null",
   *   timeoutMs: 5_000,
   * });
   * const failures: unknown[] = [];
   * try {
   *   const session = await server.newSession({
   *     name: "home",
   *     windowName: "editor",
   *     shellCommand: "cat",
   *   });
   *   const guest = await server.newSession({
   *     name: "guest",
   *     windowName: "shell",
   *     shellCommand: "cat",
   *   });
   *   const window = await session.newWindow({
   *     name: "logs",
   *     shellCommand: "cat",
   *   });
   *   await window.link({ session: guest });
   *   const windows = await server.windows();
   *   const logs = windows.where({ name: "logs" });
   *   assert.equal(logs.count(), 2);
   *   console.log("logs placements:", logs.count());
   *   try {
   *     logs.one();
   *     throw new Error("Expected a linked window lookup to be ambiguous");
   *   } catch (error) {
   *     if (!(error instanceof MultipleMatchesError)) throw error;
   *     console.log("ambiguous:", error.code);
   *   }
   *   const placed = logs.one({ session: { is: { name: "home" } } });
   *   assert.equal(placed.id, window.id);
   *   console.log("selected placement:", placed.session?.name);
   *   console.log(
   *     "linked sessions:",
   *     placed.linkedSessions
   *       .map((item) => item.name)
   *       .sort()
   *       .join(", "),
   *   );
   * } catch (error) {
   *   failures.push(error);
   * } finally {
   *   try {
   *     if ((await readdir(directory)).includes("tmux.sock")) {
   *       await server.kill();
   *     }
   *     await rm(directory, { recursive: true });
   *   } catch (error) {
   *     failures.push(
   *       new Error(`Cleanup failed; inspect ${directory}`, { cause: error }),
   *     );
   *   }
   * }
   * if (failures.length > 0) {
   *   throw new AggregateError(failures, "Example failed");
   * }
   * ```
   */
  async windows(): Promise<Selection<Window>> {
    return (await this.snapshot()).windows;
  }

  /**
   * Every pane on the server.
   *
   * Save this complete program as `panes.ts`. With Bun 1.4.2 or newer,
   * tmux 3.3a or newer, and `libtmux` installed, run `bun run panes.ts`.
   * It creates and stops a private tmux server. A failed operation or cleanup
   * exits with an error; a cleanup error names the retained socket directory.
   *
   * ```ts
   * import { strict as assert } from "node:assert";
   * import { mkdtemp, readdir, rm } from "node:fs/promises";
   * import { tmpdir } from "node:os";
   * import { join } from "node:path";
   * import { Server, PaneDirection } from "libtmux";
   *
   * const directory = await mkdtemp(join(tmpdir(), "ltx-example-"));
   * const server = new Server({
   *   socketPath: join(directory, "tmux.sock"),
   *   configFile: "/dev/null",
   *   timeoutMs: 5_000,
   * });
   * const failures: unknown[] = [];
   * try {
   *   const session = await server.newSession({
   *     name: "work",
   *     windowName: "editor",
   *     shellCommand: "cat",
   *   });
   *   const pane = session.panes.one();
   *   await pane.split({
   *     direction: PaneDirection.Below,
   *     shellCommand: "cat",
   *   });
   *   const panes = await server.panes();
   *   assert.equal(panes.count(), 2);
   *   const active = panes.where({ active: true });
   *   assert.equal(active.count(), 1);
   *   console.log("panes:", panes.count(), "active:", active.count());
   *   for (const item of panes) {
   *     assert.equal(item.session?.name, "work");
   *     assert.equal(item.window?.name, "editor");
   *     console.log("location:", item.session?.name, item.window?.name);
   *   }
   * } catch (error) {
   *   failures.push(error);
   * } finally {
   *   try {
   *     if ((await readdir(directory)).includes("tmux.sock")) {
   *       await server.kill();
   *     }
   *     await rm(directory, { recursive: true });
   *   } catch (error) {
   *     failures.push(
   *       new Error(`Cleanup failed; inspect ${directory}`, { cause: error }),
   *     );
   *   }
   * }
   * if (failures.length > 0) {
   *   throw new AggregateError(failures, "Example failed");
   * }
   * ```
   */
  async panes(): Promise<Selection<Pane>> {
    return (await this.snapshot()).panes;
  }

  /**
   * Which daemon is answering on this socket right now.
   *
   * A socket path names a place, not a process. `kill-server` followed by a
   * restart puts a different daemon at the same path, and that daemon numbers
   * its panes from `%0` again — so a handle held across the restart names an
   * object that no longer exists, at an id something else now has. Comparing
   * this before and after is how a long-running caller can tell.
   *
   * A reachable daemon reports its identity even when it has no sessions. An
   * unreachable server rejects instead of returning an absent identity.
   *
   * ```ts
   * const before = await server.daemonIdentity();
   * const after = await server.daemonIdentity();
   * before.pid === after.pid;
   * ```
   */
  async daemonIdentity(options: SnapshotOptions = {}): Promise<DaemonIdentity> {
    const graph = await acquireServerGraph(runtimeForServer(this), options.signal);
    const identity = graph.capture.daemon;
    if (identity === undefined) {
      throw new LibTmuxError("live acquisition omitted the daemon identity");
    }
    return identity;
  }

  /**
   * Every client attached to the server.
   *
   * ```ts
   * const clients = await server.clients();
   * clients.map((entry) => entry.tty);
   * ```
   */
  async clients(): Promise<Selection<Client>> {
    return (await this.snapshot()).clients;
  }

  /**
   * Every server-scope option tmux currently reports.
   *
   * ```ts
   * const options = await server.showOptions();
   * options.get("escape-time");
   * ```
   */
  showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"server">> {
    return showOptions(runtimeForServer(this), "server", null, options);
  }

  /**
   * The option values that govern this server, own and inherited together.
   *
   * `showOptions` reports only what was set here, which for a fresh server is
   * often nothing. This resolves what it inherits as well, so an option has an
   * answer wherever it was actually set.
   *
   * ```ts
   * (await server.showResolvedOptions()).get("message-limit");
   * ```
   */
  showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"server">> {
    return showResolvedOptions(runtimeForServer(this), "server", null, options);
  }

  /**
   * Set a server-scope option.
   *
   * ```ts
   * await server.setOption("escape-time", "0");
   * ```
   */
  setOption(
    name: TmuxOptionInput<"server">,
    value: string,
    options?: SetOptionOptions,
  ): Promise<void> {
    return setOption(runtimeForServer(this), "server", null, name, value, options);
  }

  /**
   * Remove a server-scope option.
   *
   * ```ts
   * await server.unsetOption("escape-time");
   * ```
   */
  unsetOption(name: TmuxOptionInput<"server">): Promise<void> {
    return unsetOption(runtimeForServer(this), "server", null, name);
  }

  /**
   * Write a paste buffer to a file instead of reading it back.
   *
   * `showBuffer` returns the contents through this process; for a large buffer
   * that means holding it in memory to put it somewhere else. tmux writes the
   * file itself, on the machine tmux is running on.
   *
   * A file this call creates has mode 0600, whatever the umask, because the
   * buffer may hold a pane's text or a secret. This process makes it just
   * before tmux writes it, so a tmux server on another host, or run by another
   * user, cannot save to a path made here. A file that exists keeps its mode and
   * is replaced, or appended to with `append`. If tmux refuses the save, the
   * file this call created is removed; after a timeout or cancellation it stays,
   * because tmux may still write it. `#` in `path` is literal.
   *
   * ```ts
   * await server.saveBuffer("captured", "/tmp/build.log");
   * ```
   */
  saveBuffer(name: string, path: string, options?: SaveBufferOptions): Promise<void> {
    return saveBuffer(runtimeForServer(this), name, path, options);
  }

  /**
   * Read the defaults every session or window inherits.
   *
   * Most of tmux's options live here rather than on an object: a session that
   * has set nothing reports nothing, while the values actually governing it
   * are these. `history-limit` and `default-shell` are both global session
   * options and `remain-on-exit` a global window one; none of the three is
   * readable any other way.
   *
   * ```ts
   * const defaults = await server.showGlobalOptions("session");
   * defaults.get("default-shell");
   * ```
   */
  showGlobalOptions<Scope extends "session" | "window">(
    scope: Scope,
    options?: CommandOptions,
  ): Promise<TmuxOptionMap<Scope>> {
    return showOptions(runtimeForServer(this), scope, null, { ...options, global: true });
  }

  /**
   * Set a default every session or window inherits.
   *
   * ```ts
   * await server.setGlobalOption("session", "history-limit", "50000");
   * ```
   */
  setGlobalOption<Scope extends "session" | "window">(
    scope: Scope,
    name: TmuxOptionInput<Scope>,
    value: string,
    options?: SetOptionOptions,
  ): Promise<void> {
    return setOption(runtimeForServer(this), scope, null, name, value, {
      ...options,
      global: true,
    });
  }

  /**
   * Remove a default, so tmux falls back to its own built-in value.
   *
   * ```ts
   * await server.unsetGlobalOption("session", "history-limit");
   * ```
   */
  unsetGlobalOption<Scope extends "session" | "window">(
    scope: Scope,
    name: TmuxOptionInput<Scope>,
  ): Promise<void> {
    return unsetOption(runtimeForServer(this), scope, null, name, { global: true });
  }

  /**
   * Register a one-shot wait for a native hook or user event.
   *
   * Await registration before doing the work that fires the event. A wait
   * observes events from that point forward. Requires tmux 3.8 or newer.
   * Dispose the returned wait to cancel it and release its tmux client.
   * The raw transcript includes events the filter refused. Use
   * `payload: "fields"` for events with line-safe, stable field layouts.
   * A native force-wake can end a filtered wait with only rejected payloads.
   * Keep the waiter's native client free of external wake commands when
   * using its final payload as evidence that the filter matched.
   *
   * @throws VersionTooLowError when the daemon predates tmux 3.8.
   * @throws TmuxTransportError if registration is cancelled.
   *
   * ```ts
   * if (await server.versionAtLeast("3.8")) {
   *   const options = { payload: "fields", timeoutMs: 5_000 } as const;
   *   await using pending = await server.armEvent("@build-ready", options);
   *   await server.fireEvent("@build-ready", { target: pane.id });
   *   const ready = await pending.result;
   *   ready.fields?.get("pane");
   * }
   * ```
   */
  armEvent(name: string, options?: EventWaitOptions): Promise<ArmedEventWait> {
    return armEvent(runtimeForServer(this), name, options);
  }

  /**
   * Fire a user event whose payload identifies the tmux target.
   *
   * Requires tmux 3.8 or newer. tmux sends its own target fields to
   * registered waiters and hooks.
   *
   * @throws VersionTooLowError when the daemon predates tmux 3.8.
   * @throws ObjectNotFoundError if the explicitly named target has gone.
   *
   * ```ts
   * if (await server.versionAtLeast("3.8")) {
   *   await server.fireEvent("@build-ready", { target: pane.id });
   * }
   * ```
   */
  fireEvent(name: UserEventName, options?: EventFireOptions): Promise<void> {
    return fireEvent(runtimeForServer(this), name, options);
  }

  /**
   * Register an owned tmux format monitor.
   *
   * The first sample establishes a baseline. After that tmux samples once
   * per second and reports eligible changes to armed waits. Keep the handle
   * and dispose it when finished. Requires tmux 3.8 or newer.
   *
   * @throws VersionTooLowError when the daemon predates tmux 3.8.
   * @throws ObjectNotFoundError when the scope target does not exist.
   *
   * ```ts
   * if (await server.versionAtLeast("3.8")) {
   *   await using monitor = await server.createFormatMonitor({
   *     at: { scope: "pane", target: pane.id },
   *     format: "#{pane_title}",
   *     target: { pane: pane.id },
   *   });
   *   monitor.name;
   * }
   * ```
   */
  createFormatMonitor(options: CreateFormatMonitorOptions): Promise<FormatMonitor> {
    return createFormatMonitor(runtimeForServer(this), options);
  }

  /**
   * List monitors stored in one hook table.
   *
   * Without a scope this reads the global session table. Pass a session,
   * window or pane ID to inspect that object's table. Requires tmux 3.8 or
   * newer.
   *
   * ```ts
   * if (await server.versionAtLeast("3.8")) {
   *   const scope = { scope: "pane", target: pane.id } as const;
   *   const monitors = await server.showFormatMonitors(scope);
   *   monitors.map(({ name }) => name);
   * }
   * ```
   */
  showFormatMonitors(at?: FormatMonitorScope): Promise<readonly FormatMonitorInfo[]> {
    return showFormatMonitors(runtimeForServer(this), at);
  }

  /**
   * Read built-in hooks from tmux's two global hook tables and user hooks from the global session table.
   *
   * A hook is an array of commands, keyed by the name `setHook` takes, so
   * what was set reads back under the name it was set with. tmux prints each
   * element as `name[0]`, which composes with neither of the writers.
   *
   * ```ts
   * const hooks = await server.showHooks();
   * hooks.get("session-created")?.[0];
   * ```
   */
  showHooks(): Promise<ReadonlyMap<HookName<"server">, readonly string[]>> {
    return showHooks(runtimeForServer(this), "server");
  }

  /**
   * Bind a tmux command to a global hook.
   *
   * A hook holds a list of commands. Without `append` this writes the whole
   * list, so it replaces whatever the hook already ran.
   *
   * ```ts
   * await server.setHook("session-created", "display-message 'hello'");
   * await server.setHook("session-created", "display-message 'and this'", {
   *   append: true,
   * });
   * ```
   */
  setHook(
    name: HookBindingName<"server">,
    command: string,
    options?: SetHookOptions,
  ): Promise<void> {
    return setHook(runtimeForServer(this), "server", null, name, command, options);
  }

  /**
   * Remove a global hook.
   *
   * ```ts
   * await server.unsetHook("session-created");
   * ```
   */
  unsetHook(name: HookBindingName<"server">): Promise<void> {
    return unsetHook(runtimeForServer(this), "server", null, name);
  }

  /**
   * Check every planned window layout before setup scripts or mutations.
   *
   * Names accept unique abbreviations. Only version-sensitive layouts query the
   * daemon; a cold endpoint uses the selected client. Checksums, bounded tree
   * structure and pane counts are checked locally; tmux owns geometry and pruning.
   * Custom layouts are limited to 8192 characters and 256 classic groups.
   * JSON layouts require tmux 3.8 and permit at most 200 nested objects.
   *
   * @throws TypeError when a layout, pane count or version reply is invalid.
   * @throws TmuxCommandError when the daemon or client version cannot be read.
   * @throws TmuxTransportError when validation is cancelled or a version probe fails.
   *
   * ```ts
   * await server.validateLayouts([
   *   { layout: "even-h", panes: 2 },
   *   { layout: "tiled", panes: 1 },
   * ]);
   * ```
   */
  validateLayouts(
    layouts: readonly { readonly layout: string; readonly panes: number }[],
    options?: CommandOptions,
  ): Promise<void> {
    return validateLayouts(runtimeForServer(this), layouts, options);
  }

  /**
   * Library features and workarounds for the daemon currently answering.
   *
   * Each call verifies daemon identity. A restart invalidates the cached version
   * before the report is returned. The immutable result is advisory: later
   * operations still enforce their own requirements before sending commands.
   * This live read uses the ordinary observation transport: configured command
   * aliases and hooks retain their native effects. Use a trusted daemon
   * configuration. Snapshot capabilities require no additional I/O.
   * The catalogue includes native command, option and hook names from the
   * most recent supported release at or below the observed version.
   *
   * ```ts
   * const report = await server.capabilities();
   * if (report.features["program-run"].supported) {
   *   console.log("Managed programs available on tmux", report.version);
   * }
   * ```
   */
  capabilities(options: SnapshotOptions = {}): Promise<ServerCapabilities> {
    return acquireServerCapabilities(runtimeForServer(this), options.signal);
  }

  /**
   * The tmux version this server is running.
   *
   * The version is probed once per connection and cached with the rest of the
   * server's capabilities, so asking repeatedly costs nothing after the first.
   *
   * ```ts
   * const version = await server.version();
   * version.major; // 3
   * ```
   */
  async version(options: SnapshotOptions = {}): Promise<TmuxVersion> {
    return (await runtimeForServer(this).capabilities.bind(options.signal)).tmuxVersion;
  }

  /**
   * Whether this server is at least `minimum`, written the way tmux writes it.
   *
   * This is how a caller gates on a feature that arrived in a known release
   * without parsing `#{version}` themselves. A named development build such
   * as `next-3.9` has not shipped the release it names: it is at least
   * `3.8`, but not at least `3.9`. A candidate such as `X.Y-rcN` ranks the
   * same way, below `X.Y` and above the release before it. `minimum` must be a
   * form tmux prints, such as `3.7a`, or the call throws a `TypeError`.
   *
   * ```ts
   * if (await server.versionAtLeast("3.5")) {
   *   const command = "display-message 'a command failed'";
   *   await server.setHook("command-error", command);
   * }
   * ```
   */
  async versionAtLeast(minimum: string, options?: SnapshotOptions): Promise<boolean> {
    return tmuxVersionAtLeast(await this.version(options), parseTmuxVersion(minimum));
  }

  /**
   * Check whether the connected daemon provides a known format field.
   *
   * This reads daemon identity before using the version recorded for that
   * daemon. If tmux restarts during the read, it rebinds and tries once more.
   * A supported field can still be empty in a particular row. Like
   * {@link Server.capabilities}, the live read retains native aliases and hooks.
   *
   * @throws TypeError for an unknown format token.
   * @throws LibTmuxError if the daemon cannot be identified or changes repeatedly.
   * @throws VersionTooLowError if the daemon predates the library's minimum.
   * @throws TmuxServerRestartedError if a control observer reaches a different daemon.
   * @throws TmuxTransportError if transport fails or the supplied signal aborts it.
   *
   * ```ts
   * const support = await server.formatSupport("pane_output_generation");
   * if (support.supported) console.log(support.version);
   * ```
   */
  async formatSupport(
    token: FormatFieldName,
    options: SnapshotOptions = {},
  ): Promise<TmuxFormatSupport> {
    const field = lookupFormatField(token);
    if (field === undefined) throw new TypeError(`unknown tmux format field ${token}`);
    const version = await acquireServerVersion(runtimeForServer(this), options.signal);
    return Object.freeze({
      scope: field.scope,
      since: field.since.raw,
      supported: tmuxVersionAtLeast(version, field.since),
      version: version.raw,
    });
  }

  /**
   * Every variable in the server's global environment.
   *
   * A `null` value is tmux's `-NAME`: present, and marked for removal from any
   * process tmux starts.
   *
   * ```ts
   * const environment = await server.showEnvironment();
   * environment.get("EDITOR");
   * ```
   */
  showEnvironment(): Promise<ReadonlyMap<string, EnvironmentValue>> {
    return showEnvironment(runtimeForServer(this), "server", null);
  }

  /**
   * One variable from the server's global environment, or `undefined` when tmux carries no entry.
   *
   * ```ts
   * await server.getEnvironment("EDITOR"); // "vim", null, or undefined
   * ```
   */
  getEnvironment(name: string): Promise<EnvironmentValue | undefined> {
    return getEnvironment(runtimeForServer(this), "server", null, name);
  }

  /**
   * Set a variable in the server's global environment.
   *
   * ```ts
   * await server.setEnvironment("EDITOR", "vim");
   * ```
   */
  setEnvironment(name: string, value: string, options?: SetEnvironmentOptions): Promise<void> {
    return setEnvironment(runtimeForServer(this), "server", null, name, value, options);
  }

  /**
   * Drop a variable from the server's global environment entirely.
   *
   * ```ts
   * await server.unsetEnvironment("EDITOR");
   * ```
   */
  unsetEnvironment(name: string): Promise<void> {
    return unsetEnvironment(runtimeForServer(this), "server", null, name);
  }

  /**
   * Mark a variable in the server's global environment for removal from the environment of processes
   * tmux starts, leaving the entry in place.
   *
   * ```ts
   * await server.removeEnvironment("EDITOR");
   * ```
   */
  removeEnvironment(name: string): Promise<void> {
    return removeEnvironment(runtimeForServer(this), "server", null, name);
  }

  /**
   * Create a detached session and resolve it as a handle.
   *
   * Save this complete program as `new-session.ts`. With Bun 1.4.2 or newer,
   * tmux 3.3a or newer, and `libtmux` installed, run `bun run new-session.ts`.
   * It creates and stops a private tmux server. A failed operation or cleanup
   * exits with an error; a cleanup error names the retained socket directory.
   *
   * ```ts
   * import { strict as assert } from "node:assert";
   * import { mkdtemp, readdir, rm } from "node:fs/promises";
   * import { tmpdir } from "node:os";
   * import { join } from "node:path";
   * import { Server } from "libtmux";
   *
   * const directory = await mkdtemp(join(tmpdir(), "ltx-example-"));
   * const server = new Server({
   *   socketPath: join(directory, "tmux.sock"),
   *   configFile: "/dev/null",
   *   timeoutMs: 5_000,
   * });
   * const failures: unknown[] = [];
   * try {
   *   const session = await server.newSession({
   *     name: "work",
   *     windowName: "editor",
   *     shellCommand: "cat",
   *     startDirectory: directory,
   *     environment: { LIBTMUX_EXAMPLE: "ready" },
   *   });
   *   assert.equal(session.name, "work");
   *   assert.equal(session.windows.one().name, "editor");
   *   assert.equal(session.panes.one().currentPath, directory);
   *   console.log("created:", session.name, session.windows.one().name);
   *
   *   await server.newSession({ name: "review", groupWith: session.id });
   *   await session.newWindow({ name: "logs", shellCommand: "cat" });
   *   const snapshot = await server.snapshot();
   *   const review = snapshot.sessions.one({ name: "review" });
   *   assert.equal(review.windows.count(), 2);
   *   assert.equal(snapshot.sessions.one({ name: "work" }).windows.count(), 2);
   *   console.log(
   *     "grouped review windows:",
   *     review.windows
   *       .map((item) => item.name)
   *       .sort()
   *       .join(", "),
   *   );
   * } catch (error) {
   *   failures.push(error);
   * } finally {
   *   try {
   *     if ((await readdir(directory)).includes("tmux.sock")) {
   *       await server.kill();
   *     }
   *     await rm(directory, { recursive: true });
   *   } catch (error) {
   *     failures.push(
   *       new Error(`Cleanup failed; inspect ${directory}`, { cause: error }),
   *     );
   *   }
   * }
   * if (failures.length > 0) {
   *   throw new AggregateError(failures, "Example failed");
   * }
   * ```
   */
  newSession(options?: NewSessionOptions): Promise<Session> {
    return newSession(this, runtimeForServer(this), options);
  }

  /**
   * Terminate the tmux server and every session on it.
   *
   * Resolves once the original daemon has stopped accepting connections or a
   * successor answers on the socket. The wait shares the command timeout.
   *
   * ```ts
   * await server.kill();
   * ```
   *
   * @throws TmuxCommandError If tmux rejects `kill-server`.
   * @throws TmuxServerRestartedError If the daemon changes before the command runs.
   * @throws TmuxTransportError If tmux cannot be reached or shutdown cannot be confirmed.
   * @throws VersionTooLowError If the daemon is older than the supported minimum.
   */
  kill(): Promise<void> {
    return killServer(runtimeForServer(this));
  }

  /**
   * Whether a session with this name exists.
   *
   * The name is matched exactly, including one holding "." or ":". tmux
   * normally accepts a unique prefix as a session target, which would make
   * checking `work` answer yes for `workspace`; this method does not, and it
   * lists every session and compares in JavaScript rather than asking tmux
   * to resolve a target, since no target spelling is both exact and correct
   * for a name holding a target separator. No server running on the socket
   * answers `false`; any other failure to list sessions raises rather than
   * being read as "no such session".
   *
   * ```ts
   * if (!(await server.hasSession("work"))) {
   *   await server.newSession({ name: "work" });
   * }
   * ```
   */
  hasSession(name: string): Promise<boolean> {
    return hasSession(runtimeForServer(this), name);
  }

  /**
   * Run a tmux config file against this server.
   *
   * tmux does not expand `~` here. `source-file` joins a path that is not
   * absolute to the client's working directory and globs the result, so
   * `"~/.tmux.conf"` looks for a directory literally named `~`. Typing it at a
   * shell works because the shell expands it first; passing it as a string
   * never does.
   *
   * ```ts
   * await server.sourceFile(`${process.env["HOME"] ?? "."}/.tmux.conf`);
   * ```
   */
  sourceFile(path: string): Promise<void> {
    return sourceFile(runtimeForServer(this), path);
  }

  /**
   * Every command name the running tmux understands.
   *
   * ```ts
   * const commands = await server.listCommands();
   * commands.includes("new-window"); // true
   * ```
   */
  listCommands(): Promise<readonly string[]> {
    return listCommands(runtimeForServer(this));
  }

  /**
   * Fill a paste buffer from data fed through tmux's stdin.
   *
   * Use this over {@link Server.setBuffer} for anything large or binary: that
   * one passes its data as a command-line argument, and this one does not.
   *
   * ```ts
   * await server.loadBuffer("payload", new Uint8Array([0x68, 0x69]));
   * ```
   */
  loadBuffer(name: string, data: string | Uint8Array, options?: CommandOptions): Promise<void> {
    return loadBuffer(runtimeForServer(this), name, data, options);
  }

  /**
   * Put a string into a named paste buffer.
   *
   * Empty data stores nothing. tmux exits zero for `set-buffer -b name ""` and
   * creates no buffer at all, so the name a caller thinks they just wrote is
   * absent — and they learn that from whatever reads it next, which points at
   * the wrong call. Check before storing content that may be empty.
   *
   * ```ts
   * await server.setBuffer("greeting", "hello");
   * ```
   */
  setBuffer(name: string, data: string): Promise<void> {
    return setBuffer(runtimeForServer(this), name, data);
  }

  /**
   * Read a named paste buffer's contents.
   *
   * ```ts
   * const lines = await server.showBuffer("greeting");
   * lines[0]; // "hello"
   * ```
   */
  showBuffer(name: string): Promise<readonly string[]> {
    return showBuffer(runtimeForServer(this), name);
  }

  /**
   * Read a named paste buffer without decoding or splitting its bytes.
   *
   * Unlike {@link Server.showBuffer}, this preserves NUL, invalid UTF-8, line
   * endings, and trailing newlines.
   *
   * ```ts
   * const bytes = await server.showBufferBytes("payload");
   * bytes[0]; // 104
   * ```
   */
  showBufferBytes(name: string): Promise<Uint8Array> {
    return showBufferBytes(runtimeForServer(this), name);
  }

  /**
   * Every buffer name this server holds.
   *
   * ```ts
   * const names = await server.listBuffers();
   * names.length;
   * ```
   */
  listBuffers(): Promise<readonly string[]> {
    return listBuffers(runtimeForServer(this));
  }

  /**
   * Discard a named paste buffer.
   *
   * Requires tmux 3.4 or newer. Earlier releases can discard an unrelated
   * buffer when the named one is missing, so they raise
   * {@link VersionTooLowError} and discard nothing.
   *
   * ```ts
   * await server.deleteBuffer("greeting");
   * ```
   */
  deleteBuffer(name: string, options?: CommandOptions): Promise<void> {
    return deleteBuffer(runtimeForServer(this), name, options);
  }

  /**
   * Run a shell command through tmux and return whatever it printed.
   *
   * `signal` and `timeoutMs` bound this call's own wait; the tmux server owns
   * and runs `run-shell` itself, decoupled from this client, so neither one
   * stops the command - only this call's own promise settling early.
   *
   * Requires tmux 3.5 or newer. tmux 3.3a and 3.4 print a clientless
   * `run-shell`'s output to a view-mode pane, so they raise
   * {@link VersionTooLowError}; `cmd("run-shell", …)` runs the command there
   * without its output.
   *
   * ```ts
   * const lines = await server.runShell("echo hello");
   * lines[0]; // "hello"
   * ```
   */
  runShell(command: string, options?: RunShellOptions): Promise<readonly string[]> {
    return runShell(runtimeForServer(this), command, options);
  }

  /**
   * Start a program in a pane of its own and return it running.
   *
   * No shell parses `argv`: `["echo", "$HOME"]` prints `$HOME`, and `cd` or
   * a pipe needs `["sh", "-c", …]`. The program gets a real terminal, so a
   * full-screen program can be driven by keys; {@link SpawnOptions} says what
   * that means for pagers and prompts.
   *
   * The {@link Program} owns its pane, in a detached session of its own
   * unless `from` places it beside another pane: `await using` or
   * {@link Program.kill} ends the program and removes it, and tmux does once
   * this process stops renewing its lease, unless `orphanAfterMs` is `null`.
   * Like a child process, a running program keeps this process alive until it
   * ends.
   *
   * Keys go to the terminal at once. A program that reads lines, like `cat`,
   * reads them when it gets there; a full-screen one, like vim, can drop keys
   * that arrive before it has set up its terminal, so wait for its first
   * screen with {@link Pane.waitForText} before typing.
   *
   * Requires tmux 3.8 or newer, and raises {@link VersionTooLowError}
   * below it. Earlier releases have no exit event to wait on, and through
   * 3.7c a dead pane never closes the pipe `stream` reads.
   *
   * @throws TypeError, before tmux sees anything, for an `argv` that is not a
   * non-empty array of strings, a `startDirectory` that is not a string, or a
   * count out of its range or options that do not go together.
   *
   * ```ts
   * await using cat = await server.spawn(["cat"]);
   * await cat.pane.sendKeys("hello");
   * await cat.pane.sendKeys("C-d", { enter: false });
   * const { exitCode } = await cat.wait(); // 0
   * ```
   */
  async spawn(argv: readonly string[], options?: SpawnOptions): Promise<Program> {
    // Typed for run alone: nothing would read a spawn's stderr file.
    if (
      options !== undefined &&
      "separateStderr" in options &&
      options.separateStderr !== undefined
    ) {
      throw new TypeError("separateStderr is a run option; a spawn's stderr stays on its terminal");
    }
    return spawnProgram(this, runtimeForServer(this), argv, options, options?.signal);
  }

  /**
   * Run a program to completion in a pane of its own and return what it printed.
   *
   * The output is the terminal's, scrollback included, with nothing typed
   * before it. The pane is removed before this returns, whatever happened,
   * unless `keep` leaves it for a person to read. Without `from` its session
   * goes too, and a server with no other session then exits, unless its
   * `exit-empty` option is off; the next run starts it again.
   * `input` gives the program a stdin; otherwise it has only the terminal.
   * A program that never ran, because `argv[0]` was not found or is not
   * executable, or `startDirectory` could not be entered, rejects with
   * {@link ProgramStartError}, whose `exitCode` is a shell's 127 or 126.
   * A program still running at `timeoutMs` is ended, SIGTERM and then
   * SIGKILL, and the result has `timedOut` set, since the run owns the
   * program; one aborted through `signal` is ended and the call rejects.
   * Should this process die first, tmux itself ends the program and removes
   * its pane within `orphanAfterMs`, a minute by default.
   *
   * Requires tmux 3.8 or newer, like {@link Server.spawn}.
   *
   * @throws TypeError, before tmux sees anything, for an `argv` that is not a
   * non-empty array of strings, a `startDirectory` that is not a string, or a
   * count out of its range or options that do not go together.
   *
   * ```ts
   * const result = await server.run(["git", "--version"]);
   * result.success; // true
   * result.output.startsWith("git version"); // true
   * ```
   */
  run(argv: readonly string[], options?: RunOptions): Promise<ProgramResult> {
    return runProgram(this, runtimeForServer(this), argv, options);
  }

  /**
   * Run one command or another depending on a condition.
   *
   * ```ts
   * await server.ifShell("test -d /tmp", "display-message 'present'");
   * ```
   */
  ifShell(condition: string, command: string, options?: IfShellOptions): Promise<void> {
    return ifShell(runtimeForServer(this), condition, command, options);
  }

  /**
   * Whether the tmux server is reachable.
   *
   * A missing daemon, socket, or tmux executable answers false. Cancellation,
   * a command deadline, or an engine programming error still raises: none says
   * whether the server is alive.
   *
   * ```ts
   * if (await server.isAlive()) {
   *   await server.snapshot();
   * }
   * ```
   */
  isAlive(): Promise<boolean> {
    return isAlive(runtimeForServer(this));
  }

  /**
   * Assert the server is reachable, raising with tmux's reason if not.
   *
   * Every read already raises on an unreachable server, so this is not what
   * tells an empty result from a missing one — it is the assertion form of
   * {@link isAlive}, for a caller that wants the check and the reason without a
   * read to hang it on.
   *
   * ```ts
   * await server.checkAlive(); // throws when no tmux server is listening
   * ```
   */
  checkAlive(): Promise<void> {
    return checkAlive(runtimeForServer(this));
  }

  /**
   * Assert the server is reachable, raising with tmux's reason if not.
   *
   * @deprecated Use {@link checkAlive}. Exported in 0.1.x; no removal is scheduled.
   *
   * ```ts
   * await server.raiseIfDead(); // throws when no tmux server is listening
   * ```
   */
  raiseIfDead(): Promise<void> {
    return this.checkAlive();
  }

  /**
   * Run a tmux command this package does not model.
   *
   * The command uses the server's socket, environment, and deadline policy.
   *
   * ```ts
   * await server.cmd("list-keys", ["-T", "copy-mode"]);
   * ```
   *
   * A tmux refusal can give {@link TmuxCommandError} with tmux's stderr.
   * A timeout or cancellation raises {@link TmuxTransportError}.
   */
  cmd(
    command: string,
    args: readonly string[] = [],
    options?: CmdOptions,
  ): Promise<readonly string[]> {
    return runRawCommand(runtimeForServer(this), null, command, args, options);
  }
  /**
   * Run several tmux commands in order.
   *
   * The result is positional: `results[i]` holds what `commands[i]` printed,
   * empty for a command that prints nothing. Commands run as separate tmux
   * invocations because arbitrary command output has no alias-independent
   * delimiter.
   *
   * ```ts
   * const [[first], [second]] = await server.pipeline([
   *   ["new-window", "-d", "-P", "-F", "#{window_id}"],
   *   ["new-window", "-d", "-P", "-F", "#{window_id}"],
   * ]);
   * ```
   *
   * Not atomic. tmux runs the commands in order and stops at the first failure,
   * leaving everything before it applied; the error names the command that
   * failed. Take a {@link Server.snapshot} afterwards if you need to know what
   * survived.
   *
   */
  pipeline(
    commands: readonly (readonly string[])[],
    options?: CommandOptions,
  ): Promise<readonly (readonly string[])[]> {
    return runPipeline(runtimeForServer(this), commands, options);
  }

  /**
   * Run planned mutations in order, resolving each to what it made.
   *
   * The batched form of calling them one at a time: the same options go in and
   * the same handles come out as a {@link BatchResults} tuple. A batch runs
   * the mutations in order and resolves them from one final snapshot.
   *
   * ```ts
   * const [editor, logs] = await server.batch([
   *   session.plan.newWindow({ name: "editor" }),
   *   session.plan.newWindow({ name: "logs" }),
   * ]);
   * ```
   *
   * Not atomic, for the same reason {@link Server.pipeline} is not: tmux runs
   * them in order and stops at the first failure, leaving everything before it
   * applied.
   *
   * A plan belongs to the tmux server its handle came from and to the daemon
   * that handle was read from. A `Server` for another tmux server refuses it
   * with `TypeError`. Validation refuses a known restart with
   * {@link TmuxServerRestartedError}. Another `Server` over the same socket and
   * daemon runs the plan. Each command is guarded inside tmux, so a restart
   * mid-batch stops the commands meant for the previous daemon.
   * A copy of a plan, by spread or `.map`, is checked like the original. A plan
   * written by hand has no origin and runs here.
   *
   * A plan's own `signal` and `timeoutMs` bound its own command and combine
   * with `options`: either signal abandons the command, and the shorter
   * deadline applies. A plan's `timeoutMs: null` means no deadline of its own,
   * not "lift the batch's": it does not relax a deadline `options` names, and
   * relaxes only the server's default when `options` names none. Every
   * deadline is validated before the first command runs. A signal that has
   * already fired stops the batch before its command is sent.
   *
   * Validation throws its own error before any planned command runs. A later
   * failure gives {@link TmuxBatchError} with `phase` of `"command"`, `"snapshot"`
   * or `"resolve"` and the original failure in `cause`. `applied` counts
   * successful command replies. A timeout or cancellation can leave the
   * failing command's effects in tmux.
   *
   * A snapshot or resolver failure carries the full count. A snapshot from a
   * replacement daemon gives a {@link TmuxServerRestartedError} cause with
   * `delivery: "replied"`. A signal already aborted at the first command gives
   * `phase: "command"` and `applied: 0`. Only plans that read the snapshot need
   * it, so a batch of kills resolves even when it removed the last session.
   *
   * @throws TypeError for invalid arguments, plan origins, or deadlines.
   * @throws TmuxServerRestartedError for a known restart before dispatch.
   * @throws TmuxBatchError for command, snapshot, or resolver failures.
   */
  async batch<const T extends readonly PlannedOperation<unknown>[]>(
    operations: T,
    options?: CommandOptions,
  ): Promise<BatchResults<T>> {
    const plans = [...operations];
    const replies = await runPlans(runtimeForServer(this), plans, options);
    let phase: "snapshot" | "resolve" = "snapshot";
    try {
      const snapshot = plans.some((plan) => plan.needsSnapshot !== false)
        ? await this.snapshot(options?.signal === undefined ? {} : { signal: options.signal })
        : undefined;
      if (
        snapshot !== undefined &&
        replies.some(
          ({ daemon }, index) =>
            plans[index]?.needsSnapshot !== false &&
            daemon !== undefined &&
            !sameDaemon(daemon, snapshot.daemonIdentity),
        )
      ) {
        throw new TmuxServerRestartedError(
          "tmux restarted after the batch commands replied and before their results could be resolved",
          { delivery: "replied", subcommand: "batch" },
        );
      }
      phase = "resolve";
      return plans.map((plan, index) =>
        resolvePlan(plan, snapshot, replies[index]?.lines ?? []),
      ) as BatchResults<T>;
    } catch (error) {
      throw new TmuxBatchError(phase, replies.length, error);
    }
  }

  /**
   * Whether `other` is a handle addressing the same tmux server.
   *
   * Compared by the socket the connection resolves to rather than by object
   * identity, so a server constructed twice against one socket is equal to
   * itself. A socket *name* is not that socket: tmux resolves `-L work` under
   * `TMUX_TMPDIR`, so the same name with two different tmpdirs addresses two
   * different daemons, and this reports them as different. Absolute paths are
   * compared with `.`, `..` and doubled or trailing slashes removed; a symbolic
   * link, a relative path, and a name against the path it resolves to are
   * different addresses here. Accepts `unknown`
   * because the interesting comparisons are against values a caller has not
   * narrowed yet.
   *
   * ```ts
   * server.equals(new Server({ socketPath: server.socketPath ?? "" }));
   * ```
   */
  equals(other: unknown): boolean {
    const runtime = runtimeForServerValue(this);
    const otherRuntime = runtimeForServerValue(other);
    if (runtime === undefined || otherRuntime === undefined) return false;
    if (runtime === otherRuntime) return true;
    const address = serverAddress(runtime);
    return address !== undefined && address === serverAddress(otherRuntime);
  }
}

const runtimeConstructors: RuntimeConstructors = Object.freeze({
  client: Client.prototype,
  pane: Pane.prototype,
  server: Server.prototype,
  session: Session.prototype,
  window: Window.prototype,
});
