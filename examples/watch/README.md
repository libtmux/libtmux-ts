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

## Watch a native event or format on tmux 3.8

`announceBuildReady` waits for registration before a second controller fires
`@build-ready`. The payload identifies the producer pane in tmux. The waiter
sees events that arrive after registration.

`watchPanePhase` samples a pane's build phase once a second and returns the
previous and new sampled values. The test lets tmux establish its first sample
before the worker changes phase. Registration confirms that the monitor was
installed. tmux uses the first sample as its baseline and can miss changes
between samples. The scope owns the monitor until the handle is disposed.
