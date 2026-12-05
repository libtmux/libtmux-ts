# Quickstart

A tour of the API in one pass: acquire a server, build a session, query it
back, drive a pane, and handle a failed command.

Reach for this first — before `watch/` or `agent/` — to see what a snapshot,
a query, and a pane action look like end to end, before committing to any one
of them.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun examples/quickstart/quickstart.ts
```

Needs tmux 3.3a or newer. The program prints `editor build` after reading the
window rename, then stops its private server and removes its socket directory.
[Copy the full program](quickstart.ts) into a project with `libtmux` installed
to run it on its own.

With Node.js 22.18 or newer, build the local package first.

```console
$ bun run --cwd packages/libtmux build
```

```console
$ node examples/quickstart/quickstart.ts
```

## What it shows

<!-- runs: examples/quickstart/quickstart.ts -->

```ts
import { Server, TmuxCommandError, type ServerSnapshot } from "libtmux";

export async function quickstart(server: Server): Promise<ServerSnapshot> {
  const session = await server.newSession({ name: "quickstart" });
  const editor = await session.newWindow({ name: "editor" });
  await editor.split();

  const snapshot = await server.snapshot();

  const found = snapshot.windows.where({ name: "editor" }).one();

  const paneCount = found.panes.length;
  return snapshot;
}
```

The mutations above send commands to tmux. After `.snapshot()` returns,
`.where()` and `.panes` resolve against the snapshot already in memory.
`quickstart.ts` also shows a criterion object, a relation
walked with no `await`, a literal `sendKeys`, and a failed command caught as a
typed `TmuxCommandError`.

The root [README](../../README.md#quickstart) runs the same calls on a private
server.

## Where to go next

[`../workspace/`](../workspace/README.md) builds more than one window at once;
[`../agent/`](../agent/README.md) acts on a pane and waits for the result on one
connection.
