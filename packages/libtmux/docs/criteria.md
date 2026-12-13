# Criteria reference

Every field `.where()` accepts, per model, generated from the table the
compiler matches against. A field is a key in a criteria object, holding a
value to match exactly or an object of operators.

```ts
snapshot.panes.where({ currentCommand: { startsWith: "v" } });
```

A field marked with a release requires that release or newer. Filtering
on an unavailable field raises `VersionTooLowError` with the field name,
required release, and running release.

`outputGeneration` accepts an unsigned 64-bit `bigint` or its canonical
decimal text. The serialized query uses decimal text.

The vocabulary tracks tmux rather than the Python library this package
ports, so a field tmux has is a field you can filter on. What is left out
is what does not describe an object: `#{host}` is the machine, and
`#{sixel_support}` is how tmux was built. `displayMessage` expands any
format tmux knows, including those:

```ts
await snapshot.panes.one().displayMessage("#{host}");
```

## Operators

A scalar field takes these operators:

`contains` · `endsWith` · `equals` · `in` · `mode` · `notIn` · `regex` · `startsWith`

Several on one field must all hold. `mode` takes `"insensitive"` and folds
case for the others rather than matching on its own, and `regex` takes
`{ pattern, flags }` with `flags` one of `""`, `"m"`, `"s"` or `"ms"`.

`AND`, `OR` and `NOT` each take an array of criteria for the same model.

A relation takes a quantifier: `some`, `every` or `none` where it holds many,
and `is` or `isNot` where it holds one.

A name that is not one of these is refused, and the refusal names the
position, lists the vocabulary that was expected, and suggests the nearest
match.

## Session

`activeWindowIndex` · `active` (3.6+) · `activityFlag` (3.6+) · `activity` · `alert` (3.6+) · `alerts` · `attachedList` · `attached` · `bellFlag` (3.6+) · `created` · `groupAttachedList` · `groupAttached` · `groupList` · `groupManyAttached` · `groupSize` · `group` · `grouped` · `id` · `lastAttached` · `lastWindowIndex` · `manyAttached` · `marked` · `name` · `path` · `sessionFormat` · `sessionWindows` · `silenceFlag` (3.6+) · `stack`

Relations:

- `activePane` — `is`, `isNot` over panes
- `activeWindow` — `is`, `isNot` over windows
- `panes` — `some`, `every`, `none` over panes
- `windows` — `some`, `every`, `none` over windows

## Window

`activeClientsList` · `activeClients` · `activeSessionsList` · `activeSessions` · `active` · `activityFlag` · `activity` · `bellFlag` · `bigger` · `cellHeight` · `cellWidth` · `endFlag` · `flags` · `height` · `id` · `index` · `lastFlag` · `layout` · `linkedSessionsList` · `linked` · `markedFlag` · `modalPane` (3.8+) · `name` · `offsetX` · `offsetY` · `rawFlags` · `silenceFlag` · `stackIndex` · `startFlag` · `visibleLayout` · `width` · `windowFormat` · `windowLinkedSessions` · `windowPanes` · `zoomedFlag`

Relations:

- `activePane` — `is`, `isNot` over panes
- `linkedSessions` — `some`, `every`, `none` over sessions
- `panes` — `some`, `every`, `none` over panes
- `session` — `is`, `isNot` over sessions

## Pane

`active` · `alternateOn` · `alternateSavedX` · `alternateSavedY` · `atBottom` · `atLeft` · `atRight` · `atTop` · `bg` · `bottom` · `bracketPasteFlag` (3.7+) · `currentCommand` · `currentPath` · `cursorBlinking` (3.6+) · `cursorCharacter` · `cursorColour` (3.6+) · `cursorFlag` · `cursorShape` (3.6+) · `cursorVeryVisible` (3.6+) · `cursorX` · `cursorY` · `deadSignal` · `deadStatus` · `deadTime` · `dead` · `fg` · `flags` (3.7+) · `floatingFlag` (3.7+) · `height` · `historyAdded` (3.8+) · `historyAllBytes` · `historyBytes` · `historyCollected` (3.8+) · `historyGeneration` (3.8+) · `historyLimit` · `historySize` · `id` · `inMode` · `index` · `inputOff` · `insertFlag` · `keyMode` (3.5+) · `keypadCursorFlag` · `keypadFlag` · `lastOutputTime` (3.8+) · `last` · `left` · `markedSet` · `marked` · `modalFlag` (3.8+) · `mode` · `mouseAllFlag` · `mouseAnyFlag` · `mouseButtonFlag` · `mouseSgrFlag` · `mouseStandardFlag` · `originFlag` · `outputGeneration` (3.8+) · `paneFormat` · `panePid` · `path` · `pbProgress` (3.7+) · `pbState` (3.7+) · `pipePid` (3.7+) · `pipe` · `right` · `scrollRegionLower` · `scrollRegionUpper` · `searchString` · `startCommand` · `startPath` · `synchronizedOutputFlag` (3.7+) · `synchronized` · `tabs` · `title` · `top` · `tty` · `unseenChanges` (3.4+) · `width` · `wrapFlag` · `x` (3.7+) · `y` (3.7+) · `z` (3.7+) · `zoomedFlag` (3.7+)

Relations:

- `session` — `is`, `isNot` over sessions
- `window` — `is`, `isNot` over windows

## Client

`activity` · `cellHeight` · `cellWidth` · `clientPid` · `clientSession` · `clientUid` · `clientUser` · `controlMode` · `created` · `discarded` · `flags` · `height` · `keyTable` · `lastSession` · `modeFormat` · `name` · `prefix` · `readonly` · `termfeatures` · `termname` · `termtype` · `tty` · `utf8` · `width` · `written`

Relations:

- `pane` — `is`, `isNot` over panes
- `session` — `is`, `isNot` over sessions
- `window` — `is`, `isNot` over windows
