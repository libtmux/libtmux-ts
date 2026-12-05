# Capture

Move text through a tmux buffer, and read what a pane is showing.

Reach for this when the job is getting text _out_ of tmux or _into_ it —
collecting a pane's output, or handing a block of text to a pane without typing
it key by key.

Part of [libtmux for TypeScript](../../README.md).

## Run it

```console
$ bun install
```

```console
$ bun test examples/capture
```

Reading a pane needs tmux 3.3a. The named-buffer round trip needs tmux 3.4
to delete the buffer by name. The inventory screen comparison needs tmux 3.8.
The test command runs the examples supported by the installed tmux.

## What it shows

A named buffer is tmux's own clipboard. Anything in it can be pasted into any
pane on that server — by this process or by a person at the keyboard — without
the text passing through your program a second time.

The check on empty text is the part worth copying. tmux stores no buffer for
an empty string and reports success anyway, so a buffer whose content is
computed can be absent while the call that made it looked fine. What fails is
the next call to read it, which points at the wrong line.

`capture` reads a pane without asking it to print anything. `start: -100`
starts a hundred lines above the top of the visible screen, or at the beginning
of retained history if fewer lines remain.
A pane that has printed nothing answers with nothing rather than with blanks.

## Check a full-screen app against a golden

[`golden.ts`](golden.ts) starts a small inventory app on a private server,
presses a key to change the selection, and resizes its window. It compares
the rendered pane with the expected rows after each change.

```console
$ bun examples/capture/golden.ts
```

This recipe uses `Server.spawn` and needs tmux 3.8 or newer. It prints
`inventory screens match` on success. Run the wrong-golden control to see
a mismatch:

```console
$ bun examples/capture/golden.ts --wrong
```

The control exits with an error at row 3, column 6, where it expected
`no stock` and saw `in stock`. Columns count Unicode code points starting
at one. The wide character `茶` occupies two terminal cells.

`Window.resize` can return before the app redraws. The recipe polls
`Pane.capture` with one deadline per comparison. A line search for
`Inventory` would succeed on every frame, even with the wrong stock value.
Capture reads the visible screen text and drops trailing blank rows.
Use `Program.stream` for a transcript with terminal escape sequences or
a control subscription for live pane output.

On tmux 3.8 or newer, `readPaneHistory` uses `pane.captureRows` to read
physical rows. It converts recorded history-entry times to UTC and skips
rows with no recorded time. The timestamp reflects when tmux moved the row to
scrollback. The program may have written the row earlier, and the capture may
happen much later.

`waitForScreenMarker` uses `pane.watchScreen` to follow the visible grid
until it contains the requested line. The stream ends when the example
returns or its deadline expires.

## Where to go next

[`../agent/`](../agent/README.md) waits for a pane to print something before
reading it; [`../watch/`](../watch/README.md) follows a pane as it prints.
