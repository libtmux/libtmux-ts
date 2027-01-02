# Running programs

Run a program to completion or drive an interactive program in its own pane.

Back to the [libtmux README](../README.md).

## Run a program and read its output

[`Server.run`][ref-server-run] and [`Server.spawn`][ref-server-spawn] require
[tmux 3.8 or newer](contracts.md#program-runs). Use `run` for the final
result. Use `spawn` to send keys, stream output or stop the program yourself.
The later recipes are excerpts of
[`examples/program/program.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/program/program.ts).

### [`Server.run`][ref-server-run]: one call, only the output

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const result = await server.run(["git", "--version"], { timeoutMs: 10_000 });

  result.success; // true
  result.output.startsWith("git version"); // true
});
```

- By default the program runs in a detached session of its own, removed before
  the call returns. Nothing is typed, so `output` holds no command line or echo,
  and `argv` reaches the program unexpanded: `["echo", "$HOME"]` prints `$HOME`.
- A server left with no session exits, unless its `exit-empty` option is off,
  and the next run starts it again. A session of your own keeps it up.
- `output` is the terminal's rendering, scrollback included. Check both loss
  flags even after a successful exit. `lostStart` means the first lines
  scrolled past `historyLimit`, or, with `from` a session whose `history-limit`
  is 0, that they may have. `lostEnd` means tmux missed the end mark,
  so the last lines may be missing, that the program ended on the alternate
  screen, which hides the main screen's last rows, or that the pane was made
  lower, for which tmux deletes the rows below the cursor.
- `historyLimit` bounds `output` to that many rows of scrollback plus the
  screen, newest kept. Pass a lower one to bound a run's output.
- A program that never ran rejects with
  [`ProgramStartError`][ref-programstarterror]. Its `reason` says why, and its
  `exitCode` is the 127 or 126 a shell would report.
- `timeoutMs` ends the program and reports `timedOut` with what it printed so
  far; `signal` ends it and rejects.
- At most `maxInFlight` programs of a server start at once, 16 unless set. The
  others wait for their turn, which the server's `timeoutMs` does not count.
- `run` returns once a `pipe-pane` that you or a hook set on the pane has read
  all the output, for at most 30 seconds and not past `timeoutMs`. `kill()` cuts
  such a copy.
- A program that reads the terminal under `timeout` needs `timeout --foreground`,
  as in any `sh` script: without it `timeout` leaves the terminal's foreground
  group, and the read stops the program.
- `{ from: pane }` runs it in a background window of that pane's session, in the
  pane's directory, with the session's tmux environment.
  [`Pane.sendKeys`][ref-pane-sendkeys] is the way into the pane's own shell.
- The program runs on the tmux server's machine, which need not be this one;
  `input`, `separateStderr` and `stream: true` need it here.

### [`Server.spawn`][ref-server-spawn]: drive it, then wait

<!-- runs: examples/program/program.ts -->

```ts
await using vim = await server.spawn([
  "vim",
  "-Nu",
  "NONE",
  "-i",
  "NONE",
  "-n",
  file,
]);
await vim.pane.waitForText(/\S/u, { timeoutMs: 10_000 });
await vim.pane.sendKeys(`ggO${line}`, { enter: false });
await vim.pane.sendKeys("Escape", { enter: false });
await vim.pane.sendKeys(":wq");
const { exitCode } = await vim.wait({ timeoutMs: 10_000 });
```

- `spawn` returns a [`Program`][ref-program] once the program has started. A
  full-screen program may still be setting up its terminal then and discard
  early keys, so wait for its first screen with
  [`Pane.waitForText`][ref-pane-waitfortext] before typing.
- Each running program holds one tmux client, its exit watch, until it ends.
- `await using` ends the program and removes its pane however the scope leaves.
  Without it, call [`kill()`][ref-program-kill] in a `finally`.
- A `wait` that gives up throws `WaitTimeoutError` and leaves the program
  running, where `run` ends it and reports `timedOut`.
- An exit is reported even if a child of the program still writes to the
  terminal, about a second later than otherwise. `run` and `kill()` then also
  end what is left in the program's process group.
- With `{ stream: true }`, [`program.stream()`][ref-program-stream] yields what
  the program writes until it exits. `maxStreamBytes` caps the copy, and the
  stream then throws [`StreamLimitError`][ref-streamlimiterror]. If tmux closes
  the pane before the end is read, it ends with `OutputLostError`.
- The stream uses the pane's pipe, and a pane has only one: it replaces a
  `pipe-pane` of yours, and a later one of yours ends the stream's copy.

### [`Program.stream`][ref-program-stream]: follow it as it writes

<!-- runs: examples/program/program.ts -->

```ts
await using program = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  stream: true,
});
for await (const chunk of program.stream()) onChunk(chunk);
```

- The text is the terminal's as written: `\r\n` line ends and escape sequences
  left in. The stream ends once the program has exited and its last write has
  arrived.
- To stop a pending read, call `await reader.return()` on the iterator from
  `program.stream()` or `program.streamBytes()`. Aborting a supplied `signal`
  rejects the read with `TmuxTransportError` of kind `cancelled`. Both leave
  the program and any other readers running.
- [`Program.streamBytes`][ref-program-streambytes] reads the same terminal copy
  as bytes. Its chunks own their buffers and preserve NUL and invalid UTF-8.

### [`Program.output`][ref-program-output]: read it once it ends

<!-- runs: examples/program/program.ts -->

```ts
await using program = await server.spawn(argv);
await program.wait({ timeoutMs: 10_000 });
const screen = await program.output();
if (screen.lostStart || screen.lostEnd) {
  throw new Error("The program's screen may be incomplete");
}
```

- `screen.text` includes scrollback and joins wrapped lines. `lostStart`
  means tmux dropped older lines. `lostEnd` means the end mark is missing,
  the alternate screen hides the main screen's last rows, or the pane is lower
  than at the start.
- Before `wait()`, check `screen.ended`. A running program can produce more
  output even when both loss flags are false.
- After `kill()` or `await using` removes the pane, `output()` raises
  `ObjectNotFoundError`.

### [`Program.kill`][ref-program-kill]: end it yourself

<!-- runs: examples/program/program.ts -->

```ts
const service = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  orphanAfterMs: 10_000,
  stream: true,
});
await service.kill();
```

- `kill()` sends SIGTERM, then SIGKILL two seconds later, to every process group
  on the program's terminal, and resolves once tmux has reaped the program. It
  then removes the pane, unless `keep` is set, and the program's files.
- Every call waits for the same end, so a second `kill()`, or `await using`
  after one, is safe. It rejects if tmux does not answer within the server's
  `timeoutMs`, or 30 seconds where that is `null`, because the program may still
  be running; call it again then.
- `wait()` during or after `kill()` resolves with the exit tmux recorded: the
  signal that ended a program still running, or the exit of one that had
  finished. It rejects with `ObjectNotFoundError` when the pane was replaced or
  removed before its exit was recorded.
- Only the program's pane is removed. tmux closes the window or session made for
  it when that leaves them empty. A pane or window that someone else or
  [a tmux hook of yours](contracts.md#starting-the-program) opened there stays.
- A pane respawned with another command is no longer the program's: `wait()`,
  `output()`, `stream()`, and `streamBytes()` raise `ObjectNotFoundError`, and
  `kill()` leaves the pane and what runs in it. So is one emptied with
  `respawn-pane -E`, on tmux 3.8 only if the program had ended before.
  tmux 3.8 cannot tell it apart, so there `output()` can hold text that someone
  wrote to the pane since. Either respawn only hangs the program up: one that
  ignores SIGHUP runs on, and `kill()` no longer reaches it.

### [`Pane.runCommand`](api.md#paneruncommand): use the pane's shell

Run inside an existing POSIX or `fish` shell when the command needs that shell's directory,
variables, or functions. Use [`Server.run`][ref-server-run] for an owned pane.
`Pane.runCommand` requires tmux 3.3a or newer.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ shellCommand: "sh -i" });
  const pane = session.panes.one();
  await pane.sendKeys("project=docs", { literal: true });
  const result = await pane.runCommand("printf '%s\\n' \"$project\"");

  result.outcome; // "completed"
  result.output; // "docs"
});
```

See the [shell command contract](contracts.md#shell-commands) before
using output from a shared pane.

### [`input`][ref-spawnoptions]: give it a stdin

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(["sort"], { input });
```

