---
port: ts
route: topics/options-and-hooks
title: Options and hooks
description: Read and update tmux options, and register commands for tmux events.
sidebar:
  label: Options and hooks
  group: Topics
  order: 6
tableOfContents: true
---

Use options to change tmux behavior, such as `automatic-rename` or the
status-line format. Use hooks to run commands on events such as
`session-renamed` or `after-split-window`. Choose the scope supported by the
option or hook.

## Reading and writing options

Read, set, or unset an option at its supported scope. Distinguish a local
override from the effective value inherited from a parent scope.

**Read all (this scope):** `pane.showOptions()`

**Read effective/inherited:** `pane.showResolvedOptions()`

**Set:** `pane.setOption(name, value)`

**Unset:** `pane.unsetOption(name)`

### Examples

After a successful write completes, read the option to obtain its updated value.
The following examples set, read, and unset an option:

```typescript
await pane.setOption("remain-on-exit", "on");
await pane.showOptions();
await pane.unsetOption("remain-on-exit");
```

## Hooks

**Set:** `pane.setHook(name, command, { append })`

**Unset:** `pane.unsetHook(name)`

**List:** `pane.showHooks()` (all; no singular `showHook`)

**Run now, without the event:** Not listed.

### Examples

tmux stores hook commands in indexed arrays, such as `after-new-window[0]`.

Include the array index in the hook name or pass `{ append: true }` to append.

Set and list a session hook. The next section explains window and pane scopes:

```typescript
await session.setHook("session-renamed", "display-message 'renamed'");
await session.showHooks();
```

<a id="window-and-pane-hook-scopes-are-mostly-fiction"></a>

## Supported hook scopes

A tmux hook can be global. Otherwise, the event decides whether it belongs to a
session, a window or a pane:

| Event | Where its hooks live |
| --- | --- |
| `pane-` events, such as `pane-died` | A pane, or a window for all its panes |
| `window-` events, such as `window-renamed`, except the two below | A window |
| `window-linked`, `window-unlinked` and other built-in events, such as `session-renamed` | A session |

[`set-hook`](/tmux/latest/manual/set-hook/) and
[`show-hooks`](/tmux/latest/manual/show-hooks/) accept `-w` or `-p` for every
built-in event, and tmux ignores a flag that does not fit. A session event set
with `-p` is stored in the session, and `show-hooks -p` with that event's name
returns the session's hook. Without a name, `show-hooks -w` and `-p` list one
window's or pane's own hooks. The [hook catalog](/tmux/latest/catalog/hooks/)
lists the events of one tmux release with their scopes.

`Server`, `Session`, `Window` and `Pane` each have `setHook`, `unsetHook` and
`showHooks`. The server's methods use global hooks:

```typescript
await pane.setHook("pane-died", "display-message 'pane died'");
const paneHooks = await pane.showHooks();
console.log(paneHooks.get("pane-died"));
await pane.unsetHook("pane-died");
```

Event names are typed by scope. `pane.setHook("after-new-window", command)` does
not type-check, and at run time it throws `LibTmuxError`.
`hookNames("pane", await server.version())` returns the events that a pane can
hold.

Set a hook globally, with `server.setHook`, when its event ends the pane,
window, session or client it is about, such as `pane-exited`, `after-kill-pane`,
`window-unlinked`, `session-closed` or `client-detached`. tmux can look for the
hook after that object is gone, so a hook on one object can miss its own event
and run for another's. Do the same for `window-layout-changed` before tmux 3.8,
and for `after-swap-window` from tmux 3.8. In a global `pane-exited` hook,
`#{hook_pane}` holds the pane's ID.

A hook for a new object, such as `session-created`, also has to be global,
because that object has no hooks yet. When a server's last session ends, even a
global hook may not run. `pane-died` works on one pane: it runs when
`remain-on-exit` keeps the pane after its program ends.

## tmux version compatibility

Check the library's supported tmux versions before using a version-specific
option or hook.

<details>
<summary>tmux manual and source</summary>

The tmux manual defines [option scopes and inherited reads](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/tmux.1#L4725).
Unsetting a local value restores inheritance. Hook programs run in tmux when
their event occurs; see the [hook implementation](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/cmd-set-option.c).
The manual says that hooks can be
[global or belong to a session, window or pane](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/tmux.1#L6399-L6400).
tmux 3.2 [moved window and pane events](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/CHANGES#L1506-L1525)
out of the session table, and tmux 3.3
[returned `window-linked` and `window-unlinked`](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/options-table.c#L2028-L2042)
to it. tmux
[picks the table from the event's name](https://github.com/tmux/tmux/blob/94796f6b1182507efac8a272fc309a79e22e58a5/options.c#L1014).

</details>
