import type { CommandOptions } from "../../common.js";
import { RESIZE_ADJUSTMENT_DIRECTION_FLAG_MAP } from "../../constants.js";
import { VersionTooLowError } from "../../errors.js";
import type {
  AbortLike,
  MoveWindowOptions,
  PasteBufferOptions,
  ResizeOptions,
  ResizeWindowOptions,
} from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { tmuxVersionAtLeast } from "../runtime/tmux_version.js";
import { capabilitySince } from "../support/capabilities.js";
import { quoteCommand } from "../transport/lexer.js";
import { literalFormat, runCommand, runCommands } from "./command.js";
import { parseClassicLayout, type ClassicLayoutParse, type LayoutRejection } from "./layout.js";
import { assertName } from "./names.js";
import {
  guardPlacements,
  placementRefusal,
  planRemoveWindowPlacement,
  type Placement,
} from "./plans.js";

/** Run a placement-guarded command, naming a refusal for what it is. */
async function runPlaced(
  runtime: RuntimeContext,
  placement: Placement,
  command: readonly string[],
  options: CommandOptions = {},
): Promise<void> {
  try {
    await runCommand(runtime, command, { ...options, daemon: placement.daemon });
  } catch (error) {
    throw placementRefusal(error);
  }
}

function destination(options: MoveWindowOptions): readonly string[] {
  if (options.session === undefined && options.index === undefined) return [];
  const session =
    typeof options.session === "string" ? options.session : (options.session?.id ?? "");
  return ["-t", `${session}:${options.index === undefined ? "" : String(options.index)}`];
}

export async function renameWindow(
  runtime: RuntimeContext,
  windowId: string | null,
  name: string,
  options?: CommandOptions,
): Promise<void> {
  // `--` keeps a name starting with `-` from being read as a flag:
  // `assertName` refuses `.`, `:`, and control characters, not a dash.
  await runCommand(
    runtime,
    ["rename-window", ...target(windowId), "--", literalFormat(assertName("window", name))],
    options,
  );
}

/**
 * Move a window placement elsewhere.
 *
 * `-d` keeps the destination session from being selected as a side effect, so
 * moving a window never silently changes which session a client is looking at.
 * Tmux refuses it unless the placement still holds the window it was read as.
 */
export async function moveWindow(
  runtime: RuntimeContext,
  source: Placement,
  options: MoveWindowOptions = {},
): Promise<void> {
  await runPlaced(
    runtime,
    source,
    guardPlacements([source], ["move-window", "-d", "-s", source.target, ...destination(options)]),
    options,
  );
}

/** Link a window into another session, giving it a second placement. */
export async function linkWindow(
  runtime: RuntimeContext,
  windowId: string | null,
  options: MoveWindowOptions,
): Promise<void> {
  await runCommand(
    runtime,
    ["link-window", "-d", ...(windowId == null ? [] : ["-s", windowId]), ...destination(options)],
    options,
  );
}

/** Remove one placement of a window, leaving its other placements intact. */
export async function unlinkWindow(runtime: RuntimeContext, placement: Placement): Promise<void> {
  await runPlaced(
    runtime,
    placement,
    guardPlacements([placement], ["unlink-window", "-t", placement.target]),
  );
}

/** Unlink one placement or destroy its last ungrouped window. */
export async function removeWindowPlacement(
  runtime: RuntimeContext,
  placement: Placement,
): Promise<void> {
  await runPlaced(runtime, placement, planRemoveWindowPlacement(placement).argv);
}

/**
 * Exchange the positions of two windows.
 *
 * Both placements are checked in tmux's queue before either moves: a swap
 * aimed at an index that now holds another window would exchange the wrong
 * pair. The destination is required: tmux resolves an absent `-t` to the
 * current window, which is never what a caller naming a source means.
 */
export async function swapWindows(
  runtime: RuntimeContext,
  source: Placement,
  destinationWindow: Placement,
): Promise<void> {
  await runPlaced(
    runtime,
    source,
    guardPlacements(
      [source, destinationWindow],
      ["swap-window", "-d", "-s", source.target, "-t", destinationWindow.target],
    ),
  );
}

/** Make a window the active one in its session, if it still holds this placement. */
export async function selectPlacement(
  runtime: RuntimeContext,
  placement: Placement,
  options?: CommandOptions,
): Promise<void> {
  await runPlaced(
    runtime,
    placement,
    guardPlacements([placement], ["select-window", "-t", placement.target]),
    options,
  );
}

