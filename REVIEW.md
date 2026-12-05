# Code and architecture review (`libtmux/libtmux-ts`)

Posture: `experimental` (pre-1.0 TypeScript workspace for Bun and Node 22 over
tmux; align observable semantics, target resolution, capability contracts, and
error taxonomy with the libtmux ports documented at
[libtmux.org](https://libtmux.org) while expressing APIs in native TypeScript
idioms).

[Posture](https://github.com/libtmux/.github/blob/HEAD/CONTRIBUTING.md#posture)
defines `experimental`, `stable` and `private`.

Review the complete change against `<base>`, including untracked files. Report
all findings in one pass without editing files. Follow
[writing rules](.github/WRITING.md), [MCP rules](packages/mcp/AGENTS.md), and
the organization
[AI policy](https://github.com/libtmux/.github/blob/HEAD/AI_POLICY.md).

## 1. Layer ownership

| Layer                     | Packages and paths                                                                               | Owns                                                                                                                                                                                                | Must not own                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core domain and engines   | `packages/libtmux` (`libtmux`)                                                                   | `Server`, `Session`, `Window`, `Pane`, `Client`, snapshots, typed selections, subprocess and `-C` control-mode engines, `Uint8Array` byte framing, and generated `docs/api.md` / `docs/criteria.md` | Runtime `dependencies`, YAML workspace schemas, MCP tool definitions, Node-only `Buffer` leaks on `Uint8Array` contracts, or fixed `setTimeout` polling |
| MCP server                | `packages/mcp` (`@libtmux/mcp`)                                                                  | Detached-safe MCP tools/resources, session-scoped `LiveHub` control watches, `AbortSignal` propagation, and `structuredContent`-free error replies                                                  | Raw `tmux` subprocess workarounds for missing `libtmux` APIs, `refresh-client -C` pane resizing, or modal interactive client UIs                        |
| Workspace builder and CLI | `packages/workspace` (`@libtmux/workspace`), `packages/workspace-cli` (`@libtmux/workspace-cli`) | Declarative YAML session building, CLI flag/completion handling, and optional `tmuxp` extension handoff                                                                                             | Duplicated `libtmux` target/format parsing or direct shell `tmux` mutations                                                                             |
| Examples and repo gates   | `examples`, `examples/*`, `scripts/`                                                             | Runnable cross-package example programs, `ltx-sandbox-…` / `ltx…` namespace checks, doc link/claim gates, and release coordination                                                                  | Touching ambient `TMUX` servers, `/tmp/libtmux-*` paths owned by sibling ports, or leaking tmux daemons                                                 |

### Changing the map

Do not `BLOCK` against `<base>:REVIEW.md`'s prior owner row when a pull request
migrates an invariant cleanly to a single owner, updates callers, generated
docs (`docs:api`, `docs:criteria`), tests, and `REVIEW.md` in the same diff,
and states the old and new owner in the pull request description. Weigh any
boundary-adapter or ownership-transfer counter-case before blocking on
placement.

### Rejected here

- **Reaching past a layer in callers or fixtures**: extend `packages/libtmux`
  when `@libtmux/mcp`, `@libtmux/workspace`, `@libtmux/workspace-cli`, or their
  test fixtures need a tmux capability, and check Bun and Node 22 behavior
  together.
- **Type, lint, or runtime-boundary shortcuts**: keep `strict: true`,
  `isolatedDeclarations: true`, `exactOptionalPropertyTypes: true`, and
  `noUncheckedIndexedAccess: true` intact. Reject `@ts-ignore`, bare
  `@ts-expect-error` outside negative type tests, `oxlint-disable` /
  `eslint-disable`, `as any`, unverified `as unknown as T` casts, empty
  `catch {}` blocks, or `x is T` predicates without runtime checks.
- **Control-mode and subprocess lifecycle hazards**: check split-frame and
  UTF-8 holdback reads, octal escape decoding, `%begin`/`%end`/`%error`
  pairing, child process cleanup, and `AbortSignal` cancellation. Reject fixed
  `setTimeout` sleeps when format queries, pane waits, or `%end` notifications
  provide deterministic readiness.
- **Sandbox bypasses or capability-claim drift**: live tmux tests must run
  inside an `ltx-sandbox-…` directory (`tmux -L <socket> -f /dev/null`,
  `assertOwnedSocketPath`) and pass `test:namespace`. `README.md`, package
  READMEs, and `capabilities.json` may claim only implemented, tested features.
- **Silent partial multi-step failure**: when a batch, workspace build, or
  framed MCP command spans multiple side effects, verify what state persisted if
  step `N` fails and what error reaches callers before retry.

## 2. Regression baseline and decision

1. For bug fixes and behavioral changes, reproduce the failure on `<base>`
   against a real isolated tmux server rather than `vi.mock` / mocked owners.
   When a follow-up commit fixes a defect introduced earlier in the same open
   pull request that did not exist on `<base>`, cite `<pre_fix_head>` and prove
   the regression test fails there.
2. Verify that restoring modified non-test `.ts` files and removing newly added
   production `.ts` files makes the new test fail for the expected reason, then
   restore production files and pass `format:check`, `lint`, `typecheck`, Bun
   and Node 22 tests, and `docs:links` / `docs:claims`. Track any temporary
   upstream workaround in `.github/workarounds.toml` when introduced.
3. Emit `BLOCK` or `NO FINDINGS` (plus optional non-blocking `NOTE` items).
   Every `BLOCK` must cite the file and broken rule or failing input, and state
   a concrete test, command, or code observation that would prove the finding
   wrong.

## 3. Verdict

These rules decide which findings block.

- **Base run**: A finding that code misbehaves shows its check run on `<base>`
  and on the change, with one line of output from each.
- **Existing and separate**: Behavior `<base>` already has does not block.
  Report it as a `NOTE`, unless the change adds a promise the behavior breaks;
  then the broken promise is the finding.
- **Unverified**: A gate nobody ran is unverified. Name the command that would
  run it. It holds the merge until someone runs it, and it does not make the
  verdict `BLOCK`.
- **Behavior defects**: A behavior defect blocks when a caller can reach it in
  a supported environment, or when it breaks a promise in the pull request
  description, a docstring, help text or the changelog. Otherwise it is a
  `NOTE`.
- **Checks and claims**: A weakened check, a rule written in a second place and
  a behavior claimed as tested with no test that bites block whether or not a
  caller reaches them.
