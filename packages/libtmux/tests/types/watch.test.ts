import type {
  PaneId,
  Server,
  SessionId,
  TmuxEvent,
  TmuxEventStream,
  TmuxOutputEvent,
  TmuxWindowLifecycleEvent,
  WindowId,
} from "../../src/index.js";
import type { Equal, Expect } from "./assert.js";

type _OutputPaneId = Expect<Equal<Extract<TmuxEvent, { kind: "output" }>["paneId"], PaneId>>;
type _WindowLifecycleId = Expect<Equal<TmuxWindowLifecycleEvent["windowId"], WindowId>>;
type _ExtractableKinds = Expect<
  Equal<
    { [Kind in TmuxEvent["kind"]]: Extract<TmuxEvent, { kind: Kind }>["kind"] }[TmuxEvent["kind"]],
    TmuxEvent["kind"]
  >
>;
type _SessionWindowIds = Expect<
  Equal<
    Pick<Extract<TmuxEvent, { kind: "session-window-changed" }>, "sessionId" | "windowId">,
    { readonly sessionId: SessionId; readonly windowId: WindowId }
  >
>;

/**
 * The disposal and narrowing guarantees `watch()` advertises, checked by tsc.
 *
 * The integration suite calls `Symbol.asyncDispose` directly because the lint
 * rule for `await using` does not resolve the protocol through an interface.
 * These declarations are where the syntax a consumer actually writes is pinned.
 */
declare const server: Server;

export async function disposesOnScopeExit(): Promise<void> {
  await using events = server.watch();
  for await (const _event of events) break;
}

export async function disposesWithOptions(): Promise<void> {
  await using events = server.watch({ bufferSize: 8, target: "work" });
  type _Dropped = Expect<Equal<typeof events.dropped, number>>;
  await events.close();
}

export async function narrowsOnKind(): Promise<string> {
  for await (const event of server.watch()) {
    switch (event.kind) {
      case "output":
        return `${event.paneId}${event.data}${String(event.age ?? "")}`;
      case "window-add":
      case "window-close":
      case "unlinked-window-add":
      case "unlinked-window-close":
        return event.windowId;
      case "window-renamed":
      case "unlinked-window-renamed":
        return `${event.windowId}${event.name}`;
      case "window-pane-changed":
        return `${event.windowId}${event.paneId}`;
      case "layout-change":
        return `${event.layout}${event.visibleLayout}${event.flags}`;
      case "session-changed":
      case "session-renamed":
        return `${event.sessionId}${event.name}`;
      case "sessions-changed":
        return "";
      case "session-window-changed":
        return `${event.sessionId}${event.windowId}`;
      case "client-session-changed":
        return `${event.client}${event.sessionId}${event.name}`;
      case "client-detached":
        return event.client;
      case "pane-mode-changed":
      case "continue":
      case "pause":
        return event.paneId;
      case "paste-buffer-changed":
      case "paste-buffer-deleted":
        return event.buffer;
      case "config-error":
      case "message":
        return event.message;
      case "exit":
        return event.reason ?? "";
      case "reconnected":
      case "reconnecting":
        return String(event.attempts);
      case "subscription-changed":
        return `${event.sessionId}${event.name}${event.value}`;
      case "unknown":
        return `${event.name}${event.args.join("")}`;
    }
    return event satisfies never;
  }
  return "";
}

declare const stream: TmuxEventStream;
export const isIterable: AsyncIterable<TmuxEvent> = stream;

export async function findNarrowsWithTypePredicate(): Promise<void> {
  const event = await stream.find(
    (candidate): candidate is TmuxOutputEvent => candidate.kind === "output",
  );
  type _FindNarrows = Expect<Equal<typeof event, TmuxOutputEvent | undefined>>;

  if (event !== undefined) {
    type _Output = Expect<Equal<typeof event.data, string>>;
    // @ts-expect-error output events have no window id.
    type _NoWindow = typeof event.windowId;
  }
}

export async function findNarrowsByKind(): Promise<void> {
  const event = await stream.find((candidate) => candidate.kind === "window-add");
  if (event !== undefined) {
    type _Kind = Expect<Equal<typeof event.kind, "window-add">>;
    type _Window = Expect<Equal<typeof event.windowId, WindowId>>;
  }
}

export async function findWithTruthyPredicate(): Promise<void> {
  const matchesOutput = (candidate: TmuxEvent): string =>
    candidate.kind === "output" ? "yes" : "";
  const event = await stream.find(matchesOutput);
  type _FindRemainsBroad = Expect<Equal<typeof event, TmuxEvent | undefined>>;
}

/**
 * `signal` is typed structurally so the declarations need no DOM library; a
 * real AbortSignal has to keep satisfying it.
 */
export function acceptsRealAbortSignal(controller: AbortController): TmuxEventStream {
  return server.watch({ signal: controller.signal });
}

export function connectIsNotAnObserver(): Promise<unknown> {
  // @ts-expect-error pause-after belongs to Server.watch(), not Server.connect().
  return server.connect({ pauseAfterSeconds: 1 });
}

export function connectHasNoCommandResponseBounds(): Promise<unknown> {
  // @ts-expect-error connected commands use the server engine, not the event observer.
  return server.connect({ maxCommandBytes: 1 });
}

export function watchIsNotACommandChannel(): TmuxEventStream {
  // @ts-expect-error command response bounds were removed with the control command lane.
  return server.watch({ maxCommandBytes: 1 });
}
