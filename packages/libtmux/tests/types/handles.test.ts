import type { CompleteFormatRow } from "../../src/_internal/codec/schemas.js";
import {
  materializeClientRecord,
  materializeProjectionMembers,
  materializeProjectionRecord,
} from "../../src/_internal/graph/materialize.js";
import type {
  GraphEntityRef,
  GraphRecordRef,
  NormalizedGraph,
} from "../../src/_internal/graph/model.js";
import type {
  ProjectionRecord,
  SelectionProjection,
} from "../../src/_internal/graph/projection_identity.js";
import type { LazyCapabilityBinding } from "../../src/_internal/runtime/capabilities.js";
import type { TmuxConnection } from "../../src/_internal/runtime/connection.js";
import type { RuntimeConstructors } from "../../src/_internal/runtime/constructors.js";
import {
  bindLogicalRef,
  createRuntimeContext,
  createServerWithRuntime,
  invalidateRuntimeEpoch,
  runtimeForServer,
  type RuntimeContext,
  type RuntimeContextOptions,
} from "../../src/_internal/runtime/context.js";
import {
  entityRefForHandle,
  logicalRefForHandle,
  snapshotForHandle,
  winlinkRefForHandle,
} from "../../src/_internal/runtime/live_handle.js";
import type {
  ModelForKind,
  ModelKind,
  NominalModel,
} from "../../src/_internal/runtime/model_kind.js";
import type { CommandTransport } from "../../src/_internal/transport/types.js";
import * as clientModule from "../../src/client.js";
import { Client } from "../../src/client.js";
import type {
  CommandOptions,
  CommandResult,
  ConnectionAlias,
  DaemonEpoch,
  LogicalRef,
  PaneId,
  SafeInteger,
  SessionId,
  TmuxInvocationObserver,
  WindowId,
} from "../../src/common.js";
import type { TmuxEngine } from "../../src/engine.js";
import type {
  AliasedFields,
  ClientAliasMap,
  PaneAliasMap,
  RowWithIdentities,
  SessionAliasMap,
  WindowAliasMap,
} from "../../src/field_types.js";
import {
  PaneSet,
  type PaneSetOutcome,
  PaneTail,
  type TmuxBuiltinOptionName,
  type TmuxOptionMap,
  type TmuxOptionName,
} from "../../src/index.js";
import * as paneModule from "../../src/pane.js";
import { Pane } from "../../src/pane.js";
import type { Selection } from "../../src/selection.js";
import * as serverModule from "../../src/server.js";
import { Server, type ServerOptions } from "../../src/server.js";
import * as sessionModule from "../../src/session.js";
import { Session } from "../../src/session.js";
import {
  isSplitSize,
  splitSize,
  type PlannedOperation,
  type SnapshotOptions,
  type SplitCellSize,
  type SplitOptions,
  type SplitPercentage,
  type SplitSize,
  type TextLocatorResult,
} from "../../src/types.js";
import * as windowModule from "../../src/window.js";
import { Window } from "../../src/window.js";
import type { Equal, Expect } from "./assert.js";

type _ServerOptionIsScoped = Expect<
  Equal<"escape-time" extends TmuxBuiltinOptionName<"server"> ? true : false, true>
>;
type _SessionOptionExcludesServer = Expect<
  Equal<"escape-time" extends TmuxOptionName<"session"> ? true : false, false>
>;
type _UserOption = Expect<
  Equal<"@stage cost*" extends TmuxOptionName<"pane"> ? true : false, true>
>;
type _ArrayElement = Expect<
  Equal<"command-alias[2]" extends TmuxOptionName<"server"> ? true : false, true>
>;
type _ReadSessionOptions = Expect<
  Equal<ReturnType<Session["showOptions"]>, Promise<TmuxOptionMap<"session">>>
>;

type ExpectedServerOptions = {
  readonly colors?: 256;
  readonly configFile?: string;
  // The public seam: an engine supplied here runs every command, so its type is
  // part of the API rather than an internal one that happens to be reachable.
  readonly engine?: TmuxEngine;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly maxInFlight?: number;
  // The other public seam, and the reason the no-op logger and warning sink
  // that used to sit in the runtime are gone: this one is reachable.
  readonly onInvocation?: TmuxInvocationObserver;
  readonly timeoutMs?: number | null;
  readonly tmuxBin?: string;
} & (
  | {
      readonly socketName?: string;
      readonly socketPath?: never;
    }
  | {
      readonly socketName?: never;
      readonly socketPath?: string;
    }
);

