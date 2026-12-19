# Contributing

Thanks for looking. The API is still moving, so the
most useful contributions right now are bug reports with a reproduction, and
notes on where the documentation misled you.

How this project writes prose — README, changelog, release notes, commit
messages, TSDoc, and source comments — is set out separately in
[WRITING.md](WRITING.md). Read that before changing any of it. The constraints
every change is held to, and the map of what is where, are in
[AGENTS.md](../AGENTS.md) and [REVIEW.md](../REVIEW.md). For anything under
`packages/mcp`, read [packages/mcp/AGENTS.md](../packages/mcp/AGENTS.md) as
well.

## Getting set up

Requires [Bun](https://bun.sh) 1.3.14 or newer, Node 22 or newer, and tmux 3.3a
or newer.

The version check probes the daemon. On tmux older than 3.3a, the library
rejects the requested operation with `VersionTooLowError`.
`tests/integration/core_minimum.test.ts` checks that against a daemon started
from the tmux named by `LIBTMUX_REJECTED_TMUX`, driven by the tmux on `PATH`.
The first lane for the oldest supported tmux client requires these tests
in the full CI matrix. Locally they skip if the variable is unset.
`LIBTMUX_REQUIRE_REJECTED=1` makes a missing binary fail.

`test:node` runs the emitted `dist` on Node 22, which is the artifact a Node
consumer gets — the `bun` export condition serves `src` only to Bun. It runs
the unit and integration suites there through vitest, with `bun:test` answered
by `tests/support/bun_test_on_node.ts`, and then the scenarios that only a
fresh process can reach. `vitest.node.config.ts` names what does not run on
Node and why: gates over the repository — packing, publishing, tsc — rather
than over the library. A test that needs a process of its own uses `runModule`
from `tests/support/runtime_build.ts`, which spawns the runtime running the
test against the build that runtime tests; spawning `bun` from both would test
Bun twice and Node never.

Running the suite a second time is not redundant. vitest's `toEqual` tells a
`Buffer` from a `Uint8Array` where bun:test's does not, and that difference
found the default engine answering with Node's pooled `Buffer` where its type
promises plain bytes.

A consumer needs TypeScript 5.7 or newer: 5.6 and below ship no `ES2024` lib,
which the emitted declarations are built against. `test:install` compiles its
fixture with that exact compiler, pinned as the `typescript-floor` alias, as
well as with the newest — the declarations being built by the newest says
nothing about whether an older one can read them.

Development uses the exact Bun 1.4.5 `packageManager` pin; CI runs both that pin
and the supported 1.3.14 floor.

```console
$ bun install
```

The suite creates its own tmux servers on its own sockets and never touches the
one you are attached to.

The `justfile` clears build output. `clean-dry` lists what `clean` would remove,
and `clean` removes ignored build output and caches while keeping `.env` files:

```console
$ just clean-dry
```

```console
$ just clean
```

`nuke` also removes untracked files, after a confirmation:

```console
$ just nuke
```

### Select a socket for development commands

In a trusted checkout, `mise exec -- <command>` selects a socket from a hash
of the worktree’s full path. Checkouts with the same directory name get
different sockets. Run `mise exec -- printenv LIBTMUX_SOCKET` to read the
name. A shell-supplied `LIBTMUX_SOCKET` overrides the default. Set
`LIBTMUX_SOCKET_PATH` to select an absolute socket path. A path
takes precedence over a name. Put per-machine values in the root `.env` or
`.env.local`.

From an agent shell, use the same `mise exec` command. For an MCP client whose
working directory is elsewhere, set the socket name or path in its server
registration. Bun also reads environment files from the directory where it
starts. To load a root file from a package, pass its path with
`--env-file=../../.env`. Test and documentation harnesses allocate their own
private sockets.

## The gates

Bun, `oxlint`, `oxfmt`, `tsgolint`. `package.json` is the list of gates; run
them, do not re-derive them. [workflows/typescript.yml](workflows/typescript.yml)
is the order CI runs them in, and every script it runs has to pass before a
change is done.

From the root, formatting and linting are the workspace's, not any one
package's:

```console
$ bun run format:check
```

```console
$ bun run lint
```

The gates below are themselves TypeScript, and until this runs nothing has
compiled them — a gate that crashes on its own type error reports no failures,
which reads exactly like a clean tree:

```console
$ bun run typecheck:tooling
```

Each script keeps its tests beside it, in `scripts/<name>/tests`
([SCRIPTS.md](SCRIPTS.md) has the layout). The workspace's own scripts run from
the root, and a package's run with its `test:unit`:

```console
$ bun run test:scripts
```

Documentation is a gate. Every public method, getter, and
readonly field carries a compiled example; `docs/api.md` is generated from the
doc comments that implement it, and `docs/criteria.md` from the table the query
compiler matches against. Neither is edited by hand. The prose around
the snippets is checked too — `docs:links` resolves every relative link and
`#anchor` in every tracked Markdown file, `docs:claims` holds the ` ```console `
blocks to paths and packages that exist, requires public install examples that
name a prerelease to pin it exactly, pins any tmux badge to the supported
releases in `.github/ci-matrix.txt`, and holds each published package to a
`CHANGELOG.md` with an `Unreleased` section that its `files` ships, and the
repository to a root `CHANGELOG.md` with an `Unreleased` section that links
every package's.
`docs:runnable` requires a block marked

```
<!-- runs: examples/agent/agent.ts -->
```

to be drawn line for line from that example, which the integration suite runs
against a real server.

```console
$ bun run typecheck:readme
```

```console
$ bun run docs:links
```

Build the CLI before checking commands that reference its executable:

```console
$ bun run --cwd packages/workspace-cli build
```

```console
$ bun run docs:claims
```

```console
$ bun run docs:runnable
```

Use tmux 3.8 or newer on `PATH` for `test:readme` and `test:symbols`. Both
start control clients and run examples that use `Server.spawn` or `Server.run`.
The library itself supports tmux 3.3a and newer.

`test:readme` runs the library guides. `test:symbols` runs the examples on
public symbols. Both report which examples they excuse and why. For example,
some pane commands wait for a keypress.

```console
$ bun run --cwd packages/libtmux test:readme
```

```console
$ bun run --cwd packages/libtmux test:symbols
```

`test:docs` executes the blocks in the documents above the library package,
each from inside the package that owns it, so an import means what a reader's
would mean. It runs after the consumers are built, because it imports what they
emit.

```console
$ bun run test:docs
```

All three start real tmux servers, and each fails on a server that outlives the
block or example that made it.

CI supplies each real-tmux gate with a private caller server. It fails if a
gate contacts that server, removes its session, or resolves a socket under
the caller's `TMUX_TMPDIR`. To run a gate with the same check:

```console
$ bun scripts/tmux_isolation/check-tmux-isolation.ts bun run test:docs
```

### Writing an example a gate can see

The fence decides whether a block is compiled. Only ` ```ts ` is collected; a
` ```typescript ` block is prose to every checker here, so it compiles nowhere
and fails nothing. Reach for `typescript` only where a fragment is meant not to
compile — the comment samples in [WRITING.md](WRITING.md#source-comments) are
that case.

The checks read those blocks from different files. `typecheck:readme`
at the root compiles the READMEs that span packages — `README.md`,
`examples/README.md`, `packages/mcp/README.md`, and
`packages/workspace/README.md` — each in the directory it lives in, so a bare
specifier resolves the way it would for someone who installed that package
rather than the way a hoisted `node_modules` happens to allow.
`packages/libtmux` runs its own against its own API. `typecheck:symbols`
compiles the example on every public method and getter, and fails naming the
ones that carry none. `docs:runnable` is the marker, described in
[examples/README.md](../examples/README.md#quoting-an-example-in-a-readme).

Each block is wrapped in a function of its own, so a `const` declared in one
cannot satisfy the next: a snippet has to stand on its own, the way a reader
will paste it. Imports hoist and merge by module, so two blocks may import the
same symbol without declaring it twice.

A block may also use a few names without introducing them. The cross-package
check declares `server`, `snapshot`, and `selection`; the library's own harness
declares those alongside `session`, `window`, `pane`, `client`, and the
arguments a runnable example takes. That last part is what lets a quoted recipe
name an argument where the example named one, instead of inventing a literal
the example never had.

Every temporary directory the suites create is named for this package, so a
sweep can never reap another libtmux port's servers:

```console
$ bun run test:namespace
```

dependabot is the one configuration nothing else here executes, so a
placeholder in it reads exactly like a working one until a dependency has been
stale for a year:

```console
$ bun run ci:config
```

Then, from `packages/libtmux`, the library's own gates — `lint:unused`,
`ratchet`, `typecheck`, `typecheck:tests`, `typecheck:readme`,
`typecheck:symbols`, `docs:api:check`, `docs:criteria:check`, `generate:check`,
and `build`. Everything after the build needs the emitted declarations it
produced: `typecheck:ambient-free`, `typecheck:tooling`, `test:package`, and
`test:install`. Then `test:types`, `test:node`, and `test:coverage`.

`ratchet` holds counts the library should have fewer of, such as root exports
and README lines, to the ceilings in
[`scripts/ratchet/baseline.json`](../packages/libtmux/scripts/ratchet/baseline.json).
A change that lowers a count lowers its ceiling in the same diff:

```console
$ bun run ratchet --write
```

`typecheck` compiles `src` alone, because the build needs `declaration` and
`isolatedDeclarations` and the suite cannot satisfy either. `typecheck:tests`
is the same settings relaxed over `src` and `tests` together, and it is not
optional: without it a renamed field left sixty-two assertions passing a
property that no longer existed, and a test called a method with an argument
it does not take. `packages/mcp` and `packages/workspace` compile their tests
in their one `typecheck`.

`packages/mcp` and `packages/workspace` each run `typecheck`, `test` and
`test:package`. `packages/workspace-cli` runs `typecheck`, `test`, and
`test:install`. Its installed-package suite uses Node 22 and Bun. CLI
completion tests require bash, fish, and zsh. Python shell and extension tests
need Python 3.11 or newer with `tmuxp==1.84.0`. Point `LIBTMUX_TEST_PYTHON`
and `TMUX_WORKSPACE_PYTHON` at that interpreter. CI reads `config.tmuxp`
from the workspace CLI manifest and runs the consumer suite on Python 3.15.
The native commands do not need Python. `examples` runs `typecheck` and `test`:
every example is a
package of its own, and the umbrella runs each sibling, so adding one adds no
step here.

## Tests

Real tmux, isolated sockets, deterministic cleanup — no mocks standing in for a
server. A test asserting on timing carries a bound sized for what it does.

In concurrent tests that run subprocesses, await a promise before checking
its value. For an expected rejection, use `await rejects(operation, ErrorType)`
from `node:assert/strict`. Bun's `.rejects` and `.resolves` matchers can enter
the event loop while another test is draining a tmux client.

A test that needs an executable in tmux's place writes one with
`packages/libtmux/tests/support/fake_tmux.ts`: a TypeScript program that Bun
runs, which hands off to the real tmux with `process.execve` where it should.
A shell script is not written for it.

Before claiming a test or a gate works, show it failing. A gate that has never
been red is an assumption.

For bug fixes and behavioral changes (against `origin/master`, or
`<pre_fix_head>` when fixing a defect introduced earlier in the same pull
request), temporarily restore modified non-test `.ts` files and remove newly
added production `.ts` files while keeping `tests/` and `*.test.ts` files
intact:

```console
$ : "${BITE_TEST:?set BITE_TEST to the regression test}" && \
  wt=$(mktemp -d) && \
  git worktree add --quiet --detach "$wt" HEAD && \
  ( cd "$wt" && \
    base=${BITE_BASE:-origin/master} && \
    git diff --name-only --no-renames "$base" HEAD | \
    grep -E '^packages/.*\.ts$' | \
    grep -Ev '(^|/)(__tests__|tests?)/|\.(test|spec|test-d)\.ts$' \
      > bite.files && \
    git restore --source="$base" --worktree \
      --pathspec-from-file=bite.files && \
    { { bun install --frozen-lockfile && \
        bun test -t "$BITE_TEST"; } 2>&1 | \
      tee bite.log; \
      grep -E '^\(fail\) ' bite.log | \
        grep -F -- "$BITE_TEST"; } ); \
  bite=$?; \
  git worktree remove --force "$wt"; \
  test "$bite" -eq 0
```

This runs in a disposable `git worktree` at `HEAD`, so the checkout and any
uncommitted edit stay untouched; commit the change first. Set `BITE_TEST` to
the test's name as `bun test` prints it. `BITE_BASE` defaults to
`origin/master`; set it to the pre-fix commit when the defect was introduced
earlier in the same pull request. The command succeeds only when the runner
reports that test as failed, and it prints the failure line. A missing runner,
a build error or an import error prints no such line, so it is not a bite.
Check that the printed failure is the assertion that describes the defect.

A parser that reads bytes this package did not write gets a randomized target.
`tests/unit/control_fuzz.test.ts` covers the control-mode framer, the
notification parser, and the UTF-8 holdback; add to it when adding a parser in
that position. It is seeded, so a failure reproduces from the printed seed, and
bounded, so it runs on an ordinary gate. Two environment variables turn it into
a soak:

```console
$ LIBTMUX_FUZZ_ITERATIONS=200000 bun test tests/unit/control_fuzz.test.ts
```

The library's unit and real-tmux runners use four Bun workers by default. On a
constrained machine, lower both with one setting:

```console
$ LIBTMUX_TEST_PARALLEL=2 bun run --cwd packages/libtmux test:unit
```

The formatter and linter take every core instead, and say how many they used.
Both accept a bound, which costs little — halving the threads on a ten-core
machine left a full-tree format within forty milliseconds of the default:

```console
$ bun run format:check --threads=5
```

A target that has never caught anything proves only that the generator is
narrow. Break each parser it covers once, and confirm the target goes red for
that break specifically.

## Real tmux

When adding a supported release to `.github/ci-matrix.txt`, regenerate the
native catalogue from a local tmux source checkout containing the release
tags. This records their source revisions.

```console
$ bun run --cwd packages/libtmux capabilities:catalogue /path/to/tmux
```

Probe before you commit. `~/.local/share/libtmux-tmux-matrix` holds the
supported range as `<version>/bin/tmux` prefixes; point `LIBTMUX_TMUX_BUILDS`
at it for `test:compat`.

To install a tmux release on Linux or macOS, use
[libtmux/mise-tmux](https://github.com/libtmux/mise-tmux) (`v0.1.0`) with
`mise`, for example:

```console
$ mise use vfox:libtmux/mise-tmux@3.8
```

Other libtmux ports run their own suites on this machine, so everything this
one leaves in the temporary directory is named `ltx…` and nothing else is.
`/tmp/libtmux-*` is not ours to take — `/tmp/libtmux-java-test` and
`/tmp/libtmux-swift-dev` are someone else's, and a sweep that cannot tell them
apart reaps their servers. `test:namespace` is the gate, `makeTestDirectory`
applies the prefix, and a suite that starts a live server calls
`assertOwnedSocketPath` before it touches one.

Every entry point also runs in a sandbox: an owner-only `ltx-sandbox-…`
directory that becomes `TMUX_TMPDIR`, with `TMUX`, `TMUX_PANE`,
`LIBTMUX_SOCKET` and `LIBTMUX_SOCKET_PATH` removed. A command that names no
socket then reaches a default server of this run's own, never the one around
you. A test that starts a server there must kill it: the runner stops one that
is left, on any socket under the sandbox and not only where tmux puts its own,
checks that it stopped answering, and fails the run, naming the socket, whatever
the tests said. A server that still answers keeps the directory. Every call to
tmux in that scan has a deadline, past which its process group is killed and
the run fails naming the call, so a stall cannot hang the worker that runs it.

Bun reads `bunfig.toml` from the directory it starts in and no other, so the
repository root, each package directory and each example preload the sandbox for
`bun test`; start it from one of them, since a subdirectory has no sandbox. The
runners, the documentation gates and the install gates enter it from `testkit`,
and the Node lane's vitest setup file joins the one `test-node.ts` entered. The
preload releases on `SIGINT` and `SIGTERM`, which skip `afterAll`. A fixture
refuses to start tmux in a process that is not sandboxed. Its default shell is
a non-login `/bin/sh` with `ENV=/dev/null`. An explicit fixture environment
keeps tmux’s native shell startup. A script that may
start tmux calls `await enterSandbox()` before it does, or names the reason it
needs none in `needsNoSandbox`, which `scripts/check-testkit-boundary.ts` holds
it to.

`tests/unit/sandbox_canary.test.ts` fails in a process outside the sandbox. A
recording `tmux` sees no socket option and a sandbox `TMUX_TMPDIR`, and a real
bare `tmux` client starts its server on the default socket inside the sandbox,
where the same client with another `TMUX_TMPDIR` does not.
`tests/unit/sandbox_control.test.ts` runs it with decoys of all four variables
set: from each directory that has a `bunfig.toml` it must pass, from one
without it must fail, and so must a direct `vitest` run whose config names no
setup file.

`Bun.spawn` and `Bun.spawnSync` hand a child the environment the process
started with, not the one it has now, so a test that starts `tmux` that way
passes `env: process.env`.

Every real-tmux runner sweeps before it starts. A suite reaps its own run root
in a `finally`, which `SIGKILL` skips, and each root is created under a fresh
`mkdtemp` name that no later run would otherwise revisit — so a killed run left
a tmux daemon serving with nothing left that knew to collect it. The sweep
reaps a root only when the process recorded as its owner is gone, decided by pid
and start identity rather than by age, so a root a concurrent run still holds is
refused. Set `LIBTMUX_TEST_DEADLINE_SCALE` on a machine slower or busier than
the ones these bounds were tuned on.

A daemon whose socket is already gone is stopped through a pidfd by
[`packages/libtmux/scripts/pidfd_reap`](../packages/libtmux/scripts/pidfd_reap/README.md), which Bun runs under both runtimes
because Node has no pidfd binding. `LIBTMUX_TEST_BUN` names another `bun`.

Ownership is a name prefix. Nesting
everything under `/tmp/libtmux-ts-test/` was tried: it cost fifteen bytes of
the socket path budget, which put the longest fixture path at 104 and failed
the suite with "File name too long". Keep the names short for the same reason.
Unset `TMUX` and `TMUX_PANE` too, so a probe cannot reach the terminal you are
working in.

Do not edit the tree while `test:compat` runs. It spawns the suite once per
build and reads the working tree each time, so a mid-run edit produces failures
attributed to whichever tmux happened to be current.

Do not run another suite beside it either. The bounds here are liveness bounds
sized for an idle machine, and a second suite competing for the same cores turns
one into a failure reported against whichever tmux was current. That happened:
one cleanup case failed on 3.3a at 15,211ms against a 15,000ms bound, and the
same case passes on 3.3a and 3.7c alike with the bound cut to 300ms once the
machine is quiet.

One tmux grammar note that costs an afternoon: an adjustment like
`resize-pane -U 2` is a positional argument, so it has to follow every flag.
Written next to its direction it turns any later flag into surplus arguments
and tmux rejects the command.

### Running CI against any tmux

Pushes to `master`, pull requests, and tag releases test the oldest supported
tmux in the `tmux` job and the newest in the Bun and Node jobs. Dispatch
`typescript.yml` with `scope=full` to test every supported release, any
preview branches, and tmux master.
`.github/ci-matrix.txt` lists the releases and Bun versions, and
`scripts/ci_plan/plan-ci.ts` turns it into the workflow's matrices. The
`required` job is the one check that passes only when every planned job did.

Dispatch the `typescript` workflow on any branch to run it against tmux
versions, tags, branches or commits of github.com/tmux/tmux, and against other
Bun versions:

```console
$ gh workflow run typescript.yml \
    --ref my-branch \
    -f scope=custom \
    -f tmux-ref=a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 \
    -f bun=1.4.5 \
    -f tmate=on-failure
```

`tmux-ref` takes a comma-separated list. `tmate` opens a session on the one
lane that runs, so it needs a single `tmux-ref` and at most one `bun`, and it
connects only the account that started the run.

### Native tmux in CI

Every job that needs a tmux uses
[libtmux/setup-tmux](https://github.com/libtmux/setup-tmux), pinned to a full
commit SHA, and every `apt-get` call uses the
[apt-get action](https://github.com/libtmux/.github/tree/main/actions/apt-get)
of `libtmux/.github`. Neither lives in this repository. The `setup-tmux` README
covers what the action does: prebuilt release binaries and source builds,
checksum pins, how a tag, branch, or commit resolves to one commit, the cache
identity, and how a restored build is validated. A new release's checksum, or a
change to either action, goes to its repository; then move the pins in
`.github/workflows/typescript.yml` to the new commit.

The action saves a validated installation before any test runs. GitHub caches
are immutable: repairing an invalid exact hit fixes the current job, but cannot
overwrite that entry. A build-script change invalidates its key for later jobs.
Never add a broad restore-key fallback for native binaries.

## Node

The emitted-package lanes run on Node 22 and the floor is never substituted: a
newer Node says nothing about the version the package claims to support.
`resolveNode22` finds one from `LIBTMUX_NODE22` or from mise. Nothing else
should look for a Node itself.

## Platforms

macOS is supported on a best-effort basis, and CI coverage for it is highly
limited: CI runs no macOS job. The library transport itself uses neither
`/proc` nor pidfd: `node_spawn_transport.ts` escalates SIGTERM to SIGKILL and
force-settles a process whose descendants hold the pipe.

The supervisor in `src/_internal/test/run_root.ts` is the Linux part: process
identity is `linux:<boot id>:<start time>`, read from `/proc`. The real-tmux,
cancellation, and process-ownership suites therefore run on Linux only, and
that includes WSL, where the whole suite runs. `preflight.ts` says which
requirement is missing instead of letting a checkout discover it as ENOENT
from a file nobody mentioned.

## Releasing

A release is a tag, and the tag is refused unless every manifest agrees with
it. Releases are numbered `0.1.N`: `0.1.0`, then `0.1.1`, `0.1.2` and so on,
each tagged `v0.1.N` and published to `latest`. No release carries an `-alpha`
or other prerelease tag unless the maintainer asks for one. A prerelease
requested that way uses `latest` until a version without a prerelease
identifier has held that tag; later prereleases use their first identifier, such
as `rc` in
`0.1.5-rc.1`. The credentialed workflow accepts only `v*` tag pushes and waits
for that commit to pass the supported Bun, Node, package, and boundary tmux
(`scope: edges`) gates. Set `GITHUB_EVENT_NAME=workflow_dispatch` when running
the coordinator locally to use its dry-run mode without an npm identity.

After changing the package versions and internal `libtmux` dependencies, run
`bun install --lockfile-only`. The release coordinator checks those versions and
ranges against the release packages in `bun.lock` before packing. It then builds
every npm tarball and reads
every package, target version, integrity digest, and dist-tag before publishing
any of them. It publishes those exact tarballs, then checks all registry
artifacts and tags again. A partial rerun skips an existing version only when
its integrity and intended tag match. A different artifact, a missing
established package, or any registry error other than a target-version 404
stops the release.

After npm verification, the release job publishes the tag's section of
`packages/libtmux/CHANGELOG.md` to GitHub Releases. Prerelease versions are
marked accordingly. Rerunning the job updates the notes under the same tag.

A package the registry does not hold yet carries `firstPublication` in
`RELEASE_PACKAGES`, so a tag release does not stop on that package's absence.
Only a structured package-level 404 for a declared package is admitted; registry
errors and missing established packages still stop the release. The first
publication must use the coordinated `latest` channel: either a prerelease
or a version without a prerelease identifier. Bootstrapping into a
later prerelease channel is refused before any publication. Once the
target exists, a retry requires the same tarball integrity and intended tag.

Choose a new coordinated version and complete the package and install gates
before the first publication. From that reviewed checkout, preview the
coordinator with:

```console
$ GITHUB_EVENT_NAME=workflow_dispatch \
    bun scripts/publish-release/publish-release.ts
```

A trusted publisher cannot be configured for a package the registry does not
hold, so the maintainer performs the first coordinated publication with an
authenticated npm session, then configures the package's
[trusted publisher](https://docs.npmjs.com/trusted-publishers/) for
`libtmux/libtmux-ts` and `publish.yml`. Enable direct publishing for that
publisher to match the existing workflow. Drop `firstPublication` from the
descriptor once the package exists; later tag releases require every package to
exist.

npm cannot publish the packages as one transaction. A failure can therefore
leave a prefix published for the next run to verify and resume. Trusted
publishing authenticates `npm publish`, not `npm dist-tag add`, so a matching
artifact with the wrong tag also stops with a manual-repair diagnostic instead
of adding a long-lived token to the workflow.

### Release policy

Each release is a coordinated `0.1.N` release of every release package. The
maintainer decides when to cut one, and no release-candidate soak precedes it.
Before tagging, check that:

- no known P0 or P1 correctness or security finding remains;
- both Bun versions, Node 22 package consumers and every advertised tmux
  version pass from packed artifacts;
- real-tmux cancellation and process ownership pass on each advertised host
  platform, or the platform contract names the narrower set; and
- the published declaration graph, examples, and install canaries cover all
  release packages.

The API is not settled, so any release may change or remove exported
identifiers. The changelog marks each break, and the README tells readers to
pin an exact version.

The packages keep one release number. A tag names the tested state of the
library, MCP server, workspace builder, and workspace CLI together. Each keeps
its own `CHANGELOG.md`, and the coordinator stops a release whose tarball does
not carry it. A change to one package goes in that package's file. The root
`CHANGELOG.md` holds the release-level notes and the changes that span
packages, such as documentation, CI, tests and release tooling; it is not
packed into a tarball, and the coordinator stops a release whose version has no
`## X.Y.Z (YYYY-MM-DD)` heading there, so write that heading in the release
commit.

`test:package` reads the tarball and `test:install` uses it — a clean
directory, `npm install` of the packed file, and a Node 22 process that imports
the package by name and runs something. Nothing there can resolve through the
workspace, which is the point: the two releases this repository shipped broken
both packed and linted clean.

An in-repo consumer resolves `libtmux` to source through `paths` in its own
tsconfig, so a branded class has one type identity rather than one per build
output. Published exports send Bun to the packed TypeScript source and keep
types, Node, and other importers on `dist`. Packed-package canaries require each
runtime to select its intended tree and keep root and subpath imports on one
public runtime identity. The library's real-tmux fixture harness reaches into
unpublished internals, so in-repo consumers still import that harness directly
by path.

Never create tags and never push them. See
[Release commits](WRITING.md#release-commits).

## Benchmarks

Run these by hand. Timings depend on the machine. The checks that gate a
change are listed in `package.json`.

Grid the transports against batching and concurrency:

```console
$ bun packages/libtmux/scripts/bench-modes.ts
```

Measure whole-server acquisition and repeated deep local queries as the server
grows:

```console
$ bun packages/libtmux/scripts/bench-snapshot.ts
```

It reports the acquisition command count, which the design holds flat, against
the bytes and wall clock, which grow with the server. The local query column
must add no tmux invocation.

Exercise sustained pane output, a slow subscriber, reconnect loops, and daemon
replacement:

```console
$ bun packages/libtmux/scripts/bench-control/bench-control.ts
```

That benchmark requires bounded buffers, complete lifecycle transitions,
daemon-bound handle retirement, and attached-client cleanup. It reports wall
clock but does not compare it to a pass threshold.

Check how often a program loses output at exit on tmux 3.8 or newer.

```console
$ bun packages/libtmux/scripts/measure-program-end/measure-program-end.ts \
    100 1 tmux
```

The [program benchmark](../packages/libtmux/scripts/measure-program-end/README.md)
compares a bare command, an end mark alone and the wrapper that ships. It
stops if the command or the tmux client fails.

## Pull requests

One subject per pull request. Unrelated cleanup found along the way belongs in
its own commit, and usually in its own pull request.

Commit format is in [WRITING.md](WRITING.md#commits), and review boundaries are
in [REVIEW.md](../REVIEW.md).

## Security

Report a vulnerability privately through
[GitHub security advisories](https://github.com/libtmux/libtmux-ts/security/advisories/new)
rather than opening a public issue.
