<!-- libtmux-logo -->
<div align="center">
  <picture>
    <source srcset="assets/logo.svg" type="image/svg+xml">
    <img src="assets/logo.png" width="128" height="128" alt="libtmux for TypeScript">
  </picture>
</div>
<!-- /libtmux-logo -->

<div align="center">

# libtmux for TypeScript

**Read and control tmux from TypeScript or JavaScript on Node.js and Bun.**

[![typescript](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml/badge.svg)](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml)
[![libtmux](https://img.shields.io/npm/v/libtmux?label=libtmux)](https://www.npmjs.com/package/libtmux)
[![libtmux.org](https://img.shields.io/badge/docs-libtmux.org-0b7285)](https://libtmux.org/en/ts/)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/libtmux/libtmux-ts/blob/master/LICENSE)

</div>

The library has no runtime dependencies. For the MCP server, YAML builder
or `tmux-workspace` command, [choose a package](#packages).

```console
$ npm install libtmux
```

With Bun, run `bun add libtmux`. See [all install commands](packages/libtmux/README.md).

- [Node.js](https://nodejs.org) 22 or newer, or [Bun](https://bun.sh) 1.3.14 or
  newer, in TypeScript 5.7+ or plain ESM JavaScript.
- Runs on Linux, including WSL. macOS is supported on a best-effort basis,
  and CI coverage for it is highly limited.

## Choose a tmux version

| What you want to do                                                                | Minimum tmux |
| ---------------------------------------------------------------------------------- | ------------ |
| [Create sessions, split panes, and take snapshots](#quickstart)                    | 3.3a         |
| [Follow live output with control mode](#watch-tmux-change)                         | 3.7          |
| [Run a program and collect its output and exit status](examples/program/README.md) | 3.8          |

Calls that require a newer version raise [`VersionTooLowError`][ref-versiontoolowerror].
See [feature requirements](capabilities.json) and
[pane exit delays before tmux 3.6](packages/libtmux/docs/contracts.md#pane-exit-reporting).

## Quickstart

Save this as `quickstart.mjs`. It starts a private tmux server, splits the
editor window, prints the number of panes and stops the server on exit.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const editor = await session.newWindow({ name: "editor" });
  await editor.split();

  const snapshot = await server.snapshot();
  const found = snapshot.windows.where({ name: "editor" }).one();
  console.log(found.panes.length);
});
```

Run it with Node.js or Bun.

```console
$ node quickstart.mjs
2
$ bun quickstart.mjs
2
```

## Query and change a session

- [Read the server](packages/libtmux/docs/queries.md#read-what-tmux-holds)
  with [`Server.snapshot()`][ref-server-snapshot].
- [Find a window by its panes](packages/libtmux/docs/queries.md#find-sessions-windows-and-panes)
  with [`Selection.where()`][ref-selection-where].
- [Read a window again](examples/quickstart/rename-window.ts)
  with [`Window.refreshed()`][ref-window-refreshed].
- [Type and wait for a reply](packages/libtmux/docs/observations.md#type-into-a-pane-and-wait)
  with [`Pane.sendKeys()`][ref-pane-sendkeys] and [`Pane.waitForText()`][ref-pane-waitfortext].
- [Run several changes together](packages/libtmux/docs/mutations.md#run-several-commands-at-once)
  with [`Server.batch()`][ref-server-batch].
- [Collect output and exit status](examples/program/README.md)
  with [`Server.run()`][ref-server-run].

## Watch tmux change

Use [`Server.watch()`][ref-server-watch] to follow events and pane output.
The [control-mode guide](packages/libtmux/docs/watch.md) explains when a
subscription starts and how to close it.

Run the [worker example](examples/watch/README.md#count-words-in-a-worker-pane)
to send text to a pane and read its reply over a control connection.

## Packages

The four packages share one release version.

| Package                                            | Use it to                                    |
| -------------------------------------------------- | -------------------------------------------- |
| [`libtmux`](packages/libtmux)                      | Query and change sessions, windows and panes |
| [`@libtmux/mcp`](packages/mcp)                     | Give an AI agent selected tmux tools         |
| [`@libtmux/workspace`](packages/workspace)         | Build a session from data                    |
| [`@libtmux/workspace-cli`](packages/workspace-cli) | Load, capture and convert workspace files    |

### [libtmux](packages/libtmux): control tmux from code

The [quickstart](#quickstart) uses a private server. For a running server,
choose [what to read](packages/libtmux/README.md#choose-a-pane-observation)
and [how to handle errors](packages/libtmux/docs/testing.md#errors).

[API reference](packages/libtmux/docs/api.md) ·
[Runnable examples](examples) · [Changelog](packages/libtmux/CHANGELOG.md)

### [@libtmux/mcp](packages/mcp): connect an AI agent

This MCP client configuration exposes read-only tools on the `agent` socket.
It starts a session named `work` if no server answers there.

```json
{
  "mcpServers": {
    "tmux": {
      "command": "npx",
      "args": ["-y", "@libtmux/mcp@0.1.8"],
      "env": {
        "LIBTMUX_SOCKET": "agent",
        "LIBTMUX_START_SESSION": "work",
        "LIBTMUX_TOOLSETS": "inspect"
      }
    }
  }
}
```

[Choose tools](packages/mcp/README.md#choosing-the-right-tool) ·
[Toolsets and trust](packages/mcp/README.md#toolsets-and-trust) ·
[Changelog](packages/mcp/CHANGELOG.md)

### [@libtmux/workspace](packages/workspace): describe a session

```console
$ npm install @libtmux/workspace libtmux
```

```ts
import { applyWorkspace } from "@libtmux/workspace";
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await applyWorkspace(server, {
    session_name: "api",
    windows: [
      { window_name: "editor", panes: ["cat"] },
      { window_name: "server", panes: ["cat", "cat"] },
    ],
  });
  console.log(session.name, session.windows.length);
  // api 2
});
```

[Configuration](packages/workspace/README.md#describe-a-session) ·
[Apply changes](packages/workspace/README.md#apply-it) ·
[Changelog](packages/workspace/CHANGELOG.md)

### [@libtmux/workspace-cli](packages/workspace-cli): load a workspace

The CLI runs on Node 22.12+ or Bun 1.3.14+. Ordinary loads run without Python.

Save this as `workspace.yaml`.

```yaml
session_name: dev
windows:
  - window_name: editor
    layout: main-vertical
    panes:
      - cat
      - cat
```

Use a socket name you control. If `workspace-cli-demo` already names a
server, `load` uses it. The detached session stays open after the command exits.

```console
$ npx -y @libtmux/workspace-cli@0.1.8 load ./workspace.yaml \
    -L workspace-cli-demo \
    -d
```

[Install](packages/workspace-cli/README.md#install) ·
[Command reference](packages/workspace-cli/docs/command-reference.md) ·
[Changelog](packages/workspace-cli/CHANGELOG.md)

## What it leaves out

- **Live objects.** A [`Session`][ref-session], [`Window`][ref-window] or
  [`Pane`][ref-pane] is a record of what tmux said when it was read. Read again
  with [`refreshed()`][ref-window-refreshed], or subscribe with
  [`watch()`][ref-server-watch], to see a change.
- **A terminal emulator.** [`Pane.capture`][ref-pane-capture] reads the rows
  tmux drew. [`Server.run`][ref-server-run] also reports how a program ended.
- **Configuration generation.** The library leaves `~/.tmux.conf` alone.

## Support and status

- **Unsettled API.** Releases are numbered `0.1.N`, and any release may change
  or remove exports. Pin an exact version and check [`CHANGELOG.md`](CHANGELOG.md).
- **Integration tests.** [CI](.github/workflows/typescript.yml) runs against
  private tmux servers on Linux.
- **Object model.** The design follows [Python libtmux](https://github.com/tmux-python/libtmux).

## Repository

See [the examples](examples) for runnable programs and the
[contributor guide](.github/CONTRIBUTING.md) for local checks.
[AGENTS.md](AGENTS.md) links the repository policies.

## AI policy

Use these packages with AI tools as you like. When contributing, check what you
submit and wait for a maintainer's invitation before preparing a pull request.
See the [AI policy](https://libtmux.org/en/meta/ai-policy/), also kept as
[AI_POLICY.md](https://github.com/libtmux/.github/blob/HEAD/AI_POLICY.md).

## License

[MIT](LICENSE) — a port of
[tmux-python/libtmux](https://github.com/tmux-python/libtmux). See
[libtmux.org](https://libtmux.org/) for all sibling ports.

[ref-pane]: https://libtmux.org/en/ts/latest/reference/pane-pane/
[ref-pane-capture]: https://libtmux.org/en/ts/latest/reference/pane-pane-capture/
[ref-pane-waitfortext]: https://libtmux.org/en/ts/latest/reference/pane-pane-waitfortext/
[ref-pane-sendkeys]: https://libtmux.org/en/ts/latest/reference/pane-pane-sendkeys/
[ref-selection-where]: https://libtmux.org/en/ts/latest/reference/selection-selection-where/
[ref-server-batch]: https://libtmux.org/en/ts/latest/reference/server-server-batch/
[ref-server-run]: https://libtmux.org/en/ts/latest/reference/server-server-run/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-server-watch]: https://libtmux.org/en/ts/latest/reference/server-server-watch/
[ref-session]: https://libtmux.org/en/ts/latest/reference/session-session/
[ref-versiontoolowerror]: https://libtmux.org/en/ts/latest/reference/errors-versiontoolowerror/
[ref-window]: https://libtmux.org/en/ts/latest/reference/window-window/
[ref-window-refreshed]: https://libtmux.org/en/ts/latest/reference/window-window-refreshed/
