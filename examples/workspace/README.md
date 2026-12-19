# Workspace

Build the shape most people reach for tmux to get: one session, a window per
concern, each pane already running the thing it is there for.

Two ways to get there, both in [`workspace.ts`](workspace.ts):

- `buildSimpleWorkspace` — a handful of windows, decided in code. Reach for
  this when the layout is fixed and small enough to read in one function.
- `buildWorkspace` — applies `DEVELOPMENT_WORKSPACE` through
  `@libtmux/workspace`. Reach for the workspace package once topology comes from
  configuration or must converge across repeated runs.

`removeWorkspace` tears one down, treating "already gone" as an answer rather
than an error worth propagating.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/workspace
```

Needs tmux 3.3a or newer.

## The quick way

<!-- runs: examples/workspace/workspace.ts -->

```ts
import type { Server } from "libtmux/server";
import type { Session } from "libtmux/session";

export async function buildSimpleWorkspace(server: Server): Promise<Session> {
  const built = await server.newSession({
    name: "work",
    shellCommand: "sleep 30",
    windowName: "editor",
  });

  const [logs] = await server.batch([
    built.plan.newWindow({ name: "logs", shellCommand: "tail -f /dev/null" }),
    built.plan.newWindow({ name: "shell" }),
  ]);

  await logs.selectLayout("even-horizontal");
  return built;
}
```

`server.batch` returns both windows in order from one final snapshot. This
example keeps the first handle to set the layout of the logs window.

## The declarative way

`DEVELOPMENT_WORKSPACE` is tmuxp-shaped data: a session name and its windows and
panes. `buildWorkspace` passes it to `applyWorkspace`, which adopts tmux's
initial window and pane and reconciles an existing owned session. See
[`workspace.ts`](workspace.ts) for the full function.

The [library README](../../packages/libtmux/docs/mutations.md#servernewsession-build-a-workspace)
shows how to use both window handles.

## Where to go next

[`../quickstart/`](../quickstart/README.md) is a shorter tour of the API;
[`../agent.ts`](../agent/README.md) acts on a pane once it exists.
