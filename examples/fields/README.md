# Fields

Read a server's state as typed values — numbers as numbers, flags as booleans
— without parsing anything out of a string.

Reach for this when you want to _ask_ tmux something rather than change it:
which pane is active, how big it is, what command it is running.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/fields
```

Needs tmux 3.3a or newer.

## What it shows

One `snapshot()` reaches tmux; everything after it resolves in memory. Geometry
arrives as arithmetic rather than as text to parse, and a flag arrives as
`false` rather than as the string `"0"` — which is truthy, and is the bug this
decoding exists to prevent.

[The library README](../../packages/libtmux/docs/queries.md#find-sessions-windows-and-panes)
quotes this file's criteria recipe.

## Observe pane output

```console
$ bun examples/fields/observe-output.ts
```

The example starts a private server, sends input to a pane, and prints the
state before and after the pane writes without a newline. On tmux 3.8 the
output generation advances even though no lines enter history. On an older
daemon the report gives its release and the required release.

The [observation fields](../../packages/libtmux/docs/contracts.md#pane-output-and-history-fields)
describe the counters, timestamps, and modal pane ID.

## Where to go next

[`../quickstart/`](../quickstart/README.md) covers the same ground more
briefly; [`../watch/`](../watch/README.md) reacts to changes instead of
reading them once.