type ExpectedRuntimeContextOptions = {
  readonly connection: TmuxConnection;
  readonly connectionAlias: ConnectionAlias;
  readonly daemonEpoch: DaemonEpoch;
  readonly engine?: CommandTransport;
  readonly endpointTransport?: CommandTransport;
  readonly timeoutMs?: number;
  readonly transport: CommandTransport;
};

type ExpectedRuntimeContext = {
  readonly capabilities: LazyCapabilityBinding;
  readonly connection: TmuxConnection;
  readonly connectionAlias: ConnectionAlias;
  readonly daemonEpoch: DaemonEpoch;
  readonly engine: CommandTransport | undefined;
  readonly endpointTransport: CommandTransport;
  readonly timeoutMs: number | undefined;
  readonly transport: CommandTransport;
};

type Child = Client | Pane | Session | Window;
type ProjectedChild = Client | Pane | Session | Window;
type _ServerOptions = Expect<Equal<ServerOptions, ExpectedServerOptions>>;
type _ServerConstructor = Expect<
  Equal<ConstructorParameters<typeof Server>, [options?: ServerOptions]>
>;
type _ServerHasNoOpenSelector = Expect<
  Equal<"open" extends keyof typeof Server ? true : false, false>
>;
type _ServerHasNoEngineAccessor = Expect<
  Equal<"engine" extends keyof Server ? true : false, false>
>;
const cells = splitSize(20);
const percentage = splitSize("30%");
// @ts-expect-error authenticate dynamic text with isSplitSize first.
splitSize("banana");

type _SplitSize = Expect<Equal<SplitOptions["size"], SplitSize | undefined>>;
type _SplitCellProof = Expect<Equal<typeof cells, SplitCellSize>>;
type _SplitPercentageProof = Expect<Equal<typeof percentage, SplitPercentage>>;
type _SplitSizeGuard = Expect<Equal<typeof isSplitSize, (value: unknown) => value is SplitSize>>;
type _SplitSizeRefusesBareNumber = Expect<
  Equal<number extends SplitOptions["size"] ? true : false, false>
>;
type _SplitSizeTakesBoundaries = Expect<
  Equal<"0%" | "9%" | "10%" | "99%" | "100%" extends SplitOptions["size"] ? true : false, true>
>;
type _SplitSizeRefusesOverflow = Expect<
  Equal<"101%" extends SplitOptions["size"] ? true : false, false>
>;
type _SplitSizeRefusesHex = Expect<
  Equal<"0x1%" extends SplitOptions["size"] ? true : false, false>
>;
type _SplitSizeRefusesLeadingZero = Expect<
  Equal<"01%" extends SplitOptions["size"] ? true : false, false>
>;
type _SplitSizeRefusesNegativeZero = Expect<
  Equal<"-0%" extends SplitOptions["size"] ? true : false, false>
>;
type _ServerFields = Expect<
  Equal<
    Pick<Server, "colors" | "configFile" | "socketName" | "socketPath" | "tmuxBin">,
    {
      readonly colors: 256 | undefined;
      readonly configFile: string | undefined;
      readonly socketName: string | undefined;
      readonly socketPath: string | undefined;
      readonly tmuxBin: string;
    }
  >
>;

type _ClientModule = Expect<Equal<keyof typeof clientModule, "Client">>;
type _PaneModule = Expect<
  Equal<keyof typeof paneModule, "Pane" | "waitForAllPaneText" | "waitForAnyPaneText">
>;
type _SessionModule = Expect<Equal<keyof typeof sessionModule, "Session">>;
type _WindowModule = Expect<Equal<keyof typeof windowModule, "Window">>;
type _ServerModule = Expect<Equal<keyof typeof serverModule, "Server">>;

type _ClientSnapshot = Expect<Equal<Client["format"], RowWithIdentities<"client_name">>>;
type _PaneSnapshot = Expect<
  Equal<Pane["format"], RowWithIdentities<"pane_id" | "session_id" | "window_id" | "window_index">>
>;
type _SessionSnapshot = Expect<Equal<Session["format"], RowWithIdentities<"session_id">>>;
type _WindowSnapshot = Expect<
  Equal<Window["format"], RowWithIdentities<"session_id" | "window_id" | "window_index">>
