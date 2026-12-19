# Errors and testing

Handle typed errors and test your code with recorded tmux fixtures.

Back to the [libtmux README](../README.md).

## Errors

Check the error type to decide how to handle a failed call. The
[errors topic][topic-errors] covers the error classes.

### [`TmuxCommandError`][ref-tmuxcommanderror]: tmux said no

A [`Server.cmd`][ref-server-cmd] call can reject with `TmuxCommandError`
when tmux refuses the command. Inspect the arguments and tmux's stderr on
that error.

```ts
import { Server, TmuxCommandError } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const pane = session.panes.one();

  try {
    await server.cmd("libtmux-example-unknown-command", [], { target: null });
    throw new Error("expected tmux to refuse the command");
  } catch (error) {
    if (!(error instanceof TmuxCommandError)) throw error;
    error.args; // the argument vector
    error.exitCode;
    error.stderr; // tmux's own lines
    error.endpointFailure; // connection state, when tmux reported one
    error.target; // the -t target, when there was one
  }
});
```

### [`TmuxTransportError`][ref-tmuxtransporterror]: no answer

In a direct call, this error describes a failure between the process and tmux
and reports how far the command got.

```ts
import { TmuxTransportError } from "libtmux";

try {
  await session.newWindow({ name: "build" });
} catch (error) {
  if (error instanceof TmuxTransportError) {
    // "cancelled" | "contract" | "pipe" | "protocol" | "spawn" | "timeout"
    error.kind;
    // "not_started" | "written" | "replied" | "indeterminate"
    error.delivery;
    // Whatever arrived before the failure.
    error.stdout;
  }
}
```

