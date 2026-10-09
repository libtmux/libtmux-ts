# Scope a tmux resource

Use `ownSession()`, `ownWindow()`, or `ownPane()` when the code that
creates a resource is responsible for destroying it. The returned owner
works with `await using`, or with `withOwned()` in a callback.

```ts
import { Server, ownSession } from "libtmux";

const server = new Server();
await using owner = await ownSession(server);
console.log(owner.value.id);
```

`owner.value` is the handle. `owner.release()` transfers that handle out of
the scope and leaves the resource alive. A connection scope from
`Server.withConnection()` closes the client. Keep the connection open
through disposal if the owner acquired its resource through that connection.

## Dispose and recover from a failed acquisition

An ownership receipt records the socket path, daemon identity, generation
token, and resource ID. Cleanup uses the same endpoint and checks the
identity inside tmux before issuing a destructive command. A replacement
daemon can reissue an old object ID. Its generation makes the old owner's
cleanup fail before the command runs.

The library initializes the reserved server option
`@libtmux_owner_generation` when it is absent. Changing or shadowing the
option invalidates existing scopes. The option identifies a daemon to an
owner that already holds a receipt.

Concurrent calls to `dispose()` share an attempt. Once it succeeds, later
calls do nothing. A failed attempt leaves its error and any transport
delivery status in `owner.state` and can be retried against the same
receipt. Cleanup has a 30-second command deadline and uses its own options
when the caller has cancelled.

If readback or cancellation fails after creation returns a receipt,
`TmuxAcquisitionError` reports whether the rollback ran. A failed rollback
exposes `cleanupError` and `retryCleanup()`. An incomplete reply can leave
the creation outcome unknown. Inspect a fresh snapshot before retrying.
Only a complete receipt can authorize cleanup.

`withOwned()` awaits disposal whether the callback returns or throws. When
the callback and disposal both fail, its `AggregateError` holds the callback
error followed by the cleanup error. Process termination needs an external
supervisor to clean up resources it owns.

## Adopt or reuse an existing resource

`adoptSession()`, `adoptWindow()`, and `adoptPane()` accept responsibility
for the exact ID currently held by the selected daemon. The input ID alone
doesn't prove that it still names an object captured earlier. An accepted
receipt transfers ownership, including cleanup if readback later fails.
Destroying an owned window removes its links and panes.

`findOrCreateSession()`, `findOrCreateWindow()`, and `findOrCreatePane()`
return a tagged result. A creation has an owner, and reuse has a borrowed
handle. Sessions and windows match exact names. Panes match a nonempty
value stored in a pane user option. Multiple window or pane matches are an
error.

Calls sharing the same parent serialize within one library instance.
Separate handles and external clients can race with them. The matching
record belongs to the snapshot that supplied it. A separate client can
create a duplicate window or observe a pane before its identity is set.