const LAYOUT_PRESETS = new Set([
  "even-horizontal",
  "even-vertical",
  "main-horizontal",
  "main-vertical",
  "tiled",
]);
const MIRRORED_LAYOUT_PRESETS = new Set(["main-horizontal-mirrored", "main-vertical-mirrored"]);
// Every name `layout_set_lookup` (tmux's layout-set.c) matches, exactly and by
// unambiguous prefix.
const LAYOUT_SET_NAMES: readonly string[] = [...LAYOUT_PRESETS, ...MIRRORED_LAYOUT_PRESETS];
// tmux CHANGES, 3.4 to 3.5: mirrored main-horizontal and main-vertical.
const MIRRORED_LAYOUTS_SINCE = capabilitySince("layout-mirrored-main");
// tmux CHANGES, 3.7c to 3.8: layout strings use a JSON subset format.
const JSON_LAYOUTS_SINCE = capabilitySince("layout-json");

/** Why a value that opened like a dumped layout is not one. */
const LAYOUT_REJECTIONS: Readonly<Record<LayoutRejection, string>> = Object.freeze({
  checksum: "carries a checksum that does not match the layout after it",
  depth: "nests deeper than tmux parses",
  dimension: "describes a cell larger than any window tmux will make",
  structure: "carries a checksum but is not a layout tmux would apply",
});

type LayoutPresetLookup =
  | { readonly candidates: readonly string[]; readonly kind: "ambiguous" }
  | { readonly kind: "none" }
  | { readonly kind: "resolved"; readonly name: string };

/**
 * Resolve a preset name the way `layout_set_lookup` does: an exact name wins
 * outright (recognised whatever the running tmux is, so a value naming a
 * preset it predates gets `VersionTooLowError` rather than a generic
 * refusal), else a prefix naming exactly one of `prefixCandidates` resolves
 * to it, else an empty or ambiguous prefix does not resolve.
 */
function lookupLayoutPreset(
  layout: string,
  prefixCandidates: readonly string[],
): LayoutPresetLookup {
  if (LAYOUT_SET_NAMES.includes(layout)) return { kind: "resolved", name: layout };
  if (layout === "") return { kind: "none" };
  const candidates = prefixCandidates.filter((name) => name.startsWith(layout));
  if (candidates.length === 1) return { kind: "resolved", name: candidates[0]! };
  if (candidates.length > 1) return { candidates, kind: "ambiguous" };
  return { kind: "none" };
}

/**
 * The preset names the running tmux's own table holds.
 *
 * `layout_set_lookup` gains mirrored presets only from tmux 3.5 (CHANGES, 3.4
 * to 3.5), so `main-v` is a unique prefix of `main-vertical` below that
 * release and ambiguous from it on.
 */
async function versionedLayoutPresetNames(
  runtime: RuntimeContext,
  signal?: AbortLike,
): Promise<readonly string[]> {
  const { tmuxVersion } = await runtime.capabilities.bind(signal);
  return tmuxVersionAtLeast(tmuxVersion, MIRRORED_LAYOUTS_SINCE)
    ? LAYOUT_SET_NAMES
    : [...LAYOUT_PRESETS];
}

/**
 * Refuse a layout value tmux cannot safely be handed.
 *
 * Two releases answer a layout they cannot read by exiting rather than
 * refusing, and they fail on opposite inputs. tmux 3.3 and 3.3a die on a
 * value carrying no readable checksum - an unknown preset name, `garbage`, a
 * JSON layout, or `-o` once `--` forces it to be read as a layout. tmux 3.7
 * through 3.7d die on a value that carries a correct checksum and then holds
 * an unreadable cell, which is why the checksum is not evidence of anything
 * (see `parseClassicLayout`).
 *
 * What is safe on every supported release is a preset the running tmux knows,
 * an unambiguous prefix of one (`tile` for `tiled`; `layout_set_lookup` never
 * falls through to the parser for those), and a layout string this package
 * has parsed itself. Mirrored presets and JSON wait for the release that
 * learned them. Decided before dispatch, so it holds on every version.
 *
 * A prefix is resolved against every preset name first, with no version
 * probe: unless that resolves to one of the mirrored names, or ambiguously
 * between two, the answer cannot change with the running tmux's own
 * (possibly smaller) table, so the common case never pays for one.
 */
