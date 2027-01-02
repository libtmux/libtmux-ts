# Contracts

The [README](../README.md) shows how to run each operation. This guide covers
what callers can rely on, from snapshot consistency to recovery after a failed
command.

Look up individual methods in the
[API reference](https://libtmux.org/ts/reference/).

<!-- toc -->

- [Snapshots and handles](#snapshots-and-handles)
- [Pane groups](#pane-groups)
- [Text locations](#text-locations)
- [Querying](#querying)
- [Operations](#operations)
- [Handles and options](#handles-and-options)
- [Batching](#batching)
- [Waiting and recipes](#waiting-and-recipes)
- [Program runs](#program-runs)
- [Shell commands](#shell-commands)
- [Pane output and history fields](#pane-output-and-history-fields)
- [Pane waits](#pane-waits)
- [Watching](#watching)
- [Observing](#observing)
- [Deadlines and cancellation](#deadlines-and-cancellation)
- [Concurrency and engines](#concurrency-and-engines)
- [Options and environments](#options-and-environments)
- [Errors](#errors)
- [Entry points and testing](#entry-points-and-testing)
- [tmux versions](#tmux-versions)
- [Dependencies](#dependencies)
- [Documentation gates](#documentation-gates)

<!-- /toc -->

## Snapshots and handles

[`server.sessions()`](https://libtmux.org/ts/reference/server-server-sessions/), [`windows()`](https://libtmux.org/ts/reference/server-server-windows/), [`panes()`](https://libtmux.org/ts/reference/server-server-panes/), and [`clients()`](https://libtmux.org/ts/reference/server-server-clients/) each take a
fresh snapshot. To read several collections at the same instant, take one
`snapshot()` and use its collections.

Each attempt reads the daemon identity and four listings in one tmux invocation.
If the daemon changes, or tmux leaves a row empty or stops expanding it between
fields, the library can discard the attempt and repeat the whole read once.

A second interruption fails the call. The library never combines rows from
different attempts.

To read one handle at a later instant rather than re-acquiring everything, call
`refreshed()`.

It answers with a _new_ handle and leaves the receiver alone, so the snapshot
you already hold keeps agreeing with itself — a handle that advanced in place
would leave `where({ name: "old" })` matching an object whose `name` had become
`"new"`.

A window keeps its placement, so one linked into two sessions stays on the one
you resolved.

Absence has two spellings, and each means one thing. A field tmux gave no value
reads `null`, because the row holds the field and the field is empty.

A relation or lookup with nothing to answer, such as `pane.window`,
`session.activePane` or `Selection.first()`, answers `undefined`, because there
is no object.

## Pane groups

`PaneSet` copies and freezes its ordered pane list. Repeated handles remain
separate slots. Its `capture` and `sendKeys` methods use the ordinary guarded
pane operations and retain their native command results and original errors.

Neither method is an atomic snapshot or multi-pane transaction.

`concurrency` defaults to four workers per call and `maxTargets` to 1024 slots.
Both must be positive safe integers; excess targets raise `RangeError` before
effects. Empty groups return an empty array.

Concurrent calls each have their own worker bound. A slow active call retains
its worker until it settles; queued targets are claimed in input order as
workers become available.

Native `signal` and `timeoutMs` options apply to each dispatched invocation. The
deadline does not include time queued by the group and is not an overall group
deadline. Pre-cancelled slots are `skipped` with `not_started` delivery.

A conclusive command refusal is `failed`; an interrupted submitted invocation
with uncertain delivery is `unknown`. Every started call settles before the
group returns. The group never retries input or closes borrowed servers.

Custom engines retain their existing cancellation obligations.

The result array, slot records, pane references, capture lines and command
results are immutable. Original error objects retain their identity and are not
frozen by the group.

Values remain available in memory while retained; the group supplies no
persistent storage, serialization format, replay or missed-output recovery.
Captured text contains no terminal-column positions.

## Text locations

`Pane.locateText` captures once and returns literal matches with the immutable
observation that supplied them.

The observation retains the native pane reference, capture selection and a
before/after interval in this controller's monotonic clock. It retains no signal
or live action.

A redraw, reconnect or pane removal cannot change the retained value; a new call
takes a new sample. Capture errors and cancellation causes propagate unchanged.

`status` is `missing`, `unique` or `ambiguous`. Only `unique` exposes `match`.
Matching is case-sensitive and performs no Unicode normalization. Overlapping
matches count.

Literal LF matches across returned capture lines; the text is exactly those
lines joined with LF, including the ordinary capture policy that removes
trailing blank lines.

`joinWrapped` also retains trailing spaces, so a literal spanning returned lines
must include any padding before the LF. Line indices refer to returned lines,
and offsets count UTF-16 code units with exclusive ends.

They are not terminal rows or columns. Explicitly requested escape sequences
count as returned text units.

`maxTextCodeUnits` defaults to 1,048,576 and `maxMatches` to 1024. Both must be
positive safe integers; an empty literal refuses before capture. A literal or
capture over the text limit raises `RangeError`, never a false missing result.

The text limit admits input to matching and retention; the existing capture
transport allocates its output first, so this is not a transport memory limit.

At most `maxMatches` locations are retained. One additional match establishes
truncation and ambiguity, even when the retained limit is one.
`matchCountAtLeast` is exact unless `truncated` is true.

The helper does not promise persistence, serialization, automatic refresh or
application readiness.

## Querying

Use `one({ id })` to find a handle again and `{ session: { is: { id } } }` to
scope a query to a session. Use [operators and relations](queries.md#operators-strings-andornot-regular-expressions-and-relations)
to search by the fields you know.

To save a query or accept one from a caller, use `encodeWhereDocument` and
[`decodeWhereDocument`](https://libtmux.org/ts/reference/selection-decodewheredocument/).

The [criteria reference](criteria.md) lists the fields for each kind of
handle. The field names come from tmux's `format.c`.

Criteria take decoded values as well as wire text. A non-null decoded value
lowers to its exact wire spelling.

A `null` criterion instead matches every value that field's decoder treats as
absent or invalid, including an empty typed field and a time reported as `0`.

Serialized bytes use stable tmux field names and text values; a decoded
`WhereDocumentV1` restores camelCase criteria names. The same type therefore
covers what you write and what comes back.

A numeric criterion takes any `number`, and a value that is not an exact integer
— `NaN`, an infinity, a fraction, an unsafe integer — raises
[`QueryValidationError`](https://libtmux.org/ts/reference/errors-queryvalidationerror/)
naming the field it was written under.

That check is at the boundary rather than in the type because the type cannot
see a number that arrived at runtime, and making the literal case pay for the
runtime one cost every correct query a `safeInteger` call.

`SafeInteger` is what decoded fields carry, so a value read off a handle is
already proven exact.

`safeInteger` authenticates one from elsewhere and throws when it is not, and
`isSafeInteger` narrows without throwing — useful where you want the refusal at
the point the value arrives rather than at the query.

A criterion is spelled like the handle accessor it filters, so a pane reads
`pane.currentCommand` and filters on `currentCommand`. Only the serialized name
is fixed by the schema.

A field keeps its prefix in the rare case where dropping it would shadow a
relation: `sessionWindows` is a window count, `windows` is the windows
themselves.

Fields that carry one value for the whole server — `serverVersion`,
`serverPid`, `serverSocketPath` — are readable on a handle but are not
criteria, since filtering rows by one would match all of them or none.

## Operations

[`zoom`](https://libtmux.org/ts/reference/pane-pane-zoom/) and
[`unzoom`](https://libtmux.org/ts/reference/pane-pane-unzoom/) set a
state rather than flipping one. tmux offers only `resize-pane -Z`, which
toggles, so each call asks tmux to evaluate `#{window_zoomed_flag}` and toggle
in the same command — idempotent, one invocation, and no window in which someone
else's resize changes the answer between the read and the write.

Any ordinary `resize` unzooms first, so a size and a zoom cannot both hold.

A window's placement is measured from the session's selected window, since the
command addresses the session.

[`shellCommand`](mutations.md#shellcommand-run-something-other-than-the-shell)
replaces the default shell. When the command exits, the pane closes unless
`remain-on-exit` keeps it open.

Two daemons can both have a window named by `@1`. Passing a handle from a
different server raises `TypeError`. A bare id carries no server identity.

A handle names a placement, because one window can sit in two sessions at once.

Moving a window leaves the handle pointing at a placement that no longer exists,
so read the moved window back from a fresh snapshot instead of reusing the
handle that moved it.

[Popups, menus and choosers](mutations.md#panedisplaypopup-and-the-choosers-need-a-client)
need an attached client. A popup or menu resolves when the user dismisses it.
A chooser resolves when it opens. Bind a tmux command to act on the selection.

## Handles and options

Use the new handle returned by `refreshed()`. The old handle still describes
its original snapshot. `equals()` compares the connection, daemon generation
and tmux id. Use `sameTmuxIdAs()` to compare just the ids.

A call refuses an options bag it cannot honour. A key the call does not declare,
or a value of the wrong kind, is a `TypeError` naming the call and the option,
and tmux is never reached.

A call that answers with a promise rejects with it; a constructor, a `plan`
builder and a stream throw it. An option set to `undefined` counts as absent.

For `CaptureOptions`, `CaptureRowsOptions`, and `LocateTextOptions`, `start` and
`end` accept safe integers or `"-"`.

`showOptions()` returns the settings on the object itself. Use
`showResolvedOptions()` to include inherited settings. A session inherits the
global session table.

A window inherits the global window table, and a pane inherits through its
window. The closest setting wins.

This session inherits its history limit. Only the second read finds it.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  await server.setGlobalOption("session", "history-limit", "4000");
  const local = await session.showOptions();
  const effective = await session.showResolvedOptions();
  console.log(local.get("history-limit")); // undefined
  console.log(effective.get("history-limit")); // "4000"
});
```

To read or change the defaults, use
[`Server.showGlobalOptions`](https://libtmux.org/ts/reference/server-server-showglobaloptions/),
[`setGlobalOption`](https://libtmux.org/ts/reference/server-server-setglobaloption/)
or
[`unsetGlobalOption`](https://libtmux.org/ts/reference/server-server-unsetglobaloption/).

Pass `"session"` for `history-limit` and `default-shell`, or `"window"` for
`remain-on-exit`.

Use
[`Pane.pipeTo`](https://libtmux.org/ts/reference/pane-pane-pipeto/) to
stream pane output to a command and
[`Server.saveBuffer`](https://libtmux.org/ts/reference/server-server-savebuffer/)
to write a buffer directly to a file.

The option maps preserve spaces and asterisks in user option names. tmux's
line-based listing cannot delimit a user option name containing a newline.

## Batching

Creating things one at a time costs two tmux invocations per mutation: one runs
its command and one captures the snapshot needed to find what it made.

That second one is what turns the id into a handle — tmux prints the new id, but
a handle is only meaningful inside a consistent graph, and acquiring one is the
whole server.

A batch shares a single final snapshot across all of its mutations, so twelve
windows cost 14 invocations rather than 25 — twenty-four against thirteen for
the creations themselves, plus in each case the one query that reads the result
back.

[The benchmarks](benchmarks.md) measure both. The invocation counts hold
anywhere; the snapshot's wall-clock grows with the server, at about 1.6 ms per
pane on the machine that page reports.

Batch validation throws its own error before any of the planned commands run.
An invalid deadline or a plan for a different server fails here.

A failure after validation throws `TmuxBatchError`. Its `phase` is `"command"`,
`"snapshot"` or `"resolve"`, and `cause` keeps the original failure. `applied`
counts commands that replied successfully.

A failed snapshot or resolver reports the full count.

A command can take effect before its failure is reported. Check `delivery`
on a `TmuxTransportError` cause and inspect what survived before retrying the
batch.

For a command this package does not model, or one whose output you want raw,
[`pipeline`](https://libtmux.org/ts/reference/server-server-pipeline/)
takes arguments and returns a result per command, in order — so a creating
command's `-P -F` lands where you asked for it and a silent command retains its
[place in the results](mutations.md#serverpipeline-raw-arguments-one-result-each).

`pipeline` stops at the first failure and leaves earlier changes applied.
A tmux refusal can give a `TmuxCommandError` for the failed command. Take a
`snapshot()` afterwards when you need to know what survived.

Each command is a separate tmux invocation. Arbitrary command output has no
delimiter that a command alias cannot replace or print, so one combined stream
cannot promise positional results.

## Waiting and recipes

Name the session to watch when reading pane output.

Structural notifications — a window opening, a session renaming — reach a
control client wherever it is attached, but tmux sends pane output only for the
session that client attached to, and an untargeted `watch()` lands on whichever
session tmux considers current.

On a server with one session that is the one you meant; on a server with two it
is silence and no error.

A pane echoes what is typed into it, so waiting for text that also appears in
the keys you just sent matches the echo rather than the output. Wait for
something the command prints.

[`capture()`](https://libtmux.org/ts/reference/pane-pane-capture/)
reads the visible pane; pass `start` to reach into the scrollback.

`sendKeys` presses Enter unless you say otherwise, and takes keys literally with
`{ literal: true }` when the text could be read as a tmux key name.

The keys and the Enter travel as two commands in one tmux invocation, so nothing
interleaves between them and tmux resolves each against the pane as it finds it
— a key that leaves copy mode is followed by an Enter the pane itself receives.

## Program runs

`Server.run` and `Server.spawn` start `argv` in a pane of its own and type
nothing into it.

- One tmux command list starts the program and waits for its exit, so tmux
  cannot see the exit before the exit watch exists.
- A shell wrapper waits 50 ms after the program exits to give tmux time
  to read the last output. [Some captures](#the-end-race) still lacked lines
  with that delay.
- `kill()` sends SIGTERM, then SIGKILL, to every process group on the program's
  terminal, and returns once tmux has reaped the program or two seconds after
  the SIGKILL.
- Every run and spawn holds a lease that the caller renews, unless
  `orphanAfterMs` is `null`. Should the caller die, tmux ends the program and
  removes its pane.
- The wrapper writes an end mark before the wait. When tmux misses the
  mark, `lostEnd` says the output may be incomplete even if the program
  exited successfully.

| tmux          | Program runs         | Why                                                                |
| ------------- | -------------------- | ------------------------------------------------------------------ |
| 3.8 and newer | Supported            | `wait-for -E` reports the exit; the pipe closes when the pane dies |
| 3.7 to 3.7c   | `VersionTooLowError` | No `wait-for -E`; a remain-on-exit pane never closes its pipe      |
| 3.3a to 3.6b  | `VersionTooLowError` | Also: `history-limit` does not reach an existing pane              |

`Server.capabilities` reports these rows as `program-argv` and `program-owned`,
and `Pane.waitForExit` as `pane-exit-event`;
[Running programs](programs.md#servercapabilities-check-what-this-tmux-supports)
maps each ID to its APIs.

tmux 3.8
[added `wait-for -E`](https://github.com/tmux/tmux/blob/3.8/CHANGES#L82-L83),
and its `server_destroy_pane`
[closes the pipe](https://github.com/tmux/tmux/blob/3.8/server-fn.c#L375-L380)
whatever `remain-on-exit` says. tmux 3.7
[applies a changed `history-limit` to existing panes](https://github.com/tmux/tmux/blob/3.8/CHANGES#L491-L492).

In one local run (no checked-in reproducer), a `remain-on-exit` fallback on
tmux 3.4 (polling `pane_dead`, then capturing from `"-"`) lost trailing output
in 98 of 120 concurrent `seq 1 1500; exit 5` runs (4 at a time), so the 3.8
refusal stays.

What each outcome looks like to a caller:

| What happened                                                      | What the caller sees                                                                                                                |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| The program ended                                                  | `exitCode`, or `signalCode` with `exitCode` null when a signal ended it                                                             |
| Its output's start scrolled past `historyLimit`                    | `lostStart`, always true in a pane that [keeps no history](#output-and-streams)                                                     |
| tmux missed the end mark                                           | `lostEnd`; `stream()` ends with `OutputLostError`                                                                                   |
| The pane is lower than when the program started                    | `lostEnd`; `stream()` loses nothing                                                                                                 |
| The stream copy reached `maxStreamBytes`                           | `stream()` ends with `StreamLimitError`; the program runs on                                                                        |
| `run`'s `timeoutMs` passed                                         | `timedOut`, with the output so far                                                                                                  |
| The separate stderr was longer than `maxStderrBytes`               | `stderrLostStart`, with the last bytes in `stderr`                                                                                  |
| `argv[0]` cannot run, or `startDirectory` cannot be entered        | `ProgramStartError` from `run`, `wait()` and `stream()`, with `reason` and a shell's `exitCode`, 127 or 126                         |
| `signal` fired                                                     | `TmuxTransportError` of kind `cancelled`, whose `delivery` says whether it had started                                              |
| tmux did not say in ten seconds or `timeoutMs` that it runs        | `TmuxTransportError` of kind `timeout`. The program may have run. The pane is removed unless `keep` is set.                         |
| The pane is not the one made for the program                       | `LibTmuxError`, which names it. Nothing is started or removed there.                                                                |
| tmux stopped answering during the start                            | `TmuxTransportError`, and its message names [what may remain](#starting-the-program)                                                |
| The pane was killed from outside, its server with it or not        | `ObjectNotFoundError` from `wait()`, `output()` and `run`; the program is hung up, and one that ignores SIGHUP runs on              |
| Someone respawned the program's pane with another command          | `ObjectNotFoundError` from `wait()`, `output()`, `stream()`, `streamBytes()` and `run`; `kill()` and the lease leave the pane alone |
| The caller died                                                    | tmux ends the program within `orphanAfterMs`, [but for one case](#when-the-caller-dies)                                             |
| `input`, `stream` or `separateStderr` with a tmux server elsewhere | `ServerNotLocalError`, before the program starts                                                                                    |

What a run does not do:

- `output` is the terminal's rendering: escapes are applied, NUL and other
  control bytes are dropped, and wrapped lines are joined. `spawn` with
  `stream: true` yields what the program wrote, escapes included.
- stderr shares the terminal unless `separateStderr` keeps it apart, which needs
  the tmux server on this machine and leaves stderr no terminal. `stderr` is
  then the last `maxStderrBytes` bytes of it at most, 1 MiB by default, and
  `stderrLostStart` reports a cut.
- A successful exit and complete output are separate checks. Inspect
  `lostStart` and `lostEnd` before relying on the capture. If every line
  matters, have the program write to a file. Repeat a command only if its
  effects are safe to repeat.
- A program a signal ended reads `signalCode`, with `exitCode` null.
- A program's alternate screen is gone once it leaves it, as in a terminal, so
  `output` holds only what the main screen kept. A program that ends without
  leaving it hides the main screen's last rows, and `lostEnd` is true.
- tmux makes a pane lower by deleting the rows below the cursor
  ([`screen_resize_y`](https://github.com/tmux/tmux/blob/3.8/screen.c#L430-L444)),
  as a smaller client, a split or `resize-pane` can cause. It does not say
  whether they held output, so `lostEnd` is true in any pane that is lower than
  when its program started. A pane made lower and then higher again before the
  read has lost the same rows, and no flag says so. Nor does one say so for the
  rows that a `clear-history` from another client or a hook removed.
- `argv` and `environment` go to tmux in one command, which tmux caps at about
  16 KiB, and a longer one is refused before the program starts; data that size
  belongs in `input`.
- A NUL or a lone surrogate in `argv`, `environment` or `startDirectory` is a
  `TypeError` before tmux is asked anything. A tmux argument ends at a NUL, and
  a lone surrogate has no UTF-8 form, so the program would get U+FFFD.
- A run costs a few tmux round trips and the 50 ms linger: `true` took about
  71 ms a run one after another, and sixteen side by side about 0.5 s in all,
  under half what they take in turn. [Benchmarks](benchmarks.md#running-a-program)
  has the run.

### Starting the program

`Server.run` reads the exit and screen directly from the pane it created.
`Server.spawn` also takes a snapshot to return a `Program.pane` with its session
and window.

Each start asks the tmux server that is there for its version, and then keeps
that daemon's identity for launch, lease renewal and cleanup.

A program owns one pane, the one tmux's creation reply identifies, and not the
session or window made for it. Cleanup removes that pane by its ID, even if
someone renamed its session or moved it to another window. tmux closes a window
with its last pane and a session with its last window, so those go too unless
someone else's pane is in them. `Program.sessionName` records the name at
launch.

Every command after the creation names the pane by its ID, so a hook that
splits or renames what was just made does not change which pane is the
program's. A pane or window that a hook of yours opens, joins or links beside
the program is not the program's. It stays, and the session or window made for
the program stays with it. A hook that should not do this can skip the names
that start with `libtmux-program-`.

A hook can print what the creating command prints, for a pane of yours, even
when tmux refused to make one. So tmux compares the pane's whole command with
the placeholder's in each row it prints, and libtmux takes no other pane. If a
`command-error` hook also exits 0 (for example with a trailing
`run-shell true`), tmux masks the refusal's exit status; libtmux still names
and touches no foreign pane, and fails with `FormatProtocolError` instead of
`TmuxCommandError`. If tmux cut the start's own row short, libtmux looks the
pane up by that command. Then it goes on with the start, or removes the pane if
the creating command failed. tmux compares the command once more in the list
that starts the program, just before it does. If someone replaced it by then,
nothing is started or removed, and the error names the pane.

At most `maxInFlight` programs of a server start at once, and the others wait
for their turn. `timeoutMs` of the server is one limit for all the steps of a
start, from its turn until the program runs, and `signal` ends the wait for a
turn and each step. At the limit, libtmux looks at the pane first: a program
that runs there, or has run, keeps its result. The reading that `spawn` makes
its handle from has the limit to itself.

After a start that failed, libtmux gives tmux a second for each thing it has to
clean up. A tmux that stays silent for that long still carries out what it
was sent once it goes on, so the error says what may remain:

- the mark, if tmux did not say whether it made the pane. `list-panes -a` shows
  the mark in `#{pane_start_command}`. Such a pane holds only the
  placeholder, which [ends by itself](#when-the-caller-dies).
- the pane's ID, if tmux did not confirm that it ended what runs there.

A program can change a file before `run()` or `spawn()` throws. Check
`delivery` on `TmuxTransportError`, `TmuxServerRestartedError` or
`VersionTooLowError` before retrying. Only `"not_started"` rules out a launch.

If tmux refuses the wait for the startup signal, the program may already have
run. The error reports `"indeterminate"`. If tmux acknowledged the launch and
then refused a read or cleanup command, the error reports `"replied"`.

Check the program's effects in either case.

- The pane starts with a placeholder, an `sh` that sleeps for a minute, so its
  id exists before the program does. A hook that waits, as one with `run-shell`
  does, delays the start and does not fail it, and neither does one that prints
  or exits with an error. If the pane is gone before the program starts, the
  error names a hook as the likely reason.
- `remain-on-exit` is set in the list that starts the program, just before it:
  set by a second invocation, it arrives after an instant program's pane is
  already gone. It is set on the pane, so it stays with a pane that is moved to
  another window, and a split someone adds to the program's window closes as
  usual.
- `destroy-unattached` is turned off for the program's own session in the list
  that creates it. tmux
  [checks it](https://github.com/tmux/tmux/blob/3.8/server-fn.c#L530) as each
  client [goes](https://github.com/tmux/tmux/blob/3.8/server-client.c#L565), so
  under `destroy-unattached on` the client that made the session would take it
  with it. Every other session keeps the option.
- The pane is respawned with `sh` and `argv` as its positional parameters, so
  `sh` does not parse them and runs `argv[0]` as a program name, `A=b`
  included, which `env` would read as an assignment.
- That `sh` runs the program in a subshell and lingers 50 ms after it, then
  exits with the status it saw; [the end race](#the-end-race) says why. Where
  `sleep` takes no fraction, it lingers a second instead. 50 ms is the one
  linger measured; shorter ones were not tried.
  `pane_pid` is that `sh`, and `pane_current_command` names it.
- Before the linger, a child of the `sh` writes ST and then an OSC 7 path naming
  the run, which tmux applies to `#{pane_path}` with no option gating it and
  renders as nothing. tmux reads a pane's bytes in order, so a pane whose path is the run's
  mark was read to the end. `lostEnd` and `stream()` report a missing mark, as
  `OutputLostError` for a stream. A SIGKILL to the process group ends the `sh`
  before its mark too, which leaves the end unproven, so it counts as missing.
- A terminal whose output is suspended, as Ctrl-S does it, takes no mark. The
  child that writes it is ended after 15 seconds, so the exit is reported
  then, with `lostEnd` true.
- The wrapper catches every signal a process can catch, but for HUP, with an
  empty handler, which `exec` resets. So the program keeps the default
  dispositions, and the wrapper outlives a signal that the program sends to its
  own group. It leaves HUP
  alone: a pane closed from outside hangs up the `sh`, and the kernel then
  hangs up the program, as it would a shell's. A program that sends HUP to its
  own group and survives it is therefore reported as ended by SIGHUP. A program
  that stops itself stays stopped until something sends SIGCONT, where tmux
  would resume one it runs directly. The `sh` exits with the status it
  saw, and the library reads 128 plus a signal's number as that signal. POSIX
  `sh` cannot tell a program's `exit 130` from a SIGINT death, so the first
  reads
  as SIGINT too, which is what that status means by convention; a status above
  128 that names no signal stays an exit status.
- A start directory is entered by that `sh`, not by tmux's `-c`, which falls
  back to `$HOME` for one it cannot enter, and its `#` is never expanded.
- That `sh` runs with `LC_ALL=C`, and holds the variables in `environment` under
  names of its own. `env` gives them to the program, and each stays out of
  `#{pane_start_command}`, which anyone on the server can read. Where `sh` is
  bash, it would otherwise print about a locale it lacks or trace itself into
  the output. `LC_ALL`, `SHELLOPTS`, `BASHOPTS` and `BASH_COMPAT` set for the
  tmux session are kept from it the same way; a function that bash exported to
  the tmux server is not. With `SHELLOPTS=noexec` set there no such `sh` runs
  anything, so a start fails.
- What tmux's own environment holds reaches the program through that `sh`, which
  changes some of it. It resets `IFS` and `OPTIND` and sets `PPID`, and dash
  drops a name that is no shell variable's, such as `a-b`, `1A` or
  `spring.profiles.active`. An `OPTIND` there that is not a number stops dash,
  and so every start. Each of these arrives unchanged through `environment`.
- The program's `PATH` is this process's: tmux gives a pane the `PATH` of the
  unattached client that asked for it, over the session's and over one `-e`
  passed ([`spawn_pane`](https://github.com/tmux/tmux/blob/3.8/spawn.c#L413-L424)).
  A `PATH` in `environment` is set by the wrapper instead, before it finds
  `argv[0]`. For its own wait the wrapper uses `command -p sleep`, so a
  program's `PATH` can omit `sleep` or supply a different one.
- Before `exec`, the `sh` finds `argv[0]` as `exec` would: a path is tested as
  an executable file, and a name is looked for in each `PATH` directory, past
  builtins, which `command -v` would report. When that fails, or the start
  directory cannot be entered, it prints a complaint, skips the program, and
  writes the mark with `:` and the reason after it, through the linger. A wait
  then rejects with `ProgramStartError`, and a stream ends with it. A file
  found on `PATH` that cannot be executed is 126, as `exec` reports it, unless a
  later directory holds one that can. What `exec` meets past the file itself,
  such as a script whose `#!` interpreter is missing, comes back as its exit
  status, 127 for that one.

### The end race

tmux removes a pane on its child's exit
([`server_child_exited`](https://github.com/tmux/tmux/blob/3.8/server.c#L491-L511))
once `FIONREAD` reads 0
([`window_pane_destroy_ready`](https://github.com/tmux/tmux/blob/3.8/window.c#L495-L517)).

On Linux, as read in the 6.18 kernel WSL2 ships, `FIONREAD` counts only what the
line discipline holds
([`n_tty_ioctl`](https://github.com/microsoft/WSL2-Linux-Kernel/blob/d504d40ab83839cb61942a812a99d183c42227b9/drivers/tty/n_tty.c#L2500-L2507)),
not bytes still queued for
[`flush_to_ldisc`](https://github.com/microsoft/WSL2-Linux-Kernel/blob/d504d40ab83839cb61942a812a99d183c42227b9/drivers/tty/tty_buffer.c#L462),
so a program that exits just after writing can leave part of its output in the
queue.

The
[program benchmark](https://github.com/libtmux/libtmux-ts/tree/master/packages/libtmux/scripts/measure-program-end)
runs `seq 1 3000` in three parallel probes.

It checks every line and counts the end mark separately. A failed client, a
missing exit status or a nonzero exit from `seq` stops the measurement.

To compare the three cases on the tmux executable on `PATH`, start at the
repository root.

```console
$ bun packages/libtmux/scripts/measure-program-end/measure-program-end.ts \
    100 1 tmux
```

On 2026-12-13 UTC the benchmark ran with Bun 1.4.5 on Linux
6.18.58.1-microsoft-standard-WSL2 (arm64). Each probe used an 80×24 pane with
5,000 lines of history. Three probes ran 300 commands each per case and round.

Each cell counts incomplete captures in three rounds of 900, followed by the
total out of 2,700.

| tmux                                                                                 | Bare command | End mark only | End mark and 50 ms wait |
| ------------------------------------------------------------------------------------ | ------------ | ------------- | ----------------------- |
| [3.8](https://github.com/tmux/tmux/commit/7f2a35ad3321f9ba57a1062ca73b1f3ff26aca53)  | 4, 9, 5 (18) | 4, 3, 4 (11)  | 2, 0, 0 (2)             |
| [3.8a](https://github.com/tmux/tmux/commit/f07aba2f99e150d262f28844c2ccd6a8a34fb809) | 5, 4, 7 (16) | 4, 8, 12 (24) | 0, 0, 0 (0)             |

The two builds ran in sequence at nice level 10 while other work ran on the
host. The command took 26 min 5 s in total, including 16 min 54 s on 3.8 and 9
min 11 s on 3.8a. The changing load makes comparisons between builds unreliable.

All 37 incomplete captures from commands that wrote an end mark lacked that
mark. Both builds lost output without the wait.

After switching the wrapper to `command -p sleep`, the command shown above ran
on both builds in 2 min 34 s on the same host. In 300 captures per case, 3.8
lost 5 with the bare command, 1 with the mark alone and 0 with the wait.

On 3.8a the counts were 7, 2 and 1. The incomplete capture with the wait also
lacked the mark. Check `lostEnd` even on 3.8a.

The same
[exit check](https://github.com/tmux/tmux/blob/264e7494e6f23d155054c492d4eb662b1cee8988/server.c#L511)
and
[pane removal check](https://github.com/tmux/tmux/blob/264e7494e6f23d155054c492d4eb662b1cee8988/window.c#L498)
were still present in the development source commit linked above.

The table covers only the two tagged releases.

The
[earlier measurement](https://github.com/libtmux/libtmux-ts/issues/121#issuecomment-6490848043)
checked only for a final line of `3000`.

The script did not check client or program exit status. The counts below record
missing final lines. They cannot distinguish a failed measurement from lost
output.

That run used Linux 6.18 under WSL2 with tmux 3.8, a
[3.8a branch build](https://github.com/tmux/tmux/commit/089ad94e13c560db99fd4989b2774a5c6ad37a17)
and a
[development build](https://github.com/tmux/tmux/commit/523ac69601e1ea51a8ba718d32df6a00e4d0f6d4).

Each cell gives the range per round of 3,000 and the total over 15,000 runs.

| Missing final line | No wrapper | Mark only | Linger and mark |
| ------------------ | ---------- | --------- | --------------- |
| 3.8                | 0-4, 8     | 0-7, 10   | 0-0, 0          |
| 3.8a branch        | 1-5, 16    | 0-8, 10   | 0-0, 0          |
| Development build  | 0-4, 9     | 0-0, 0    | 0-0, 0          |

None of the 20 mark-only captures missing the final line showed the mark. A
complete capture can still lose the mark and report `lostEnd`.

`window_pane_destroy_ready` checks `FIONREAD` in
[3.8](https://github.com/tmux/tmux/blob/3.8/window.c#L501),
[3.8a](https://github.com/tmux/tmux/blob/3.8a/window.c#L501) and the
[development build](https://github.com/tmux/tmux/blob/523ac69601e1ea51a8ba718d32df6a00e4d0f6d4/window.c#L504).

The results apply to the kernel measured. Other kernels can count pending bytes
differently.

### Waiting for the exit

- The exit watch, a `wait-for -E` client, exists before tmux can see the
  program exit, because tmux handles no other event inside one command list.
- That list holds the respawn, the optional `pipe-pane`, a `wait-for -S` on a
  channel of the run's own, and the exit watch,
  `wait-for -E -F '#{==:#{pane},%N}' pane-died`.
- Setup waits on that channel, and a channel signalled before its waiter
  arrives stays woken, so the wait cannot miss the start.
- A death counts only once tmux has the exit status: `pane_dead` turns 1 when
  the pty closes, which can come first.
- The status can also come long before that. tmux has it once the program is
  reaped
  ([`server_child_exited`](https://github.com/tmux/tmux/blob/3.8/server.c#L491-L511)),
  but leaves the terminal open if it holds unread bytes just then, and a child
  of the program can keep it open. tmux then fires no event. The status is the
  program's exit all the same, and the read each second finds it.
- `wait()` and `run` return that exit at once if tmux has read the run's mark,
  after which only the child writes. Without the mark the output gets half a
  second to arrive, and a missing one sets `lostEnd`. `stream()` ends at the
  mark too, or with `OutputLostError` within about a second of the exit.
- The wait still reads the pane every second, because tmux fires no event for a
  pane killed from outside, so it raises `ObjectNotFoundError` within about a
  second
  of such a kill.
- A pane someone respawned keeps its id, so each read of the status or the
  screen also checks that `#{pane_start_command}` is the wrapper's with the
  run's mark, which `sh` gets as an argument. Without it `output()` raises
  `ObjectNotFoundError`,
  as `wait()` and `stream()` do within about a second of the respawn, which
  leaves tmux no status of the program. The stream's pipe outlives
  a respawn, so its last chunks can be the other program's.
- A respawn with `-k` sends the program SIGHUP and nothing else. One that ignores
  it runs on without a pane, and neither `kill()` nor the lease can reach it:
  `kill()` resolves, since the pane is no longer the program's.
- A respawn with no command keeps the start command, so it reads as the same
  run: tmux starts the same `sh` and program again.
- `respawn-pane -E` empties the pane and keeps the start command as well. From
  3.8a tmux [clears the pane's terminal name](https://github.com/tmux/tmux/blob/3.8b/spawn.c#L459-L467)
  and never reports how the program ended, so each of these reads also checks
  `#{pane_tty}`, and an emptied pane counts as respawned. tmux 3.8 leaves the
  name, so there the pane reads as the same run: `wait()` reports the hangup
  that ended the program, `output()` can return text that someone wrote to the
  pane since, and `kill()` removes it. If the program had ended before, as with
  a `pane-died` hook that empties the pane, it counts as respawned on 3.8 too,
  unless the exit watch was lost first. Then it reads as running.
- tmux gives a format
  [100 ms](https://github.com/tmux/tmux/blob/3.8/format.c#L4749-L4765) and then leaves
  out the rest, with exit status 0. Every read of a program's pane therefore
  ends in a marker that tmux writes only after everything before it. A reply
  without the marker is asked for again, twice, and then raises
  `TmuxTransportError` with a `kind` of `protocol`. It never counts as a respawn
  or as the program's end.
- `timeoutMs` of a wait holds if tmux stops answering: the read in flight ends
  half a second after it at the latest. `run` then ends the program, and allows
  tmux five seconds for each answer on the way, or one if it did not answer
  that read.
- tmux keeps what the command of another client's `pipe-pane` has not read yet,
  and drops it with the pane. `run` waits for that command before it removes the
  pane, for 30 seconds or until its own `timeoutMs`. `kill()` does not wait, and
  cuts that copy. A pane has one pipe, so such a `pipe-pane` also ends the copy
  that `stream: true` reads, and the stream's ends that of another client.
- If the exit watch's tmux client ends before the program does, as a lost
  connection ends it, that read each second is how a wait learns of the exit.
  During `kill()` a wait reads every 50 ms, until tmux has reaped the program.
- The list ends in that wait, so it holds no slot of `maxInFlight` for the
  program's life; each live program costs one tmux client, its exit watch. With
  50 programs on 3.8a, each client held about 4 MiB, while the tmux server grew
  by about 3 MiB for all of them
  ([#117](https://github.com/libtmux/libtmux-ts/issues/117) has the run).

### Ending it

- `kill()`, and the end of a run's timeout, send every process group on the
  program's terminal SIGTERM and, two seconds later, SIGKILL, then return once
  tmux has reaped the program, or two seconds after the SIGKILL. `timeout` and a
  shell's jobs have groups of their own, which `ps` lists; without `ps` only the
  program's own group is signalled. Removing the pane only closes the pty,
  which a program ignoring SIGHUP outlives.
- The signal goes through `if-shell` on the tmux server's own machine, where
  the pane's pid names that process. `kill -s NAME -- -PID` is the form every
  `/bin/sh` accepts: dash refuses `kill -NAME -- -PID`.
- The same `if-shell` checks the run's mark, so a pane that holds another
  program gets no signal, and `kill()` then leaves that pane and its session.
- `kill-pane` then removes the program's pane and no other, after tmux has
  checked the mark once more.
- A program that has ended can leave a child that holds the terminal. `kill()`
  then sends the same signals for as long as its process group has a process,
  and does not wait for a child in another group. Once the terminal has closed,
  nothing is signalled, because the pid can name another process by then. Nor
  is it once the program has ended and a process has its pid: a group keeps its
  number from being used again, so that process is another program.
- A signal or a check that tmux cut short does nothing and is sent again. A
  signal that tmux did not confirm in time is not, because tmux may still send
  it. SIGKILL follows if the program goes on running.
- `kill()` rejects if tmux does not answer within the server's `timeoutMs`, or
  30 seconds where that is `null`, because the program may still be running.
  With a limit below two seconds it asks again until two seconds have passed.
  Call it again; until then the lease stays armed and is no longer renewed, so
  tmux ends the program when it expires.
- A `run` whose program ended by itself returns its result even if tmux then
  refuses to remove the pane.
- A `spawn` or `run` that fails after the program started ends it the same way.
  If that fails too, one last command asks tmux for a SIGKILL and the pane's
  removal. tmux carries it out once it reads it, even if the caller is gone by
  then. Without an answer to that command, the error names the pane.

### When the caller dies

- Every run and spawn leases its program from tmux, a minute long unless
  `orphanAfterMs` says otherwise. The pane option `@libtmux-lease` holds a
  token, and `run-shell -b -d` queues timers the tmux server keeps after its
  client is gone. Each token has three, two of them a second later, because tmux
  can cut a timer's check short, which then does nothing.
- The list that starts the program arms the first lease, before the program.
- The caller renews the lease every third of its length: it queues new timers,
  then moves the token on, so a renewal that stops between the two leaves the
  last token's timers standing. A renewal still in flight is not overtaken, so
  the tokens reach tmux in order. A renewal stops only once the pane is gone.
- A timer whose token still stands when it fires SIGKILLs the process groups on
  the program's terminal if the pane is alive and removes that pane unless
  `keep` is set. A renewed timer does nothing, and one that fires on a pane someone respawned
  removes only the run's files. So does one whose pane is respawned between the
  SIGKILL and the removal.
- tmux [runs a timer's command](https://github.com/tmux/tmux/blob/3.8/cmd-run-shell.c#L235)
  in the queue of the client that was attached when the timer was set, if there
  was one. The command waits there while a prompt, menu or popup is open, and
  tmux drops it once that client has gone. So a third timer has a shell run a
  tmux client of its own, a second after the lease runs out, and the removal
  after the SIGKILL has such a client too. On Linux it is the server's own
  binary. Elsewhere it is the caller's `tmuxBin`, and where the server's shell
  does not find that, only the two queued timers are left.
- The run's files go a second later, from a background shell: the pane's end
  also ends a stream's writer, whose last step would otherwise recreate a file
  inside the directory being removed. The shell is not tmux's job, so it still
  runs when removing the pane's session stops the server. Files outlive a
  caller only when nothing is left to remove them: the tmux server died with
  it, or the run took no lease. They sit in a 0700 `ltx-program-` directory
  under this process's temporary directory.
- The timer reads the pane's state when it fires (`##` defers the format), so a
  pane already dead, whose pid may name another process by then, is never
  signalled.
- The renewal timer is unreferenced: a process with nothing else to do exits,
  and tmux then ends what it left running within the lease.
- Renewals run on this process's event loop, every third of the lease, and each
  sets a timer for the whole lease. A stall longer than the lease lets the last
  timer fire, and tmux ends the program as though the process had died; an
  `orphanAfterMs` above the longest stall expected keeps it.
- `orphanAfterMs: null` takes no lease: the program outlives its caller, and
  keeps its pane, its files and its exit watch until something
  removes them.
- A caller killed between creating the pane and starting the program leaves the
  placeholder. It ends by itself within a minute and removes the run's files,
  and its pane closes, unless the user's own `remain-on-exit` keeps it.
- The kill and the lease signal the process groups on the pane's terminal. A
  process that leaves it, through `setsid` or by daemonizing, is not followed;
  contain such
  a program with a cgroup or a container.
- Each renewal leaves its timers in the tmux server until they fire. A timer that
  fires on a pane already removed fails to find it and does nothing; tmux never
  reuses a pane id within a server's run.

### From another pane

- With `from`, the placeholder is a new pane in that pane's session, starting
  in `#{pane_current_path}` with the session's tmux environment.
- `placement: "window"`, the default, makes it a background window with a unique
  name, created `-d` so no client's view moves.
- `placement: "split"` splits the pane with `split-window -d`, so focus stays
  where it was. `remain-on-exit key` and an empty `remain-on-exit-format` are
  set on the new pane alone, so the window's own options are untouched. A dead
  split closes at the next key pressed in it.
- The program owns only its pane: `kill()` and the lease leave the session, and
  every other pane in its window. Size and `historyLimit` belong to the session, so `from` refuses them.
- `keep: true` leaves the pane, dead and showing the output, once the run
  returns or the program is killed; a person closes it.

### Input

- `input` is written to a file in the run's own 0700 temporary directory, and
  the wrapper redirects it into the program's stdin before running it, so
  the bytes pass through no shell parser and no tmux command.
- stdout and stderr stay the pane's terminal, so `output()` and `stream()` read
  as before, and a program that checks `isatty(1)` still sees a terminal.
- Before the program starts, `run-shell` writes a file into that directory; if
  it never appears here, the tmux server is on another machine and the call
  refuses before creating anything. `stream: true` takes the same check.

### Output and streams

- `Program.output()` reads the pane status both before and after `capture-pane`
  in one tmux command list. If a hook between them lets another client respawn
  or empty the pane, it raises `ObjectNotFoundError` and never mixes the old
  status with the other program's screen. If the pane's status or geometry
  changes across the capture, it reads again. Once any call on a `Program`
  handle reports that its pane was replaced, later `wait()`, `output()`,
  `stream()`, `streamBytes()` and `kill()` calls keep that answer. `wait()`
  after `kill()` also rejects with `ObjectNotFoundError` when the pane was
  replaced or removed before its exit was recorded. `ended` is false while the
  program runs. Once it ends, `lostEnd` reports a missing end mark even if the
  last visible line looks complete, an alternate screen that still hides the
  main one's last rows, or a pane that is lower than at the start. A child that
  outlives the program can add to the screen after `ended` is true.
  Use `wait()` for the exit status.
- `Program.output()` and `Server.run()` check the status fields and the
  markers around each screen. If a field is invalid or the reply ends
  early, they read both again within the original capture deadline.
  They never rerun the program. Two incomplete replies raise
  `TmuxTransportError` with `kind` of `protocol` and `delivery` of
  `replied`. Check the program's effects before running it again.
  These checks cannot detect missing lines between intact markers.
- tmux prints what a hook's `run-shell` or `display-message -p` writes, or that
  it failed, into the reply to the command it follows. `run()`, `spawn()` and
  `output()` raise with such a hook on `after-display-message`, and the first
  two end the program and remove its pane. Text from one on `after-capture-pane`
  counts as the end of the program's output. `wait()` and `kill()` depend on
  neither.
- The result's `text` and `Server.run`'s `output` include scrollback and
  join wrapped lines. tmux keeps tabs and trailing spaces and applies
  colors and cursor movement. The capture drops blank lines at the end
  because they look like unused rows. After a program leaves the alternate
  screen, only the terminal copy can still contain what it wrote there.
  Use `streamBytes()` to read that copy.
- The pane's history, up to its limit, is the run's memory in the tmux server.
- tmux gives a pane made while `history-limit` is 0 no history, whatever the
  limit is later. Where that is the global value, a run in a session of its own
  gets its pane in a second window, after `historyLimit` is set there. With
  `from`, the limit is that session's, and with 0 there `lostStart` is always
  true, because tmux counts nothing that scrolls off.
- `lostStart` otherwise reads `#{history_collected}`, the lines tmux dropped past
  `historyLimit`; `history_size` stays below the limit after tmux drops a chunk,
  so it cannot say.

VT and Unicode contract across program inputs and outputs:

| Surface                                 | Wide CJK / combining / tabs                                        | Bare CR, SGR, OSC, DCS                                      | Invalid UTF-8 / NUL / surrogates                                                 | Bound                                                                                                                       |
| --------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `output` (`Program.output`)             | Wide glyphs, combining marks, tabs preserved; wrapped lines joined | CR overwrites row; SGR stripped; OSC/DCS applied or dropped | NUL and control bytes dropped                                                    | `historyLimit` rows + screen (no byte cap; [Issue 651](https://github.com/libtmux/libtmux-ts/issues/651))                   |
| `stream()`                              | Passed through as UTF-8                                            | Kept raw (`\r\n`, SGR, OSC, DCS, except end mark)           | Invalid UTF-8 becomes U+FFFD; end mark removed                                   | `maxStreamBytes` bytes excluding mark (unbounded by default; [Issue 651](https://github.com/libtmux/libtmux-ts/issues/651)) |
| `streamBytes()`                         | Passed through as raw bytes                                        | Kept raw (except end mark)                                  | Invalid UTF-8 and NUL preserved raw; chunks own their buffers                    | Same as `stream()`                                                                                                          |
| `stderr` (`separateStderr`)             | Passed through as UTF-8                                            | Kept raw (not a PTY)                                        | Invalid UTF-8 becomes U+FFFD; mid-character cut skips up to 3 continuation bytes | Last `maxStderrBytes` bytes (default 1 MiB, max 256 MiB)                                                                    |
| `argv`, `environment`, `startDirectory` | Passed as UTF-8 unchanged                                          | Literal; never shell-parsed                                 | NUL or lone surrogate rejected with `TypeError` before tmux is called            | tmux command limit (~16 KiB)                                                                                                |

- `stream()` reads a file that `pipe-pane -O` writes in the program's own 0700
  temporary directory. tmux keeps a dying pane until its pipe has drained
  ([`window_pane_destroy_ready`](https://github.com/tmux/tmux/blob/3.8/window.c#L495-L517)), so whatever tmux read
  reaches the copy, and the wrapper's mark is taken out of what it yields. An
  end tmux never read ends the stream with `OutputLostError`.
- A control client cannot promise that:
  [`control_write_pending`](https://github.com/tmux/tmux/blob/3.8/control.c#L861) discards output still queued once
  the pane's fd closes. A raw `tmux -C` client got the last write of a program
  that exited right after writing it in 66 to 76 of 100 runs to a dead
  placeholder, and 35 to 49 of 100 to a live pane, on 3.3a, 3.8, 3.8a and
  master ([#118](https://github.com/libtmux/libtmux-ts/issues/118) has the run).
- The copy grows with the output until the program is killed or disposed.
  `maxStreamBytes` caps it: the pipe runs `head -c` for one byte past the cap,
  so a cut copy is told from one that fit, and `stream()` yields the cap's worth
  and throws `StreamLimitError`. The program runs on; tmux drops what the closed
  pipe no longer takes.
- The file is written on the tmux server's machine, so `stream: true` refuses a
  server that cannot write to this process's temporary directory. Its path has
  its `#` and `%` doubled, since `pipe-pane` expands its command as a format and
  with strftime.
- A kill ends a stream in progress with `LibTmuxError`, and a pane removed from
  outside ends it with the wait's `ObjectNotFoundError`, after what arrived.
- The reader polls the copy every 25 ms for as long as it is read, one small
  read a poll for each stream, which needs no file watching. A capped copy runs
  `head -c` under `stdbuf -o0` where there is one, since GNU `head` holds its
  writes to a file until it exits. That `stdbuf` gets the run's own directory
  as its `TMPDIR`: uutils' `stdbuf` leaves a directory there on every run.
  `stream({ signal })` ends the stream, and
  the program runs on.

## Shell commands

`Pane.runCommand` sends input to an existing interactive POSIX shell or `fish`
pane.

POSIX frames run inside a subshell (`( ... )`) that inherits the shell's
directory, variables, options, functions, and inherited `ERR`/`DEBUG` traps (up
to 64 KiB).

`fish` frames serialize non-read-only, non-exported globals and
interactive/`config.fish` functions (up to 16,384 characters, bounded below
Linux's 128 KiB `MAX_ARG_STRLEN`) into a child `fish --no-config` instance
guarded by an outer non-interactive `fish` process handling `SIGINT`.

In both dialects, changes the command makes to its shell do not persist in the
pane's interactive shell.

The command's matching start and completion markers delimit the output. A
cooperating shell can also emit OSC 133 D. It can belong to a different command,
so an OSC 133 event alone cannot supply this command's exit status.

The text frame works without shell integration.

A live observation holds up to 256 KiB from the pane. On older tmux releases or
when control mode is unavailable, the helper reads a bounded piece of rendered
history. Check `outputComplete`, even when `outcome` is `completed`.

`foreignOutputSuspected` reports visible foreign framing. An outside writer's
unmarked output can still appear between the command's markers, and the shell's
configuration can affect input and output.

`timeoutMs` bounds setup, dispatch and observation. A timeout or abort ends this
call's observation. An interrupted command reports partial output after its
captured start marker and returns empty output when that marker is absent.

Core types the frame inline, subject to the shell's terminal input limits.
Accepted input can still execute. Read `delivery` before sending another
command.

Core and MCP both refuse unsupported shells (`csh`, `tcsh`, `pwsh`, `nu`, etc.).

## Pane output and history fields

These fields are available on tmux 3.8 and later. Use
`server.formatSupport("pane_output_generation")` to check the connected daemon.

On older releases the raw and decoded fields read `null`, and a criterion on one
throws `VersionTooLowError`.

| Handle accessor          | Native format            | Meaning                                                                                    |
| ------------------------ | ------------------------ | ------------------------------------------------------------------------------------------ |
| `pane.historyAdded`      | `history_added`          | Lines scrolled into the pane's history grid.                                               |
| `pane.historyCollected`  | `history_collected`      | Oldest lines discarded at the history limit.                                               |
| `pane.historyGeneration` | `history_generation`     | Increments when tmux clears or reflows the grid.                                           |
| `pane.outputGeneration`  | `pane_output_generation` | Increments when tmux processes a chunk of pane output, including writes without a newline. |
| `pane.lastOutputTime`    | `pane_last_output_time`  | The last output time, at one-second resolution, as a `Date`.                               |
| `pane.modalFlag`         | `pane_modal_flag`        | Whether the pane is the window's modal pane.                                               |
| `window.modalPane`       | `window_modal_pane`      | The modal pane's ID, or `null` while the window has none.                                  |

The history counters are unsigned C integers returned as numbers. The pane
output counter is an unsigned 64-bit `bigint`. A criterion accepts a `bigint` or
canonical unsigned decimal text.

Serialized criteria use that text so round trips retain every digit.

Wait for pane output and then call `Pane.refreshed()` to read the new state.
Each read is its own observation of tmux. An output generation change can tell
you to capture again. The capture contains the text still in the pane.

Use `historyCollected` to detect trimming and `historyGeneration` to detect that
the grid was cleared or reflowed between reads.

A supported field can be empty. Before any output, `pane.lastOutputTime` is
`null`. Without a modal pane, `window.modalPane` is `null`. The native `format`
entries in those cases hold `""`.

The snapshot requests the new pane fields in pane rows and the modal ID in
window rows.

[Run the observation example](../../../examples/fields/README.md#observe-pane-output).

## Pane waits

`Pane.waitForExit` and `Pane.waitForCommand` require tmux 3.8 and use its
events. `Pane.waitForText` works from the tmux 3.3a floor.

It reads the visible screen with `capture-pane -J` at once and then polls every
100 ms on releases before 3.8.

- Each waiter is one tmux command list: `wait-for -S` on a channel of its own,
  then `wait-for -E -v -F '#{==:#{pane},%N}'` on the event. tmux handles no
  other event inside the list, so once the channel is signalled the waiter is
  registered, and only then is the pane read or the command sent.
- An exit is two events, fired one or the other: `pane-exited` for a pane that
  closes ([`server_fire_pane_exit`](https://github.com/tmux/tmux/blob/3.8/server-fn.c#L35-L56)) and `pane-died` for one that
  `remain-on-exit` keeps. A wait listens for both, and reads a pane already
  dead from `pane_dead_status` and `pane_dead_signal`.
- `waitForExit` is for the program the pane holds when it is called. It also
  listens for `pane-created`, which tmux fires for each respawn, and compares
  `#{pane_pid}` between its reads. Once another program is in the pane, or none,
  it raises `ObjectNotFoundError`. An exit that came before the respawn counts.
  If the waiters' tmux clients ended early, only the reads are left, and a
  replacement that ends between two of them is taken for the program.
- A pane that closes takes its status with it; the event's payload carries it,
  so the wait reads it from there.
- `-v` prints the payload of every event the waiter checked, matching or not,
  each as its keys in sorted order, so a key that does not sort after the one
  before it starts the next event, and the match is the last.
- `kill-pane` fires neither event, so the waits read the pane every second.
  `waitForExit` reads `pane_dead_status` once, when its waiters are registered.
  After that a dead pane's status comes from the event, and the read each second
  leaves it out. If a waiter's tmux client ends without an event, that read
  takes the status too, until the pane has one.
- While a child holds the terminal open, tmux shows the status of a program that
  has exited and fires no event, so the read each second takes it then. The
  output gets half a second to reach tmux before `waitForExit` returns.
- From 3.8a tmux fires neither event for a pane emptied with `respawn-pane -E`,
  which has no terminal. The reads find that, and `waitForExit` and
  `waitForCommand` raise `ObjectNotFoundError`. tmux 3.8 keeps the terminal's
  name, so a pane that was emptied there after its program ended, and before the
  call, reads as running: give the wait a `timeoutMs`.
- `timeoutMs` holds if tmux stops answering: a wait ends half a second after it
  at the latest.
- Once the pane is gone, `waitForExit` and `waitForCommand` give the event a closing
  pane fires up to a second to arrive, then raise `ObjectNotFoundError`, within
  about two seconds of the kill; `waitForText` raises at that read.
- A command's end is `pane-command-finished`, which tmux fires on an OSC 133 `D`
  mark with the status in `command_status`; a mark without a status reports 0,
  and one tmux cannot read as 0 to 255 reports 255
  ([`input_osc_133_exit_status`](https://github.com/tmux/tmux/blob/3.8/input.c#L3197-L3222)). A shell's first prompt marks an end
  too, before any command ran.
- Events are not replayed to a waiter that arrives late, which is why the pane
  is read only after the waiter is registered.
- From 3.8, text wakes on `pane-activity`, which tmux fires the first time a
  pane prints in a
  pass of its event loop
  ([`input_parse_buffer`](https://github.com/tmux/tmux/blob/3.8/input.c#L1052-L1057))
  and re-arms at the end of each pass
  ([`server_client_loop`](https://github.com/tmux/tmux/blob/3.8/server-client.c#L1933-L1941)).
  `waitForText` arms a waiter, reads the visible screen with `capture-pane -J`,
  and arms the next only once that one fires, so output after a read always
  wakes another. A busy pane is read at most every 50 ms, and a quiet one once
  a second, which also notices a pane that died.

`Pane.waitForStable` samples the visible screen. Choose `visible-text` to
compare the returned lines or `visible-text-and-geometry` to compare the width
and height too.

Every result retains an immutable final sample and an interval measured from the
end of the first agreeing read to the start of the last. A blocked program can
have a stable visible screen.

A changed pane process, observation loss, or a sample delayed by more than two
polling intervals restarts the span. New reads keep the handle's daemon
identity. The wait rejects on expiry, cancellation, or a failed read.

It owns its local observer where control mode is available. Other engines and
earlier tmux releases take the same samples by polling their command transport.

Output can wake a read early, including a redraw whose text matches the
preceding sample. Text erased between samples can still be missed.

### Captured screen predicates

`Pane.waitForCapture` samples the pane's current lines on tmux 3.3a and later.
It resolves with the sample that satisfied the requested check, including the
pane ID, capture options, and when the capture started and returned.

Absence describes that sample. A change can come and go between reads. Terminal
echo can satisfy presence.

On failure, `PaneCaptureWaitError.lastObservation` holds the last successful
capture. Its `cause` distinguishes timeout, cancellation, pane disappearance and
capture failure.

The deadline covers each read as well as the delay between reads.

### Pane exit reporting

On tmux builds before 3.6 linked with `libutempter`, a retained pane can briefly
report an empty `pane_dead_status` after its process exits.

An unpatched daemon can keep that status pending until another child exits. tmux
3.6 includes the upstream SIGCHLD fix. A distribution can backport it, so the
package revision and linkage matter alongside `tmux -V`.

On your socket, supply the path and pane ID to read both fields together.

```sh
tmux -S "$socket" display-message -p -t "$pane" \
  '#{pane_dead}|#{pane_dead_status}'
```

A result of `1|` means tmux has marked the pane dead and has yet to report
its exit status. A result of `1|0` records a successful exit.

### Waiting across panes

`waitForAnyPaneText` returns the first observed match and an outcome for every
input slot. `waitForAllPaneText` waits until every pane matches or fails, or the
group's deadline or signal ends the wait.

Both preserve the input order and every occurrence of a duplicate pane.

The group reads pending screens in order, with at most `concurrency` reads in
flight. A silent pane returns to the back of the sample queue. The group cancels
and joins only the reads it started. An unsent read is `skipped`.

A read that may have reached tmux without a reply is `unknown`, and failures
retain their original error in `error`.

Each match describes one sample of rendered text. The panes may have
been sampled at different times. A missing pane supplies a failure.
Use `Pane.waitForCommand` for a shell's command completion status.

## Watching

Each `watch()` or `connect()` owns a real attached tmux client until it closes.
That client appears in snapshots, increments `session_attached`, and is visible
to client hooks and attachment-sensitive policy such as `destroy-unattached`.

Multiple watches or connections create multiple clients.

Events are a discriminated union, so `event.kind` narrows the rest of the shape
with no cast.

Names are tmux's own, without the leading `%`, and a notification this version
does not model arrives as `{ kind: "unknown", name, args }` rather than being
dropped.

Each stream has one reader. Calling `return()` on that reader ends a pending
`next()` even on a quiet server. It waits for cleanup, as does `await using`.
Closing a watch detaches its client.

Closing a subscription leaves the connection and other subscribers running.

When a consumer falls behind, the stream drops its oldest events.
`events.dropped` counts them and `bufferSize` sets the bound.

With `outputBytes: true`, output events also carry `bytes`: an owned
`Uint8Array` of the unescaped payload tmux delivered in that notification.
Invalid UTF-8 and NUL survive.

`data` still carries decoded text; its UTF-8 carry can move a character across
notification boundaries. Each subscriber owns its buffer, so changing it does
not change another subscriber's value.

`maxBufferedOutputBytes` requires `outputBytes` and defaults to 1 MiB per
subscriber. It bounds retained raw payload buffers alongside `bufferSize`, not
protocol metadata or total heap usage.

Overflow drops whole notifications; `dropped` counts events and
`droppedOutputBytes` counts their raw payload bytes. A notification larger than
the byte bound is discarded whole.

Await `ready()` before triggering output. A dropped count change, `pause`, or
reconnect invalidates continuity. Each byte event carries `outputSequence`, a
one-based ordinal across all panes on this connection.

A gap between adjacent received ordinals locates an omitted output notification.
Consecutive ordinals span reconnects, where the epoch still marks the interval
for which the observer had no connection.

Each byte event carries `outputEpoch`, which starts at one and advances on a new
attachment even when the reconnect event was dropped. These bytes cover only
what this observer received.

Closing the stream leaves the borrowed server alive, and client exit loses its
history.

That bound is this side's. tmux keeps its own, and its remedy for a client that
lets a pane's output back up is to kill it — five minutes behind and the whole
connection goes with `too far behind`.

`pauseAfterSeconds` asks tmux to pause that pane. See
[pacing a busy pane](watch.md#pauseafterseconds-pace-a-busy-pane).

tmux then reports `pause` for the pane it stopped, the connection asks it back
at once, and `continue` follows. The pair records what was missed; there is
nothing to act on.

`watch()` is the notification observer and owns this pacing policy. `connect()`
adds the same event channel and daemon-lifetime tracking to a server; its
commands still use ordinary tmux processes.

tmux sends a control client no pane output until it attaches, so watching
attaches to a session.

A server with no sessions has nothing to watch, and a client hears about the
session it attached to — name the one you care about with `target` rather than
relying on whichever tmux considers most recent.

`await using` needs `Symbol.asyncDispose`, so a consumer's `lib` includes
`ESNext.Disposable` alongside its ECMAScript target. `events.close()` is the
same operation for a project that cannot add it.

tmux expands each subscription at most once per second and reports only when the
value differs from the last report for that object, so each report marks a
change. The first evaluation always reports.

`scope` takes a pane or window id, `"all-panes"`, or `"all-windows"`; omitted,
the format expands once per session. A report names the object it expanded
against, so a pane-scope one carries `paneId`, `windowId` and `windowIndex`.

A connected server adds and drops them while it runs with [`subscribeFormat`](https://libtmux.org/ts/reference/types-connectedserver-subscribeformat/) and
[`unsubscribeFormat`](https://libtmux.org/ts/reference/types-connectedserver-unsubscribeformat/). A subscription belongs to the control client, so the
connection re-issues its own after a reconnect.

Each `subscribe()` is an independent view with its own buffer, so a loop and a
`waitFor` can run side by side without taking each other's events.

A connection can reopen itself after a drop with
`watch({ reconnect: { attempts: 3 } })`, which reports a `reconnected` event so
the gap is visible.

The count bounds one outage rather than the connection's whole life, so a
watcher that recovers today still recovers next week. It is off by default.

A connected server refuses to start commands while its observer is reconnecting;
after the attach, it binds each new command to the daemon carrying that
observer. It never replays a mutation.

The API is the same `Server`. Connecting adds the observer and daemon binding;
commands, including [`loadBuffer`](https://libtmux.org/ts/reference/server-server-loadbuffer/), still use the server's engine.

[`waitFor`](watch.md#waitfor-wait-for-something-to-happen) subscribes before
it reads, so it can observe a change that arrives during the read.

To wait for a single event, use `find`. It returns the first match or
`undefined` if the deadline expires. It throws if the connection ends.

### Match future pane output

Await `armTextMatch(paneId, text)` before triggering input. One deadline covers
attachment and matching. The promise on the returned handle resolves with the
notification that completed the match, which can contain only its final part.

The matcher reads decoded text, including `U+FFFD` when tmux output contains
invalid UTF-8. It sees text as it arrives, including terminal echo and output
the application later erases.

Each stream accepts up to 32 pending matches and 4096 UTF-16 code units per
pattern. A match consumes no events from the iterator. Pausing the target pane's
output, changing the attached session or losing the connection ends the match.

A caller can cancel a match through its signal while continuing to read the
stream.

### Retain pane output with cursors

`PaneTail.open` owns a fresh stream from `server.watch` or
`connected.subscribe()` attached to the pane's session. It retains the last 256
KiB by default. Each reader saves its own cursor.

The cursor counts bytes of filtered UTF-8 text written since the tail opened,
including output that later disappeared from the terminal. A carriage return
used for a redraw starts a new text line.

`read(cursor)` returns retained text and `missedBytes` if the buffer trimmed
part of it.

The tail's generation ends when the stream reports dropped events, target output
pauses, the attached session changes or the observer ends or reconnects.
`endReason` identifies the cause.

`await using` closes the subscription and releases its readers. Each new tail
gets its own generation and refuses previous cursors.

When control mode is unavailable or the tail ends, `Pane.capture()` gives a
fresh screen sample. A screen sample has no stream cursor. It reflects the
pane at capture time, while the retained tail reflects received output.

## Observing

### Pane cells

`Pane.captureCells` reads the pane application’s grid through the diagnostic
export in tmux 3.8 and 3.8a. Other releases and custom engines are refused.
`Pane.capture` remains available on those configurations.

A full-screen program's active alternate grid reads back while the alternate
screen is open. The capture follows the application's alternate screen when it
is active.

Scrolling tmux copy mode changes the client's viewport and leaves the
application grid intact.

A row has one entry per sampled terminal column. A continuation has an empty
glyph and width zero. The lead cell carries the glyph and its width, including
wide and combining characters.

`clipped` marks a glyph whose width runs past the right edge. Colour names and
masks come from tmux.

Hyperlink values decode the diagnostic escaping. tmux prints `NONE` both for a
missing value and for that literal, so the parser preserves it. It refuses
ambiguous hyperlink delimiters and unrecognized records.

The native export includes scrollback. Each history row counts against
`maxCells` before tmux builds the export. Returned rows cover the visible grid.
The parser separately refuses exports over 8 MiB.

The built-in command transport caps fetched output at 64 MiB, including stderr.
The parser limit applies after that fetch. The export samples cells at one point
and omits the terminal parser state used to process subsequent output.

The command deadline covers the native fetch. Large reads yield during
decoding, and an abort during decoding carries `delivery: "replied"`.

[`TmuxInvocationReport`](https://libtmux.org/ts/reference/common-tmuxinvocationreport/)
is exported for a typed collector.

Every command reports, including the identity read and four listings behind
`snapshot()`, the version probe, and commands a custom engine executed.

The report carries the commands tmux received, `durationMs` for the invocation
itself, `queuedMs` for any wait under `maxInFlight`, `exitCode` when tmux
answered, and `error` with `delivery` when it did not.

An observer cannot change what a command does. Anything it throws is swallowed:
a command must not fail on account of the code watching it.

An `async` observer is allowed and is never awaited — the invocation is already
decided, so waiting would only delay it — and a rejection is swallowed on the
same grounds rather than left to the host's unhandled rejection policy.

[`examples/observe/`](https://github.com/libtmux/libtmux-ts/blob/master/examples/observe/README.md) runs this against a
real server, and counts its own reports to check the two costs above rather
than restate them.

## Deadlines and cancellation

A direct `Server.cmd` call that is cancelled or times out rejects with
[`TmuxTransportError`](https://libtmux.org/ts/reference/errors-tmuxtransporterror/).
Its `delivery` says how far the command got.

Calling `abort(reason)` preserves `reason` as the transport error's `cause`. A
batch exposes the transport error as its cause when cancellation stops a command
or the final snapshot. [Batch failure handling](#batching)

Pass `timeoutMs` and `signal` through `CommandOptions`.

The default applies to every command the server runs, including its version
probe and the identity read plus four listings behind `snapshot()` — except a
popup, a menu, a prompt, a confirmation, `display-panes` and `wait-for`.

Those wait on a person or on another command, and a default would cut them off;
a deadline passed on the call still binds them.

`signal` is typed structurally, so a real `AbortSignal` satisfies it without the
published types requiring a DOM or Node library.

## Concurrency and engines

The ceiling costs no throughput, because there was none to lose: tmux runs
commands on one thread.

[The benchmarks](benchmarks.md) show `Promise.all` over twelve creations costing
the same twenty-five processes as doing them in order, and arriving out of order
in two or three of every three runs.

Fanning out buys no work — `pipeline` does the same twelve in thirteen. Both
totals count the query that reads the result back, which is why neither is a
multiple of twelve.

An invocation whose last command blocks (`wait-for`, a popup, a prompt or a
menu) takes no slot, whatever runs before that command: it holds a client for as
long as the wait, and what releases it may need a slot.

An invocation with a command after the wait counts. A program's run is one of
the first kind, so it holds no slot for its life.

Waiting for a slot spends the request's own deadline rather than extending it.

A request that never gets one raises `TmuxTransportError` with `delivery` of
`"not_started"` — the one status a mutation may retry blindly — and `signal`
cancels the wait as it cancels the command.

An engine can put tmux behind SSH, a container, or a daemon. It receives the
complete invocation, including environment, stdin, cancellation, and deadline.

The
[engine example](mutations.md#tmuxengine-put-tmux-behind-ssh-a-container-or-a-daemon)
runs locally. A remote runner has the same obligations.

The seam is one structured invocation in and bytes plus status out. One at the
graph would make every implementer responsible for framing, capability gating
and normalization; this one leaves them responsible only for execution.

The request carries global flags and a nonempty command list separately, so an
engine cannot accidentally split a snapshot into several clients.

Honour its
[`daemonGuard`](https://libtmux.org/ts/reference/engine-daemonguard/)
with `guardRequest`, or bind the engine to one daemon.

`watch()` and `connect()` are the two calls an engine does not carry.

Both hold a local `tmux -C attach` process open, which is the thing an engine
exists to avoid needing, so they refuse rather than attaching to whichever tmux
this machine happens to be running.

`pipeline` and `batch` stay per-call-site choices because both stop at the first
failure. `batch` adds one final snapshot that turns printed ids into handles;
`pipeline` returns the printed lines directly.

Use `pipeline` or `batch` when command order matters; a connection does not make
concurrent mutations safe to reorder.

## Options and environments

Typed option and hook methods treat names as literal data, including `#`. Use
`cmd` when deliberately asking tmux to expand a computed name.

See [Handles and options](#handles-and-options) for inherited values.
[`OptionScope`](https://libtmux.org/ts/reference/constants-optionscope/) supplies the same lowercase scope values when a named
constant is clearer than a string literal.

[`removeEnvironment`](https://libtmux.org/ts/reference/server-server-removeenvironment/)
marks a variable for removal from new processes, so a stale `SSH_AUTH_SOCK`
stays out of a new pane.

[`unsetEnvironment`](https://libtmux.org/ts/reference/server-server-unsetenvironment/)
deletes the entry. See the [environment states](options.md#environments).

tmux's `update-environment` can add removal marks to a session.
[`SetEnvironmentOptions`](https://libtmux.org/ts/reference/types-setenvironmentoptions/) covers tmux's `-F` and `-h` as `expandFormat`
and `hidden`, and [`EnvironmentScope`](https://libtmux.org/ts/reference/types-environmentscope/) names the two scopes.

## Errors

A `TmuxTransportError` from a direct `snapshot()` or `kill()` exposes
`delivery`. For a mutation, `"not_started"` confirms that retrying can be done
without duplicating the command.

A timeout after dispatch may be `"indeterminate"` because tmux could have
applied the change. For a batch, read the failure and the number of acknowledged
replies. [Batch failure handling](#batching)

The refusal comes from tmux: a command carrying a raw id goes as `if-shell -F`
conditioned on the daemon's pid and start time, and tmux evaluates that inside
the same command queue entry that would run it.

The connected observer invalidates its runtime when that daemon disappears.
Reading a stale handle's captured fields still works; only commands are refused.

A slow tmux server can stop expanding a version or identity check and refuse a
command on the original server. The client checks the PID, start time and
version again only after tmux confirms the command never ran.

If all three still match, the client can send the command once more within the
original deadline. tmux checks the server identity again before running it. A
command carrying stdin or an ownership generation gets no second attempt.

If the same server refuses twice, `delivery` is `not_started`. Conflicting
output leaves delivery `indeterminate`.

A query that matches nothing raises
[`NoMatchError`](https://libtmux.org/ts/reference/errors-nomatcherror/),
one that matches several where you asked for one raises
[`MultipleMatchesError`](https://libtmux.org/ts/reference/errors-multiplematcheserror/),
and criteria the schema rejects raise `QueryValidationError`.

A `waitFor` that reaches its deadline with the condition still unmet raises
[`WaitTimeoutError`](https://libtmux.org/ts/reference/errors-waittimeouterror/),
which is worth catching by name: it says the state never arrived, where a
`LibTmuxError` from the same call says only that the connection ended and
nothing about the condition.

A criterion naming a field newer than the tmux that answered raises
[`VersionTooLowError`](https://libtmux.org/ts/reference/errors-versiontoolowerror/)
rather than matching nothing — the error names the field, the release that has
it, and the release running, because "no pane has this" and "your tmux has never
heard of this" are different answers.

Two bases sit above those.

Catch
[`ObjectNotFoundError`](https://libtmux.org/ts/reference/errors-objectnotfounderror/)
for "not there, however you asked": a query that matched nothing
(`NoMatchError`) and tmux refusing a target that does not exist
([`TmuxObjectNotFoundError`](https://libtmux.org/ts/reference/errors-tmuxobjectnotfounderror/))
both extend it.

[`MultipleObjectsError`](https://libtmux.org/ts/reference/errors-multipleobjectserror/)
is its counterpart and has one subclass today, `MultipleMatchesError`. Import
library errors from `libtmux` or `libtmux/errors`.

The deprecated Python-compatibility aliases (`libtmux/exc`, `LibTmuxException`,
`ObjectDoesNotExist`, `MultipleObjectsReturned`, `TmuxObjectDoesNotExist`,
`VersionTooLow`, `WaitTimeout`, `TmuxServerRestarted`,
`QueryValidationErrorCode`, `parseLegacyWhere`, and `Server.raiseIfDead`) and
the `vertical` option on `SplitOptions` and `JoinOptions` were removed.

Use canonical error names from `libtmux/errors`, `where(...)` criteria objects,
`server.checkAlive()`, and `direction: PaneDirection` instead.

`QueryValidationError.code` is now `reason`, because every error now carries a
`code` naming its own class.

Completed command results, including custom
[`TmuxEngine`](https://libtmux.org/ts/reference/engine-tmuxengine/)
results, use `exitCode` instead of `returncode`.

Update result construction and property reads together.
`TmuxCommandError.exitCode` is unchanged.

Transport failures retain their `kind`, `delivery`, partial output and optional
signal; they have no completed exit code.

A `TmuxEngine` that resolves without a numeric `exitCode` raises
`TmuxTransportError` with `kind: "contract"` rather than being read as a failed
command.

Use [`server.checkAlive()`](https://libtmux.org/ts/reference/server-server-checkalive/) to reject when the server cannot be reached.

For
[`pane.split()`](https://libtmux.org/ts/reference/pane-pane-split/),
`window.split()`, `pane.joinTo()`, and planned splits, use
`direction: PaneDirection.Below` (previously `vertical: true`) or
`direction: PaneDirection.Right` (previously `vertical: false`).

Omitting `direction` still splits below.

## Entry points and testing

The root export carries the everyday handle, query, operation, error, and
constant surface.

Each model is also its own subpath: `libtmux/server`, `libtmux/session`,
`libtmux/window`, `libtmux/pane`, `libtmux/client`, and `libtmux/selection`.

Supporting subpaths are `libtmux/constants`, `libtmux/common`, and
`libtmux/errors`.

A recording is JSON and replays a run rather than answering a query: the same
calls in the same order get the same answers, and one the recording never saw
raises rather than reporting an empty server.

Record guards are rewritten to the ones each replayed call asks for, so a
fixture is not tied to the run that made it.

Specialist subpaths keep their complete contracts out of the root:
`libtmux/engine` for custom execution engines, `libtmux/types` for the full
operation and event type inventory, and `libtmux/field-types` for generated
format-field, decoded-value, and handle-alias types.

## tmux versions

tmux can stop expanding a format partway through the server's version, process
ID and start time. If its reply ends at one of those field boundaries, libtmux
tries the read once more within the original deadline.

The requested command waits for a complete reply. A second incomplete reply
raises `TmuxTransportError`.

`bun run test:compat` runs the real-tmux gates against every build in
`LIBTMUX_TMUX_BUILDS` (a directory of prefixes) plus whatever is on PATH, and
says so when it only found one.

CI runs them against both ends of the range and a release in between, since a
difference between two releases is only visible when both are present.

`raw` is tmux's own string, so a development form such as `next-3.8` survives
the parsed fields.

Versions rank `next-X.Y` below `X.Y-rc`, below `X.Y`, below `X.Ya`, so a
development build or candidate has not yet reached the release it names, and a
form tmux does not print is refused.

tmux release candidates are not supported: a feature can require one only until
its release ships, and a candidate such as `X.Y-rcN` ranks below `X.Y`. See
[Release candidates](https://libtmux.org/tmux/guides/tmux-support/#release-candidates).

libtmux checks the daemon first. If the socket is empty and the command can
start a server, it checks the configured tmux executable with `-V`.

An initial check finding a version below 3.3a or an unrecognized report such as
bare `master` raises `VersionTooLowError` with `delivery` of `not_started`: the
requested command stays unsent.

A program may already have run when a later check fails, so read `delivery`
before retrying. Start or restart the server with a supported tmux release, or
pin the previous libtmux release.

### Refused commands

On an older tmux the MCP server answers a wait or a capture by reading the pane
and types `run_shell_command`'s script instead of staging it; `paste_text`
refuses with the version it needs.

A polling wait runs `capture-pane` on every poll, so an `after-capture-pane`
hook fires each time, and it joins wrapped rows as the stream does.

The guard reads each command's own argv. A command carried inside a string that
tmux parses itself is sent as written: the body of `if-shell`, the argument of
`run-shell -C`, a brace block, a hook, a key binding or a sourced file.

These are the refused commands, the releases they affect, and what happens
there:

- `break-pane` without `-n`: exact tmux 3.7 only. The server exits. tmux 3.7a
  fixes it ([`CHANGES`](https://github.com/tmux/tmux/blob/3.7a/CHANGES#L3),
  [the inverted name test in 3.7](https://github.com/tmux/tmux/blob/3.7/cmd-break-pane.c#L117-L124)).
- `select-layout` with a string tmux cannot parse: tmux 3.3 and 3.3a. The server
  exits. 3.4 answers "invalid layout".
- `refresh-client -l`: below 3.6a, and only with an attached client. The server
  exits at once on 3.3a when the client's terminal has the `Ms` clipboard
  capability, such as `xterm-256color` or `tmux-256color`, and on 3.4 to 3.6
  when the client leaves before its terminal answers.
- `delete-buffer -b NAME`, and `set-buffer -b NAME -n`: below 3.4. No crash; a
  name that does not exist acts on the newest buffer instead, so the wrong
  buffer is deleted or renamed.
- `split-window -p`: exactly 3.4. tmux answers "size missing" and changes
  nothing.
- `break-pane -n NAME` without `-P`: exactly 3.7. No crash; tmux accepts the
  command and ignores the name, so the window keeps its default name.
- Names containing `:` or `.`: exactly 3.7. tmux answers "invalid window name"
  and changes nothing.

The regular integration suite exercises both halves of the clipboard contract
with an attached `xterm-256color` client (`Bun.Terminal`) on Linux:

- Below tmux 3.6a, `refresh-client -l` raises `VersionTooLowError` with
  `delivery: "not_started"` before dispatch, leaving both the server and the
  attached client alive.
- On tmux 3.6a or newer, the attached-client tests verify both a full OSC 52
  query/reply round trip and early client disconnect before a reply. Node lanes
  skip the attached-client cases because they use `Bun.Terminal`.

```console
$ bun test packages/libtmux/tests/integration/optional_features.test.ts \
    -t 'clipboard'
```

Measured with Bun 1.4.5 and `TERM=xterm-256color` against unguarded raw
`tmux refresh-client -l` vs the library guard (`5` runs per configuration on
Linux arm64):

| tmux                         | Library guard (`refused` / `alive`) | Raw early disconnect (`server died`) | Raw OSC 52 reply (`buffer matched`) |
| ---------------------------- | ----------------------------------- | ------------------------------------ | ----------------------------------- |
| `3.3a`                       | `5/5` refused, `5/5` alive          | `5/5` died (`0/5` queries)           | `5/5` died immediately (`0/5`)      |
| `3.4`                        | `5/5` refused, `5/5` alive          | `4/5` died (`5/5` queries)           | —                                   |
| `3.5`, `3.6`                 | `5/5` refused, `5/5` alive each     | `5/5` died (`5/5` queries) each      | —                                   |
| `3.6a`, `3.7`, `3.8`, `3.8a` | allowed                             | `0/5` died (`5/5` alive) each        | `5/5` matched (`0/5` died) each     |

On exact tmux 3.7 the guard refuses a direct `break-pane` that has no `-n` and a
direct `break-pane -n NAME` that has no `-P`. It accepts
`break-pane -n NAME -P`, which is the supported spelling.

Only a nested or key-bound `break-pane` reaches tmux without that check, so give
each of those a name, or upgrade to 3.7a.

The
[default `prefix !` binding](https://github.com/tmux/tmux/blob/3.7/key-bindings.c#L358)
is itself a nameless `break-pane`, which no library check can reach.

Behaviour on a release that no CI lane builds is unverified.

## Dependencies

The library has no runtime npm dependencies. The default engine runs a
separately installed tmux executable. Set `tmuxBin` when creating the server
to use a path outside `PATH`.

Validation of tmux's own output is real work, so it did not go away: it lives in
a small internal validator with a Zod-shaped surface. Its failures carry the
value that failed, which Zod reports only by type.

## Documentation gates

From the repository root, run `bun run --cwd packages/libtmux typecheck:readme`
to check TypeScript examples in the library README and guides, including this
page.

Run `bun run --cwd packages/libtmux test:readme` to exercise the examples
against tmux. The report distinguishes blocks covered by a runnable example from
blocks with a stated reason to skip execution.

`bun run --cwd packages/libtmux typecheck:ambient-free` compiles a consumer
against the emitted declarations without Node or DOM types.
