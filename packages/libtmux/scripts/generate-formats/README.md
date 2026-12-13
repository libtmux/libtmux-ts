# generate-formats

Generates `src/_generated/*.ts`, `src/field_types.ts`, the `Where` types in
`src/selection.ts` and the snapshot fields on `Session`, `Window`, `Pane` and
`Client`. Each scalar criterion uses the name of the matching handle property.
For example, `panePid` reads and filters `pane_pid`. Saved queries keep the
wire name `pane_pid`.

The field names, version floors and decoded types come from
`tests/fixtures/tmux-format-fields.json` and
`tests/fixtures/tmux-format-value-types.json`. The `ownScopeOnly` flag asks
for a field only in the listing for its own scope, which keeps tmux's packed
command within its argv budget.

```console
$ bun run generate
```

```console
$ bun run generate:check
```

`generate` writes the files and `generate:check` fails when they differ from
what the fixtures produce. `build` runs the check first. The command takes
exactly one of `--check` or `--write` and refuses anything else without writing.

The tests cover tokens, scopes, version floors, the generated `Where` types
and snapshot field declarations. Each fixture passes its source directory to
`generateFormats`. The public `field_types.ts` and the private `_generated/`
directory both belong there. The tests check that repeated runs produce the
same files and that invalid arguments and check mode leave files intact.

```console
$ bun test packages/libtmux/scripts/generate-formats
```

Run the `bun run` commands from `packages/libtmux` and the tests from the repository root.