>;

type _SessionAliases = Expect<
  Equal<Pick<Session, "id" | "name">, { readonly id: SessionId; readonly name: string | null }>
>;
// `window_index` is guaranteed and authenticated before graph construction;
// `window_id` keeps its `@` and stays text.
type _WindowAliases = Expect<
  Equal<
    Pick<Window, "id" | "index" | "name">,
    { readonly id: WindowId; readonly index: SafeInteger; readonly name: string | null }
  >
>;
type _PaneAliases = Expect<
  Equal<
    Pick<Pane, "id" | "currentCommand">,
    { readonly id: PaneId; readonly currentCommand: string | null }
  >
>;
type _WindowPlacementIds = Expect<
  Equal<Pick<Window["format"], "session_id">, { readonly session_id: SessionId }>
>;
type _PanePlacementIds = Expect<
  Equal<
    Pick<Pane["format"], "session_id" | "window_id">,
    { readonly session_id: SessionId; readonly window_id: WindowId }
  >
>;
type _ClientDecodedFields = Expect<
  Equal<Pick<Client, keyof ClientAliasMap>, AliasedFields<Client["format"], ClientAliasMap>>
>;
type _PaneDecodedFields = Expect<
  Equal<Pick<Pane, keyof PaneAliasMap>, AliasedFields<Pane["format"], PaneAliasMap>>
>;
type _SessionDecodedFields = Expect<
  Equal<Pick<Session, keyof SessionAliasMap>, AliasedFields<Session["format"], SessionAliasMap>>
>;
type _WindowDecodedFields = Expect<
  Equal<Pick<Window, keyof WindowAliasMap>, AliasedFields<Window["format"], WindowAliasMap>>
>;

// A de-stuttered scalar never shadows a relation or an operation.
type _ClientSessionIsRelation = Expect<Equal<Client["session"], Session | undefined>>;
type _ClientSessionScalar = Expect<Equal<Client["clientSession"], string | null>>;
// tmux exposes both `pid` and `pane_pid`, so the pane keeps the longer name.
// Both decode to authenticated integers; the text stays on `format`.
type _PanePid = Expect<Equal<Pane["panePid"], SafeInteger | null>>;
type _ServerPid = Expect<Equal<Pane["serverPid"], SafeInteger | null>>;
// tmux's bare `pid` is the server's, so no handle offers it as its own.
type _NoBareServerName = Expect<
  Equal<Extract<keyof Pane | keyof Client, "pid" | "uid" | "user">, never>
>;
type _PaneRawPid = Expect<Equal<Pane["format"]["pane_pid"], string | null>>;
// An empty field is `null`; a relation with nothing there is `undefined`.
type UndefinedFields<Handle> = Handle extends unknown
  ? {
      [Name in keyof Handle]: undefined extends Handle[Name]
        ? Exclude<Handle[Name], undefined> extends Child
          ? never
          : Name
        : never;
    }[keyof Handle]
  : never;
type NullRelations<Handle> = Handle extends unknown
  ? {
      [Name in keyof Handle]: null extends Handle[Name]
        ? [Extract<Handle[Name], Child>] extends [never]
          ? never
          : Name
        : never;
    }[keyof Handle]
  : never;
type _AbsentFieldIsNull = Expect<Equal<UndefinedFields<Child>, never>>;
type _AbsentRelationIsUndefined = Expect<Equal<NullRelations<Child>, never>>;
interface MixedAbsence {
  readonly field: string | undefined;
  readonly relation: Pane | null;
  readonly sound: Pane | undefined;
}
type _FindsUndefinedField = Expect<Equal<UndefinedFields<MixedAbsence | Pane>, "field">>;
type _FindsNullRelation = Expect<Equal<NullRelations<MixedAbsence | Pane>, "relation">>;
type _PaneActive = Expect<Equal<Pane["active"], boolean | null>>;
type _SessionCreated = Expect<Equal<Session["created"], Date | null>>;

