# Examples

Runnable programs for [libtmux for TypeScript](../README.md).

## Run them

```console
$ bun install
```

```console
$ bun test examples
```

Or one at a time, each being a package of its own:

```console
$ bun test examples/watch
```

The function examples take a `Server` from the caller. This code starts a
private server, reads it, and stops it.

```ts
import { Server } from "libtmux";

const server = new Server({ socketName: "libtmux-examples" });
try {
  await server.newSession({ name: "work" });
  const snapshot = await server.snapshot();

  console.log(snapshot.sessions.count());
  // 1
} finally {
  await server.kill();
}
```

Needs tmux 3.3a or newer.

[Count words in a worker pane](watch/README.md#count-words-in-a-worker-pane)
to see a window open and reply through control mode. That app needs tmux 3.7
or newer.

The function tests start servers on private sockets. The standalone programs
make their own socket directories and remove them before they exit.

## What each one shows

| Example                               | Reach for it when                                                              |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [`quickstart/`](quickstart/README.md) | You want the whole API in one pass before choosing a part of it                |
| [`fields/`](fields/README.md)         | You are asking tmux something rather than changing it                          |
| [`capture/`](capture/README.md)       | You are moving text out of a pane, or into one                                 |
| [`watch/`](watch/README.md)           | Something else is driving tmux and you need to react to it                     |
| [`agent/`](agent/README.md)           | You are running something in a pane and need to know when it finished          |
| [`program/`](program/README.md)       | You want a program's output and exit status, with nothing typed                |
| [`workspace/`](workspace/README.md)   | You want a session built from a layout you declared                            |
| [`mcp-agent/`](mcp-agent/README.md)   | The thing driving tmux is a model, over the Model Context Protocol             |
| [`engine/`](engine/README.md)         | tmux is not where the library assumes — ssh, a container, a daemon             |
| [`observe/`](observe/README.md)       | Inspect invocations, limit concurrency, or compare output with the pane screen |

Each is a package of its own: a `README.md`, the code beside it, and a test
that runs the code against a real tmux server.

## Run one capability

Each file runs by itself from the repository root or in a project with
`libtmux` installed.

```console
$ bun examples/quickstart/navigate.ts
```

| Program                                                        | Minimum tmux |
| -------------------------------------------------------------- | ------------ |
| [Navigate sessions, windows and panes](quickstart/navigate.ts) | 3.3a         |
| [Watch a worker window and its reply](watch/word-count.ts)     | 3.7          |
| [Send keys and read the reply](capture/send-keys.ts)           | 3.3a         |
| [Run an application to exit](program/run-to-exit.ts)           | 3.8          |
| [Rename a window](quickstart/rename-window.ts)                 | 3.3a         |
| [Create a window](quickstart/create-window.ts)                 | 3.3a         |
| [Move a window](quickstart/move-window.ts)                     | 3.3a         |
| [Set a layout](quickstart/set-layout.ts)                       | 3.3a         |

The examples suite runs the files and checks their output and socket cleanup.
The word counter also needs `awk`.

## Quoting an example in a README

A README block can be tied to the example that runs it. Name the file
immediately above the block:

```
<!-- runs: examples/agent/agent.ts -->
```

[`check-doc-runnable.ts`](../scripts/check-doc-runnable.ts) requires every line
the block shows to appear in that file, in order. The path must start with
`examples/` and exist.

- A block may leave out blank lines, `//` comments, and the continuation lines of
  a doc comment. It may not reorder, reword, or invent: a line matches on its
  exact trimmed text, and the search only moves forward.
- Edit the example, run it, then bring the excerpt across. Only the example is
  executed.

## Where to go next

The [library README](../packages/libtmux/README.md) explains the pieces these
examples use, in the order they stack; the
[API reference](../packages/libtmux/docs/api.md) is for looking one thing up.
