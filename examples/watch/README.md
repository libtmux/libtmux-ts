# Watch

Follow tmux as it changes, instead of polling to find out what changed.

Reach for this when something else is driving tmux — a build, a person, another
agent — and you need to react to it: a window opening, a pane printing, a
session going away.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/watch
```

Needs tmux 3.7 or newer.

## Count words in a worker pane

Run the [word-count app](word-count.ts) from the repository root. It needs
tmux 3.7 or newer and `awk`.

```console
$ bun examples/watch/word-count.ts "control mode counts these words"
```

```text
window-add @1 counter
output %1 words 5
```

The app opens a private server and attaches one control client with
`Server.connect()`. It subscribes before creating the `counter` window and
again before sending `count` to its pane. The first subscription matches the
new window's ID. The second matches a complete reply line from the worker pane,
even if the line arrives in pieces.

The worker inherits the input text from the private server's startup
environment. Its command line is fixed, and the only input sent to the pane
is the `count` request.

Each `find()` consumes its subscription. A second `subscribe()` lets both
waits share the same control client. On return or a failed wait, the app closes
the client, stops its server, and removes its socket directory.

To run the same app with Node.js 22.18 or newer, first build the local package.

```console
$ bun run --cwd packages/libtmux build
```

```console
$ node examples/watch/word-count.ts "control mode counts these words"
```

## What it shows

`watch()` holds one control-mode connection open and yields tmux's own
notifications. The stream is an async disposable, so `await using` closes it on
the way out of the scope — including when the loop throws.

Four situations, because they fail differently:

- **Waiting for one event** — `find()` with a deadline, so a missed event ends in
  a timeout.
- **Reading a pane's output** — subscribe first, then act, or a line printed
  while you were still connecting is lost.
- **Falling behind** — a slow consumer is told it fell behind rather than
  silently losing events, and `pauseAfterSeconds` reports the pause and its
  resume.
- **Giving up** — a deadline and a caller who stopped waiting are different
  answers, and only one of them says anything about the workload.

## Where to go next

[`../agent/`](../agent/README.md) combines this observer with commands from the
same server — act, then wait for the result.