// Cross-model tokens are available on the complete row.
type _SessionPanePid = Expect<Equal<Session["format"]["pane_pid"], string | null>>;
type _SessionNameAlias = Expect<Equal<Session["name"], string | null>>;
// @ts-expect-error pane fields are not session handle properties.
type _ForeignPanePid = Session["panePid"];
// @ts-expect-error session fields are not pane handle properties.
type _ForeignSessionName = Pane["sessionName"];
// @ts-expect-error client fields are not window handle properties.
type _ForeignClientPid = Window["clientPid"];
// @ts-expect-error pane fields are not client handle properties.
type _ForeignPaneZ = Client["paneZ"];

type _ServerEquals = Expect<Equal<Server["equals"], (other: unknown) => boolean>>;
type _ClientEquals = Expect<Equal<Client["equals"], (other: unknown) => boolean>>;
type _PaneEquals = Expect<Equal<Pane["equals"], (other: unknown) => boolean>>;
type _SessionEquals = Expect<Equal<Session["equals"], (other: unknown) => boolean>>;
type _WindowEquals = Expect<Equal<Window["equals"], (other: unknown) => boolean>>;

type _SessionWindows = Expect<Equal<Session["windows"], Selection<Window>>>;
type _SessionPanes = Expect<Equal<Session["panes"], Selection<Pane>>>;
type _WindowSession = Expect<Equal<Window["session"], Session | undefined>>;
type _PaneWindow = Expect<Equal<Pane["window"], Window | undefined>>;

// A refreshed handle is the same kind as its receiver, so a caller never has to
// re-narrow what it already knew.
type _ClientRefreshed = Expect<Equal<Client["refreshed"], () => Promise<Client>>>;
type _PaneRefreshed = Expect<Equal<Pane["refreshed"], () => Promise<Pane>>>;
type _SessionRefreshed = Expect<
  Equal<Session["refreshed"], (options?: SnapshotOptions) => Promise<Session>>
>;
type _WindowRefreshed = Expect<
  Equal<Window["refreshed"], (options?: SnapshotOptions) => Promise<Window>>
>;

// `sameTmuxIdAs` takes its own model rather than `unknown`: comparing raw ids
// across models is a question with no useful answer, and the type says so.
type _PaneSameId = Expect<Equal<Pane["sameTmuxIdAs"], (other: Pane) => boolean>>;
type _SessionSameId = Expect<Equal<Session["sameTmuxIdAs"], (other: Session) => boolean>>;
type _WindowSameId = Expect<Equal<Window["sameTmuxIdAs"], (other: Window) => boolean>>;

type _ModelKind = Expect<Equal<ModelKind, "client" | "pane" | "server" | "session" | "window">>;
type _ClientForKind = Expect<Equal<ModelForKind<"client">, Client>>;
type _PaneForKind = Expect<Equal<ModelForKind<"pane">, Pane>>;
type _ServerForKind = Expect<Equal<ModelForKind<"server">, Server>>;
type _SessionForKind = Expect<Equal<ModelForKind<"session">, Session>>;
type _WindowForKind = Expect<Equal<ModelForKind<"window">, Window>>;
type _AllNominalModels = Expect<Equal<NominalModel<ModelKind>, Child | Server>>;

type StructuralSession = RowWithIdentities<"session_id"> & {
  readonly equals: (other: unknown) => boolean;
  readonly server: Server;
};
type StructuralServer = {
  readonly colors: 256 | undefined;
  readonly configFile: string | undefined;
  readonly equals: (other: unknown) => boolean;
  readonly socketName: string | undefined;
  readonly socketPath: string | undefined;
  readonly tmuxBin: string;
};
type _BindLogicalRef = Expect<
  Equal<typeof bindLogicalRef, (runtime: RuntimeContext, value: unknown) => Promise<LogicalRef>>
>;
type _RuntimeContext = Expect<Equal<RuntimeContext, ExpectedRuntimeContext>>;
type _RuntimeContextOptions = Expect<Equal<RuntimeContextOptions, ExpectedRuntimeContextOptions>>;
type _CreateRuntimeContext = Expect<
  Equal<typeof createRuntimeContext, (options: RuntimeContextOptions) => RuntimeContext>
>;
type _CreateServerWithRuntime = Expect<
  Equal<
    typeof createServerWithRuntime,
    (runtime: RuntimeContext, constructors: RuntimeConstructors) => Server
  >
>;
type _InvalidateRuntimeEpoch = Expect<
  Equal<typeof invalidateRuntimeEpoch, (runtime: RuntimeContext) => DaemonEpoch>
