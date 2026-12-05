# Watch tmux change

A snapshot answers what is true now. [`server.watch()`][ref-server-watch]
answers what changed, over one persistent `tmux -C` connection with no command
per read.

## [`Server.watch`][ref-server-watch]: hear changes as they happen

Each `watch()` or `connect()` owns a real attached tmux client until it closes:

- The client appears in snapshots and increments `session_attached`.
- Client hooks and policy such as `destroy-unattached` see it.
- Several watches or connections create several clients.

<!-- static: reads every event until the process is interrupted -->

```ts
import { Server } from "libtmux";

const server = new Server({ socketName: "libtmux-watch" });
try {
  const session = await server.newSession({ name: "work" });
  await using events = server.watch({ target: session.id });
  await events.ready(); // attached; changes from here on are announced

  for await (const event of events) {
    if (event.kind === "window-add") console.log("opened", event.windowId);
    if (event.kind === "output") process.stdout.write(event.data);
  }
} finally {
  await server.kill();
}
```

- Events are a discriminated union, so `event.kind` narrows the rest of the
  shape with no cast. Names are tmux's own, without the leading `%`.
- A notification this version does not model arrives as
  `{ kind: "unknown", name, args }` rather than being dropped.
- The stream is an `AsyncDisposable`, so `await using` ends the tmux process when
  the scope exits, including on a thrown error. `events.close()` is the same
  operation where `lib` lacks `ESNext.Disposable`.
- A consumer that falls behind loses its oldest events; `events.dropped` counts
  them and `bufferSize` sets the bound. [More](contracts.md#watching).

Set `outputBytes: true` on `watch` or `connect` to receive each output event's
owned `Uint8Array` in `event.bytes`, including invalid UTF-8 and NUL. `data`
remains decoded text. `maxBufferedOutputBytes` defaults to 1 MiB per subscriber;
`droppedOutputBytes` counts discarded raw bytes. A gap cannot be replayed.

## [`armTextMatch`][ref-tmuxeventstream]: wait for output after sending input

Await registration before typing into the pane. The match can span several
notifications from that pane.

```ts
await using events = server.watch({ target: session.id });
const { matched } = await events.armTextMatch(pane.id, "words 5", {
  timeoutMs: 5_000,
});
await pane.sendKeys("printf 'words %s\\n' 5");
await matched;
```

A match confirms receipt of decoded text, including terminal echo.

## [`PaneTail.open`](api.md#panetail): retain output with a cursor

`libtmux/pane-tail` follows a pane's filtered text from the time the tail opens.
Pass a fresh [`Server.watch`][ref-server-watch] stream for its session. The watch
requires tmux 3.7 or newer. [`Pane.capture`][ref-pane-capture] reads the screen.

```ts
import { Server } from "libtmux";
import { PaneTail } from "libtmux/pane-tail";

const server = new Server({
  socketName: `libtmux-tail-${process.pid}`,
  configFile: "/dev/null",
});
try {
  const session = await server.newSession({
    name: "tail",
    shellCommand: "cat",
  });
  const pane = session.panes.one();
  await using tail = await PaneTail.open(
    server.watch({ target: session.id }),
    pane.id,
  );

  const cursor = tail.cursor;
  const arriving = tail.changed(5_000);
  await pane.sendKeys("x", { enter: false, literal: true });
  const change = await arriving;
  if (change !== "changed")
    throw new Error(`Waiting for output ended with ${change}`);

  const next = tail.read(cursor);
  console.log(next.text, next.missedBytes); // x 0
  console.log(tail.read(next.cursor).text === ""); // true
} finally {
  await server.kill();
}
```

Save the returned cursor for the next read of the same tail. `maxBytes` bounds
retention to 256 KiB by default. `missedBytes` counts the filtered UTF-8 bytes
evicted between the saved cursor and the retained text.

`await using` closes the watch. The tail ends on a reconnect or dropped events
and records the cause in `endReason`.
[More about pane-tail cursors](contracts.md#retain-pane-output-with-cursors).

## Wait for a native event or a change in a tmux format

On tmux 3.8 or newer, `Server.armEvent` registers a one-shot wait before
another controller calls `Server.fireEvent`. tmux supplies the target
fields. The default payload is the native transcript. Request line fields
when values fit on one line and every event has the same field layout.
With a native filter, the transcript also includes rejected events.
An external `wait-for -E -w` can end that wait with only rejected payloads.

```ts
if (await server.versionAtLeast("3.8")) {
  await using wait = await server.armEvent("@build-ready", {
    payload: "fields",
    timeoutMs: 5_000,
  });
  await server.fireEvent("@build-ready", { target: pane.id });
  console.log((await wait.result).fields?.get("pane"));
}
```

Use `Server.createFormatMonitor` when tmux should sample a value once a
second. The first sample establishes its baseline. Arm the monitor before
the change you want to observe, and dispose it when finished.
`Server.showFormatMonitors` lists monitors stored directly in one hook
table.

```ts
if (await server.versionAtLeast("3.8")) {
  const at = { scope: "pane", target: pane.id } as const;
  await using monitor = await server.createFormatMonitor({
    at,
    format: "#{pane_title}",
    target: { pane: pane.id },
  });
  console.log((await server.showFormatMonitors(at)).map(({ name }) => name));
}
```

## [`pauseAfterSeconds`][ref-watchoptions]: pace a busy pane

tmux kills a client that lets a pane's output back up, so five minutes behind
ends the whole connection with `too far behind`. `pauseAfterSeconds` asks tmux to
pause the one pane instead:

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

```ts
await server.connect(); // LibTmuxError: ... could not attach: no sessions
```

Commands remain process-boundary invocations, because control mode cannot
delimit arbitrary alias-expanded or waiting command output truthfully:

<!-- static: reads every event until the process is interrupted -->

```ts
await using live = await server.connect();

for await (const event of live.subscribe()) {
  if (event.kind !== "window-add") continue;
  // One atomic invocation: identity plus four listings.
  const snapshot = await live.snapshot();
  console.log(snapshot.windows.count());
}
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
that matches and gives up on a deadline. Each [`subscribe()`][ref-connected-subscribe] is an
independent view with its own buffer:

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
[ref-pane-capture]: https://libtmux.org/en/ts/latest/reference/pane-pane-capture/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-connect]: https://libtmux.org/en/ts/latest/reference/server-server-connect/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-tmuxeventstream]: https://libtmux.org/en/ts/latest/reference/types-tmuxeventstream/
[ref-watchoptions]: https://libtmux.org/en/ts/latest/reference/types-watchoptions/
