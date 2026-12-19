<!-- libtmux-logo -->
<div align="center">
  <picture>
    <source srcset="https://raw.githubusercontent.com/libtmux/libtmux-ts/HEAD/packages/workspace/assets/logo.svg" type="image/svg+xml">
    <img src="https://raw.githubusercontent.com/libtmux/libtmux-ts/HEAD/packages/workspace/assets/logo.png" width="128" height="128" alt="libtmux for TypeScript workspace">
  </picture>
</div>
<!-- /libtmux-logo -->

<div align="center">

# @libtmux/workspace

**Describe a tmux session as data; apply it. Applying twice converges rather
than duplicating.**

[API reference](https://libtmux.org/en/ts/latest/workspace/reference/) •
[Guide](https://libtmux.org/en/ts/latest/workspace/internals/guides/) •
[npm](https://www.npmjs.com/package/@libtmux/workspace)

[![@libtmux/workspace](https://img.shields.io/npm/v/@libtmux/workspace?label=%40libtmux%2Fworkspace)](https://www.npmjs.com/package/@libtmux/workspace)
[![typescript](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml/badge.svg)](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml)
[![tmux](https://img.shields.io/badge/tmux-3.3a%E2%80%933.8a-1bb91f)](https://github.com/libtmux/libtmux-ts/actions/workflows/typescript.yml)
[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![libtmux.org](https://img.shields.io/badge/docs-libtmux.org-0b7285)](https://libtmux.org/en/ts/latest/workspace/)

</div>

Part of [libtmux for TypeScript](https://github.com/libtmux/libtmux-ts#readme). Built on
[`libtmux`](https://github.com/libtmux/libtmux-ts/tree/master/packages/libtmux).

> Releases are numbered `0.1.N`. The API is not settled: any release may change
> or remove exported identifiers. Pin an exact version, and read the
> [changelog](CHANGELOG.md) before you upgrade.

<!-- toc -->

- [Quick start](#quick-start)
- [Describe a session](#describe-a-session)
- [Apply it](#apply-it)
- [Remove what you no longer declare](#remove-what-you-no-longer-declare)
- [Ask before applying](#ask-before-applying)
- [Handle a failed apply](#handle-a-failed-apply)
- [Load a file from the shell](#load-a-file-from-the-shell)
- [Run the worked example](#run-the-worked-example)
- [What it leaves out](#what-it-leaves-out)
- [Support and status](#support-and-status)
- [See also](#see-also)
- [License](#license)

<!-- /toc -->

## Quick start

Install the package with `libtmux`, which supplies the [`Server`][ref-server]
you pass to every call:

With npm:

```console
$ npm install @libtmux/workspace libtmux
```

With pnpm:

```console
$ pnpm add @libtmux/workspace libtmux
```

With Yarn:

```console
$ yarn add @libtmux/workspace libtmux
```

With Bun:

```console
$ bun add @libtmux/workspace libtmux
```

Needs tmux 3.3a or newer, and Node 22 or newer or [Bun](https://bun.sh) 1.3.14
or newer.

Runs on Linux, including WSL. macOS is supported on a best-effort basis,
and CI coverage for it is highly limited.

This builds a session called `api` with two windows. `Server.withPrivate`
starts a private tmux server and stops it when the callback returns.

```ts
import { applyWorkspace } from "@libtmux/workspace";
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await applyWorkspace(server, {
    session_name: "api",
    windows: [
      { window_name: "editor", panes: ["vim", "git status"] },
      {
        window_name: "server",
        layout: "even-horizontal",
        panes: [{ shell_command: "bun dev", focus: true }, "bun test --watch"],
      },
    ],
  });
});
```

[`applyWorkspace`][wsref-applyworkspace] resolves to the
[`Session`][ref-session] it built or updated. To keep the session on your own
tmux server, pass `new Server()` to `applyWorkspace` outside the private scope.

Applying the same workspace to that server again reuses the session.

## Describe a session

A workspace is plain data in [tmuxp](https://tmuxp.git-pull.com/)'s shape, so
the field names are the ones people already know. This package reads these:

| Field                  | On                      | Effect                                                   |
| ---------------------- | ----------------------- | -------------------------------------------------------- |
| `session_name`         | workspace               | The session to build or converge                         |
| `windows`              | workspace               | Windows to build; omitting or `null` gives one blank one |
| `start_directory`      | workspace, window, pane | Working directory, inherited downward                    |
| `options`              | workspace, window       | String, finite number, or boolean tmux values            |
| `window_name`          | window                  | Renamed if it differs                                    |
| `layout`               | window                  | Applied once the pane count settles                      |
| `panes`                | window                  | A string is shorthand for `{ shell_command }`            |
| `shell_command`        | pane                    | One command or a list, sent in order                     |
| `shell_command_before` | window                  | Run in every pane of the window, before its own          |
| `focus`                | window, pane            | Selected last, so the final one wins                     |

- [`WorkspaceInput`][wsref-workspaceinput] is the type
  [`applyWorkspace`][wsref-applyworkspace] accepts.
  [`Workspace`][wsref-workspace] is the same data after validation.
- Omitting `windows`, setting `windows: null`, or listing a bare `null` window
  entry (YAML `-`) creates one blank window; explicit `windows: []` is
  rejected.
- `start_directory` resolves pane, then window, then workspace, as
  [`paneStartDirectory`][wsref-panestartdirectory] and
  [`windowStartDirectory`][wsref-windowstartdirectory] do.
- The first pane tmux creates with the session follows the same order
  ([`initialPaneStartDirectory`][wsref-initialpanestartdirectory]).

### [`parseWorkspace`][wsref-parseworkspace]: validate data you already have

The config is data, so it can come from a YAML file, an HTTP request, or a
literal. `parseWorkspace` validates one you already parsed and returns a
`Workspace`.

- An unknown key throws a `ZodError` instead of being dropped.
- A window without `panes` comes back with one empty pane.
- Import it, and [`parseWorkspaceYaml`][wsref-parseworkspaceyaml], from
  `@libtmux/workspace/config`.

### [`parseWorkspaceYaml`][wsref-parseworkspaceyaml]: read a YAML document

It parses a YAML or JSON document with Bun's YAML parser, then validates the
result. Under Node it throws and says so: parse the document yourself and pass
the object to `parseWorkspace`.

## Apply it

### [`applyWorkspace`][wsref-applyworkspace]: build or converge a session

It takes a [`Server`][ref-server], a workspace, and optional
[`ApplyWorkspaceOptions`][wsref-applyworkspaceoptions], and resolves to a
[`Session`][ref-session]. The quick start above is this call.

It creates the session when none has that name and converges the one that
exists. Two details make a second apply safe:

- **No stray leading window.** tmux gives every new session a window and every
  new window a pane, so the first of each is adopted, not created. Creating them
  anyway is the classic workspace-builder bug.
- **Position, not index.** `base-index` shifts tmux window indexes and a killed
  window leaves a gap, so a window is matched by ordinal. New windows go after
  the highest existing index and respect the session's `base-index`. An append
  fails if the highest existing index is already tmux's maximum.

### [`commands`][wsref-applyworkspaceoptions-commands]: choose which panes run commands

The [`CommandPolicy`][wsref-commandpolicy] decides when `shell_command` and
`shell_command_before` are sent. Each command goes to its declared pane, even
when `synchronize-panes` is enabled.

- `"create-only"`, the default, sends them only to panes this apply created.
- [`{ commands: "always" }`][wsref-applyworkspaceoptions-commands] sends them
  to every pane on every apply. Use it only for commands safe to repeat.
- Full contract: [command policy](docs/contracts.md#command-policy) and the
  [builder topic][topic-workspace-commands].

### [`WorkspaceOptionValue`][wsref-workspaceoptionvalue]: set tmux options

`options` takes string, finite number, or boolean values on the workspace and on
each window.

- Options named in the workspace are set on every apply.
- Removing an option from the file does not unset it: tmux does not record which
  current value the workspace owns.
- `@libtmux-workspace` is reserved for ownership bookkeeping and is rejected in
  workspace options. Option names are literal.
- Full contract: [option ownership](docs/contracts.md#option-ownership).

### [`Server.validateLayouts`][ref-server-validatelayouts]: layouts are checked first

`applyWorkspace` checks every window `layout` before it claims a session or
changes options, so a bad layout throws before tmux changes.

- Names accept unique abbreviations the running daemon supports. A classic
  layout needs a valid checksum.
- Classic and JSON layouts need a nonempty tree and enough pane cells. JSON
  layouts need tmux 3.8 or newer.
- A window that names no layout, or names the empty string, comes up tiled. A
  declared layout is applied last and has the final say.
- Full contract: [layout validation](docs/contracts.md#layout-validation).

## Remove what you no longer declare

An apply removes surplus windows and panes only from a session this package
created. Surplus is whatever the workspace no longer describes.

### [`prune`][wsref-applyworkspaceoptions-prune]: choose what an apply may remove

`prune` takes a [`PrunePolicy`][wsref-prunepolicy].

- `"owned"`, the default, removes surplus only from a session this package
  created.
- `"never"` removes nothing.

`"always"` authorizes this one plan or apply to remove surplus from a session
the workspace did not create:

```ts
import { applyWorkspace } from "@libtmux/workspace";

await applyWorkspace(
  server,
  { session_name: "api", windows: [{ panes: ["vim"] }] },
  { prune: "always" },
);
```

`"always"` does not claim the session or stamp persistent ownership. A later
apply using the default `"owned"` policy leaves new surplus alone.

### [`ownedByWorkspace`][wsref-ownedbyworkspace]: what counts as built by this package

- A name does not show ownership: `dev` in this file and `dev` you started by
  hand are the same name.
- A session this package creates is stamped with a tmux user option
  ([`claimSession`][wsref-claimsession]).
- Surplus is removed only from a stamped session. Against one it merely found,
  applying converges additively and leaves the rest alone.
- Full contract:
  [pruning and ownership](docs/contracts.md#pruning-and-ownership) and the
  [builder topic][topic-workspace-ownership].

### [`WorkspaceRetention`][wsref-workspaceretention]: what a prune keeps

Pruning follows tmux's sharing model.

- An independently linked surplus window is unlinked only from this session.
- A grouped session shares one window list, so its surplus windows are retained.
- Surplus panes are retained when their window has another placement, because
  killing a pane changes every placement.
- Full contract: [pruning and sharing](docs/contracts.md#pruning-and-sharing).

## Ask before applying

### [`planWorkspace`][wsref-planworkspace]: see what would be removed

It reads the server once and changes nothing. It answers the question a
converging tool cannot answer afterwards, and returns a
[`WorkspacePlan`][wsref-workspaceplan]:

```ts
import { planWorkspace } from "@libtmux/workspace";

const desired = { session_name: "api", windows: [{ panes: ["vim"] }] };
const plan = await planWorkspace(server, desired);
plan.owned; // false for a session this workspace did not create
plan.removesWindows; // ID-keyed kill or unlink actions
plan.removesPanes; // exact pane IDs, grouped by their window placement
plan.renamesWindows; // an array, so duplicate current names stay distinct
plan.retains; // surplus plus the policy or sharing reason
```

Removals are in [`removesWindows`][wsref-workspaceplan-removeswindows] and
[`removesPanes`][wsref-workspaceplan-removespanes], renames in
[`renamesWindows`][wsref-workspaceplan-renameswindows], and what stays and why
in [`retains`][wsref-workspaceplan-retains].

[`owned`][wsref-workspaceplan-owned] says whether this package created the
session.

What an apply would add is in
[`createsSession`][wsref-workspaceplan-createssession],
[`createsWindows`][wsref-workspaceplan-createswindows] and
[`createsPanes`][wsref-workspaceplan-createspanes].

- Entries are frozen data carrying tmux IDs, indexes, positions, and names.
- The plan covers session, window, and pane membership, not options, layouts,
  focus, or pane commands.
- It is advisory: acquire a fresh one after any delay or failed apply.
- Planning accepts [`prune`][wsref-planworkspaceoptions-prune]; command policy
  is apply-only.
- Full contract: [plan scope](docs/contracts.md#plan-scope) and the
  [builder topic][topic-workspace-plans].

## Handle a failed apply

### [`WorkspaceApplyError`][wsref-workspaceapplyerror]: when tmux refuses a step

If tmux rejects an operation after an apply has started,
[`applyWorkspace`][wsref-applyworkspace] throws it.

An invalid workspace throws `ZodError`. Invalid options passed as the third
argument to `applyWorkspace` throw `TypeError`. Both checks precede any change
to tmux. A window option that tmux rejects can fail later, during the apply.

- [`completed`][wsref-workspaceapplyerror-completed] is a frozen list of
  [milestones][wsref-workspaceapplymilestone]: the high-level work that
  finished.
- [`failed`][wsref-workspaceapplyerror-failed] names the
  [stage][wsref-workspaceapplystage] that stopped. When a pruning batch fails,
  `cause` contains a `TmuxBatchError`. Its `applied` count tells you how many
  commands tmux acknowledged and its `cause` describes the failure.
- [`requiresReplan`][wsref-workspaceapplyerror-requiresreplan] is always `true`:
  rediscover tmux structure before deciding what to do next.

Use `paneInputDelivery` to inspect startup inputs for each pane ID the apply
resolved. Each entry follows the declaration order for that placement, with
`shell_command_before` first.

This example removes a rejected window option and applies the workspace again.
It replays the one startup command only after checking that the first apply left
it unsent.

A line containing just `recovered` confirms that the shell ran the command.

```ts
import { WorkspaceApplyError, applyWorkspace } from "@libtmux/workspace";
import { Server } from "libtmux";

const input = "printf '\\nrecovered\\n'";
const window = { window_name: "main", panes: [input] };
const workspace = { session_name: "recover", windows: [window] };

await Server.withPrivate(
  async (server) => {
    try {
      await applyWorkspace(server, {
        ...workspace,
        windows: [{ ...window, options: { "not-a-real-option": "bad" } }],
      });
      throw new Error("expected the window option to fail");
    } catch (error) {
      if (!(error instanceof WorkspaceApplyError)) throw error;

      const session = await applyWorkspace(server, workspace);
      const pane = session.windows.one().panes.one();
      if (error.paneInputDelivery[pane.id]?.[0]?.inputs[0] !== "unsent")
        throw error;
      await applyWorkspace(server, workspace, { commands: "always" });

      const line = await pane.waitForText(/^recovered$/u, {
        timeoutMs: 10_000,
      });
      console.log(line);
    }
  },
  { environment: { ...process.env, SHELL: "/bin/sh", ENV: "/dev/null" } },
);
```

Inspect `indeterminate` inputs before considering a resend. An
`acknowledged` input only confirms the tmux invocation succeeded. Observe
the application separately to learn whether it ran.

- Full contract: [failed applies](docs/contracts.md#failed-applies) and the
  [builder topic][topic-workspace-plans].

### [`signal`][wsref-applyworkspaceoptions-signal]: abandon an apply

Pass `signal` in the options to cancel an apply, including during a window
rename, refresh, layout change, or focus selection. A cancelled apply may have
changed the session. Run `planWorkspace` again before retrying.

## Load a file from the shell

A YAML file loads without code through [`tmux-workspace`][cli-tmux-workspace],
the command in
[`@libtmux/workspace-cli`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace-cli).

### [`tmux-workspace load`][cli-load]: build a YAML file from the shell

Save this document as `workspace.yaml`:

```yaml
session_name: api
windows:
  - window_name: editor
    panes:
      - vim
      - git status
  - window_name: server
    layout: even-horizontal
    panes:
      - bun dev
      - bun test --watch
```

Load it detached on a server you control. If a server already uses the
socket name `workspace-demo`, the command connects to it.

```console
$ npx -y @libtmux/workspace-cli@0.1.9 load ./workspace.yaml \
    -L workspace-demo \
    -d
```

- The command compares a session that already exists against the document
  instead of converging it.
- Its [README](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace-cli#readme)
  lists what else differs.
- The command reads a wider document than this package. Its fields are
  [session][cli-config-session], [windows][cli-config-windows],
  [panes][cli-config-panes], [commands][cli-config-commands],
  [environment][cli-config-environment], [directories][cli-config-directories]
  and [layouts][cli-config-layouts].
- To go the other way, [`freeze`][cli-freeze] captures a running session as a
  document.
- Full contract: [library and CLI](docs/contracts.md#library-and-cli).

## Run the worked example

[`examples/workspace/workspace.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/workspace/workspace.ts)
builds a declared workspace with [`applyWorkspace`][wsref-applyworkspace] and
tears it down, treating "already gone" as an answer.

To run it from a checkout of the repository:

```console
$ bun test examples/workspace
```

## What it leaves out

- **Process supervision.** It converges tmux topology. It does not monitor or
  restart processes.
- **Unsetting options.** Removing an option from the file does not unset it,
  because tmux does not record which current value the workspace owns.
- **Locking.** Two [`applyWorkspace`][wsref-applyworkspace] calls racing on the
  same session name are not coordinated. Serialize calls that target the same
  name ([racing applies](docs/contracts.md#racing-applies)).
- **Rollback.** An apply is not a transaction. A failed one leaves what it
  already did.
- **CLI-only fields.** The schema is strict, so `environment`,
  `before_script`, `window_index`, `suppress_history`, `x-` keys and the CLI's
  other fields are rejected. A file written for the CLI is not necessarily one
  this accepts.
- **Pruning sessions it did not create.** Only `prune: "always"` does, for one
  call.

## Support and status

- **Runtime.** Node 22 or newer, or Bun 1.3.14 or newer.
  [`parseWorkspaceYaml`][wsref-parseworkspaceyaml] needs Bun's YAML parser.
- **tmux.** 3.3a or newer. JSON layouts need 3.8 or newer.
- **Dependencies.** `zod` at runtime. `libtmux` is a peer dependency pinned to
  the same release.
- **Releases.** Any `0.1.N` release may change or remove exports. Pin an exact
  version; the [changelog](CHANGELOG.md) marks each break.

## See also

- [Reference][wsref-index]: every exported identifier, one page each.
- [Guide][guide-workspace-internals]: use the workspace builder, step by step.
- [Builder topics][topic-workspace-builder]: ownership, commands, plans and
  failures.
- [`docs/contracts.md`](docs/contracts.md): the full contracts behind the rules
  above.
- [`CHANGELOG.md`](CHANGELOG.md): what each release changed.
- [Workspaces][concept-workspaces]: build one imperatively or declaratively.
- [`@libtmux/workspace-cli`](https://github.com/libtmux/libtmux-ts/tree/master/packages/workspace-cli):
  the [`tmux-workspace`][cli-tmux-workspace] command.
- [`libtmux`](https://github.com/libtmux/libtmux-ts/tree/master/packages/libtmux):
  the library this builds on.

## License

[MIT](LICENSE)

[cli-config-commands]: https://libtmux.org/en/ts/latest/workspace/configuration/commands/
[cli-config-directories]: https://libtmux.org/en/ts/latest/workspace/configuration/directories/
[cli-config-environment]: https://libtmux.org/en/ts/latest/workspace/configuration/environment/
[cli-config-layouts]: https://libtmux.org/en/ts/latest/workspace/configuration/layouts/
[cli-config-panes]: https://libtmux.org/en/ts/latest/workspace/configuration/panes/
[cli-config-session]: https://libtmux.org/en/ts/latest/workspace/configuration/session/
[cli-config-windows]: https://libtmux.org/en/ts/latest/workspace/configuration/windows/
[cli-freeze]: https://libtmux.org/en/ts/latest/workspace/cli/freeze/
[cli-load]: https://libtmux.org/en/ts/latest/workspace/cli/load/
[cli-tmux-workspace]: https://libtmux.org/en/ts/latest/workspace/cli/
[concept-workspaces]: https://libtmux.org/en/ts/latest/concepts/workspaces/
[guide-workspace-internals]: https://libtmux.org/en/ts/latest/workspace/internals/guides/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-validatelayouts]: https://libtmux.org/en/ts/latest/reference/server-server-validatelayouts/
[ref-session]: https://libtmux.org/en/ts/latest/reference/session-session/
[topic-workspace-builder]: https://libtmux.org/en/ts/latest/workspace/internals/topics/
[topic-workspace-commands]: https://libtmux.org/en/ts/latest/workspace/internals/topics/#commands-and-options
[topic-workspace-ownership]: https://libtmux.org/en/ts/latest/workspace/internals/topics/#ownership-and-shared-objects
[topic-workspace-plans]: https://libtmux.org/en/ts/latest/workspace/internals/topics/#plans-and-failures
[wsref-applyworkspace]: https://libtmux.org/en/ts/latest/workspace/reference/builder-applyworkspace/
[wsref-applyworkspaceoptions]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-applyworkspaceoptions/
[wsref-applyworkspaceoptions-commands]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-applyworkspaceoptions-commands/
[wsref-applyworkspaceoptions-prune]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-applyworkspaceoptions-prune/
[wsref-applyworkspaceoptions-signal]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-applyworkspaceoptions-signal/
[wsref-claimsession]: https://libtmux.org/en/ts/latest/workspace/reference/ownership-claimsession/
[wsref-commandpolicy]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-commandpolicy/
[wsref-index]: https://libtmux.org/en/ts/latest/workspace/reference/
[wsref-initialpanestartdirectory]: https://libtmux.org/en/ts/latest/workspace/reference/config-initialpanestartdirectory/
[wsref-ownedbyworkspace]: https://libtmux.org/en/ts/latest/workspace/reference/ownership-ownedbyworkspace/
[wsref-panestartdirectory]: https://libtmux.org/en/ts/latest/workspace/reference/config-panestartdirectory/
[wsref-parseworkspace]: https://libtmux.org/en/ts/latest/workspace/reference/config-parseworkspace/
[wsref-parseworkspaceyaml]: https://libtmux.org/en/ts/latest/workspace/reference/config-parseworkspaceyaml/
[wsref-planworkspace]: https://libtmux.org/en/ts/latest/workspace/reference/builder-planworkspace/
[wsref-planworkspaceoptions-prune]: https://libtmux.org/en/ts/latest/workspace/reference/operation_options-planworkspaceoptions-prune/
[wsref-prunepolicy]: https://libtmux.org/en/ts/latest/workspace/reference/ownership-prunepolicy/
[wsref-windowstartdirectory]: https://libtmux.org/en/ts/latest/workspace/reference/config-windowstartdirectory/
[wsref-workspace]: https://libtmux.org/en/ts/latest/workspace/reference/config-workspace/
[wsref-workspaceapplyerror]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplyerror/
[wsref-workspaceapplyerror-completed]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplyerror-completed/
[wsref-workspaceapplyerror-failed]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplyerror-failed/
[wsref-workspaceapplyerror-requiresreplan]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplyerror-requiresreplan/
[wsref-workspaceapplymilestone]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplymilestone/
[wsref-workspaceapplystage]: https://libtmux.org/en/ts/latest/workspace/reference/builder-workspaceapplystage/
[wsref-workspaceinput]: https://libtmux.org/en/ts/latest/workspace/reference/config-workspaceinput/
[wsref-workspaceoptionvalue]: https://libtmux.org/en/ts/latest/workspace/reference/config-workspaceoptionvalue/
[wsref-workspaceplan]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan/
[wsref-workspaceplan-createspanes]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-createspanes/
[wsref-workspaceplan-createssession]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-createssession/
[wsref-workspaceplan-createswindows]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-createswindows/
[wsref-workspaceplan-owned]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-owned/
[wsref-workspaceplan-removespanes]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-removespanes/
[wsref-workspaceplan-removeswindows]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-removeswindows/
[wsref-workspaceplan-renameswindows]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-renameswindows/
[wsref-workspaceplan-retains]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceplan-retains/
[wsref-workspaceretention]: https://libtmux.org/en/ts/latest/workspace/reference/planning-workspaceretention/