>;
type _RuntimeForServer = Expect<Equal<typeof runtimeForServer, (server: Server) => RuntimeContext>>;

type _MaterializeProjectionRecord = Expect<
  Equal<
    typeof materializeProjectionRecord,
    (
      server: Server,
      projection: SelectionProjection,
      graph: NormalizedGraph,
      record: ProjectionRecord,
    ) => Promise<ProjectedChild>
  >
>;
type _MaterializeProjectionMembers = Expect<
  Equal<
    typeof materializeProjectionMembers,
    (
      server: Server,
      projection: SelectionProjection,
      graph: NormalizedGraph,
    ) => Promise<readonly ProjectedChild[]>
  >
>;
type _MaterializeClientRecord = Expect<
  Equal<
    typeof materializeClientRecord,
    (server: Server, graph: NormalizedGraph, record: GraphRecordRef) => Promise<Client>
  >
>;
type _EntityRefForHandle = Expect<
  Equal<typeof entityRefForHandle, (handle: Child) => GraphEntityRef>
>;
type _LogicalRefForHandle = Expect<
  Equal<typeof logicalRefForHandle, (handle: Pane | Session | Window) => LogicalRef>
>;
type _SnapshotForHandle = Expect<
  Equal<typeof snapshotForHandle, (handle: Child) => CompleteFormatRow>
>;
type _WinlinkRefForHandle = Expect<
  Equal<
    typeof winlinkRefForHandle,
    (handle: Child) => import("../../src/_internal/graph/refs.js").WinlinkRef | null
  >
>;

declare const graph: NormalizedGraph;
declare const projectionRecord: ProjectionRecord;
declare const server: Server;
declare const serverOptions: ServerOptions;
declare const session: Session;
declare const structuralServer: StructuralServer;
declare const structuralSession: StructuralSession;
declare const window: Window;

new Server();
new Server(serverOptions);

// @ts-expect-error child handles can only be materialized internally.
new Client();
// @ts-expect-error child handles can only be materialized internally.
new Pane();
// @ts-expect-error child handles can only be materialized internally.
new Session();
// @ts-expect-error child handles can only be materialized internally.
new Window();

// @ts-expect-error child ownership is readonly.
session.server = server;
// @ts-expect-error all complete-row scalar getters are readonly.
session.session_name = "changed";
// @ts-expect-error Server option snapshots are readonly.
server.socketName = "changed";
// @ts-expect-error ServerOptions are readonly.
serverOptions.tmux_bin = "changed";

// @ts-expect-error complete structural rows are not nominal Session handles.
const _asSession: Session = structuralSession;
// @ts-expect-error public Server shape is not an authentic Server instance.
const _asServer: Server = structuralServer;
// @ts-expect-error model classes remain nominal despite identical scalar surfaces.
const _asPane: Pane = session;
// @ts-expect-error model classes remain nominal despite identical scalar surfaces.
const _asClient: Client = window;

// @ts-expect-error criteria scalars are not authenticated graph-record evidence.
void materializeClientRecord(server, graph, projectionRecord.scalars);

// The escape hatch takes a command with optional arguments.
export const commandOutput: Promise<readonly string[]> = server.cmd("list-sessions");
void server.cmd("list-panes", ["-a"]);
// @ts-expect-error reads go through a snapshot, not the server handle.
type _MissingRead = Server["read"];
// @ts-expect-error a server is constructed, not made by a static factory.
type _MissingCreate = (typeof Server)["create"];
// @ts-expect-error the environment factory is Session.fromEnv.
type _MissingFromEnv = (typeof Server)["from_env"];
// @ts-expect-error selection is reached from a snapshot, not the server handle.
type _MissingSelect = Server["select"];
// @ts-expect-error criteria belong to a Selection, not to a handle.
type _MissingWhere = Session["where"];
// @ts-expect-error on_init is not a constructor option.
new Server({ on_init: () => undefined });
// The options these two replaced are gone, and asserting on a deleted type
// name would satisfy `@ts-expect-error` with "cannot find name" rather than
// with the rejection it claims to prove. This is the live one.
// @ts-expect-error an observer is a function, not a sink object.
new Server({ onInvocation: { warn: () => undefined } });

