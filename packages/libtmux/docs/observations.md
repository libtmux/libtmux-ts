# Observing panes and watching tmux

Type into a pane, wait for output, and follow live tmux control-mode notifications.

Back to the [libtmux README](../README.md).

## Type into a pane and wait

The last three recipes are literal excerpts of
[`examples/agent/agent.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/agent/agent.ts), which the
integration suite runs against a real tmux server.

### [`Pane.sendKeys`][ref-pane-sendkeys]: type, then read what it said

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const pane = session.panes.one();

  await pane.sendKeys("git status --short");

  const lines = await pane.capture();
  const changed = lines.filter((line) => line.trim() !== "").length;
});
```

- [`capture()`][ref-pane-capture] reads the visible pane; pass `start` to reach
  into the scrollback.
- `sendKeys` presses Enter unless you say otherwise, and takes keys literally
  with `{ literal: true }` when the text could be read as a tmux key name.
- The keys and the Enter travel as two commands in one invocation, so nothing
  interleaves between them. [Details](contracts.md#waiting-and-recipes).

### [`Pane.waitForCapture`](api.md#panewaitforcapture): wait for text on screen

[`Pane.capture`][ref-pane-capture] reads the screen once. After
[`Pane.sendKeys`][ref-pane-sendkeys], wait for the capture that contains the
text you expect.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "build",
    shellCommand: "sh",
    environment: { ENV: "/dev/null", PS1: "$ " },
  });
  const pane = session.panes.one();
  const marker = "build complete";

  const before = await pane.capture();
  console.log(before.some((line) => line.includes(marker))); // false

  // printf assembles the marker after the shell echoes the command.
  await pane.sendKeys("printf '\\nbuild %s\\n' complete", { literal: true });
  const wait = { timeoutMs: 5_000 };
  const { lines: after } = await pane.waitForCapture({ present: marker }, wait);
  console.log(after.find((line) => line.includes(marker))); // build complete
});
```

Use `{ absent: "building" }` to wait for a capture without that text.
Changes between reads can go unseen. `PaneCaptureWaitError` carries the cause
and the latest successful capture in `lastObservation`, when available.

More: [Capture predicates](contracts.md#captured-screen-predicates).

### [`Server.watch`][ref-server-watch]: wait for a pane to print something

Polling a pane either misses output between reads or spends a command on each
one. Subscribe first, then act, so a line printed while you were still
connecting is not lost:

```ts
await using events = server.watch({ target: session.id });
await events.ready();

await pane.sendKeys("make build");

let seen = "";
for await (const event of events) {
  if (event.kind !== "output" || event.paneId !== pane.id) continue;
  seen += event.data;
  if (seen.includes("BUILD OK")) break;
}
```

- Name the session with `target`: tmux sends pane output only for the session
  the client attached to. An untargeted `watch()` lands on whichever session
  tmux considers current. On a server with two sessions that gives silence and
  no error.
- A pane echoes what is typed, so waiting for text that also appears in the
  keys you sent matches the echo. Wait for something the command prints.

### [`Pane.waitForStable`](api.md#panewaitforstable): wait for the visible screen to settle

Wait for the report's first line with [`Pane.waitForText`][ref-pane-waitfortext].
Use `visible-text` to compare sampled lines, or `visible-text-and-geometry` to
compare pane width and height too.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "report",
    shellCommand: "printf 'Report ready\\n'; cat",
  });
  const pane = session.panes.one();
  await pane.waitForText("Report ready", { timeoutMs: 5_000 });

  const { observation } = await pane.waitForStable({
    metric: "visible-text-and-geometry",
    stableForMs: 200,
    timeoutMs: 5_000,
  });
  console.log(observation.lines.join("\n")); // Report ready
});
```

`stableForMs` runs from the end of the first agreeing read to the start of the
last. Changes between reads can go unseen, and the wait leaves the program
running.

