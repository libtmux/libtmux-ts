# tmux isolation

CI starts each real-tmux gate with `TMUX` and `TMUX_PANE` pointing to a
private caller server. The check fails if the gate contacts that server,
removes its decoy session, or looks up a socket in the caller's
`TMUX_TMPDIR`.

```console
$ bun scripts/tmux_isolation/check-tmux-isolation.ts bun run test:docs
```

The wrapper stops the decoy and releases the sandbox after the command.
tmux's verbose log can include a client's environment and stays in the
private directory until cleanup. The tests exercise each failure with
a real client:

```console
$ bun test scripts/tmux_isolation
```
