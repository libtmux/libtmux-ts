# Find your way around `Server`

A tmux server does a great many things, so [`Server`](api.md#server) has a
great many members. They fall into a few groups.

## Connecting

`new Server()` passes tmux no socket unless
`LIBTMUX_SOCKET_PATH` or `LIBTMUX_SOCKET` is set, and `ServerOptions`
names another with `socketName` or `socketPath`, which the variables never
override. One liveness check answers `false` when nothing is listening, where
the other rejects with tmux's reason. A restart on the same socket puts a
different daemon there, which the daemon identity tells apart. The
control-mode methods need tmux 3.7, each shows up in tmux as an attached
client while it is open, and each refuses a server built with an `engine`.

- Alive: [`Server.isAlive`](api.md#serverisalive), [`Server.checkAlive`](api.md#servercheckalive)
- Version: [`Server.version`](api.md#serverversion), [`Server.probeVersion`](api.md#serverprobeversion), [`Server.versionAtLeast`](api.md#serverversionatleast), [`Server.formatSupport`](api.md#serverformatsupport)
- Daemon: [`Server.daemonIdentity`](api.md#serverdaemonidentity)
- Built from: [`Server.socketName`](api.md#serversocketname), [`Server.socketPath`](api.md#serversocketpath),
  [`Server.configFile`](api.md#serverconfigfile), [`Server.colors`](api.md#servercolors), [`Server.tmuxBin`](api.md#servertmuxbin)
- Compare: `Server.equals`
- Describe: `Server.toString`
- Control mode: [`Server.watch`](api.md#serverwatch), [`Server.connect`](api.md#serverconnect),
  [`Server.withConnection`](api.md#serverwithconnection)

## Finding one thing

The existence check takes an exact name and answers
`false` when no server is running. To get the object, read a
[`Selection`](api.md#selection) and ask it for one: `one` throws `NoMatchError` or
`MultipleMatchesError` unless exactly one member matches, `oneOrUndefined`
answers `undefined` when none does and still throws `MultipleMatchesError`
for several, and `first` answers `undefined` for no match and takes the head
of several.

- Exists: [`Server.hasSession`](api.md#serverhassession)
- One: [`Selection.one`](api.md#selectionone), [`Selection.oneOrUndefined`](api.md#selectiononeorundefined),
  [`Selection.first`](api.md#selectionfirst)

## Listing everything

Each listing resolves to a [`Selection`](api.md#selection), reads
tmux afresh, and rejects when the server cannot be reached, so an outage does
not read as an empty server. Calling several in a row describes several
different instants; a snapshot reads all of them at one instant, which is
cheaper and consistent.

- Listings: [`Server.sessions`](api.md#serversessions), [`Server.windows`](api.md#serverwindows),
  [`Server.panes`](api.md#serverpanes), [`Server.clients`](api.md#serverclients)
- At one instant: [`Server.snapshot`](api.md#serversnapshot)

## Querying things and getting around

A [`Selection`](api.md#selection) answers
synchronously and issues no tmux command; it describes the instant it was
read. Its `where` throws `VersionTooLowError` when a criterion names a field
the running tmux lacks. Moving between levels reads nothing either: each step
resolves against the snapshot its handle came from, and the way up and across
answers `undefined` when nothing is there.

- Narrow: [`Selection.where`](api.md#selectionwhere), [`Selection.filter`](api.md#selectionfilter)
- Ask: [`Selection.exists`](api.md#selectionexists), [`Selection.count`](api.md#selectioncount)
- By index: [`Selection.at`](api.md#selectionat)
- Leave the selection: [`Selection.map`](api.md#selectionmap), [`Selection.toArray`](api.md#selectiontoarray)
- Down: [`Session.windows`](api.md#sessionwindows), [`Session.panes`](api.md#sessionpanes), [`Window.panes`](api.md#windowpanes)
- Up: [`Pane.window`](api.md#panewindow), [`Pane.session`](api.md#panesession), [`Window.session`](api.md#windowsession)
- Across: [`Session.activeWindow`](api.md#sessionactivewindow), [`Session.activePane`](api.md#sessionactivepane),
  [`Window.activePane`](api.md#windowactivepane)

## Changing things

A new session is detached and resolves to its handle,
and a kill terminates the server and every session on it. A batch runs
mutations planned through a handle's `plan`, such as [`Session.plan`](api.md#sessionplan), in
order and resolves each to what it made, all from one final snapshot. It is
not atomic: tmux stops at the first failure and leaves everything before it
applied. A raw [`Server.cmd`](api.md#servercmd) call can reject with
`TmuxCommandError`, which carries tmux's stderr. Batch validation
throws its own error. A later failure gives `TmuxBatchError` with the
original failure and the count of successful command replies.

[`Server.newSession`](api.md#servernewsession), [`Server.kill`](api.md#serverkill), and [`Server.batch`](api.md#serverbatch)

## Running a program

A program gets a pane of its own with a real
terminal, and no shell parses its `argv`. One method resolves with what the
program printed once it ends; the other returns the running [`Program`](api.md#program),
which owns its pane and ends and removes it on `await using` or
[`Program.kill`](api.md#programkill). Both need tmux 3.8 and reject with
`VersionTooLowError` below it.

[`Server.run`](api.md#serverrun) and [`Server.spawn`](api.md#serverspawn)

## Options and hooks

Reads cover the server's own options, with the values
it inherits added on request. The defaults that sessions and windows inherit
take a `"session"` or `"window"` scope, and unsetting falls back to tmux's
built-in value. Hooks read as a map from name to commands, and setting one
replaces its commands unless `append` is set. `getEnvironment` answers
`undefined` when tmux carries no entry, and where `unsetEnvironment` drops an
entry, `removeEnvironment` keeps it and marks it for removal from the
processes tmux starts.

- Server options: [`Server.showOptions`](api.md#servershowoptions),
  [`Server.showResolvedOptions`](api.md#servershowresolvedoptions), [`Server.setOption`](api.md#serversetoption),
  [`Server.unsetOption`](api.md#serverunsetoption)
- Inherited defaults: [`Server.showGlobalOptions`](api.md#servershowglobaloptions),
  [`Server.setGlobalOption`](api.md#serversetglobaloption), [`Server.unsetGlobalOption`](api.md#serverunsetglobaloption)
- Hooks: [`Server.showHooks`](api.md#servershowhooks), [`Server.setHook`](api.md#serversethook),
  [`Server.unsetHook`](api.md#serverunsethook)
- Environment: [`Server.showEnvironment`](api.md#servershowenvironment), [`Server.getEnvironment`](api.md#servergetenvironment),
  [`Server.setEnvironment`](api.md#serversetenvironment), [`Server.unsetEnvironment`](api.md#serverunsetenvironment),
  [`Server.removeEnvironment`](api.md#serverremoveenvironment)

## Everything else tmux keeps

A paste buffer reads as lines or as untouched
bytes, is stored from a string, is fed through stdin when the data is large
or binary, or is written by tmux to a file. A shell command returns the lines
it printed, and a condition runs a tmux command when a shell test succeeds.
Planned window layouts are checked before anything is created.

- Buffers: [`Server.listBuffers`](api.md#serverlistbuffers), [`Server.showBuffer`](api.md#servershowbuffer),
  [`Server.showBufferBytes`](api.md#servershowbufferbytes), [`Server.setBuffer`](api.md#serversetbuffer),
  [`Server.loadBuffer`](api.md#serverloadbuffer), [`Server.saveBuffer`](api.md#serversavebuffer),
  [`Server.deleteBuffer`](api.md#serverdeletebuffer)
- Configuration: [`Server.sourceFile`](api.md#serversourcefile), [`Server.listCommands`](api.md#serverlistcommands),
  [`Server.validateLayouts`](api.md#servervalidatelayouts)
- Shell: [`Server.runShell`](api.md#serverrunshell), [`Server.ifShell`](api.md#serverifshell)

## Things that need a terminal

Popups, menus, and choosers draw on an
attached client, so they live on the pane they open over rather than on the
server. With no client attached, the popup and the menu reject because tmux
has no current client, while the chooser and search modes do nothing and
report success.

[`Pane.displayPopup`](api.md#panedisplaypopup), [`Pane.displayMenu`](api.md#panedisplaymenu), [`Pane.chooseTree`](api.md#panechoosetree),
[`Pane.chooseBuffer`](api.md#panechoosebuffer), and [`Pane.findWindow`](api.md#panefindwindow)

Anything tmux can do that is not here is reachable through
[`Server.cmd`](api.md#servercmd), which runs one command and resolves to the lines it
printed, or [`Server.pipeline`](api.md#serverpipeline), which runs several in order and is not
atomic.
