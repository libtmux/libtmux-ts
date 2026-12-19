# Queries and snapshots

Read the server once into an immutable snapshot and query it with declarative
criteria.

Back to the [libtmux README](../README.md).

<!-- toc -->

- [Read what tmux holds](#read-what-tmux-holds)
  - [`Server.snapshot`: read the whole server once](#serversnapshot-read-the-whole-server-once)
  - [`ServerSnapshot`: it never changes](#serversnapshot-it-never-changes)
  - [`Server.sessions` and its siblings: one snapshot each](#serversessions-and-its-siblings-one-snapshot-each)
  - [`Window.refreshed`: read one handle at a later instant](#windowrefreshed-read-one-handle-at-a-later-instant)
- [Find sessions, windows, and panes](#find-sessions-windows-and-panes)
  - [`Selection.where` and `Selection.filter`: criteria or a predicate](#selectionwhere-and-selectionfilter-criteria-or-a-predicate)
  - [Operators: strings, AND/OR/NOT, regular expressions and relations](#operators-strings-andornot-regular-expressions-and-relations)
  - [`ClientWhere`: clients are queryable too](#clientwhere-clients-are-queryable-too)
  - [`Selection`: immutable, ordered, iterable](#selection-immutable-ordered-iterable)
  - [Relations are properties](#relations-are-properties)
  - [Handles read in TypeScript names](#handles-read-in-typescript-names)
  - [Field values arrive decoded](#field-values-arrive-decoded)
  - [Criteria take decoded values and wire text](#criteria-take-decoded-values-and-wire-text)
  - [`QueryValidationError`: numbers must be exact](#queryvalidationerror-numbers-must-be-exact)
  - [`encodeWhereDocument`: store a query](#encodewheredocument-store-a-query)

<!-- /toc -->

## Read what tmux holds

A snapshot is one read of the whole server. Everything reachable from it
resolves locally, and it never changes.

### [`Server.snapshot`][ref-server-snapshot]: read the whole server once

`snapshot()` returns a [`ServerSnapshot`][ref-serversnapshot] with a
[`Selection`][ref-selection] for sessions, windows, panes and clients.
If tmux cuts a row short, the server can [repeat the whole read once](contracts.md#snapshots-and-handles).

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const snapshot = await server.snapshot();

  snapshot.sessions; // Selection<Session>
  snapshot.windows; // Selection<Window>
  snapshot.panes; // Selection<Pane>
  snapshot.clients; // Selection<Client>
});
```

Reading a property issues no tmux command.

### [`ServerSnapshot`][ref-serversnapshot]: it never changes

Acquire again to see later state. The earlier snapshot keeps reporting its own
instant, so a value you captured cannot shift underneath you:

```ts
const before = await server.snapshot();
await server.newSession({ name: "later" });

before.sessions.length; // unchanged
(await server.snapshot()).sessions.length; // includes "later"
```

To check whether the same daemon still answers on this socket, compare the
snapshot's pid and start time with
[`server.daemonIdentity()`][ref-server-daemonidentity].

This call reads both fields without listing any objects.

```ts
const { pid, startTime } = snapshot.daemonIdentity;
const current = await server.daemonIdentity();
if (current.pid !== pid || current.startTime !== startTime) {
  console.log("tmux restarted");
}
```

### [`Server.sessions`][ref-server-sessions] and its siblings: one snapshot each

[`windows()`][ref-server-windows], [`panes()`][ref-server-panes] and
[`clients()`][ref-server-clients] sit beside it, and each takes a snapshot of
its own.

- Several calls in a row cost several round trips and describe several instants.
- Take one `snapshot()` and read the collections off it.
- [Why](contracts.md#snapshots-and-handles) the per-call accessors cost
  an invocation each.

### [`Window.refreshed`][ref-window-refreshed]: read one handle at a later instant

`refreshed()` answers with a new handle and leaves the receiver alone, so the
snapshot you hold keeps agreeing with itself:

```ts
const window = snapshot.windows.one({ name: "editor" });
await window.rename("build");

window.name; // "editor" — the instant this was read at
(await window.refreshed()).name; // "build"
```

A window keeps its placement, so one linked into two sessions stays on the one
you resolved. [The contract](contracts.md#snapshots-and-handles) covers
why a handle never advances in place.

## Find sessions, windows, and panes

Ask a snapshot for what you want. [`.where()`][ref-selection-where] takes
declarative criteria and [`.filter()`][ref-selection-filter] a predicate; they
are never overloaded into each other.

More: the [querying guide][guide-querying] and
[queries concept][concept-queries].

### [`Selection.where`][ref-selection-where] and [`Selection.filter`][ref-selection-filter]: criteria or a predicate

`.where()` takes criteria as data, and
[`encodeWhereDocument`][ref-encodewheredocument] serializes them in a
model-tagged document.

`.filter()` takes an ordinary predicate, and `.map()` returns an array:

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  const snapshot = await server.snapshot();

  snapshot.panes.where({ currentCommand: "vim" });
  snapshot.panes.filter(
    (pane) => pane.currentCommand?.startsWith("v") === true,
  );
  snapshot.panes.map((pane) => pane.id); // an array, not a Selection
});
```

- Most programs need only equality and a relation:
  [`one({ id })`][ref-selection-one]
  re-finds something you hold, and `{ session: { is: { id } } }` scopes a query
  to it.
- The operators below are for a caller exploring a server it did not build, or
  running a query it did not write: a saved filter, a `--where` flag, an
  agent's argument.
- If you know the ids, you do not need them.

### Operators: strings, AND/OR/NOT, regular expressions and relations

Criteria support equality, string operators, `AND`/`OR`/`NOT`, regular
expressions as data, and relation quantifiers:

```ts
snapshot.sessions.where({
  AND: [
    { name: { startsWith: "prod" } },
    { windows: { some: { name: { regex: { pattern: "^log", flags: "" } } } } },
  ],
});

snapshot.windows.where({ session: { is: { name: "work" } } });
```

Matching is case-sensitive unless you say otherwise:

```ts
snapshot.sessions.where({ name: { contains: "API", mode: "insensitive" } });
```

[`decodeWhereDocument`][ref-decodewheredocument] validates a document read from
a config file, an MCP call or a CLI. Every field and operator is in the
[criteria reference](criteria.md).

### [`ClientWhere`][ref-clientwhere]: clients are queryable too

[`SessionWhere`][ref-sessionwhere], [`WindowWhere`][ref-windowwhere] and
[`PaneWhere`][ref-panewhere] have a sibling for clients. A client has no id, so
it is identified by its terminal, and a control client has none:

<!-- static: names a terminal device that exists only on the reader's machine -->

```ts
snapshot.clients.where({ controlMode: "1" });
snapshot.clients.where({ session: { is: { name: "work" } } });
snapshot.clients.one({ tty: "/dev/pts/3" });
```

### [`Selection`][ref-selection]: immutable, ordered, iterable

A `Selection` is immutable, ordered and replayable. It is `Iterable`, but it is
not an `Array`:

```ts
selection.length;
selection.at(0);
selection.toArray();
[...selection];
```

The cardinality helpers [`first`][ref-selection-first],
[`one`][ref-selection-one], [`oneOrUndefined`][ref-selection-oneorundefined],
[`exists`][ref-selection-exists] and [`count`][ref-selection-count] each accept
optional criteria:

```ts
selection.first({ name: "work" });
selection.one({ name: "work" }); // NoMatchError / MultipleMatchesError
selection.oneOrUndefined({ name: "work" });
selection.exists({ name: "work" });
selection.count({ name: "work" });
```

### Relations are properties

The data was already acquired, so reading a relation issues no tmux command.
[`Server`][ref-server] accessors are the async ones, because they acquire:

```ts
session.windows; // Selection<Window>
session.panes; // Selection<Pane>
window.session; // Session | undefined
window.linkedSessions; // every session a window is linked into
pane.window;
client.pane;
```

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  await server.newSession({ name: "work" });
  // Each call takes its own snapshot.
  console.log((await server.sessions()).count()); // 1
  console.log((await server.windows()).count()); // 1
  console.log((await server.panes()).count()); // 1
  console.log((await server.clients()).count()); // 0
});
```

### Handles read in TypeScript names

Look up a field’s tmux token, decoded type and first supported version in
the [session](api.md#session-fields), [window](api.md#window-fields),
[pane](api.md#pane-fields) or [client](api.md#client-fields) table.

tmux's own token names stay available under `format`, which is also where you
reach fields the shortened names do not cover:

```ts
pane.id; // pane_id
pane.currentCommand; // pane_current_command
window.index; // window_index
session.name; // session_name

pane.format.pane_current_command;
```

Object ids are authenticated before a snapshot handle or event exposes them,
and their brands stop an id already read as one kind from being mixed with
another:

```ts
import type { PaneId, PaneIdInput } from "libtmux";

const capturedPane: PaneId = pane.id;
const configuredPane: PaneIdInput = "%0";
```

### Field values arrive decoded

tmux has one wire type, and everything on it is text. A field whose shape this
port knows is decoded on the way out, so a pid is an authenticated safe
integer, a flag is a boolean, and a timestamp is a `Date`:

```ts
pane.panePid; // SafeInteger | null
pane.active; // boolean | null
session.created; // Date | null
window.index; // SafeInteger — an identity tmux always populates
```

The text is never lost: `format` is the row as it arrived. Anything this port
does not decode is left exactly as tmux sent it, empty string included.

```ts
pane.format.pane_pid; // "2334787"
pane.format.pane_active; // "1"
```

### Criteria take decoded values and wire text

- A non-null decoded value lowers to its exact wire spelling.
- A `null` criterion matches every value the field's decoder treats as absent
  or invalid, including an empty typed field and a time reported as `0`.
- Serialized bytes use stable tmux field names and text values; a decoded
  `WhereDocumentV1` restores camelCase names, so one type covers what you write
  and what comes back.

```ts
import { isSafeInteger } from "libtmux";

snapshot.panes.where({ active: true });
snapshot.panes.where({ active: "1" }); // what a flag encodes to
snapshot.windows.where({ index: 3 }); // a number, written as one
snapshot.panes.where({ panePid: "2334787" }); // or its wire text
snapshot.panes.where({ panePid: pane.panePid }); // the pane process
const candidate = Number(process.env["BUILD_PID"]);
if (isSafeInteger(candidate)) snapshot.panes.where({ panePid: candidate });
```

### [`QueryValidationError`][ref-queryvalidationerror]: numbers must be exact

- A numeric criterion takes any `number`. One that is not an exact integer —
  `NaN`, an infinity, a fraction, an unsafe integer — raises the error, naming
  the field it was written under.
- `SafeInteger` is what decoded fields carry, so a value read off a handle is
  already proven exact.
- `safeInteger` authenticates a number from elsewhere and throws when it is
  not; [`isSafeInteger`][ref-issafeinteger] narrows without throwing.

Invalid wire spellings remain type errors:

<!-- static: the calls are intentionally invalid and would throw if executed -->

```ts
// @ts-expect-error a flag encodes to "0" or "1"; nothing else is a flag
snapshot.panes.where({ active: "yes" });
// @ts-expect-error and no number encodes to "banana"
snapshot.panes.where({ panePid: "banana" });
```

A `string` you have at runtime — from a config file, an argument, a raw
`.format` value — says nothing yet about which it is. Say what it means:

```ts
import { safeInteger } from "libtmux";

const fromConfig = process.argv[2] ?? "";
// A number: refused here, by `safeInteger`, rather than at the query.
snapshot.windows.where({ index: safeInteger(Number(fromConfig)) });
// Or ask about the characters rather than the value, which is what the
// substring operators are for and why they stay plain strings.
snapshot.windows.where({ index: { contains: fromConfig } });
```

Together, on a server with two windows. This is a literal excerpt of
[`examples/fields/fields.ts`](https://github.com/libtmux/libtmux-ts/blob/master/examples/fields/fields.ts), which the
integration suite runs against a real tmux server:

<!-- runs: examples/fields/fields.ts -->

```ts
const snapshot = await server.snapshot();
const panes = snapshot.panes.where({ session: { is: { name: "fields" } } });

// Numbers arrive as numbers, so geometry is arithmetic rather than parsing.
const area = panes
  .toArray()
  .reduce((total, pane) => total + (pane.width ?? 0) * (pane.height ?? 0), 0);

// Flags arrive as booleans. `"0"` is truthy; `false` is not.
const activeCount = panes.count({ active: true });

// A criterion takes the decoded shape as readily as the text tmux sends.
const pids = panes
  .toArray()
  .map((pane) => pane.panePid)
  .filter((pid) => pid !== null);

// Times arrive as Date.
const created = snapshot.sessions.one({ name: "fields" }).created;
if (created === null)
  throw new Error("expected tmux to report a creation time");
const sessionAgeMs = Date.now() - created.getTime();

// The text tmux actually sent is still on the row. Each window has an active
// pane, so this narrows to one window before asking for one pane.
const raw = panes.one({ active: true, window: { is: { name: "second" } } })
  .format.pane_active;
if (raw !== "1")
  throw new Error(
    `expected the raw row to hold "1", saw ${JSON.stringify(raw)}`,
  );
```

tmux 3.8 added history and output generations. The output generation is
a `bigint` that advances even for output without a newline.
[`Server.formatSupport`](api.md#serverformatsupport) checks the connected daemon.

```ts
import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const field = await server.formatSupport("pane_output_generation");
  if (field.supported) console.log(session.activePane?.outputGeneration);
});
```

### [`encodeWhereDocument`][ref-encodewheredocument]: store a query

Criteria are camelCase too. WHERE documents use tmux's stable spellings so a
stored query stays readable by other tools:

```ts
import { decodeWhereDocument, encodeWhereDocument } from "libtmux";

const encoded = encodeWhereDocument({
  model: "pane",
  version: 1,
  where: { title: { contains: "log" } },
});
const document = decodeWhereDocument(JSON.parse(encoded) as unknown);
if (document.model === "pane") snapshot.panes.where(document.where);
```

[`compileBoundedRegex`][ref-compileboundedregex] applies the same bounded
regular-expression grammar when arbitrary input needs it:

```ts
import { compileBoundedRegex } from "libtmux";

const matcher = compileBoundedRegex("^ready-[0-9]+$");
if (!matcher.test("ready-12")) throw new Error("expected a match");
```

- A criterion is spelled like the accessor it filters: a pane reads
  `pane.currentCommand` and filters on `currentCommand`.
- Keep the prefix when a shorter name already has a meaning. For example,
  `panePid` selects the process running in a pane, `clientPid` selects a
  client process and `serverPid` reads the daemon. The `sessionWindows`
  field counts windows and the `windows` relation selects them.
- Fields that hold one value for the whole server — `serverVersion`,
  `serverPid`, `serverSocketPath` — are readable on a handle but are not
  criteria.

[concept-queries]: https://libtmux.org/en/ts/latest/concepts/queries/
[guide-querying]: https://libtmux.org/en/ts/latest/guides/querying-and-filtering/
[ref-clientwhere]: https://libtmux.org/en/ts/latest/reference/selection-clientwhere/
[ref-compileboundedregex]: https://libtmux.org/en/ts/latest/reference/selection-compileboundedregex/
[ref-decodewheredocument]: https://libtmux.org/en/ts/latest/reference/selection-decodewheredocument/
[ref-encodewheredocument]: https://libtmux.org/en/ts/latest/reference/selection-encodewheredocument/
[ref-issafeinteger]: https://libtmux.org/en/ts/latest/reference/common-issafeinteger/
[ref-panewhere]: https://libtmux.org/en/ts/latest/reference/selection-panewhere/
[ref-queryvalidationerror]: https://libtmux.org/en/ts/latest/reference/errors-queryvalidationerror/
[ref-selection]: https://libtmux.org/en/ts/latest/reference/selection-selection/
[ref-selection-count]: https://libtmux.org/en/ts/latest/reference/selection-selection-count/
[ref-selection-exists]: https://libtmux.org/en/ts/latest/reference/selection-selection-exists/
[ref-selection-filter]: https://libtmux.org/en/ts/latest/reference/selection-selection-filter/
[ref-selection-first]: https://libtmux.org/en/ts/latest/reference/selection-selection-first/
[ref-selection-one]: https://libtmux.org/en/ts/latest/reference/selection-selection-one/
[ref-selection-oneorundefined]: https://libtmux.org/en/ts/latest/reference/selection-selection-oneorundefined/
[ref-selection-where]: https://libtmux.org/en/ts/latest/reference/selection-selection-where/
[ref-server]: https://libtmux.org/en/ts/latest/reference/server-server/
[ref-server-clients]: https://libtmux.org/en/ts/latest/reference/server-server-clients/
[ref-server-daemonidentity]: https://libtmux.org/en/ts/latest/reference/server-server-daemonidentity/
[ref-server-panes]: https://libtmux.org/en/ts/latest/reference/server-server-panes/
[ref-server-sessions]: https://libtmux.org/en/ts/latest/reference/server-server-sessions/
[ref-server-snapshot]: https://libtmux.org/en/ts/latest/reference/server-server-snapshot/
[ref-server-windows]: https://libtmux.org/en/ts/latest/reference/server-server-windows/
[ref-serversnapshot]: https://libtmux.org/en/ts/latest/reference/types-serversnapshot/
[ref-sessionwhere]: https://libtmux.org/en/ts/latest/reference/selection-sessionwhere/
[ref-window-refreshed]: https://libtmux.org/en/ts/latest/reference/window-window-refreshed/
[ref-windowwhere]: https://libtmux.org/en/ts/latest/reference/selection-windowwhere/
