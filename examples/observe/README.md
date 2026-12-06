# Observe

See what the library is sending to tmux, and bound how much of it runs at once.

Reach for this when you are answering "what did it actually do?" — in a log, a
trace, a metric, or a cost review.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/observe
```

Needs tmux 3.3a or newer.

## What it shows

`onInvocation` is called once per tmux invocation, after it answers or fails.
It reports the commands tmux received, the cost, how long the call waited for a
slot, and an exit code or an error with a delivery status.

<!-- runs: examples/observe/observe.ts -->

```ts
import { Server } from "libtmux";
import type { TmuxInvocationReport } from "libtmux";

export async function whatTheLibraryIsDoing(
  reference: Server,
): Promise<ObservedRun> {
  const reports: TmuxInvocationReport[] = [];
  const server = new Server({
    maxInFlight: 1,
    onInvocation: (report) => reports.push(report),
    socketPath,
    tmuxBin: reference.tmuxBin,
  });
}
```

An observer cannot change what a command does. Anything it throws is
swallowed, and so is a rejection if it returns a promise.

Counting the reports checks the README's two cost claims:

- A snapshot is one invocation, whatever the server holds.
- A hundred queries and relation reads against that snapshot are none.
- The first call on a new server costs one extra: the version probe.

`maxInFlight` bounds the processes. tmux runs commands on one thread, so firing
a batch concurrently buys queueing, not throughput, and `queuedMs` says how long
each call waited. The example sets it to 1 and fires four snapshots at once, so
three wait. They can finish out of order: use `pipeline` and `batch` for work
whose order matters.

## Compare the pane screen with received output

| What do you need to know?                            | How to observe it                                                                                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Is the prompt visible?                               | `pane.waitForText(pattern, { timeoutMs })` returns the matching line.                                                                                       |
| What is on screen after a resize?                    | `pane.capture()` samples the rendered rows using the new geometry.                                                                                          |
| Did the application print a message it later erased? | Attach with `server.watch({ target: session.id })`, await `ready()` before the action, and read the pane’s output events. Check the stream’s dropped count. |
| What has arrived since an MCP client last read?      | Start with `capture_since` and reuse its cursor. A null cursor with `streaming: false` means the result is a fresh screen sample.                           |
| What status did the shell command return?            | `pane.waitForCommand({ send, timeoutMs })` waits for command markers from the shell. A rendered prompt alone cannot supply the exit status.                 |

Run the diagnostic from the repository root after building the library. It
starts Bash with its own prompt on a private tmux socket. It removes the socket
and its sessions when the run finishes.

```console
$ bun examples/observe/pane-observations.ts
```

Node 22.18 or later can also run the TypeScript source directly:

```console
$ node examples/observe/pane-observations.ts
```

On Linux arm64, Bun 1.4.5 and Node 22.23.2 each completed every case on tmux
3.8 and 3.8a. Both runtimes reported the expected refusal on tmux 3.3a.
A separate Vim control on the same two current releases opened a two-line file
with user configuration disabled. Sending `dd` in normal mode replaced the
first visible row with the second in all four runs.
Use `LIBTMUX_TEST_TMUX` to select a local tmux executable. The JSON report
names the runtime, daemon, pane, dimensions, locale, input policy, observation
interval and count of dropped events. Reading the current foreground command
uses tmux’s `pane_current_command` format. A missing value is reported as
`null`.

| Action                                              | What the diagnostic measures                                                                                    |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Type a command before pressing Enter                | Bash displays its input. The command is cleared before submission.                                              |
| Write text and erase it immediately                 | The control stream receives the erased text. The captured screen contains the replacement.                      |
| Wait for a command with and without a prompt marker | The cooperating Bash reports exit status 7. The plain Bash prints its output and the completion wait times out. |
| Resize a 32-column window to 72 columns             | tmux reflows a 50-digit line, which then fits in one row.                                                       |
| Redraw an alternate-screen application              | The second frame replaces the first in a visible capture.                                                       |

Command completion needs tmux 3.8. On an older supported tmux the diagnostic
reports `VersionTooLowError` and exits. A nonzero drop count limits what can be inferred
from the received stream. The check runs against Linux Bash in emacs editing
mode. A fill operation would need to know the editing mode and the cursor
position. A mouse operation would also need the application's enabled mouse
protocol and its current geometry. This example submits keys directly and reads
the resulting screen.

## Where to go next

[`../engine/`](../engine/README.md) replaces the transport entirely, for when
watching what was sent is not enough and you need to decide where it goes.
