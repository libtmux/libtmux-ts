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

## [`ownSession`](api.md#ownsession) and [`withOwned`](api.md#withowned): clean up a temporary workspace

[`ownWindow`](api.md#ownwindow) and [`ownPane`](api.md#ownpane) let
you give each part of the workspace a narrower lifetime.

```ts
import { Server, ownPane, ownSession, ownWindow, withOwned } from "libtmux";

const server = new Server({ socketName: `ltx-${crypto.randomUUID()}` });
try {
  const preview = await ownSession(server, { name: "preview" });
  await withOwned(preview, async (session) => {
    await using window = await ownWindow(session, { name: "checks" });
    await using pane = await ownPane(window.value);
    console.log(pane.value.id); // e.g. "%2"
  });
  console.log(preview.state.status); // "cleaned"
} finally {
  if (await server.isAlive()) await server.kill();
}
```

`withOwned` awaits disposal even if the callback throws. If both fail, its
`AggregateError` holds the callback error first.

## [`findOrCreatePane`](api.md#findorcreatepane): reuse a pane by role

[`findOrCreateSession`](api.md#findorcreatesession) and
[`findOrCreateWindow`](api.md#findorcreatewindow) match exact names.
A pane matches an application value in a pane user option.

```ts
import { Server, findOrCreatePane } from "libtmux";
import { findOrCreateSession, findOrCreateWindow } from "libtmux/lifecycle";

const server = new Server({ socketName: `ltx-${crypto.randomUUID()}` });
try {
  await server.newSession({ name: "work", windowName: "shell" });
  const work = await findOrCreateSession(server, "work");
  await using sessionOwner = work.created ? work.owner : undefined;

  const build = await findOrCreateWindow(work.value, "build");
  await using windowOwner = build.created ? build.owner : undefined;

  const role = { option: "@build_role", value: "diagnostics" };
  const diagnostics = await findOrCreatePane(build.value, role);
  await using paneOwner = diagnostics.created ? diagnostics.owner : undefined;
  const again = await findOrCreatePane(build.value, role);
  await using otherOwner = again.created ? again.owner : undefined;

  console.log(work.created, build.created, diagnostics.created, again.created);
  // false true true false
  console.log(diagnostics.value.id === again.value.id); // true
} finally {
  await server.kill();
}
```

A reused handle is borrowed. The `created` branch carries the owner.
Calls on the same parent object serialize in this library instance. Other
clients can race, and multiple window or pane matches raise
`MultipleMatchesError`.

## [`adoptPane`](api.md#adoptpane): take over cleanup after a handoff

Adoption accepts responsibility for the current object with an exact ID on
the selected server. [`adoptSession`](api.md#adoptsession) and
[`adoptWindow`](api.md#adoptwindow) take over larger resources.
Disposing an adopted window destroys all its links and panes.

```ts
import { Server, withOwned } from "libtmux";
import { adoptPane } from "libtmux/lifecycle";

const server = new Server({ socketName: `ltx-${crypto.randomUUID()}` });
try {
  const work = await server.newSession({ name: "work" });
  const window = work.windows.one();
  const shell = window.panes.one();
  const handedOff = await window.split();

  await withOwned(await adoptPane(server, handedOff.id), async (pane) => {
    console.log(pane.id); // e.g. "%1"
  });
  const { panes } = await server.snapshot();
  const shellRemains = panes.exists({ id: shell.id });
  const handoffRemains = panes.exists({ id: handedOff.id });
  console.log(shellRemains, handoffRemains); // true false
} finally {
  await server.kill();
}
```

An ID from an earlier snapshot can identify a different resource after a
server restart. The receipt returned by adoption binds later cleanup to
the accepted daemon generation.
