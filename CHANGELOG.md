# Changelog

Notable changes to `libtmux-ts`.

This file is the product-level history: what each release brought across the
packages, which version each package shipped at, and the changes that span
packages, such as documentation, CI, tests, build and release tooling. A change
to one package is in that package's changelog, with its details and
migrations:

- [`libtmux`](packages/libtmux/CHANGELOG.md)
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md)
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md)
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md)

Releases are numbered `0.1.N`, and each release increments `N`. The packages
are released together and share one version, except that `@libtmux/workspace-cli`
first shipped in 0.1.0-alpha.11. The API is not settled: any release may change
or remove exported identifiers, and each package's changelog marks its breaks.
Pin an exact version to avoid one. Releases before `0.1.0` were alphas, and
their entries below keep that name.

Releases before 0.1.0-alpha.7 are in the package changelogs, which also hold
the repository-wide entries written before this file existed: the `libtmux`
changelog has the documentation, CI and release tooling entries up to 0.1.2.

<!-- KEEP THIS PLACEHOLDER: new work lands under "Unreleased" until a release is cut. -->

<!-- toc -->

- [Unreleased](#unreleased)
- [0.1.9 (2026-12-18)](#019-2026-12-18)
- [0.1.8 (2026-12-18)](#018-2026-12-18)
- [0.1.7 (2026-12-14)](#017-2026-12-14)
- [0.1.6 (2026-12-14)](#016-2026-12-14)
- [0.1.5 (2026-12-13)](#015-2026-12-13)
- [0.1.4 (2026-11-22)](#014-2026-11-22)
- [0.1.3 (2026-11-22)](#013-2026-11-22)
- [0.1.2 (2026-10-31)](#012-2026-10-31)
- [0.1.1 (2026-10-31)](#011-2026-10-31)
- [0.1.0 (2026-10-25)](#010-2026-10-25)
- [0.1.0-alpha.15 (2026-10-24)](#010-alpha15-2026-10-24)
- [0.1.0-alpha.14 (2026-10-20)](#010-alpha14-2026-10-20)
- [0.1.0-alpha.13 (2026-10-18)](#010-alpha13-2026-10-18)
- [0.1.0-alpha.12 (2026-09-27)](#010-alpha12-2026-09-27)
- [0.1.0-alpha.11 (2026-09-26)](#010-alpha11-2026-09-26)
- [0.1.0-alpha.10 (2026-09-19)](#010-alpha10-2026-09-19)
- [0.1.0-alpha.9 (2026-09-12)](#010-alpha9-2026-09-12)
- [0.1.0-alpha.8 (2026-09-06)](#010-alpha8-2026-09-06)
- [0.1.0-alpha.7 (2026-08-30)](#010-alpha7-2026-08-30)

<!-- /toc -->

## Unreleased

### Development

- Development, the release workflow, and the tmux CI lanes run Bun 1.5.0, and CI
  runs Bun 1.3.14 and 1.5.0. The published `engines.bun` floor stays
  `>=1.3.14`. (#631)

## 0.1.9 (2026-12-18)

Release `0.1.9` ships `libtmux` 0.1.9, `@libtmux/mcp` 0.1.9,
`@libtmux/workspace` 0.1.9, and `@libtmux/workspace-cli` 0.1.9. It removes the
deprecated Python-compatibility aliases, tightens option unions and type
narrowing, fixes `sideEffects: false` purity, propagates creation `timeoutMs`
through follow-up snapshots and cold probes, stops lease renewal on restart,
bounds capture rows, splits `packages/libtmux/README.md` into focused guides,
and enforces verified TOCs across long guides and package READMEs.

### Documentation

- `packages/libtmux/README.md`: split into a front door with task guides under
  `packages/libtmux/docs/`, and deduplicated `docs/watch.md` and
  `docs/observations.md`.
- `scripts/check-doc-claims.ts`: verify `<!-- toc -->` blocks across
  `packages/libtmux/docs/{contracts,mutations,observations,options,queries}.md`
  and `packages/{mcp,workspace,workspace-cli}/README.md`.
- `packages/libtmux/scripts/ratchet`: lowered ceilings to `0` for long source
  comments, doc blocks, and summaries, tightened `readme-lines`, and extended
  doc-block scanning to single-line `/** ... */` comments.

### Core and workspace

- `libtmux`: removed deprecated Python-compatibility aliases, tightened option
  unions and type narrowing, fixed `sideEffects: false` purity, propagated
  creation `timeoutMs` through follow-up snapshots, aborted lease renewal on
  restart, and bounded capture rows.
- `@libtmux/workspace`: accepted refined `TmuxName` values from `isTmuxName`.

## 0.1.8 (2026-12-18)

Versions: `libtmux` 0.1.8, `@libtmux/mcp` 0.1.8, `@libtmux/workspace` 0.1.8 and
`@libtmux/workspace-cli` 0.1.8.

`0.1.8` verifies daemon identity on direct creation replies, preserves
linked-window split placement, prefixes server-scope fields on non-server
handles, validates options bags and core positional arguments before calling
tmux, types `CaptureOptions.start` and `end` for `"-"`, documents the
`null`-vs-`undefined` contract, and adds the `ratchet` CI gate.

- [`libtmux`](packages/libtmux/CHANGELOG.md#018-2026-12-18): verifies daemon
  identity on direct creations and preserves linked-window split placement
  (#616); renames server-scope aliases on non-server handles to `server*`,
  validates options bags and core positional arguments, types `start`/`end` as
  `number | "-"`, documents the `null`-vs-`undefined` contract, and moves the
  `Server` overview to `docs/server.md` (#617).
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#018-2026-12-18): no
  package-specific changes.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#018-2026-12-18): no
  package-specific changes.
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#018-2026-12-18):
  no package-specific changes.
- Development: `bun run ratchet`, from `packages/libtmux`, holds export,
  method, deprecation, README, and comment counts to committed ceilings in the
  `static` CI job. (#617)

## 0.1.7 (2026-12-14)

Versions: `libtmux` 0.1.7, `@libtmux/mcp` 0.1.7, `@libtmux/workspace` 0.1.7 and
`@libtmux/workspace-cli` 0.1.7.

`0.1.7` adds interactive `fish` shell command framing in `libtmux` and
`@libtmux/mcp`, aligns `@libtmux/workspace` with omitted/`null`/bare `-` window
shorthands, enables attached-client clipboard tests by default, and enforces
self-contained example lifecycles in documentation checks.

- [`libtmux`](packages/libtmux/CHANGELOG.md#017-2026-12-14): supports
  interactive `fish` panes in `Pane.runCommand` and `runFramedShellCommand`
  (#605), and runs attached `xterm-256color` clipboard tests by default under
  Bun (#604).
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#017-2026-12-14): supports
  interactive `fish` panes in `run_shell_command` and `inheritShell`. (#605)
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#017-2026-12-14):
  defaults omitted or `null` `windows` and bare `null` window entries to one
  blank window while rejecting explicit `windows: []`. (#607)
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#017-2026-12-14):
  no package-specific changes.
- Tooling & docs: `bun run docs:claims` rejects shell setup/teardown
  prerequisites (`mktemp`, cleanup `trap`, `unset TMUX`, manual `tmux`
  lifecycle commands) in public README shell blocks via `scripts/doc_lifecycle`,
  and `examples/quickstart/showcase.test.ts` verifies concurrent isolated runs.
  (#606)
- `packages/libtmux/tests/integration/optional_features.test.ts` runs attached
  `xterm-256color` clipboard refusal (`< 3.6a`), OSC 52 reply (`>= 3.6a`), and
  early-disconnect control tests under Bun, with counts (`3.3a`–`3.8a`) in
  [contracts guide](packages/libtmux/docs/contracts.md#refused-commands). (#604)

## 0.1.6 (2026-12-14)

Versions: `libtmux` 0.1.6, `@libtmux/mcp` 0.1.6, `@libtmux/workspace` 0.1.6 and
`@libtmux/workspace-cli` 0.1.6.

`0.1.6` batches `findOrCreatePane` identity reads on tmux 3.8+ (reducing 6-pane
lookups from 7 invocations to 2), skips unnecessary readiness waits on blank or
custom-shell panes in `@libtmux/workspace-cli`, expands contracts and guide
examples across `libtmux`, and hardens MCP example error reporting, test
cleanup diagnostics, and stream/screen verification.

- [`libtmux`](packages/libtmux/CHANGELOG.md#016-2026-12-14): batches
  `findOrCreatePane` up to 64 panes per invocation on tmux 3.8+ (`<= 128`-byte
  option names) and adds runnable client, pane-generation, and inherited-option
  guide examples.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#016-2026-12-14): no
  package-specific changes (`examples/mcp-agent` preserves tool errors cleanly).
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#016-2026-12-14): no
  package-specific changes.
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#016-2026-12-14):
  skips pane readiness waits on blank, `shell`, and `window_shell` panes.

### Development

Contributor installs use oxlint 1.97.0 to check the library and workspace
for unsafe declaration merges. (#509)

The `Server.watch()` type test now fails if its switch misses an event.
The type checker names the event that still needs a case. (#473)

Contributor installs use Node 22.20.7 types across the workspace. The
package check catches a conflicting version in the root override. (#469)

`examples/mcp-agent` reports the tool name and the server’s explanation
when a call fails. A command with a nonzero exit status still returns
its output and status, and the tournament test remains standalone. (#495)

The MCP test for shared control clients now checks shutdown when the
reader receives its reply, even if the sender is still waiting. (#491)

The MCP polling test now detects a match on echoed input when a pane writes
its reply on the same line. (#485)

The [contracts guide](packages/libtmux/docs/contracts.md#handles-and-options)
shows why a session inherits its history limit even when its own options
omit it. The guide's TypeScript examples now compile and run with the README.
(#526)

The test for a batch that closes the last session now waits for the daemon
to exit before checking the empty socket. (#536)

Program lease tests release the caller even if a pane disappears during a
check. The Node tests start the caller on Node with the built library.
(#528)

`Pane.capture` can show the same screen for two jobs with different output
and exit statuses. The pane I/O tests compare both jobs against native tmux
on tmux 3.8 and later. (#515)

The workspace CLI tests check the original child process after cancellation
or exit. On Linux they recognise a child that exits during the check. (#461)

The test kit keeps reporting cleanup failures to subscribers by name after
Bun collects unused objects. The original error stays intact. (#451)

## 0.1.5 (2026-12-13)

Versions: `libtmux` 0.1.5, `@libtmux/mcp` 0.1.5, `@libtmux/workspace` 0.1.5 and
`@libtmux/workspace-cli` 0.1.5.

`0.1.5` adds bounded live `PaneTail` observation, cell/row capture, format
monitors, application events, scoped ownership handles, one-shot probe/read
retries, and restart-safe launch delivery tracking in `libtmux`, aligns MCP
discovery/waiting/recovery across `@libtmux/mcp`, and updates
`@libtmux/workspace` and `@libtmux/workspace-cli` (Python `tmuxp==1.84.0` floor)
across all 13 supported tmux releases (`3.3a` through `3.8a`).

- [`libtmux`](packages/libtmux/CHANGELOG.md#015-2026-12-13): adds `PaneTail`,
  `PaneSet`, `Pane.watchScreen`, `Pane.captureCells`, `Pane.captureRows`,
  `Server.createFormatMonitor`, `Server.armEvent`, scoped ownership (`withOwned`),
  native catalogue introspection, bounded single-retry probes, and breaking
  upgrades for `Selection`, `Server.batch` (`TmuxBatchError`), `Program.output()`,
  `TmuxEventStream`, `checkResult`, and scoped hook names.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#015-2026-12-13): aligns initialize
  instructions (`input literalization`), `tools/list`, and `tmux://capabilities`,
  removes `no_stream`, adds monotonic deadlines and retry-safety guidance on
  launch failures, and hardens `wait_for_text` echo/readiness handling.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#015-2026-12-13):
  preserves existing pane identities and window indices across reapplies, isolates
  startup input per pane, records `paneInputDelivery`/`failed`, and rejects
  unreachable sockets.
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#015-2026-12-13):
  updates optional Python extension/shell support to `tmuxp==1.84.0` (Python
  3.11+ including 3.15), aligns per-command Enter/delay defaults, and improves
  socket diagnostics.

### Development

The MCP wait and session attachment tests wait for live attach or polling
capture before sending input, killing the server, or reading attached
counts, and settle pending calls on failure. (#597)

Linux test fixtures now finish cleanup when another worker has already
removed the same run’s empty owner escrow. (#412)

The format generator keeps public and private declarations under the same
source directory. Running its tests leaves the temporary parent clean. (#510)

`bun run --cwd packages/libtmux capabilities:catalogue /path/to/tmux`
regenerates the native catalogue from a local tmux checkout. Each release
records its source revision. (#225)

`tmuxCatalogue("3.8a")` and `Server.capabilities()` recognize the
[tmux 3.8a release](https://github.com/tmux/tmux/releases/tag/3.8a).
Pull requests run against tmux 3.3a and 3.8a. (#426)

The Linux workflow runs its test commands beside an outer private tmux server
and checks that they leave its socket and sessions alone. (#143)

The declaration and lint checks in `packages/libtmux` now honor
`LIBTMUX_TEST_DEADLINE_SCALE` on slower machines. Both stop a tool
that exceeds its deadline. (#561)

The MCP framed-script permission test now runs with a private contributor
`TMPDIR`. (#298)

`bun run ci:config` now rejects a release workflow that skips the notes
command or ignores its failure. (#511)

- Full CI runs exercise the daemon refusal tests against tmux 3.2a in the
  supported floor lane. (#308)

Workspace CLI tests allow time to attach to the last workspace and to
reload a frozen session on a busy host. (#489)

On busy machines, the workspace CLI load tests now honor
`LIBTMUX_TEST_DEADLINE_SCALE` for pane creation, command defaults and all
39 layout cases. (#583)

The workspace CLI test checks that a slow read still returns the ID of the
session a Python extension built. (#483)

The four release archives contain the local documents targeted by their README
links. Package checks verify those links and Markdown anchors directly in the
packed tarballs. (#274)

`docs/api.md` keeps object types in function signatures and introduces
Session, Window, Pane and Client. The Client section explains which
values survive a detach. (#493)

- The tag workflow publishes the core package notes to GitHub Releases after
  all four npm artifacts pass verification. Reruns update the existing release.
  Packing requires a nonempty core changelog section for the tagged version.
  (#306)

The API examples now move a pane to a different window and look up the
current session from inside tmux. The guide shows how to check the result of
`Pane.sendKeys`. (#456)

The paste and program examples now flag the tmux 3.8 requirement before
the first call. `Pane.waitForText` works from tmux 3.3a. (#507)

The pane-output example test waits for its control client to attach before the
writer emits the marker. (#291)

The pane output example stops its private server even if `list-sessions`
fails. If tmux refuses shutdown, the example reports the path to the
live socket. (#585)

Eleven standalone examples keep the private socket reachable and report its
path if tmux refuses shutdown. The run-to-exit example checks for incomplete
output before printing the result. (#538)

The [word-count
example](examples/watch/README.md#count-words-in-a-worker-pane) sends a
request to a worker window and reads its reply through a control-mode stream. (#270)

Copied README examples start and stop their own private tmux servers.
The `Server.watch` and `Server.connect` examples create the windows they
wait for and clean them up on exit. (#434)

[Standalone programs](examples/README.md#run-one-capability) exercise typed
navigation, key input, program completion, window management and layout on
private tmux servers. (#270)

Parallel program and pane-wait tests keep reading tmux output while another
test waits for an expected rejection. (#443)

The workspace CLI tests read the exit status only after the shell finishes
writing it. A successful load can no longer fail the test with an empty
status file. (#579)

The Linux Bun checks now allow 35 minutes for runner setup and package tests.
(#309)

- The documentation check covers the workspace CLI’s Bun floor and platform
  statement and the nested control-mode benchmark. (#310)

The Node cleanup test honors `LIBTMUX_TEST_DEADLINE_SCALE` on slow
hosts. (#449)

The Linux and Node test suites now verify command deadlines independently of a
fresh client’s initial tmux version probe. (#311)

The program tests now exercise automatic lease renewal and allow time
for all three screen reads after a program exits. (#459)

The program cancellation test waits for tmux to confirm startup. The
moving-pane tests check that the pane reached the requested session,
even when its old session stays open. (#457)

The Node suite now runs server queries whose test names include line breaks
from tmux errors. The deadline check measures the time left after the
version probe. (#487)

The Linux test harness waits for an exiting tmux process before it releases
its fixture directory. (#342)

The package check waits for the analyzer child to start before testing
that a timeout closes both output pipes. (#501)

The Linux test suite distinguishes an exited child awaiting collection from a
live process and verifies its cleanup. (#328)

The program shutdown test waits for the wrapper and its child to exit.
Parallel workers can run the abandoned server test without collecting each
other’s fixtures. (#433)

The Linux integration fixtures now start with `LANG` and `LC_*` unset.
The bootstrap client requests UTF-8 so tmux preserves the separators in
its launch response.

Linux tests can close the last session during cleanup. The fixture checks
that its tmux process exited before releasing the directory. (#505)

The Node control-mode fixture uses a shorter socket path and reports child
startup errors while waiting for its readiness marker. (#329)

The MCP idle pane test waits for text to arrive before checking that it
remains readable after expiry. (#467)

The MCP input-contract tests wait for the framed script to appear before
checking its permissions and location. (#297)

MCP timing tests keep their elapsed-time bounds when the system clock changes
during echo or program output. (#326)

Node and Bun both check that waking a program wait releases its timer so
the caller can exit. (#524)

`Server.snapshot` tests check that the configured deadline reaches the engine.
A separate test delays a tmux reply to check the timeout on fast machines.
(#517)

The program benchmark now stops on failed commands and checks every line.
The [capture results](packages/libtmux/docs/contracts.md#the-end-race)
record incomplete output with the 50 ms wait on tmux 3.8. (#540)

The last-pane test waits for the child to start before removing its pane.
Parallel cancellation checks let other tmux clients finish reading their
replies. (#513)

`TestServer` starts ordinary owned panes in a non-login `/bin/sh` by default.
Fixtures can supply an explicit environment for native shell startup. MCP
staging and live-output checks wait for the observation they assert. (#341)

### Examples

The MCP tournament runs in a Bun project with the published packages. It
starts the installed server over stdio and closes its private tmux server
when play ends. (#591)

`examples/quickstart/quickstart.ts` runs directly on Bun and on Node 22.18 or
newer. It creates a private server, prints the window rename and cleans up its
socket. (#336)

CI installs tmux with `libtmux/setup-tmux`, using prebuilt release binaries
where available. The contributor guide shows how to install local tmux
versions with `libtmux/mise-tmux`. (#278)

`test:node` runs the core suites on tmux 3.3a. Its program scenario checks the
version refusal on older servers and executes programs on tmux 3.8 and newer.
(#296)

The workspace CLI test gives both loads time to finish before checking
that the second load kept the added window and the other session. (#530)

The CLI tests run `--help` for each command in the reference. A failure
now names the command, including nested imports. (#581)

The CLI tests cover a successful workspace load that warns while its shell is
still starting. (#300)

The MCP agent example follows a pane cursor across separate output chunks
when a shell prompt arrives before the command's output. (#402)

- Release preparation checks the package versions and internal `libtmux` ranges
  in `bun.lock` before packing the release. (#301)

- The pane observation example compares echoed input, erased output, reflow, redraw and command completion on a private tmux server.
  Its guide distinguishes screen samples, matching lines, future output, MCP
  cursor reads, and command exit status. The full comparison requires tmux 3.8
  or newer. Older supported releases report the command-completion refusal. (#346)

The generated API reference reads the public root exports, including renamed
declarations. Deprecated exception aliases carry the deprecation information
from their declarations. (#195)

The example-width check covers the READMEs, runnable TypeScript examples and
generated API reference. The examples fit in 80 columns. (#52)

`examples/capture/golden.ts` compares the rendered screen after a resize and
reports the first differing character. The capture recipes name their tmux
floors so each one runs on a daemon that supports its commands. (#271)

`examples/mcp-agent/tournament.ts` runs a tournament through an MCP stdio
client. It reads scores from the match panes and uses those readings to rank
the teams. (#272)

The `tmux-workspace load` quickstart shows how to tell whether it created
a session and how to leave other sessions running on the same server. (#577)

The README quickstart runs on Node 22.0 and Bun without flags. The task
list links to examples and gives the workspace CLI’s Node minimum. (#465)

The `libtmux` package README shows how to run `quickstart.mjs` on Node.js
or Bun and what the program prints. (#586)

The README quickstart states each example’s tmux floor and helps choose a
screen read, output stream, or command result. The packaged control-mode
guide covers subscriptions, busy panes, and waiting for a snapshot. On tmux
3.7 and newer, the `Server.watch` recipe waits for its worker and reply on a
private server. A refused shutdown leaves its address available. (#273)

### Development

- Run the quickstart, capture, agent, and workspace examples on a tmux server
  lent by the docs arena. Each artifact reports the daemon PID, socket, and
  challenge for verification. (#10)

The workspace CLI editor fixture publishes its complete PID before the test
interrupts the CLI and checks that the editor exits on Linux. (#344)

The snapshot test checks 24 reads during window changes. The pane wait
test times cancellation before tmux cleans up its event channel. (#547)

Cancellation tests wait for tmux to receive a command. The snapshot test
checks that a late read failure leaves the stream closed. (#479)

The Linux program lease tests wait for the pane process to exit after tmux
removes its private session or window. (#405)

- In a trusted checkout, `mise exec` selects a development socket for that worktree. The contributor guide covers agent shells and MCP registrations.
  (#292)

The session lease example shows when an owner can renew or release a session
and when a native expiry can leave a session behind. (#343)

An opt-in test checks that `refresh-client -l` receives the attached terminal’s
reply in a tmux paste buffer on tmux 3.6a and later. (#518)

- The quickstart and package examples use private sockets. Each run cleans up its own server, including when an example fails.
  (#322)

## 0.1.4 (2026-11-22)

Versions: `libtmux` 0.1.4, `@libtmux/mcp` 0.1.4, `@libtmux/workspace` 0.1.4 and
`@libtmux/workspace-cli` 0.1.4.

Package manifests now point `homepage` to each package's `libtmux.org`
documentation section, READMEs document Node.js 22+, Bun 1.3.14+, TypeScript
5.7+, and plain ESM JavaScript with separate single-command install fences for
`npm`, `pnpm`, `yarn`, and `bun`, the install canary verifies all four package
managers on Node 22 and Bun, and tag releases run the boundary tmux lanes.

- [`libtmux`](packages/libtmux/CHANGELOG.md#014-2026-11-22): `package.json`
  sets `homepage` to `https://libtmux.org/en/ts/latest/core/` and includes
  Node.js in `description` and `keywords` (#241).
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#014-2026-11-22): `package.json`
  sets `homepage` to `https://libtmux.org/en/ts/latest/mcp/` (#241).
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#014-2026-11-22):
  `package.json` sets `homepage` to `https://libtmux.org/en/ts/latest/workspace/`
  (#241).
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#014-2026-11-22):
  `package.json` adds `homepage`, `bugs`, `author`, and `keywords` (#241).

### Development

- `packages/libtmux/scripts/check-install.ts` installs and verifies the packed
  tarball across `npm`, `pnpm` (`.pnpm` symlinked virtual store), `yarn`, and
  `bun` against TypeScript 7.0, the TypeScript 5.7.3 floor, Node 22 ESM, Node
  22 native TypeScript (`--experimental-strip-types`), and Bun, with Corepack
  `pnpm` and `yarn` provisioned in `Gates` and `publish`. (#241)
- Development, release workflows, and the tmux CI lanes run Bun 1.4.5, and the
  `Gates` matrix runs Bun 1.3.14 and 1.4.5 instead of keeping intermediate
  `1.4.x` legs. The published `engines.bun` floor stays `>=1.3.14`. (#238)
- Tag releases (`publish.yml`) verify the oldest and newest supported tmux
  releases (`scope: edges`) instead of running every historical release,
  preview branch, and `master` before publishing; `workflow_dispatch` with
  `scope=full` continues to run the whole table on demand. (#239, #240)

### Documentation

- `README.md` and package READMEs name Node.js, Bun, and TypeScript in the hero
  contract, replace collapsed or Bun-only install blocks with separate
  single-command `console` fences for `npm`, `pnpm`, `yarn`, and `bun`, state
  TypeScript 5.7+ and plain ESM JavaScript floors, and show `Quickstart`
  execution on both Node 22 and Bun. (#241)

## 0.1.3 (2026-11-22)

Versions: `libtmux` 0.1.3, `@libtmux/mcp` 0.1.3, `@libtmux/workspace` 0.1.3 and
`@libtmux/workspace-cli` 0.1.3.

`Server.saveBuffer` creates new files readable only by their owner (`0600`),
the unused `libtmux/formats` subpath is removed, `@libtmux/mcp` can start an
initial session on a named socket with `LIBTMUX_START_SESSION`, and
`tmux-workspace load` resolves `./` and `../` `start_directory` paths from the
workspace file's directory.

- [`libtmux`](packages/libtmux/CHANGELOG.md#013-2026-11-22): `Server.saveBuffer`
  creates missing files with mode `0600` and treats `#` in paths literally
  (#222). `libtmux/formats` and its default field lists are removed (#214).
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#013-2026-11-22): adds
  `LIBTMUX_START_SESSION` to create a session when no server answers on
  `LIBTMUX_SOCKET` or `LIBTMUX_SOCKET_PATH` (#211).
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#013-2026-11-22):
  `tmux-workspace load` resolves `./x` and `../x` `start_directory` values
  against the workspace file's directory at every level (#202).
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#013-2026-11-22): no
  entries.

### Development

- Type-aware and AST lint gates cover root `scripts/**` and `libtmux` test and
  tooling suites through a root solution `tsconfig.json`, restore the `oxc` and
  `import` plugins in `.oxlintrc.json`, enforce `return-await`, exhaustive
  switches, error-cause preservation, and side-effect-free type imports, and
  sort imports through `.oxfmtrc.json` while excluding generated API reference
  docs and changelogs from formatting rewrites. (#237)
- No test, script or CI step in the core package compares this port with Python
  libtmux or starts a Python interpreter. The `where_regex` corpus, the
  differential suite that cloned Python libtmux on every tmux lane, the parity
  ledger and its fixtures, and the stale notes under `attic/` are removed, so a
  tmux lane no longer sets up uv or Python libtmux, and the release gate is the
  integration suite alone. The test runners' pidfd reaper, launch-hold wrapper
  and record-lock probe run as TypeScript under Bun, and `LIBTMUX_TEST_BUN`
  replaces `LIBTMUX_TEST_PYTHON` for the reaper. The workspace CLI keeps
  `LIBTMUX_TEST_PYTHON` for its tmuxp bridge tests. The tests' stand-ins for
  tmux are TypeScript programs that Bun runs, written by
  `packages/libtmux/tests/support/fake_tmux.ts`, and the workspace CLI's
  terminal tests take their pseudo-terminal from `Bun.spawn`. (#214)
- The workspace CLI tests compare each of tmuxp's example files with a structure
  written by hand from what tmuxp documents, build it on a private tmux to
  compare the window and pane tree, and check
  `tests/fixtures/tmuxp-examples/syntax-support.json` against the loader. No
  test needs tmuxp or Python for them. (#202)
- CI builds tmux and runs `apt-get` through the shared build-tmux and apt-get
  actions of `libtmux/.github`, pinned by commit, validating cached tmux
  installations against the runner image and bounding mirror hangs;
  `check-ci-config.ts` refuses raw `apt` or `apt-get` calls in workflows. The
  repository no longer carries its own `tmux_build.py`, `tmux-releases.toml`,
  `scripts/apt-get.sh` or `scripts/build-tmux.sh`. (#169, #197)
- Every test entry point runs in a sandbox: an owner-only directory that
  becomes `TMUX_TMPDIR`, with `TMUX`, `TMUX_PANE`, `LIBTMUX_SOCKET` and
  `LIBTMUX_SOCKET_PATH` removed, so a test, doctest or example that names no
  socket reaches a server of the run's own. `bun test` enters it from the
  `bunfig.toml` in the repository root, each package and each example; the
  runners, the documentation and install gates and the Node lane enter it
  themselves. A server a run leaves on any socket under the sandbox is
  stopped, and fails the run. (#176)
- The MCP settle test "releases a pane whose daemon PID vanished" no longer
  samples `settled` against a timer. It waits on a signal that settlement is
  parked, and its probe is given a PID other than the test process's own.
  (#180)

### Documentation

- `Window` and `Pane` reference pages carry task-grouped member directories
  (#212), READMEs lead with installation, runtime floors, and `Quickstart`
  using portable CommonMark callouts (#194, #235), and the documentation site
  builds from newer shared `libtmux/docs` revisions (#170, #178, #181, #234).

## 0.1.2 (2026-10-31)

Versions: `libtmux` 0.1.2, `@libtmux/mcp` 0.1.2, `@libtmux/workspace` 0.1.2 and
`@libtmux/workspace-cli` 0.1.2.

A socket chosen by the environment now reaches the library, the MCP server and
`tmux-workspace`. `new Server()` reads `LIBTMUX_SOCKET_PATH`, else `LIBTMUX_SOCKET`, and
with neither set passes tmux no socket, so tmux picks the server: the one
`TMUX` names, otherwise its default socket. This is a behaviour change.

- [`libtmux`](packages/libtmux/CHANGELOG.md#012-2026-10-31): `new Server()`
  reads the two variables when given no `socketName` or `socketPath`.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#012-2026-10-31): the server no
  longer starts a tmux server of its own on the `libtmux-mcp` socket, and
  `teardown` is no longer in the default toolsets. Set
  `LIBTMUX_SOCKET=libtmux-mcp` to keep the old server.
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#012-2026-10-31):
  `tmux-workspace` uses the same variables and no longer always passes the
  socket `TMUX` names as `-S`.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#012-2026-10-31): no
  entries.

CI now runs tmux 3.3a and 3.8 on each push and the whole table for a release
(#164), as the `libtmux` changelog records.

## 0.1.1 (2026-10-31)

Versions: `libtmux` 0.1.1, `@libtmux/mcp` 0.1.1, `@libtmux/workspace` 0.1.1 and
`@libtmux/workspace-cli` 0.1.1.

This release runs programs in a pane of their own, and waits on the panes of
programs it did not start.

- [`libtmux`](packages/libtmux/CHANGELOG.md#011-2026-10-31): adds
  `Server.run` and `Server.spawn` for running a program, `Pane.waitForExit`,
  `Pane.waitForCommand` and `Pane.waitForText`, and passes `-u` on every
  command so a locale that does not name UTF-8 reads tmux's answers whole.
  JSON layouts require tmux 3.8.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#011-2026-10-31): adds
  `run_program`, `start_program`, `read_program`, `stop_program` and
  `wait_for_exit`; `run_program`, `start_program` and `wait_for_exit` require
  tmux 3.8. `run_shell_command` answers
  `pane_died` promptly, and the server shuts down on SIGTERM, SIGINT and
  SIGHUP.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#011-2026-10-31) and
  [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#011-2026-10-31):
  no entries.

The READMEs show the program recipes, each wait's docs give its bound after a
`kill-pane`, and the README says tmux release candidates are unsupported.

## 0.1.0 (2026-10-25)

Versions: `libtmux` 0.1.0, `@libtmux/mcp` 0.1.0, `@libtmux/workspace` 0.1.0 and
`@libtmux/workspace-cli` 0.1.0.

The first release without an `-alpha` tag. No package's changelog records a
code change. The READMEs, `SECURITY.md` and `CONTRIBUTING.md` drop the alpha
warning for one saying any release may change or remove exported identifiers,
and the `libtmux` README says which nested tmux commands the argv guard does
not check. See the [`libtmux`](packages/libtmux/CHANGELOG.md#010-2026-10-25)
changelog.

## 0.1.0-alpha.15 (2026-10-24)

Versions: all four packages 0.1.0-alpha.15.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha15-2026-10-24): a literal
  `refresh-client -l` needs tmux 3.6a and refuses with `VersionTooLowError` on
  an older daemon, because it stops the server on 3.3a and on 3.4 through 3.6.
- `@libtmux/mcp`, `@libtmux/workspace` and `@libtmux/workspace-cli`: no
  entries.

## 0.1.0-alpha.14 (2026-10-20)

Versions: all four packages 0.1.0-alpha.14.

Features above the supported floor refuse on an older tmux with
`VersionTooLowError` before anything is sent.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha14-2026-10-20):
  `Server.watch`, `Server.connect` and `Server.withConnection` need tmux 3.7,
  `Server.deleteBuffer` needs 3.4 and `Server.runShell` needs 3.5. The releases
  each gate refuses are in one registry, serialized as `capabilities.json`.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha14-2026-10-20):
  `paste_text` needs tmux 3.4, and `wait_for_text` polls with `capture-pane`
  below tmux 3.7.
- `@libtmux/workspace` and `@libtmux/workspace-cli`: no entries.

CI no longer runs macOS; the READMEs and `CONTRIBUTING.md` say macOS is
supported on a best-effort basis. (#88)

## 0.1.0-alpha.13 (2026-10-18)

Versions: all four packages 0.1.0-alpha.13.

The packages require tmux 3.3a or newer, judged by the running server's
version. An earlier server is refused with `VersionTooLowError` before anything
is sent.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha13-2026-10-18): the
  refusal covers `Server` methods, `cmd`, batches, plans, `watch` and
  `connect`; `MINIMUM_TMUX` and `assertSupportedTmux` export the floor. To keep
  an older tmux, pin `libtmux@0.1.0-alpha.12`.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha13-2026-10-18): a tmux
  below the minimum returns a failure result that names the fix.
- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#010-alpha13-2026-10-18):
  `tmux-workspace` checks the tmux it uses before Python starts it, and fails
  with the `tmux_unsupported` code below the minimum.
- `@libtmux/workspace`: no entries.

## 0.1.0-alpha.12 (2026-09-27)

Versions: all four packages 0.1.0-alpha.12.

- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#010-alpha12-2026-09-27):
  depends on `libtmux` rather than declaring it a peer, so
  `yarn dlx @libtmux/workspace-cli` runs `tmux-workspace`.
- `@libtmux/workspace-cli` is an established package: a tag release stops when
  the registry lacks it, as for every other package. See the
  [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha12-2026-09-27) changelog.
- `libtmux`, `@libtmux/mcp` and `@libtmux/workspace`: no code changes.

## 0.1.0-alpha.11 (2026-09-26)

Versions: all four packages 0.1.0-alpha.11.

This release adds a fourth package, `@libtmux/workspace-cli`, which ships
`tmux-workspace` to discover, load, capture, convert and import tmuxp
workspaces from Node and Bun.

- [`@libtmux/workspace-cli`](packages/workspace-cli/CHANGELOG.md#010-alpha11-2026-09-26):
  new package.
- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha11-2026-09-26):
  `Server.validateLayouts` checks complete window plans, including tmux 3.8
  JSON layouts, before anything changes; `Session.newWindow` accepts an exact
  `index`; `Server.connect({ target })` attaches to the session of exactly that
  name. Breaking: `ServerOptions.colors` accepts `256` alone, and
  `ServerSnapshot` carries `daemonIdentity`.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#010-alpha11-2026-09-26):
  `applyWorkspace` and `planWorkspace` accept a `signal`. Breaking:
  `applyWorkspace` rebalances a window between splits, and a window that names
  no layout comes up tiled.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha11-2026-09-26): the
  stdio server closes pending waits on stdin EOF, and `select_layout` reports
  the observed layout without a false warning.

Release tooling coordinates version checks, package canaries and publication
for the fourth package. (#24)

## 0.1.0-alpha.10 (2026-09-19)

Versions: `libtmux`, `@libtmux/mcp` and `@libtmux/workspace` 0.1.0-alpha.10.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha10-2026-09-19): several
  breaking changes. Commands time out after 30 seconds by default;
  `CommandResult` uses `exitCode` in place of `returncode`; the default engine
  returns `Uint8Array` output; errors take consistent `*Error` names. Adds
  `ServerOptions.onInvocation` to observe commands, and `recordInvocations`
  and `replayInvocations` in `libtmux/testing`.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha10-2026-09-19): pane
  input works in non-UTF-8 locales, `run_shell_command` keeps its helper
  script out of the pane's visible input, and session results include
  `humanAttachedClients`.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#010-alpha10-2026-09-19):
  no entries.

## 0.1.0-alpha.9 (2026-09-12)

Versions: `libtmux`, `@libtmux/mcp` and `@libtmux/workspace` 0.1.0-alpha.9.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha9-2026-09-12):
  `Pane.zoom`, `Pane.unzoom` and `Window.unzoom` set the zoom state rather than
  flipping it, and `ServerOptions.maxInFlight` bounds how many tmux
  invocations one server runs at once. `Pane.swapWith`, `Window.swapWith` and
  `Client.switchTo` refuse an object from another tmux server.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha9-2026-09-12):
  `resize_pane` treats `zoom` as a state, so sending the same value twice is a
  no-op.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#010-alpha9-2026-09-12):
  no entries.

Every CI job now carries a timeout. (#22)

## 0.1.0-alpha.8 (2026-09-06)

Versions: `libtmux`, `@libtmux/mcp` and `@libtmux/workspace` 0.1.0-alpha.8.

- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha8-2026-09-06): breaking
  rework of the tool surface. One registry backs registration, dispatch,
  schemas and the static `tmux://capabilities` report, which is the only
  resource. Prompts, dynamic resources, workspace tools and buffer tools are
  removed, and `LIBTMUX_TOOLSETS`, `LIBTMUX_TOOLS` and
  `LIBTMUX_EXCLUDE_TOOLS` replace the safety tiers.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#010-alpha8-2026-09-06):
  breaking: `workspaceSchema` is no longer exported, and `WorkspaceWindowInput`
  is.
- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha8-2026-09-06):
  `compileBoundedRegex` is exported.

## 0.1.0-alpha.7 (2026-08-30)

Versions: `libtmux`, `@libtmux/mcp` and `@libtmux/workspace` 0.1.0-alpha.7.

- [`libtmux`](packages/libtmux/CHANGELOG.md#010-alpha7-2026-08-30):
  `ControlClient` supports format subscriptions; identifiers and model fields
  are scoped to their owning server and model; buffer APIs preserve arbitrary
  bytes; session and window names that tmux would rewrite fail before
  execution. Development and release tooling uses Bun 1.4.0.
- [`@libtmux/mcp`](packages/mcp/CHANGELOG.md#010-alpha7-2026-08-30): MCP starts
  read-only by default, `run_command` reports explicit started, busy,
  completed, canceled and marker outcomes, and live streams keep split ANSI
  and UTF-8 sequences whole. The experimental task surface is removed.
- [`@libtmux/workspace`](packages/workspace/CHANGELOG.md#010-alpha7-2026-08-30):
  application reports partial progress when tmux changes state before a later
  operation fails, and plans expose immutable, typed operation inputs.
