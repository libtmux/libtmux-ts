# Changing sessions, windows, and panes

Mutate tmux objects, run batches and pipelines, and choose how work is arranged.

Back to the [libtmux README](../README.md).

<!-- toc -->

- [Change sessions, windows, and panes](#change-sessions-windows-and-panes)
  - [`Window.rename`: a change leaves the handle at its old instant](#windowrename-a-change-leaves-the-handle-at-its-old-instant)
  - [`Session.newWindow` and `Window.split`: the everyday calls](#sessionnewwindow-and-windowsplit-the-everyday-calls)
  - [`Pane.zoom` and `Pane.unzoom`: set a state](#panezoom-and-paneunzoom-set-a-state)
  - [`PaneDirection`: which side a split lands on](#panedirection-which-side-a-split-lands-on)
  - [`shellCommand`: run something other than the shell](#shellcommand-run-something-other-than-the-shell)
  - [`Window.move` and `Window.link`: move and link windows](#windowmove-and-windowlink-move-and-link-windows)
  - [Handles as targets](#handles-as-targets)
  - [`Window.unlink` and `Window.removePlacement`](#windowunlink-and-windowremoveplacement)
  - [`Pane.sendKeys` and `Pane.capture`: pane input and contents](#panesendkeys-and-panecapture-pane-input-and-contents)
  - [`Pane.pasteBuffer`: paste multiline text](#panepastebuffer-paste-multiline-text)
  - [`Pane.captureCells`: read the pane grid](#panecapturecells-read-the-pane-grid)
  - [`Pane.enterCopyMode`: copy mode needs no client](#paneentercopymode-copy-mode-needs-no-client)
  - [`Pane.displayPopup` and the choosers need a client](#panedisplaypopup-and-the-choosers-need-a-client)
  - [Server-wide commands and paste buffers](#server-wide-commands-and-paste-buffers)
  - [`Client.switchTo`: clients, and re-reading a handle](#clientswitchto-clients-and-re-reading-a-handle)
  - [Describing a handle](#describing-a-handle)
  - [Comparing handles and reading options](#comparing-handles-and-reading-options)
  - [`Server.cmd`: a command this package does not model](#servercmd-a-command-this-package-does-not-model)
- [Run several commands at once](#run-several-commands-at-once)
  - [`Server.batch`: plan, then run](#serverbatch-plan-then-run)
  - [`Server.pipeline`: raw arguments, one result each](#serverpipeline-raw-arguments-one-result-each)
  - [`Server.newSession`: build a workspace](#servernewsession-build-a-workspace)
- [Choosing how work is arranged](#choosing-how-work-is-arranged)
  - [`maxInFlight`: how many commands run at once](#maxinflight-how-many-commands-run-at-once)
  - [`TmuxEngine`: put tmux behind SSH, a container, or a daemon](#tmuxengine-put-tmux-behind-ssh-a-container-or-a-daemon)
  - [`Server.withConnection`: a connection for one block](#serverwithconnection-a-connection-for-one-block)
  - [`onInvocation`: see what it runs](#oninvocation-see-what-it-runs)
  - [Record a bounded `ActivityJournal`](#record-a-bounded-activityjournal)
  - [Deadlines and cancellation: `timeoutMs` and `signal`](#deadlines-and-cancellation-timeoutms-and-signal)

<!-- /toc -->

## Change sessions, windows, and panes

Every handle exposes the tmux commands that apply to it. Each returns a promise,
and those that create something return a handle to it.

### [`Window.rename`][ref-window-rename]: a change leaves the handle at its old instant

A mutation resolves to nothing and leaves the handle reading the instant it was
acquired at, so a mutation you need the result of is two calls:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "work",
    windowName: "editor",
  });
  const window = session.windows.one({ name: "editor" });

  await window.rename("build");
  window.name; // still "editor": the instant this handle was read at
  (await window.refreshed()).name; // "build"
});
```

### [`Session.newWindow`][ref-session-newwindow] and [`Window.split`][ref-window-split]: the everyday calls

[`Window.selectLayout`][ref-window-selectlayout],
[`Pane.resize`][ref-pane-resize], [`Pane.sendKeys`][ref-pane-sendkeys] and the
rest sit beside them. Sessions, windows, and panes:

```ts
import { isSplitSize, isTmuxName, splitSize } from "libtmux";

await server.validateLayouts([{ layout: "even-h", panes: 2 }]);
const session = await server.newSession({ name: "work" });
const requestedName: unknown = "editor";
// A name holding `:` or `.` is refused: tmux rewrites it before 3.7, fails on
// 3.7, keeps it after, and it cannot be addressed as a target on any of them.
if (!isTmuxName(requestedName)) throw new TypeError("invalid window name");
const window = await session.newWindow({ name: requestedName });
const requestedSize: unknown = "30%";
if (!isSplitSize(requestedSize)) throw new TypeError("invalid split size");
const pane = await window.split({
  size: requestedSize,
  startDirectory: "/srv",
});
await pane.split({ size: splitSize(20) });

const active = session.activePane; // the active window's active pane
const focused = window.activePane;
await window.rename("build");
await window.selectLayout("even-horizontal");
await window.nextLayout();
await window.previousLayout();
await window.rotate(); // panes move through the layout; the layout stays
await pane.pasteBuffer("scratch");
await window.select();
await session.selectWindow("build");
await pane.resize({ width: 100 });
await pane.zoom();
await pane.unzoom();
await window.unzoom();
await pane.setTitle("build output");
await pane.kill();
```

### [`Pane.zoom`][ref-pane-zoom] and [`Pane.unzoom`][ref-pane-unzoom]: set a state

- Each call sets a state rather than flipping one, so calling twice does
  nothing the second time.
- An ordinary resize unzooms first, so a size and a zoom cannot both hold.
- [How](contracts.md#operations) one invocation does it when tmux offers
  only a toggle.

### [`PaneDirection`][ref-panedirection]: which side a split lands on

`direction` says which side a split lands on, where a new window sits
([`WindowDirection`][ref-windowdirection]), and lets a resize adjust rather than
set. A boolean cannot express "above" and "left", which tmux reaches with `-b`:

```ts
import { PaneDirection, WindowDirection } from "libtmux";
import { ResizeAdjustmentDirection } from "libtmux";

await pane.split({ direction: PaneDirection.Above });
await pane.split({ direction: PaneDirection.Left });
await session.newWindow({ direction: WindowDirection.Before, name: "logs" });
await pane.resize({ amount: 5, direction: ResizeAdjustmentDirection.Down });
```

### [`shellCommand`][ref-newwindowoptions]: run something other than the shell

- tmux hands it to a shell, so a whole command line works.
- It replaces the shell rather than running inside it: when it exits, the
  window or pane closes, unless `remain-on-exit` says otherwise.
- A new window's placement is measured from the session's selected window.

```ts
await session.newWindow({ name: "server", shellCommand: "npm run dev" });
await window.split({ shellCommand: "tail -f log/development.log" });
await server.newSession({ name: "ci", shellCommand: "just watch" });
```

### [`Window.move`][ref-window-move] and [`Window.link`][ref-window-link]: move and link windows

Moving and linking windows between sessions:

```ts
await window.link({ session: "other" }); // one window, in two sessions
await window.swapWith(other);
// The swap changed both indexes, so read `other` again before addressing it.
const moved = (await server.snapshot()).windows.one({ id: other.id });
await moved.move({ index: 40, session: "other" });
await pane.breakOut();
await pane.joinTo("other:1");
await pane.swapWith(otherPane);
```

A handle names the placement it was read at, `session:index`, and tmux refuses a
write when that index now holds another window, with a `LibTmuxError` and no
change. `refreshed()` refuses the same handle, so read it again from a snapshot.

`Session.selectWindow` given a window handle is guarded the same way; given an
index string such as `"3"` it names whatever holds that index and cannot be
guarded.

### Handles as targets

Each of those takes a handle as readily as a string, and a handle is checked
against this object's server before the command runs:

```ts
const owner = await server.newSession({ name: "handle-targets" });
const shared = await owner.newWindow({ name: "shared" });
const guest = await server.newSession({ name: "handle-guest" });

await shared.link({ session: guest }); // the session, not its name
await owner.selectWindow(shared); // the window, not its index

const left = await owner.newWindow({ name: "left" });
const right = await owner.newWindow({ name: "right" });
await right.panes.one().joinTo(left.panes.one());
```

- A handle from a different server raises `TypeError`, because a bare id
  cannot be checked: `@1` exists on every server that has a window.
- A handle names a placement, and one window can sit in two sessions. After a
  move, read the window back from a fresh snapshot instead of reusing the
  handle that moved it.
- [The contract](contracts.md#operations) covers both.

### [`Window.unlink`][ref-window-unlink] and [`Window.removePlacement`][ref-window-removeplacement]

Unlink the placement resolved in the session you intend to remove:

```ts
const destination = await server.newSession({ name: "unlink-example" });
await window.link({ session: destination.id });
const placement = (await server.snapshot()).windows.one({
  id: window.id,
  session: { is: { id: destination.id } },
});
await placement.unlink();
```

`removePlacement` unlinks a linked placement or destroys the final ungrouped
window. It refuses a grouped session, whose members share one window list:

```ts
await window.removePlacement();
```

[`killIfWindowUnshared`][ref-pane-killifwindowunshared] kills a pane only while
its window has one placement:

```ts
await pane.killIfWindowUnshared();
```

### [`Pane.sendKeys`][ref-pane-sendkeys] and [`Pane.capture`][ref-pane-capture]: pane input and contents

```ts
await pane.sendKeys("ls -la");
await pane.sendKeys("q", { enter: false, literal: true });
await pane.sendPrefix();
const lines = await pane.capture({ start: -100 });
const newest = await pane.captureBounded({ byteLimit: 64_000, lineLimit: 20 });
await pane.clearHistory();
await pane.respawn("htop", { kill: true });
await pane.displayMessage("#{pane_current_command}");
```

`Pane.captureBounded` keeps the newest rows of the requested range within the
row and byte limits.

Use `PaneSet` when every requested slot needs its own result, including
duplicate panes and panes that disappear:

```ts
import { PaneSet } from "libtmux";

const group = new PaneSet([pane, pane], { concurrency: 2 });
const captures = await group.capture({ start: -100 });
const text = captures.map((slot) =>
  slot.status === "complete" ? slot.value.join("\n") : undefined,
);
const submissions = await group.sendKeys("go", { literal: true });
```

Captures are separate samples. A `complete` slot carries the tmux reply and
its value. For `capture`, the value is the captured lines. For `sendKeys`,
the value is `undefined` and the reply acknowledges submission.

Unsuccessful slots report a reason and retain the original error when available.
An interrupted submission can be `unknown`. The group never retries it. See
[group limits and cancellation](contracts.md#pane-groups).

### [`Pane.pasteBuffer`][ref-pane-pastebuffer]: paste multiline text

The example starts a terminal reader with [`Server.spawn`][ref-server-spawn],
which requires tmux 3.8 or newer. [`Pane.waitForText`][ref-pane-waitfortext]
can wait for a prompt on any supported tmux release.

Fill a named buffer with [`Server.setBuffer`][ref-server-setbuffer]. The reader
enables bracketed paste and prints `one paste: 2 lines` after receiving both
delimiters.

```ts
import { Server } from "libtmux";

const reader = String.raw`
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  let received = "";
  process.stdin.on("data", (chunk) => {
    received += chunk;
    const paste = /^\x1b\[200~(.*)\x1b\[201~$/s.exec(received);
    if (paste) console.log("one paste:", paste[1].split("\r").length, "lines");
  });
  process.stdout.write("\x1b[?2004hready\r\n");
`;

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  await using app = await server.spawn([process.execPath, "-e", reader]);
  const pane = app.pane;
  await pane.waitForText(/^ready$/u, { timeoutMs: 5_000 });
  await server.setBuffer("message", "first line\nsecond line");
  await pane.pasteBuffer("message", { bracketed: true });
  console.log(
    await pane.waitForText(/^one paste: 2 lines$/u, { timeoutMs: 5_000 }),
  );
});
```

More: [`Pane.pasteBuffer`][ref-pane-pastebuffer].

Locate text in one capture and retain the observation with its positions:

```ts
const located = await pane.locateText("ready", { maxMatches: 16 });
if (located.status === "unique") {
  const offset = located.match.startUtf16;
  const captured = located.observation.lines;
}
```

The result distinguishes missing, unique and ambiguous matches. It keeps its
captured text after a redraw; it never follows later pane state. Offsets count
UTF-16 code units in capture lines joined with LF.

See [text locations](contracts.md#text-locations) for bounds, multiline matching
and capture provenance.

Use `Pane.watchScreen` when a consumer needs full snapshots of the pane's
visible text. The initial frame and later geometry, process and reconnect resets
start a new local epoch. Captures can omit intermediate output.

Iterator return, scope exit or an abort ends a pending read.

```ts
await using screens = pane.watchScreen();
const first = await screens.next();
if (!first.done) console.log(first.value.lines.join("\n"));
```

On tmux 3.8 or newer, `Pane.captureRows` returns physical rows and each recorded
history-entry time in Unix seconds. Blank rows and wrapped segments remain
separate. The timestamp records when tmux moved the row into scrollback.

The program may have printed it earlier.

```ts
if (await server.versionAtLeast("3.8")) {
  const rows = await pane.captureRows({ start: -100 });
  const first = rows.find((row) => row.historyEnteredAt !== null);
  console.log(first?.text);
}
```

### [`Pane.captureCells`](api.md#panecapturecells): read the pane grid

With the built-in engine on tmux 3.8 or 3.8a, this reads the application's
active grid, including its alternate screen when open. Fall back to
[`Pane.capture`][ref-pane-capture] on `UnsupportedCellCaptureError`.

```ts
import { Server, UnsupportedCellCaptureError } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "cells",
    shellCommand: "printf '界\\n'; cat",
  });
  const pane = session.panes.one();
  const signal = AbortSignal.timeout(5_000);
  await pane.waitForText("界", { signal });

  try {
    const { rows } = await pane.captureCells({ signal });
    const lead = rows[0]?.[0];
    const continuation = rows[0]?.[1];
    // 界 2 true
    console.log(lead?.glyph, lead?.width, continuation?.continuation);
  } catch (error) {
    if (!(error instanceof UnsupportedCellCaptureError)) throw error;
    const lines = await pane.capture({ signal });
    console.log(lines.join("\n")); // 界
  }
});
```

Index `rows[row][column]` from zero in terminal cells. A wide glyph's
continuation occupies its own column with width zero and an empty glyph.
Scrollback counts toward `maxCells`, and `rows` contains the visible grid.

More: [Pane cells](contracts.md#pane-cells).

### [`Pane.enterCopyMode`][ref-pane-entercopymode]: copy mode needs no client

A detached pane enters and leaves copy mode like any other:

```ts
await pane.enterCopyMode();
await pane.exitCopyMode();
```

### [`Pane.displayPopup`][ref-pane-displaypopup] and the choosers need a client

A popup and a menu stay open until someone dismisses them, and tmux answers
only then, so the promise reports that it is over:

<!-- static: each stays on screen until a person dismisses it -->

```ts
await pane.displayPopup("less README.md");
await pane.displayMenu("Pane", [
  { command: "kill-pane", key: "k", name: "Kill" },
]);
```

The choosers, such as [`chooseTree`][ref-pane-choosetree], resolve as soon as
the chooser is on screen. Awaiting one tells you it opened, never what was
chosen; bind a tmux command to the selection if you need to act on it:

<!-- static: each opens a chooser that stays on screen until a person dismisses it -->

```ts
await pane.chooseTree();
await pane.chooseBuffer();
await pane.findWindow("editor");
await pane.customizeMode();
```

### Server-wide commands and paste buffers

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  await server.hasSession("work");
  await server.sourceFile("/dev/null");
  await server.listCommands();
  await server.runShell("echo hi");
  await server.ifShell("[ -d /srv ]", "display-message ok");

  await server.setBuffer("scratch", "text");
  await server.loadBuffer("scratch", new TextEncoder().encode("hello"));
  console.log((await server.showBuffer("scratch")).join("\n"));
  // hello
  await server.showBufferBytes("scratch");
  await server.listBuffers();
  await server.deleteBuffer("scratch");
});
```

### [`Client.switchTo`][ref-client-switchto]: clients, and re-reading a handle

```ts
await client.switchTo(session);
await client.detach();
await session.detach();

const later = await pane.refreshed(); // a new handle, at a new instant
pane.equals(later); // true — the same pane, read twice
pane.sameTmuxIdAs(later); // same `%n`, wherever it came from
```

### Describing a handle

Every handle describes itself when logged or interpolated, rather than
rendering as `[object Object]`:

```ts
pane.toString(); // Pane(%1 Window(@1 0:editor, Session($0 work)))
window.toString(); // Window(@1 0:editor, Session($0 work))
server.toString(); // Server(/tmp/tmux-1000/default)
console.log(`${pane} stopped responding`);
```

### Comparing handles and reading options

- `equals` compares the connection and daemon generation as well as the id,
  because `%1` is unique only within one running daemon.
- `sameTmuxIdAs` is the raw-id comparison; [`refreshed`][ref-window-refreshed]
  returns a new handle.
- [`showOptions`][ref-session-showoptions], [`setOption`][ref-session-setoption]
  and [`unsetOption`][ref-session-unsetoption] read one object's own view; the
  global defaults are [`Server.showGlobalOptions`][ref-server-showglobaloptions]
  and its siblings.
- [`Pane.pipeTo`][ref-pane-pipeto] streams a pane to a command, and
  [`Server.saveBuffer`][ref-server-savebuffer] writes a buffer to a file.
- [Details](contracts.md#handles-and-options), including
  [`showResolvedOptions`][ref-session-showresolvedoptions].

### [`Server.cmd`][ref-server-cmd]: a command this package does not model

`cmd` runs an unmodelled tmux command on the server’s socket with its
configured environment and deadline.

```ts
await server.cmd("list-keys", ["-T", "copy-mode"]);
await pane.cmd("clock-mode");
await window.cmd("rotate-window");
await server.cmd("display-message", ["-p", "#{version}"], { target: null });
```

A handle sends its own id as the target. Pass `target` to address something
else, or `null` for a command that takes none. A native refusal can raise
[`TmuxCommandError`][ref-tmuxcommanderror] with tmux's own stderr.

## Run several commands at once

### [`Server.batch`][ref-server-batch]: plan, then run

[`plan`][ref-session-plan] describes a mutation instead of running it.

It takes what the direct call takes and resolves to what the direct call
resolves to; `batch` runs the planned commands in order and resolves all of them
from one final snapshot:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const [first, second] = await server.batch([
    session.plan.newWindow({ name: "editor" }),
    session.plan.newWindow({ name: "logs" }),
  ]);
});
```

`first` and `second` are [`Window`][ref-window] handles, typed one by one. A
batch mixing kinds keeps each element's own type, so a planned split comes back
as a [`Pane`][ref-pane] with `Pane` methods on it:

```ts
const [created] = await server.batch([editor.plan.split()]);
const lines = await created.capture();
```

- One at a time, each mutation costs two tmux invocations: its command, then a
  snapshot to find what it made.
- A batch shares one final snapshot, so twelve windows cost 14 invocations
  rather than 25. Each count includes the query that reads the result back.
- The counts hold anywhere; the snapshot's wall-clock grows with the server.
  [The benchmarks](benchmarks.md) measure both.
- Reach for [`cmd`][ref-server-cmd] where you want the id and not the handle:
  `server.cmd("new-window", ["-d", "-P", "-F", "#{window_id}"])` is one
  invocation, and its printed line is a target every other method accepts.
- A plan belongs to the tmux daemon and socket its handle came from. A
  `Server` for a different socket rejects it with `TypeError`. A known restart
  fails validation with `TmuxServerRestartedError`. A guard that discovers a
  restart during a command gives that cause to `TmuxBatchError`. Another
  `Server` for the original socket and daemon can run the plan. Copying
  preserves its origin.
- A plan builder takes the direct call's options except `stdin`. An object
  literal that names it is a compile error; a value held in a variable is not
  checked by the compiler, so the builder also refuses it at run time with
  `TypeError`.
- A plan's `signal` and `timeoutMs` bound its own command, and combine with the
  batch's: either signal abandons the command, and the shorter deadline wins. A
  plan's `timeoutMs: null` means no deadline of its own and does not relax a
  deadline the batch names. Every deadline is validated before the first command
  runs, so `2 ** 40`, `1.5` and `-1` refuse the whole batch. A signal that has
  already fired stops the batch before that command is sent.
- Validation throws its own error before any planned command runs. After
  validation, `TmuxBatchError` reports the failing `phase` (`"command"`,
  `"snapshot"` or `"resolve"`) and the original `cause`. `applied` counts
  successful command replies. A timed-out command may still take effect.
  [Batch failure handling](contracts.md#batching)
- If tmux restarts after the commands reply, a batch that returns handles
  rejects with the full `applied` count and a `TmuxServerRestartedError` cause
  with `delivery: "replied"`.
- "The same socket" is compared by absolute path with `.`, `..` and doubled or
  trailing slashes removed. A symbolic link, a relative path, or a `socketName`
  against the `socketPath` it resolves to compare as different, so a plan
  crossing between them is refused rather than guessed.
- A plan assembled from the `argv` of one plan and the `resolve` of another is
  refused with `TypeError`.
- A batch whose plans resolve to nothing, such as kills, takes no final
  snapshot, so killing the last session resolves instead of failing to read a
  server that is gone.

Both commands below ask for window 7. tmux creates `editor`, then refuses `logs`
because that index is taken. The program prints `command 1 editor`. The count
comes from the batch error. A fresh snapshot shows which window survived.

```ts
import { Server, TmuxBatchError, TmuxCommandError } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  try {
    await server.batch([
      session.plan.newWindow({ name: "editor", index: 7 }),
      session.plan.newWindow({ name: "logs", index: 7 }),
    ]);
  } catch (error) {
    if (!(error instanceof TmuxBatchError)) throw error;
    if (!(error.cause instanceof TmuxCommandError)) throw error;
    const { windows } = await server.snapshot();
    const editor = windows.one({ name: "editor" });
    console.log(error.phase, error.applied, editor.name);
  }
});
```

### [`Server.pipeline`][ref-server-pipeline]: raw arguments, one result each

For a command this package does not model, or one whose output you want raw,
`pipeline` returns a result per command, in order:

```ts
const [[madeWindow], , [madeOther]] = await server.pipeline([
  ["new-window", "-d", "-P", "-F", "#{window_id}", "-n", "editor"],
  ["set-option", "-g", "status", "off"],
  ["new-window", "-d", "-P", "-F", "#{window_id}", "-n", "logs"],
]);
```

- It is not atomic: tmux stops at the first failure and leaves everything
  before it applied.
- The [`TmuxCommandError`][ref-tmuxcommanderror] names the command that failed.
- Take a [`snapshot()`][ref-server-snapshot] afterwards when you need to know
  what survived.
- [Why](contracts.md#batching) the results are positional and each command
  is a separate invocation.

### [`Server.newSession`][ref-server-newsession]: build a workspace

One session, a window per concern, each pane already running its process. The
first window is named as the session is created, so the workspace does not open
with a stray shell nobody asked for:

```ts
const built = await server.newSession({
  name: "work",
  shellCommand: "nvim",
  windowName: "editor",
});

const [logs, shell] = await server.batch([
  built.plan.newWindow({ name: "logs", shellCommand: "journalctl -f" }),
  built.plan.newWindow({ name: "shell" }),
]);

await logs.selectLayout("even-horizontal");
shell.name; // "shell"
```

## Choosing how work is arranged

Commands travel through the server's engine. Three independent choices compose
around that execution path:

| Mode           | Turn it on                                     | What changes                                                              | When to use it                                                    |
| -------------- | ---------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **connected**  | [`await server.connect()`][ref-server-connect] | Adds notifications and connection-lifetime tracking.                      | A server-shaped API in a loop that also reacts to events.         |
| **watching**   | [`server.watch()`][ref-server-watch]           | Yields tmux's notifications as they happen.                               | Reacting to a change without issuing commands through that value. |
| **planned**    | `.plan` instead of the direct call             | Shares one final snapshot across [`server.batch([…])`][ref-server-batch]. | Creating or changing several things in order.                     |
| **concurrent** | `Promise.all`                                  | Independent commands overlap, up to `maxInFlight`.                        | Slow work on independent targets — not ordering-sensitive setup.  |

`connect()` hands back the same handles as the base server and adds an event
observer. Its commands still use the server engine and process boundaries.

### [`maxInFlight`][ref-serveroptions]: how many commands run at once

Every invocation is a tmux client process with its own pipes, so a
`Promise.all` over a whole server starts that many processes. `maxInFlight`
bounds them, and defaults to 16:

```ts
import { Server } from "libtmux";

const bounded = new Server({ maxInFlight: 4 });
bounded.tmuxBin;
```

- The ceiling costs no throughput, because tmux runs commands on one thread.
  [The benchmarks](benchmarks.md) show twelve concurrent creations costing
  the same processes as twelve in order.
- Waiting for a slot spends the request's own deadline. A request that never
  gets one has a [`TmuxTransportError`][ref-tmuxtransporterror] with `delivery`
  of `"not_started"`. That command can be retried without duplicating it.
- `signal` cancels the wait as it cancels the command.
- An invocation that ends in a wait, such as `wait-for` or a running program's
  start, takes no slot: it holds a client for as long as the wait.
  [More](contracts.md#concurrency-and-engines).

### [`TmuxEngine`][ref-tmuxengine]: put tmux behind SSH, a container, or a daemon

An engine receives the complete invocation, including environment, stdin,
cancellation, and deadline. This runnable example keeps execution local on the
current server's socket; a remote runner has the same obligations:

```ts
import { Server } from "libtmux";
import { flattenInvocation, guardRequest } from "libtmux/engine";
import type { TmuxCommandResult, TmuxEngine } from "libtmux/engine";
import type { TmuxInvocationRequest } from "libtmux/engine";

/** `run` is yours: execute one complete request and return what tmux wrote. */
function engineOver(
  endpoint: string,
  run: (request: TmuxInvocationRequest) => Promise<TmuxCommandResult>,
): TmuxEngine {
  return {
    // Where this reaches tmux. A socket path on another machine is not an
    // address, so without this two servers on the same path compare equal.
    endpoint,
    async execute(request) {
      // The check needs both output streams and the process status to tell
      // a refusal before dispatch from a command that might have run.
      const guarded = guardRequest(request);
      const result = await run(guarded.request);
      return guarded.checkResult(result);
    },
  };
}

const socketPath = server.socketPath;
if (socketPath === undefined)
  throw new Error("this example needs a socket path");
const tmuxBin = server.tmuxBin;

const throughEngine = new Server({
  engine: engineOver(`local://${socketPath}`, async (request) => {
    const argv = [request.executable, ...flattenInvocation(request)];
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted === true) abort();

    try {
      const child = Bun.spawn([tmuxBin, "-S", socketPath, ...argv.slice(1)], {
        ...(request.environment === undefined
          ? {}
          : { env: request.environment }),
        signal: controller.signal,
        stderr: "pipe",
        stdout: "pipe",
        stdin: request.stdin === undefined ? "ignore" : "pipe",
        ...(request.timeoutMs === undefined
          ? {}
          : { timeout: request.timeoutMs }),
      });
      if (request.stdin !== undefined && child.stdin !== undefined) {
        await child.stdin.write(request.stdin);
        await child.stdin.end();
      }
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
      ]);
      return {
        cmd: argv,
        exitCode,
        signal: child.signalCode?.toString() ?? null,
        stderr: new Uint8Array(stderr),
        stdout: new Uint8Array(stdout),
      };
    } finally {
      request.signal?.removeEventListener("abort", abort);
    }
  }),
});

(await throughEngine.snapshot()).sessions.count();
```

- The seam is one structured invocation in and bytes plus status out, so an
  engine is responsible only for execution.
- Honour the request's [`daemonGuard`][ref-daemonguard] with `guardRequest`, or
  bind the engine to one daemon.
- `watch()` and `connect()` are not carried by an engine: both hold a local
  `tmux -C attach` process, so they refuse rather than attach to whichever tmux
  the machine happens to run.

### [`Server.withConnection`][ref-server-withconnection]: a connection for one block

`withConnection` closes the connection on the way out whether the body returns
or throws. Use it where `await using` is not available, since that needs
`Symbol.asyncDispose` in the consumer's `lib`:

```ts
const built = await server.withConnection(async (connected) => {
  await session.newWindow({ name: "build" });
  return connected.waitFor((current) =>
    current.windows.exists({ name: "build" }),
  );
});
```

- [`pipeline`][ref-server-pipeline] and `batch` stay per-call-site choices,
  because both stop at the
  first failure.
- `batch` adds one final snapshot that turns printed ids into handles;
  `pipeline` returns the printed lines directly.
- Use either when command order matters. A connection does not make concurrent
  mutations safe to reorder.

### [`onInvocation`][ref-serveroptions]: see what it runs

`onInvocation` is called once per tmux invocation, after it answers or fails.
It is the seam for logs, traces and metrics, so watching the library does not
mean supplying a whole engine:

```ts
import type { TmuxInvocationReport } from "libtmux";

const reports: TmuxInvocationReport[] = [];
const traced = new Server({
  socketPath: server.socketPath,
  onInvocation: (report) => reports.push(report),
});
await traced.snapshot();

reports[0]?.commands[0]?.[0]; // "run-shell", the version read
reports[1]?.commands[0]?.[0]; // "display-message", the identity read
reports[0]?.durationMs;
```

- [`TmuxInvocationReport`][ref-tmuxinvocationreport] is exported for a typed
  collector. Every command reports, including the identity read and four
  listings behind [`snapshot()`][ref-server-snapshot], and the version probe.
- A report carries the commands tmux received, `durationMs`, `queuedMs` for any
  wait under `maxInFlight`, `exitCode` when tmux answered, and `error` with
  `delivery` when it did not.
- An observer cannot change what a command does. Anything it throws is
  swallowed, and an `async` observer is never awaited.

[`examples/observe/`](https://github.com/libtmux/libtmux-ts/blob/master/examples/observe/README.md) runs this against a
real server, and counts its own reports to check the two costs above.

### Record a bounded [`ActivityJournal`](api.md#activityjournal)

`ActivityJournal` keeps command metadata and received pane events in memory. Its
default limits are 256 entries and 65,536 UTF-8 bytes of serialized entries.

Supply a `capture` callback to retain selected argument text, output or error
messages. An oversized entry consumes a sequence number and increments
`discarded.oversized`.

Queue overflow, disconnects and a pane’s pause and resume are recorded as gaps.
The pane ID identifies which pane lost output during a pause.

<!-- runs: examples/observe/observe.test.ts -->

```ts
import { ActivityJournal, Server } from "libtmux";

const { socketPath } = server;
if (socketPath === undefined) {
  throw new Error("this example needs a socket-path server");
}
const journal = new ActivityJournal({ source: "worker" });
try {
  const tracked = new Server({
    socketPath,
    onInvocation: journal.onInvocation,
  });
  await tracked.snapshot();
  const page = journal.read({ after: 0, limit: 10 });
} finally {
  await journal.close();
}
```

Pass `live.subscribe()` to `journal.consume()` to record an existing control
connection. Closing the journal releases that subscription. Sequence numbers and
epochs are local to the recorder.

`startingDaemon` records the identity supplied at construction. A reconnect
begins another epoch.

### Deadlines and cancellation: `timeoutMs` and `signal`

Every command gets 30 seconds unless the server or the call says otherwise.
Set `timeoutMs` on the server or on the call. Use `null` to remove the deadline.

```ts
import { TmuxTransportError } from "libtmux";

const reason = new Error("the caller moved on");
try {
  await pane.capture({ signal: AbortSignal.abort(reason), timeoutMs: 30_000 });
} catch (error) {
  if (!(error instanceof TmuxTransportError)) throw error;
  if (error.kind !== "cancelled") throw error;
  console.log(error.delivery, error.cause === reason); // not_started true
}
```

- A direct command that is cancelled or times out rejects with
  [`TmuxTransportError`][ref-tmuxtransporterror]. `delivery` says how far the
  command got and `abort(reason)` preserves `reason` as the transport error's
  `cause`. Batch cancellation keeps that error in `TmuxBatchError.cause`.
  [Batch failure handling](contracts.md#batching)
- The default applies to every command, including the version probe and the
  reads behind `snapshot()`.
- It does not apply to a popup, a menu, a prompt, a confirmation,
  `display-panes` or `wait-for`, which wait on a person or another command. A
  deadline passed on the call still binds them.
- `signal` is typed structurally, so a real `AbortSignal` satisfies it without
  a DOM or Node library. [More](contracts.md#deadlines-and-cancellation).

[ref-client-switchto]: https://libtmux.org/en/ts/latest/reference/client-client-switchto/
[ref-daemonguard]: https://libtmux.org/en/ts/latest/reference/engine-daemonguard/
[ref-newwindowoptions]: https://libtmux.org/en/ts/latest/reference/types-newwindowoptions/
[ref-pane]: https://libtmux.org/en/ts/latest/reference/pane-pane/
[ref-pane-capture]: https://libtmux.org/en/ts/latest/reference/pane-pane-capture/
[ref-pane-choosetree]: https://libtmux.org/en/ts/latest/reference/pane-pane-choosetree/
[ref-pane-displaypopup]: https://libtmux.org/en/ts/latest/reference/pane-pane-displaypopup/
[ref-pane-entercopymode]: https://libtmux.org/en/ts/latest/reference/pane-pane-entercopymode/
[ref-pane-killifwindowunshared]: https://libtmux.org/en/ts/latest/reference/pane-pane-killifwindowunshared/
[ref-pane-pastebuffer]: https://libtmux.org/en/ts/latest/reference/pane-pane-pastebuffer/
[ref-pane-pipeto]: https://libtmux.org/en/ts/latest/reference/pane-pane-pipeto/
[ref-pane-resize]: https://libtmux.org/en/ts/latest/reference/pane-pane-resize/
[ref-pane-sendkeys]: https://libtmux.org/en/ts/latest/reference/pane-pane-sendkeys/
[ref-pane-unzoom]: https://libtmux.org/en/ts/latest/reference/pane-pane-unzoom/
[ref-pane-waitfortext]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitfortext/
[ref-pane-zoom]: https://libtmux.org/en/ts/latest/reference/pane-pane-zoom/
[ref-panedirection]: https://libtmux.org/en/ts/latest/reference/constants-panedirection/
[ref-server-batch]: https://libtmux.org/en/ts/latest/reference/server-server-batch/
[ref-server-cmd]: https://libtmux.org/en/ts/latest/reference/server-server-cmd/
[ref-server-connect]: https://libtmux.org/en/ts/latest/reference/server-server-connect/
[ref-server-newsession]: https://libtmux.org/en/ts/latest/reference/server-server-newsession/
[ref-server-pipeline]: https://libtmux.org/en/ts/latest/reference/server-server-pipeline/
[ref-server-savebuffer]: https://libtmux.org/en/ts/latest/reference/server-server-savebuffer/
[ref-server-setbuffer]: https://libtmux.org/en/ts/latest/reference/server-server-setbuffer/
[ref-server-showglobaloptions]: https://libtmux.org/en/ts/latest/reference/server-server-showglobaloptions/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-server-spawn]: https://libtmux.org/en/ts/latest/reference/server-server-spawn/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-server-withconnection]: https://libtmux.org/en/ts/latest/reference/server-server-withconnection/
[ref-serveroptions]: https://libtmux.org/en/ts/latest/reference/server-serveroptions/
[ref-session-newwindow]: https://libtmux.org/en/ts/latest/reference/session-session-newwindow/
[ref-session-plan]: https://libtmux.org/en/ts/latest/reference/session-session-plan/
[ref-session-setoption]: https://libtmux.org/en/ts/latest/reference/session-session-setoption/
[ref-session-showoptions]: https://libtmux.org/en/ts/latest/reference/session-session-showoptions/
[ref-session-showresolvedoptions]: https://libtmux.org/en/ts/latest/reference/session-session-showresolvedoptions/
[ref-session-unsetoption]: https://libtmux.org/en/ts/latest/reference/session-session-unsetoption/
[ref-tmuxcommanderror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxcommanderror/
[ref-tmuxengine]: https://libtmux.org/en/ts/latest/reference/engine-tmuxengine/
[ref-tmuxinvocationreport]: https://libtmux.org/en/ts/latest/reference/common-tmuxinvocationreport/
[ref-tmuxtransporterror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxtransporterror/
[ref-window]: https://libtmux.org/en/ts/latest/reference/window-window/
[ref-window-link]: https://libtmux.org/en/ts/latest/reference/window-window-link/
[ref-window-move]: https://libtmux.org/en/ts/latest/reference/window-window-move/
[ref-window-refreshed]: https://libtmux.org/en/ts/latest/reference/window-window-refreshed/
[ref-window-removeplacement]: https://libtmux.org/en/ts/latest/reference/window-window-removeplacement/
[ref-window-rename]: https://libtmux.org/en/ts/latest/reference/window-window-rename/
[ref-window-selectlayout]: https://libtmux.org/en/ts/latest/reference/window-window-selectlayout/
[ref-window-split]: https://libtmux.org/en/ts/latest/reference/window-window-split/
[ref-window-unlink]: https://libtmux.org/en/ts/latest/reference/window-window-unlink/
[ref-windowdirection]: https://libtmux.org/en/ts/latest/reference/constants-windowdirection/