export type {
  _AllNominalModels,
  _BindLogicalRef,
  _ClientEquals,
  _ClientForKind,
  _ClientModule,
  _ClientSnapshot,
  _CreateRuntimeContext,
  _CreateServerWithRuntime,
  _EntityRefForHandle,
  _InvalidateRuntimeEpoch,
  _LogicalRefForHandle,
  _MaterializeClientRecord,
  _MaterializeProjectionMembers,
  _MaterializeProjectionRecord,
  _ModelKind,
  _PaneEquals,
  _PaneForKind,
  _PaneModule,
  _PaneSnapshot,
  _RuntimeForServer,
  _RuntimeContext,
  _RuntimeContextOptions,
  _ServerConstructor,
  _ServerEquals,
  _ServerFields,
  _ServerForKind,
  _ServerModule,
  _ServerOptions,
  _SessionEquals,
  _SessionForKind,
  _SessionModule,
  _SessionSnapshot,
  _SnapshotForHandle,
  _WindowEquals,
  _WindowForKind,
  _WindowModule,
  _WindowSnapshot,
  _WinlinkRefForHandle,
};

/**
 * Cancellation belongs to every operation that takes options, not to whichever
 * one happened to get it first. An asymmetric API is worse than a uniform gap:
 * a caller learns the rule on one method and it fails on the next.
 */
declare const cancelPane: Pane;
declare const cancelWindow: Window;
declare const cancelSession: Session;
declare const cancelServer: Server;
declare const abort: AbortSignal;

export const cancellable: readonly Promise<unknown>[] = [
  cancelPane.locateText("ready", { signal: abort }),
  cancelPane.capture({ signal: abort }),
  cancelPane.captureBounded({ byteLimit: 1_000, lineLimit: 1, signal: abort }),
  cancelPane.sendKeys("x", { signal: abort }),
  cancelPane.split({ signal: abort }),
  cancelPane.resize({ signal: abort, width: 10 }),
  cancelPane.respawn("true", { signal: abort }),
  cancelPane.joinTo("@1", { signal: abort }),
  cancelPane.setOption("a", "b", { signal: abort }),
  cancelWindow.split({ signal: abort }),
  cancelWindow.move({ signal: abort }),
  cancelSession.newWindow({ signal: abort }),
  cancelServer.snapshot({ signal: abort }),
  cancelServer.newSession({ signal: abort }),
  cancelServer.runShell("true", { signal: abort }),
  cancelServer.ifShell("true", "true", { signal: abort }),
];

export const boundable: readonly Promise<unknown>[] = [
  cancelPane.locateText("ready", { timeoutMs: 500 }),
  cancelPane.capture({ timeoutMs: 1_000 }),
  cancelPane.captureBounded({ byteLimit: 1_000, lineLimit: 1, timeoutMs: 1_000 }),
  cancelPane.sendKeys("x", { timeoutMs: 1_000 }),
  cancelServer.newSession({ timeoutMs: 1_000 }),
];

declare const hookServer: Server;
declare const hookSession: Session;
declare const hookPane: Pane;
declare const hookWindow: Window;
void hookServer.setHook("window-renamed", "display-message hi");
void hookSession.setHook("after-new-window[4]", "display-message hi");
void hookPane.setHook("@custom", "display-message hi");
void hookWindow.setHook("pane-title-changed", "display-message hi");
// @ts-expect-error The pane cannot store a session hook.
void hookPane.setHook("after-new-window", "display-message hi");
// @ts-expect-error Built-in hooks use their full names.
void hookServer.setHook("window-renmaed", "display-message hi");
// @ts-expect-error The session's hook map has no window hook key.
void hookSession.showHooks().then((hooks) => hooks.get("window-renamed"));

// A plan carries the two options its direct call honours, and says whether it
// needs the batch's final snapshot to resolve.
type _PlanCarriesOptions = Expect<
  Equal<
    PlannedOperation<unknown>["options"],
    Pick<CommandOptions, "signal" | "timeoutMs"> | undefined
  >
>;
type _PlanDeclaresSnapshot = Expect<
  Equal<PlannedOperation<unknown>["needsSnapshot"], boolean | undefined>
>;
export const plannedWithOptions: readonly PlannedOperation<unknown>[] = [
  cancelSession.plan.newWindow({ signal: abort, timeoutMs: 1_000 }),
  cancelWindow.plan.split({ signal: abort, timeoutMs: 1_000 }),
];

