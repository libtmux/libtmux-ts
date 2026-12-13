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

`Server.withPrivate()` starts a private server. `server.withConnection()`
attaches one control client. The app subscribes before it creates the `counter`
window and again before it sends `count`. The first subscription matches the
new window's ID. The second matches a complete reply line from the worker pane,
even if the line arrives in pieces.

The worker inherits the input text from the private server's startup
environment. Its command line is fixed, and the only input sent to the pane
is the `count` request.

Each `find()` consumes its subscription. A second `subscribe()` lets both
waits share the same control client. When the callback returns or throws,
the client closes and the server shuts down. If shutdown fails, the error
includes the path to the retained directory.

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

## Record pane bytes

Pass the name or ID of a session on the selected tmux endpoint. The recorder
writes JSON lines to standard output. Press Ctrl-C to close its control client
and print the final queue-loss counters. The client asks tmux to pause pane
output when it falls more than a second behind. If the output pipe is full and
its reader stops, Ctrl-C exits even when the final counters cannot be written.

```console
$ bun examples/watch/record-bytes.ts work
```

Each output record names its pane, the connection-wide sequence, the attachment
epoch, and the payload in Base64. Decode `base64` to recover the original
bytes, including invalid UTF-8. Two consecutive records may belong to different
panes. A sequence gap identifies missing output between them. A new epoch
marks time without a connection even if the sequence is consecutive. Pause and
resume records name the affected pane. The final counters also cover output
dropped after the last retained notification.

## Watch a native event or format on tmux 3.8

`announceBuildReady` waits for registration before a second controller fires
`@build-ready`. The payload identifies the producer pane in tmux. The waiter
sees events that arrive after registration.

`watchPanePhase` samples a pane's build phase once a second and returns the
previous and new sampled values. The test lets tmux establish its first sample
before the worker changes phase. Registration confirms that the monitor was
installed. tmux uses the first sample as its baseline and can miss changes
between samples. The scope owns the monitor until the handle is disposed.
