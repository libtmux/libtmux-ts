# MCP agent

Drive tmux through the Model Context Protocol, from an in-process client.

Reach for this when the thing driving tmux is a model rather than your own
code, and you want to see what the MCP server actually exposes to it.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/mcp-agent
```

Needs tmux 3.3a or newer; the program and exit helpers need 3.8.

## What it shows

The same act-then-wait shape as [`../agent/`](../agent/README.md), expressed as
tool calls. `run_shell_command` frames a command so its own echo cannot be
mistaken for its output, and reports the exit status — which is the difference
between "the text appeared" and "the command succeeded".

The example selects the `inspect` and `execute` toolsets because it creates
topology, types commands, and waits for output.

Its exported helpers cover the full workflow: create a multi-window workspace,
run a framed command, wait for output produced elsewhere, and continue reading
from an opaque cursor without recapturing the screen.

`followProgram` starts a program longer than one wait and reads it to its end
through `read_program`'s cursor, stopping it however the read ends.
`runWithInput` hands `run_program` a stdin, and `waitForExit` waits for a
program somebody else started.

The client and server share memory. `callTool` throws the tool name and the
server's explanation when a call fails. A timed-out wait or a command that
exits with status 3 still returns a result. Check `outcome` and `exitStatus`.

## Where to go next

[`../agent/`](../agent/README.md) does the same work through the library
directly, which is what the MCP server is built on.

## Score a tournament over stdio

Live watches require tmux 3.7 or newer. From the repository root, run the
example after installing the workspace.

```console
$ bun examples/mcp-agent/tournament.ts
```

To play outside the checkout, copy [tournament.ts](tournament.ts) into a Bun
project with `libtmux`, `@libtmux/mcp` and `@modelcontextprotocol/sdk`
installed.

```console
$ bun tournament.ts
Owls 2–0 Bears
Foxes 0–0 Bears
Foxes 0–1 Owls
Standings
1. Owls  6 pts
2. Foxes  1 pts
3. Bears  1 pts
Ordered read batches: 3
Final round moved to archive. The old cursor expired and a fresh watch saw the goal.
```

The tournament launches the MCP server as a subprocess over stdio. Each round
gets a window, with a board in each match's pane. The referee sends literal
`home` and `away` events, then reads the scores from the rendered boards through
`snapshot_pane` in ordered batches. Add `--eight` to play 28 matches and read
them in batches of 16 and 12.

Standings use the final rendered score from each match. A win earns three
points and a draw earns one. Goal difference, then goals scored, break ties.
Teams still tied retain their roster order.

Moving the final round to the archive session preserves the pane ID. The old
`capture_since` cursor expires because live watches are scoped to the session.
The client opens a fresh watch and uses its cursor with `wait_for_text` to see
the next score.

The subprocess enables `execute` for topology and referee input, `inspect`
for reads and watches, and `manage` for moving the round. It uses a temporary
socket and a tmux configuration with a plain POSIX shell. The script closes
the MCP client and removes the private tmux server and socket on exit.
