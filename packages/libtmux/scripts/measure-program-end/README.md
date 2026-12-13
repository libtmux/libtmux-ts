# Check the last lines of a program

Run this benchmark after changing the program wrapper or testing a new tmux
release. From the repository root, supply the number of runs per probe, the
number of rounds and one or more tmux executables. Each must support program
runs (tmux 3.8 or later).

```console
$ bun packages/libtmux/scripts/measure-program-end/measure-program-end.ts \
    100 1 tmux
```

Each round starts three probes in parallel for each of three cases. They run
`seq 1 3000` directly, with the end mark alone, then with the shipped wrapper.
A case with 100 runs per probe therefore reports 300 captures per round. Each
probe has a private socket and an 80×24 pane.

A complete capture contains every line in order. The mark is counted
separately. A mark on an incomplete capture warrants investigation. A failed
tmux command, a missing status or a nonzero exit from `seq` stops the
measurement. Discard an interrupted run.

Record the tmux revision, host and timings with the results. A clean sample
cannot establish that the delay is safe to remove. See the
[program contract](../../docs/contracts.md#the-end-race).

The tests use a failing client and sample captures. They start no tmux server.
From the repository root, run

```console
$ bun test packages/libtmux/scripts/measure-program-end
```
