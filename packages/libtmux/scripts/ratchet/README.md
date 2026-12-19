# ratchet

Holds counts the library should have fewer of to a recorded ceiling:
root exports, subpath exports, methods on `Server` and `Pane`, `@deprecated`
tags, README lines, doc comments past ten lines of prose, doc summaries past
120 characters, and `//` comments past two lines. `check-ratchet.ts` is the
command; `ratchet.ts` counts and holds the rule, which takes its numbers as
arguments so a test can call it.

The `static` job of `.github/workflows/typescript.yml` runs it:

```console
$ bun run ratchet
```

A count over its ceiling fails. So does a count under it, until the ceiling
is lowered, so room a change frees is not spent by the next one unnoticed:

```console
$ bun run ratchet --write
```

`--write` only lowers. Raising a ceiling is an edit to `baseline.json`, and
the diff says which count grew and by how much.

A count that must stay at zero belongs in a test, not here.

Its tests cover the rule, each counter, and the command run as a process
against a copy of the baseline:

```console
$ bun test packages/libtmux/scripts/ratchet
```

Run the `bun run` commands from `packages/libtmux` and the tests from the
repository root.