- [`isTmuxEndpointError(error)`](api.md#istmuxendpointerror) narrows
  a caught value to a `TmuxTransportError` or `TmuxCommandError` with a
  known `endpointFailure`. Its value can be
  `"absent"` when no server is listening, `"exited"` when it exited during
  the command, or `"unreachable"` when its state is unknown. Other failures
  leave the field undefined. [`isServerGone(error)`](api.md#isservergone)
  accepts the first two cases. Only `"absent"` confirms an empty socket.
- For a mutation, `"not_started"` confirms that retrying can be done without
  duplicating the command. A timeout after dispatch may be `"indeterminate"`
  because tmux could have applied the change.
- A timeout from a direct [`snapshot()`][ref-server-snapshot] or `kill()`
  surfaces as `TmuxTransportError`. A batch exposes it through
  `TmuxBatchError.cause` and reports the acknowledged replies.
  [Batch failure handling](contracts.md#batching)

### [`TmuxServerRestartedError`][ref-tmuxserverrestartederror]: the daemon is gone

A handle that outlived its daemon raises it. tmux numbers a restarted daemon's
objects from the start, so a `%1` read before the restart names a pane that
exists and belongs to somebody else:

```ts
import { TmuxServerRestartedError } from "libtmux";

try {
  await pane.kill();
} catch (error) {
  if (error instanceof TmuxServerRestartedError) {
    // tmux refused this pane command before it ran.
    console.log(error.delivery); // "not_started"
  }
}
```

For `server.run()` and `server.spawn()`, check `delivery` before you retry. Only
`"not_started"` rules out a launch. With `"indeterminate"`, the program may have
run.

With `"replied"`, tmux acknowledged the launch before a later read reached a
different daemon. [Starting the program](contracts.md#starting-the-program)

- Reading a stale handle's captured fields still works; only commands are
  refused.
- The refusal is tmux's: a command carrying a raw id goes as `if-shell -F`
  conditioned on the daemon's pid and start time.
  [More](contracts.md#errors).

### [`TmuxAcquisitionError`](lifecycle.md#dispose-and-recover-from-a-failed-acquisition): retry a failed rollback

If acquisition fails after accepting a resource receipt, libtmux tries to
roll back that resource on its daemon. The error keeps the original
failure in `cause` and reports that attempt in `outcome`.

```ts
import { Server, TmuxAcquisitionError, ownPane } from "libtmux";

await Server.withPrivate(async (server) => {
  try {
    const work = await server.newSession({ name: "work" });
    await using pane = await ownPane(work.windows.one());
    console.log(pane.value.id); // e.g. "%1"
  } catch (error) {
    if (!(error instanceof TmuxAcquisitionError)) throw error;
    if (error.outcome === "rollback_failed") {
      try {
        await error.retryCleanup();
      } catch (cleanupError) {
        const errors = [error, cleanupError];
        throw new AggregateError(errors, "Pane setup and cleanup failed");
      }
    }
    throw error;
  }
});
```

`rolled_back` means the resource was cleaned up. With `unknown`, inspect a fresh
snapshot before trying acquisition again. A cleanup retry requires the receipt
from a failed rollback.

[Acquisition errors](lifecycle.md#dispose-and-recover-from-a-failed-acquisition)

### [`Server.isAlive`][ref-server-isalive]: ask without raising

An unreachable server raises rather than reading as empty, so an empty result
means exactly one thing. [`checkAlive`][ref-server-checkalive] is the assertion
form:

```ts
await server.isAlive(); // false for a missing daemon, socket, or binary
await server.checkAlive(); // the assertion form
```

### [`LibTmuxError`][ref-libtmuxerror]: the base class

Library failures extend it; invalid arguments may throw native `TypeError`.
Every one carries `code`, a string naming its class that survives a bundler
renaming identifiers:

```ts
try {
  await server.snapshot();
} catch (error) {
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === "TmuxTransportError"
  ) {
    // the command never got an answer
  }
}
```

### Query errors: [`NoMatchError`][ref-nomatcherror] and its relatives

- A query that matches nothing raises [`NoMatchError`][ref-nomatcherror]; one
  that matches several where you asked for one raises
  [`MultipleMatchesError`][ref-multiplematcheserror].
- Criteria the schema rejects raise
  [`QueryValidationError`][ref-queryvalidationerror].
- A [`waitFor`][ref-connected-waitfor] that reaches its deadline raises
  [`WaitTimeoutError`][ref-waittimeouterror]; catch it by name.
- A criterion naming a field newer than the running tmux raises
  [`VersionTooLowError`][ref-versiontoolowerror], naming the field and both
  releases.
- Catch [`ObjectNotFoundError`][ref-objectnotfounderror] for "not there, however
  you asked", and [`MultipleObjectsError`][ref-multipleobjectserror] for its
  counterpart. Import errors from `libtmux` or `libtmux/errors`.

### Migrating from alpha.9 and 0.1.x

Use the canonical names. The removed Python-compatibility aliases,
`libtmux/exc`, `QueryValidationErrorCode`, `parseLegacyWhere`, and
`server.raiseIfDead()` are no longer exported.

In `0.1.8`, the eight server-scope format fields on `Session`, `Window`, `Pane`,
and `Client` gained the `server` prefix so handle names never read another
scope's value:

| Previous field  | Current field         |
| --------------- | --------------------- |
| `pid`           | `serverPid`           |
| `uid`           | `serverUid`           |
| `user`          | `serverUser`          |
| `version`       | `serverVersion`       |
| `socketPath`    | `serverSocketPath`    |
| `startTime`     | `serverStartTime`     |
| `configFiles`   | `serverConfigFiles`   |
| `nextSessionId` | `serverNextSessionId` |

- `error.name` reports the canonical name; import errors from `libtmux` or
  `libtmux/errors`.
- `QueryValidationError.code` is now `reason`, because every error now carries
  a `code` naming its own class.

| Previous name             | Canonical name                                           |
| ------------------------- | -------------------------------------------------------- |
| `LibTmuxException`        | `LibTmuxError`                                           |
| `ObjectDoesNotExist`      | `ObjectNotFoundError`                                    |
| `MultipleObjectsReturned` | `MultipleObjectsError`                                   |
| `TmuxObjectDoesNotExist`  | [`TmuxObjectNotFoundError`][ref-tmuxobjectnotfounderror] |
| `VersionTooLow`           | `VersionTooLowError`                                     |
| `WaitTimeout`             | `WaitTimeoutError`                                       |
| `TmuxServerRestarted`     | `TmuxServerRestartedError`                               |

- Completed command results, including custom [`TmuxEngine`][ref-tmuxengine]
  results, use `exitCode` instead of `returncode`. `TmuxCommandError.exitCode`
  is unchanged.
- A `TmuxEngine` that resolves without a numeric `exitCode` raises
  `TmuxTransportError` with `kind: "contract"`.
- Use [`server.checkAlive()`][ref-server-checkalive] (replacing the removed
  `server.raiseIfDead()`); it rejects when the server cannot be reached.

```ts
await server.checkAlive();
```

For [`pane.split()`][ref-pane-split], `window.split()`, `pane.joinTo()`, and
planned splits:

- Replace `vertical: true` with `direction: PaneDirection.Below`, and
  `vertical: false` with `direction: PaneDirection.Right`.
- Omitting `direction` on `split()` still splits below.
- Passing `vertical` is now rejected as an unknown option.

## Test your own code

### [`recordInvocations`][ref-recordinvocations] and [`replayInvocations`][ref-replayinvocations]: no tmux in unit tests

`libtmux/testing` records a real server's answers and replays them, so a
consumer's own unit tests need no tmux. The [testing guide][guide-testing]
covers isolated servers for tests that do:

<!-- static: the recording is written by a run against a real server -->

```ts
import { Server } from "libtmux";
import { recordInvocations, replayInvocations } from "libtmux/testing";

const server = new Server();

// Once, against real tmux: wrap the engine and keep what it answered.
const recorder = recordInvocations();
const recording = new Server({
  engine: recorder.engine,
  socketPath: server.socketPath,
});
await recording.snapshot();

// Ever after, with no server, no binary and no daemon.
const replayed = new Server({
  engine: replayInvocations(recorder.recording()),
});
(await replayed.snapshot()).sessions.count();
```

- A recording is JSON and replays a run rather than answering a query: the same
  calls in the same order get the same answers.
- A call the recording never saw raises rather than reporting an empty server.
- Record guards are rewritten to the ones each replayed call asks for, so a
  fixture is not tied to the run that made it.

[guide-testing]: https://libtmux.org/en/ts/latest/guides/testing-with-libtmux/
[ref-connected-waitfor]: https://libtmux.org/en/ts/latest/reference/types-connectedserver-waitfor/
[ref-libtmuxerror]: https://libtmux.org/en/ts/latest/reference/errors-libtmuxerror/
[ref-multiplematcheserror]: https://libtmux.org/en/ts/latest/reference/errors-multiplematcheserror/
[ref-multipleobjectserror]: https://libtmux.org/en/ts/latest/reference/errors-multipleobjectserror/
[ref-nomatcherror]: https://libtmux.org/en/ts/latest/reference/errors-nomatcherror/
[ref-objectnotfounderror]: https://libtmux.org/en/ts/latest/reference/errors-objectnotfounderror/
[ref-pane-split]: https://libtmux.org/en/ts/latest/reference/pane-pane-split/
[ref-queryvalidationerror]: https://libtmux.org/en/ts/latest/reference/errors-queryvalidationerror/
[ref-recordinvocations]: https://libtmux.org/en/ts/latest/reference/testing-recordinvocations/
[ref-replayinvocations]: https://libtmux.org/en/ts/latest/reference/testing-replayinvocations/
[ref-server-checkalive]: https://libtmux.org/en/ts/latest/reference/server-server-checkalive/
[ref-server-cmd]: https://libtmux.org/en/ts/latest/reference/server-server-cmd/
[ref-server-isalive]: https://libtmux.org/en/ts/latest/reference/server-server-isalive/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-tmuxcommanderror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxcommanderror/
[ref-tmuxengine]: https://libtmux.org/en/ts/latest/reference/engine-tmuxengine/
[ref-tmuxobjectnotfounderror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxobjectnotfounderror/
[ref-tmuxserverrestartederror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxserverrestartederror/
[ref-tmuxtransporterror]: https://libtmux.org/en/ts/latest/reference/errors-tmuxtransporterror/
[ref-versiontoolowerror]: https://libtmux.org/en/ts/latest/reference/errors-versiontoolowerror/
[ref-waittimeouterror]: https://libtmux.org/en/ts/latest/reference/errors-waittimeouterror/
[topic-errors]: https://libtmux.org/en/ts/latest/topics/errors-and-exceptions/