async function assertLayoutValue(
  runtime: RuntimeContext,
  layout: string,
  signal?: AbortLike,
): Promise<void> {
  const broad = lookupLayoutPreset(layout, LAYOUT_SET_NAMES);
  const preset =
    broad.kind === "ambiguous" ||
    (broad.kind === "resolved" && MIRRORED_LAYOUT_PRESETS.has(broad.name))
      ? lookupLayoutPreset(layout, await versionedLayoutPresetNames(runtime, signal))
      : broad;
  if (preset.kind === "ambiguous") {
    throw new TypeError(
      `${JSON.stringify(layout)} matches more than one tmux layout preset: ` +
        preset.candidates.join(", "),
    );
  }
  const resolved = preset.kind === "resolved" ? preset.name : undefined;
  if (resolved !== undefined && LAYOUT_PRESETS.has(resolved)) return;
  const classic: ClassicLayoutParse =
    resolved === undefined ? parseClassicLayout(layout) : { kind: "not-classic" };
  if (classic.kind === "valid") return;
  if (classic.kind === "invalid") {
    throw new TypeError(`${JSON.stringify(layout)} ${LAYOUT_REJECTIONS[classic.reason]}`);
  }
  const since =
    resolved !== undefined && MIRRORED_LAYOUT_PRESETS.has(resolved)
      ? MIRRORED_LAYOUTS_SINCE
      : resolved === undefined && layout.startsWith("{")
        ? JSON_LAYOUTS_SINCE
        : undefined;
  if (since === undefined) {
    throw new TypeError(
      `${JSON.stringify(layout)} is neither a tmux layout preset nor a layout string tmux reported`,
    );
  }
  const { tmuxVersion } = await runtime.capabilities.bind(signal);
  if (!tmuxVersionAtLeast(tmuxVersion, since)) {
    throw new VersionTooLowError({
      criteriaName: resolved !== undefined ? `the ${resolved} layout` : "a JSON layout string",
      serverVersion: tmuxVersion.raw,
      since: since.raw,
    });
  }
}

/**
 * Apply a named or custom layout to a window.
 *
 * The value is checked before tmux sees it (see `assertLayoutValue`): tmux
 * 3.3 and 3.3a crash the server on a layout they cannot parse, and a bare `-o`
 * would otherwise run as tmux's own undo flag. `--` stays as defence in depth
 * for a value that reaches tmux some other way.
 */
export async function selectLayout(
  runtime: RuntimeContext,
  windowId: string | null,
  layout: string,
  options: CommandOptions = {},
): Promise<void> {
  await assertLayoutValue(runtime, layout, options.signal);
  await runCommand(runtime, ["select-layout", ...target(windowId), "--", layout], options);
}

/**
 * Zoom a pane, whatever the window was showing before.
 *
 * Three facts decide this shape. `resize-pane -Z` toggles rather than sets, so
 * a state read here and acted on there races anyone else resizing the window.
 * `window_zoomed_flag` is the window's, not the pane's, so it says a pane is
 * zoomed when a sibling is the zoomed one — and `pane_zoomed_flag` arrived in
 * tmux 3.7, above this package's floor. And `if-shell -t` sets the context its
 * condition expands in, not the target its branch acts on, so the branch
 * carries its own `-t` or it toggles whatever tmux currently points at.
 *
 * So: select the pane, which makes it active and drops a sibling's zoom, then
 * zoom unless the window already is. One invocation, because tmux runs an
 * invocation's commands in order on its own queue and a half-applied zoom is
 * not a state anything should be able to observe.
 */
export async function zoomPane(
  runtime: RuntimeContext,
  paneId: string | null,
  options: CommandOptions = {},
): Promise<void> {
  const at = target(paneId);
  await runCommands(
    runtime,
    [
      ["select-pane", ...at],
      [
        "if-shell",
        "-F",
        ...at,
        "#{?window_zoomed_flag,0,1}",
        quoteCommand(["resize-pane", "-Z", ...at]),
      ],
    ],
    options,
  );
}

/**
 * Restore a window's layout, whichever of its panes was zoomed.
 *
 * Unzooming names no pane, so this needs no selection: the condition and the
 * toggle both address the window the target names.
 */
export async function unzoomTarget(
  runtime: RuntimeContext,
  id: string | null,
  options: CommandOptions = {},
): Promise<void> {
  const at = target(id);
  await runCommand(
    runtime,
    ["if-shell", "-F", ...at, "#{window_zoomed_flag}", quoteCommand(["resize-pane", "-Z", ...at])],
    options,
  );
}

