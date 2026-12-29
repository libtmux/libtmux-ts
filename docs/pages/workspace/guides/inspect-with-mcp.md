---
title: "Inspect a workspace through MCP"
description: "Connect the TypeScript MCP server to a session loaded by the TypeScript workspace CLI."
port: ts
product: workspace
sidebar:
  label: "Inspect through MCP"
  group: "Guides"
  order: 28
tableOfContents: true
---

Inspect the session you loaded with the TypeScript workspace CLI by pointing its
MCP server at the same tmux socket. The loaded windows and panes are ordinary
tmux objects; discovery returns their existing IDs.

Continue the [installation walkthrough](../installation/#load-and-inspect)
through its detached load, keeping that shell and `WORKSPACE_TMP` available.
Leave the `workspace-guide` session running.

<a id="build-the-mcp-server"></a>

## Install the MCP server

```console
$ npm install --global @libtmux/mcp@0.1.9
```

npm puts `libtmux-mcp` beside `tmux-workspace`. Put that directory on your MCP
client's `PATH`, or give the client the executable's absolute path.

## Select the same socket

Configure an MCP client to launch the following command with the shown
environment. The client owns the process's standard input and output for
JSON-RPC messages.

```console
$ LIBTMUX_TOOLSETS=inspect \
    LIBTMUX_SOCKET_PATH="$WORKSPACE_TMP/tmux.sock" \
    libtmux-mcp
```

In a client's configuration file, use absolute executable or script paths and
expand `WORKSPACE_TMP` to its actual value. Configuration files do not perform
shell variable expansion.

For a workspace loaded with `-L NAME`, set `LIBTMUX_SOCKET=NAME` instead of
`LIBTMUX_SOCKET_PATH`, which wins when both are set. If the CLI selected a
binary through `TMUX_BIN`, give that same path to MCP through
`LIBTMUX_TMUX_BIN`.

## Inspect and wait

1. Discover tools with `tools/list` and read the `tmux://capabilities` resource.
   Confirm that its resolved endpoint matches the loaded socket.
2. Call [list_sessions][mcp-source], then [list_windows][mcp-source] with
   `session: "workspace-guide"`, and [list_panes][mcp-source]. Retain the
   returned session, window and pane IDs.
3. Select one returned pane ID for capture or a bounded text wait. Use the
   argument names below; discover the full schema before adding options.

| Tool | Arguments |
| --- | --- |
| [capture_pane][mcp-source] | `"paneId"`, `"maxLines"` |
| [wait_for_text][mcp-source] | `"paneId"`, `"patterns"`, `"timeoutMs"` in milliseconds |

Set `"timeoutMs"` to `10000` for a ten-second wait. A pending wait permits other
inspection calls on the same connection. To check that behavior, start a wait
for text absent from the pane, then request [list_panes][mcp-source] before its
deadline. Client cancellation uses `notifications/cancelled` with the
outstanding request ID; the connection remains usable for inspection.

Capture omits trailing empty rows. Use [snapshot_pane][mcp-source] for
structured pane state and [capture_since][mcp-source] for incremental
observation; their budgets and cursor fields are described in the discovered
schemas.

If discovery does not show `workspace-guide`, compare the resolved socket in
capabilities with the CLI's `-S` path. A different socket selects a different
daemon even when session names match.

## Close the connection

Close the MCP connection's standard input to stop the server and release pending
work. This separately loaded workspace remains running. When you finish the
walkthrough, remove only its session on the same socket:

```console
$ tmux \
    -S "$WORKSPACE_TMP/tmux.sock" \
    kill-session \
    -t '=workspace-guide'
```

The configuration remains in the temporary directory until you remove it.

The release's documentation describes the [MCP server][mcp-source] and the
[workspace CLI][workspace-source]. [Connect an MCP client](../../../mcp/guides/)
covers socket and tool selection. Use the tool schema from the executable you
launch.

[workspace-source]: https://github.com/libtmux/libtmux-ts/blob/4739ae12ee6538429c0999ade354fe021e5594c8/packages/workspace-cli/README.md
[mcp-source]: https://github.com/libtmux/libtmux-ts/blob/4739ae12ee6538429c0999ade354fe021e5594c8/packages/mcp/README.md
