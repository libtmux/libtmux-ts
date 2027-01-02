# Options, hooks, environments, and tmux versions

Configure options, hooks, and environments, and check tmux version requirements.

Back to the [libtmux README](../README.md).

<!-- toc -->

- [Options and hooks](#options-and-hooks)
  - [`Session.setOption`: read and write options and hooks](#sessionsetoption-read-and-write-options-and-hooks)
- [Environments](#environments)
  - [`Session.setEnvironment`: seed a variable for every pane](#sessionsetenvironment-seed-a-variable-for-every-pane)
- [Run inside tmux](#run-inside-tmux)
  - [`Session.fromEnv`: find the session you are in](#sessionfromenv-find-the-session-you-are-in)
- [tmux versions](#tmux-versions)
  - [Named features with `Server.capabilities`](#named-features-with-servercapabilities)
  - [Native capabilities with `tmuxCatalogue`](#native-capabilities-with-tmuxcatalogue)
  - [`VersionTooLowError`: tmux older than 3.3a is refused](#versiontoolowerror-tmux-older-than-33a-is-refused)
  - [Features above the floor](#features-above-the-floor)

<!-- /toc -->

## Options and hooks

### [`Session.setOption`][ref-session-setoption]: read and write options and hooks

[`Server.setHook`][ref-server-sethook] accepts built-in names and user hooks
beginning with `@`. `hookNames("session", await server.version())` lists the
native hooks available on that daemon for a session handle.

Use `"pane"` or `"window"` for those handles and `"server"` for global hooks.
Appending to a built-in hook adds a command.

Appending to an `@` user hook concatenates its text. tmux 3.8 lists string keys
such as `[-1]` after numeric indices. See the
[options and hooks topic][topic-options-and-hooks] for scope and inheritance.

```ts
import { hookNames, Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const window = session.windows.one();
  const pane = session.panes.one();
  await server.setBuffer("captured", "captured text");

  // Pane history and stream buffering use separate limits,
  // so output larger than either is gone before anything asks. tmux can send it
  // somewhere durable instead, and write a buffer out without reading it back.
  await pane.pipeTo("cat >> /tmp/build.log");
  await pane.pipeTo();
  await server.saveBuffer("captured", "/tmp/captured.txt");

  await session.setOption("status-left", "[work] ");
  (await session.showOptions()).get("status-left");
  await session.unsetOption("status-left");

  // A handle reports its own view. A session that has set nothing reports
  // nothing, while the defaults governing it are tmux's global tables.
  (await server.showGlobalOptions("session")).get("history-limit");
  await server.setGlobalOption("window", "remain-on-exit", "on");
  await server.unsetGlobalOption("window", "remain-on-exit");

  // Or ask what governs one object, own and inherited resolved together.
  (await session.showResolvedOptions()).get("history-limit");
  (await window.showResolvedOptions()).get("main-pane-width");
  (await pane.showResolvedOptions()).get("allow-rename");
  (await server.showResolvedOptions()).get("message-limit");

  const knownPaneHooks = hookNames("pane", await server.version());
  knownPaneHooks.includes("pane-title-changed");

  // A hook holds a list of commands; a write replaces it unless it appends.
  await server.setHook("after-new-window", "display-message created");
  await server.setHook("after-new-window", "display-message again", {
    append: true,
  });
  await server.showHooks();
  await server.unsetHook("after-new-window");
});
```

- Typed option and hook methods treat names as literal data, including `#`. Use
  [`cmd`][ref-server-cmd] when you deliberately want tmux to expand a computed
  name.
- Window and pane scopes report only what was set on them, never inherited
  values.
- [`OptionScope`][ref-optionscope] supplies the lowercase scope values when a
  named constant is clearer than a string literal.

## Environments

### [`Session.setEnvironment`][ref-session-setenvironment]: seed a variable for every pane

A session's environment is what tmux hands to the processes it starts.
[`Server`][ref-server]
carries the global environment and [`Session`][ref-session] its own:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });

  await session.setEnvironment("DATABASE_URL", "postgres://localhost/dev");
  await session.getEnvironment("DATABASE_URL");
  await session.showEnvironment();
  await session.unsetEnvironment("DATABASE_URL");
  await session.removeEnvironment("SSH_AUTH_SOCK");
  await server.setEnvironment("EDITOR", "vim");
});
```

A variable is in one of three states, which is why the value type is
[`EnvironmentValue`][ref-environmentvalue] — `string | null` — and lookups can
also answer `undefined`:

| State                                   | [`getEnvironment`][ref-session-getenvironment] | In [`showEnvironment`][ref-session-showenvironment] |
| --------------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| Set to a value                          | the value                                      | present                                             |
| Marked for removal from child processes | `null`                                         | present                                             |
| Not carried at all                      | `undefined`                                    | absent                                              |

- [`removeEnvironment`][ref-session-removeenvironment] is the middle row and
  [`unsetEnvironment`][ref-session-unsetenvironment] is the last. The
  first leaves an entry saying "unset this before spawning", which keeps a
  stale `SSH_AUTH_SOCK` out of a new pane.
- Removal marks are routine: tmux's own `update-environment` puts several in
  every session.
- [`SetEnvironmentOptions`][ref-setenvironmentoptions] covers tmux's `-F` and
  `-h` as `expandFormat` and `hidden`, and
  [`EnvironmentScope`][ref-environmentscope] names the two scopes.
  [More][topic-environment].

## Run inside tmux

### [`Session.fromEnv`][ref-session-fromenv]: find the session you are in

```ts
import { Session } from "libtmux";

const session = await Session.fromEnv();
```

The pane is authoritative: `$TMUX` carries a session id that goes stale when a
pane moves, so the session is resolved through `$TMUX_PANE`.

## tmux versions

- tmux 3.3a and newer. The format registry withholds newer fields from an older
  server, so each version is asked only for the fields it has. On builds before
  3.6 linked with `libutempter`, a retained pane can report an empty exit
  status until tmux processes another child exit.
- Release candidates are not supported:
  [why](https://libtmux.org/tmux/guides/tmux-support/#release-candidates).

### Named features with [`Server.capabilities`](api.md#servercapabilities)

Read the same feature decisions the library uses before sending commands. Each
call verifies the connected daemon's identity and refreshes its cached version
after a restart.

The immutable report names the minimum release, availability and reason for each
feature:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const report = await server.capabilities();

  await server.setBuffer("scratch", "text");
  if (report.features["buffer-delete-named"].supported) {
    await server.deleteBuffer("scratch");
  } else {
    console.log(report.features["buffer-delete-named"].reason);
  }
});
```

`report.workarounds` lists version-specific defects and whether each workaround
applies. A report describes one observation; later operations check their own
requirements.

`snapshot.capabilities` gives the same report for the daemon that answered that
snapshot, without another query.

Use `report.catalogue` for native command, option and hook names. Each option
lists its scopes, value type and applicable choices. The catalogue names the
supported release it describes.

The live call uses ordinary observation commands. Configured command aliases
and hooks retain their native effects; use a trusted daemon configuration.

### Native capabilities with [`tmuxCatalogue`](api.md#tmuxcatalogue)

```ts
import { capabilityManifest, tmuxCatalogue } from "libtmux/capabilities";
import type { TmuxOptionName } from "libtmux/capabilities";

const option: TmuxOptionName<"window"> = "tiled-layout-max-columns";
const release = tmuxCatalogue("3.8");
release.options[option]?.since; // "3.6"
capabilityManifest().floor.minimum; // "3.3a"
```

Names present at the support floor use `3.3a` as their earliest recorded
release. The option methods suggest names by scope and accept dynamic and
caller-defined `@` names. Option maps carry the text tmux returned.

[`Server.version`][ref-server-version] returns parsed
`{ major, minor, suffix, raw }` fields.

[`versionAtLeast`][ref-server-versionatleast] compares that version with a
release you supply. Both reuse the version cached for the observed daemon epoch.

Before the first session exists, call
[`Server.probeVersion`][ref-server-probeversion]. It checks the socket on each
call.

The result pairs `version` with its `source`, `"daemon"` for a live server or
`"executable"` for the tmux that would start one. The probe leaves an empty
socket alone.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const before = await server.probeVersion();
  console.log(before.source, before.version.raw); // executable and its version
  await server.newSession({ name: "work" });
  const after = await server.probeVersion();
  console.log(after.source, after.version.raw); // daemon and its version
});
```

- `raw` is tmux's own string, so a development form such as `next-3.8` survives
  the parsed fields.
- Versions rank `next-X.Y` below `X.Y-rc`, below `X.Y`, below `X.Ya`, so a
  development build has not yet reached the release it names.
- A form tmux does not print is refused.
  [More](contracts.md#tmux-versions).

### [`VersionTooLowError`][ref-versiontoolowerror]: tmux older than 3.3a is refused

libtmux checks the running daemon or, before the first session, the executable
that would start it. A release older than tmux 3.3a or an unrecognized version
such as bare `master` raises `VersionTooLowError`.

A `delivery` of `not_started` means the requested command never ran. The version
check itself can reach tmux.

Start the server with a supported tmux executable. If the daemon is already
running an older release, upgrading the client alone leaves that daemon in
place.

Connect to a supported server or restart the old one after saving your work.

```ts
import { VersionTooLowError } from "libtmux";

try {
  await server.newSession({ name: "work" });
} catch (error) {
  if (error instanceof VersionTooLowError) {
    error.serverVersion; // the reported version, such as "3.2a"
    error.since; // "3.3a"
    error.remedy; // how to start or restart the server
    error.reason; // the refusal without the remedy
  }
}
```

`MINIMUM_TMUX` is that floor, and
[`assertSupportedTmux`][ref-assertsupportedtmux] applies the same ranking to a
version string you already hold.

Pass the version alone, without the executable name.

```ts
import { assertSupportedTmux, MINIMUM_TMUX } from "libtmux";

MINIMUM_TMUX; // "3.3a"
// Throws VersionTooLowError below the supported floor.
assertSupportedTmux("3.4");
```

### Features above the floor

Ordinary operations need tmux 3.3a on the running daemon. When a feature needs a
newer daemon, catch `VersionTooLowError` to read the required and running
versions.

When a particular release mishandles the supplied arguments, the guard throws
`TmuxTransportError` with `kind: "protocol"`.

Both refusals carry `delivery: "not_started"` because the guard stops the
requested command before dispatch.

| Feature                                                                                                   | Available on                       | Refusal                                                      |
| --------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------ |
| [`run`][ref-server-run], [`spawn`][ref-server-spawn], MCP `run_program` (`program-owned`, `program-argv`) | 3.8 and newer                      | `VersionTooLowError` before creating a session               |
| [`waitForExit`][ref-pane-waitforexit], MCP `wait_for_exit` (`pane-exit-event`)                            | 3.8 and newer                      | `VersionTooLowError` before arming a waiter                  |
| [`waitForCommand`][ref-pane-waitforcommand] (`native-events`)                                             | 3.8 and newer                      | `VersionTooLowError` before arming a waiter                  |
| `watch`, `connect`, `withConnection`, the MCP server's live streams                                       | 3.7 and newer                      | `VersionTooLowError` before attaching a client               |
| `deleteBuffer`, buffer rename, MCP `paste_text`                                                           | 3.4 and newer                      | `VersionTooLowError` before changing a buffer                |
| [`runShell`][ref-server-runshell] returning output                                                        | 3.5 and newer                      | `VersionTooLowError`; `cmd("run-shell", …)` can still run it |
| `refresh-client -l` as literal argv ([tmux change][tmux-3-6a-changes])                                    | 3.6a and newer                     | `VersionTooLowError` before querying the terminal            |
| `select-layout` with a layout other than a preset or checksummed layout                                   | 3.4 and newer                      | `TmuxTransportError`                                         |
| `break-pane` without `-n`, or with `-n` and no `-P`; names containing `:` or `.` passed as literal argv   | Every supported release except 3.7 | `TmuxTransportError`                                         |
| `split-window -p` as literal argv                                                                         | Every supported release except 3.4 | `TmuxTransportError`; use `-l N%` on 3.4                     |

The guard reads each command's own argv. A command carried inside a string tmux
parses itself, such as an `if-shell` body, a hook or a key binding, is sent as
written. More: [which commands are refused, and where](contracts.md#refused-commands).

[ref-assertsupportedtmux]: https://libtmux.org/ts/reference/common-assertsupportedtmux/
[ref-environmentscope]: https://libtmux.org/ts/reference/types-environmentscope/
[ref-environmentvalue]: https://libtmux.org/ts/reference/types-environmentvalue/
[ref-optionscope]: https://libtmux.org/ts/reference/constants-optionscope/
[ref-pane-waitforcommand]: https://libtmux.org/ts/reference/pane-pane-waitforcommand/
[ref-pane-waitforexit]: https://libtmux.org/ts/reference/pane-pane-waitforexit/
[ref-server]: https://libtmux.org/ts/reference/server-server/
[ref-server-cmd]: https://libtmux.org/ts/reference/server-server-cmd/
[ref-server-probeversion]: https://libtmux.org/ts/reference/server-server-probeversion/
[ref-server-run]: https://libtmux.org/ts/reference/server-server-run/
[ref-server-runshell]: https://libtmux.org/ts/reference/server-server-runshell/
[ref-server-sethook]: https://libtmux.org/ts/reference/server-server-sethook/
[ref-server-spawn]: https://libtmux.org/ts/reference/server-server-spawn/
[ref-server-version]: https://libtmux.org/ts/reference/server-server-version/
[ref-server-versionatleast]: https://libtmux.org/ts/reference/server-server-versionatleast/
[ref-session]: https://libtmux.org/ts/reference/session-session/
[ref-session-fromenv]: https://libtmux.org/ts/reference/session-session-fromenv/
[ref-session-getenvironment]: https://libtmux.org/ts/reference/session-session-getenvironment/
[ref-session-removeenvironment]: https://libtmux.org/ts/reference/session-session-removeenvironment/
[ref-session-setenvironment]: https://libtmux.org/ts/reference/session-session-setenvironment/
[ref-session-setoption]: https://libtmux.org/ts/reference/session-session-setoption/
[ref-session-showenvironment]: https://libtmux.org/ts/reference/session-session-showenvironment/
[ref-session-unsetenvironment]: https://libtmux.org/ts/reference/session-session-unsetenvironment/
[ref-setenvironmentoptions]: https://libtmux.org/ts/reference/types-setenvironmentoptions/
[ref-versiontoolowerror]: https://libtmux.org/ts/reference/errors-versiontoolowerror/
[tmux-3-6a-changes]: https://github.com/tmux/tmux/blob/3.6a/CHANGES#L21
[topic-environment]: https://libtmux.org/ts/topics/environment/
[topic-options-and-hooks]: https://libtmux.org/ts/topics/options-and-hooks/