// A plan that declares `needsSnapshot: false` is resolved without a snapshot,
// so reading one is a compile error rather than a crash on `undefined`.
export const snapshotFree: PlannedOperation<void> = {
  argv: ["kill-session"],
  needsSnapshot: false,
  // @ts-expect-error a snapshot-free resolver is handed none
  resolve: (snapshot) => snapshot.sessions.count(),
};
export const snapshotFreeIgnoring: PlannedOperation<void> = {
  argv: ["kill-session"],
  needsSnapshot: false,
  resolve: () => undefined,
};
export const snapshotReading: PlannedOperation<number> = {
  argv: ["list-sessions"],
  resolve: (snapshot) => snapshot.sessions.count(),
};

// Mixed plans keep their own result type through `batch`.
export const mixedBatch = cancelServer.batch([
  cancelSession.plan.kill(),
  cancelSession.plan.newWindow(),
  cancelWindow.plan.split(),
  snapshotReading,
]);
type _MixedBatchResult = Expect<Equal<Awaited<typeof mixedBatch>, [void, Window, Pane, number]>>;

// A plan describes a command without running it, so it cannot be fed stdin.
export const refusedStdin = [
  // @ts-expect-error stdin belongs to a direct call
  cancelSession.plan.newWindow({ stdin: "x" }),
  // @ts-expect-error stdin belongs to a direct call
  cancelWindow.plan.split({ stdin: "x" }),
  // @ts-expect-error stdin belongs to a direct call
  cancelPane.plan.split({ stdin: "x" }),
];

// @ts-expect-error Bounded capture accepts a deadline or signal for the read.
void cancelPane.captureBounded({ byteLimit: 1_000, lineLimit: 1, stdin: "text" });

const paneGroup = new PaneSet([cancelPane, cancelPane] as const);
export const groupCaptures: Promise<readonly PaneSetOutcome<readonly string[]>[]> =
  paneGroup.capture({ signal: abort, timeoutMs: 100 });
export const groupSubmissions: Promise<readonly PaneSetOutcome<undefined>[]> = paneGroup.sendKeys(
  "go",
  {
    literal: true,
    enter: false,
    signal: abort,
  },
);
type CaptureSlot = Awaited<typeof groupCaptures>[number];
type CompleteSlot = Extract<CaptureSlot, { status: "complete" }>;
type FailedSlot = Extract<CaptureSlot, { status: "failed" }>;
type SkippedSlot = Extract<CaptureSlot, { status: "skipped" }>;
type UnknownSlot = Extract<CaptureSlot, { status: "unknown" }>;
type _CompleteReply = Expect<Equal<CompleteSlot["delivery"], "replied">>;
type _CompleteResult = Expect<Equal<CompleteSlot["result"], CommandResult>>;
type _CompleteCapture = Expect<Equal<CompleteSlot["value"], readonly string[]>>;
type _FailedDelivery = Expect<Equal<FailedSlot["delivery"], "not_started" | "replied">>;
type _FailedError = Expect<Equal<Pick<FailedSlot, "error">, { readonly error: unknown }>>;
type _FailedValue = Expect<Equal<FailedSlot["value"], undefined>>;
type _SkippedDelivery = Expect<Equal<SkippedSlot["delivery"], "not_started">>;
type _UnknownDelivery = Expect<Equal<UnknownSlot["delivery"], "indeterminate" | "written">>;
// @ts-expect-error target order is retained as a readonly list.
paneGroup.panes.push(cancelPane);
// @ts-expect-error groups accept pane handles, not raw ids.
new PaneSet(["%0"]);

declare const locatedText: TextLocatorResult;
export const locatedStart: number | undefined =
  locatedText.status === "unique" ? locatedText.match.startUtf16 : undefined;
// @ts-expect-error captured lines remain readonly.
locatedText.observation.lines.push("later");
if (locatedText.status !== "unique") {
  // @ts-expect-error only a unique result has a strict single match.
  type _AmbiguousStart = typeof locatedText.match.startUtf16;
}

declare const retainedTail: PaneTail;
// @ts-expect-error A bare tail has no idle eviction policy.
retainedTail.idleMs(0);
// @ts-expect-error Expiry belongs to the caller that owns the observation.
retainedTail.close("expired");
// @ts-expect-error Hub shutdown belongs to the hub.
retainedTail.close("hub_closed");
