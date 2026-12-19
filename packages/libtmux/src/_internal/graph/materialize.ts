import {
  CLIENT_ALIASES,
  PANE_ALIASES,
  SESSION_ALIASES,
  WINDOW_ALIASES,
} from "../../_generated/field_aliases.js";
import type { FormatFieldName } from "../../_generated/format_field_names.js";
import type { Client } from "../../client.js";
import { LibTmuxError, QueryValidationError } from "../../errors.js";
import type { Pane } from "../../pane.js";
import type { Server } from "../../server.js";
import type { Session } from "../../session.js";
import type { Window } from "../../window.js";
import { runtimePrototype } from "../runtime/constructors.js";
import { runtimeForServer, type RuntimeContext } from "../runtime/context.js";
import { initializeLiveHandle, installLiveHandlePrototype } from "../runtime/live_handle.js";
import {
  graphRecordForRef,
  isGraphRecordRef,
  isNormalizedGraph,
  type GraphRecord,
  type GraphRecordRef,
  type NormalizedGraph,
} from "./model.js";
import {
  originGraphForSelectionProjection,
  selectionProjectionOwnsRecord,
  selectionProjectionRecordForRef,
  type ProjectionRecord,
  type SelectionProjection,
} from "./projection_identity.js";

type Child = Client | Pane | Session | Window;
type ProjectedChild = Client | Pane | Session | Window;

function invalidMaterialization(message: string): never {
  throw new QueryValidationError({ reason: "invalid-query", message });
}

function requireAuthenticGraph(graph: NormalizedGraph): NormalizedGraph {
  if (!isNormalizedGraph(graph)) {
    return invalidMaterialization("handle materialization requires an authentic normalized graph");
  }
  return graph;
}

function requireProjectionGraph(
  projection: SelectionProjection,
  graph: NormalizedGraph,
): NormalizedGraph {
  const authenticGraph = requireAuthenticGraph(graph);
  const origin = originGraphForSelectionProjection(projection);
  if (origin === undefined) {
    return invalidMaterialization("handle materialization requires an authentic projection");
  }
  if (origin !== authenticGraph) {
    return invalidMaterialization("selection projection belongs to another normalized graph");
  }
  return authenticGraph;
}

function resolveGraphRecord(graph: NormalizedGraph, ref: GraphRecordRef): GraphRecord {
  if (!isGraphRecordRef(ref)) {
    return invalidMaterialization("graph record reference is not authentic");
  }
  const record = graphRecordForRef(graph, ref);
  if (record === undefined) {
    return invalidMaterialization("graph record reference does not exist in the normalized graph");
  }
  return record;
}

function resolveProjectionRecord(
  projection: SelectionProjection,
  graph: NormalizedGraph,
  record: ProjectionRecord,
): GraphRecord {
  const authenticGraph = requireProjectionGraph(projection, graph);
  if (!selectionProjectionOwnsRecord(projection, record)) {
    return invalidMaterialization("projection record belongs to another selection projection");
  }
  const graphRecord = resolveGraphRecord(authenticGraph, record.ref);
  if (graphRecord.model !== record.model) {
    return invalidMaterialization("projection record model does not match its normalized record");
  }
  return graphRecord;
}

function assertCurrentCapture(runtime: RuntimeContext, graph: NormalizedGraph): void {
  if (graph.capture.connection !== runtime.connectionAlias) {
    throw new LibTmuxError("normalized graph belongs to another runtime");
  }
  if (graph.capture.epoch !== runtime.daemonEpoch) {
    throw new LibTmuxError("normalized graph daemon epoch is stale");
  }
}

async function validateRuntimeCapture(server: Server, graph: NormalizedGraph): Promise<void> {
  const runtime = runtimeForServer(server);
  assertCurrentCapture(runtime, graph);

  const capabilities = await runtime.capabilities.bind();

  assertCurrentCapture(runtime, graph);
  if (
    capabilities.connectionAlias !== runtime.connectionAlias ||
    capabilities.daemonEpoch !== runtime.daemonEpoch ||
    capabilities.fingerprint !== graph.capture.capabilityFingerprint
  ) {
    throw new LibTmuxError("normalized graph capability binding is stale");
  }
}

function aliasesForModel(model: GraphRecord["model"]): Readonly<Record<string, FormatFieldName>> {
  switch (model) {
    case "client":
      return CLIENT_ALIASES;
    case "pane":
      return PANE_ALIASES;
    case "session":
      return SESSION_ALIASES;
    case "window":
      return WINDOW_ALIASES;
  }
}

function initialize<Handle extends Child>(
  prototype: object,
  server: Server,
  graph: NormalizedGraph,
  record: GraphRecord,
): Handle {
  installLiveHandlePrototype(prototype, aliasesForModel(record.model));
  const handle = Object.create(prototype) as Handle;
  return initializeLiveHandle(handle, {
    entity: record.entity,
    graph,
    model: record.model,
    record: record.ref,
    server,
    snapshot: record.scalars,
    winlink: record.winlink,
  });
}

function createProjectedHandle(
  server: Server,
  graph: NormalizedGraph,
  record: GraphRecord,
): ProjectedChild {
  switch (record.model) {
    case "pane":
      return initialize<Pane>(runtimePrototype(server, "pane"), server, graph, record);
    case "session":
      return initialize<Session>(runtimePrototype(server, "session"), server, graph, record);
    case "window":
      return initialize<Window>(runtimePrototype(server, "window"), server, graph, record);
    case "client":
      return initialize<Client>(runtimePrototype(server, "client"), server, graph, record);
  }
}

function createClientHandle(server: Server, graph: NormalizedGraph, record: GraphRecord): Client {
  if (record.model !== "client") {
    return invalidMaterialization("Client materialization requires a Client graph record");
  }
  return initialize<Client>(runtimePrototype(server, "client"), server, graph, record);
}

function projectionRecordForMember(
  projection: SelectionProjection,
  member: GraphRecordRef,
): ProjectionRecord {
  const record = selectionProjectionRecordForRef(projection, member);
  if (record === undefined || !selectionProjectionOwnsRecord(projection, record)) {
    return invalidMaterialization("projection member has no owned projection record");
  }
  return record;
}

export async function materializeProjectionRecord(
  server: Server,
  projection: SelectionProjection,
  graph: NormalizedGraph,
  record: ProjectionRecord,
): Promise<ProjectedChild> {
  const graphRecord = resolveProjectionRecord(projection, graph, record);
  await validateRuntimeCapture(server, graph);
  return createProjectedHandle(server, graph, graphRecord);
}

export async function materializeProjectionMembers(
  server: Server,
  projection: SelectionProjection,
  graph: NormalizedGraph,
): Promise<readonly ProjectedChild[]> {
  const authenticGraph = requireProjectionGraph(projection, graph);
  const graphRecords = projection.members.map((member) =>
    resolveProjectionRecord(
      projection,
      authenticGraph,
      projectionRecordForMember(projection, member),
    ),
  );
  await validateRuntimeCapture(server, authenticGraph);
  return Object.freeze(
    graphRecords.map((record) => createProjectedHandle(server, authenticGraph, record)),
  );
}

export async function materializeClientRecord(
  server: Server,
  graph: NormalizedGraph,
  record: GraphRecordRef,
): Promise<Client> {
  const authenticGraph = requireAuthenticGraph(graph);
  const graphRecord = resolveGraphRecord(authenticGraph, record);
  if (graphRecord.model !== "client") {
    return invalidMaterialization("Client materialization requires a Client graph record");
  }
  await validateRuntimeCapture(server, authenticGraph);
  return createClientHandle(server, authenticGraph, graphRecord);
}
