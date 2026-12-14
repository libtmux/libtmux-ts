<!-- libtmux-logo -->
<div align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/libtmux/libtmux-ts/HEAD/packages/libtmux/assets/logo.svg" type="image/svg+xml">
    <img src="https://raw.githubusercontent.com/libtmux/libtmux-ts/HEAD/packages/libtmux/assets/logo.png" width="128" height="128" alt="libtmux for TypeScript">
  </picture>
</div>
<!-- /libtmux-logo -->

<div align="center">

# libtmux

Typed control of [tmux](https://github.com/tmux/tmux) for Node.js, Bun, and
TypeScript.

[![libtmux](https://img.shields.io/npm/v/libtmux?label=libtmux)](https://www.npmjs.com/package/libtmux)
[![typescript](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml/badge.svg)](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml)
[![tmux](https://img.shields.io/badge/tmux-3.3a%E2%80%933.8a-1bb91f)](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml)
[![dependencies](https://img.shields.io/badge/dependencies-0-1bb91f)](https://github.com/libtmux/libtmux-ts/blob/master/packages/libtmux/tests/unit/package_contract.test.ts)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![libtmux.org](https://img.shields.io/badge/docs-libtmux.org-0b7285)](https://libtmux.org/en/ts/latest/core/)

</div>

Read a server once into an [immutable snapshot][ref-server-snapshot],
[query it][ref-selection-where] with declarative criteria,
[change it][ref-session-newwindow] with typed calls, and
[hear changes][ref-server-watch] as tmux makes them. For agents, launchers, test
harnesses and dashboards.

Part of [libtmux for TypeScript](https://github.com/libtmux/libtmux-ts#readme).
An MCP server, a workspace builder and a workspace command build on this
package: see [Packages](#packages).

With npm:

```console
$ npm install libtmux
```

With pnpm:

```console
$ pnpm add libtmux
```

With Yarn:

```console
$ yarn add libtmux
```

With Bun:

```console
$ bun add libtmux
```

Needs tmux 3.3a or newer, [Node.js](https://nodejs.org) 22 or newer or
[Bun](https://bun.sh) 1.3.14 or newer, and TypeScript 5.7+ or plain ESM
JavaScript.

Runs on Linux, including WSL. macOS is supported on a best-effort basis,
and CI coverage for it is highly limited.

> Releases are numbered `0.1.N`. The API is not settled: any release may change
> or remove exported identifiers. Pin an exact version, and read the
> [changelog](CHANGELOG.md) before you upgrade.

**Contents** — [Quick start](#quick-start) ·
[Read what tmux holds](#read-what-tmux-holds) ·
[Find sessions, windows, and panes](#find-sessions-windows-and-panes) ·
[Change sessions, windows, and panes](#change-sessions-windows-and-panes) ·
[Run several commands at once](#run-several-commands-at-once) ·
[Own and reuse tmux resources](#own-and-reuse-tmux-resources) ·
[Run a program and read its output](#run-a-program-and-read-its-output) ·
[Type into a pane and wait](#type-into-a-pane-and-wait) ·
[Watch tmux change](#watch-tmux-change) ·
[Choosing how work is arranged](#choosing-how-work-is-arranged) ·
[Options and hooks](#options-and-hooks) · [Environments](#environments) ·
[Errors](#errors) · [Test your own code](#test-your-own-code) ·
[Run inside tmux](#run-inside-tmux) · [tmux versions](#tmux-versions) ·
[Consumers](#consumers) · [Packages](#packages) · [Entrypoints](#entrypoints) ·
[What it leaves out](#what-it-leaves-out) ·
[Support and status](#support-and-status) · [Documentation](#documentation) ·
[License](#license)

## Quick start

Save this as `quickstart.mjs`. It starts a private server, splits the editor
window and prints its pane count. It sends a command to the first pane and
stops the server on exit.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const editor = await session.newWindow({ name: "editor" });
  await editor.split();

  const snapshot = await server.snapshot();
  const window = snapshot.windows.where({ name: "editor" }).one();

  console.log(window.panes.length);
  await window.panes.at(0)?.sendKeys("echo hello");
});
```

Run it with Node.js or Bun.

```console
$ node quickstart.mjs
2
$ bun quickstart.mjs
2
```

- With no `socketName` or `socketPath`, `new Server()` drives the server your own
  `tmux` command does: the one `TMUX` names inside tmux, otherwise tmux's
  default socket.
- `LIBTMUX_SOCKET_PATH` (a path) or `LIBTMUX_SOCKET` (a name) choose another;
  the path wins. A `socketName` or `socketPath` in
  [`ServerOptions`][ref-serveroptions] is never overridden by them.

More: [`examples/`](https://github.com/libtmux/libtmux-ts/tree/master/examples) are runnable programs.

### Choose a pane observation

| What do you need?                             | What to call                                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| The rows visible now or a range of scrollback | `pane.capture()` returns the rendered rows at one instant.                                                                                     |
| The line containing a prompt or message       | `pane.waitForText(pattern, { timeoutMs })` returns the matching line on every supported tmux release.                                          |
| Output produced during an action              | Target the session with `server.watch()` and await `events.ready()` before the action. Read the pane’s output events. This requires tmux 3.7+. |
| Output since an earlier MCP read              | Seed `capture_since` and pass its cursor back. Check `streaming` and `missedBytes` before treating the result as continuous.                   |
| The exit status of a command                  | Use `program.wait()` for a process you started, or `pane.waitForCommand()` with a shell that emits command markers. Both require tmux 3.8+.    |

For session events and subscriptions, see the [control-mode guide](docs/watch.md).

## Start here

1. **[Read the server](#read-what-tmux-holds)** with [`server.snapshot()`][ref-server-snapshot].
   Navigate the sessions, windows and panes in that snapshot without another tmux call.
2. **[Find a handle](#find-sessions-windows-and-panes)** with [`.where()`][ref-selection-where]
   for criteria or [`.filter()`][ref-selection-filter] for a predicate.
3. **[Make a change](#change-sessions-windows-and-panes)** with [`newWindow`][ref-session-newwindow]
   or [`split`][ref-window-split]. Each returns the new handle. [`sendKeys`][ref-pane-sendkeys]
   resolves when tmux accepts the input. To check the result, [wait for text](#type-into-a-pane-and-wait).
4. **[Run several changes](#run-several-commands-at-once)** with
   [`plan`][ref-session-plan] and [`batch`][ref-server-batch].
5. **[Watch for changes](#watch-tmux-change)** with [`server.watch()`][ref-server-watch].
   Use [`server.connect()`][ref-server-connect] to share one control connection across subscriptions.
   Commands still run in separate tmux processes.

More: [`examples/observe/`](https://github.com/libtmux/libtmux-ts/blob/master/examples/observe/README.md) counts the tmux
invocations a snapshot and a hundred queries make.

<details>
<summary><b>Everything on this page</b></summary>

<!-- toc -->

- [Quick start](#quick-start)
  - [Choose a pane observation](#choose-a-pane-observation)
- [Start here](#start-here)
- [Read what tmux holds](#read-what-tmux-holds)
  - [`Server.snapshot`: read the whole server once](#serversnapshot-read-the-whole-server-once)
  - [`ServerSnapshot`: it never changes](#serversnapshot-it-never-changes)
  - [`Server.sessions` and its siblings: one snapshot each](#serversessions-and-its-siblings-one-snapshot-each)
  - [`Window.refreshed`: read one handle at a later instant](#windowrefreshed-read-one-handle-at-a-later-instant)
- [Find sessions, windows, and panes](#find-sessions-windows-and-panes)
  - [`Selection.where` and `Selection.filter`: criteria or a predicate](#selectionwhere-and-selectionfilter-criteria-or-a-predicate)
  - [Operators: strings, AND/OR/NOT, regular expressions and relations](#operators-strings-andornot-regular-expressions-and-relations)
  - [`ClientWhere`: clients are queryable too](#clientwhere-clients-are-queryable-too)
  - [`Selection`: immutable, ordered, iterable](#selection-immutable-ordered-iterable)
  - [Relations are properties](#relations-are-properties)
  - [Handles read in TypeScript names](#handles-read-in-typescript-names)
  - [Field values arrive decoded](#field-values-arrive-decoded)
  - [Criteria take decoded values and wire text](#criteria-take-decoded-values-and-wire-text)
  - [`QueryValidationError`: numbers must be exact](#queryvalidationerror-numbers-must-be-exact)
  - [`encodeWhereDocument`: store a query](#encodewheredocument-store-a-query)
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
- [Own and reuse tmux resources](#own-and-reuse-tmux-resources)
- [Run a program and read its output](#run-a-program-and-read-its-output)
  - [`Server.run`: one call, only the output](#serverrun-one-call-only-the-output)
  - [`Server.spawn`: drive it, then wait](#serverspawn-drive-it-then-wait)
  - [`Program.stream`: follow it as it writes](#programstream-follow-it-as-it-writes)
  - [`Program.output`: read it once it ends](#programoutput-read-it-once-it-ends)
  - [`Program.kill`: end it yourself](#programkill-end-it-yourself)
  - [`Pane.runCommand`: use the pane's shell](#paneruncommand-use-the-panes-shell)
  - [`input`: give it a stdin](#input-give-it-a-stdin)
  - [`separateStderr`: keep stderr apart](#separatestderr-keep-stderr-apart)
  - [`signal`: cancel a run](#signal-cancel-a-run)
  - [`placement` and `keep`: run it where a person sees it](#placement-and-keep-run-it-where-a-person-sees-it)
  - [`orphanAfterMs`: end it with this process](#orphanafterms-end-it-with-this-process)
- [Type into a pane and wait](#type-into-a-pane-and-wait)
  - [`Pane.sendKeys`: type, then read what it said](#panesendkeys-type-then-read-what-it-said)
  - [`Pane.waitForCapture`: wait for text on screen](#panewaitforcapture-wait-for-text-on-screen)
  - [`Server.watch`: wait for a pane to print something](#serverwatch-wait-for-a-pane-to-print-something)
  - [`Pane.waitForStable`: wait for the visible screen to settle](#panewaitforstable-wait-for-the-visible-screen-to-settle)
  - [`Server.connect`: act, then wait, with an observer](#serverconnect-act-then-wait-with-an-observer)
  - [`Pane.waitForCommand`: a command's status from the shell's marks](#panewaitforcommand-a-commands-status-from-the-shells-marks)
  - [`Pane.waitForExit`: wait for a pane you did not start](#panewaitforexit-wait-for-a-pane-you-did-not-start)
  - [`waitForAnyPaneText` and `waitForAllPaneText`: wait across panes](#waitforanypanetext-and-waitforallpanetext-wait-across-panes)
- [Watch tmux change](#watch-tmux-change)
  - [`Server.watch`: hear changes as they happen](#serverwatch-hear-changes-as-they-happen)
  - [`armTextMatch`: wait for output after sending input](#armtextmatch-wait-for-output-after-sending-input)
  - [Wait for a native event or a change in a tmux format](#wait-for-a-native-event-or-a-change-in-a-tmux-format)
  - [`PaneTail.open`: retain output with a cursor](#panetailopen-retain-output-with-a-cursor)
  - [`pauseAfterSeconds`: pace a busy pane](#pauseafterseconds-pace-a-busy-pane)
  - [`Server.connect`: pair commands with the observer](#serverconnect-pair-commands-with-the-observer)
  - [Subscribing to a format](#subscribing-to-a-format)
  - [`waitFor`: wait for something to happen](#waitfor-wait-for-something-to-happen)
- [Choosing how work is arranged](#choosing-how-work-is-arranged)
  - [`maxInFlight`: how many commands run at once](#maxinflight-how-many-commands-run-at-once)
  - [`TmuxEngine`: put tmux behind SSH, a container, or a daemon](#tmuxengine-put-tmux-behind-ssh-a-container-or-a-daemon)
  - [`Server.withConnection`: a connection for one block](#serverwithconnection-a-connection-for-one-block)
  - [`onInvocation`: see what it runs](#oninvocation-see-what-it-runs)
  - [Record a bounded activity journal](#record-a-bounded-activity-journal)
  - [Deadlines and cancellation: `timeoutMs` and `signal`](#deadlines-and-cancellation-timeoutms-and-signal)
- [Options and hooks](#options-and-hooks)
  - [`Session.setOption`: read and write options and hooks](#sessionsetoption-read-and-write-options-and-hooks)
- [Environments](#environments)
  - [`Session.setEnvironment`: seed a variable for every pane](#sessionsetenvironment-seed-a-variable-for-every-pane)
- [Errors](#errors)
  - [`TmuxCommandError`: tmux said no](#tmuxcommanderror-tmux-said-no)
  - [`TmuxTransportError`: no answer](#tmuxtransporterror-no-answer)
  - [`TmuxServerRestartedError`: the daemon is gone](#tmuxserverrestartederror-the-daemon-is-gone)
  - [`TmuxAcquisitionError`: retry a failed rollback](#tmuxacquisitionerror-retry-a-failed-rollback)
  - [`Server.isAlive`: ask without raising](#serverisalive-ask-without-raising)
  - [`LibTmuxError`: the base class](#libtmuxerror-the-base-class)
  - [Query errors: `NoMatchError` and its relatives](#query-errors-nomatcherror-and-its-relatives)
  - [Migrating from alpha.9](#migrating-from-alpha9)
- [Test your own code](#test-your-own-code)
  - [`recordInvocations` and `replayInvocations`: no tmux in unit tests](#recordinvocations-and-replayinvocations-no-tmux-in-unit-tests)
- [Run inside tmux](#run-inside-tmux)
  - [`Session.fromEnv`: find the session you are in](#sessionfromenv-find-the-session-you-are-in)
- [tmux versions](#tmux-versions)
  - [Named features with `Server.capabilities`](#named-features-with-servercapabilities)
  - [Native capabilities with `tmuxCatalogue`](#native-capabilities-with-tmuxcatalogue)
  - [`VersionTooLowError`: tmux older than 3.3a is refused](#versiontoolowerror-tmux-older-than-33a-is-refused)
  - [Features above the floor](#features-above-the-floor)
- [Consumers](#consumers)
- [Packages](#packages)
  - [`@libtmux/mcp`: a tmux server for agents](#libtmuxmcp-a-tmux-server-for-agents)
  - [`@libtmux/workspace`: tmuxp-style workspaces as data](#libtmuxworkspace-tmuxp-style-workspaces-as-data)
  - [`@libtmux/workspace-cli`: `tmux-workspace` for the shell](#libtmuxworkspace-cli-tmux-workspace-for-the-shell)
- [Entrypoints](#entrypoints)
- [What it leaves out](#what-it-leaves-out)
- [Support and status](#support-and-status)
- [Documentation](#documentation)
- [License](#license)

<!-- /toc -->

Also: [API reference](docs/api.md) · [Benchmarks](docs/benchmarks.md)

Hosted: [API reference][ref-reference] ·
[Guides][guides] ·
[Topics][topics] ·
[Concepts][concepts]

</details>

## Read what tmux holds

A snapshot is one read of the whole server. Everything reachable from it
resolves locally, and it never changes.

### [`Server.snapshot`][ref-server-snapshot]: read the whole server once

`snapshot()` returns a [`ServerSnapshot`][ref-serversnapshot] with a
[`Selection`][ref-selection] for sessions, windows, panes and clients.
If tmux cuts a row short, the server can [repeat the whole read once](docs/contracts.md#snapshots-and-handles).

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const snapshot = await server.snapshot();

  snapshot.sessions; // Selection<Session>
  snapshot.windows; // Selection<Window>
  snapshot.panes; // Selection<Pane>
  snapshot.clients; // Selection<Client>
});
```

Reading a property issues no tmux command.

### [`ServerSnapshot`][ref-serversnapshot]: it never changes

Acquire again to see later state. The earlier snapshot keeps reporting its own
instant, so a value you captured cannot shift underneath you:

```ts
const before = await server.snapshot();
await server.newSession({ name: "later" });

before.sessions.length; // unchanged
(await server.snapshot()).sessions.length; // includes "later"
```

To check whether the same daemon still answers on this socket, compare
the snapshot's pid and start time with [`server.daemonIdentity()`][ref-server-daemonidentity].
This call reads both fields without listing any objects.

```ts
const { pid, startTime } = snapshot.daemonIdentity;
const current = await server.daemonIdentity();
if (current.pid !== pid || current.startTime !== startTime) {
  console.log("tmux restarted");
}
```

### [`Server.sessions`][ref-server-sessions] and its siblings: one snapshot each

[`windows()`][ref-server-windows], [`panes()`][ref-server-panes] and
[`clients()`][ref-server-clients] sit beside it, and each takes a snapshot of
its own.

- Several calls in a row cost several round trips and describe several instants.
- Take one `snapshot()` and read the collections off it.
- [Why](docs/contracts.md#snapshots-and-handles) the per-call accessors cost
  an invocation each.

### [`Window.refreshed`][ref-window-refreshed]: read one handle at a later instant

`refreshed()` answers with a new handle and leaves the receiver alone, so the
snapshot you hold keeps agreeing with itself:

```ts
const window = snapshot.windows.one({ name: "editor" });
await window.rename("build");

window.name; // "editor" — the instant this was read at
(await window.refreshed()).name; // "build"
```

A window keeps its placement, so one linked into two sessions stays on the one
you resolved. [The contract](docs/contracts.md#snapshots-and-handles) covers
why a handle never advances in place.

## Find sessions, windows, and panes

Ask a snapshot for what you want. [`.where()`][ref-selection-where] takes
declarative criteria and [`.filter()`][ref-selection-filter] a predicate; they
are never overloaded into each other. More: the [querying guide][guide-querying]
and [queries concept][concept-queries].

### [`Selection.where`][ref-selection-where] and [`Selection.filter`][ref-selection-filter]: criteria or a predicate

`.where()` takes criteria as data, and [`encodeWhereDocument`][ref-encodewheredocument]
serializes them in a model-tagged document. `.filter()` takes an ordinary
predicate, and `.map()` returns an array:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const snapshot = await server.snapshot();

  snapshot.panes.where({ currentCommand: "vim" });
  snapshot.panes.filter(
    (pane) => pane.currentCommand?.startsWith("v") === true,
  );
  snapshot.panes.map((pane) => pane.id); // an array, not a Selection
});
```

- Most programs need only equality and a relation: [`one({ id })`][ref-selection-one]
  re-finds something you hold, and `{ session: { is: { id } } }` scopes a query
  to it.
- The operators below are for a caller exploring a server it did not build, or
  running a query it did not write: a saved filter, a `--where` flag, an
  agent's argument.
- If you know the ids, you do not need them.

### Operators: strings, AND/OR/NOT, regular expressions and relations

Criteria support equality, string operators, `AND`/`OR`/`NOT`, regular
expressions as data, and relation quantifiers:

```ts
snapshot.sessions.where({
  AND: [
    { name: { startsWith: "prod" } },
    { windows: { some: { name: { regex: { pattern: "^log", flags: "" } } } } },
  ],
});

snapshot.windows.where({ session: { is: { name: "work" } } });
```

Matching is case-sensitive unless you say otherwise:

```ts
snapshot.sessions.where({ name: { contains: "API", mode: "insensitive" } });
```

[`decodeWhereDocument`][ref-decodewheredocument] validates a document read from a
config file, an MCP call or a CLI. Every field and operator is in the
[criteria reference](docs/criteria.md).

### [`ClientWhere`][ref-clientwhere]: clients are queryable too

[`SessionWhere`][ref-sessionwhere], [`WindowWhere`][ref-windowwhere] and
[`PaneWhere`][ref-panewhere] have a sibling for clients. A client has no id, so
it is identified by its terminal, and a control client has none:

<!-- static: names a terminal device that exists only on the reader's machine -->

```ts
snapshot.clients.where({ controlMode: "1" });
snapshot.clients.where({ session: { is: { name: "work" } } });
snapshot.clients.one({ tty: "/dev/pts/3" });
```

### [`Selection`][ref-selection]: immutable, ordered, iterable

A `Selection` is immutable, ordered and replayable. It is `Iterable`, but it is
not an `Array`:

```ts
selection.length;
selection.at(0);
selection.toArray();
[...selection];
```

The cardinality helpers [`first`][ref-selection-first], [`one`][ref-selection-one],
[`oneOrUndefined`][ref-selection-oneorundefined], [`exists`][ref-selection-exists]
and [`count`][ref-selection-count] each accept optional criteria:

```ts
selection.first({ name: "work" });
selection.one({ name: "work" }); // NoMatchError / MultipleMatchesError
selection.oneOrUndefined({ name: "work" });
selection.exists({ name: "work" });
selection.count({ name: "work" });
```

### Relations are properties

The data was already acquired, so reading a relation issues no tmux command.
[`Server`][ref-server] accessors are the async ones, because they acquire:

```ts
session.windows; // Selection<Window>
session.panes; // Selection<Pane>
window.session; // Session | undefined
window.linkedSessions; // every session a window is linked into
pane.window;
client.pane;
```

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  // Each call takes its own snapshot.
  console.log((await server.sessions()).count()); // 1
  console.log((await server.windows()).count()); // 1
  console.log((await server.panes()).count()); // 1
  console.log((await server.clients()).count()); // 0
});
```

### Handles read in TypeScript names

Look up a field’s tmux token, decoded type and first supported version in
the [session](docs/api.md#session-fields), [window](docs/api.md#window-fields),
[pane](docs/api.md#pane-fields) or [client](docs/api.md#client-fields) table.

tmux's own token names stay available under `format`, which is also where you
reach fields the shortened names do not cover:

```ts
pane.id; // pane_id
pane.currentCommand; // pane_current_command
window.index; // window_index
session.name; // session_name

pane.format.pane_current_command;
```

Object ids are authenticated before a snapshot handle or event exposes them,
and their brands stop an id already read as one kind from being mixed with
another:

```ts
import type { PaneId, PaneIdInput } from "libtmux";

const capturedPane: PaneId = pane.id;
const configuredPane: PaneIdInput = "%0";
```

### Field values arrive decoded

tmux has one wire type, and everything on it is text. A field whose shape this
port knows is decoded on the way out, so a pid is an authenticated safe
integer, a flag is a boolean, and a timestamp is a `Date`:

```ts
pane.panePid; // SafeInteger | null
pane.active; // boolean | null
session.created; // Date | null
window.index; // SafeInteger — an identity tmux always populates
```

The text is never lost: `format` is the row as it arrived. Anything this port
does not decode is left exactly as tmux sent it, empty string included.

```ts
pane.format.pane_pid; // "2334787"
pane.format.pane_active; // "1"
```

### Criteria take decoded values and wire text

- A non-null decoded value lowers to its exact wire spelling.
- A `null` criterion matches every value the field's decoder treats as absent
  or invalid, including an empty typed field and a time reported as `0`.
- Serialized bytes use stable tmux field names and text values; a decoded
  `WhereDocumentV1` restores camelCase names, so one type covers what you write
  and what comes back.

```ts
import { isSafeInteger } from "libtmux";

snapshot.panes.where({ active: true });
snapshot.panes.where({ active: "1" }); // what a flag encodes to
snapshot.windows.where({ index: 3 }); // a number, written as one
snapshot.panes.where({ panePid: "2334787" }); // or its wire text
snapshot.panes.where({ panePid: pane.panePid }); // the pane process
const candidate = Number(process.env["BUILD_PID"]);
if (isSafeInteger(candidate)) snapshot.panes.where({ panePid: candidate });
```

### [`QueryValidationError`][ref-queryvalidationerror]: numbers must be exact

- A numeric criterion takes any `number`. One that is not an exact integer —
  `NaN`, an infinity, a fraction, an unsafe integer — raises the error, naming
  the field it was written under.
- `SafeInteger` is what decoded fields carry, so a value read off a handle is
  already proven exact.
- `safeInteger` authenticates a number from elsewhere and throws when it is
  not; [`isSafeInteger`][ref-issafeinteger] narrows without throwing.

Invalid wire spellings remain type errors:

<!-- static: the calls are intentionally invalid and would throw if executed -->

```ts
// @ts-expect-error a flag encodes to "0" or "1"; nothing else is a flag
snapshot.panes.where({ active: "yes" });
// @ts-expect-error and no number encodes to "banana"
snapshot.panes.where({ panePid: "banana" });
```

A `string` you have at runtime — from a config file, an argument, a raw
`.format` value — says nothing yet about which it is. Say what it means:

```ts
import { safeInteger } from "libtmux";

const fromConfig = process.argv[2] ?? "";
// A number: refused here, by `safeInteger`, rather than at the query.
snapshot.windows.where({ index: safeInteger(Number(fromConfig)) });
// Or ask about the characters rather than the value, which is what the
// substring operators are for and why they stay plain strings.
snapshot.windows.where({ index: { contains: fromConfig } });
```

Together, on a server with two windows. This is a literal excerpt of
[`examples/fields/fields.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/fields/fields.ts), which the
integration suite runs against a real tmux server:

<!-- runs: examples/fields/fields.ts -->

```ts
const snapshot = await server.snapshot();
const panes = snapshot.panes.where({ session: { is: { name: "fields" } } });

// Numbers arrive as numbers, so geometry is arithmetic rather than parsing.
const area = panes
  .toArray()
  .reduce((total, pane) => total + (pane.width ?? 0) * (pane.height ?? 0), 0);

// Flags arrive as booleans. `"0"` is truthy; `false` is not.
const activeCount = panes.count({ active: true });

// A criterion takes the decoded shape as readily as the text tmux sends.
const pids = panes
  .toArray()
  .map((pane) => pane.panePid)
  .filter((pid) => pid !== null);

// Times arrive as Date.
const created = snapshot.sessions.one({ name: "fields" }).created;
if (created === null)
  throw new Error("expected tmux to report a creation time");
const sessionAgeMs = Date.now() - created.getTime();

// The text tmux actually sent is still on the row. Each window has an active
// pane, so this narrows to one window before asking for one pane.
const raw = panes.one({ active: true, window: { is: { name: "second" } } })
  .format.pane_active;
if (raw !== "1")
  throw new Error(
    `expected the raw row to hold "1", saw ${JSON.stringify(raw)}`,
  );
```

tmux 3.8 added history and output generations. The output generation is
a `bigint` that advances even for output without a newline.
[`Server.formatSupport`](docs/api.md#serverformatsupport) checks the connected daemon.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const field = await server.formatSupport("pane_output_generation");
  if (field.supported) console.log(session.activePane?.outputGeneration);
});
```

### [`encodeWhereDocument`][ref-encodewheredocument]: store a query

Criteria are camelCase too. WHERE documents use tmux's stable spellings so a
stored query stays readable by other tools:

```ts
import { decodeWhereDocument, encodeWhereDocument } from "libtmux";

const encoded = encodeWhereDocument({
  model: "pane",
  version: 1,
  where: { title: { contains: "log" } },
});
const document = decodeWhereDocument(JSON.parse(encoded) as unknown);
if (document.model === "pane") snapshot.panes.where(document.where);
```

[`compileBoundedRegex`][ref-compileboundedregex] applies the same bounded
regular-expression grammar when arbitrary input needs it:

```ts
import { compileBoundedRegex } from "libtmux";

const matcher = compileBoundedRegex("^ready-[0-9]+$");
if (!matcher.test("ready-12")) throw new Error("expected a match");
```

- A criterion is spelled like the accessor it filters: a pane reads
  `pane.currentCommand` and filters on `currentCommand`.
- Keep the prefix when a shorter name already has a meaning. For example,
  `panePid` selects the process running in a pane, `clientPid` selects a
  client process and `pid` identifies the daemon. The `sessionWindows`
  field counts windows and the `windows` relation selects them.
- Fields that hold one value for the whole server — `version`, `pid`,
  `socketPath` — are readable on a handle but are not criteria.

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

[`Window.selectLayout`][ref-window-selectlayout], [`Pane.resize`][ref-pane-resize],
[`Pane.sendKeys`][ref-pane-sendkeys] and the rest sit beside them. Sessions,
windows, and panes:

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
- [How](docs/contracts.md#operations) one invocation does it when tmux offers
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

A handle names the placement it was read at, `session:index`, and tmux refuses
a write when that index now holds another window, with a `LibTmuxError` and no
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
- [The contract](docs/contracts.md#operations) covers both.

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

Unsuccessful slots report a reason and retain the original error when
available. An interrupted submission can be `unknown`. The group never
retries it.
See [group limits and cancellation](docs/contracts.md#pane-groups).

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
UTF-16 code units in capture lines joined with LF. See [text locations](docs/contracts.md#text-locations)
for bounds, multiline matching and capture provenance.

Use `Pane.watchScreen` when a consumer needs full snapshots of the pane's
visible text. The initial frame and later geometry, process and reconnect
resets start a new local epoch. Captures can omit intermediate output.
Iterator return, scope exit or an abort ends a pending read.

```ts
await using screens = pane.watchScreen();
const first = await screens.next();
if (!first.done) console.log(first.value.lines.join("\n"));
```

On tmux 3.8 or newer, `Pane.captureRows` returns physical rows and each
recorded history-entry time in Unix seconds. Blank rows and wrapped
segments remain separate. The timestamp records when tmux moved the row
into scrollback. The program may have printed it earlier.

```ts
if (await server.versionAtLeast("3.8")) {
  const rows = await pane.captureRows({ start: -100 });
  const first = rows.find((row) => row.historyEnteredAt !== null);
  console.log(first?.text);
}
```

### [`Pane.captureCells`](docs/api.md#panecapturecells): read the pane grid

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

More: [Pane cells](docs/contracts.md#pane-cells).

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
- `sameTmuxIdAs` is the raw-id comparison; [`refreshed`][ref-window-refreshed] returns a new handle.
- [`showOptions`][ref-session-showoptions], [`setOption`][ref-session-setoption] and [`unsetOption`][ref-session-unsetoption] read one object's own view; the
  global defaults are [`Server.showGlobalOptions`][ref-server-showglobaloptions]
  and its siblings.
- [`Pane.pipeTo`][ref-pane-pipeto] streams a pane to a command, and
  [`Server.saveBuffer`][ref-server-savebuffer] writes a buffer to a file.
- [Details](docs/contracts.md#handles-and-options), including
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

[`plan`][ref-session-plan] describes a mutation instead of running it. It takes what the direct call
takes and resolves to what the direct call resolves to; `batch` runs the planned
commands in order and resolves all of them from one final snapshot:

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
  [The benchmarks](docs/benchmarks.md) measure both.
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
  [Batch failure handling](docs/contracts.md#batching)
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

Both commands below ask for window 7. tmux creates `editor`, then refuses
`logs` because that index is taken. The program prints `command 1 editor`.
The count comes from the batch error. A fresh snapshot shows which window
survived.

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
- Take a [`snapshot()`][ref-server-snapshot] afterwards when you need to know what survived.
- [Why](docs/contracts.md#batching) the results are positional and each command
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

## Own and reuse tmux resources

Use `ownSession()`, `ownWindow()`, or `ownPane()` when your program should
clean up what it creates. Dispose the owner with `await using` or pass it
to `withOwned()`. A find-or-create result identifies who owns the resource.

The [ownership guide](docs/lifecycle.md) shows how to match a pane by role,
adopt a handed-off resource, and retry a failed disposal.

## Run a program and read its output

[`Server.run`][ref-server-run] and [`Server.spawn`][ref-server-spawn] require
[tmux 3.8 or newer](docs/contracts.md#program-runs). Use `run` for the final
result. Use `spawn` to send keys, stream output or stop the program yourself.
The later recipes are excerpts of
[`examples/program/program.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/program/program.ts).

### [`Server.run`][ref-server-run]: one call, only the output

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const result = await server.run(["git", "--version"], { timeoutMs: 10_000 });

  result.success; // true
  result.output.startsWith("git version"); // true
});
```

- By default the program runs in a detached session of its own, removed before
  the call returns. Nothing is typed, so `output` holds no command line or echo,
  and `argv` reaches the program unexpanded: `["echo", "$HOME"]` prints `$HOME`.
- A server left with no session exits, unless its `exit-empty` option is off,
  and the next run starts it again. A session of your own keeps it up.
- `output` is the terminal's rendering, scrollback included. Check both loss
  flags even after a successful exit. `lostStart` means the first lines
  scrolled past `historyLimit`. `lostEnd` means tmux missed the end mark,
  so the last lines may be missing.
- `historyLimit` bounds `output` to that many rows of scrollback plus the
  screen, newest kept. Pass a lower one to bound a run's output.
- A program that never ran rejects with
  [`ProgramStartError`][ref-programstarterror]. Its `reason` says why, and its
  `exitCode` is the 127 or 126 a shell would report.
- `timeoutMs` ends the program and reports `timedOut` with what it printed so
  far; `signal` ends it and rejects.
- `{ from: pane }` runs it in a background window of that pane's session, in the
  pane's directory, with the session's tmux environment.
  [`Pane.sendKeys`][ref-pane-sendkeys] is the way into the pane's own shell.
- The program runs on the tmux server's machine, which need not be this one;
  `input`, `separateStderr` and `stream: true` need it here.

### [`Server.spawn`][ref-server-spawn]: drive it, then wait

<!-- runs: examples/program/program.ts -->

```ts
await using vim = await server.spawn([
  "vim",
  "-Nu",
  "NONE",
  "-i",
  "NONE",
  "-n",
  file,
]);
await vim.pane.waitForText(/\S/u, { timeoutMs: 10_000 });
await vim.pane.sendKeys(`ggO${line}`, { enter: false });
await vim.pane.sendKeys("Escape", { enter: false });
await vim.pane.sendKeys(":wq");
const { exitCode } = await vim.wait({ timeoutMs: 10_000 });
```

- `spawn` returns a [`Program`][ref-program] once the program has started. A
  full-screen program may still be setting up its terminal then and discard
  early keys, so wait for its first screen with
  [`Pane.waitForText`][ref-pane-waitfortext] before typing.
- Each running program holds one tmux client, its exit watch, until it ends.
- `await using` ends the program and removes its pane however the scope leaves.
  Without it, call [`kill()`][ref-program-kill] in a `finally`.
- A `wait` that gives up throws `WaitTimeoutError` and leaves the program
  running, where `run` ends it and reports `timedOut`.
- With `{ stream: true }`, [`program.stream()`][ref-program-stream] yields what
  the program writes until it exits. `maxStreamBytes` caps the copy, and the
  stream then throws [`StreamLimitError`][ref-streamlimiterror]. If tmux closes
  the pane before the end is read, it ends with `OutputLostError`.

### [`Program.stream`][ref-program-stream]: follow it as it writes

<!-- runs: examples/program/program.ts -->

```ts
await using program = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  stream: true,
});
for await (const chunk of program.stream()) onChunk(chunk);
```

- The text is the terminal's as written: `\r\n` line ends and escape sequences
  left in. The stream ends once the program has exited and its last write has
  arrived.
- To stop a pending read, call `await reader.return()` on the iterator from
  `program.stream()` or `program.streamBytes()`. Aborting a supplied `signal`
  rejects the read with `TmuxTransportError` of kind `cancelled`. Both leave
  the program and any other readers running.
- [`Program.streamBytes`][ref-program-streambytes] reads the same terminal copy
  as bytes. Its chunks own their buffers and preserve NUL and invalid UTF-8.

### [`Program.output`][ref-program-output]: read it once it ends

<!-- runs: examples/program/program.ts -->

```ts
await using program = await server.spawn(argv);
await program.wait({ timeoutMs: 10_000 });
const screen = await program.output();
if (screen.lostStart || screen.lostEnd) {
  throw new Error("The program's screen may be incomplete");
}
```

- `screen.text` includes scrollback and joins wrapped lines. `lostStart`
  means tmux dropped older lines. `lostEnd` means the end mark is missing.
- Before `wait()`, check `screen.ended`. A live pane can produce more
  output even when both loss flags are false.
- After `kill()` or `await using` removes the pane, `output()` raises
  `ObjectNotFoundError`.

### [`Program.kill`][ref-program-kill]: end it yourself

<!-- runs: examples/program/program.ts -->

```ts
const service = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  orphanAfterMs: 10_000,
  stream: true,
});
await service.kill();
```

- `kill()` sends SIGTERM, then SIGKILL two seconds later, to the program's
  process group, and resolves once tmux has reaped it. It then removes the
  pane, unless `keep` is set, and the program's files.
- Every call waits for the same end, so a second `kill()`, or `await using`
  after one, is safe.

### [`Pane.runCommand`](docs/api.md#paneruncommand): use the pane's shell

Run inside an existing POSIX or `fish` shell when the command needs that shell's directory,
variables, or functions. Use [`Server.run`][ref-server-run] for an owned pane.
`Pane.runCommand` requires tmux 3.3a or newer.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ shellCommand: "sh -i" });
  const pane = session.panes.one();
  await pane.sendKeys("project=docs", { literal: true });
  const result = await pane.runCommand("printf '%s\\n' \"$project\"");

  result.outcome; // "completed"
  result.output; // "docs"
});
```

See the [shell command contract](docs/contracts.md#shell-commands) before
using output from a shared pane.

### [`input`][ref-spawnoptions]: give it a stdin

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(["sort"], { input });
```

- `input` is a string or bytes, written to a private file the program reads,
  so it passes through no shell quoting and no tmux command.
- The terminal stays the program's output, so `output` reads as before.
- It needs the tmux server on this machine; one elsewhere is refused with
  `ServerNotLocalError` before the program starts.

### [`separateStderr`][ref-runoptions]: keep stderr apart

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(argv, { separateStderr: true });
```

- stderr goes to a private file rather than the terminal and comes back as
  `stderr`, as written, so `output` holds stdout alone.
- stderr is then no terminal, which a program that colors its errors notices.
- Like `input`, it needs the tmux server on this machine.

### [`signal`][ref-runoptions]: cancel a run

<!-- runs: examples/program/program.ts -->

```ts
const outcome = await server.run(argv, { signal }).catch((error: unknown) => {
  if (!(error instanceof TmuxTransportError) || error.kind !== "cancelled")
    throw error;
  return { cancelled: error.delivery };
});
```

- An abort ends the program and removes its pane, and the call rejects with
  [`TmuxTransportError`][ref-tmuxtransporterror] of kind `cancelled`.
- `delivery` says how far it got: `not_started` when nothing ran,
  `indeterminate` when setup was cut short and the program may have begun, and
  `written` once it had started.
- `spawn` takes `signal` too, for setup alone; once it returns, the program is
  yours to end. A cancelled `wait()` or `stream()` leaves the program running,
  with `delivery` `replied`.

### [`placement` and `keep`][ref-spawnoptions]: run it where a person sees it

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(argv, {
  from: pane,
  keep: true,
  placement: "split",
});
```

- `placement: "split"` splits `pane` without moving focus, so a person sees
  the program run. `"window"`, the default with `from`, is a background window
  of that pane's session.
- `keep: true` leaves the pane, dead and showing the output, once the program
  ends. A kept split closes at the next key pressed in it.
- Either way the program runs in the pane's directory with the session's tmux
  environment; the pane's own shell is not involved.

### [`orphanAfterMs`][ref-spawnoptions]: end it with this process

<!-- runs: examples/program/program.ts -->

```ts
const service = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  orphanAfterMs: 10_000,
  stream: true,
});
```

- This process renews a lease on the program every third of `orphanAfterMs`.
  Should it exit or die without `kill()`, tmux ends the program and removes
  its pane within that time.
- Every `run` and `spawn` holds one, a minute long unless set.
  `orphanAfterMs: null` takes none, for a program meant to outlive this
  process.
- A shorter lease ends an orphan sooner, but an event-loop stall longer than
  the lease ends a live program too, as though this process had died.
- A debugger paused at a breakpoint is such a stall: its renewals stop with
  everything else. Debugging past a minute, pass a longer `orphanAfterMs`, or
  `null`, so the program is there when you resume.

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
  interleaves between them. [Details](docs/contracts.md#waiting-and-recipes).

### [`Pane.waitForCapture`](docs/api.md#panewaitforcapture): wait for text on screen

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

More: [Capture predicates](docs/contracts.md#captured-screen-predicates).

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

### [`Pane.waitForStable`](docs/api.md#panewaitforstable): wait for the visible screen to settle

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

[More about pane waits](docs/contracts.md#pane-waits).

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
- Requires tmux 3.8 or newer. [Details](docs/contracts.md#pane-waits).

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

### [`waitForAnyPaneText` and `waitForAllPaneText`](docs/contracts.md#waiting-across-panes): wait across panes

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
  them and `bufferSize` sets the bound. [More](docs/contracts.md#watching).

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

### [`PaneTail.open`](src/pane_tail.ts): retain output with a cursor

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
[More about pane-tail cursors](docs/contracts.md#retain-pane-output-with-cursors).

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

The [control-mode guide](docs/watch.md) covers subscriptions, dropped
events, busy panes, and waiting for a change to appear in a snapshot.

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
  [The benchmarks](docs/benchmarks.md) show twelve concurrent creations costing
  the same processes as twelve in order.
- Waiting for a slot spends the request's own deadline. A request that never
  gets one has a [`TmuxTransportError`][ref-tmuxtransporterror] with `delivery`
  of `"not_started"`. That command can be retried without duplicating it.
- `signal` cancels the wait as it cancels the command.
- An invocation that ends in a wait, such as `wait-for` or a running program's
  start, takes no slot: it holds a client for as long as the wait.
  [More](docs/contracts.md#concurrency-and-engines).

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

- [`pipeline`][ref-server-pipeline] and `batch` stay per-call-site choices, because both stop at the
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

### Record a bounded activity journal

`ActivityJournal` keeps command metadata and received pane events in memory.
Its default limits are 256 entries and 65,536 UTF-8 bytes of serialized
entries. Supply a `capture` callback to retain selected argument text, output
or error messages. An oversized entry consumes a sequence number and increments
`discarded.oversized`. Queue overflow, disconnects and a pane’s pause and resume are recorded as gaps. The pane ID identifies which pane lost output during a pause.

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
connection. Closing the journal releases that subscription. Sequence numbers
and epochs are local to the recorder. `startingDaemon` records the identity
supplied at construction. A reconnect begins another epoch.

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
  [Batch failure handling](docs/contracts.md#batching)
- The default applies to every command, including the version probe and the
  reads behind `snapshot()`.
- It does not apply to a popup, a menu, a prompt, a confirmation,
  `display-panes` or `wait-for`, which wait on a person or another command. A
  deadline passed on the call still binds them.
- `signal` is typed structurally, so a real `AbortSignal` satisfies it without
  a DOM or Node library. [More](docs/contracts.md#deadlines-and-cancellation).

## Options and hooks

### [`Session.setOption`][ref-session-setoption]: read and write options and hooks

[`Server.setHook`][ref-server-sethook] accepts built-in names and user hooks
beginning with `@`. `hookNames("session", await server.version())` lists the
native hooks available on that daemon for a session handle. Use `"pane"` or
`"window"` for those handles and `"server"` for global hooks.
Appending to a built-in hook adds a command. Appending to an `@` user hook
concatenates its text. tmux 3.8 lists string keys such as `[-1]` after
numeric indices. See the [options and hooks topic][topic-options-and-hooks]
for scope and inheritance.

```ts
import { hookNames, Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const window = session.windows.one();
  const pane = session.panes.one();
  await server.setBuffer("captured", "captured text");

  // Pane history and stream buffering use separate limits,
  // so output larger than either is gone before anything asks. tmux can send it
  // somewhere durable instead, and write a buffer out without reading it back.
  await pane.pipeTo("cat >> /tmp/build.log");
  await pane.pipeTo();
  await server.saveBuffer("captured", "/tmp/captured.txt");

  await session.setOption("status-left", "[work] ");
  (await session.showOptions()).get("status-left");
  await session.unsetOption("status-left");

  // A handle reports its own view. A session that has set nothing reports
  // nothing, while the defaults governing it are tmux's global tables.
  (await server.showGlobalOptions("session")).get("history-limit");
  await server.setGlobalOption("window", "remain-on-exit", "on");
  await server.unsetGlobalOption("window", "remain-on-exit");

  // Or ask what governs one object, own and inherited resolved together.
  (await session.showResolvedOptions()).get("history-limit");
  (await window.showResolvedOptions()).get("main-pane-width");
  (await pane.showResolvedOptions()).get("allow-rename");
  (await server.showResolvedOptions()).get("message-limit");

  const knownPaneHooks = hookNames("pane", await server.version());
  knownPaneHooks.includes("pane-title-changed");

  // A hook holds a list of commands; a write replaces it unless it appends.
  await server.setHook("after-new-window", "display-message created");
  await server.setHook("after-new-window", "display-message again", {
    append: true,
  });
  await server.showHooks();
  await server.unsetHook("after-new-window");
});
```

- Typed option and hook methods treat names as literal data, including `#`. Use
  [`cmd`][ref-server-cmd] when you deliberately want tmux to expand a computed name.
- Window and pane scopes report only what was set on them, never inherited
  values.
- [`OptionScope`][ref-optionscope] supplies the lowercase scope values when a
  named constant is clearer than a string literal.

## Environments

### [`Session.setEnvironment`][ref-session-setenvironment]: seed a variable for every pane

A session's environment is what tmux hands to the processes it starts. [`Server`][ref-server]
carries the global environment and [`Session`][ref-session] its own:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });

  await session.setEnvironment("DATABASE_URL", "postgres://localhost/dev");
  await session.getEnvironment("DATABASE_URL");
  await session.showEnvironment();
  await session.unsetEnvironment("DATABASE_URL");
  await session.removeEnvironment("SSH_AUTH_SOCK");
  await server.setEnvironment("EDITOR", "vim");
});
```

A variable is in one of three states, which is why the value type is
[`EnvironmentValue`][ref-environmentvalue] — `string | null` — and lookups can
also answer `undefined`:

| State                                   | [`getEnvironment`][ref-session-getenvironment] | In [`showEnvironment`][ref-session-showenvironment] |
| --------------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| Set to a value                          | the value                                      | present                                             |
| Marked for removal from child processes | `null`                                         | present                                             |
| Not carried at all                      | `undefined`                                    | absent                                              |

- [`removeEnvironment`][ref-session-removeenvironment] is the middle row and [`unsetEnvironment`][ref-session-unsetenvironment] is the last. The
  first leaves an entry saying "unset this before spawning", which keeps a
  stale `SSH_AUTH_SOCK` out of a new pane.
- Removal marks are routine: tmux's own `update-environment` puts several in
  every session.
- [`SetEnvironmentOptions`][ref-setenvironmentoptions] covers tmux's `-F` and
  `-h` as `expandFormat` and `hidden`, and
  [`EnvironmentScope`][ref-environmentscope] names the two scopes.
  [More][topic-environment].

## Errors

Check the error type to decide how to handle a failed call. The
[errors topic][topic-errors] covers the error classes.

### [`TmuxCommandError`][ref-tmuxcommanderror]: tmux said no

A [`Server.cmd`][ref-server-cmd] call can reject with `TmuxCommandError`
when tmux refuses the command. Inspect the arguments and tmux's stderr on
that error.

```ts
import { Server, TmuxCommandError } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const pane = session.panes.one();

  try {
    await server.cmd("libtmux-example-unknown-command", [], { target: null });
    throw new Error("expected tmux to refuse the command");
  } catch (error) {
    if (!(error instanceof TmuxCommandError)) throw error;
    error.args; // the argument vector
    error.exitCode;
    error.stderr; // tmux's own lines
    error.endpointFailure; // connection state, when tmux reported one
    error.target; // the -t target, when there was one
  }
});
```

### [`TmuxTransportError`][ref-tmuxtransporterror]: no answer

In a direct call, this error describes a failure between the process and tmux
and reports how far the command got.

```ts
import { TmuxTransportError } from "libtmux";

try {
  await session.newWindow({ name: "build" });
} catch (error) {
  if (error instanceof TmuxTransportError) {
    // "cancelled" | "contract" | "pipe" | "protocol" | "spawn" | "timeout"
    error.kind;
    // "not_started" | "written" | "replied" | "indeterminate"
    error.delivery;
    // Whatever arrived before the failure.
    error.stdout;
  }
}
```

- [`isTmuxEndpointError(error)`](docs/api.md#istmuxendpointerror) narrows
  a caught value to a `TmuxTransportError` or `TmuxCommandError` with a
  known `endpointFailure`. Its value can be
  `"absent"` when no server is listening, `"exited"` when it exited during
  the command, or `"unreachable"` when its state is unknown. Other failures
  leave the field undefined. [`isServerGone(error)`](docs/api.md#isservergone)
  accepts the first two cases. Only `"absent"` confirms an empty socket.
- For a mutation, `"not_started"` confirms that retrying can be done without
  duplicating the command. A timeout after dispatch may be `"indeterminate"`
  because tmux could have applied the change.
- A timeout from a direct [`snapshot()`][ref-server-snapshot] or `kill()`
  surfaces as `TmuxTransportError`. A batch exposes it through
  `TmuxBatchError.cause` and reports the acknowledged replies.
  [Batch failure handling](docs/contracts.md#batching)

### [`TmuxServerRestartedError`][ref-tmuxserverrestartederror]: the daemon is gone

A handle that outlived its daemon raises it. tmux numbers a restarted daemon's
objects from the start, so a `%1` read before the restart names a pane that
exists and belongs to somebody else:

```ts
import { TmuxServerRestartedError } from "libtmux";

try {
  await pane.kill();
} catch (error) {
  if (error instanceof TmuxServerRestartedError) {
    // tmux refused this pane command before it ran.
    console.log(error.delivery); // "not_started"
  }
}
```

For `server.run()` and `server.spawn()`, check `delivery` before you retry.
Only `"not_started"` rules out a launch. With `"indeterminate"`, the
program may have run. With `"replied"`, tmux acknowledged the launch
before a later read reached a different daemon.
[Starting the program](docs/contracts.md#starting-the-program)

- Reading a stale handle's captured fields still works; only commands are
  refused.
- The refusal is tmux's: a command carrying a raw id goes as `if-shell -F`
  conditioned on the daemon's pid and start time.
  [More](docs/contracts.md#errors).

### [`TmuxAcquisitionError`](docs/lifecycle.md#dispose-and-recover-from-a-failed-acquisition): retry a failed rollback

If acquisition fails after accepting a resource receipt, libtmux tries to
roll back that resource on its daemon. The error keeps the original
failure in `cause` and reports that attempt in `outcome`.

```ts
import { Server, TmuxAcquisitionError, ownPane } from "libtmux";

await Server.withPrivate(async (server) => {
  try {
    const work = await server.newSession({ name: "work" });
    await using pane = await ownPane(work.windows.one());
    console.log(pane.value.id); // e.g. "%1"
  } catch (error) {
    if (!(error instanceof TmuxAcquisitionError)) throw error;
    if (error.outcome === "rollback_failed") {
      try {
        await error.retryCleanup();
      } catch (cleanupError) {
        const errors = [error, cleanupError];
        throw new AggregateError(errors, "Pane setup and cleanup failed");
      }
    }
    throw error;
  }
});
```

`rolled_back` means the resource was cleaned up. With `unknown`, inspect
a fresh snapshot before trying acquisition again. A cleanup retry requires
the receipt from a failed rollback.
[Acquisition errors](docs/lifecycle.md#dispose-and-recover-from-a-failed-acquisition)

### [`Server.isAlive`][ref-server-isalive]: ask without raising

An unreachable server raises rather than reading as empty, so an empty result
means exactly one thing. [`checkAlive`][ref-server-checkalive] is the assertion
form:

```ts
await server.isAlive(); // false for a missing daemon, socket, or binary
await server.checkAlive(); // the assertion form
```

### [`LibTmuxError`][ref-libtmuxerror]: the base class

Library failures extend it; invalid arguments may throw native `TypeError`.
Every one carries `code`, a string naming its class that survives a bundler
renaming identifiers:

```ts
try {
  await server.snapshot();
} catch (error) {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "TmuxTransportError"
  ) {
    // the command never got an answer
  }
}
```

### Query errors: [`NoMatchError`][ref-nomatcherror] and its relatives

- A query that matches nothing raises [`NoMatchError`][ref-nomatcherror]; one
  that matches several where you asked for one raises
  [`MultipleMatchesError`][ref-multiplematcheserror].
- Criteria the schema rejects raise
  [`QueryValidationError`][ref-queryvalidationerror].
- A [`waitFor`][ref-connected-waitfor] that reaches its deadline raises
  [`WaitTimeoutError`][ref-waittimeouterror]; catch it by name.
- A criterion naming a field newer than the running tmux raises
  [`VersionTooLowError`][ref-versiontoolowerror], naming the field and both
  releases.
- Catch [`ObjectNotFoundError`][ref-objectnotfounderror] for "not there, however
  you asked", and [`MultipleObjectsError`][ref-multipleobjectserror] for its
  counterpart. Import errors from `libtmux` or `libtmux/errors`.
- [`parseLegacyWhere`][ref-parselegacywhere] on `libtmux/selection` converts
  Python-style `name__contains=` filters, for code being ported.

### Migrating from alpha.9

Use the canonical names. The old ones remain deprecated aliases to the same
constructors, so existing `instanceof` checks still work.

- `error.name` reports the canonical name; use `libtmux/errors` for new imports
  (`libtmux/exc` remains for compatibility).
- `QueryValidationError.code` is now `reason`, because every error now carries
  a `code` naming its own class.

| Previous name             | Canonical name                                           |
| ------------------------- | -------------------------------------------------------- |
| `LibTmuxException`        | `LibTmuxError`                                           |
| `ObjectDoesNotExist`      | `ObjectNotFoundError`                                    |
| `MultipleObjectsReturned` | `MultipleObjectsError`                                   |
| `TmuxObjectDoesNotExist`  | [`TmuxObjectNotFoundError`][ref-tmuxobjectnotfounderror] |
| `VersionTooLow`           | `VersionTooLowError`                                     |
| `WaitTimeout`             | `WaitTimeoutError`                                       |
| `TmuxServerRestarted`     | `TmuxServerRestartedError`                               |

- Completed command results, including custom [`TmuxEngine`][ref-tmuxengine]
  results, use `exitCode` instead of `returncode`. `TmuxCommandError.exitCode`
  is unchanged.
- A `TmuxEngine` that resolves without a numeric `exitCode` raises
  `TmuxTransportError` with `kind: "contract"`.
- Use [`server.checkAlive()`][ref-server-checkalive] in place of the deprecated
  [`server.raiseIfDead()`][ref-server-raiseifdead]; both reject when the server
  cannot be reached.

The compatibility call:

```ts
await server.raiseIfDead();
```

The canonical call:

```ts
await server.checkAlive();
```

For [`pane.split()`][ref-pane-split], `window.split()` and planned splits:

- Replace `vertical: true` with `direction: PaneDirection.Below`, and
  `vertical: false` with `direction: PaneDirection.Right`.
- Omitting both still splits below.
- Passing `vertical` with `direction` throws `TypeError` before executing a
  command.

## Test your own code

### [`recordInvocations`][ref-recordinvocations] and [`replayInvocations`][ref-replayinvocations]: no tmux in unit tests

`libtmux/testing` records a real server's answers and replays them, so a
consumer's own unit tests need no tmux. The [testing guide][guide-testing]
covers isolated servers for tests that do:

<!-- static: the recording is written by a run against a real server -->

```ts
import { Server } from "libtmux";
import { recordInvocations, replayInvocations } from "libtmux/testing";

const server = new Server();

// Once, against real tmux: wrap the engine and keep what it answered.
const recorder = recordInvocations();
const recording = new Server({
  engine: recorder.engine,
  socketPath: server.socketPath,
});
await recording.snapshot();

// Ever after, with no server, no binary and no daemon.
const replayed = new Server({
  engine: replayInvocations(recorder.recording()),
});
(await replayed.snapshot()).sessions.count();
```

- A recording is JSON and replays a run rather than answering a query: the same
  calls in the same order get the same answers.
- A call the recording never saw raises rather than reporting an empty server.
- Record guards are rewritten to the ones each replayed call asks for, so a
  fixture is not tied to the run that made it.

## Run inside tmux

### [`Session.fromEnv`][ref-session-fromenv]: find the session you are in

```ts
import { Session } from "libtmux";

const session = await Session.fromEnv();
```

The pane is authoritative: `$TMUX` carries a session id that goes stale when a
pane moves, so the session is resolved through `$TMUX_PANE`.

## tmux versions

- tmux 3.3a and newer. The format registry withholds newer fields from an older
  server, so each version is asked only for the fields it has. On builds before
  3.6 linked with `libutempter`, a retained pane can report an empty exit
  status until tmux processes another child exit.
- Release candidates are not supported:
  [why](https://libtmux.org/en/tmux/guides/tmux-support/#release-candidates).

### Named features with `Server.capabilities`

Read the same feature decisions the library uses before sending commands.
Each call verifies the connected daemon's identity and refreshes its cached
version after a restart. The immutable report names the minimum release,
availability and reason for each feature:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const report = await server.capabilities();

  await server.setBuffer("scratch", "text");
  if (report.features["buffer-delete-named"].supported) {
    await server.deleteBuffer("scratch");
  } else {
    console.log(report.features["buffer-delete-named"].reason);
  }
});
```

`report.workarounds` lists version-specific defects and whether each workaround
applies. A report describes one observation; later operations check their own
requirements. `snapshot.capabilities` gives the same report for the daemon that
answered that snapshot, without another query.

Use `report.catalogue` for native command, option and hook names. Each option
lists its scopes, value type and applicable choices. The catalogue names the
supported release it describes.

The live call uses ordinary observation commands. Configured command aliases
and hooks retain their native effects; use a trusted daemon configuration.

### Native capabilities with `tmuxCatalogue`

```ts
import { capabilityManifest, tmuxCatalogue } from "libtmux/capabilities";
import type { TmuxOptionName } from "libtmux/capabilities";

const option: TmuxOptionName<"window"> = "tiled-layout-max-columns";
const release = tmuxCatalogue("3.8");
release.options[option]?.since; // "3.6"
capabilityManifest().floor.minimum; // "3.3a"
```

Names present at the support floor use `3.3a` as their earliest recorded
release. The option methods suggest names by scope and accept dynamic and
caller-defined `@` names. Option maps carry the text tmux returned.

[`Server.version`][ref-server-version] returns parsed `{ major, minor, suffix, raw }`
fields. [`versionAtLeast`][ref-server-versionatleast] compares that version with a
release you supply. Both reuse the version cached for the observed daemon epoch.

Before the first session exists, call [`Server.probeVersion`][ref-server-probeversion].
It checks the socket on each call. The result pairs `version` with its `source`,
`"daemon"` for a live server or `"executable"` for the tmux that would start one.
The probe leaves an empty socket alone.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const before = await server.probeVersion();
  console.log(before.source, before.version.raw); // executable and its version
  await server.newSession({ name: "work" });
  const after = await server.probeVersion();
  console.log(after.source, after.version.raw); // daemon and its version
});
```

- `raw` is tmux's own string, so a development form such as `next-3.8` survives
  the parsed fields.
- Versions rank `next-X.Y` below `X.Y-rc`, below `X.Y`, below `X.Ya`, so a
  development build has not yet reached the release it names.
- A form tmux does not print is refused.
  [More](docs/contracts.md#tmux-versions).

### [`VersionTooLowError`][ref-versiontoolowerror]: tmux older than 3.3a is refused

libtmux checks the running daemon or, before the first session, the executable
that would start it. A release older than tmux 3.3a or an unrecognized version
such as bare `master` raises `VersionTooLowError`. A `delivery` of `not_started`
means the requested command never ran. The version check itself can reach tmux.

Start the server with a supported tmux executable. If the daemon is already
running an older release, upgrading the client alone leaves that daemon in
place. Connect to a supported server or restart the old one after saving your
work.

```ts
import { VersionTooLowError } from "libtmux";

try {
  await server.newSession({ name: "work" });
} catch (error) {
  if (error instanceof VersionTooLowError) {
    error.serverVersion; // the reported version, such as "3.2a"
    error.since; // "3.3a"
    error.remedy; // how to start or restart the server
    error.reason; // the refusal without the remedy
  }
}
```

`MINIMUM_TMUX` is that floor, and
[`assertSupportedTmux`][ref-assertsupportedtmux] applies the same ranking to a
version string you already hold. Pass the version alone, without the executable name.

```ts
import { assertSupportedTmux, MINIMUM_TMUX } from "libtmux";

MINIMUM_TMUX; // "3.3a"
// Throws VersionTooLowError below the supported floor.
assertSupportedTmux("3.4");
```

### Features above the floor

Ordinary operations need tmux 3.3a on the running daemon. When a feature needs
a newer daemon, catch `VersionTooLowError` to read the required and running
versions. When a particular release mishandles the supplied arguments, the
guard throws `TmuxTransportError` with `kind: "protocol"`. Both refusals carry
`delivery: "not_started"` because the guard stops the requested command before dispatch.

| Feature                                                                                                 | Available on                       | Refusal                                                      |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------ |
| [`run`][ref-server-run], [`spawn`][ref-server-spawn], MCP `run_program`                                 | 3.8 and newer                      | `VersionTooLowError` before creating a session               |
| `watch`, `connect`, `withConnection`, the MCP server's live streams                                     | 3.7 and newer                      | `VersionTooLowError` before attaching a client               |
| `deleteBuffer`, buffer rename, MCP `paste_text`                                                         | 3.4 and newer                      | `VersionTooLowError` before changing a buffer                |
| [`runShell`][ref-server-runshell] returning output                                                      | 3.5 and newer                      | `VersionTooLowError`; `cmd("run-shell", …)` can still run it |
| `refresh-client -l` as literal argv ([tmux change][tmux-3-6a-changes])                                  | 3.6a and newer                     | `VersionTooLowError` before querying the terminal            |
| `select-layout` with a layout other than a preset or checksummed layout                                 | 3.4 and newer                      | `TmuxTransportError`                                         |
| `break-pane` without `-n`, or with `-n` and no `-P`; names containing `:` or `.` passed as literal argv | Every supported release except 3.7 | `TmuxTransportError`                                         |
| `split-window -p` as literal argv                                                                       | Every supported release except 3.4 | `TmuxTransportError`; use `-l N%` on 3.4                     |

The guard reads each command's own argv. A command carried inside a string tmux
parses itself, such as an `if-shell` body, a hook or a key binding, is sent as
written. More: [which commands are refused, and where](docs/contracts.md#refused-commands).

## Consumers

Built on this library, in this repository:

- [`packages/mcp`](https://github.com/libtmux/libtmux-ts/tree/master/packages/mcp): an MCP server exposing tmux to agents.
- [`packages/workspace`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace): a tmuxp-shaped workspace builder.
  Applying a workspace twice converges the session instead of duplicating it.
- [`packages/workspace-cli`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace-cli): the
  [`tmux-workspace`](https://libtmux.org/en/ts/latest/workspace/cli/) command.

## Packages

### [`@libtmux/mcp`](https://github.com/libtmux/libtmux-ts/tree/master/packages/mcp): a tmux server for agents

A stdio MCP server: an agent lists sessions, reads a pane, sends keys, and
waits for output instead of polling for it.

[API reference][mcpref-reference] · [Tools][mcp-tools] ·
[npm](https://www.npmjs.com/package/@libtmux/mcp)

An MCP client launches it from this configuration:

```json
{
  "mcpServers": {
    "tmux": {
      "command": "npx",
      "args": ["-y", "@libtmux/mcp@0.1.6"],
      "env": { "LIBTMUX_SOCKET": "agent" }
    }
  }
}
```

### [`@libtmux/workspace`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace): tmuxp-style workspaces as data

Describes a session as tmuxp-shaped data and applies it.

[API reference][wsref-reference] ·
[npm](https://www.npmjs.com/package/@libtmux/workspace)

With npm:

```console
$ npm install @libtmux/workspace libtmux
```

With pnpm:

```console
$ pnpm add @libtmux/workspace libtmux
```

With Yarn:

```console
$ yarn add @libtmux/workspace libtmux
```

With Bun:

```console
$ bun add @libtmux/workspace libtmux
```

A workspace is one call to [`applyWorkspace`][wsref-applyworkspace], shown in
the [package README](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace#quick-start).

### [`@libtmux/workspace-cli`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace-cli): `tmux-workspace` for the shell

[`tmux-workspace`][cli-reference] loads, captures, converts and imports tmuxp
workspace files on Node or Bun.

[Command reference][cli-reference] ·
[npm](https://www.npmjs.com/package/@libtmux/workspace-cli)

Save this document as `workspace.yaml`:

```yaml
session_name: dev
windows:
  - window_name: editor
    layout: main-vertical
    panes:
      - vim
      - top
```

Use [`load`][cli-load] to leave the session running in the background.
Choose a socket name you control. If `workspace-cli-demo` already names a
server, `load` uses it.

```console
$ npx -y @libtmux/workspace-cli@0.1.6 load ./workspace.yaml \
    -L workspace-cli-demo \
    -d
```

## Entrypoints

The root export carries the everyday handle, query, operation, error, and
constant surface. Each model is also its own subpath:

- `libtmux/server`, `libtmux/session`, `libtmux/window`, `libtmux/pane`, `libtmux/pane-set`,
  `libtmux/program`, `libtmux/client` and `libtmux/selection`.
- `libtmux/pane-tail` to
  [follow pane output with a cursor](#panetailopen-retain-output-with-a-cursor).
- Import `ActivityJournal` from `libtmux/activity-journal` to retain command reports and pane events.
- `libtmux/constants`, `libtmux/common` and `libtmux/errors`, as supporting
  subpaths.
- `libtmux/capabilities` for [offline feature and catalogue queries](#native-capabilities-with-tmuxcatalogue).
- `libtmux/testing`, to [record and replay](#test-your-own-code) a server's
  answers.
- `libtmux/lifecycle` to [own, reuse, and adopt](#own-and-reuse-tmux-resources)
  sessions, windows, and panes.
- `libtmux/shell-command` for adapters that supply their own observation
  and pane input policy.
- `libtmux/engine` for custom execution engines, `libtmux/types` for the full
  operation and event type inventory, and `libtmux/field-types` for generated
  format-field, decoded-value, and handle-alias types.

## What it leaves out

- **Live objects.** A [`Session`][ref-session] or a [`Pane`][ref-pane] is read
  at one instant and does not change when tmux does. Read again with
  [`refreshed()`][ref-window-refreshed], or [`watch()`][ref-server-watch], to
  see a change.
- **Every tmux command.** A command without a typed wrapper goes through
  [`cmd`][ref-server-cmd]. Interactive ones resolve before the user acts, so a
  promise cannot report them.
- **Atomic batches.** [`batch`][ref-server-batch] and
  [`pipeline`][ref-server-pipeline] stop at the first failure and leave the
  commands before it applied.
- **A configuration generator or a TUI.** This controls a running server. It
  does not write your `.tmux.conf`.

## Support and status

- **Unsettled API.** Any `0.1.N` release may change or remove exports. Pin an
  exact version; the [changelog](CHANGELOG.md) marks each break.
- **No runtime npm dependencies.** Install tmux separately. The default
  engine looks for `tmux` on `PATH`. Pass `tmuxBin` to `new Server()` to
  choose a different executable.
- **tmux 3.3a or newer**, checked against the running daemon: see
  [tmux versions](#tmux-versions).
- **Node.js 22 or newer, or Bun 1.3.14 or newer**, in TypeScript 5.7+ or plain
  ESM JavaScript.
- **Linux**, including WSL. CI runs the real-tmux test suites there only.

## Documentation

- [Scoped resource ownership](docs/lifecycle.md) covers cleanup of sessions,
  windows, and panes on a shared daemon.

|                                                                           |                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [API reference][ref-reference]                                            | Every public symbol, one page each, on libtmux.org                 |
| [Guides][guides], [topics][topics] and [concepts][concepts]               | Walkthroughs, behaviour by subject, and how the pieces relate      |
| [`docs/api.md`](docs/api.md)                                              | The same reference, generated from the doc comments                |
| [`docs/contracts.md`](docs/contracts.md)                                  | The contract detail this page links to                             |
| [`docs/criteria.md`](docs/criteria.md)                                    | Every field and operator [`.where()`][ref-selection-where] accepts |
| [`docs/benchmarks.md`](docs/benchmarks.md)                                | What each way of running commands costs                            |
| [`examples/`](https://github.com/libtmux/libtmux-ts/tree/master/examples) | Runnable programs, each run by the integration suite               |
| [`CHANGELOG.md`](CHANGELOG.md)                                            | What each release changed                                          |

## License

MIT

[cli-load]: https://libtmux.org/en/ts/latest/workspace/cli/load/
[cli-reference]: https://libtmux.org/en/ts/latest/workspace/cli/
[concept-queries]: https://libtmux.org/en/ts/latest/concepts/queries/
[concepts]: https://libtmux.org/en/ts/latest/concepts/
[guide-querying]: https://libtmux.org/en/ts/latest/guides/querying-and-filtering/
[guide-testing]: https://libtmux.org/en/ts/latest/guides/testing-with-libtmux/
[guides]: https://libtmux.org/en/ts/latest/guides/
[mcp-tools]: https://libtmux.org/en/ts/latest/mcp/tools/
[mcpref-reference]: https://libtmux.org/en/ts/latest/mcp/reference/
[ref-assertsupportedtmux]: https://libtmux.org/en/ts/latest/reference/common-assertsupportedtmux/
[ref-client-switchto]: https://libtmux.org/en/ts/latest/reference/client-client-switchto/
[ref-clientwhere]: https://libtmux.org/en/ts/latest/reference/selection-clientwhere/
[ref-compileboundedregex]: https://libtmux.org/en/ts/latest/reference/selection-compileboundedregex/
[ref-connected-subscribe]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribe/
[ref-connected-subscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-subscribeformat/
[ref-connected-unsubscribeformat]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-unsubscribeformat/
[ref-connected-waitfor]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-waitfor/
[ref-daemonguard]: https://libtmux.org/en/ts/latest/reference/engine-daemonguard/
[ref-decodewheredocument]: https://libtmux.org/en/ts/latest/reference/selection-decodewheredocument/
[ref-encodewheredocument]: https://libtmux.org/en/ts/latest/reference/selection-encodewheredocument/
[ref-environmentscope]: https://libtmux.org/en/ts/latest/reference/types-environmentscope/
[ref-environmentvalue]: https://libtmux.org/en/ts/latest/reference/types-environmentvalue/
[ref-issafeinteger]: https://libtmux.org/en/ts/latest/reference/common-issafeinteger/
[ref-libtmuxerror]: https://libtmux.org/en/ts/latest/reference/errors-libtmuxerror/
[ref-multiplematcheserror]: https://libtmux.org/en/ts/latest/reference/errors-multiplematcheserror/
[ref-multipleobjectserror]: https://libtmux.org/en/ts/latest/reference/errors-multipleobjectserror/
[ref-newwindowoptions]: https://libtmux.org/en/ts/latest/reference/types-newwindowoptions/
[ref-nomatcherror]: https://libtmux.org/en/ts/latest/reference/errors-nomatcherror/
[ref-objectnotfounderror]: https://libtmux.org/en/ts/latest/reference/errors-objectnotfounderror/
[ref-optionscope]: https://libtmux.org/en/ts/latest/reference/constants-optionscope/
[ref-pane]: https://libtmux.org/en/ts/latest/reference/pane-pane/
[ref-pane-capture]: https://libtmux.org/en/ts/latest/reference/pane-pane-capture/
[ref-pane-choosetree]: https://libtmux.org/en/ts/latest/reference/pane-pane-choosetree/
[ref-pane-displaypopup]: https://libtmux.org/en/ts/latest/reference/pane-pane-displaypopup/
[ref-pane-entercopymode]: https://libtmux.org/en/ts/latest/reference/pane-pane-entercopymode/
[ref-pane-killifwindowunshared]: https://libtmux.org/en/ts/latest/reference/pane-pane-killifwindowunshared/
[ref-pane-pipeto]: https://libtmux.org/en/ts/latest/reference/pane-pane-pipeto/
[ref-pane-resize]: https://libtmux.org/en/ts/latest/reference/pane-pane-resize/
[ref-pane-pastebuffer]: https://libtmux.org/en/ts/latest/reference/pane-pane-pastebuffer/
[ref-pane-sendkeys]: https://libtmux.org/en/ts/latest/reference/pane-pane-sendkeys/
[ref-pane-waitforcommand]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitforcommand/
[ref-pane-waitforexit]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitforexit/
[ref-pane-waitfortext]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitfortext/
[ref-pane-split]: https://libtmux.org/en/ts/latest/reference/pane-pane-split/
[ref-pane-unzoom]: https://libtmux.org/en/ts/latest/reference/pane-pane-unzoom/
[ref-pane-zoom]: https://libtmux.org/en/ts/latest/reference/pane-pane-zoom/
[ref-panedirection]: https://libtmux.org/en/ts/latest/reference/constants-panedirection/
[ref-panewhere]: https://libtmux.org/en/ts/latest/reference/selection-panewhere/
[ref-parselegacywhere]: https://libtmux.org/en/ts/latest/reference/selection-parselegacywhere/
[ref-queryvalidationerror]: https://libtmux.org/en/ts/latest/reference/errors-queryvalidationerror/
[ref-recordinvocations]: https://libtmux.org/en/ts/latest/reference/testing-recordinvocations/
[ref-reference]: https://libtmux.org/en/ts/latest/reference/
[ref-replayinvocations]: https://libtmux.org/en/ts/latest/reference/testing-replayinvocations/
[ref-selection]: https://libtmux.org/en/ts/latest/reference/selection-selection/
[ref-selection-count]: https://libtmux.org/en/ts/latest/reference/selection-selection-count/
[ref-selection-exists]: https://libtmux.org/en/ts/latest/reference/selection-selection-exists/
[ref-selection-filter]: https://libtmux.org/en/ts/latest/reference/selection-selection-filter/
[ref-selection-first]: https://libtmux.org/en/ts/latest/reference/selection-selection-first/
[ref-selection-one]: https://libtmux.org/en/ts/latest/reference/selection-selection-one/
[ref-selection-oneorundefined]: https://libtmux.org/en/ts/latest/reference/selection-selection-oneorundefined/
[ref-selection-where]: https://libtmux.org/en/ts/latest/reference/selection-selection-where/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-batch]: https://libtmux.org/en/ts/latest/reference/server-server-batch/
[ref-server-checkalive]: https://libtmux.org/en/ts/latest/reference/server-server-checkalive/
[ref-server-clients]: https://libtmux.org/en/ts/latest/reference/server-server-clients/
[ref-server-cmd]: https://libtmux.org/en/ts/latest/reference/server-server-cmd/
[ref-server-connect]: https://libtmux.org/en/ts/latest/reference/server-server-connect/
[ref-server-daemonidentity]: https://libtmux.org/en/ts/latest/reference/server-server-daemonidentity/
[ref-server-isalive]: https://libtmux.org/en/ts/latest/reference/server-server-isalive/
[ref-server-newsession]: https://libtmux.org/en/ts/latest/reference/server-server-newsession/
[ref-server-panes]: https://libtmux.org/en/ts/latest/reference/server-server-panes/
[ref-server-pipeline]: https://libtmux.org/en/ts/latest/reference/server-server-pipeline/
[ref-server-raiseifdead]: https://libtmux.org/en/ts/latest/reference/server-server-raiseifdead/
[ref-server-run]: https://libtmux.org/en/ts/latest/reference/server-server-run/
[ref-server-spawn]: https://libtmux.org/en/ts/latest/reference/server-server-spawn/
[ref-program]: https://libtmux.org/en/ts/latest/reference/program-program/
[ref-program-kill]: https://libtmux.org/en/ts/latest/reference/program-program-kill/
[ref-program-output]: https://libtmux.org/en/ts/latest/reference/program-program-output/
[ref-program-stream]: https://libtmux.org/en/ts/latest/reference/program-program-stream/
[ref-program-streambytes]: https://libtmux.org/en/ts/latest/reference/program-program-streambytes/
[ref-runoptions]: https://libtmux.org/en/ts/latest/reference/types-runoptions/
[ref-spawnoptions]: https://libtmux.org/en/ts/latest/reference/types-spawnoptions/
[ref-server-runshell]: https://libtmux.org/en/ts/latest/reference/server-server-runshell/
[ref-server-savebuffer]: https://libtmux.org/en/ts/latest/reference/server-server-savebuffer/
[ref-server-sessions]: https://libtmux.org/en/ts/latest/reference/server-server-sessions/
[ref-server-setbuffer]: https://libtmux.org/en/ts/latest/reference/server-server-setbuffer/
[ref-server-sethook]: https://libtmux.org/en/ts/latest/reference/server-server-sethook/
[ref-server-showglobaloptions]: https://libtmux.org/en/ts/latest/reference/server-server-showglobaloptions/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-server-probeversion]: https://libtmux.org/en/ts/latest/reference/server-server-probeversion/
[ref-server-version]: https://libtmux.org/en/ts/latest/reference/server-server-version/
[ref-server-versionatleast]: https://libtmux.org/en/ts/latest/reference/server-server-versionatleast/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-server-windows]: https://libtmux.org/en/ts/latest/reference/server-server-windows/
[ref-server-withconnection]: https://libtmux.org/en/ts/latest/reference/server-server-withconnection/
[ref-serveroptions]: https://libtmux.org/en/ts/latest/reference/server-serveroptions/
[ref-serversnapshot]: https://libtmux.org/en/ts/latest/reference/types-serversnapshot/
[ref-session]: https://libtmux.org/en/ts/latest/reference/session-session/
[ref-session-fromenv]: https://libtmux.org/en/ts/latest/reference/session-session-fromenv/
[ref-session-getenvironment]: https://libtmux.org/en/ts/latest/reference/session-session-getenvironment/
[ref-session-newwindow]: https://libtmux.org/en/ts/latest/reference/session-session-newwindow/
[ref-session-plan]: https://libtmux.org/en/ts/latest/reference/session-session-plan/
[ref-session-removeenvironment]: https://libtmux.org/en/ts/latest/reference/session-session-removeenvironment/
[ref-session-setenvironment]: https://libtmux.org/en/ts/latest/reference/session-session-setenvironment/
[ref-session-setoption]: https://libtmux.org/en/ts/latest/reference/session-session-setoption/
[ref-session-showenvironment]: https://libtmux.org/en/ts/latest/reference/session-session-showenvironment/
[ref-session-showoptions]: https://libtmux.org/en/ts/latest/reference/session-session-showoptions/
[ref-session-showresolvedoptions]: https://libtmux.org/en/ts/latest/reference/session-session-showresolvedoptions/
[ref-session-unsetenvironment]: https://libtmux.org/en/ts/latest/reference/session-session-unsetenvironment/
[ref-session-unsetoption]: https://libtmux.org/en/ts/latest/reference/session-session-unsetoption/
[ref-sessionwhere]: https://libtmux.org/en/ts/latest/reference/selection-sessionwhere/
[ref-setenvironmentoptions]: https://libtmux.org/en/ts/latest/reference/types-setenvironmentoptions/
[ref-tmuxcommanderror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxcommanderror/
[ref-tmuxengine]: https://libtmux.org/en/ts/latest/reference/engine-tmuxengine/
[ref-tmuxeventstream]: https://libtmux.org/en/ts/latest/reference/types-tmuxeventstream/
[ref-tmuxinvocationreport]: https://libtmux.org/en/ts/latest/reference/common-tmuxinvocationreport/
[ref-tmuxobjectnotfounderror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxobjectnotfounderror/
[ref-tmuxserverrestartederror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxserverrestartederror/
[ref-tmuxtransporterror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxtransporterror/
[ref-versiontoolowerror]: https://libtmux.org/en/ts/latest/reference/errors-versiontoolowerror/
[ref-streamlimiterror]: https://libtmux.org/en/ts/latest/reference/errors-streamlimiterror/
[ref-programstarterror]: https://libtmux.org/en/ts/latest/reference/errors-programstarterror/
[ref-waittimeouterror]: https://libtmux.org/en/ts/latest/reference/errors-waittimeouterror/
[ref-watchoptions]: https://libtmux.org/en/ts/latest/reference/types-watchoptions/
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
[ref-windowwhere]: https://libtmux.org/en/ts/latest/reference/selection-windowwhere/
[tmux-3-6a-changes]: https://github.com/tmux/tmux/blob/3.6a/CHANGES#L21
[topic-environment]: https://libtmux.org/en/ts/latest/topics/environment/
[topic-errors]: https://libtmux.org/en/ts/latest/topics/errors-and-exceptions/
[topic-options-and-hooks]: https://libtmux.org/en/ts/latest/topics/options-and-hooks/
[topics]: https://libtmux.org/en/ts/latest/topics/
[wsref-applyworkspace]: https://libtmux.org/en/ts/latest/workspace/reference/builder-applyworkspace/
[wsref-reference]: https://libtmux.org/en/ts/latest/workspace/reference/