- `input` is a string or bytes, written to a private file the program reads,
  so it passes through no shell quoting and no tmux command.
- The terminal stays the program's output, so `output` reads as before.
- It needs the tmux server on this machine; one elsewhere is refused with
  `ServerNotLocalError` before the program starts.

### [`separateStderr`][ref-runoptions]: keep stderr apart

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(argv, { separateStderr: true });
```

- stderr goes to a private file rather than the terminal and comes back as
  `stderr`, as written, so `output` holds stdout alone.
- `stderr` holds at most the last `maxStderrBytes` bytes the program wrote,
  1 MiB unless set, and `stderrLostStart` says when earlier ones were cut.
- stderr is then no terminal, which a program that colors its errors notices.
- Like `input`, it needs the tmux server on this machine.

### [`signal`][ref-runoptions]: cancel a run

<!-- runs: examples/program/program.ts -->

```ts
const outcome = await server.run(argv, { signal }).catch((error: unknown) => {
  if (!(error instanceof TmuxTransportError) || error.kind !== "cancelled")
    throw error;
  return { cancelled: error.delivery };
});
```

- An abort ends the program and removes its pane, and the call rejects with
  [`TmuxTransportError`][ref-tmuxtransporterror] of kind `cancelled`.
- `delivery` says how far it got: `not_started` when nothing ran,
  `indeterminate` when setup was cut short and the program may have begun, and
  `written` once it had started, or `replied` from `spawn`.
- If tmux does not answer, the call rejects within a few seconds of the abort,
  and the message names a pane that may remain.
- `spawn` takes `signal` too, for setup alone; once it returns, the program is
  yours to end. A cancelled `wait()` or `stream()` leaves the program running,
  with `delivery` `replied`.

### [`placement` and `keep`][ref-spawnoptions]: run it where a person sees it

<!-- runs: examples/program/program.ts -->

```ts
const result = await server.run(argv, {
  from: pane,
  keep: true,
  placement: "split",
});
```

- `placement: "split"` splits `pane` without moving focus, so a person sees
  the program run. `"window"`, the default with `from`, is a background window
  of that pane's session.
- `keep: true` leaves the pane, dead and showing the output, once the program
  ends. A kept split closes at the next key pressed in it.
- Either way the program runs in the pane's directory with the session's tmux
  environment; the pane's own shell is not involved.

### [`orphanAfterMs`][ref-spawnoptions]: end it with this process

<!-- runs: examples/program/program.ts -->

```ts
const service = await server.spawn(argv, {
  maxStreamBytes: 1_048_576,
  orphanAfterMs: 10_000,
  stream: true,
});
```

- This process renews a lease on the program every third of `orphanAfterMs`.
  Should it exit or die without `kill()`, tmux ends the program and removes
  its pane within that time. [One case is not covered](contracts.md#when-the-caller-dies):
  a tmux client that was attached at the last renewal and has gone as well.
- Every `run` and `spawn` holds one, a minute long unless set.
  `orphanAfterMs: null` takes none, for a program meant to outlive this
  process.
- A shorter lease ends an orphan sooner, but an event-loop stall longer than
  the lease ends a live program too, as though this process had died.
- A debugger paused at a breakpoint is such a stall: its renewals stop with
  everything else. Debugging past a minute, pass a longer `orphanAfterMs`, or
  `null`, so the program is there when you resume.

### [`Server.capabilities`](api.md#servercapabilities): check what this tmux supports

The report names each feature by the capability ID the libtmux ports share.
Three cover this page. Each needs tmux 3.8, and below it the APIs it lists
raise `VersionTooLowError` before tmux is asked to start anything.

| ID                | APIs                         | What it claims                                           |
| ----------------- | ---------------------------- | -------------------------------------------------------- |
| `program-argv`    | `Server.run`, `Server.spawn` | `argv` reaches the program with no shell reading it      |
| `program-owned`   | `Server.run`, `Server.spawn` | The program runs in a pane of its own, owned to its exit |
| `pane-exit-event` | `Pane.waitForExit`           | Any pane's exit, learned from tmux's own event           |

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const { features } = await server.capabilities();
  const owned = features["program-owned"];
  if (owned.supported && features["program-argv"].supported) {
    const result = await server.run(["printf", "%s", "a b"]);
    console.log(result.output); // a b
  } else {
    console.log(owned.reason);
  }
  console.log(features["pane-exit-event"].since); // 3.8
});
```

