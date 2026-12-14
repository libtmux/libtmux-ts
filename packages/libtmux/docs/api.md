# API reference

Every entry is generated from the source that implements it, and every
example here is compiled against the package on each run — `bun run
typecheck:symbols` is what keeps that true.

Start with the [README](../README.md) for a reading order and recipes; this
page is for looking one thing up.

It covers every name the `libtmux` root exports: the classes, functions and
constants below have entries of their own, and the rest are in the last
table. The list is read from the root module, so a new export cannot be
left out. The package publishes further subpaths that this page does not
list — `libtmux/testing` for the record-and-replay doubles, `libtmux/engine`
for supplying a transport, and `libtmux/selection` for query documents —
each introduced in the README where it is used. A name missing from this
page is on one of those.

## Functions

[`waitForAnyPaneText`](#waitforanypanetext) · [`waitForAllPaneText`](#waitforallpanetext) · [`ownSession`](#ownsession) · [`ownWindow`](#ownwindow) · [`ownPane`](#ownpane) · [`adoptSession`](#adoptsession) · [`adoptWindow`](#adoptwindow) · [`adoptPane`](#adoptpane) · [`withOwned`](#withowned) · [`findOrCreateSession`](#findorcreatesession) · [`findOrCreateWindow`](#findorcreatewindow) · [`findOrCreatePane`](#findorcreatepane) · [`capabilityManifest`](#capabilitymanifest) · [`tmuxCatalogue`](#tmuxcatalogue) · [`compileBoundedRegex`](#compileboundedregex) · [`encodeWhereDocument`](#encodewheredocument) · [`decodeWhereDocument`](#decodewheredocument) · [`isTmuxName`](#istmuxname) · [`isSplitSize`](#issplitsize) · [`splitSize`](#splitsize) · [`hookNames`](#hooknames) · [`isTmuxEndpointError`](#istmuxendpointerror) · [`isServerGone`](#isservergone) · [`isSafeInteger`](#issafeinteger) · [`safeInteger`](#safeinteger) · [`assertSupportedTmux`](#assertsupportedtmux)

### `waitForAnyPaneText`

```ts
function waitForAnyPaneText(
  panes: readonly Pane[],
  pattern: string | RegExp,
  options: PaneTextGroupOptions = {},
): Promise<AnyPaneTextResult>;
```

Return the first matching pane and an outcome for every input slot.

The first successful observation ends the group's owned reads. A failed pane
leaves the others eligible, and duplicate panes retain distinct positions.
@throws TypeError if a timeout or concurrency value is outside the accepted range.

```ts
import { waitForAnyPaneText } from "libtmux";

const command = "printf 'ready\\n'; sleep 30";
const ready = await server.newSession({ shellCommand: command });
const result = await waitForAnyPaneText(ready.panes.toArray(), "ready");
if (result.outcome === "matched") result.match.observation; // "ready"
```

### `waitForAllPaneText`

```ts
function waitForAllPaneText(
  panes: readonly Pane[],
  pattern: string | RegExp,
  options: PaneTextGroupOptions = {},
): Promise<AllPaneTextResult>;
```

Observe matching text in each pane and return every slot in input order.

A missing pane retains its typed error. Expiry can return earlier matches,
failures, and unfinished reads together. Captures are independent samples of
each rendered screen.
@throws TypeError if a timeout or concurrency value is outside the accepted range.

```ts
import { waitForAllPaneText } from "libtmux";

const command = "printf 'ready\\n'; sleep 30";
const work = await server.newSession({ shellCommand: command });
const result = await waitForAllPaneText(work.panes.toArray(), "ready");
result.outcomes[0]?.status; // "complete"
```

### `ownSession`

```ts
async function ownSession(
  server: Server,
  options: NewSessionOptions = {},
): Promise<Owned<Session>>;
```

Create a session and destroy it at scope exit, including its windows and panes.
Readback or cancellation after receiving an ID rolls back that ID on its creating daemon.

```ts
import { Server, ownSession } from "libtmux";
const name = `work-${crypto.randomUUID()}`;
await using owned = await ownSession(new Server(), { name });
console.log(owned.value.id);
```

### `ownWindow`

```ts
async function ownWindow(
  session: Session,
  options: NewWindowOptions = {},
): Promise<Owned<Window>>;
```

Create a window owned until disposal, which destroys all of its links and panes.

```ts
import { Server, ownSession, ownWindow } from "libtmux";
await using session = await ownSession(new Server());
await using window = await ownWindow(session.value, { name: "build" });
console.log(window.value.id);
```

### `ownPane`

```ts
async function ownPane(
  parent: Pane | Window,
  options: SplitOptions = {},
): Promise<Owned<Pane>>;
```

Split a pane or window, owning the new pane until disposal.

```ts
import { Server, ownSession, ownPane } from "libtmux";
await using session = await ownSession(new Server());
await using pane = await ownPane(session.value.windows.one());
console.log(pane.value.id);
```

### `adoptSession`

```ts
function adoptSession(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Session>>;
```

Accept destruction of the current endpoint's exact session ID, including its windows and panes.
The ID selects the object at adoption time; passing an old handle's ID does not prove it is
still the old object. Use the returned receipt for subsequent cleanup.

```ts
import { Server, adoptSession } from "libtmux";
const server = new Server();
const existing = await server.newSession();
await using owned = await adoptSession(server, existing.id);
console.log(owned.value.name);
```

### `adoptWindow`

```ts
function adoptWindow(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Window>>;
```

Accept destruction of this endpoint's exact window ID, all links, and all its panes.

```ts
import { Server, ownSession, adoptWindow } from "libtmux";
await using session = await ownSession(new Server());
const existing = await session.value.newWindow({ name: "adopted" });
await using window = await adoptWindow(session.value.server, existing.id);
console.log(window.value.name);
```

### `adoptPane`

```ts
function adoptPane(
  server: Server,
  id: string,
  options: CommandOptions = {},
): Promise<Owned<Pane>>;
```

Accept destruction of this endpoint's exact pane ID even if it later moves to another window.

```ts
import { Server, ownSession, adoptPane } from "libtmux";
await using session = await ownSession(new Server());
const pane = await session.value.windows.one().split();
await using owned = await adoptPane(session.value.server, pane.id);
console.log(owned.value.id);
```

### `withOwned`

```ts
async function withOwned<T, R>(
  owned: Owned<T>,
  body: (value: T) => Promise<R>,
): Promise<R>;
```

Run a body and dispose on return or throw. A combined failure raises AggregateError with the
body first and cleanup second. This block idiom also works without native await-using syntax.

```ts
import { Server, ownSession, withOwned } from "libtmux";
const owner = await ownSession(new Server());
await withOwned(owner, async (session) => console.log(session.id));
```

### `findOrCreateSession`

```ts
async function findOrCreateSession(
  server: Server,
  name: string,
  options: Omit<NewSessionOptions, "name"> = {},
): Promise<FindOrCreateResult<Session>>;
```

Match one exact session name, creating that name when absent. Calls sharing this Server
serialize; another client can win tmux's native duplicate-name check, which remains an error.

```ts
import { Server, findOrCreateSession } from "libtmux";
const name = `work-${crypto.randomUUID()}`;
const result = await findOrCreateSession(new Server(), name);
if (result.created) {
  await using owner = result.owner;
  console.log(true, owner.value.id);
} else console.log(false, result.value.id);
```

### `findOrCreateWindow`

```ts
async function findOrCreateWindow(
  session: Session,
  name: string,
  options: Omit<NewWindowOptions, "name"> = {},
): Promise<FindOrCreateResult<Window>>;
```

Match a window's exact name within this session. Duplicate names raise MultipleMatchesError.
Calls sharing this Session object serialize; other handles and external clients can race.

```ts
import { Server, ownSession, findOrCreateWindow } from "libtmux";
await using session = await ownSession(new Server());
const result = await findOrCreateWindow(session.value, "build");
if (result.created) {
  await using owner = result.owner;
  console.log(true, owner.value.id);
} else console.log(false, result.value.id);
```

### `findOrCreatePane`

```ts
async function findOrCreatePane(
  window: Window,
  identity: PaneIdentity,
  options: SplitOptions = {},
): Promise<FindOrCreateResult<Pane>>;
```

Match a pane user-option value inside this window. Creation writes that identity before
returning; write/readback failures roll back the known pane. Duplicate matches raise
MultipleMatchesError. Calls sharing this Window object serialize, but another client can
observe the pane before its identity write or create a duplicate concurrently.

```ts
import { Server, ownSession, findOrCreatePane } from "libtmux";
await using session = await ownSession(new Server());
const result = await findOrCreatePane(session.value.windows.one(), {
  option: "@app_role",
  value: "worker",
});
if (result.created) {
  await using owner = result.owner;
  console.log(true, owner.value.id);
} else console.log(false, result.value.id);
```

### `capabilityManifest`

```ts
function capabilityManifest(): CapabilityManifest;
```

Read the library's feature requirements without connecting to tmux.

```ts
import { capabilityManifest } from "libtmux";

const floor = capabilityManifest().floor.minimum;
```

### `tmuxCatalogue`

```ts
function tmuxCatalogue(version: string): TmuxCatalogue;
```

Look up native commands, options and hooks for a tmux version.

For a version between supported releases or beyond the catalogue, the
report names the most recent supported release it can describe. Names
already present at the support floor use the floor as their `since`.

@throws `RangeError` if no supported release can describe the version.

```ts
import { tmuxCatalogue } from "libtmux";

const option = tmuxCatalogue("3.8").options["tiled-layout-max-columns"];
option?.since; // "3.6"
```

### `compileBoundedRegex`

```ts
function compileBoundedRegex(pattern: string): RegExp;
```

Compile a regex under the deterministic selection-query work budget.

```ts
import { compileBoundedRegex } from "libtmux";
compileBoundedRegex("^work-[0-9]+$").test("work-12"); // true
```

### `encodeWhereDocument`

```ts
function encodeWhereDocument(document: WhereDocumentV1): string;
```

Serialize a WHERE document as canonical JSON.

Field names and values use tmux's stable wire spellings. The input is
validated without invoking accessors or conversion hooks.

@throws QueryValidationError when the document or its criteria are invalid.

```ts
import { encodeWhereDocument } from "libtmux";
const encoded = encodeWhereDocument({
  model: "pane",
  version: 1,
  where: { title: { contains: "log" } },
});
```

### `decodeWhereDocument`

```ts
function decodeWhereDocument(input: unknown): WhereDocumentV1;
```

Validate a WHERE document and restore camelCase criteria names.

The returned document is canonical and deeply frozen.

@throws QueryValidationError when the document or its criteria are invalid.

```ts
import { decodeWhereDocument } from "libtmux/selection";
const document = decodeWhereDocument(
  JSON.parse('{"model":"pane","version":1,"where":{"pane_title":"logs"}}'),
);
if (document.model === "pane") snapshot.panes.where(document.where);
```

### `isTmuxName`

```ts
function isTmuxName(value: unknown): value is string;
```

Test whether a value is a name every supported tmux stores unchanged.

The refusal the mutating calls apply, offered ahead of them so a caller
validating configuration can report the bad field rather than catching a
`TypeError` from the call it fed.

```ts
import { isTmuxName } from "libtmux";
const value: unknown = "work";
const name = isTmuxName(value) ? value : undefined;
```

### `isSplitSize`

```ts
function isSplitSize(value: unknown): value is SplitSize;
```

Test whether a value is valid tmux split geometry.

```ts
import { isSplitSize } from "libtmux";
const value: unknown = "30%";
const size = isSplitSize(value) ? value : undefined;
```

### `splitSize`

```ts
function splitSize(value: number): SplitCellSize;
```

```ts
function splitSize(value: SplitPercentage): SplitPercentage;
```

```ts
function splitSize(value: SplitSize): SplitSize;
```

Authenticate tmux split geometry or throw.

@throws TypeError when a cell count is negative, fractional, or above
2147483647, or when a percentage is not a canonical whole `0%` to `100%`.

```ts
import { splitSize } from "libtmux";
const size = splitSize(20);
```

### `hookNames`

```ts
function hookNames<Scope extends HookScope>(
  scope: Scope,
  version: TmuxVersion | string,
): readonly NativeHookName<Scope>[];
```

List built-in hooks a tmux release can store at a scope.

The server scope includes tmux's global session and global window tables.
Pass the version from `server.version()` for a running server. On tmux 3.8 or newer,
user hooks appear in the matching handle's `showHooks()`.

```ts
import { hookNames } from "libtmux";
const paneHooks = hookNames("pane", await server.version());
if (paneHooks.includes("pane-title-changed")) {
  const command = "display-message 'title changed'";
  await pane.setHook("pane-title-changed", command);
}
```

### `isTmuxEndpointError`

```ts
function isTmuxEndpointError(error: unknown): error is (
  | TmuxTransportError
  | TmuxCommandError
) & {
  readonly endpointFailure: TmuxEndpointFailure;
};
```

Narrow a command or transport error to a known failure to reach the server.

An empty socket permits a first session. An exit during a command or an
inaccessible socket cannot establish whether that command ran.

```ts
import { isTmuxEndpointError } from "libtmux";
try {
  await server.snapshot();
} catch (error) {
  if (!isTmuxEndpointError(error)) throw error;
  console.log(error.endpointFailure, error.message);
}
```

### `isServerGone`

```ts
function isServerGone(error: unknown): boolean;
```

Check whether tmux reported an empty socket or an exit during the command.

A timeout or an inaccessible socket leaves the server's state unknown.
Check `error.endpointFailure === "absent"` if only an empty socket
permits the next operation.

```ts
import { isServerGone } from "libtmux";
try {
  await server.snapshot();
} catch (error) {
  if (!isServerGone(error)) throw error;
  console.log("The server stopped");
}
```

### `isSafeInteger`

```ts
function isSafeInteger(value: unknown): value is SafeInteger;
```

Test whether a value is an exact JavaScript integer.

```ts
import { isSafeInteger } from "libtmux";
const value: unknown = 3;
if (isSafeInteger(value)) snapshot.sessions.where({ attached: value });
```

### `safeInteger`

```ts
function safeInteger(value: number): SafeInteger;
```

Authenticate an exact JavaScript integer or throw.

@throws TypeError when `value` is fractional, infinite, `NaN`, or outside
JavaScript's safe integer range.

```ts
import { safeInteger } from "libtmux";
const pid = safeInteger(42);
```

### `assertSupportedTmux`

```ts
function assertSupportedTmux(version: string): void;
```

Refuse a version report below [`MINIMUM_TMUX`](#minimum_tmux).

Reports rank as tmux ranks them: `3.3` is below `3.3a`, and a development
build ranks below the release it names, so `next-3.4` passes and a 3.3
candidate does not. A report libtmux cannot place, such as `master`, is
refused.

@throws VersionTooLowError when the report is below the minimum or unrecognized.

```ts
import { assertSupportedTmux } from "libtmux";
assertSupportedTmux("3.3a");
assertSupportedTmux("next-3.9");
```

## Constants

[`MINIMUM_TMUX`](#minimum_tmux)

### `MINIMUM_TMUX`

```ts
const MINIMUM_TMUX: "3.3a";
```

The oldest tmux release whose daemon this package drives.

```ts
import { MINIMUM_TMUX } from "libtmux";
MINIMUM_TMUX; // "3.3a"
```

## Type aliases

[`SplitCellSize`](#splitcellsize-type) · [`SplitPercentage`](#splitpercentage-type) · [`SplitSize`](#splitsize-type) · [`BatchResults`](#batchresults-type) · [`SafeInteger`](#safeinteger-type) · [`ShellCommandResult`](#shellcommandresult-type)

### `SplitCellSize` type

```ts
type SplitCellSize = SafeInteger & {
  readonly [splitCellSizeBrand]: "split-cell-size";
};
```

A nonnegative cell count within tmux's signed 32-bit geometry range.

```ts
import { splitSize } from "libtmux";
import type { SplitCellSize } from "libtmux";
const size: SplitCellSize = splitSize(20);
```

### `SplitPercentage` type

```ts
type SplitPercentage = `${ZeroToNinetyNine}%` | "100%";
```

A canonical whole percentage from `0%` through `100%`.

```ts
import type { SplitPercentage } from "libtmux";
const size: SplitPercentage = "30%";
void size;
```

### `SplitSize` type

```ts
type SplitSize = SplitCellSize | SplitPercentage;
```

An authenticated cell count or canonical percentage for a pane split.

```ts
import type { SplitSize } from "libtmux";
const size: SplitSize = "30%";
void size;
```

### `BatchResults` type

```ts
type BatchResults<Plans extends readonly PlannedOperation<unknown>[]> = {
  -readonly [K in keyof Plans]: Plans[K] extends PlannedOperation<infer R>
    ? R
    : never;
};
```

The result tuple from [`Server.batch`](#serverbatch), in the plans' order.

The tuple is writable even when the caller supplies readonly plans.

```ts
import type { BatchResults, PlannedOperation, Window } from "libtmux";

type Plans = readonly [PlannedOperation<Window>, PlannedOperation<void>];
type Result = BatchResults<Plans>; // [Window, void]
```

### `SafeInteger` type

```ts
type SafeInteger = number & { readonly [safeIntegerBrand]: "safe-integer" };
```

A finite whole number within JavaScript's safe integer range.

```ts
import { safeInteger } from "libtmux";
import type { SafeInteger } from "libtmux";
const count: SafeInteger = safeInteger(3);
```

### `ShellCommandResult` type

```ts
type ShellCommandResult = ShellCommandEvidence &
  (
    | { readonly exitStatus: number; readonly outcome: "completed" }
    | {
        readonly exitStatus: null;
        readonly outcome: "cancelled" | "pane_died" | "timed_out";
      }
  );
```

The outcome and bounded output of a command run in an existing pane shell.

A completed result carries the exit status from the command's own frame.
A timeout or cancellation can leave accepted input for the shell to run.
Check `outputComplete` before using the output as a full transcript.

```ts
import type { ShellCommandResult } from "libtmux";
const session = await server.newSession({ shellCommand: "exec sh -i" });
try {
  const pane = session.panes.one();
  const result: ShellCommandResult = await pane.runCommand("printf ready");
  if (result.outcome === "completed" && result.outputComplete) {
    console.log(result.output);
  }
} finally {
  await session.kill();
}
```

## Server

One tmux server, addressed by the socket it listens on.

Constructing this starts no process. tmux spawns the daemon on the first
command that needs one, and a daemon already listening on that socket is
used rather than replaced, so two `Server` values built from the same
options address the same tmux.

Every command runs only on a daemon of tmux 3.3a or newer, judged by the
daemon's own version rather than the client's. A daemon of an earlier
release, or an executable that would start one, is refused with
`VersionTooLowError` before the command has any effect, and a daemon
that is replaced after the version check is refused with
`TmuxServerRestartedError`.

Sessions, windows and panes are reached from here and carry the server with
them. Handles taken from one daemon do not survive its restart: the
replacement numbers panes from `%0` again — see `DaemonIdentity`.

**What is on here.** A tmux server does a great many things, so this class
has a great many members. They fall into a few groups:

**Connecting.** `new Server()` passes tmux no socket unless
`LIBTMUX_SOCKET_PATH` or `LIBTMUX_SOCKET` is set, and `ServerOptions`
names another with `socketName` or `socketPath`, which the variables never
override. One liveness check answers `false` when nothing is listening, where
the other rejects with tmux's reason. A restart on the same socket puts a
different daemon there, which the daemon identity tells apart. The
control-mode methods need tmux 3.7, each shows up in tmux as an attached
client while it is open, and each refuses a server built with an `engine`.

- Alive: [`Server.isAlive`](#serverisalive), [`Server.checkAlive`](#servercheckalive)
- Version: [`Server.version`](#serverversion), [`Server.probeVersion`](#serverprobeversion), [`Server.versionAtLeast`](#serverversionatleast), [`Server.formatSupport`](#serverformatsupport)
- Daemon: [`Server.daemonIdentity`](#serverdaemonidentity)
- Built from: [`Server.socketName`](#serversocketname), [`Server.socketPath`](#serversocketpath),
  [`Server.configFile`](#serverconfigfile), [`Server.colors`](#servercolors), [`Server.tmuxBin`](#servertmuxbin)
- Compare: `Server.equals`
- Describe: `Server.toString`
- Control mode: [`Server.watch`](#serverwatch), [`Server.connect`](#serverconnect),
  [`Server.withConnection`](#serverwithconnection)

**Finding one thing.** The existence check takes an exact name and answers
`false` when no server is running. To get the object, read a
[`Selection`](#selection) and ask it for one: `one` throws `NoMatchError` or
`MultipleMatchesError` unless exactly one member matches, `oneOrUndefined`
answers `undefined` when none does and still throws `MultipleMatchesError`
for several, and `first` answers `undefined` for no match and takes the head
of several.

- Exists: [`Server.hasSession`](#serverhassession)
- One: [`Selection.one`](#selectionone), [`Selection.oneOrUndefined`](#selectiononeorundefined),
  [`Selection.first`](#selectionfirst)

**Listing everything.** Each listing resolves to a [`Selection`](#selection), reads
tmux afresh, and rejects when the server cannot be reached, so an outage does
not read as an empty server. Calling several in a row describes several
different instants; a snapshot reads all of them at one instant, which is
cheaper and consistent.

- Listings: [`Server.sessions`](#serversessions), [`Server.windows`](#serverwindows),
  [`Server.panes`](#serverpanes), [`Server.clients`](#serverclients)
- At one instant: [`Server.snapshot`](#serversnapshot)

**Querying things and getting around.** A [`Selection`](#selection) answers
synchronously and issues no tmux command; it describes the instant it was
read. Its `where` throws `VersionTooLowError` when a criterion names a field
the running tmux lacks. Moving between levels reads nothing either: each step
resolves against the snapshot its handle came from, and the way up and across
answers `undefined` when nothing is there.

- Narrow: [`Selection.where`](#selectionwhere), [`Selection.filter`](#selectionfilter)
- Ask: [`Selection.exists`](#selectionexists), [`Selection.count`](#selectioncount)
- By index: [`Selection.at`](#selectionat)
- Leave the selection: [`Selection.map`](#selectionmap), [`Selection.toArray`](#selectiontoarray)
- Down: [`Session.windows`](#sessionwindows), [`Session.panes`](#sessionpanes), [`Window.panes`](#windowpanes)
- Up: [`Pane.window`](#panewindow), [`Pane.session`](#panesession), [`Window.session`](#windowsession)
- Across: [`Session.activeWindow`](#sessionactivewindow), [`Session.activePane`](#sessionactivepane),
  [`Window.activePane`](#windowactivepane)

**Changing things.** A new session is detached and resolves to its handle,
and a kill terminates the server and every session on it. A batch runs
mutations planned through a handle's `plan`, such as [`Session.plan`](#sessionplan), in
order and resolves each to what it made, all from one final snapshot. It is
not atomic: tmux stops at the first failure and leaves everything before it
applied. A raw [`Server.cmd`](#servercmd) call can reject with
`TmuxCommandError`, which carries tmux's stderr. Batch validation
throws its own error. A later failure gives `TmuxBatchError` with the
original failure and the count of successful command replies.

[`Server.newSession`](#servernewsession), [`Server.kill`](#serverkill), and [`Server.batch`](#serverbatch)

**Running a program.** A program gets a pane of its own with a real
terminal, and no shell parses its `argv`. One method resolves with what the
program printed once it ends; the other returns the running [`Program`](#program),
which owns its pane and ends and removes it on `await using` or
[`Program.kill`](#programkill). Both need tmux 3.8 and reject with
`VersionTooLowError` below it.

[`Server.run`](#serverrun) and [`Server.spawn`](#serverspawn)

**Options and hooks.** Reads cover the server's own options, with the values
it inherits added on request. The defaults that sessions and windows inherit
take a `"session"` or `"window"` scope, and unsetting falls back to tmux's
built-in value. Hooks read as a map from name to commands, and setting one
replaces its commands unless `append` is set. `getEnvironment` answers
`undefined` when tmux carries no entry, and where `unsetEnvironment` drops an
entry, `removeEnvironment` keeps it and marks it for removal from the
processes tmux starts.

- Server options: [`Server.showOptions`](#servershowoptions),
  [`Server.showResolvedOptions`](#servershowresolvedoptions), [`Server.setOption`](#serversetoption),
  [`Server.unsetOption`](#serverunsetoption)
- Inherited defaults: [`Server.showGlobalOptions`](#servershowglobaloptions),
  [`Server.setGlobalOption`](#serversetglobaloption), [`Server.unsetGlobalOption`](#serverunsetglobaloption)
- Hooks: [`Server.showHooks`](#servershowhooks), [`Server.setHook`](#serversethook),
  [`Server.unsetHook`](#serverunsethook)
- Environment: [`Server.showEnvironment`](#servershowenvironment), [`Server.getEnvironment`](#servergetenvironment),
  [`Server.setEnvironment`](#serversetenvironment), [`Server.unsetEnvironment`](#serverunsetenvironment),
  [`Server.removeEnvironment`](#serverremoveenvironment)

**Everything else tmux keeps.** A paste buffer reads as lines or as untouched
bytes, is stored from a string, is fed through stdin when the data is large
or binary, or is written by tmux to a file. A shell command returns the lines
it printed, and a condition runs a tmux command when a shell test succeeds.
Planned window layouts are checked before anything is created.

- Buffers: [`Server.listBuffers`](#serverlistbuffers), [`Server.showBuffer`](#servershowbuffer),
  [`Server.showBufferBytes`](#servershowbufferbytes), [`Server.setBuffer`](#serversetbuffer),
  [`Server.loadBuffer`](#serverloadbuffer), [`Server.saveBuffer`](#serversavebuffer),
  [`Server.deleteBuffer`](#serverdeletebuffer)
- Configuration: [`Server.sourceFile`](#serversourcefile), [`Server.listCommands`](#serverlistcommands),
  [`Server.validateLayouts`](#servervalidatelayouts)
- Shell: [`Server.runShell`](#serverrunshell), [`Server.ifShell`](#serverifshell)

**Things that need a terminal.** Popups, menus, and choosers draw on an
attached client, so they live on the pane they open over rather than on the
server. With no client attached, the popup and the menu reject because tmux
has no current client, while the chooser and search modes do nothing and
report success.

[`Pane.displayPopup`](#panedisplaypopup), [`Pane.displayMenu`](#panedisplaymenu), [`Pane.chooseTree`](#panechoosetree),
[`Pane.chooseBuffer`](#panechoosebuffer), and [`Pane.findWindow`](#panefindwindow)

Anything tmux can do that is not here is reachable through
[`Server.cmd`](#servercmd), which runs one command and resolves to the lines it
printed, or [`Server.pipeline`](#serverpipeline), which runs several in order and is not
atomic.

Save as `server.ts` and run `bun server.ts` with tmux 3.3a or newer.

```ts
import { strict as assert } from "node:assert";
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  assert.equal(await server.hasSession("work"), false);
  const session = await server.newSession({
    name: "work",
    windowName: "editor",
    shellCommand: "cat",
  });
  assert.equal(await server.hasSession("work"), true);
  const snapshot = await server.snapshot();
  assert.equal(snapshot.sessions.one({ name: "work" }).id, session.id);
  assert.equal(snapshot.windows.count(), 1);
  assert.equal(snapshot.panes.count(), 1);
  console.log("work: 1 session, 1 window, 1 pane");
});
```

@throws TypeError if both `socketName` and `socketPath` are given.

[`withPrivate`](#serverwithprivate) · [`withConnection`](#serverwithconnection) · [`colors`](#servercolors) · [`configFile`](#serverconfigfile) · [`socketName`](#serversocketname) · [`socketPath`](#serversocketpath) · [`tmuxBin`](#servertmuxbin) · [`watch`](#serverwatch) · [`connect`](#serverconnect) · [`snapshot`](#serversnapshot) · [`sessions`](#serversessions) · [`windows`](#serverwindows) · [`panes`](#serverpanes) · [`daemonIdentity`](#serverdaemonidentity) · [`clients`](#serverclients) · [`showOptions`](#servershowoptions) · [`showResolvedOptions`](#servershowresolvedoptions) · [`setOption`](#serversetoption) · [`unsetOption`](#serverunsetoption) · [`saveBuffer`](#serversavebuffer) · [`showGlobalOptions`](#servershowglobaloptions) · [`setGlobalOption`](#serversetglobaloption) · [`unsetGlobalOption`](#serverunsetglobaloption) · [`armEvent`](#serverarmevent) · [`fireEvent`](#serverfireevent) · [`createFormatMonitor`](#servercreateformatmonitor) · [`showFormatMonitors`](#servershowformatmonitors) · [`showHooks`](#servershowhooks) · [`setHook`](#serversethook) · [`unsetHook`](#serverunsethook) · [`validateLayouts`](#servervalidatelayouts) · [`capabilities`](#servercapabilities) · [`version`](#serverversion) · [`probeVersion`](#serverprobeversion) · [`versionAtLeast`](#serverversionatleast) · [`formatSupport`](#serverformatsupport) · [`showEnvironment`](#servershowenvironment) · [`getEnvironment`](#servergetenvironment) · [`setEnvironment`](#serversetenvironment) · [`unsetEnvironment`](#serverunsetenvironment) · [`removeEnvironment`](#serverremoveenvironment) · [`newSession`](#servernewsession) · [`kill`](#serverkill) · [`hasSession`](#serverhassession) · [`sourceFile`](#serversourcefile) · [`listCommands`](#serverlistcommands) · [`loadBuffer`](#serverloadbuffer) · [`setBuffer`](#serversetbuffer) · [`showBuffer`](#servershowbuffer) · [`showBufferBytes`](#servershowbufferbytes) · [`listBuffers`](#serverlistbuffers) · [`deleteBuffer`](#serverdeletebuffer) · [`runShell`](#serverrunshell) · [`spawn`](#serverspawn) · [`run`](#serverrun) · [`ifShell`](#serverifshell) · [`isAlive`](#serverisalive) · [`checkAlive`](#servercheckalive) · [`raiseIfDead`](#serverraiseifdead) · [`cmd`](#servercmd) · [`pipeline`](#serverpipeline) · [`batch`](#serverbatch)

### Properties

#### `Server.colors`

```ts
get colors(): 256 | undefined
```

The terminal color override; undefined leaves detection to tmux.

```ts
new Server({ colors: 256 }).colors; // 256
```

#### `Server.configFile`

```ts
get configFile(): string | undefined
```

The configuration file this server was pointed at, if any.

```ts
new Server({ configFile: "~/.tmux.conf" }).configFile;
```

```ts
new Server({ configFile: "~/.tmux.conf" }).configFile;
```

#### `Server.socketName`

```ts
get socketName(): string | undefined
```

The socket name this server addresses, if it was named rather than pathed.

```ts
new Server({ socketName: "work" }).socketName; // "work"
```

```ts
new Server({ socketName: "work" }).socketName; // "work"
```

#### `Server.socketPath`

```ts
get socketPath(): string | undefined
```

The socket path this server addresses, if it was given one.

```ts
new Server({ socketPath: "/tmp/tmux-1000/work" }).socketPath;
```

```ts
new Server({ socketPath: "/tmp/tmux-1000/work" }).socketPath;
```

#### `Server.tmuxBin`

```ts
get tmuxBin(): string
```

The tmux executable this server runs.

```ts
new Server().tmuxBin; // "tmux"
```

```ts
new Server().tmuxBin; // "tmux"
```

### Methods

#### `Server.withPrivate`

```ts
static async withPrivate<Result>(
  body: (server: Server) => Promise<Result>,
  options: Pick<ServerOptions, "environment" | "tmuxBin" | "maxInFlight"> = {},
): Promise<Result>
```

Run a callback against a new private local socket. The callback starts
the daemon with its first session. The scope stops it and removes the
temporary directory on success or failure. A cleanup failure retains the
directory and its path.

Pass `ServerOptions.environment` to replace the environment of the
tmux clients. The private socket takes precedence over socket variables.

@throws Error when the callback or cleanup fails.

```ts
const name = await Server.withPrivate(async (privateServer) => {
  const session = await privateServer.newSession({ name: "work" });
  return session.name;
});
```

#### `Server.withConnection`

```ts
async withConnection<T>(
  body: (live: ConnectedServer) => Promise<T>,
  options?: ConnectOptions,
): Promise<T>
```

Run `body` against a connected server, closing it afterwards.

The scoped form of [`connect`](#serverconnect), for code that cannot use `await using`
— it needs `Symbol.asyncDispose` in the consumer's `lib` — or would rather
not manage the lifetime by hand. The connection closes on the way out
whether `body` returns or throws.

```ts
const opened = await server.withConnection(async (live) => {
  await session.newWindow({ name: "build" });
  return live.waitFor((state) => state.windows.exists({ name: "build" }));
});
opened.windows.count({ name: "build" }); // 1
```

#### `Server.watch`

```ts
watch(options?: WatchOptions): TmuxEventStream
```

Stream tmux's control-mode notifications until the stream is disposed.

A snapshot answers what is true now; this answers what changed. The stream
holds one `tmux -C attach-session` process for its lifetime, so it reports
events without polling and without a command per read.
That process is a tmux-visible attached client until the stream closes; it
affects client listings, attachment state, hooks, and related policy.

Requires a daemon of tmux 3.7 or newer: earlier servers can crash or hang
while a control client attaches. On an earlier daemon iterating the stream
raises `VersionTooLowError` and no client attaches; poll
[`snapshot`](#serversnapshot) there.

The daemon's version is checked just before the client attaches, and an
attach cannot carry the version fence, so a daemon replaced in that window
is attached to; `-N` keeps the client from starting one.

tmux sends a control client no pane output until it attaches, so this
attaches to a session; a server with no sessions has nothing to watch.

Name that session with `target` when reading pane output. Structural
notifications reach the client wherever it attached, but output arrives
only for the attached session, and an untargeted watch lands on whichever
session tmux considers current. With two sessions on the server that is
silence rather than an error.

```ts
import { ownWindow } from "libtmux";

await using events = server.watch({ target: session.id });
await events.ready();
await using build = await ownWindow(session, { name: "build" });
const opened = await events.find(
  (e) => e.kind === "window-add" && e.windowId === build.value.id,
  { timeoutMs: 2_000 },
);
if (!opened) throw new Error("No window-add for build");
console.log(opened.kind);
```

#### `Server.connect`

```ts
async connect(options?: ConnectOptions): Promise<ConnectedServer>
```

Bind this server to one control-mode connection and return it.

The returned server has the same API and shares one control connection for
events and daemon-lifetime tracking. Commands use ordinary tmux processes:
control mode cannot frame arbitrary command output truthfully when aliases
and waiting commands are allowed.
The connection has the attached-client lifecycle described by
[`watch`](#serverwatch) until it closes.

Requires a daemon of tmux 3.7 or newer, and rejects with
`VersionTooLowError` on an earlier one before any client attaches.

The version check and the attach are two steps, as for [`watch`](#serverwatch).

Each [`snapshot`](#serversnapshot) attempt reads the daemon identity and all four
listings in one tmux invocation. The first connected snapshot also
follows the observer authentication and version probes.

```ts
import { ownWindow } from "libtmux";

await using live = await server.connect({ target: session.id });
await using events = live.subscribe();
await using build = await ownWindow(session, { name: "build" });
const opened = await events.find(
  (e) => e.kind === "window-add" && e.windowId === build.value.id,
  { timeoutMs: 2_000 },
);
if (!opened) throw new Error("No window-add for build");
console.log((await live.snapshot()).windows.count());
```

#### `Server.snapshot`

```ts
snapshot(options: SnapshotOptions = {}): Promise<ServerSnapshot>
```

Acquire an immutable view of the server at this instant.

Acquisition is the only step that talks to tmux. Everything reachable from
the returned value resolves locally, so traversal and filtering issue no
commands and an earlier snapshot keeps reporting its own instant.
`daemonIdentity` identifies the daemon captured with these collections.

If tmux stops expanding a row between fields or the daemon changes
during acquisition, the server can discard the entire read and try
once more. All rows in the result come from one invocation.

```ts
const now = await server.snapshot();
now.daemonIdentity.pid;
now.windows.count();
```

#### `Server.sessions`

```ts
async sessions(): Promise<Selection<Session>>
```

Every session on the server, read now.

Each collection method takes a fresh [`snapshot`](#serversnapshot). To see the
whole server at one instant, take one snapshot and read its `sessions`,
`windows`, `panes`, and `clients`.

Save as `sessions.ts` and run `bun sessions.ts` with tmux 3.3a or newer.

```ts
import { strict as assert } from "node:assert";
import { Server, NoMatchError } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "prod-api", shellCommand: "cat" });
  await server.newSession({ name: "dev-api", shellCommand: "cat" });
  const sessions = await server.sessions();
  assert.equal(sessions.count(), 2);
  console.log(
    "sessions:",
    sessions
      .map((item) => item.name)
      .sort()
      .join(", "),
  );
  const prod = sessions.where({ name: { startsWith: "prod-" } }).one();
  assert.equal(prod.name, "prod-api");
  console.log("production:", prod.name);
  assert.equal(sessions.oneOrUndefined({ name: "missing" }), undefined);
  try {
    sessions.one({ name: "missing" });
    throw new Error("Expected the missing session to fail lookup");
  } catch (error) {
    if (!(error instanceof NoMatchError)) throw error;
    console.log("missing:", error.code);
  }
});
```

#### `Server.windows`

```ts
async windows(): Promise<Selection<Window>>
```

Every window on the server, including each placement of a linked window.

Save as `windows.ts` and run `bun windows.ts` with tmux 3.3a or newer.

```ts
import { strict as assert } from "node:assert";
import { Server, MultipleMatchesError } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "home",
    windowName: "editor",
    shellCommand: "cat",
  });
  const guest = await server.newSession({
    name: "guest",
    windowName: "shell",
    shellCommand: "cat",
  });
  const window = await session.newWindow({
    name: "logs",
    shellCommand: "cat",
  });
  await window.link({ session: guest });
  const windows = await server.windows();
  const logs = windows.where({ name: "logs" });
  assert.equal(logs.count(), 2);
  console.log("logs placements:", logs.count());
  try {
    logs.one();
    throw new Error("Expected a linked window lookup to be ambiguous");
  } catch (error) {
    if (!(error instanceof MultipleMatchesError)) throw error;
    console.log("ambiguous:", error.code);
  }
  const placed = logs.one({ session: { is: { name: "home" } } });
  assert.equal(placed.id, window.id);
  console.log("selected placement:", placed.session?.name);
  console.log(
    "linked sessions:",
    placed.linkedSessions
      .map((item) => item.name)
      .sort()
      .join(", "),
  );
});
```

#### `Server.panes`

```ts
async panes(): Promise<Selection<Pane>>
```

Every pane on the server.

Save as `panes.ts` and run `bun panes.ts` with tmux 3.3a or newer.

```ts
import { strict as assert } from "node:assert";
import { Server, PaneDirection } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "work",
    windowName: "editor",
    shellCommand: "cat",
  });
  const pane = session.panes.one();
  await pane.split({
    direction: PaneDirection.Below,
    shellCommand: "cat",
  });
  const panes = await server.panes();
  assert.equal(panes.count(), 2);
  const active = panes.where({ active: true });
  assert.equal(active.count(), 1);
  console.log("panes:", panes.count(), "active:", active.count());
  for (const item of panes) {
    assert.equal(item.session?.name, "work");
    assert.equal(item.window?.name, "editor");
    console.log("location:", item.session?.name, item.window?.name);
  }
});
```

#### `Server.daemonIdentity`

```ts
daemonIdentity(options: SnapshotOptions = {}): Promise<DaemonIdentity>
```

Which daemon is answering on this socket right now.

A socket path names a place, not a process. `kill-server` followed by a
restart puts a different daemon at the same path, and that daemon numbers
its panes from `%0` again — so a handle held across the restart names an
object that no longer exists, at an id something else now has. Comparing
this before and after is how a long-running caller can tell.

This reads the daemon's pid and start time without listing sessions,
windows, panes or clients. It works even when the server has no sessions.
If the server is unreachable, the call rejects.

```ts
const before = await server.daemonIdentity();
const after = await server.daemonIdentity();
before.pid === after.pid;
```

#### `Server.clients`

```ts
async clients(): Promise<Selection<Client>>
```

Every client attached to the server.

```ts
const clients = await server.clients();
clients.map((entry) => entry.tty);
```

#### `Server.showOptions`

```ts
showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"server">>
```

Every server-scope option tmux currently reports.

```ts
const options = await server.showOptions();
options.get("escape-time");
```

#### `Server.showResolvedOptions`

```ts
showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"server">>
```

The option values that govern this server, own and inherited together.

`showOptions` reports only what was set here, which for a fresh server is
often nothing. This resolves what it inherits as well, so an option has an
answer wherever it was actually set.

```ts
(await server.showResolvedOptions()).get("message-limit");
```

#### `Server.setOption`

```ts
setOption(
  name: TmuxOptionInput<"server">,
  value: string,
  options?: SetOptionOptions,
): Promise<void>
```

Set a server-scope option.

```ts
await server.setOption("escape-time", "0");
```

#### `Server.unsetOption`

```ts
unsetOption(name: TmuxOptionInput<"server">): Promise<void>
```

Remove a server-scope option.

```ts
await server.unsetOption("escape-time");
```

#### `Server.saveBuffer`

```ts
saveBuffer(
  name: string,
  path: string,
  options?: SaveBufferOptions,
): Promise<void>
```

Write a paste buffer to a file instead of reading it back.

`showBuffer` returns the contents through this process; for a large buffer
that means holding it in memory to put it somewhere else. tmux writes the
file itself, on the machine tmux is running on.

A file this call creates has mode 0600, whatever the umask, because the
buffer may hold a pane's text or a secret. This process makes it just
before tmux writes it, so a tmux server on another host, or run by another
user, cannot save to a path made here. A file that exists keeps its mode and
is replaced, or appended to with `append`. If tmux refuses the save, the
file this call created is removed; after a timeout or cancellation it stays,
because tmux may still write it. `#` in `path` is literal.

```ts
await server.saveBuffer("captured", "/tmp/build.log");
```

#### `Server.showGlobalOptions`

```ts
showGlobalOptions<Scope extends "session" | "window">(
  scope: Scope,
  options?: CommandOptions,
): Promise<TmuxOptionMap<Scope>>
```

Read the defaults every session or window inherits.

Most of tmux's options live here rather than on an object: a session that
has set nothing reports nothing, while the values actually governing it
are these. `history-limit` and `default-shell` are both global session
options and `remain-on-exit` a global window one; none of the three is
readable any other way.

```ts
const defaults = await server.showGlobalOptions("session");
defaults.get("default-shell");
```

#### `Server.setGlobalOption`

```ts
setGlobalOption<Scope extends "session" | "window">(
  scope: Scope,
  name: TmuxOptionInput<Scope>,
  value: string,
  options?: SetOptionOptions,
): Promise<void>
```

Set a default every session or window inherits.

```ts
await server.setGlobalOption("session", "history-limit", "50000");
```

#### `Server.unsetGlobalOption`

```ts
unsetGlobalOption<Scope extends "session" | "window">(
  scope: Scope,
  name: TmuxOptionInput<Scope>,
): Promise<void>
```

Remove a default, so tmux falls back to its own built-in value.

```ts
await server.unsetGlobalOption("session", "history-limit");
```

#### `Server.armEvent`

```ts
armEvent(name: string, options?: EventWaitOptions): Promise<ArmedEventWait>
```

Register a one-shot wait for a native hook or user event.

Await registration before doing the work that fires the event. A wait
observes events from that point forward. Requires tmux 3.8 or newer.
Dispose the returned wait to cancel it and release its tmux client.
The raw transcript includes events the filter refused. Use
`payload: "fields"` for events with line-safe, stable field layouts.
A native force-wake can end a filtered wait with only rejected payloads.
Keep the waiter's native client free of external wake commands when
using its final payload as evidence that the filter matched.

@throws VersionTooLowError when the daemon predates tmux 3.8.
@throws TmuxTransportError if registration is cancelled.

```ts
if (await server.versionAtLeast("3.8")) {
  const options = { payload: "fields", timeoutMs: 5_000 } as const;
  await using pending = await server.armEvent("@build-ready", options);
  await server.fireEvent("@build-ready", { target: pane.id });
  const ready = await pending.result;
  ready.fields?.get("pane");
}
```

#### `Server.fireEvent`

```ts
fireEvent(name: UserEventName, options?: EventFireOptions): Promise<void>
```

Fire a user event whose payload identifies the tmux target.

Requires tmux 3.8 or newer. tmux sends its own target fields to
registered waiters and hooks.

@throws VersionTooLowError when the daemon predates tmux 3.8.
@throws ObjectNotFoundError if the explicitly named target has gone.

```ts
if (await server.versionAtLeast("3.8")) {
  await server.fireEvent("@build-ready", { target: pane.id });
}
```

#### `Server.createFormatMonitor`

```ts
createFormatMonitor(options: CreateFormatMonitorOptions): Promise<FormatMonitor>
```

Register an owned tmux format monitor.

The first sample establishes a baseline. After that tmux samples once
per second and reports eligible changes to armed waits. Keep the handle
and dispose it when finished. Requires tmux 3.8 or newer.

@throws VersionTooLowError when the daemon predates tmux 3.8.
@throws ObjectNotFoundError when the scope target does not exist.

```ts
if (await server.versionAtLeast("3.8")) {
  await using monitor = await server.createFormatMonitor({
    at: { scope: "pane", target: pane.id },
    format: "#{pane_title}",
    target: { pane: pane.id },
  });
  monitor.name;
}
```

#### `Server.showFormatMonitors`

```ts
showFormatMonitors(
  at?: FormatMonitorScope,
): Promise<readonly FormatMonitorInfo[]>
```

List monitors stored in one hook table.

Without a scope this reads the global session table. Pass a session,
window or pane ID to inspect that object's table. Requires tmux 3.8 or
newer.

```ts
if (await server.versionAtLeast("3.8")) {
  const scope = { scope: "pane", target: pane.id } as const;
  const monitors = await server.showFormatMonitors(scope);
  monitors.map(({ name }) => name);
}
```

#### `Server.showHooks`

```ts
showHooks(): Promise<ReadonlyMap<HookName<"server">, readonly string[]>>
```

Read built-in hooks from tmux's two global hook tables and user hooks from the global session table.

A hook is an array of commands, keyed by the name `setHook` takes, so
what was set reads back under the name it was set with. tmux prints each
element as `name[0]`, which composes with neither of the writers.

```ts
const hooks = await server.showHooks();
hooks.get("session-created")?.[0];
```

#### `Server.setHook`

```ts
setHook(
  name: HookBindingName<"server">,
  command: string,
  options?: SetHookOptions,
): Promise<void>
```

Bind a tmux command to a global hook.

A hook holds a list of commands. Without `append` this writes the whole
list, so it replaces whatever the hook already ran.

```ts
await server.setHook("session-created", "display-message 'hello'");
await server.setHook("session-created", "display-message 'and this'", {
  append: true,
});
```

#### `Server.unsetHook`

```ts
unsetHook(name: HookBindingName<"server">): Promise<void>
```

Remove a global hook.

```ts
await server.unsetHook("session-created");
```

#### `Server.validateLayouts`

```ts
validateLayouts(
  layouts: readonly { readonly layout: string; readonly panes: number }[],
  options?: CommandOptions,
): Promise<void>
```

Check every planned window layout before setup scripts or mutations.

Names accept unique abbreviations. Only version-sensitive layouts query the
daemon; a cold endpoint uses the selected client. Checksums, bounded tree
structure and pane counts are checked locally; tmux owns geometry and pruning.
Custom layouts are limited to 8192 characters and 256 classic groups.
JSON layouts require tmux 3.8 and permit at most 200 nested objects.

@throws TypeError when a layout, pane count or version reply is invalid.
@throws TmuxCommandError when the daemon or client version cannot be read.
@throws TmuxTransportError when validation is cancelled or a version probe fails.

```ts
await server.validateLayouts([
  { layout: "even-h", panes: 2 },
  { layout: "tiled", panes: 1 },
]);
```

#### `Server.capabilities`

```ts
capabilities(options: SnapshotOptions = {}): Promise<ServerCapabilities>
```

Library features and workarounds for the daemon currently answering.

Each call verifies daemon identity. A restart invalidates the cached version
before the report is returned. The immutable result is advisory: later
operations still enforce their own requirements before sending commands.
This live read uses the ordinary observation transport: configured command
aliases and hooks retain their native effects. Use a trusted daemon
configuration. Snapshot capabilities require no additional I/O.
The catalogue includes native command, option and hook names from the
most recent supported release at or below the observed version.

```ts
const report = await server.capabilities();
if (report.features["program-run"].supported) {
  console.log("Managed programs available on tmux", report.version);
}
```

#### `Server.version`

```ts
async version(options: SnapshotOptions = {}): Promise<TmuxVersion>
```

The tmux version this server is running.

The connection caches a complete reply with the server's capabilities.
If tmux stops partway through the version and identity fields, the
first call asks once more. Later calls use the cached version.

```ts
const version = await server.version();
version.major; // 3
```

#### `Server.probeVersion`

```ts
probeVersion(options: SnapshotOptions = {}): Promise<TmuxVersionProbe>
```

Check which tmux a new session would use, without starting a server.

Each call asks the daemon. If no server is listening, the configured
executable reports its version with `-V`. Both must meet the library's
minimum when selected. An inaccessible socket fails the probe.

```ts
const { source, version } = await server.probeVersion();
console.log(source, version.raw);
```

#### `Server.versionAtLeast`

```ts
async versionAtLeast(
  minimum: string,
  options?: SnapshotOptions,
): Promise<boolean>
```

Whether this server is at least `minimum`, written the way tmux writes it.

This is how a caller gates on a feature that arrived in a known release
without parsing `#{version}` themselves. A named development build such
as `next-3.9` has not shipped the release it names: it is at least
`3.8`, but not at least `3.9`. A candidate such as `X.Y-rcN` ranks the
same way, below `X.Y` and above the release before it. `minimum` must be a
form tmux prints, such as `3.7a`, or the call throws a `TypeError`.

```ts
if (await server.versionAtLeast("3.5")) {
  const command = "display-message 'a command failed'";
  await server.setHook("command-error", command);
}
```

#### `Server.formatSupport`

```ts
async formatSupport(
  token: FormatFieldName,
  options: SnapshotOptions = {},
): Promise<TmuxFormatSupport>
```

Check whether the connected daemon provides a known format field.

This reads daemon identity before using the version recorded for that
daemon. If tmux restarts during the read, it rebinds and tries once more.
A supported field can still be empty in a particular row. Like
[`Server.capabilities`](#servercapabilities), the live read retains native aliases and hooks.

@throws TypeError for an unknown format token.
@throws LibTmuxError if the daemon cannot be identified or changes repeatedly.
@throws VersionTooLowError if the daemon predates the library's minimum.
@throws TmuxServerRestartedError if a control observer reaches a different daemon.
@throws TmuxTransportError if transport fails or the supplied signal aborts it.

```ts
const support = await server.formatSupport("pane_output_generation");
if (support.supported) console.log(support.version);
```

#### `Server.showEnvironment`

```ts
showEnvironment(): Promise<ReadonlyMap<string, EnvironmentValue>>
```

Every variable in the server's global environment.

A `null` value is tmux's `-NAME`: present, and marked for removal from any
process tmux starts.

```ts
const environment = await server.showEnvironment();
environment.get("EDITOR");
```

#### `Server.getEnvironment`

```ts
getEnvironment(name: string): Promise<EnvironmentValue | undefined>
```

One variable from the server's global environment, or `undefined` when tmux carries no entry.

```ts
await server.getEnvironment("EDITOR"); // "vim", null, or undefined
```

#### `Server.setEnvironment`

```ts
setEnvironment(
  name: string,
  value: string,
  options?: SetEnvironmentOptions,
): Promise<void>
```

Set a variable in the server's global environment.

```ts
await server.setEnvironment("EDITOR", "vim");
```

#### `Server.unsetEnvironment`

```ts
unsetEnvironment(name: string): Promise<void>
```

Drop a variable from the server's global environment entirely.

```ts
await server.unsetEnvironment("EDITOR");
```

#### `Server.removeEnvironment`

```ts
removeEnvironment(name: string): Promise<void>
```

Mark a variable in the server's global environment for removal from the environment of processes
tmux starts, leaving the entry in place.

```ts
await server.removeEnvironment("EDITOR");
```

#### `Server.newSession`

```ts
newSession(options?: NewSessionOptions): Promise<Session>
```

Create a detached session and resolve it as a handle.

Save as `new-session.ts` and run `bun new-session.ts` with tmux 3.3a or newer.

```ts
import { strict as assert } from "node:assert";
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const directory = process.cwd();
  const session = await server.newSession({
    name: "work",
    windowName: "editor",
    shellCommand: "cat",
    startDirectory: directory,
    environment: { LIBTMUX_EXAMPLE: "ready" },
  });
  assert.equal(session.name, "work");
  assert.equal(session.windows.one().name, "editor");
  assert.equal(session.panes.one().currentPath, directory);
  console.log("created:", session.name, session.windows.one().name);

  await server.newSession({ name: "review", groupWith: session.id });
  await session.newWindow({ name: "logs", shellCommand: "cat" });
  const snapshot = await server.snapshot();
  const review = snapshot.sessions.one({ name: "review" });
  assert.equal(review.windows.count(), 2);
  assert.equal(snapshot.sessions.one({ name: "work" }).windows.count(), 2);
  console.log(
    "grouped review windows:",
    review.windows
      .map((item) => item.name)
      .sort()
      .join(", "),
  );
});
```

#### `Server.kill`

```ts
kill(): Promise<void>
```

Terminate the tmux server and every session on it.

Resolves once the original daemon has stopped accepting connections or a
successor answers on the socket. The wait shares the command timeout.

@throws TmuxCommandError If tmux rejects `kill-server`.
@throws TmuxServerRestartedError If the daemon changes before the command runs.
@throws TmuxTransportError If tmux cannot be reached or shutdown cannot be confirmed.
@throws VersionTooLowError If the daemon is older than the supported minimum.

```ts
await server.kill();
```

#### `Server.hasSession`

```ts
hasSession(name: string): Promise<boolean>
```

Whether a session with this name exists.

The name is matched exactly, including one holding "." or ":". tmux
normally accepts a unique prefix as a session target, which would make
checking `work` answer yes for `workspace`; this method does not, and it
lists every session and compares in JavaScript rather than asking tmux
to resolve a target, since no target spelling is both exact and correct
for a name holding a target separator. No server running on the socket
answers `false`; any other failure to list sessions raises rather than
being read as "no such session".

```ts
if (!(await server.hasSession("work"))) {
  await server.newSession({ name: "work" });
}
```

#### `Server.sourceFile`

```ts
sourceFile(path: string): Promise<void>
```

Run a tmux config file against this server.

tmux does not expand `~` here. `source-file` joins a path that is not
absolute to the client's working directory and globs the result, so
`"~/.tmux.conf"` looks for a directory literally named `~`. Typing it at a
shell works because the shell expands it first; passing it as a string
never does.

```ts
await server.sourceFile(`${process.env["HOME"] ?? "."}/.tmux.conf`);
```

#### `Server.listCommands`

```ts
listCommands(): Promise<readonly string[]>
```

Every command name the running tmux understands.

```ts
const commands = await server.listCommands();
commands.includes("new-window"); // true
```

#### `Server.loadBuffer`

```ts
loadBuffer(
  name: string,
  data: string | Uint8Array,
  options?: CommandOptions,
): Promise<void>
```

Fill a paste buffer from data fed through tmux's stdin.

Use this over [`Server.setBuffer`](#serversetbuffer) for anything large or binary: that
one passes its data as a command-line argument, and this one does not.

```ts
await server.loadBuffer("payload", new Uint8Array([0x68, 0x69]));
```

#### `Server.setBuffer`

```ts
setBuffer(name: string, data: string): Promise<void>
```

Put a string into a named paste buffer.

Empty data stores nothing. tmux exits zero for `set-buffer -b name ""` and
creates no buffer at all, so the name a caller thinks they just wrote is
absent — and they learn that from whatever reads it next, which points at
the wrong call. Check before storing content that may be empty.

```ts
await server.setBuffer("greeting", "hello");
```

#### `Server.showBuffer`

```ts
showBuffer(name: string): Promise<readonly string[]>
```

Read a named paste buffer's contents.

```ts
const lines = await server.showBuffer("greeting");
lines[0]; // "hello"
```

#### `Server.showBufferBytes`

```ts
showBufferBytes(name: string): Promise<Uint8Array>
```

Read a named paste buffer without decoding or splitting its bytes.

Unlike [`Server.showBuffer`](#servershowbuffer), this preserves NUL, invalid UTF-8, line
endings, and trailing newlines.

```ts
const bytes = await server.showBufferBytes("payload");
bytes[0]; // 104
```

#### `Server.listBuffers`

```ts
listBuffers(): Promise<readonly string[]>
```

Every buffer name this server holds.

```ts
const names = await server.listBuffers();
names.length;
```

#### `Server.deleteBuffer`

```ts
deleteBuffer(name: string, options?: CommandOptions): Promise<void>
```

Discard a named paste buffer.

Requires tmux 3.4 or newer. Earlier releases can discard an unrelated
buffer when the named one is missing, so they raise
`VersionTooLowError` and discard nothing.

```ts
await server.deleteBuffer("greeting");
```

#### `Server.runShell`

```ts
runShell(command: string, options?: RunShellOptions): Promise<readonly string[]>
```

Run a shell command through tmux and return whatever it printed.

`signal` and `timeoutMs` bound this call's own wait; the tmux server owns
and runs `run-shell` itself, decoupled from this client, so neither one
stops the command - only this call's own promise settling early.

Requires tmux 3.5 or newer. tmux 3.3a and 3.4 print a clientless
`run-shell`'s output to a view-mode pane, so they raise
`VersionTooLowError`; `cmd("run-shell", …)` runs the command there
without its output.

```ts
const lines = await server.runShell("echo hello");
lines[0]; // "hello"
```

#### `Server.spawn`

```ts
async spawn(argv: readonly string[], options?: SpawnOptions): Promise<Program>
```

Start a program in a pane of its own and return it running.

No shell parses `argv`: `["echo", "$HOME"]` prints `$HOME`, and `cd` or
a pipe needs `["sh", "-c", …]`. The program gets a real terminal, so a
full-screen program can be driven by keys; `SpawnOptions` says what
that means for pagers and prompts.

The [`Program`](#program) owns its pane, in a detached session of its own
unless `from` places it beside another pane: `await using` or
[`Program.kill`](#programkill) ends the program and removes it, and tmux does once
this process stops renewing its lease, unless `orphanAfterMs` is `null`.
Like a child process, a running program keeps this process alive until it
ends.

Keys go to the terminal at once. A program that reads lines, like `cat`,
reads them when it gets there; a full-screen one, like vim, can drop keys
that arrive before it has set up its terminal, so wait for its first
screen with [`Pane.waitForText`](#panewaitfortext) before typing.

Requires tmux 3.8 or newer, and raises `VersionTooLowError`
below it. Earlier releases have no exit event to wait on, and through
3.7c a dead pane never closes the pipe `stream` reads.

@throws TypeError, before tmux sees anything, for an `argv` that is not a
non-empty array of strings, a `startDirectory` that is not a string, or a
count out of its range or options that do not go together.
@throws TmuxServerRestartedError if the daemon changes during launch.
Only `delivery: "not_started"` rules out running the program.

```ts
await using cat = await server.spawn(["cat"]);
await cat.pane.sendKeys("hello");
await cat.pane.sendKeys("C-d", { enter: false });
const { exitCode } = await cat.wait(); // 0
```

#### `Server.run`

```ts
run(argv: readonly string[], options?: RunOptions): Promise<ProgramResult>
```

Run a program to completion in a pane of its own and return what it printed.

The output is the terminal's, scrollback included, with nothing typed
before it. The pane is removed before this returns, whatever happened,
unless `keep` leaves it for a person to read. Without `from` its session
goes too, and a server with no other session then exits, unless its
`exit-empty` option is off; the next run starts it again.
`input` gives the program a stdin; otherwise it has only the terminal.
A program that never ran, because `argv[0]` was not found or is not
executable, or `startDirectory` could not be entered, rejects with
`ProgramStartError`, whose `exitCode` is a shell's 127 or 126.
A program still running at `timeoutMs` is ended, SIGTERM and then
SIGKILL, and the result has `timedOut` set, since the run owns the
program; one aborted through `signal` is ended and the call rejects.
Should this process die first, tmux itself ends the program and removes
its pane within `orphanAfterMs`, a minute by default.

Requires tmux 3.8 or newer, like [`Server.spawn`](#serverspawn).

@throws TypeError, before tmux sees anything, for an `argv` that is not a
non-empty array of strings, a `startDirectory` that is not a string, or a
count out of its range or options that do not go together.
@throws TmuxServerRestartedError if the daemon changes during launch.
Only `delivery: "not_started"` rules out running the program.

```ts
const result = await server.run(["git", "--version"]);
result.success; // true
result.output.startsWith("git version"); // true
```

#### `Server.ifShell`

```ts
ifShell(
  condition: string,
  command: string,
  options?: IfShellOptions,
): Promise<void>
```

Run one command or another depending on a condition.

```ts
await server.ifShell("test -d /tmp", "display-message 'present'");
```

#### `Server.isAlive`

```ts
isAlive(): Promise<boolean>
```

Whether the tmux server is reachable.

A missing daemon, socket, or tmux executable answers false. Cancellation,
a command deadline, or an engine programming error still raises: none says
whether the server is alive.

```ts
if (await server.isAlive()) {
  await server.snapshot();
}
```

#### `Server.checkAlive`

```ts
checkAlive(): Promise<void>
```

Assert the server is reachable, raising with tmux's reason if not.

Every read already raises on an unreachable server, so this is not what
tells an empty result from a missing one — it is the assertion form of
[`isAlive`](#serverisalive), for a caller that wants the check and the reason without a
read to hang it on.

```ts
await server.checkAlive(); // throws when no tmux server is listening
```

#### `Server.raiseIfDead`

```ts
raiseIfDead(): Promise<void>
```

Assert the server is reachable, raising with tmux's reason if not.

@deprecated Use [`checkAlive`](#servercheckalive). Exported in 0.1.x; no removal is scheduled.

```ts
await server.raiseIfDead(); // throws when no tmux server is listening
```

#### `Server.cmd`

```ts
cmd(
  command: string,
  args: readonly string[] = [],
  options?: CmdOptions,
): Promise<readonly string[]>
```

Run a tmux command this package does not model.

The command uses the server's socket, environment, and deadline policy.

A tmux refusal can give `TmuxCommandError` with tmux's stderr.
A timeout or cancellation raises `TmuxTransportError`.

```ts
await server.cmd("list-keys", ["-T", "copy-mode"]);
```

#### `Server.pipeline`

```ts
pipeline(
  commands: readonly (readonly string[])[],
  options?: CommandOptions,
): Promise<readonly (readonly string[])[]>
```

Run several tmux commands in order.

The result is positional: `results[i]` holds what `commands[i]` printed,
empty for a command that prints nothing. Commands run as separate tmux
invocations because arbitrary command output has no alias-independent
delimiter.

Not atomic. tmux runs the commands in order and stops at the first failure,
leaving everything before it applied; the error names the command that
failed. Take a [`Server.snapshot`](#serversnapshot) afterwards if you need to know what
survived.

```ts
const [[first], [second]] = await server.pipeline([
  ["new-window", "-d", "-P", "-F", "#{window_id}"],
  ["new-window", "-d", "-P", "-F", "#{window_id}"],
]);
```

#### `Server.batch`

```ts
async batch<const T extends readonly PlannedOperation<unknown>[]>(
  operations: T,
  options?: CommandOptions,
): Promise<BatchResults<T>>
```

Run planned mutations in order, resolving each to what it made.

The batched form of calling them one at a time: the same options go in and
the same handles come out as a [`BatchResults`](#batchresults-type) tuple. A batch runs
the mutations in order and resolves them from one final snapshot.

Not atomic, for the same reason [`Server.pipeline`](#serverpipeline) is not: tmux runs
them in order and stops at the first failure, leaving everything before it
applied.

A plan belongs to the tmux server its handle came from and to the daemon
that handle was read from. A `Server` for another tmux server refuses it
with `TypeError`. Validation refuses a known restart with
`TmuxServerRestartedError`. Another `Server` over the same socket and
daemon runs the plan. Each command is guarded inside tmux, so a restart
mid-batch stops the commands meant for the previous daemon.
A copy of a plan, by spread or `.map`, is checked like the original. A plan
written by hand has no origin and runs here.

A plan's own `signal` and `timeoutMs` bound its own command and combine
with `options`: either signal abandons the command, and the shorter
deadline applies. A plan's `timeoutMs: null` means no deadline of its own,
not "lift the batch's": it does not relax a deadline `options` names, and
relaxes only the server's default when `options` names none. Every
deadline is validated before the first command runs. A signal that has
already fired stops the batch before its command is sent.

Validation throws its own error before any planned command runs. A later
failure gives `TmuxBatchError` with `phase` of `"command"`, `"snapshot"`
or `"resolve"` and the original failure in `cause`. `applied` counts
successful command replies. A timeout or cancellation can leave the
failing command's effects in tmux.

A snapshot or resolver failure carries the full count. A snapshot from a
replacement daemon gives a `TmuxServerRestartedError` cause with
`delivery: "replied"`. A signal already aborted at the first command gives
`phase: "command"` and `applied: 0`. Only plans that read the snapshot need
it, so a batch of kills resolves even when it removed the last session.

@throws TypeError for invalid arguments, plan origins, or deadlines.
@throws TmuxServerRestartedError for a known restart before dispatch.
@throws TmuxBatchError for command, snapshot, or resolver failures.

```ts
const [editor, logs] = await server.batch([
  session.plan.newWindow({ name: "editor" }),
  session.plan.newWindow({ name: "logs" }),
]);
```

## Session

A session returned by [`Server.sessions`](#serversessions) or [`Server.newSession`](#servernewsession).

`name`, [`Session.windows`](#sessionwindows) and [`Session.panes`](#sessionpanes) come from the
same snapshot. [`Session.activePane`](#sessionactivepane) follows the active window,
since each window has its own active pane. Use [`Session.refreshed`](#sessionrefreshed)
to read the session again after a change.

[`Session.showOptions`](#sessionshowoptions) lists settings on this session.
[`Session.showResolvedOptions`](#sessionshowresolvedoptions) includes inherited settings.

[Snapshot fields](#session-fields)

[`server`](#sessionserver) · [`windows`](#sessionwindows) · [`panes`](#sessionpanes) · [`showOptions`](#sessionshowoptions) · [`showResolvedOptions`](#sessionshowresolvedoptions) · [`setOption`](#sessionsetoption) · [`unsetOption`](#sessionunsetoption) · [`showHooks`](#sessionshowhooks) · [`setHook`](#sessionsethook) · [`unsetHook`](#sessionunsethook) · [`showEnvironment`](#sessionshowenvironment) · [`getEnvironment`](#sessiongetenvironment) · [`setEnvironment`](#sessionsetenvironment) · [`unsetEnvironment`](#sessionunsetenvironment) · [`removeEnvironment`](#sessionremoveenvironment) · [`activeWindow`](#sessionactivewindow) · [`activePane`](#sessionactivepane) · [`newWindow`](#sessionnewwindow) · [`plan`](#sessionplan) · [`kill`](#sessionkill) · [`refreshed`](#sessionrefreshed) · [`rename`](#sessionrename) · [`selectWindow`](#sessionselectwindow) · [`fromEnv`](#sessionfromenv) · [`detach`](#sessiondetach) · [`cmd`](#sessioncmd) · [`sameTmuxIdAs`](#sessionsametmuxidas) · [`format`](#sessionformat)

### Properties

#### `Session.server`

```ts
declare readonly server: Server
```

The server this handle addresses.

```ts
session.server.socketPath;
```

#### `Session.windows`

```ts
get windows(): Selection<Window>
```

Windows placed in this session, in listing order.

Resolved from the graph this handle was materialized against, so it issues
no tmux command and reports the instant the handle came from.

```ts
session.windows.count();
session.windows.where({ name: "editor" }).first();
```

#### `Session.panes`

```ts
get panes(): Selection<Pane>
```

Panes contained by this session's windows.

```ts
session.panes.where({ currentCommand: "vim" }).count();
```

#### `Session.activeWindow`

```ts
get activeWindow(): Window | undefined
```

The window tmux marks active in this session.

```ts
session.activeWindow?.name;
```

#### `Session.activePane`

```ts
get activePane(): Pane | undefined
```

The pane tmux marks active in this session's active window.

This is two hops rather than one because `pane_active` is per window: every
window has an active pane, and only the active window's is the session's.

```ts
await session.activePane?.sendKeys("echo hello");
```

#### `Session.plan`

```ts
get plan(): SessionPlans
```

The same mutations, described instead of run.

`session.plan.newWindow(…)` takes what `session.newWindow(…)` takes and
resolves to what it resolves to; it hands the work to [`Server.batch`](#serverbatch)
so the planned mutations share one final snapshot.

```ts
const [editor, logs] = await server.batch([
  session.plan.newWindow({ index: 3, name: "editor" }),
  session.plan.newWindow({ index: 4, name: "logs" }),
]);
```

#### `Session.format`

```ts
declare readonly format: RowWithIdentities<"session_id">
```

Raw tmux values from this snapshot, keyed by format name.

```ts
session.format.session_id;
```

### Methods

#### `Session.showOptions`

```ts
showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"session">>
```

Every option set on this session itself, not the ones it inherits.

A fresh session usually has none, so an empty map here means nothing was
set on this session — not that the option has no value. `showResolvedOptions`
answers what actually governs it.

```ts
const options = await session.showOptions();
options.get("status");
```

#### `Session.showResolvedOptions`

```ts
showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"session">>
```

The option values that govern this session, own and inherited together.

`showOptions` reports only what was set here, which for a fresh session is
often nothing. This resolves what it inherits as well, so an option has an
answer wherever it was actually set.

```ts
(await session.showResolvedOptions()).get("history-limit");
```

#### `Session.setOption`

```ts
setOption(
  name: TmuxOptionInput<"session">,
  value: string,
  options?: SetOptionOptions,
): Promise<void>
```

Set an option on this session.

```ts
await session.setOption("status", "off");
```

#### `Session.unsetOption`

```ts
unsetOption(name: TmuxOptionInput<"session">): Promise<void>
```

Remove an option from this session.

```ts
await session.unsetOption("status");
```

#### `Session.showHooks`

```ts
showHooks(): Promise<ReadonlyMap<HookName<"session">, readonly string[]>>
```

Every hook this session reports.

A hook is an array of commands, keyed by the name `setHook` takes, so
what was set reads back under the name it was set with. tmux prints each
element as `name[0]`, which composes with neither of the writers.

```ts
const hooks = await session.showHooks();
hooks.get("window-linked")?.[0];
```

#### `Session.setHook`

```ts
setHook(
  name: HookBindingName<"session">,
  command: string,
  options?: SetHookOptions,
): Promise<void>
```

Bind a tmux command to a hook on this session.

A hook holds a list of commands. Without `append` this writes the whole
list, so it replaces whatever the hook already ran.

```ts
await session.setHook("window-linked", "display-message 'linked'");
await session.setHook("window-linked", "display-message 'twice'", {
  append: true,
});
```

#### `Session.unsetHook`

```ts
unsetHook(name: HookBindingName<"session">): Promise<void>
```

Remove a hook from this session.

```ts
await session.unsetHook("window-linked");
```

#### `Session.showEnvironment`

```ts
showEnvironment(): Promise<ReadonlyMap<string, EnvironmentValue>>
```

Every variable in this session's environment.

A `null` value is tmux's `-NAME`: present, and marked for removal from any
process tmux starts.

```ts
const environment = await session.showEnvironment();
environment.get("EDITOR");
```

#### `Session.getEnvironment`

```ts
getEnvironment(name: string): Promise<EnvironmentValue | undefined>
```

One variable from this session's environment, or `undefined` when tmux carries no entry.

```ts
await session.getEnvironment("EDITOR"); // "vim", null, or undefined
```

#### `Session.setEnvironment`

```ts
setEnvironment(
  name: string,
  value: string,
  options?: SetEnvironmentOptions,
): Promise<void>
```

Set a variable in this session's environment.

```ts
await session.setEnvironment("EDITOR", "vim");
```

#### `Session.unsetEnvironment`

```ts
unsetEnvironment(name: string): Promise<void>
```

Drop a variable from this session's environment entirely.

```ts
await session.unsetEnvironment("EDITOR");
```

#### `Session.removeEnvironment`

```ts
removeEnvironment(name: string): Promise<void>
```

Mark a variable in this session's environment for removal from the environment of processes
tmux starts, leaving the entry in place.

```ts
await session.removeEnvironment("EDITOR");
```

#### `Session.newWindow`

```ts
newWindow(options?: NewWindowOptions): Promise<Window>
```

Create a window in this session and resolve it as a handle.

The handle costs a snapshot of the whole server, not of this session: a
window made here is linked into every session grouped with it, and the
handle reports those links. When the id is enough,
`server.pipeline([session.plan.newWindow().argv])` returns it for one
command, whatever the server's size.

`index` selects an exact slot. An occupied slot fails without replacing
its window; omitting `index` leaves placement to tmux.

@throws TypeError when `index` is outside 0 through 2147483647, is not an
integer, or is combined with `direction`.

```ts
const created = await session.newWindow({ index: 3, name: "editor" });
created.name; // "editor"
created.index; // 3
```

#### `Session.kill`

```ts
kill(): Promise<void>
```

Destroy this session.

```ts
await session.kill();
```

#### `Session.refreshed`

```ts
refreshed(options: SnapshotOptions = {}): Promise<Session>
```

This session, read again at a new instant.

The receiver keeps the instant it was read at; the answer is a new handle
on a new snapshot. Pass `signal` to cancel the read.

```ts
const later = await session.refreshed();
later.windows.count();
```

#### `Session.rename`

```ts
rename(name: string): Promise<void>
```

Give this session a literal name. A `#` stays part of the name.

Refuses a name the supported servers would not store identically.

```ts
await session.rename("renamed");
```

#### `Session.selectWindow`

```ts
selectWindow(target: Window | WindowTarget): Promise<void>
```

Select the last, next, or previous window, or one named by target.

Given a window handle, the selection is guarded: it is refused with a
`LibTmuxError` when that window no longer holds the placement the handle
names. Given an index string such as `"3"` there is no window to compare,
so it selects whatever holds that index and is not guarded.

```ts
await session.selectWindow("next");
```

#### `Session.fromEnv`

```ts
static async fromEnv(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): Promise<Session>
```

Resolve the session this process is running inside.

The pane is authoritative: `$TMUX`'s exported session id goes stale when a
pane is moved, so the session is looked up through `$TMUX_PANE` instead.

```ts
const current = await Session.fromEnv();
current.name;
```

#### `Session.detach`

```ts
detach(): Promise<void>
```

Detach every client attached to this session.

```ts
await session.detach();
```

#### `Session.cmd`

```ts
cmd(
  command: string,
  args: readonly string[] = [],
  options?: CmdOptions,
): Promise<readonly string[]>
```

Run a tmux command this package does not model, addressed at this session.

The first argument is the tmux command name and nothing else — this does
not parse a command line, so arguments go in the array:

The session's id is sent as the target; pass `target` to address something
else, or `null` for a command that takes none.

```ts
await session.cmd("rename-session", ["--", "renamed"]);
```

#### `Session.sameTmuxIdAs`

```ts
sameTmuxIdAs(other: Session): boolean
```

Whether `other` carries the same `$n`, wherever it came from.

Sessions on unrelated servers routinely share an id; this says so, and
`equals` says they are still different sessions.

```ts
session.sameTmuxIdAs(await session.refreshed()); // true
```

### Session fields

These values come from the same snapshot. The last column gives the
first supported tmux version with the field.

| Read | tmux format | Value | From |
| --- | --- | --- | --- |
| `session.activeWindowIndex` | `#{active_window_index}` | `SafeInteger` or `null` | 3.3a |
| `session.active` | `#{session_active}` | `boolean` or `null` | 3.6 |
| `session.activityFlag` | `#{session_activity_flag}` | `boolean` or `null` | 3.6 |
| `session.activity` | `#{session_activity}` | `Date` or `null` | 3.3a |
| `session.alert` | `#{session_alert}` | `string` or `null` | 3.6 |
| `session.alerts` | `#{session_alerts}` | `string` or `null` | 3.3a |
| `session.attachedList` | `#{session_attached_list}` | `string` or `null` | 3.3a |
| `session.attached` | `#{session_attached}` | `SafeInteger` or `null` | 3.3a |
| `session.bellFlag` | `#{session_bell_flag}` | `boolean` or `null` | 3.6 |
| `session.configFiles` | `#{config_files}` | `string` or `null` | 3.3a |
| `session.created` | `#{session_created}` | `Date` or `null` | 3.3a |
| `session.groupAttachedList` | `#{session_group_attached_list}` | `string` or `null` | 3.3a |
| `session.groupAttached` | `#{session_group_attached}` | `SafeInteger` or `null` | 3.3a |
| `session.groupList` | `#{session_group_list}` | `string` or `null` | 3.3a |
| `session.groupManyAttached` | `#{session_group_many_attached}` | `boolean` or `null` | 3.3a |
| `session.groupSize` | `#{session_group_size}` | `SafeInteger` or `null` | 3.3a |
| `session.group` | `#{session_group}` | `string` or `null` | 3.3a |
| `session.grouped` | `#{session_grouped}` | `boolean` or `null` | 3.3a |
| `session.id` | `#{session_id}` | `SessionId` | 3.3a |
| `session.lastAttached` | `#{session_last_attached}` | `Date` or `null` | 3.3a |
| `session.lastWindowIndex` | `#{last_window_index}` | `SafeInteger` or `null` | 3.3a |
| `session.line` | `#{line}` | `SafeInteger` or `null` | 3.3a |
| `session.manyAttached` | `#{session_many_attached}` | `boolean` or `null` | 3.3a |
| `session.marked` | `#{session_marked}` | `boolean` or `null` | 3.3a |
| `session.name` | `#{session_name}` | `string` or `null` | 3.3a |
| `session.nextSessionId` | `#{next_session_id}` | `SessionId` or `null` | 3.3a |
| `session.path` | `#{session_path}` | `string` or `null` | 3.3a |
| `session.pid` | `#{pid}` | `SafeInteger` or `null` | 3.3a |
| `session.sessionFormat` | `#{session_format}` | `boolean` or `null` | 3.3a |
| `session.sessionWindows` | `#{session_windows}` | `SafeInteger` or `null` | 3.3a |
| `session.silenceFlag` | `#{session_silence_flag}` | `boolean` or `null` | 3.6 |
| `session.socketPath` | `#{socket_path}` | `string` or `null` | 3.3a |
| `session.stack` | `#{session_stack}` | `string` or `null` | 3.3a |
| `session.startTime` | `#{start_time}` | `Date` or `null` | 3.3a |
| `session.uid` | `#{uid}` | `SafeInteger` or `null` | 3.3a |
| `session.user` | `#{user}` | `string` or `null` | 3.3a |
| `session.version` | `#{version}` | `string` or `null` | 3.3a |

## Window

A window at one placement in a session.

A linked window can appear in several sessions. [`Window.session`](#windowsession)
identifies the session that supplied this handle. [`Window.linkedSessions`](#windowlinkedsessions)
lists every session that showed the window when the snapshot was taken.
All placements of the same window share its panes.

[`Window.refreshed`](#windowrefreshed) looks up this placement again. If it moved,
use [`Server.windows`](#serverwindows) to find its new location.

[Snapshot fields](#window-fields)

[`server`](#windowserver) · [`panes`](#windowpanes) · [`session`](#windowsession) · [`activePane`](#windowactivepane) · [`linkedSessions`](#windowlinkedsessions) · [`showHooks`](#windowshowhooks) · [`setHook`](#windowsethook) · [`unsetHook`](#windowunsethook) · [`showOptions`](#windowshowoptions) · [`showResolvedOptions`](#windowshowresolvedoptions) · [`setOption`](#windowsetoption) · [`unsetOption`](#windowunsetoption) · [`split`](#windowsplit) · [`plan`](#windowplan) · [`nextLayout`](#windownextlayout) · [`previousLayout`](#windowpreviouslayout) · [`rotate`](#windowrotate) · [`resize`](#windowresize) · [`respawn`](#windowrespawn) · [`unzoom`](#windowunzoom) · [`kill`](#windowkill) · [`rename`](#windowrename) · [`move`](#windowmove) · [`link`](#windowlink) · [`unlink`](#windowunlink) · [`removePlacement`](#windowremoveplacement) · [`swapWith`](#windowswapwith) · [`selectLayout`](#windowselectlayout) · [`select`](#windowselect) · [`refreshed`](#windowrefreshed) · [`cmd`](#windowcmd) · [`sameTmuxIdAs`](#windowsametmuxidas) · [`format`](#windowformat)

### Properties

#### `Window.server`

```ts
declare readonly server: Server
```

The server this handle addresses.

```ts
window.server.socketPath;
```

#### `Window.panes`

```ts
get panes(): Selection<Pane>
```

Panes of this window placement; a linked window keeps each set apart.

```ts
window.panes.count();
window.panes.at(0)?.id;
```

#### `Window.session`

```ts
get session(): Session | undefined
```

The session this placement belongs to.

```ts
window.session?.name;
```

#### `Window.activePane`

```ts
get activePane(): Pane | undefined
```

The pane tmux marks active in this window.

`pane_active` is scoped to a window, so filtering a session's panes on it
yields one per window rather than one overall. Reaching the active pane
through the window it belongs to is what makes the answer singular.

```ts
await window.activePane?.sendKeys("echo hello");
```

#### `Window.linkedSessions`

```ts
get linkedSessions(): Selection<Session>
```

Every session this window is linked into.

```ts
window.linkedSessions.map((entry) => entry.name);
```

#### `Window.plan`

```ts
get plan(): WindowPlans
```

The same mutations, described instead of run.

Takes what the direct calls take and resolves to what they resolve to,
for [`Server.batch`](#serverbatch) to share one final snapshot.

```ts
const [created] = await server.batch([window.plan.split({})]);
created.id;
```

#### `Window.format`

```ts
declare readonly format: RowWithIdentities<
  "session_id" | "window_id" | "window_index"
>
```

Raw tmux values from this snapshot, keyed by format name.

```ts
window.format.session_id;
```

### Methods

#### `Window.showHooks`

```ts
showHooks(): Promise<ReadonlyMap<HookName<"window">, readonly string[]>>
```

Read hooks set on this window itself.

```ts
const hooks = await window.showHooks();
hooks.get("window-renamed")?.[0];
```

#### `Window.setHook`

```ts
setHook(
  name: HookBindingName<"window">,
  command: string,
  options?: SetHookOptions,
): Promise<void>
```

Bind a tmux command to a window-scoped hook.

```ts
await window.setHook("window-renamed", "display-message 'renamed'");
```

#### `Window.unsetHook`

```ts
unsetHook(name: HookBindingName<"window">): Promise<void>
```

Remove every command bound to a window-scoped hook.

```ts
await window.unsetHook("window-renamed");
```

#### `Window.showOptions`

```ts
showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"window">>
```

Every option set on this window itself, not the ones it inherits.

A fresh window usually has none, so an empty map here means nothing was
set on this window — not that the option has no value. `showResolvedOptions`
answers what actually governs it.

```ts
const options = await window.showOptions();
options.get("automatic-rename");
```

#### `Window.showResolvedOptions`

```ts
showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"window">>
```

The option values that govern this window, own and inherited together.

`showOptions` reports only what was set here, which for a fresh window is
often nothing. This resolves what it inherits as well, so an option has an
answer wherever it was actually set.

```ts
(await window.showResolvedOptions()).get("main-pane-width");
```

#### `Window.setOption`

```ts
setOption(
  name: TmuxOptionInput<"window">,
  value: string,
  options?: SetOptionOptions,
): Promise<void>
```

Set an option on this window.

```ts
await window.setOption("automatic-rename", "off");
```

#### `Window.unsetOption`

```ts
unsetOption(name: TmuxOptionInput<"window">): Promise<void>
```

Remove an option from this window.

```ts
await window.unsetOption("automatic-rename");
```

#### `Window.split`

```ts
split(options?: SplitOptions): Promise<Pane>
```

Split this window and resolve the created pane.

@throws TypeError when `options` combines `direction` with `vertical`.

```ts
import { PaneDirection } from "libtmux";
const created = await window.split({ direction: PaneDirection.Below });
created.id;
```

#### `Window.nextLayout`

```ts
nextLayout(): Promise<void>
```

Apply this window's next layout preset.

tmux cycles a fixed list — even-horizontal, even-vertical, main-horizontal,
main-vertical, tiled — rearranging the panes already there.

```ts
await window.nextLayout();
```

#### `Window.previousLayout`

```ts
previousLayout(): Promise<void>
```

Apply this window's previous layout preset.

```ts
await window.previousLayout();
```

#### `Window.rotate`

```ts
rotate(direction: "forward" | "backward" = "forward"): Promise<void>
```

Rotate the panes within this window.

The layout stays put and the panes move through it, so this reorders what
occupies each position rather than trading two panes.

```ts
await window.rotate("forward");
```

#### `Window.resize`

```ts
resize(options: ResizeWindowOptions): Promise<void>
```

Resize this window, by a direction, to a size, or to what its clients allow.

tmux sets the window's local `window-size` to `manual`. Call
`window.unsetOption("window-size")` to resume its inherited sizing policy.

```ts
await window.resize({ height: 30, width: 100 });
```

#### `Window.respawn`

```ts
respawn(command?: string, options?: RespawnOptions): Promise<void>
```

Restart the command running in this window's active pane.

tmux refuses a window that is still running something unless `kill` says
to replace it.

```ts
await window.respawn("sh", { kill: true });
```

#### `Window.unzoom`

```ts
unzoom(options?: CommandOptions): Promise<void>
```

Restore this window's layout, whichever of its panes was zoomed.

Idempotent and one tmux command, for the reason [`Pane.zoom`](#panezoom) gives.
Zooming is reached from the pane that should fill the window; unzooming
has no such choice to make, so it is here as well.

```ts
await window.unzoom();
```

#### `Window.kill`

```ts
kill(): Promise<void>
```

Destroy this window, unlinking it from every session it is in.

```ts
await window.kill();
```

#### `Window.rename`

```ts
rename(name: string, options?: CommandOptions): Promise<void>
```

Give this window a literal name. A `#` stays part of the name.

Refuses a name the supported servers would not store identically.
An abort can stop the wait after tmux has renamed the window.

```ts
await window.rename("editor");
```

#### `Window.move`

```ts
move(options: MoveWindowOptions = {}): Promise<void>
```

Move this window to another session or index without selecting it.

Moves this placement. Sessions that are grouped share one window list, so
moving a window they share moves it in all of them; sessions that merely
link the same window keep their own lists, and only this one moves.

```ts
await window.move({ index: 3 });
```

#### `Window.link`

```ts
link(options: MoveWindowOptions): Promise<void>
```

Link this window into another session, giving it a second placement.

```ts
await window.link({ session: "other" });
```

#### `Window.unlink`

```ts
unlink(): Promise<void>
```

Remove this placement, leaving the window's other placements intact.

For a window linked into several sessions. A window shared because its
sessions are grouped is not linked, and tmux refuses with "window only
linked to one session" — a group member leaves by being killed, not by
unlinking.

```ts
const destination = await server.newSession({ name: "unlink-example" });
await window.link({ session: destination.id });
const placement = (await server.snapshot()).windows.one({
  id: window.id,
  session: { is: { id: destination.id } },
});
await placement.unlink();
```

#### `Window.removePlacement`

```ts
removePlacement(): Promise<void>
```

Remove this placement, destroying an unshared window but refusing a group.

```ts
await window.removePlacement();
```

#### `Window.swapWith`

```ts
swapWith(other: Window): Promise<void>
```

Exchange positions with another window.

```ts
await window.swapWith(other);
```

#### `Window.selectLayout`

```ts
selectLayout(layout: string, options?: CommandOptions): Promise<void>
```

Apply a named or custom layout.

Names accept unique abbreviations. Checksums and tree structure are checked
before dispatch; tmux remains responsible for geometry and pruning.
This API limits custom layouts to 8192 characters and 256 nested groups.

@throws TypeError when the layout name or serialized tree is invalid.

A `signal` covers both the capability check and the command.

Applying any layout while a pane is zoomed unzooms the window first —
tmux's own behavior, not this method's.

A `window_layout` saved earlier and passed back here is not guaranteed
to put every pane back where it was. The classic layout string restores
the arrangement's shape but can rotate which pane lands in which
position. A JSON layout needs tmux 3.8 and restores exactly, provided the
reader receives JSON (see [`Server.connect`](#serverconnect)).

Only a preset name, a layout string that parses here, or JSON on tmux
3.8+ is accepted: anything else is refused rather than sent, because two
ranges of tmux exit on a layout they cannot read and take every session
on the socket with them. tmux 3.3 and 3.3a die on a value with no
readable checksum, and 3.7 through 3.7d on one whose checksum is correct
and whose cells are not — so the checksum alone is not evidence, and the
layout is parsed in full before dispatch.

@throws TypeError when `layout` is ambiguous, or is neither a preset nor
a layout string this package can parse.
@throws VersionTooLowError when `layout` names a mirrored preset or JSON
layout the running tmux is too old to apply.

```ts
await window.selectLayout("even-horizontal");
```

#### `Window.select`

```ts
select(options?: CommandOptions): Promise<void>
```

Make this window active in its session.

An abort can stop waiting after tmux has selected the window.

```ts
await window.select();
```

#### `Window.refreshed`

```ts
refreshed(options: SnapshotOptions = {}): Promise<Window>
```

This window placement, read again at a new instant.

The placement is kept, not just the window: a window linked into a session
at two indexes has two placements, and this one stays the one it was.
Refusing rather than silently retargeting is why the index is part of what
is matched. Pass `signal` to cancel the read.

```ts
const later = await window.refreshed();
later.panes.count();
```

#### `Window.cmd`

```ts
cmd(
  command: string,
  args: readonly string[] = [],
  options?: CmdOptions,
): Promise<readonly string[]>
```

Run a tmux command this package does not model, addressed at this window.

The window's id is sent as the target; pass `target` to address something
else, or `null` for a command that takes none — `display-panes` takes a
client, so it wants `{ target: null }` and not this window's `@n`.

```ts
await window.cmd("rotate-window");
```

#### `Window.sameTmuxIdAs`

```ts
sameTmuxIdAs(other: Window): boolean
```

Whether `other` carries the same `@n`, wherever it came from.

```ts
window.sameTmuxIdAs(other);
```

### Window fields

These values come from the same snapshot. The last column gives the
first supported tmux version with the field.

| Read | tmux format | Value | From |
| --- | --- | --- | --- |
| `window.activeClientsList` | `#{window_active_clients_list}` | `string` or `null` | 3.3a |
| `window.activeClients` | `#{window_active_clients}` | `SafeInteger` or `null` | 3.3a |
| `window.activeSessionsList` | `#{window_active_sessions_list}` | `string` or `null` | 3.3a |
| `window.activeSessions` | `#{window_active_sessions}` | `SafeInteger` or `null` | 3.3a |
| `window.active` | `#{window_active}` | `boolean` or `null` | 3.3a |
| `window.activityFlag` | `#{window_activity_flag}` | `boolean` or `null` | 3.3a |
| `window.activity` | `#{window_activity}` | `Date` or `null` | 3.3a |
| `window.bellFlag` | `#{window_bell_flag}` | `boolean` or `null` | 3.3a |
| `window.bigger` | `#{window_bigger}` | `boolean` or `null` | 3.3a |
| `window.cellHeight` | `#{window_cell_height}` | `SafeInteger` or `null` | 3.3a |
| `window.cellWidth` | `#{window_cell_width}` | `SafeInteger` or `null` | 3.3a |
| `window.configFiles` | `#{config_files}` | `string` or `null` | 3.3a |
| `window.endFlag` | `#{window_end_flag}` | `boolean` or `null` | 3.3a |
| `window.flags` | `#{window_flags}` | `string` or `null` | 3.3a |
| `window.height` | `#{window_height}` | `SafeInteger` or `null` | 3.3a |
| `window.id` | `#{window_id}` | `WindowId` | 3.3a |
| `window.index` | `#{window_index}` | `SafeInteger` | 3.3a |
| `window.lastFlag` | `#{window_last_flag}` | `boolean` or `null` | 3.3a |
| `window.layout` | `#{window_layout}` | `string` or `null` | 3.3a |
| `window.line` | `#{line}` | `SafeInteger` or `null` | 3.3a |
| `window.linkedSessionsList` | `#{window_linked_sessions_list}` | `string` or `null` | 3.3a |
| `window.linked` | `#{window_linked}` | `boolean` or `null` | 3.3a |
| `window.markedFlag` | `#{window_marked_flag}` | `boolean` or `null` | 3.3a |
| `window.modalPane` | `#{window_modal_pane}` | `PaneId` or `null` | 3.8 |
| `window.name` | `#{window_name}` | `string` or `null` | 3.3a |
| `window.nextSessionId` | `#{next_session_id}` | `SessionId` or `null` | 3.3a |
| `window.offsetX` | `#{window_offset_x}` | `SafeInteger` or `null` | 3.3a |
| `window.offsetY` | `#{window_offset_y}` | `SafeInteger` or `null` | 3.3a |
| `window.pid` | `#{pid}` | `SafeInteger` or `null` | 3.3a |
| `window.rawFlags` | `#{window_raw_flags}` | `string` or `null` | 3.3a |
| `window.silenceFlag` | `#{window_silence_flag}` | `boolean` or `null` | 3.3a |
| `window.socketPath` | `#{socket_path}` | `string` or `null` | 3.3a |
| `window.stackIndex` | `#{window_stack_index}` | `SafeInteger` or `null` | 3.3a |
| `window.startFlag` | `#{window_start_flag}` | `boolean` or `null` | 3.3a |
| `window.startTime` | `#{start_time}` | `Date` or `null` | 3.3a |
| `window.uid` | `#{uid}` | `SafeInteger` or `null` | 3.3a |
| `window.user` | `#{user}` | `string` or `null` | 3.3a |
| `window.version` | `#{version}` | `string` or `null` | 3.3a |
| `window.visibleLayout` | `#{window_visible_layout}` | `string` or `null` | 3.3a |
| `window.width` | `#{window_width}` | `SafeInteger` or `null` | 3.3a |
| `window.windowFormat` | `#{window_format}` | `boolean` or `null` | 3.3a |
| `window.windowLinkedSessions` | `#{window_linked_sessions}` | `SafeInteger` or `null` | 3.3a |
| `window.windowPanes` | `#{window_panes}` | `SafeInteger` or `null` | 3.3a |
| `window.zoomedFlag` | `#{window_zoomed_flag}` | `boolean` or `null` | 3.3a |

## Pane

A pane in a specific window and session.

Read a pane from [`Window.panes`](#windowpanes), [`Session.activePane`](#sessionactivepane) or
[`Pane.split`](#panesplit). The fields and relations on the handle come from
one snapshot. Use [`Pane.refreshed`](#panerefreshed) for a new reading.

[`Pane.capture`](#panecapture) reads the rendered screen. [`Pane.waitForText`](#panewaitfortext)
waits for matching output. To run a command and collect its exit status,
use [`Pane.runCommand`](#paneruncommand).

[Snapshot fields](#pane-fields)

[`server`](#paneserver) · [`window`](#panewindow) · [`session`](#panesession) · [`showHooks`](#paneshowhooks) · [`setHook`](#panesethook) · [`unsetHook`](#paneunsethook) · [`showOptions`](#paneshowoptions) · [`showResolvedOptions`](#paneshowresolvedoptions) · [`setOption`](#panesetoption) · [`unsetOption`](#paneunsetoption) · [`split`](#panesplit) · [`kill`](#panekill) · [`killIfWindowUnshared`](#panekillifwindowunshared) · [`plan`](#paneplan) · [`sendKeys`](#panesendkeys) · [`capture`](#panecapture) · [`captureBounded`](#panecapturebounded) · [`waitForStable`](#panewaitforstable) · [`locateText`](#panelocatetext) · [`waitForCapture`](#panewaitforcapture) · [`watchScreen`](#panewatchscreen) · [`captureRows`](#panecapturerows) · [`captureCells`](#panecapturecells) · [`waitForExit`](#panewaitforexit) · [`runCommand`](#paneruncommand) · [`waitForCommand`](#panewaitforcommand) · [`waitForText`](#panewaitfortext) · [`clearHistory`](#paneclearhistory) · [`resize`](#paneresize) · [`zoom`](#panezoom) · [`unzoom`](#paneunzoom) · [`swapWith`](#paneswapwith) · [`select`](#paneselect) · [`setTitle`](#panesettitle) · [`pasteBuffer`](#panepastebuffer) · [`refreshed`](#panerefreshed) · [`displayMessage`](#panedisplaymessage) · [`respawn`](#panerespawn) · [`pipeTo`](#panepipeto) · [`breakOut`](#panebreakout) · [`joinTo`](#panejointo) · [`enterCopyMode`](#paneentercopymode) · [`exitCopyMode`](#paneexitcopymode) · [`displayPopup`](#panedisplaypopup) · [`displayMenu`](#panedisplaymenu) · [`chooseTree`](#panechoosetree) · [`chooseBuffer`](#panechoosebuffer) · [`findWindow`](#panefindwindow) · [`sendPrefix`](#panesendprefix) · [`customizeMode`](#panecustomizemode) · [`cmd`](#panecmd) · [`sameTmuxIdAs`](#panesametmuxidas) · [`format`](#paneformat)

### Properties

#### `Pane.server`

```ts
declare readonly server: Server
```

The server this pane belongs to.

```ts
pane.server.socketPath;
```

#### `Pane.window`

```ts
get window(): Window | undefined
```

The window placement containing this pane.

```ts
pane.window?.name;
```

#### `Pane.session`

```ts
get session(): Session | undefined
```

The session containing this pane.

```ts
pane.session?.name;
```

#### `Pane.plan`

```ts
get plan(): PanePlans
```

The same mutations, described instead of run.

Takes what the direct calls take and resolves to what they resolve to,
for [`Server.batch`](#serverbatch) to share one final snapshot.

```ts
const [created] = await server.batch([pane.plan.split({})]);
created.id;
```

#### `Pane.format`

```ts
declare readonly format: RowWithIdentities<
  "pane_id" | "session_id" | "window_id" | "window_index"
>
```

Raw tmux values from this snapshot, keyed by format name.

```ts
pane.format.pane_id;
```

### Methods

#### `Pane.showHooks`

```ts
showHooks(): Promise<ReadonlyMap<HookName<"pane">, readonly string[]>>
```

Read hooks set on this pane itself.

```ts
const hooks = await pane.showHooks();
hooks.get("pane-title-changed")?.[0];
```

#### `Pane.setHook`

```ts
setHook(
  name: HookBindingName<"pane">,
  command: string,
  options?: SetHookOptions,
): Promise<void>
```

Bind a tmux command to a pane-scoped hook.

```ts
const command = "display-message 'title changed'";
await pane.setHook("pane-title-changed", command);
```

#### `Pane.unsetHook`

```ts
unsetHook(name: HookBindingName<"pane">): Promise<void>
```

Remove every command bound to a pane-scoped hook.

```ts
await pane.unsetHook("pane-title-changed");
```

#### `Pane.showOptions`

```ts
showOptions(options?: CommandOptions): Promise<TmuxOptionMap<"pane">>
```

Every option set on this pane itself, not the ones it inherits.

A fresh pane usually has none, so an empty map here means nothing was
set on this pane — not that the option has no value. `showResolvedOptions`
answers what actually governs it.

```ts
const options = await pane.showOptions();
options.get("remain-on-exit");
```

#### `Pane.showResolvedOptions`

```ts
showResolvedOptions(options?: CommandOptions): Promise<TmuxOptionMap<"pane">>
```

The option values that govern this pane, own and inherited together.

`showOptions` reports only what was set here, which for a fresh pane is
often nothing. This resolves what it inherits as well, so an option has an
answer wherever it was actually set.

```ts
(await pane.showResolvedOptions()).get("allow-rename");
```

#### `Pane.setOption`

```ts
setOption(
  name: TmuxOptionInput<"pane">,
  value: string,
  options?: SetOptionOptions,
): Promise<void>
```

Set an option on this pane.

```ts
await pane.setOption("remain-on-exit", "on");
```

#### `Pane.unsetOption`

```ts
unsetOption(name: TmuxOptionInput<"pane">): Promise<void>
```

Remove an option from this pane.

```ts
await pane.unsetOption("remain-on-exit");
```

#### `Pane.split`

```ts
split(options?: SplitOptions): Promise<Pane>
```

Split this pane and resolve the created pane.

@throws TypeError when `options` combines `direction` with `vertical`.

```ts
import { PaneDirection } from "libtmux";
const created = await pane.split({ direction: PaneDirection.Below });
created.id;
```

#### `Pane.kill`

```ts
kill(): Promise<void>
```

Destroy this pane.

```ts
await pane.kill();
```

#### `Pane.killIfWindowUnshared`

```ts
killIfWindowUnshared(): Promise<void>
```

Destroy this pane only if its window has one placement.

```ts
await pane.killIfWindowUnshared();
```

#### `Pane.sendKeys`

```ts
sendKeys(keys: string, options?: SendKeysOptions): Promise<void>
```

Send keys to this pane, following them with Enter unless told not to.

```ts
await pane.sendKeys("echo hello");
await pane.sendKeys("C-c", { literal: false });
```

#### `Pane.capture`

```ts
capture(options?: CaptureOptions): Promise<readonly string[]>
```

Capture this pane's contents as lines.

Save as `capture.ts` and run `bun capture.ts` with tmux 3.3a or newer.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({
    name: "capture",
    shellCommand: "printf 'libtmux capture ready\\n'; cat",
  });
  const pane = session.panes.one();
  await pane.waitForText("libtmux capture ready", { timeoutMs: 5_000 });
  const lines = await pane.capture();
  console.log(lines[0]);
  // libtmux capture ready
});
```

#### `Pane.captureBounded`

```ts
captureBounded(options: BoundedCaptureOptions): Promise<BoundedGridCapture>
```

Read the tail of a pane grid range within native row and UTF-8 byte limits.

The byte budget reserves space for the widest possible contents of each
row. If one row cannot fit at the current dimensions, the result is
empty. tmux checks the pane dimensions before it reads the grid. One
resize can be retried against the same daemon within the original deadline.

@throws RangeError for invalid row or byte limits or native row offsets.

```ts
const limits = { byteLimit: 64_000, lineLimit: 12 };
const { lines } = await pane.captureBounded(limits);
```

#### `Pane.waitForStable`

```ts
waitForStable(options: PaneStabilityOptions): Promise<PaneStability>
```

Wait for sampled visible text to agree for a chosen interval.

Select whether geometry must also agree. A change of pane process or a
detected observation gap restarts the interval. A local control client
wakes reads early on output when available. This samples the visible
screen and leaves the pane running.

@throws WaitTimeoutError when the samples did not agree for the required
interval before the deadline.
@throws TmuxTransportError of kind `cancelled` when the signal aborts.

```ts
const stable = await pane.waitForStable({
  metric: "visible-text",
  stableForMs: 100,
  timeoutMs: 2_000,
});
stable.observation.lines;
```

#### `Pane.locateText`

```ts
locateText(
  literal: string,
  options?: LocateTextOptions,
): Promise<TextLocatorResult>
```

Locate a literal in one retained capture, including overlapping matches.

Offsets count UTF-16 code units in capture lines joined with LF, without
normalization. Line indices refer to those returned lines, including when
joinWrapped changes their shape. A retained result never follows redraws.

@throws TypeError for an empty literal or invalid positive integer limits.
@throws RangeError when the literal or captured text exceeds maxTextCodeUnits.

```ts
const located = await pane.locateText("ready");
if (located.status === "unique") located.match.startUtf16;
```

#### `Pane.waitForCapture`

```ts
waitForCapture(
  predicate: PaneCapturePredicate,
  options?: PaneCaptureWaitOptions,
): Promise<PaneCaptureObservation>
```

Resolve with a capture whose lines satisfy a literal presence or absence check.

The first read starts immediately. Later reads use the same capture policy
and wait at least `pollIntervalMs` between samples. Presence and absence
describe the returned sample. A repaint between captures can go unseen.

@throws TypeError for an empty or ambiguous predicate or invalid timing.
@throws PaneCaptureWaitError when sampling fails, is cancelled, or reaches
the deadline. Its cause holds the original error and `lastObservation`
holds the last successful capture, if one arrived.

```ts
await pane.sendKeys("printf 'region %s\\n' east");
const observed = await pane.waitForCapture(
  { present: "region east" },
  { timeoutMs: 5_000 },
);
observed.lines;
```

#### `Pane.watchScreen`

```ts
watchScreen(options?: WatchPaneScreenOptions): PaneScreenStream
```

Observe changes in this pane's visible screen.

Every frame contains the full visible text. A stream reads while a
consumer waits for its next frame. Resize, process replacement and
recovery after a transport gap begin a new epoch. The daemon identity
stays bound to the pane this handle represents.

Close the stream or leave its iteration to cancel a pending read.
Captures can omit changes that occurred between samples. Layout and
process state can also change between the metadata reads that surround
a capture.

@throws ObjectNotFoundError if the pane is removed.
@throws TmuxServerRestartedError if a different daemon takes the socket.

```ts
await using screens = pane.watchScreen();
const first = await screens.next();
if (!first.done) console.log(first.value.lines.join("\n"));
```

#### `Pane.captureRows`

```ts
captureRows(options?: CaptureRowsOptions): Promise<readonly CapturedRow[]>
```

Read physical display rows with the times tmux moved them into scrollback.

Rows without a recorded time have `historyEnteredAt` set to `null`.
Wrapped segments and blank rows are retained as separate entries. A
program may have printed the text before it entered scrollback.

Requires tmux 3.8 or newer.

@throws VersionTooLowError when the daemon predates tmux 3.8.
@throws TmuxCommandError when tmux refuses the capture, including a
missing saved screen.

@example

```ts
if (await server.versionAtLeast("3.8")) {
  const rows = await pane.captureRows({ start: -100 });
  const history = rows.filter((row) => row.historyEnteredAt !== null);
  console.log(history.map((row) => row.text));
}
```

#### `Pane.captureCells`

```ts
captureCells(options?: CaptureCellsOptions): Promise<PaneCellCapture>
```

Read the cells of the active tmux grid in terminal columns.

Available with the built-in command engine and the diagnostic export
in tmux 3.8 and 3.8a. A full-screen program's visible alternate grid
is sampled while it is active. History counts against `maxCells`.

@throws UnsupportedCellCaptureError for another release, a custom engine,
or an unrecognized export.
@throws RangeError when tmux's export exceeds the cell or parser byte limit.
@throws TmuxTransportError for an abort after fetch (`delivery: "replied"`).

```ts
const release = (await server.version()).raw;
if (release === "3.8" || release === "3.8a") {
  const grid = await pane.captureCells();
  grid.rows[0]?.[0]?.glyph;
}
```

#### `Pane.waitForExit`

```ts
waitForExit(options?: ProgramWaitOptions): Promise<ProgramExit>
```

Resolve with how this pane's program ended, whoever started it.

At once for a pane already dead under `remain-on-exit`; otherwise when
tmux reports the exit, with the status a closing pane takes with it.
A signal that ended the pane's process shows as `signalCode` with `exitCode`
null.
Giving up leaves the program running: a timeout throws
`WaitTimeoutError` and an abort throws `TmuxTransportError` of
kind `cancelled`; with neither it waits as long as the program runs. A
pane killed from outside, which fires no event, raises
`ObjectNotFoundError` within about two seconds of the kill. A read every
second notices the pane gone, and the wait gives the event a closing pane
fires up to a second to arrive.

Requires tmux 3.8 or newer.

```ts
const build = await window.split({ shellCommand: "sleep 1; exit 3" });
const exit = await build.waitForExit({ timeoutMs: 10_000 });
exit.exitCode; // 3
```

#### `Pane.runCommand`

```ts
runCommand(
  command: string,
  options?: ShellCommandOptions,
): Promise<ShellCommandResult>
```

Run one framed command in this pane's existing interactive shell.

Supports POSIX shells (`sh`, `bash`, `dash`, `zsh`, `ksh`, `mksh`, `ash`)
and `fish`. The command inherits the shell's directory, variables and
functions. It runs isolated from the interactive shell, so changes leave the
pane's shell where it was. An exit status requires the command's own frame.
A shell's OSC 133 completion is additional evidence while the observation
is open.

Read `outcome` and `outputComplete` before using the bounded output.
Another writer can change shell state or print between the markers.
`foreignOutputSuspected` reports foreign framing when visible. A timeout
or cancellation stops waiting. The shell can still execute input that
tmux already accepted. Check `delivery` before sending another command.

@throws TypeError for an invalid command or deadline.
@throws LibTmuxError for an unsupported shell or synchronized pane.
@throws TmuxServerRestartedError if the handle's daemon has changed.
@throws TmuxCommandError if tmux refuses the dispatch.

```ts
const session = await server.newSession({ shellCommand: "exec sh -i" });
const result = await session.activePane?.runCommand("printf 'hello'");
result?.output; // "hello"
```

#### `Pane.waitForCommand`

```ts
waitForCommand(options?: CommandWaitOptions): Promise<number>
```

Resolve with the exit status of the next command this pane's shell
finishes.

Needs a shell that marks each command's end with OSC 133 (`ESC ] 133 ; D ;
status`) from its prompt; tmux turns the mark into a
`pane-command-finished` event. `send` types a command line once the wait
is listening, so a command that ends at once is not missed. A shell's
first prompt marks an end too, before any command ran, so a wait armed
while the shell starts can resolve with 0. A shell without the marks never
resolves this: give it a `timeoutMs`, whose `WaitTimeoutError` names
the marks as the likely cause. A pane whose program has exited
rejects with `LibTmuxError`. The mark carries a status alone; what
the command printed is on the pane, for [`Pane.capture`](#panecapture).

Requires tmux 3.8 or newer.

```ts
const status = await pane.waitForCommand({
  send: "make test",
  timeoutMs: 600_000,
});
status; // 0 when the tests passed
```

#### `Pane.waitForText`

```ts
waitForText(
  pattern: string | RegExp,
  options?: ProgramWaitOptions,
): Promise<string>
```

Resolve with the first line of this pane's screen that `pattern` matches:
a substring, or a regular expression tested against each line. A line the
pane's width wrapped is one line here, matched and returned whole, so the
result can be wider than the pane.

The screen is read at once. From tmux 3.8, output wakes another read at
most every 50 ms, with a read once a second on a quiet pane. Earlier
supported releases poll every 100 ms. Use it to wait for a prompt or a
full-screen program's first screen before typing into it. The deadline
covers setup and each read. A timeout throws
`WaitTimeoutError` and an abort throws `TmuxTransportError`
of kind `cancelled`. A pane whose program has exited without the text
rejects with `LibTmuxError`, and a pane that is gone, or goes during
the wait, with `ObjectNotFoundError`.

```ts
const worker = await server.newSession({
  shellCommand: "echo ready; exec cat",
});
try {
  const pane = worker.activePane;
  if (pane === undefined) throw new Error("The worker has no active pane");
  const matched = await pane.waitForText("ready", { timeoutMs: 10_000 });
  console.log(matched); // ready
} finally {
  await worker.kill();
}
```

#### `Pane.clearHistory`

```ts
clearHistory(): Promise<void>
```

Discard this pane's scrollback history.

```ts
await pane.clearHistory();
```

#### `Pane.resize`

```ts
resize(options: ResizeOptions): Promise<void>
```

Resize this pane; tmux ignores a dimension its layout cannot honour.

Unzooms the window first, so a resize on a zoomed window restores the
layout as well as applying the size.

```ts
await pane.resize({ height: 20 });
```

#### `Pane.zoom`

```ts
zoom(options?: CommandOptions): Promise<void>
```

Make this pane fill its window, whatever it was doing before.

Idempotent, and one tmux command: tmux offers only a toggle, so this asks
tmux to evaluate `#{window_zoomed_flag}` and toggle in the same
invocation rather than reading the flag here and racing the answer.
`window.zoomedFlag` reports the state a snapshot saw.

```ts
await pane.zoom();
```

#### `Pane.unzoom`

```ts
unzoom(options?: CommandOptions): Promise<void>
```

Restore this pane's window to its layout, whatever it was doing before.

Idempotent in the same way [`Pane.zoom`](#panezoom) is, and unzooms the window
even when a different pane in it is the zoomed one.

```ts
await pane.unzoom();
```

#### `Pane.swapWith`

```ts
swapWith(other: Pane): Promise<void>
```

Exchange positions with another pane.

```ts
await pane.swapWith(otherPane);
```

#### `Pane.select`

```ts
select(options?: CommandOptions): Promise<void>
```

Make this pane active in its window.

An abort can stop waiting after tmux has selected the pane.

```ts
await pane.select();
```

#### `Pane.setTitle`

```ts
setTitle(title: string): Promise<void>
```

Set this pane's title as literal text. A `#` stays part of the title.

The title is what `#{pane_title}` reports and what a `pane-border-format`
draws; a program running in the pane can also set it through the terminal,
so it is not solely the caller's to own.

```ts
await pane.setTitle("build");
```

#### `Pane.pasteBuffer`

```ts
pasteBuffer(name: string, options: PasteBufferOptions = {}): Promise<void>
```

Paste a named buffer into this pane.

By default the program receives ordinary input. With `bracketed: true`,
tmux surrounds the text with paste delimiters if the program has enabled
bracketed paste. Otherwise, the program receives ordinary input. Both
modes use tmux's default newline conversion to carriage returns.
[`Server.loadBuffer`](#serverloadbuffer) fills the buffer beforehand.

The promise resolves when tmux has queued the input for the pane.

@throws `TmuxCommandError` if tmux cannot find the buffer or pane.
@throws `TmuxTransportError` if the paste is cancelled or the transport fails.

```ts
await server.setBuffer("greeting", "# first line\n# second line\n");
await pane.pasteBuffer("greeting", { bracketed: true });
```

#### `Pane.refreshed`

```ts
refreshed(): Promise<Pane>
```

This pane, read again at a new instant.

```ts
const later = await pane.refreshed();
later.currentCommand;
```

#### `Pane.displayMessage`

```ts
displayMessage(message: string): Promise<readonly string[]>
```

Expand a tmux format string against this pane.

```ts
const shown = await pane.displayMessage("#{pane_index}");
shown[0];
```

#### `Pane.respawn`

```ts
respawn(command?: string, options?: RespawnOptions): Promise<void>
```

Restart this pane's command in place.

```ts
await pane.respawn("htop", { kill: true });
```

#### `Pane.pipeTo`

```ts
pipeTo(command?: string, options?: { readonly toggle?: boolean }): Promise<void>
```

Send everything this pane writes to a shell command as well as its screen.

A pane keeps `history-limit` lines and a stream reader keeps a bounded
buffer, so output larger than either is gone before anything asks for it.
The command runs for as long as the pipe is open, which is how a long
build is captured whole. Pass no command to stop one.

```ts
await pane.pipeTo("cat >> /tmp/build.log");
```

#### `Pane.breakOut`

```ts
breakOut(windowName?: string): Promise<void>
```

Move this pane out into a window of its own, in the session it is in.

The new window's name is literal.

tmux places a break with no destination in whichever session is current,
which is the attached one rather than this pane's.

On tmux 3.7 exactly, a break with no name crashes the server, so a
`breakOut()` without a `windowName` is refused there before anything is sent.

```ts
await pane.breakOut("extracted");
```

#### `Pane.joinTo`

```ts
joinTo(target: Pane | Window | string, options?: JoinOptions): Promise<void>
```

Move this pane into another window as a split.

```ts
import { PaneDirection } from "libtmux";
const destination = await session.newWindow({ name: "review" });
await pane.joinTo(destination, { direction: PaneDirection.Below });
```

#### `Pane.enterCopyMode`

```ts
enterCopyMode(): Promise<void>
```

Enter this pane's copy mode.

```ts
await pane.enterCopyMode();
```

#### `Pane.exitCopyMode`

```ts
exitCopyMode(): Promise<void>
```

Leave this pane's copy mode.

```ts
await pane.exitCopyMode();
```

#### `Pane.displayPopup`

```ts
displayPopup(command?: string, options?: PopupOptions): Promise<void>
```

Open a popup over the client showing this pane.

```ts
await pane.displayPopup("htop", { width: "80%" });
```

#### `Pane.displayMenu`

```ts
displayMenu(title: string, items: readonly MenuItem[]): Promise<void>
```

Show a menu over the client showing this pane.

```ts
await pane.displayMenu("Actions", [
  { command: "kill-pane", key: "k", name: "Kill" },
]);
```

#### `Pane.chooseTree`

```ts
chooseTree(options?: ChooseTreeOptions): Promise<void>
```

Open the interactive session and window chooser in this pane.

The promise resolves once the chooser is on screen, not once someone
has chosen: tmux answers this command as soon as it opens the mode.
Bind a tmux command to the selection to act on what was picked.

tmux needs a client attached to the session to draw this. With none, it
does nothing and reports success, so a headless run is told it worked.

```ts
await pane.chooseTree({ sessionsOnly: true });
```

#### `Pane.chooseBuffer`

```ts
chooseBuffer(): Promise<void>
```

Open the interactive buffer chooser in this pane.

The promise resolves once the chooser is on screen, not once someone
has chosen: tmux answers this command as soon as it opens the mode.
Bind a tmux command to the selection to act on what was picked.

tmux needs a client attached to the session to draw this. With none, it
does nothing and reports success, so a headless run is told it worked.

```ts
await pane.chooseBuffer();
```

#### `Pane.findWindow`

```ts
findWindow(pattern: string): Promise<void>
```

Search windows interactively from this pane.

The promise resolves once the mode is on screen, not once someone has
chosen: tmux answers this command as soon as it opens the mode. Bind a
tmux command to the selection to act on what was picked.

tmux needs a client attached to the session to draw this. With none, it
does nothing and reports success, so a headless run is told it worked.

```ts
await pane.findWindow("editor");
```

#### `Pane.sendPrefix`

```ts
sendPrefix(): Promise<void>
```

Send the configured prefix key to this pane.

tmux needs a client attached to the session to draw this. With none, it
does nothing and reports success, so a headless run is told it worked.

```ts
await pane.sendPrefix();
```

#### `Pane.customizeMode`

```ts
customizeMode(): Promise<void>
```

Open tmux's interactive option editor in this pane.

The promise resolves once the mode is on screen, not once someone has
chosen: tmux answers this command as soon as it opens the mode. Bind a
tmux command to the selection to act on what was picked.

tmux needs a client attached to the session to draw this. With none, it
does nothing and reports success, so a headless run is told it worked.

```ts
await pane.customizeMode();
```

#### `Pane.cmd`

```ts
cmd(
  command: string,
  args: readonly string[] = [],
  options?: CmdOptions,
): Promise<readonly string[]>
```

Run a tmux command this package does not model, addressed at this pane.

The pane's id is sent as the target; pass `target` to address something
else, or `null` for a command that takes none.

```ts
await pane.cmd("clock-mode");
```

#### `Pane.sameTmuxIdAs`

```ts
sameTmuxIdAs(other: Pane): boolean
```

Whether `other` carries the same `%n`, wherever it came from.

```ts
pane.sameTmuxIdAs(await pane.refreshed()); // true
```

### Pane fields

These values come from the same snapshot. The last column gives the
first supported tmux version with the field.

| Read | tmux format | Value | From |
| --- | --- | --- | --- |
| `pane.active` | `#{pane_active}` | `boolean` or `null` | 3.3a |
| `pane.alternateOn` | `#{alternate_on}` | `boolean` or `null` | 3.3a |
| `pane.alternateSavedX` | `#{alternate_saved_x}` | `SafeInteger` or `null` | 3.3a |
| `pane.alternateSavedY` | `#{alternate_saved_y}` | `SafeInteger` or `null` | 3.3a |
| `pane.atBottom` | `#{pane_at_bottom}` | `boolean` or `null` | 3.3a |
| `pane.atLeft` | `#{pane_at_left}` | `boolean` or `null` | 3.3a |
| `pane.atRight` | `#{pane_at_right}` | `boolean` or `null` | 3.3a |
| `pane.atTop` | `#{pane_at_top}` | `boolean` or `null` | 3.3a |
| `pane.bg` | `#{pane_bg}` | `string` or `null` | 3.3a |
| `pane.bottom` | `#{pane_bottom}` | `SafeInteger` or `null` | 3.3a |
| `pane.bracketPasteFlag` | `#{bracket_paste_flag}` | `boolean` or `null` | 3.7 |
| `pane.configFiles` | `#{config_files}` | `string` or `null` | 3.3a |
| `pane.currentCommand` | `#{pane_current_command}` | `string` or `null` | 3.3a |
| `pane.currentPath` | `#{pane_current_path}` | `string` or `null` | 3.3a |
| `pane.cursorBlinking` | `#{cursor_blinking}` | `boolean` or `null` | 3.6 |
| `pane.cursorCharacter` | `#{cursor_character}` | `string` or `null` | 3.3a |
| `pane.cursorColour` | `#{cursor_colour}` | `string` or `null` | 3.6 |
| `pane.cursorFlag` | `#{cursor_flag}` | `boolean` or `null` | 3.3a |
| `pane.cursorShape` | `#{cursor_shape}` | `string` or `null` | 3.6 |
| `pane.cursorVeryVisible` | `#{cursor_very_visible}` | `boolean` or `null` | 3.6 |
| `pane.cursorX` | `#{cursor_x}` | `SafeInteger` or `null` | 3.3a |
| `pane.cursorY` | `#{cursor_y}` | `SafeInteger` or `null` | 3.3a |
| `pane.deadSignal` | `#{pane_dead_signal}` | `string` or `null` | 3.3a |
| `pane.deadStatus` | `#{pane_dead_status}` | `SafeInteger` or `null` | 3.3a |
| `pane.deadTime` | `#{pane_dead_time}` | `Date` or `null` | 3.3a |
| `pane.dead` | `#{pane_dead}` | `boolean` or `null` | 3.3a |
| `pane.fg` | `#{pane_fg}` | `string` or `null` | 3.3a |
| `pane.flags` | `#{pane_flags}` | `string` or `null` | 3.7 |
| `pane.floatingFlag` | `#{pane_floating_flag}` | `boolean` or `null` | 3.7 |
| `pane.height` | `#{pane_height}` | `SafeInteger` or `null` | 3.3a |
| `pane.historyAdded` | `#{history_added}` | `SafeInteger` or `null` | 3.8 |
| `pane.historyAllBytes` | `#{history_all_bytes}` | `string` or `null` | 3.3a |
| `pane.historyBytes` | `#{history_bytes}` | `SafeInteger` or `null` | 3.3a |
| `pane.historyCollected` | `#{history_collected}` | `SafeInteger` or `null` | 3.8 |
| `pane.historyGeneration` | `#{history_generation}` | `SafeInteger` or `null` | 3.8 |
| `pane.historyLimit` | `#{history_limit}` | `SafeInteger` or `null` | 3.3a |
| `pane.historySize` | `#{history_size}` | `SafeInteger` or `null` | 3.3a |
| `pane.id` | `#{pane_id}` | `PaneId` | 3.3a |
| `pane.inMode` | `#{pane_in_mode}` | `SafeInteger` or `null` | 3.3a |
| `pane.index` | `#{pane_index}` | `SafeInteger` or `null` | 3.3a |
| `pane.inputOff` | `#{pane_input_off}` | `boolean` or `null` | 3.3a |
| `pane.insertFlag` | `#{insert_flag}` | `boolean` or `null` | 3.3a |
| `pane.keyMode` | `#{pane_key_mode}` | `string` or `null` | 3.5 |
| `pane.keypadCursorFlag` | `#{keypad_cursor_flag}` | `boolean` or `null` | 3.3a |
| `pane.keypadFlag` | `#{keypad_flag}` | `boolean` or `null` | 3.3a |
| `pane.lastOutputTime` | `#{pane_last_output_time}` | `Date` or `null` | 3.8 |
| `pane.last` | `#{pane_last}` | `boolean` or `null` | 3.3a |
| `pane.left` | `#{pane_left}` | `SafeInteger` or `null` | 3.3a |
| `pane.line` | `#{line}` | `SafeInteger` or `null` | 3.3a |
| `pane.markedSet` | `#{pane_marked_set}` | `boolean` or `null` | 3.3a |
| `pane.marked` | `#{pane_marked}` | `boolean` or `null` | 3.3a |
| `pane.modalFlag` | `#{pane_modal_flag}` | `boolean` or `null` | 3.8 |
| `pane.mode` | `#{pane_mode}` | `string` or `null` | 3.3a |
| `pane.mouseAllFlag` | `#{mouse_all_flag}` | `boolean` or `null` | 3.3a |
| `pane.mouseAnyFlag` | `#{mouse_any_flag}` | `boolean` or `null` | 3.3a |
| `pane.mouseButtonFlag` | `#{mouse_button_flag}` | `boolean` or `null` | 3.3a |
| `pane.mouseSgrFlag` | `#{mouse_sgr_flag}` | `boolean` or `null` | 3.3a |
| `pane.mouseStandardFlag` | `#{mouse_standard_flag}` | `boolean` or `null` | 3.3a |
| `pane.nextSessionId` | `#{next_session_id}` | `SessionId` or `null` | 3.3a |
| `pane.originFlag` | `#{origin_flag}` | `boolean` or `null` | 3.3a |
| `pane.outputGeneration` | `#{pane_output_generation}` | `bigint` or `null` | 3.8 |
| `pane.paneFormat` | `#{pane_format}` | `boolean` or `null` | 3.3a |
| `pane.panePid` | `#{pane_pid}` | `SafeInteger` or `null` | 3.3a |
| `pane.path` | `#{pane_path}` | `string` or `null` | 3.3a |
| `pane.pbProgress` | `#{pane_pb_progress}` | `SafeInteger` or `null` | 3.7 |
| `pane.pbState` | `#{pane_pb_state}` | `string` or `null` | 3.7 |
| `pane.pid` | `#{pid}` | `SafeInteger` or `null` | 3.3a |
| `pane.pipePid` | `#{pane_pipe_pid}` | `SafeInteger` or `null` | 3.7 |
| `pane.pipe` | `#{pane_pipe}` | `boolean` or `null` | 3.3a |
| `pane.right` | `#{pane_right}` | `SafeInteger` or `null` | 3.3a |
| `pane.scrollRegionLower` | `#{scroll_region_lower}` | `SafeInteger` or `null` | 3.3a |
| `pane.scrollRegionUpper` | `#{scroll_region_upper}` | `SafeInteger` or `null` | 3.3a |
| `pane.searchString` | `#{pane_search_string}` | `string` or `null` | 3.3a |
| `pane.socketPath` | `#{socket_path}` | `string` or `null` | 3.3a |
| `pane.startCommand` | `#{pane_start_command}` | `string` or `null` | 3.3a |
| `pane.startPath` | `#{pane_start_path}` | `string` or `null` | 3.3a |
| `pane.startTime` | `#{start_time}` | `Date` or `null` | 3.3a |
| `pane.synchronizedOutputFlag` | `#{synchronized_output_flag}` | `boolean` or `null` | 3.7 |
| `pane.synchronized` | `#{pane_synchronized}` | `boolean` or `null` | 3.3a |
| `pane.tabs` | `#{pane_tabs}` | `string` or `null` | 3.3a |
| `pane.title` | `#{pane_title}` | `string` or `null` | 3.3a |
| `pane.top` | `#{pane_top}` | `SafeInteger` or `null` | 3.3a |
| `pane.tty` | `#{pane_tty}` | `string` or `null` | 3.3a |
| `pane.uid` | `#{uid}` | `SafeInteger` or `null` | 3.3a |
| `pane.unseenChanges` | `#{pane_unseen_changes}` | `boolean` or `null` | 3.4 |
| `pane.user` | `#{user}` | `string` or `null` | 3.3a |
| `pane.version` | `#{version}` | `string` or `null` | 3.3a |
| `pane.width` | `#{pane_width}` | `SafeInteger` or `null` | 3.3a |
| `pane.wrapFlag` | `#{wrap_flag}` | `boolean` or `null` | 3.3a |
| `pane.x` | `#{pane_x}` | `SafeInteger` or `null` | 3.7 |
| `pane.y` | `#{pane_y}` | `SafeInteger` or `null` | 3.7 |
| `pane.z` | `#{pane_z}` | `SafeInteger` or `null` | 3.7 |
| `pane.zoomedFlag` | `#{pane_zoomed_flag}` | `boolean` or `null` | 3.7 |

## PaneSet

Ordered pane actions with a result for every slot, including duplicates.

Captures are separate samples; input submissions are separate invocations.
Neither forms a multi-pane transaction. The group borrows its handles and
never closes their servers. Limits apply to each call, including concurrent
calls on one group; native timeoutMs applies to each dispatched invocation.

[`panes`](#panesetpanes) · [`capture`](#panesetcapture) · [`sendKeys`](#panesetsendkeys)

### Properties

#### `PaneSet.panes`

```ts
readonly panes: readonly Pane[]
```

The copied, frozen target list in caller order.

```ts
import { PaneSet } from "libtmux";
const group = new PaneSet([pane, pane]);
group.panes.length; // 2
```

### Methods

#### `PaneSet.capture`

```ts
capture(
  options: CaptureOptions = {},
): Promise<readonly PaneSetOutcome<readonly string[]>[]>
```

Capture each slot, retaining its text and original command result.

```ts
import { PaneSet } from "libtmux";
const captures = await new PaneSet([pane]).capture({ start: -100 });
const first = captures[0];
if (first?.status === "complete") console.log(first.value.join("\n"));
```

#### `PaneSet.sendKeys`

```ts
sendKeys(
  keys: string,
  options: SendKeysOptions = {},
): Promise<readonly PaneSetOutcome<undefined>[]>
```

Submit keys using the pane's ordinary enter/literal semantics.

A conclusive reply means submission, not application completion. An
interrupted submitted invocation is unknown and is never retried.

```ts
import { PaneSet } from "libtmux";
const set = new PaneSet([pane]);
const submissions = await set.sendKeys("go", { literal: true });
const first = submissions[0];
if (first?.status === "complete") console.log(first.result.exitCode);
```

## PaneTail

Follow a pane's filtered output with a bounded buffer and a resumable cursor.

Cursors count UTF-8 bytes after [`TextFilter`](#textfilter) and survive tmux history
trimming. [`read`](#panetailread) reports any bytes a saved cursor can no longer reach.

[`paneId`](#panetailpaneid) · [`open`](#panetailopen) · [`cursor`](#panetailcursor) · [`endReason`](#panetailendreason) · [`sourceError`](#panetailsourceerror) · [`append`](#panetailappend) · [`close`](#panetailclose) · [`[Symbol.asyncDispose]`](#panetailsymbolasyncdispose) · [`changed`](#panetailchanged) · [`cursorProblem`](#panetailcursorproblem) · [`read`](#panetailread)

### Properties

#### `PaneTail.paneId`

```ts
declare readonly paneId: string
```

The canonical ID of a live tail or the label of a manually fed tail.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
console.log(tail.paneId); // "%1"
```

#### `PaneTail.cursor`

```ts
get cursor(): string
```

A bookmark at the current end of this tail's filtered output.

Save it before waiting and pass it to [`read`](#panetailread) to resume from that point.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
const before = tail.cursor;
tail.append("ready");
console.log(tail.read(before).text); // "ready"
```

#### `PaneTail.endReason`

```ts
get endReason(): PaneTailEndReason | undefined
```

Why collection stopped. A running tail has no end reason.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
tail.close("events_dropped");
console.log(tail.endReason); // "events_dropped"
```

#### `PaneTail.sourceError`

```ts
get sourceError(): unknown
```

The error recorded while reading or closing the source, if any.

Await disposal before checking for errors during shutdown.

```ts
import { PaneTail } from "libtmux";
if (await server.versionAtLeast("3.7")) {
  const failure = new Error("source read failed");
  const events = server.watch({ target: session.id });
  const source = Object.assign(events, {
    [Symbol.asyncIterator]() {
      throw failure;
    },
  });
  await using tail = await PaneTail.open(source, pane.id);
  await tail[Symbol.asyncDispose]();
  console.log(tail.sourceError === failure); // true
}
```

### Methods

#### `PaneTail.open`

```ts
static async open(
  events: TmuxEventStream,
  paneId: PaneIdInput,
  options: PaneTailOptions = {},
): Promise<PaneTail>
```

Start collecting live pane output from a control stream.

Pass a fresh stream from `Server.watch` or `ConnectedServer.subscribe`
attached to the pane's session. Opening canonicalizes the pane ID and
waits for the stream to be ready. The tail receives the pane's output
when the attached session can see it, and closes the stream on disposal
or loss of continuity.
Control mode requires tmux 3.7 or newer.

@throws QueryValidationError when the pane ID is invalid.
@throws RangeError when the retention limit is negative or not a safe integer.
@throws VersionTooLowError when the daemon is older than tmux 3.7.
@throws AggregateError when setup and stream cleanup both fail.

```ts
import { PaneTail } from "libtmux";
if (await server.versionAtLeast("3.7")) {
  const events = server.watch({ target: session.id });
  await using tail = await PaneTail.open(events, pane.id);
  const before = tail.cursor;
  const update = tail.changed(1_000);
  await pane.sendKeys("printf '%s\\n' tail-ready");
  if (await update === "changed") console.log(tail.read(before).text);
} else {
  console.log((await pane.capture()).join("\n"));
}
```

#### `PaneTail.append`

```ts
append(raw: string): void
```

Feed terminal output into a manually owned tail.

Readable text wakes pending readers. A closed tail ignores further output.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
tail.append("\x1b[32mready\x1b[0m");
console.log(tail.read().text); // "ready"
```

#### `PaneTail.close`

```ts
close(reason: PaneTailEndReason = "closed"): void
```

End collection and wake pending readers with `"closed"`.

Retained text stays readable. Use `await using` to wait for the source to
finish closing at the end of the scope.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
const update = tail.changed(1_000);
tail.close();
console.log(await update); // "closed"
```

#### `PaneTail.[Symbol.asyncDispose]`

```ts
async [Symbol.asyncDispose](): Promise<void>
```

Close the tail and wait for its output collector to finish.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
{
  await using output = tail;
  output.append("ready");
}
console.log(tail.read().text); // "ready"
```

#### `PaneTail.changed`

```ts
changed(timeoutMs: number, signal?: AbortLike): Promise<PaneTailChange>
```

Wait for the next chunk of readable text.

Begin the wait before producing output. A delay of zero races output
against the next timer turn. Aborting ends only this wait.

An already aborted signal returns `"cancelled"`. A closed tail returns
`"closed"`. Both settle before checking the delay.

@throws TypeError when an active wait's delay is outside 0 to 2147483647
milliseconds or is not a whole number.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1");
const update = tail.changed(1_000);
tail.append("ready");
console.log(await update); // "changed"
```

#### `PaneTail.cursorProblem`

```ts
cursorProblem(from: string | undefined): PaneCursorProblem | undefined
```

Check a cursor before passing it to [`read`](#panetailread).

A missing cursor or one from this tail at or before its end is usable.
[`read`](#panetailread) reports any bytes that fell out of retention.

```ts
import { PaneTail } from "libtmux";
const saved = new PaneTail("%1").cursor;
const next = new PaneTail("%1");
console.log(next.cursorProblem(saved)?.kind); // "different_stream"
```

#### `PaneTail.read`

```ts
read(from?: string): PaneTailRead
```

Read retained text after a cursor, or start at the oldest retained byte.

Save the returned cursor for the next read. `missedBytes` counts filtered
UTF-8 bytes lost to retention or skipped to reach a character boundary.

@throws RangeError when the cursor is malformed, from another tail, or ahead.

```ts
import { PaneTail } from "libtmux";
const tail = new PaneTail("%1", 2);
const before = tail.cursor;
tail.append("éOK");
const { cursor, missedBytes, text } = tail.read(before);
console.log(text, missedBytes); // OK 2
console.log(tail.read(cursor).text.length); // 0
```

## TextFilter

Filter terminal escapes from successive chunks of pane output.

Text stays in write order, with carriage-return redraws on separate lines.
Use `Pane.capture()` for the rendered grid.

[`push`](#textfilterpush)

### Methods

#### `TextFilter.push`

```ts
push(chunk: string): string
```

Emit readable text and keep partial escape sequences for the next chunk.

Use the same filter for the life of a stream.

```ts
import { TextFilter } from "libtmux/pane-tail";
const filter = new TextFilter();
const start = filter.push("\x1b[3");
const end = filter.push("2mready\x1b[0m");
console.log(start + end); // "ready"
```

## Program

A program started by [`Server.spawn`](#serverspawn), running in a pane of its own.

Drive a full-screen program with [`Pane.sendKeys`](#panesendkeys) and read its screen
with [`Pane.capture`](#panecapture).

It owns its pane. [`Program.kill`](#programkill), or leaving an `await using` scope,
ends the program and removes the pane, unless spawned with `keep`. Should
this process exit or die first, tmux ends the program through its lease,
unless spawned with `orphanAfterMs: null`. A kill ends a stream in progress
with `LibTmuxError`, and a pane removed from outside with
`ObjectNotFoundError`. After `kill`, `output` raises
`ObjectNotFoundError`, `stream` raises `LibTmuxError`, and
`wait` returns the exit it already saw or raises `ObjectNotFoundError`.

Requires tmux 3.8 or newer.

[`pane`](#programpane) · [`sessionName`](#programsessionname) · [`wait`](#programwait) · [`output`](#programoutput) · [`stream`](#programstream) · [`streamBytes`](#programstreambytes) · [`kill`](#programkill) · [`[Symbol.asyncDispose]`](#programsymbolasyncdispose)

### Properties

#### `Program.pane`

```ts
declare readonly pane: Pane
```

The pane the program runs in.

```ts
await using program = await server.spawn(["cat"]);
await program.pane.sendKeys("hello");
```

#### `Program.sessionName`

```ts
declare readonly sessionName: string
```

The session name at launch. Renaming the session leaves this value
unchanged. Cleanup follows the ID returned by tmux, so reusing the old
name leaves the new session alone. With `from`, the program owns only
the window or split it added to that pane's session.

```ts
await using program = await server.spawn(["sleep", "1"]);
program.sessionName.startsWith("libtmux-program-"); // true
```

### Methods

#### `Program.wait`

```ts
wait(options?: ProgramWaitOptions): Promise<ProgramExit>
```

Resolve with how the program ended, once it has. The pane stays, for
[`Program.output`](#programoutput), until [`Program.kill`](#programkill) or `await using`. A
program that never ran, because `argv[0]` was not found or is not
executable, or `startDirectory` could not be entered, rejects every wait
with `ProgramStartError`, and its stream ends with it.

Giving up leaves the program running: a timeout throws
`WaitTimeoutError` and an abort throws `TmuxTransportError`
of kind `cancelled`; with neither it waits as long as the program runs. A
pane killed from outside fires no event, so the wait reads its pane every
second and raises `ObjectNotFoundError` within about a second of the kill.

```ts
await using program = await server.spawn(["sh", "-c", "exit 3"]);
(await program.wait()).exitCode; // 3
```

#### `Program.output`

```ts
output(): Promise<ProgramOutput>
```

Read the rendered screen and check for missing output.

While `ended` is false the program can still write. Use [`Program.wait`](#programwait)
before reading the final screen. Check both flags even after a clean exit.
`lostStart` means older lines scrolled out of history. `lostEnd` means
the end mark is missing, so the last write is unverified.

The text joins wrapped lines and keeps tabs and trailing spaces.
Use [`Program.streamBytes`](#programstreambytes) for the copied terminal bytes.

@throws ObjectNotFoundError if the pane has been removed.
@throws `TmuxTransportError` if two captures in a row lack a
valid status or a reply marker. Only the read is repeated.
@throws TmuxServerRestartedError if a different daemon owns the socket.

```ts
await using program = await server.spawn(["echo", "hello"]);
await program.wait();
const screen = await program.output();
if (!screen.lostStart && !screen.lostEnd) console.log(screen.text);
```

#### `Program.stream`

```ts
stream(options?: ProgramStreamOptions): AsyncGenerator<string, void, undefined>
```

Everything the program writes, as UTF-8 text in the order it was written,
until it exits and its last write has arrived.

Needs `stream: true` at spawn. The text is the terminal's: line ends are
`\r\n`, escape sequences are left in, and bytes that are not UTF-8 become
U+FFFD. Each call reads from the start. Leaving the loop or calling
`return()` closes this reader even when the program is silent. Aborting
`signal` rejects the read with `TmuxTransportError` of kind
`cancelled`. The program and its other readers keep running.

```ts
const argv = ["seq", "1", "3"];
await using program = await server.spawn(argv, { stream: true });
let text = "";
for await (const chunk of program.stream()) text += chunk;
text; // "1\r\n2\r\n3\r\n"
```

#### `Program.streamBytes`

```ts
streamBytes(
  options?: ProgramStreamOptions,
): AsyncGenerator<Uint8Array, void, undefined>
```

Read the copied terminal bytes in order, including the program's final write.

Needs `stream: true` at spawn. Chunks have their own buffers and can be
kept or modified. Terminal processing can change writes, for example by
adding CR to a line ending. Each call reads from the start. Calling
`return()` interrupts a pending read. Leaving early or aborting closes
that reader and leaves the program running.

@throws `TypeError` if spawned without `stream: true`.
@throws `StreamLimitError` after yielding the prefix if output exceeds `maxStreamBytes`.
@throws `OutputLostError` if the end of the output cannot be verified.
@throws `ProgramStartError` if the program never started.
@throws `ObjectNotFoundError` if the pane is removed.
@throws `LibTmuxError` if the program is killed through its handle.
@throws `TmuxTransportError` of kind `cancelled` if aborted.

```ts
const argv = ["printf", "hello"];
await using program = await server.spawn(argv, { stream: true });
for await (const chunk of program.streamBytes()) {
  console.log(chunk.byteLength);
}
```

#### `Program.kill`

```ts
kill(): Promise<void>
```

End the program and remove its pane, unless kept.

Every call waits for the same end. A running program gets SIGTERM and,
two seconds later, SIGKILL, sent to its process group on the tmux
server's machine, so one that ignores SIGHUP still ends.

```ts
const program = await server.spawn(["sleep", "30"]);
await program.kill();
```

#### `Program.[Symbol.asyncDispose]`

```ts
[Symbol.asyncDispose](): Promise<void>
```

Kill the program when an `await using` scope ends.

```ts
let name = "";
{
  await using program = await server.spawn(["sleep", "30"]);
  name = program.sessionName;
}
await server.hasSession(name); // false
```

## ActivityJournal

Record selected tmux observations in memory. A journal opens no connection.
Pass its observer to a Server or give it an event subscription to consume.

```ts
import { ActivityJournal } from "libtmux";
const journal = new ActivityJournal({ source: "build" });
journal.read().entries.length; // 0
await journal.close();
```

[`onInvocation`](#activityjournaloninvocation) · [`consume`](#activityjournalconsume) · [`read`](#activityjournalread) · [`close`](#activityjournalclose) · [`[Symbol.asyncDispose]`](#activityjournalsymbolasyncdispose)

### Properties

#### `ActivityJournal.onInvocation`

```ts
readonly onInvocation: TmuxInvocationObserver
```

Pass this function directly as `ServerOptions.onInvocation`. Captured arguments
are copied after the invocation completes. Calls after close are ignored.

```ts
import { ActivityJournal } from "libtmux";
const journal = new ActivityJournal({ source: "build" });
const tracked = new Server({ onInvocation: journal.onInvocation });
await journal.close();
```

### Methods

#### `ActivityJournal.consume`

```ts
consume(stream: TmuxEventStream): Promise<void>
```

Take ownership of one subscription and drain it until it ends. A connection's
other subscriptions and the tmux server remain owned by their callers.
Await the stream's `ready()` before producing an event that must be seen.
@throws Error when closed, already consuming a stream, or when the source fails.

```ts
import { ActivityJournal } from "libtmux";
const journal = new ActivityJournal({ source: "build" });
const stream = server.watch();
const done = journal.consume(stream);
await stream.ready();
await journal.close();
await done;
```

#### `ActivityJournal.read`

```ts
read(
  options: { readonly after?: number; readonly limit?: number } = {},
): ActivityJournalSnapshot
```

Return at most `limit` retained records after an exclusive sequence number.
`retainedBytes` covers all retained records, including those outside this page.
Consumers can skip unknown kinds within version 1.
@throws RangeError for negative or noninteger cursors and limits.

```ts
import { ActivityJournal } from "libtmux";
await using journal = new ActivityJournal({ source: "build" });
const page = journal.read({ after: 0, limit: 10 });
page.version; // 1
```

#### `ActivityJournal.close`

```ts
async close(): Promise<void>
```

Stop recording and release the subscription. Its final loss count and source-end
marker remain readable with the retained records.
@throws Error when the active source or its cleanup fails.

```ts
import { ActivityJournal } from "libtmux";
const journal = new ActivityJournal({ source: "build" });
await journal.close();
journal.read().closed; // true
```

#### `ActivityJournal.[Symbol.asyncDispose]`

```ts
async [Symbol.asyncDispose](): Promise<void>
```

Release the journal at the end of an async disposal scope.

```ts
import { ActivityJournal } from "libtmux";
await using journal = new ActivityJournal({ source: "worker" });
journal.read().sequence;
```

## Client

A client observed by [`Server.clients`](#serverclients).

The session, window and pane belong to the snapshot that produced this
handle. Detaching the client leaves those values intact. To see who
is still attached, read [`Server.clients`](#serverclients) again.

[Snapshot fields](#client-fields)

[`server`](#clientserver) · [`session`](#clientsession) · [`window`](#clientwindow) · [`pane`](#clientpane) · [`refreshed`](#clientrefreshed) · [`detach`](#clientdetach) · [`switchTo`](#clientswitchto) · [`format`](#clientformat)

### Properties

#### `Client.server`

```ts
declare readonly server: Server
```

The server this handle addresses.

```ts
client.server.socketPath;
```

#### `Client.session`

```ts
get session(): Session | undefined
```

The session this client was attached to when tmux reported it.

```ts
client.session?.name;
```

#### `Client.window`

```ts
get window(): Window | undefined
```

The window placement this client showed in the snapshot.

```ts
client.window?.name;
```

#### `Client.pane`

```ts
get pane(): Pane | undefined
```

The active pane this client showed in the snapshot.

```ts
client.pane?.id;
```

#### `Client.format`

```ts
declare readonly format: RowWithIdentities<"client_name">
```

Raw tmux values from this snapshot, keyed by format name.

```ts
client.format.client_name;
```

### Methods

#### `Client.refreshed`

```ts
refreshed(): Promise<Client>
```

Read the client with this name in a new snapshot.

@throws LibTmuxError if the server no longer lists that client.

```ts
const later = await client.refreshed();
later.session?.name;
```

#### `Client.detach`

```ts
detach(): Promise<void>
```

Detach this client from its server.

```ts
await client.detach();
```

#### `Client.switchTo`

```ts
switchTo(session: Session): Promise<void>
```

Point this client at a different session.

```ts
await client.switchTo(session);
```

### Client fields

These values come from the same snapshot. The last column gives the
first supported tmux version with the field.

| Read | tmux format | Value | From |
| --- | --- | --- | --- |
| `client.activity` | `#{client_activity}` | `Date` or `null` | 3.3a |
| `client.cellHeight` | `#{client_cell_height}` | `SafeInteger` or `null` | 3.3a |
| `client.cellWidth` | `#{client_cell_width}` | `SafeInteger` or `null` | 3.3a |
| `client.clientPid` | `#{client_pid}` | `SafeInteger` or `null` | 3.3a |
| `client.clientSession` | `#{client_session}` | `string` or `null` | 3.3a |
| `client.clientUid` | `#{client_uid}` | `SafeInteger` or `null` | 3.3a |
| `client.clientUser` | `#{client_user}` | `string` or `null` | 3.3a |
| `client.configFiles` | `#{config_files}` | `string` or `null` | 3.3a |
| `client.controlMode` | `#{client_control_mode}` | `boolean` or `null` | 3.3a |
| `client.created` | `#{client_created}` | `Date` or `null` | 3.3a |
| `client.discarded` | `#{client_discarded}` | `SafeInteger` or `null` | 3.3a |
| `client.flags` | `#{client_flags}` | `string` or `null` | 3.3a |
| `client.height` | `#{client_height}` | `SafeInteger` or `null` | 3.3a |
| `client.keyTable` | `#{client_key_table}` | `string` or `null` | 3.3a |
| `client.lastSession` | `#{client_last_session}` | `string` or `null` | 3.3a |
| `client.line` | `#{line}` | `SafeInteger` or `null` | 3.3a |
| `client.modeFormat` | `#{client_mode_format}` | `string` or `null` | 3.3a |
| `client.name` | `#{client_name}` | `string` | 3.3a |
| `client.nextSessionId` | `#{next_session_id}` | `SessionId` or `null` | 3.3a |
| `client.pid` | `#{pid}` | `SafeInteger` or `null` | 3.3a |
| `client.prefix` | `#{client_prefix}` | `boolean` or `null` | 3.3a |
| `client.readonly` | `#{client_readonly}` | `boolean` or `null` | 3.3a |
| `client.socketPath` | `#{socket_path}` | `string` or `null` | 3.3a |
| `client.startTime` | `#{start_time}` | `Date` or `null` | 3.3a |
| `client.termfeatures` | `#{client_termfeatures}` | `string` or `null` | 3.3a |
| `client.termname` | `#{client_termname}` | `string` or `null` | 3.3a |
| `client.termtype` | `#{client_termtype}` | `string` or `null` | 3.3a |
| `client.tty` | `#{client_tty}` | `string` or `null` | 3.3a |
| `client.uid` | `#{uid}` | `SafeInteger` or `null` | 3.3a |
| `client.user` | `#{user}` | `string` or `null` | 3.3a |
| `client.utf8` | `#{client_utf8}` | `boolean` or `null` | 3.3a |
| `client.version` | `#{version}` | `string` or `null` | 3.3a |
| `client.width` | `#{client_width}` | `SafeInteger` or `null` | 3.3a |
| `client.written` | `#{client_written}` | `SafeInteger` or `null` | 3.3a |

## Selection

An immutable, ordered set of tmux objects read at one instant.

A Selection is deliberately not an Array. It is `Iterable` and it never
changes, so the answer it gave a moment ago is still the answer now — which
is what lets a snapshot be reasoned about at all. `toArray()` is the one
crossing to array semantics, and everything Array offers that this does not
lives on the other side of it.

Two ways to narrow, never overloaded into each other: `where` takes
declarative criteria that are data — serializable, inspectable, sendable over
a wire — and `filter` takes an ordinary predicate. Reach for `where` unless
the question genuinely needs to run code.

[`length`](#selectionlength) · [`[Symbol.iterator]`](#selectionsymboliterator) · [`at`](#selectionat) · [`toArray`](#selectiontoarray) · [`map`](#selectionmap) · [`filter`](#selectionfilter) · [`where`](#selectionwhere) · [`first`](#selectionfirst) · [`one`](#selectionone) · [`oneOrUndefined`](#selectiononeorundefined) · [`exists`](#selectionexists) · [`count`](#selectioncount)

### Properties

#### `Selection.length`

```ts
readonly length: number
```

How many members this holds. Unlike `count`, it takes no criteria.

```ts
snapshot.windows.length;
```

### Methods

#### `Selection.[Symbol.iterator]`

```ts
[Symbol.iterator](): IterableIterator<Model>
```

Iterate in tmux's own order.

Each call returns a fresh iterator, so a selection can be walked more than
once: spread it and then loop it, and the second pass is not empty. This is
what `for...of`, spread and destructuring all go through.

```ts
for (const window of snapshot.windows) window.name;
[...snapshot.windows].length === snapshot.windows.length;
```

#### `Selection.at`

```ts
at(index: number): Model | undefined
```

The member at `index`, or undefined when the index is out of range.

```ts
snapshot.windows.at(0)?.name;
snapshot.windows.at(-1)?.name; // counts from the end
```

#### `Selection.toArray`

```ts
toArray(): Model[]
```

A plain array of the members, in order.

The crossing to array semantics: slicing, reversing, indexing, spreading.
The result is a copy, so mutating it cannot disturb the Selection.

```ts
const ordered = snapshot.panes.toArray();
ordered.slice(0, 2).map((entry) => entry.id);
```

#### `Selection.map`

```ts
map<Result>(
  transform: (value: Model, index: number, values: readonly Model[]) => Result,
  thisArg?: unknown,
): Result[]
```

Apply `transform` to each member, in order.

Returns an array rather than a Selection: the results are no longer tmux
objects, so they carry no identity to filter, count, or traverse from.

```ts
snapshot.windows.map((entry) => entry.name); // string[]
```

#### `Selection.filter`

```ts
filter<Narrowed extends Model>(
  predicate: (
    value: Model,
    index: number,
    values: readonly Model[],
  ) => value is Narrowed,
  thisArg?: unknown,
): Selection<Narrowed>
```

Keep the members `predicate` accepts.

For a question that has to run code. When the question can be expressed as
criteria, `where` says the same thing as data — which can be logged, sent
to another process, or stored.

```ts
snapshot.panes.filter(
  (entry) => entry.currentCommand?.startsWith("v") === true,
);
```

```ts
filter(
  predicate: (value: Model, index: number, values: readonly Model[]) => unknown,
  thisArg?: unknown,
): Selection<Model>
```

Keep the members an ordinary predicate accepts without changing their type.

```ts
snapshot.panes.filter((entry) => entry.active === true);
```

#### `Selection.where`

```ts
where(criteria: WhereOf<Model>): Selection<Model>
```

Keep the members matching declarative criteria.

Criteria are data: equality, string operators, `AND`/`OR`/`NOT`, regular
expressions expressed as `{ pattern, flags }`, and quantifiers over
relations. Matching is case-sensitive unless a criterion says otherwise.

@throws VersionTooLowError when a criterion names a field newer than the tmux
that answered. Such a field is not absent from the data, it is absent from
that release, and matching it against nothing would answer "no member has
this" — which is a different statement and the one a caller would act on.
The error names the field, the release that has it, and the release
running.

```ts
snapshot.panes.where({ currentCommand: "vim" });
snapshot.windows.where({ name: { startsWith: "log" } });
```

#### `Selection.first`

```ts
first(criteria?: WhereOf<Model>): Model | undefined
```

The first member, or the first matching `criteria`.

Answers undefined for no match. Use this when zero is an ordinary outcome;
use `one` when it is not.

```ts
snapshot.windows.first({ name: "editor" })?.id;
```

#### `Selection.one`

```ts
one(criteria?: WhereOf<Model>): Model
```

The single member, or the single one matching `criteria`.

Throws `NoMatchError` for none and `MultipleMatchesError` for several, so
"exactly one" is enforced rather than assumed — a `first` that silently
takes the head of two is how the wrong pane gets driven.

An id is not always one member. A window linked into two sessions, or
shared by two grouped sessions, has a placement in each and both carry the
same id, so `one({ id })` raises for a perfectly good id. Add the session
to say which placement is meant.

```ts
const only = snapshot.sessions.one({ name: "work" });
only.id;
```

#### `Selection.oneOrUndefined`

```ts
oneOrUndefined(criteria?: WhereOf<Model>): Model | undefined
```

The single member, or undefined when there is none.

`one` without the empty case: several still throws, because that says the
criteria were wrong rather than that the answer is absent.

```ts
snapshot.sessions.oneOrUndefined({ name: "work" })?.id;
```

#### `Selection.exists`

```ts
exists(criteria?: WhereOf<Model>): boolean
```

Whether anything matches. Cheaper to read than comparing a count to zero.

```ts
if (snapshot.windows.exists({ name: "build" })) {
  await session.selectWindow("build");
}
```

#### `Selection.count`

```ts
count(criteria?: WhereOf<Model>): number
```

How many members match `criteria`, or how many there are without it.

```ts
snapshot.panes.count(); // every pane
snapshot.panes.count({ currentCommand: "vim" });
```

## Other exports

Everything else the package root exports: options and event types, the
error classes, the direction and scope constants, and the deprecated
aliases, which stay exported in 0.1.x with no removal scheduled. Each is
described by its doc comment in the file named here.

| Name                            | Kind      | Summary                                                                                                                                                                                                | Declared in               |
| ------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| `ActivityJournalOptions`        | interface | Retention and redaction settings for [`ActivityJournal`](#activityjournal).                                                                                                                            | `src/activity_journal.ts` |
| `ActivityJournalSnapshot`       | interface | Version 1 exports contain the requested page and the recorder's retention counters.                                                                                                                    | `src/activity_journal.ts` |
| `JournalEntry`                  | type      | One received observation.                                                                                                                                                                              | `src/activity_journal.ts` |
| `PanePlans`                     | interface | What [`Pane.plan`](#paneplan) offers, one entry per mutation it can describe.                                                                                                                          | `src/pane.ts`             |
| `PaneSetOptions`                | interface | Per-call worker and target limits.                                                                                                                                                                     | `src/pane_set.ts`         |
| `PaneSetOutcome`                | type      | The outcome at one input index.                                                                                                                                                                        | `src/pane_set.ts`         |
| `DaemonIdentity`                | type      | Which tmux daemon answered, as tmux itself reports it.                                                                                                                                                 | `src/server.ts`           |
| `ServerOptions`                 | interface | How to reach a tmux server, and what to assume when it is quiet.                                                                                                                                       | `src/server.ts`           |
| `SessionPlans`                  | interface | What [`Session.plan`](#sessionplan) offers, one entry per mutation it can describe.                                                                                                                    | `src/session.ts`          |
| `WindowPlans`                   | interface | What [`Window.plan`](#windowplan) offers, one entry per mutation it can describe.                                                                                                                      | `src/window.ts`           |
| `TmuxAcquisitionError`          | class     | Acquisition failed after a mutation might have run.                                                                                                                                                    | `src/lifecycle.ts`        |
| `CleanupState`                  | type      | Failed cleanup remains inspectable and can be retried with the same guarded identity.                                                                                                                  | `src/lifecycle.ts`        |
| `FindOrCreateResult`            | type      | A reused object carries no owner.                                                                                                                                                                      | `src/lifecycle.ts`        |
| `Owned`                         | interface | Responsibility for remote destruction, separate from a borrowed handle or client connection.                                                                                                           | `src/lifecycle.ts`        |
| `OwnershipReceipt`              | interface | The endpoint and daemon accepted in the invocation that identified the owned resource.                                                                                                                 | `src/lifecycle.ts`        |
| `PaneIdentity`                  | interface | A nonempty application value in a pane user option, scoped to the selected window.                                                                                                                     | `src/lifecycle.ts`        |
| `CapabilityManifest`            | interface | The library's feature gates and workarounds, without a live daemon query.                                                                                                                              | `src/capabilities.ts`     |
| `TmuxBuiltinOptionName`         | type      | A built-in option name found at this scope in a supported tmux release.                                                                                                                                | `src/capabilities.ts`     |
| `TmuxCatalogue`                 | interface | The canonical native names in one qualified tmux release.                                                                                                                                              | `src/capabilities.ts`     |
| `TmuxCatalogueEntry`            | interface | The first supported release in which this name was available.                                                                                                                                          | `src/capabilities.ts`     |
| `TmuxHookEntry`                 | interface | A native hook and the tables that accept it.                                                                                                                                                           | `src/capabilities.ts`     |
| `TmuxOptionEntry`               | interface | A native option and the value forms its tables accept.                                                                                                                                                 | `src/capabilities.ts`     |
| `TmuxOptionInput`               | type      | Accepts dynamic names and gives editors completion for names in the catalogue.                                                                                                                         | `src/capabilities.ts`     |
| `TmuxOptionKind`                | type      | The value representation declared by tmux.                                                                                                                                                             | `src/capabilities.ts`     |
| `TmuxOptionMap`                 | type      | Option names and the values tmux reported as text.                                                                                                                                                     | `src/capabilities.ts`     |
| `TmuxOptionName`                | type      | Built-in option names, array elements and caller-defined user options.                                                                                                                                 | `src/capabilities.ts`     |
| `ClientWhere`                   | interface | Criteria matching a client, evaluated against one snapshot.                                                                                                                                            | `src/selection.ts`        |
| `PaneWhere`                     | interface | Criteria matching a pane, evaluated against one snapshot.                                                                                                                                              | `src/selection.ts`        |
| `RegexCriteriaData`             | interface | A pattern and its flags, kept apart from any regular-expression object.                                                                                                                                | `src/selection.ts`        |
| `SessionWhere`                  | interface | Criteria matching a session, evaluated against one snapshot.                                                                                                                                           | `src/selection.ts`        |
| `WhereDocumentV1`               | type      | Criteria as a portable document: which model, which version, and the criteria themselves.                                                                                                              | `src/selection.ts`        |
| `WhereOf`                       | type      | The criteria a selection of this handle type accepts.                                                                                                                                                  | `src/selection.ts`        |
| `WindowWhere`                   | interface | Criteria matching a window, evaluated against one snapshot.                                                                                                                                            | `src/selection.ts`        |
| `AllPaneTextResult`             | interface | Outcome for waiting on all ordered panes in a group.                                                                                                                                                   | `src/types.ts`            |
| `AnyPaneTextResult`             | type      | Outcome for waiting on any matching pane in an ordered group.                                                                                                                                          | `src/types.ts`            |
| `PaneTextGroupOptions`          | interface | One budget and request ceiling for an ordered wait over panes.                                                                                                                                         | `src/types.ts`            |
| `PaneTextMatch`                 | interface | Terminal pane text wait match at a given input slot.                                                                                                                                                   | `src/types.ts`            |
| `PaneTextOutcome`               | type      | Result for one slot of an ordered pane text wait.                                                                                                                                                      | `src/types.ts`            |
| `PaneTextUnfinished`            | interface | Unfinished outcome at an ordered pane text wait slot.                                                                                                                                                  | `src/types.ts`            |
| `AbortLike`                     | interface | The part of `AbortSignal` this package uses.                                                                                                                                                           | `src/types.ts`            |
| `ArmedEventWait`                | interface | A single native event waiter registered on the daemon.                                                                                                                                                 | `src/types.ts`            |
| `ArmedMonitorWait`              | interface | A one-shot wait for a sampled change on an owned monitor.                                                                                                                                              | `src/types.ts`            |
| `ArmedPaneTextMatch`            | interface | A text match ready to receive pane output.                                                                                                                                                             | `src/types.ts`            |
| `CapabilityAvailability`        | interface | A library feature and the decision for the observed daemon.                                                                                                                                            | `src/types.ts`            |
| `CapabilityCommand`             | interface | A tmux command, and the flags of it a record depends on.                                                                                                                                               | `src/types.ts`            |
| `CapabilityHandling`            | type      | How the package behaves where a capability is not available.                                                                                                                                           | `src/types.ts`            |
| `CapabilityId`                  | type      | Library features whose requirements come from the shared capability table.                                                                                                                             | `src/types.ts`            |
| `CapabilityRecord`              | interface | A library operation and its tmux requirements.                                                                                                                                                         | `src/types.ts`            |
| `CapturedRow`                   | interface | One physical display row from [`Pane.captureRows`](#panecapturerows).                                                                                                                                  | `src/types.ts`            |
| `CaptureCellsOptions`           | interface | Limits for a diagnostic cell read.                                                                                                                                                                     | `src/types.ts`            |
| `CaptureOptions`                | interface | Which part of a pane is read, and in what form.                                                                                                                                                        | `src/types.ts`            |
| `CaptureRowsOptions`            | type      | Which physical rows to read, with tmux's history-entry times.                                                                                                                                          | `src/types.ts`            |
| `PaneScreenFrame`               | interface | One immutable, text-only observation of a pane's visible screen.                                                                                                                                       | `src/types.ts`            |
| `PaneScreenResetReason`         | type      | The next frame starts a new observation epoch for this reason.                                                                                                                                         | `src/types.ts`            |
| `PaneScreenStream`              | interface | A pull-based stream with one pending read at a time.                                                                                                                                                   | `src/types.ts`            |
| `WatchPaneScreenOptions`        | interface | Poll cadence, cancellation, and retry budget for one pane observer.                                                                                                                                    | `src/types.ts`            |
| `ConnectOptions`                | type      | Options for [`Server.connect`](#serverconnect).                                                                                                                                                        | `src/types.ts`            |
| `ConnectionOptions`             | interface | Options shared by connected servers and event observers.                                                                                                                                               | `src/types.ts`            |
| `CmdOptions`                    | interface | Options for [`Server.cmd`](#servercmd) and the handle-level `cmd`.                                                                                                                                     | `src/types.ts`            |
| `ConnectedServer`               | interface | A server with a persistent observation connection and daemon-lifetime tracking.                                                                                                                        | `src/types.ts`            |
| `ChooseTreeOptions`             | interface | What the interactive chooser shows and what selecting a row runs.                                                                                                                                      | `src/types.ts`            |
| `CommandWaitOptions`            | interface | Options for [`Pane.waitForCommand`](#panewaitforcommand).                                                                                                                                              | `src/types.ts`            |
| `CreateFormatMonitorOptions`    | interface | Register a format monitor in a hook table.                                                                                                                                                             | `src/types.ts`            |
| `EnvironmentScope`              | type      | Environments live at server (global) or session scope, as hooks do.                                                                                                                                    | `src/types.ts`            |
| `EnvironmentValue`              | type      | A variable's state in a tmux environment.                                                                                                                                                              | `src/types.ts`            |
| `EventFireOptions`              | interface | The target whose tmux identity becomes the user event's payload.                                                                                                                                       | `src/types.ts`            |
| `EventWaitOptions`              | interface | The native filter and deadline for a one-shot event wait.                                                                                                                                              | `src/types.ts`            |
| `FormatMonitor`                 | interface | One monitor in the connected tmux daemon, owned by its creator.                                                                                                                                        | `src/types.ts`            |
| `FormatMonitorChange`           | interface | The previous and new sample with tmux's target attribution.                                                                                                                                            | `src/types.ts`            |
| `FormatMonitorDefinition`       | interface | The expression to sample, and whether all changes or only true changes fire.                                                                                                                           | `src/types.ts`            |
| `FormatMonitorInfo`             | interface | One stored monitor, including monitors created by other tools.                                                                                                                                         | `src/types.ts`            |
| `FormatMonitorScope`            | type      | The hook table that stores a monitor.                                                                                                                                                                  | `src/types.ts`            |
| `FormatMonitorTarget`           | type      | The target whose format tmux samples in the scope's session context.                                                                                                                                   | `src/types.ts`            |
| `HookEvent`                     | interface | Event output from a completed native wait.                                                                                                                                                             | `src/types.ts`            |
| `HookScope`                     | type      | The server, session, window, or pane table that holds a hook.                                                                                                                                          | `src/types.ts`            |
| `IfShellOptions`                | interface | How the condition is decided: by running it, or by expanding it.                                                                                                                                       | `src/types.ts`            |
| `JoinOptions`                   | interface | Options for joining a pane into another window.                                                                                                                                                        | `src/types.ts`            |
| `LocateTextOptions`             | interface | One capture's literal text lookup, with text admission and retained-match bounds.                                                                                                                      | `src/types.ts`            |
| `MenuEntry`                     | interface | One selectable line of a menu: its label, its shortcut, and what it runs.                                                                                                                              | `src/types.ts`            |
| `MenuItem`                      | type      | A menu entry, or a horizontal rule.                                                                                                                                                                    | `src/types.ts`            |
| `MoveWindowOptions`             | interface | Where a window is moved to, and what happens if something is already there.                                                                                                                            | `src/types.ts`            |
| `PasteBufferOptions`            | interface | Options for [`Pane.pasteBuffer`](#panepastebuffer).                                                                                                                                                    | `src/types.ts`            |
| `PaneCell`                      | interface | A terminal cell sampled from the pane application's grid.                                                                                                                                              | `src/types.ts`            |
| `PaneCellCapture`               | interface | One immutable reading of the pane application's grid, in screen order.                                                                                                                                 | `src/types.ts`            |
| `PaneCellColour`                | interface | The name and encoded value tmux reports for a grid colour.                                                                                                                                             | `src/types.ts`            |
| `PaneCellLink`                  | interface | OSC 8 hyperlink values from one cell.                                                                                                                                                                  | `src/types.ts`            |
| `PaneStability`                 | interface | Evidence that the selected fields agreed across an interval of sampled reads.                                                                                                                          | `src/types.ts`            |
| `PaneStabilityMetric`           | type      | Select which fields must agree across successive visible pane samples.                                                                                                                                 | `src/types.ts`            |
| `PaneStabilityOptions`          | interface | Timing and state selection for [`Pane.waitForStable`](#panewaitforstable).                                                                                                                             | `src/types.ts`            |
| `PaneStabilitySample`           | interface | The read of a visible pane that completed a stability wait.                                                                                                                                            | `src/types.ts`            |
| `PlannedOperation`              | type      | A tmux command that has been described but not run.                                                                                                                                                    | `src/types.ts`            |
| `NewSessionOptions`             | interface | What a new session starts as, and what it is grouped with.                                                                                                                                             | `src/types.ts`            |
| `NewWindowOptions`              | interface | Where a new window lands, and what runs in it.                                                                                                                                                         | `src/types.ts`            |
| `PaneCaptureObservation`        | interface | An immutable capture and the time interval in which it was read.                                                                                                                                       | `src/types.ts`            |
| `PaneCapturePolicy`             | type      | Screen selection and rendering for a pane observation.                                                                                                                                                 | `src/types.ts`            |
| `PaneCapturePredicate`          | type      | Match the presence or absence of literal text in the sampled screen.                                                                                                                                   | `src/types.ts`            |
| `PaneCaptureWaitOptions`        | interface | Timing and capture policy for [`Pane.waitForCapture`](#panewaitforcapture).                                                                                                                            | `src/types.ts`            |
| `PaneTextMatchOptions`          | interface | Timing and cancellation for an armed pane text match.                                                                                                                                                  | `src/types.ts`            |
| `PopupOptions`                  | interface | Size, placement and lifetime of a popup, which floats over the window rather than taking space from it.                                                                                                | `src/types.ts`            |
| `ProgramExit`                   | interface | How a program ended: an exit status or the signal that ended it.                                                                                                                                       | `src/types.ts`            |
| `ProgramOutput`                 | interface | The screen and scrollback at the time of a [`Program.output`](#programoutput) call.                                                                                                                    | `src/types.ts`            |
| `ProgramPlacement`              | type      | Where a program runs: a detached session of its own, a background window of the `from` pane's session, or a split beside the `from` pane, where a person sees it run.                                  | `src/types.ts`            |
| `ProgramResult`                 | interface | What [`Server.run`](#serverrun) reports once the program has ended or been stopped.                                                                                                                    | `src/types.ts`            |
| `ProgramStreamOptions`          | interface | Options for [`Program.stream`](#programstream) and [`Program.streamBytes`](#programstreambytes).                                                                                                       | `src/types.ts`            |
| `ProgramWaitOptions`            | interface | Options for [`Program.wait`](#programwait).                                                                                                                                                            | `src/types.ts`            |
| `RespawnOptions`                | interface | Whether a pane whose process is still alive may be restarted.                                                                                                                                          | `src/types.ts`            |
| `ResizeOptions`                 | interface | How far a pane boundary moves, and in which direction.                                                                                                                                                 | `src/types.ts`            |
| `ResizeWindowOptions`           | interface | How far a window's own size moves, or what it is set to outright.                                                                                                                                      | `src/types.ts`            |
| `RunOptions`                    | interface | How long [`Server.run`](#serverrun) lets a program run, and how to stop it early.                                                                                                                      | `src/types.ts`            |
| `RunShellOptions`               | interface | Where the shell command runs, and whether the call waits for it.                                                                                                                                       | `src/types.ts`            |
| `SaveBufferOptions`             | interface | How a paste buffer is written to a file.                                                                                                                                                               | `src/types.ts`            |
| `SendKeysOptions`               | interface | How the keys are interpreted before tmux delivers them.                                                                                                                                                | `src/types.ts`            |
| `ServerSnapshot`                | interface | An immutable view of the server at one instant.                                                                                                                                                        | `src/types.ts`            |
| `ServerCapabilities`            | interface | Feature decisions for one observed daemon, using the library's admission rules.                                                                                                                        | `src/types.ts`            |
| `SnapshotOptions`               | interface | Options for snapshots, session and window refreshes, daemon identity reads, and capability discovery.                                                                                                  | `src/types.ts`            |
| `SetEnvironmentOptions`         | interface | Options for writing a tmux environment variable.                                                                                                                                                       | `src/types.ts`            |
| `SetHookOptions`                | interface | Which hook table the binding is written to, and whether it replaces or adds.                                                                                                                           | `src/types.ts`            |
| `SetOptionOptions`              | interface | Options for writing a tmux option.                                                                                                                                                                     | `src/types.ts`            |
| `SplitOptions`                  | interface | Which side the new pane takes, how big it is, and what runs in it.                                                                                                                                     | `src/types.ts`            |
| `SpawnOptions`                  | interface | Where a program started by [`Server.spawn`](#serverspawn) runs, and what it gets.                                                                                                                      | `src/types.ts`            |
| `TmuxClientDetachedEvent`       | interface | Another client detached.                                                                                                                                                                               | `src/types.ts`            |
| `TmuxClientSessionChangedEvent` | interface | Another client switched sessions.                                                                                                                                                                      | `src/types.ts`            |
| `TmuxEvent`                     | type      | Anything a control-mode connection can deliver, as one discriminated union.                                                                                                                            | `src/types.ts`            |
| `TmuxEventStream`               | interface | A live stream of tmux control-mode events.                                                                                                                                                             | `src/types.ts`            |
| `TmuxExitEvent`                 | interface | The control-mode connection is ending.                                                                                                                                                                 | `src/types.ts`            |
| `TmuxFormatSupport`             | interface | Availability of a known format field on the daemon that answered.                                                                                                                                      | `src/types.ts`            |
| `TmuxLayoutChangeEvent`         | interface | A window's layout changed.                                                                                                                                                                             | `src/types.ts`            |
| `TmuxMessageEvent`              | interface | tmux reported a message, or an error in its configuration.                                                                                                                                             | `src/types.ts`            |
| `TmuxOutputEvent`               | interface | A pane produced output.                                                                                                                                                                                | `src/types.ts`            |
| `TmuxPaneFlowEvent`             | interface | tmux paused or resumed output for a pane that fell behind.                                                                                                                                             | `src/types.ts`            |
| `TmuxPaneModeChangedEvent`      | interface | A pane entered or left a mode such as copy mode.                                                                                                                                                       | `src/types.ts`            |
| `TmuxPasteBufferEvent`          | interface | A paste buffer was written or deleted.                                                                                                                                                                 | `src/types.ts`            |
| `TmuxReconnectedEvent`          | interface | The connection dropped and was reopened.                                                                                                                                                               | `src/types.ts`            |
| `TmuxReconnectingEvent`         | interface | The connection dropped and a replacement is being opened.                                                                                                                                              | `src/types.ts`            |
| `TmuxSessionEvent`              | interface | The attached session changed, or a session was renamed.                                                                                                                                                | `src/types.ts`            |
| `TmuxSessionWindowChangedEvent` | interface | A session's active window changed.                                                                                                                                                                     | `src/types.ts`            |
| `TmuxSessionsChangedEvent`      | interface | The set of sessions changed.                                                                                                                                                                           | `src/types.ts`            |
| `TmuxUnknownEvent`              | interface | A notification this version of the package does not model.                                                                                                                                             | `src/types.ts`            |
| `TmuxVersion`                   | interface | The tmux version a server is running.                                                                                                                                                                  | `src/types.ts`            |
| `TmuxVersionProbe`              | interface | The version a new session would use, and which tmux reported it.                                                                                                                                       | `src/types.ts`            |
| `TmuxWindowLifecycleEvent`      | interface | A window was added, closed, or linked into or out of a session.                                                                                                                                        | `src/types.ts`            |
| `TmuxWindowPaneChangedEvent`    | interface | The active pane of a window changed.                                                                                                                                                                   | `src/types.ts`            |
| `TmuxWindowRenamedEvent`        | interface | A window was renamed.                                                                                                                                                                                  | `src/types.ts`            |
| `TextLocation`                  | interface | Zero-based UTF-16 positions in the returned capture lines joined with LF.                                                                                                                              | `src/types.ts`            |
| `TextLocatorObservation`        | interface | An immutable sample owned by a locator result, without live actions or observer continuity.                                                                                                            | `src/types.ts`            |
| `TextLocatorResult`             | type      | Only a unique result exposes a strict single match.                                                                                                                                                    | `src/types.ts`            |
| `UserEventName`                 | type      | An application event name accepted by tmux's `set-hook -E`.                                                                                                                                            | `src/types.ts`            |
| `WatchOptions`                  | interface | Options for [`Server.watch`](#serverwatch), a notification-only observer.                                                                                                                              | `src/types.ts`            |
| `WindowTarget`                  | type      | A relative direction, or any window target tmux accepts.                                                                                                                                               | `src/types.ts`            |
| `WorkaroundAvailability`        | interface | A library workaround and whether it applies to the observed daemon.                                                                                                                                    | `src/types.ts`            |
| `WorkaroundId`                  | type      | Version-specific defects the library refuses or repairs.                                                                                                                                               | `src/types.ts`            |
| `WorkaroundRecord`              | interface | A defect of specific releases that the package refuses or repairs.                                                                                                                                     | `src/types.ts`            |
| `PaneCursorProblem`             | type      | Problem preventing a cursor from reading the current tail stream.                                                                                                                                      | `src/pane_tail.ts`        |
| `PaneTailChange`                | type      | Reason a wait for pane tail output returned.                                                                                                                                                           | `src/pane_tail.ts`        |
| `PaneTailEndReason`             | type      | Cause that ended a live [`PaneTail`](#panetail) stream.                                                                                                                                                | `src/pane_tail.ts`        |
| `PaneTailOptions`               | interface | Retention for a live pane text tail.                                                                                                                                                                   | `src/pane_tail.ts`        |
| `PaneTailRead`                  | interface | Text retained after a cursor and any loss before it.                                                                                                                                                   | `src/pane_tail.ts`        |
| `LibTmuxError`                  | class     | The base of every error this library raises.                                                                                                                                                           | `src/errors.ts`           |
| `LibTmuxErrorCode`              | type      | Every value `LibTmuxError.code` can hold.                                                                                                                                                              | `src/errors.ts`           |
| `MultipleMatchesError`          | class     | A selection that required exactly one match found several.                                                                                                                                             | `src/errors.ts`           |
| `MultipleObjectsError`          | class     | A lookup that required one object found several.                                                                                                                                                       | `src/errors.ts`           |
| `NoMatchError`                  | class     | A selection that required exactly one match found none.                                                                                                                                                | `src/errors.ts`           |
| `ObjectNotFoundError`           | class     | A lookup that required one object found none.                                                                                                                                                          | `src/errors.ts`           |
| `PaneCaptureWaitError`          | class     | A failed pane capture wait, with its original cause and latest sample.                                                                                                                                 | `src/errors.ts`           |
| `QueryValidationError`          | class     | Criteria that could not be evaluated, rejected before any command ran.                                                                                                                                 | `src/errors.ts`           |
| `TmuxBatchError`                | class     | A batch stopped during its commands, its final snapshot, or result resolution.                                                                                                                         | `src/errors.ts`           |
| `TmuxCommandError`              | class     | A tmux command that exited non-zero.                                                                                                                                                                   | `src/errors.ts`           |
| `TmuxEndpointFailure`           | type      | What the tmux client established about the server during a failed invocation.                                                                                                                          | `src/errors.ts`           |
| `TmuxServerRestartedError`      | class     | A handle outlived the daemon that issued its id.                                                                                                                                                       | `src/errors.ts`           |
| `TmuxTransportError`            | class     | A command did not complete, and this is how far it got.                                                                                                                                                | `src/errors.ts`           |
| `TmuxTransportErrorKind`        | type      | What went wrong between this process and tmux, as opposed to inside tmux.                                                                                                                              | `src/errors.ts`           |
| `OutputLostError`               | class     | A program's output copy ended early or a pane text match lost continuity.                                                                                                                              | `src/errors.ts`           |
| `ProgramStartError`             | class     | A program never ran: `argv[0]` was not found on its `PATH` or is not an executable file, or its `startDirectory` could not be entered.                                                                 | `src/errors.ts`           |
| `ProgramStartFailure`           | type      | Why a program never ran.                                                                                                                                                                               | `src/errors.ts`           |
| `ServerNotLocalError`           | class     | An option needs a tmux server that shares this process's temporary directory, and a file its shell wrote there never arrived: the server is on another machine, in a container, or under another user. | `src/errors.ts`           |
| `StreamLimitError`              | class     | A program's stream copy reached `maxStreamBytes` and stopped.                                                                                                                                          | `src/errors.ts`           |
| `UnsupportedCellCaptureError`   | class     | Cell capture requires a qualified native export and its bounded local transport.                                                                                                                       | `src/errors.ts`           |
| `VersionTooLowError`            | class     | A tmux too old for the operation, or a version libtmux does not recognize.                                                                                                                             | `src/errors.ts`           |
| `WaitTimeoutError`              | class     | A wait reached its deadline with the condition still unmet.                                                                                                                                            | `src/errors.ts`           |
| `CommandOptions`                | interface | What every command accepts, whichever handle it is called on.                                                                                                                                          | `src/common.ts`           |
| `DeliveryStatus`                | type      | How far a command got before something interrupted it.                                                                                                                                                 | `src/common.ts`           |
| `PaneId`                        | type      | A pane ID in tmux's `%n` form.                                                                                                                                                                         | `src/common.ts`           |
| `PaneIdInput`                   | type      | Raw pane-ID text or an authenticated pane ID.                                                                                                                                                          | `src/common.ts`           |
| `SessionId`                     | type      | A session ID in tmux's `$n` form.                                                                                                                                                                      | `src/common.ts`           |
| `SessionIdInput`                | type      | Raw session-ID text or an authenticated session ID.                                                                                                                                                    | `src/common.ts`           |
| `TmuxInvocationObserver`        | type      | Called once per tmux invocation, after it answers or fails.                                                                                                                                            | `src/common.ts`           |
| `TmuxInvocationReport`          | interface | What one tmux invocation cost and how it ended.                                                                                                                                                        | `src/common.ts`           |
| `TmuxId`                        | type      | A tmux object ID authenticated for one object kind.                                                                                                                                                    | `src/common.ts`           |
| `TmuxIdInput`                   | type      | Raw text or an already-authenticated ID of the expected kind.                                                                                                                                          | `src/common.ts`           |
| `TmuxIdKind`                    | type      | Which of tmux's three id spaces an id belongs to.                                                                                                                                                      | `src/common.ts`           |
| `WindowId`                      | type      | A window ID in tmux's `@n` form.                                                                                                                                                                       | `src/common.ts`           |
| `WindowIdInput`                 | type      | Raw window-ID text or an authenticated window ID.                                                                                                                                                      | `src/common.ts`           |
| `OptionScope`                   | type      | Which table an option is read from or written to.                                                                                                                                                      | `src/constants.ts`        |
| `PaneDirection`                 | type      | Which side of the current pane a split puts the new one on.                                                                                                                                            | `src/constants.ts`        |
| `ResizeAdjustmentDirection`     | type      | Which edge a resize moves, in tmux's own terms.                                                                                                                                                        | `src/constants.ts`        |
| `WindowDirection`               | type      | Where a new window lands relative to the one it was created from.                                                                                                                                      | `src/constants.ts`        |
| `LibTmuxException`              | alias     | Deprecated: Use `LibTmuxError`.                                                                                                                                                                        | `src/errors.ts`           |
| `ObjectDoesNotExist`            | alias     | Deprecated: Use `ObjectNotFoundError`.                                                                                                                                                                 | `src/errors.ts`           |
| `MultipleObjectsReturned`       | alias     | Deprecated: Use `MultipleObjectsError`.                                                                                                                                                                | `src/errors.ts`           |
| `VersionTooLow`                 | alias     | Deprecated: Use `VersionTooLowError`.                                                                                                                                                                  | `src/errors.ts`           |
| `WaitTimeout`                   | alias     | Deprecated: Use `WaitTimeoutError`.                                                                                                                                                                    | `src/errors.ts`           |
| `TmuxServerRestarted`           | alias     | Deprecated: Use `TmuxServerRestartedError`.                                                                                                                                                            | `src/errors.ts`           |
| `ShellCommandOptions`           | interface | Options for a framed command in an existing pane shell.                                                                                                                                                | `src/shell-command.ts`    |
| `HookBindingName`               | type      | A hook name or one indexed element of a built-in hook.                                                                                                                                                 | `src/types.ts`            |
| `HookName`                      | type      | A built-in hook or a user hook named with tmux's `@` prefix.                                                                                                                                           | `src/types.ts`            |
| `NativeHookName`                | type      | A built-in hook available at a scope on at least one supported tmux release.                                                                                                                           | `src/types.ts`            |
