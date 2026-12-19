# Watch tmux change

A snapshot answers what is true now. [`server.watch()`][ref-server-watch]
answers what changed, over one persistent `tmux -C` connection with no command
per read.

## [`Server.watch`][ref-server-watch]: hear changes as they happen

Each `watch()` or `connect()` owns a real attached tmux client until it closes:

- The client appears in snapshots and increments `session_attached`.
- Client hooks and policy such as `destroy-unattached` see it.
- Several watches or connections create several clients.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  await using events = server.watch({ target: session.id });
  await events.ready();
  const window = await session.newWindow({ name: "build" });
  const opened = await events.find(
    (event) => event.kind === "window-add" && event.windowId === window.id,
    { timeoutMs: 5_000 },
  );
  if (!opened) throw new Error("No window-add for build");
  console.log(opened.kind, window.name);
  // window-add build
});
```

- Events are a discriminated union, so `event.kind` narrows the rest of the
  shape with no cast. Names are tmux's own, without the leading `%`.
- A notification this version does not model arrives as
  `{ kind: "unknown", name, args }` rather than being dropped.
- The stream is an `AsyncDisposable`, so `await using` ends the tmux process
  when
  the scope exits, including on a thrown error. `events.close()` is the same
  operation where `lib` lacks `ESNext.Disposable`.
- A consumer that falls behind loses its oldest events; `events.dropped` counts
  them and `bufferSize` sets the bound. [More](contracts.md#watching).

Set `outputBytes: true` on `watch` or `connect` to receive each output event's
owned `Uint8Array` in `event.bytes`, including invalid UTF-8 and NUL. `data`
remains decoded text.

`maxBufferedOutputBytes` defaults to 1 MiB per subscriber; `droppedOutputBytes`
counts discarded raw bytes. A gap cannot be replayed.

## [`pauseAfterSeconds`][ref-watchoptions]: pace a busy pane

tmux kills a client that lets a pane's output back up, so five minutes behind
ends the whole connection with `too far behind`. `pauseAfterSeconds` asks tmux
to pause the one pane instead:

```ts
await using paced = server.watch({ pauseAfterSeconds: 5 });
```

tmux then reports `pause` for the pane it stopped, the connection asks it back
at once, and `continue` follows. The pair records what was missed; there is
nothing to act on.

## [`Server.connect`][ref-server-connect]: pair commands with the observer

`watch()` is the notification observer. `connect()` adds the same event channel
and daemon-lifetime tracking to a server; its commands still use ordinary tmux
processes, and the API is the same [`Server`][ref-server].

- A connection attaches, so it needs a session. `connect()` on a server with
  none fails with tmux's own words.
- Name the session with `target`; a client hears about the session it attached
  to.
- A connection can reopen itself with `watch({ reconnect: { attempts: 3 } })`,
  which reports a `reconnected` event. It is off by default.

The connection carries notifications. Each command runs in a separate tmux
process so aliases and commands that wait can finish independently.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  await using live = await server.connect({ target: session.id });
  await using events = live.subscribe();
  const window = await session.newWindow({ name: "build" });
  const opened = await events.find(
    (event) => event.kind === "window-add" && event.windowId === window.id,
    { timeoutMs: 5_000 },
  );
  if (!opened) throw new Error("No window-add for build");
  const snapshot = await live.snapshot();
  console.log(snapshot.windows.count());
  // 2
});
```

## Subscribing to a format

A snapshot reads a format when you ask for it. A subscription reports it when it
changes:

```ts
await using events = server.watch({
  subscriptions: [
    { format: "#{pane_current_command}", name: "cmd", scope: "all-panes" },
  ],
});

const report = await events.find(
  (event) => event.kind === "subscription-changed",
);
if (report?.kind === "subscription-changed")
  console.log(report.name, report.value);
```

- tmux expands each subscription at most once per second and reports only when
  the value differs, so each report marks a change. The first evaluation always
  reports.
- `scope` takes a pane or window id, `"all-panes"`, or `"all-windows"`.
- A connected server adds and drops subscriptions while it runs with
  [`subscribeFormat`][ref-connected-subscribeformat] and
  [`unsubscribeFormat`][ref-connected-unsubscribeformat].

## [`waitFor`][ref-connected-waitfor]: wait for something to happen

Most work is "do this, then wait until that". `waitFor` is the join between a
snapshot and the stream, and it subscribes before it reads, so a change that
lands in between is still seen:

```ts
await using live = await server.connect();

await session.newWindow({ name: "build" });
const settled = await live.waitFor((server) =>
  server.windows.exists({ name: "build" }),
);
```

To wait for a single event, [`find`][ref-tmuxeventstream] takes the first one
that matches and gives up on a deadline.

Each [`subscribe()`][ref-connected-subscribe] is an independent view with its
own buffer:

<!-- static: waits for a window the reader opens -->

```ts
const opened = await live
  .subscribe()
  .find((event) => event.kind === "window-add");
```

The same wait, asserting what it returned, and `find` with a deadline that
answers `undefined` when the thing does not happen:

```ts
await using connected = await server.connect();

await session.newWindow({ name: "build" });
const settled = await connected.waitFor((current) =>
  current.windows.exists({ name: "build" }),
);

settled.windows.count({ name: "build" }); // 1
```

```ts
const opened = await live
  .subscribe()
  .find((event) => event.kind === "window-add", {
    timeoutMs: 5_000,
  });
```

[ref-connected-subscribe]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribe/
[ref-connected-subscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribeformat/
[ref-connected-unsubscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-unsubscribeformat/
[ref-connected-waitfor]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-waitfor/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-connect]: https://libtmux.org/en/ts/latest/reference/server-server-connect/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-tmuxeventstream]: https://libtmux.org/en/ts/latest/reference/types-tmuxeventstream/
[ref-watchoptions]: https://libtmux.org/en/ts/latest/reference/types-watchoptions/