- `since` is the first tmux release the feature works on, and `reason` says
  why a feature is unsupported on the running one.
- `Pane.waitForCommand` waits for a shell command's end, so it is listed under
  `native-events`, also from tmux 3.8.
- The same entries are in
  [`capabilities.json`](https://github.com/libtmux/libtmux-ts/blob/master/capabilities.json),
  with the tmux commands each one concerns.

## Defaults, bounds, and host requirements

| Setting or internal limit   | Default        | Bound or behavior                                        |
| --------------------------- | -------------- | -------------------------------------------------------- |
| `maxInFlight` (on `Server`) | `16`           | Concurrent starts; queued waits do not count in timeout  |
| `timeoutMs` (on `Server`)   | `30_000` ms    | One deadline across a start; `null` removes the cap      |
| `orphanAfterMs`             | `60_000` ms    | Minimum `1_000` ms; `null` disables the lease            |
| `historyLimit`              | `100_000` rows | Up to `2_147_483_647`; no byte cap on `output`           |
| `maxStderrBytes`            | `1_048_576` B  | Up to `268_435_456` B (256 MiB); keeps the trailing tail |
| `maxStreamBytes`            | Unbounded      | Opt-in byte cap excluding the wrapper's end mark         |
| `pipe-pane` drain on exit   | `30_000` ms    | Bounded by `run`'s `timeoutMs` when set                  |
| `kill()` SIGTERM → SIGKILL  | `2_000` ms     | Also bounds post-SIGKILL wait                            |
| Exit backstop read          | `1_000` ms     | Also used when the exit-watch client ends early          |
| End-mark settle window      | `500` ms       | Wait for trailing output after status is visible         |
| Suspended-output mark limit | `15_000` ms    | Returns exit with `lostEnd: true` when output is stopped |

Platform and host tools:

- **Linux (including WSL):** primary CI target for program runs.
- **macOS:** best-effort; CI has no macOS program-run job.
- **Windows / ConPTY:** unsupported, because tmux runs on POSIX PTYs.
- **POSIX tools on the tmux host:** the wrapper uses `sh`, `env`, `printf`,
  `sleep`, `cd`, `rm`, and `kill`. It uses `ps` when present to signal
  non-leader process groups on the terminal, and `head` (with `stdbuf` when
  present) for bounded `stream: true`.

[ref-pane-sendkeys]: https://libtmux.org/ts/reference/pane-pane-sendkeys/
[ref-pane-waitfortext]: https://libtmux.org/ts/reference/pane-pane-waitfortext/
[ref-program]: https://libtmux.org/ts/reference/program-program/
[ref-program-kill]: https://libtmux.org/ts/reference/program-program-kill/
[ref-program-output]: https://libtmux.org/ts/reference/program-program-output/
[ref-program-stream]: https://libtmux.org/ts/reference/program-program-stream/
[ref-program-streambytes]: https://libtmux.org/ts/reference/program-program-streambytes/
[ref-programstarterror]: https://libtmux.org/ts/reference/errors-programstarterror/
[ref-runoptions]: https://libtmux.org/ts/reference/types-runoptions/
[ref-server-run]: https://libtmux.org/ts/reference/server-server-run/
[ref-server-spawn]: https://libtmux.org/ts/reference/server-server-spawn/
[ref-spawnoptions]: https://libtmux.org/ts/reference/types-spawnoptions/
[ref-streamlimiterror]: https://libtmux.org/ts/reference/errors-streamlimiterror/
[ref-tmuxtransporterror]: https://libtmux.org/ts/reference/errors-tmuxtransporterror/
