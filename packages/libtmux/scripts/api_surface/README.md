# api_surface

Reads public signatures, prose, and examples from source. The API reference
and both example gates use the same input. TypeDoc's bundled TypeScript
cannot parse the source.

`readApiSurface()` returns the members of `Server`, `Session`, `Window`, `Pane`,
`PaneSet`, `PaneTail`, `TextFilter`, `Program`, `ActivityJournal`, `Client`, and
`Selection`.
`TextFilter` is exported by `libtmux/pane-tail`.

For generated snapshot fields, the reader checks the inline example against
the format generator. The same property read runs in the example suite and
appears in the handle’s field table.

`readRootApiSurface()` reads the signatures of root functions, types, and
constants from the TypeScript syntax tree. It keeps overloads and omits
implementation bodies.

`requireSymbolExamples` and `requireRootExamples` enforce example coverage.
`generate-api-docs.ts` and the `doc-examples` checks share this module.

```console
$ bun run docs:api:check
```

The tests cover exported classes, required examples, and root overloads.

```console
$ bun test packages/libtmux/scripts/api_surface
```

Run the `bun run` commands from `packages/libtmux` and the tests from the repository root.
