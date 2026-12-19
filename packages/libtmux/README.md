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
package: see [Guides](#guides).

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

## Quick start

Save this as `quickstart.mjs`. It starts a private server, opens an `editor`
window, splits it, reads `pane.window` from the returned pane, and prints `2`
before stopping the server on exit.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const editor = await session.newWindow({ name: "editor" });
  const pane = await editor.split();

  console.log(pane.window?.panes.length);
  await pane.sendKeys("echo hello");
});
```

Run it with Node.js or Bun.

```console
$ node quickstart.mjs
2
$ bun quickstart.mjs
2
```

Handles are immutable values from the instant they were read. The original
`editor` handle was returned before the split, so `editor.panes.length` stays
`1`. Read `pane.window` on the returned pane to see both panes without an extra
tmux read.

- With no `socketName` or `socketPath`, `new Server()` drives the server your own
  `tmux` command does: the one `TMUX` names inside tmux, otherwise tmux's
  default socket.
- `LIBTMUX_SOCKET_PATH` (a path) or `LIBTMUX_SOCKET` (a name) choose another;
  the path wins. A `socketName` or `socketPath` in
  [`ServerOptions`][ref-serveroptions] is never overridden by them.

More: [`examples/`](https://github.com/libtmux/libtmux-ts/tree/master/examples) are runnable programs.

## Handles, placements, and retries

Every [`Session`][ref-session], [`Window`](https://libtmux.org/en/ts/latest/reference/window-window/), and [`Pane`][ref-pane] is frozen at
the read that created it. Choose how to read updated state by what you need:

| Need                                                | Recommended call                                                 | Extra tmux reads after the mutation |
| --------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------: |
| Inspect the pane just returned and its relations    | `pane.window`, `pane.session`                                    |                                   0 |
| Refresh a related pane, window and session together | `const next = await pane.refreshed()`, then follow its relations |                                   1 |
| Inspect unrelated objects at the same instant       | `const snapshot = await server.snapshot()`, then query it        |                                   1 |

Three separate `refreshed()` calls make three tmux reads even under
`Promise.all`.

- **Linked placements.** Splitting a window or pane keeps the exact session,
  window, and index placement it came from. If the window moves and only one
  placement survives, the split follows it. If multiple placements remain and
  the original disappeared, the error reports the created pane ID so you can
  recover without repeating the split.
- **Daemon restarts and retries.** Direct creation calls (`newSession`,
  `newWindow`, `split`) check the daemon PID and start time from the successful
  reply against the follow-up snapshot. If a replacement daemon reused an ID,
  the call rejects with `TmuxServerRestartedError` and `delivery: "replied"`.
  If the reply is damaged, it rejects with `TmuxTransportError`
  (`kind: "protocol"`, `delivery: "replied"`). The mutation is never retried.

### Choose a pane observation

| What do you need?                             | What to call                                                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| The rows visible now or a range of scrollback | `pane.capture()` returns the rendered rows at one instant.                                                                                     |
| The line containing a prompt or message       | `pane.waitForText(pattern, { timeoutMs })` returns the matching line on every supported tmux release.                                          |
| Output produced during an action              | Target the session with `server.watch()` and await `events.ready()` before the action. Read the pane’s output events. This requires tmux 3.7+. |
| Output since an earlier read                  | Open [`PaneTail`](docs/api.md#panetail) (`libtmux/pane-tail`) over a `server.watch()` stream and resume from its cursor.                       |
| The exit status of a command                  | Use `program.wait()` for a process you started, or `pane.waitForCommand()` with a shell that emits command markers. Both require tmux 3.8+.    |

For session events and subscriptions, see the [control-mode guide](docs/watch.md).

## Guides

- [Queries and snapshots](docs/queries.md): read the server once and filter with `Selection.where()`.
- [Changing sessions, windows, and panes](docs/mutations.md): mutate objects, run batches, and arrange work.
- [Running programs](docs/programs.md): run programs to completion or drive them in a pane.
- [Observing panes and watching tmux](docs/observations.md): wait for text and follow control-mode events.
- [Options, hooks, environments, and tmux versions](docs/options.md): configure tmux and check floors.
- [Server reference](docs/server.md): sockets, environments, timeouts, engines, and connection behavior.
- [Errors and testing](docs/testing.md): handle typed errors and replay recorded fixtures.
- [Ownership and lifecycle](docs/lifecycle.md): guard temporary sessions, windows, and panes.
- [Control-mode guide](docs/watch.md): manage `Server.watch()` and subscriptions.
- [Contracts](docs/contracts.md): snapshot consistency, retries, and edge semantics.
- [Benchmarks](docs/benchmarks.md): invocation counts and measured wall clock.

## Entrypoints

The root export carries the everyday handle, query, operation, error, and
constant surface. Each model is also its own subpath:

- `libtmux/server`, `libtmux/session`, `libtmux/window`, `libtmux/pane`, `libtmux/pane-set`,
  `libtmux/program`, `libtmux/client` and `libtmux/selection`.
- `libtmux/pane-tail` to
  [follow pane output with a cursor](docs/observations.md#panetailopen-retain-output-with-a-cursor).
- Import `ActivityJournal` from `libtmux/activity-journal` to retain command reports and pane events.
- `libtmux/constants`, `libtmux/common` and `libtmux/errors`, as supporting
  subpaths.
- `libtmux/capabilities` for [offline feature and catalogue queries](docs/options.md#native-capabilities-with-tmuxcatalogue).
- `libtmux/testing`, to [record and replay](docs/testing.md#test-your-own-code) a server's
  answers.
- `libtmux/lifecycle` to [own, reuse, and adopt](docs/lifecycle.md)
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
  [tmux versions](docs/options.md#tmux-versions).
- **Node.js 22 or newer, or Bun 1.3.14 or newer**, in TypeScript 5.7+ or plain
  ESM JavaScript.
- **Linux**, including WSL. CI runs the real-tmux test suites there only.

## License

MIT

[ref-pane]: https://libtmux.org/en/ts/latest/reference/pane-pane/
[ref-selection-where]: https://libtmux.org/en/ts/latest/reference/selection-selection-where/
[ref-server-batch]: https://libtmux.org/en/ts/latest/reference/server-server-batch/
[ref-server-cmd]: https://libtmux.org/en/ts/latest/reference/server-server-cmd/
[ref-server-pipeline]: https://libtmux.org/en/ts/latest/reference/server-server-pipeline/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-serveroptions]: https://libtmux.org/en/ts/latest/reference/server-serveroptions/
[ref-session]: https://libtmux.org/en/ts/latest/reference/session-session/
[ref-session-newwindow]: https://libtmux.org/en/ts/latest/reference/session-session-newwindow/
[ref-window-refreshed]: https://libtmux.org/en/ts/latest/reference/window-window-refreshed/