[More about pane waits](contracts.md#pane-waits).

### [`Server.connect`][ref-server-connect]: act, then wait, with an observer

The loop an agent runs. `connect()` pairs commands through the server engine
with notifications from a persistent observer. Subscribe before sending so a
marker printed in between is still seen.

<!-- runs: examples/agent/agent.ts -->

```ts
const session = await server.newSession({ name: "agent" });

await using live = await server.connect({ target: session.id });

const pane = (await live.snapshot()).sessions
  .one({ id: session.id })
  .panes.one();

const printed = live
  .subscribe()
  .find(
    (event) =>
      event.kind === "output" &&
      event.paneId === pane.id &&
      event.data.includes(marker),
    { timeoutMs: 30_000 },
  );

await pane.sendKeys(command);

const event = await printed;
```

### [`Pane.waitForCommand`][ref-pane-waitforcommand]: a command's status from the shell's marks

A shell whose prompt writes an OSC 133 `D` mark with the last status tells tmux
when a command ends and how, with no marker printed for the wait to read back.

<!-- runs: examples/agent/agent.ts -->

```ts
const timeoutMs = 30_000;
const status = await pane.waitForCommand({ send: command, timeoutMs });
```

- `send` types the command once the wait is listening, so one that ends at
  once is not missed. Without it, the wait is for whatever command finishes
  next, a person's included.
- A shell's first prompt marks an end too, so wait for it before sending to a
  shell that is still starting.
- A shell without the marks never resolves the wait; give it a `timeoutMs`.
- The mark carries a status alone. What the command printed is on the pane,
  for [`Pane.capture`][ref-pane-capture].
- Requires tmux 3.8 or newer. [Details](contracts.md#pane-waits).

### [`Pane.waitForExit`][ref-pane-waitforexit]: wait for a pane you did not start

<!-- runs: examples/agent/agent.ts -->

```ts
const { exitCode } = await pane.waitForExit({ timeoutMs: 30_000 });
```

- It resolves when tmux reports the pane's program exiting, with the status a
  closing pane takes with it, or at once for a pane `remain-on-exit` kept.
- A pane killed from outside fires no event, and the wait raises
  `ObjectNotFoundError` within about two seconds of the kill. A read every second
  notices the pane gone, and the event a closing pane fires gets up to a second
  to arrive.
- Requires tmux 3.8 or newer.

### [`waitForAnyPaneText` and `waitForAllPaneText`](contracts.md#waiting-across-panes): wait across panes

Use one deadline and keep each pane's matching line or typed failure. The
helpers preserve input order, including duplicate panes.

```ts
import { Server, waitForAllPaneText, waitForAnyPaneText } from "libtmux";

await Server.withPrivate(async (server) => {
  const work = await server.newSession({
    shellCommand: "printf 'ready\\n'; sleep 30",
  });
  const panes = work.panes.toArray();
  const first = await waitForAnyPaneText(panes, "ready", { timeoutMs: 2000 });
  const all = await waitForAllPaneText(panes, "ready", { timeoutMs: 2000 });
  if (first.outcome === "matched") first.match.observation; // "ready"
  all.outcomes[0]?.status; // "complete"
});
```

## Watch tmux change

Open a session-scoped control connection with `server.watch()` on tmux 3.7
or newer. Await `events.ready()` before the action whose events you need. Keep the
connection open while you read, then close it with `await using`.

### [`Server.watch`][ref-server-watch]: hear changes as they happen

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
- The stream is an `AsyncDisposable`, so `await using` ends the tmux process when
  the scope exits, including on a thrown error. `events.close()` is the same
  operation where `lib` lacks `ESNext.Disposable`.
- A consumer that falls behind loses its oldest events; `events.dropped` counts
  them and `bufferSize` sets the bound. [More](contracts.md#watching).

Set `outputBytes: true` on `watch` or `connect` to receive each output event's
owned `Uint8Array` in `event.bytes`, including invalid UTF-8 and NUL. `data`
remains decoded text. `maxBufferedOutputBytes` defaults to 1 MiB per subscriber;
`droppedOutputBytes` counts discarded raw bytes. A gap cannot be replayed.

### [`armTextMatch`][ref-tmuxeventstream]: wait for output after sending input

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

### Wait for a native event or a change in a tmux format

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

### [`PaneTail.open`](api.md#panetailopen): retain output with a cursor

`libtmux/pane-tail` follows a pane's filtered text from the time the tail opens.
Pass a fresh [`Server.watch`][ref-server-watch] stream for its session. The watch
requires tmux 3.7 or newer. [`Pane.capture`][ref-pane-capture] reads the screen.

```ts
import { Server } from "libtmux";
import { PaneTail } from "libtmux/pane-tail";

await Server.withPrivate(async (server) => {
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
});
```

Save the returned cursor for the next read of the same tail. `maxBytes` bounds
retention to 256 KiB by default. `missedBytes` counts the filtered UTF-8 bytes
evicted between the saved cursor and the retained text.

`await using` closes the watch. The tail ends on a reconnect or dropped events
and records the cause in `endReason`.
[More about pane-tail cursors](contracts.md#retain-pane-output-with-cursors).

### [`pauseAfterSeconds`][ref-watchoptions]: pace a busy pane

tmux kills a client that lets a pane's output back up, so five minutes behind
ends the whole connection with `too far behind`. `pauseAfterSeconds` asks tmux to
pause the one pane instead:

```ts
await using paced = server.watch({ pauseAfterSeconds: 5 });
```

tmux then reports `pause` for the pane it stopped, the connection asks it back
at once, and `continue` follows. The pair records what was missed; there is
nothing to act on.

### [`Server.connect`][ref-server-connect]: pair commands with the observer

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

### Subscribing to a format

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

### [`waitFor`][ref-connected-waitfor]: wait for something to happen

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

The [control-mode guide](watch.md) covers subscriptions, dropped
events, busy panes, and waiting for a change to appear in a snapshot.

[ref-connected-subscribe]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribe/
[ref-connected-subscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribeformat/
[ref-connected-unsubscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-unsubscribeformat/
[ref-connected-waitfor]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-waitfor/
[ref-pane-capture]: https://libtmux.org/en/ts/latest/reference/pane-pane-capture/
[ref-pane-sendkeys]: https://libtmux.org/en/ts/latest/reference/pane-pane-sendkeys/
[ref-pane-waitforcommand]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitforcommand/
[ref-pane-waitforexit]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitforexit/
[ref-pane-waitfortext]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitfortext/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-connect]: https://libtmux.org/en/ts/latest/reference/server-server-connect/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-tmuxeventstream]: https://libtmux.org/en/ts/latest/reference/types-tmuxeventstream/
[ref-watchoptions]: https://libtmux.org/en/ts/latest/reference/types-watchoptions/
