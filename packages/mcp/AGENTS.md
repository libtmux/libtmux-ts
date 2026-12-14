# AGENTS.md

Rules for `@libtmux/mcp`, which serves one tmux server to Model Context
Protocol clients. The repository-wide rules are in [AGENTS.md](../../AGENTS.md)
and the files it routes to; this adds only what applies here.

## Four facts hold the design up

Each was read out of tmux's source or found by running the thing, and each is
expensive to rediscover.

**Output notifications are session-scoped.** `control_write_output` in
`control.c` returns early unless the pane's window is linked into the control
client's own session, so one connection cannot tail a whole server. Structural
notifications — `%pane-mode-changed`, `%sessions-changed` — are global;
`%output` is not. That is why `LiveHub` keys connections by session and opens
one only for a session something is watching.

**Attaching a control client does not resize anything.** `ignore_client_size`
in `resize.c` skips a control client that has not set `CLIENT_SIZECHANGED` or
`CLIENT_WINDOWSIZECHANGED`, which only `refresh-client -C` does. Nothing here
sends it. Send it and every persistent connection starts shrinking the panes of
whoever is attached.

**An error result must carry no `structuredContent`.** A client validates that
field against the tool's `outputSchema` whether or not `isError` is set, so a
failure with its own diagnostic shape is rejected as a protocol violation and
the model never reads the reason. `fail()` returns text alone for this.

**`run_shell_command` uses Core's shell framing for POSIX shells and `fish`.**
POSIX wrappers suspend Bash and zsh debug traps while setting up the markers
and remove the marker from the command's subshell before restoring traps and
running the command. `fish` wrappers serialize non-exported globals and
interactive/`config.fish` functions into an isolated `fish --no-config` child
wrapped in a non-interactive `fish` `SIGINT` handler. `csh`, `tcsh`, and
PowerShell remain unsupported, so the tool refuses them even with `force`. Code
with the tmux socket's authority can inspect the pane.

Core stages the framed script in a tmux buffer, writes it with `save-buffer`
into a fresh `mkdtemp` directory on the tmux server's host, and types only
a short sourcing line. Typing the full script made some interactive line
editors redraw on every byte.

The tmux server's host is not the pane's host. A pane running `ssh`, a
container, or another user's `su` has a shell that cannot open that file, and
nothing such a shell prints resembles a framing marker — so the run would
spend its whole budget waiting. The sourcing line tests for the file and
prints a `<id>_N` token when it cannot be read. Core answers that token by
typing the script itself. The test is
`[ -r … ]` rather than the status of `.`: `.` is a POSIX special builtin, and
dash abandons the whole command line when it fails, so `. path || fallback`
falls back under bash and zsh and silently does nothing under dash. The token
is assembled by `printf` rather than written out, because the pane echoes what
is typed and a literal one would read as a failure on every successful run.

`save-buffer` creates its target file mode however the umask says — world
readable under an ordinary 022, on any path — so the file cannot simply live
in a shared directory like `/tmp`: the `mkdtemp` directory is what keeps the
command text (secrets included) private, since its own mode is 0700 on POSIX
unconditionally, not subject to the umask. Same gap and same fix as
libtmux-go's `observePane` (`control_observation.go`). The sourcing line
quotes the path with `shellQuote` so an apostrophe in `TMPDIR` stays literal.

The process that staged the script removes it. Never append a cleanup
command to the shell input. The pane can still be running that command when
the next tool call checks the foreground process. A start marker proves
the shell has opened the file, so core can remove the directory while the
command runs. If a cancelled or timed-out call leaves the source line unread,
the settlement monitor owns cleanup until the file opens or the pane can no
longer run it. A hard crash before cleanup can leave the private directory
until the operating system removes it.

## Cancellation

Every wait takes the request's `AbortSignal` and stops on it. Without that a
cancelled call keeps its loop and its connection for the rest of a deadline
nobody is waiting on, so its gate is a unit test on `PaneTail.changed`.

## Two ways to read a pane, and they differ

`capture_since` reports the byte stream in write order and cannot resolve
cursor addressing. `capture_pane` reads tmux's rendered grid. They are not two
ways to read one thing, and the tool descriptions say so.

## Public surface boundary

The MCP is a curated, semantic surface for detached-safe operations. It does
not wrap libtmux one to one. Library parity does not imply MCP parity;
retain useful core APIs even when they have no public MCP route.

Keep modal, human-client UX out when a noninteractive equivalent exists. This
includes copy and clock modes, choose-tree, command prompts, menus, popups, and
mouse gestures. Use `capture_pane` for the rendered grid and history,
`search_panes` for discovery, `snapshot_pane` for content and reported mode, and
`capture_since` for cursor-based observation. Report a human-owned mode instead
of entering or cancelling it.

Paired cleanup, unclear ownership, or dependence on a key table, mouse,
clipboard, attachment, or timing are signals to exclude a route from MCP. Core
library APIs remain available to explicit programmatic clients.

`run_program` qualifies because its pairing never leaves the call: the pane it
creates is removed before it returns, and after a crash of this server tmux
ends the program and removes the pane once the lease this server renews runs
out, so no later call owns cleanup. The one gap is a split, whose lease
arrives with the program: a crash between making the split and starting the
program leaves its dead placeholder. `keep`, which hands the pane to a
person, is opt-in.
`start_program` pairs with `stop_program` and qualifies the same way: a
lifetime this server enforces ends every program it starts whether or not the
stop ever comes, and the lease ends it if this server dies. `stop_program` sits
in `execute` with it, since it ends only what this server started; `teardown`
is for what someone else made.

Every public tool belongs to exactly one ADR toolset. The manifest owns its
runtime registration, schemas, capability report, documentation, and tests.