/**
 * Resize a pane; tmux ignores a dimension its layout cannot honour.
 *
 * Every form here unzooms the window first — `cmd_resize_pane_exec` calls
 * `server_unzoom_window` before it reads any size — so a resize on a zoomed
 * window both restores the layout and applies the new size.
 */
export async function resizePane(
  runtime: RuntimeContext,
  paneId: string | null,
  options: ResizeOptions,
): Promise<void> {
  await runCommand(
    runtime,
    [
      "resize-pane",
      ...target(paneId),
      // The relative form is a direction and a cell count; the absolute one is
      // a size. tmux accepts both in one call, and applies each to its own
      // axis.
      ...(options.direction === undefined
        ? []
        : [RESIZE_ADJUSTMENT_DIRECTION_FLAG_MAP[options.direction]]),
      ...(options.width === undefined ? [] : ["-x", String(options.width)]),
      ...(options.height === undefined ? [] : ["-y", String(options.height)]),
      // The cell count is a positional argument, so it follows every flag.
      // tmux stops reading flags at the first word that is not one and then
      // counts what is left, so a count written next to its direction turns
      // `-x` and its value into two more arguments than the command accepts.
      ...(options.direction === undefined ? [] : [String(options.amount ?? 1)]),
    ],
    options,
  );
}

/**
 * Resize a window, in the same three forms a pane offers plus the client ones.
 *
 * tmux sets the window’s local `window-size` to `manual` on resize.
 * Unsetting that option restores the inherited sizing policy.
 */
export async function resizeWindow(
  runtime: RuntimeContext,
  windowId: string | null,
  options: ResizeWindowOptions,
): Promise<void> {
  await runCommand(
    runtime,
    [
      "resize-window",
      ...target(windowId),
      ...(options.direction === undefined
        ? []
        : [RESIZE_ADJUSTMENT_DIRECTION_FLAG_MAP[options.direction]]),
      ...(options.width === undefined ? [] : ["-x", String(options.width)]),
      ...(options.height === undefined ? [] : ["-y", String(options.height)]),
      ...(options.largest === true ? ["-A"] : []),
      ...(options.smallest === true ? ["-a"] : []),
      // Positional, so it follows every flag — see `resizePane`.
      ...(options.direction === undefined ? [] : [String(options.amount ?? 1)]),
    ],
    options,
  );
}

/**
 * Exchange the positions of two panes.
 *
 * The destination is required, for the reason `swapWindows` gives.
 */
export async function swapPanes(
  runtime: RuntimeContext,
  source: string | null,
  destinationPane: string,
): Promise<void> {
  await runCommand(runtime, [
    "swap-pane",
    "-d",
    ...(source == null ? [] : ["-s", source]),
    "-t",
    destinationPane,
  ]);
}

/** Make a window or pane the active one in its parent. */
export async function selectTarget(
  runtime: RuntimeContext,
  command: "select-pane" | "select-window",
  id: string | null,
  options?: CommandOptions,
): Promise<void> {
  await runCommand(runtime, [command, ...target(id)], options);
}

/** Set a pane's title, which is what `#{pane_title}` reports. */
export async function setPaneTitle(
  runtime: RuntimeContext,
  id: string | null,
  title: string,
): Promise<void> {
  await runCommand(runtime, ["select-pane", ...target(id), "-T", literalFormat(title)]);
}

/** Step a window through its layouts, in either direction. */
export async function cycleLayout(
  runtime: RuntimeContext,
  id: string | null,
  step: "next" | "previous",
): Promise<void> {
  await runCommand(runtime, [`${step}-layout`, ...target(id)]);
}

/**
 * Rotate the panes within a window.
 *
 * Each pane takes its neighbour's place, keeping the layout and moving what
 * sits in it — which is not the same as swapping two panes.
 */
export async function rotateWindow(
  runtime: RuntimeContext,
  id: string | null,
  direction: "forward" | "backward",
): Promise<void> {
  await runCommand(runtime, [
    "rotate-window",
    ...(direction === "backward" ? ["-D"] : ["-U"]),
    ...target(id),
  ]);
}

export async function pasteBuffer(
  runtime: RuntimeContext,
  paneId: string | null,
  name: string,
  options: PasteBufferOptions,
): Promise<void> {
  await runCommand(
    runtime,
    ["paste-buffer", ...(options.bracketed === true ? ["-p"] : []), "-b", name, ...target(paneId)],
    options,
  );
}

function target(id: string | null): readonly string[] {
  return id == null ? [] : ["-t", id];
}
