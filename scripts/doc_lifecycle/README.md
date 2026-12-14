# doc_lifecycle

Rejects shell lifecycle prerequisites (`mktemp`, cleanup `trap`, `unset TMUX`,
and manual `tmux new-session`, `tmux start-server`, or `tmux kill-server` setup
or teardown) in shell and console code blocks of public READMEs so every
documented example stays self-contained behind native TypeScript lifecycle
APIs.

`check-doc-claims.ts` calls `shellPrerequisiteFailures` across every
`README.md` in CI as:

```console
$ bun run docs:claims
```

Run its unit tests with:

```console
$ bun test scripts/doc_lifecycle
```
