import { isName } from "./_internal/operations/names.js";
import { nativeHookNames } from "./_internal/support/hook_names.js";
import type { TmuxCatalogue } from "./capabilities.js";
import type { Client } from "./client.js";
import {
  isSafeInteger,
  type CommandOptions,
  type ConnectionAlias,
  type DaemonEpoch,
  type DeliveryStatus,
  type OperationStatus,
  type PaneId,
  type PaneRef,
  type PaneIdInput,
  type SafeInteger,
  type SessionId,
  type SessionIdInput,
  type WindowId,
  type WindowIdInput,
} from "./common.js";
import type {
  OptionScope as OptionScopeValue,
  PaneDirection,
  ResizeAdjustmentDirection,
  WindowDirection,
} from "./constants.js";
import type { FormatScope } from "./field_types.js";
import type { Pane } from "./pane.js";
import type { Selection } from "./selection.js";
import type { DaemonIdentity, Server } from "./server.js";
import type { Session } from "./session.js";
import type { Window } from "./window.js";

/**
 * Option shapes for the public operations.
 *
 * These live beside the classes rather than beside the internal operations that
 * consume them, so emitted public declarations never name an internal module.
 * The dependency points inward: internals import these, not the reverse.
 */

/** Library features whose requirements come from the shared capability table. */
export type CapabilityId =
  | "buffer-delete-named"
  | "buffer-rename"
  | "capture-history-time"
  | "clipboard-query"
  | "control-mode"
  | "format-monitor"
  | "layout-json"
  | "layout-mirrored-main"
  | "layout-without-checksum"
  | "native-events"
  | "pane-exit-event"
  | "program-argv"
  | "program-owned";

/** Version-specific defects the library refuses or repairs. */
export type WorkaroundId =
  | "break-pane-misnames-windows"
  | "name-separators-rejected"
  | "run-shell-output-in-copy-mode"
  | "split-window-percent-size";

/** A tmux command, and the flags of it a record depends on. */
export interface CapabilityCommand {
  readonly command: string;
  readonly flags?: readonly string[];
}

/** How the package behaves where a capability is not available. */
export type CapabilityHandling = "fallback" | "refuse" | "repair";

/** A library operation and its tmux requirements. */
export interface CapabilityRecord {
  readonly id: CapabilityId;
  readonly name: string;
  readonly summary: string;
  /** The first tmux release on which this library operation is qualified. */
  readonly since: string;
  /** Releases at or above `since` where it does not work. */
  readonly except?: readonly string[];
  readonly handling: CapabilityHandling;
  /** The error a refusal raises. Required when `handling` is `refuse`. */
  readonly error?: string;
  readonly apis: readonly string[];
  readonly commands: readonly CapabilityCommand[];
}

/** A defect of specific releases that the package refuses or repairs. */
export interface WorkaroundRecord {
  readonly id: WorkaroundId;
  readonly name: string;
  readonly summary: string;
  /** Exact releases the defect is on. */
  readonly releases: readonly string[];
  readonly handling: "refuse" | "repair";
  readonly apis: readonly string[];
  readonly commands: readonly CapabilityCommand[];
  /**
   * The first release without the defect, when every earlier one has it.
   *
   * Extends `releases` to development builds before the fixed release.
   */
  readonly fixedIn?: string;
}

/** A library feature and the decision for the observed daemon. */
export interface CapabilityAvailability extends CapabilityRecord {
  readonly supported: boolean;
  readonly reason: string;
}

/** A library workaround and whether it applies to the observed daemon. */
export interface WorkaroundAvailability extends WorkaroundRecord {
  readonly active: boolean;
  readonly reason: string;
}

/**
 * Feature decisions for one observed daemon, using the library's admission rules.
 *
 * This immutable report is an observation, not permission for a later command.
 * Operations check their own requirements again. Features describe library APIs;
 * an MCP server may expose fewer tools under its startup policy.
 */
export interface ServerCapabilities {
  readonly version: string;
  readonly minimumVersion: string;
  readonly daemonIdentity: DaemonIdentity;
  readonly connectionAlias: ConnectionAlias;
  readonly daemonEpoch: DaemonEpoch;
  readonly fingerprint: string;
  /** Commands, options and hooks from the relevant released tmux source. */
  readonly catalogue: TmuxCatalogue;
  readonly features: Readonly<Record<CapabilityId, CapabilityAvailability>>;
  readonly workarounds: Readonly<Record<WorkaroundId, WorkaroundAvailability>>;
}

/**
 * An immutable view of the server at one instant.
 *
 * `windows` and `panes` hold placements rather than distinct objects. A window
 * linked into two sessions, or shared by two grouped sessions, is one window
 * that appears once per session — so these count places a thing is, and an id
 * matches every placement of it. Narrow with the session to reach one:
 *
 * ```ts
 * snapshot.panes.one({ id: "%1", session: { is: { name: "work" } } });
 * ```
 */
export interface ServerSnapshot {
  /** Feature decisions for the daemon that answered this same acquisition. */
  readonly capabilities: ServerCapabilities;
  readonly clients: Selection<Client>;
  /** The daemon that answered this acquisition, including when no sessions exist. */
  readonly daemonIdentity: DaemonIdentity;
  readonly panes: Selection<Pane>;
  readonly sessions: Selection<Session>;
  readonly windows: Selection<Window>;
}

/** Availability of a known format field on the daemon that answered. */
export interface TmuxFormatSupport {
  /** The field's native scope. */
  readonly scope: FormatScope;
  /** The first supported tmux release that provides the field. */
  readonly since: string;
  readonly supported: boolean;
  /** The running tmux release. */
  readonly version: string;
}

/**
 * Options for snapshots, session and window refreshes, daemon identity reads,
 * and capability discovery.
 */
export interface SnapshotOptions {
  /** Abort acquisition and join the command that was running. */
  readonly signal?: AbortLike;
}

/**
 * What a new session starts as, and what it is grouped with.
 *
 * A grouped session shares another's window list, so it creates no first
 * window and the fields describing one are ignored — see `groupWith`.
 */
export interface NewSessionOptions extends CommandOptions {
  /**
   * Share another session's windows, tmux's `-t`.
   *
   * Names a session to group with, not a group: tmux puts the new session in
   * that session's group, or starts one named for it. Members share one window
   * list, so a window created in either appears in both and a window moved in
   * either moves in both — unlike a linked window, where each session keeps its
   * own list and its own index for it.
   *
   * The group a session ended up in is `Session.group`. `windowName`,
   * `shellCommand` and `startDirectory` describe a first window, and a grouped
   * session does not make one, so tmux ignores them here.
   */
  readonly groupWith?: string;
  /**
   * Variables to set in the process this starts, tmux's `-e`.
   *
   * Each pair goes as its own flag, so a value holding `=` arrives whole. This
   * is the only scope that fits one process: `setEnvironment` writes the
   * session's, which every later pane in it inherits too.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * Rows for the session's first window.
   *
   * A detached session has no client to take its size from, so tmux gives it
   * 80x24 and every program in it formats to that. Nothing can widen it
   * afterwards except `Window.resize`, and a width-aware program has already
   * truncated its output by then rather than wrapped it.
   */
  readonly height?: number;
  /**
   * The session's literal name, tmux's `-s`. A `#` stays part of the name.
   *
   * Empty names, `:`, `.`, control characters and DEL are refused, because the
   * supported servers do not agree on them: 3.3a through 3.6b rewrite a
   * delimiter to `_` and hand back a session the caller did not name, 3.7
   * fails, and 3.7a onward stores it literally. What is accepted here reads
   * back unchanged from every supported server.
   */
  readonly name?: string;
  /**
   * A command for tmux to run in place of the default shell.
   *
   * tmux hands this to a shell, so a whole command line works, and the process
   * replaces the shell rather than running inside it — when it exits the window
   * closes, unless `remain-on-exit` says otherwise.
   */
  readonly shellCommand?: string;
  /** Literal working directory for the first pane. */
  readonly startDirectory?: string;
  /** Columns for the session's first window. See `height`. */
  readonly width?: number;
  /** The first window's name. Same rules as `name`. */
  readonly windowName?: string;
}

interface NewWindowOptionsBase extends CommandOptions {
  /**
   * Variables to set in the process this starts, tmux's `-e`.
   *
   * Each pair goes as its own flag, so a value holding `=` arrives whole. This
   * is the only scope that fits one process: `setEnvironment` writes the
   * session's, which every later pane in it inherits too.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * The window's literal name. A `#` stays part of the name.
   *
   * Refuses what a session name refuses, and for the same reason: the
   * supported servers do not store a delimiter identically.
   */
  readonly name?: string;
  /**
   * A command for tmux to run in place of the default shell.
   *
   * tmux hands this to a shell, so a whole command line works, and the process
   * replaces the shell rather than running inside it — when it exits the window
   * closes, unless `remain-on-exit` says otherwise.
   */
  readonly shellCommand?: string;
  /** Literal working directory for the new pane. */
  readonly startDirectory?: string;
}

/**
 * Where a new window lands, and what runs in it.
 *
 * tmux moves existing windows up to make room when a direction is given, so
 * an index a caller is holding can change.
 */
export type NewWindowOptions = NewWindowOptionsBase &
  (
    | {
        /**
         * Place the window before or after the session's current window.
         *
         * Relative to whichever window the session has selected, not to a window
         * named here — the command addresses the session, so that is the anchor tmux
         * measures from. Without this or `index`, tmux uses the first free index.
         * Cannot be combined with `index`.
         */
        readonly direction?: WindowDirection;
        readonly index?: never;
      }
    | {
        readonly direction?: never;
        /**
         * Create at this exact index, including below the session's `base-index`.
         *
         * Accepts integers from 0 through 2147483647. An occupied index fails without
         * replacing its window. Invalid values and combining this with `direction`
         * throw TypeError before sending a command.
         */
        readonly index?: number;
      }
  );

declare const splitCellSizeBrand: unique symbol;

/**
 * One decimal character, for building a percentage's shape in the type system.
 *
 * These three exist so `"101%"` is a compile error rather than a runtime one.
 */
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
/** A leading digit, so `"07%"` is not a percentage. */
type NonZeroDigit = Exclude<Digit, "0">;
/** Every whole number a percentage may start with, short of one hundred. */
type ZeroToNinetyNine = "0" | NonZeroDigit | `${NonZeroDigit}${Digit}`;

/**
 * A nonnegative cell count within tmux's signed 32-bit geometry range.
 *
 * ```ts
 * import { splitSize } from "libtmux";
 * import type { SplitCellSize } from "libtmux";
 * const size: SplitCellSize = splitSize(20);
 * ```
 */
export type SplitCellSize = SafeInteger & {
  readonly [splitCellSizeBrand]: "split-cell-size";
};

/**
 * A canonical whole percentage from `0%` through `100%`.
 *
 * ```ts
 * import type { SplitPercentage } from "libtmux";
 * const size: SplitPercentage = "30%";
 * void size;
 * ```
 */
export type SplitPercentage = `${ZeroToNinetyNine}%` | "100%";

/**
 * An authenticated cell count or canonical percentage for a pane split.
 *
 * ```ts
 * import type { SplitSize } from "libtmux";
 * const size: SplitSize = "30%";
 * void size;
 * ```
 */
export type SplitSize = SplitCellSize | SplitPercentage;

declare const tmuxNameBrand: unique symbol;

/** A session or window name that every supported tmux stores unchanged. */
export type TmuxName = string & { readonly [tmuxNameBrand]: true };

/**
 * Test whether a value is a name every supported tmux stores unchanged.
 *
 * The refusal the mutating calls apply, offered ahead of them so a caller
 * validating configuration can report the bad field rather than catching a
 * `TypeError` from the call it fed.
 *
 * ```ts
 * import { isTmuxName } from "libtmux";
 * const value: unknown = "work";
 * const name = isTmuxName(value) ? value : undefined;
 * ```
 */
export function isTmuxName(value: unknown): value is TmuxName {
  return typeof value === "string" && isName(value);
}

/**
 * Test whether a value is valid tmux split geometry.
 *
 * ```ts
 * import { isSplitSize } from "libtmux";
 * const value: unknown = "30%";
 * const size = isSplitSize(value) ? value : undefined;
 * ```
 */
export function isSplitSize(value: unknown): value is SplitSize {
  if (typeof value === "number") {
    return isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
  }
  return typeof value === "string" && (value === "100%" || /^(?:0|[1-9]\d?)%$/u.test(value));
}

/**
 * Authenticate tmux split geometry or throw.
 *
 * @throws TypeError when a cell count is negative, fractional, or above
 * 2147483647, or when a percentage is not a canonical whole `0%` to `100%`.
 *
 * ```ts
 * import { splitSize } from "libtmux";
 * const size = splitSize(20);
 * ```
 */
export function splitSize(value: number): SplitCellSize;
export function splitSize(value: SplitPercentage): SplitPercentage;
export function splitSize(value: SplitSize): SplitSize;
export function splitSize(value: number | string): SplitSize {
  if (isSplitSize(value)) return value;
  if (typeof value === "number") {
    throw new TypeError("size must be an integer from 0 to 2147483647 cells");
  }
  throw new TypeError("size must be an integer percentage from 0% to 100%");
}

interface SplitOptionsBase extends CommandOptions {
  /**
   * Variables to set in the process this starts, tmux's `-e`.
   *
   * Each pair goes as its own flag, so a value holding `=` arrives whole. This
   * is the only scope that fits one process: `setEnvironment` writes the
   * session's, which every later pane in it inherits too.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /**
   * How big the new pane is, tmux's `-l`.
   *
   * `splitSize(20)` authenticates cells along the split's own axis; an exact
   * `"30%"` literal is that share of the pane. Without it tmux halves the pane.
   */
  readonly size?: SplitSize;
  /** Literal working directory for the new pane. */
  readonly startDirectory?: string;
  /**
   * A command for tmux to run in place of the default shell.
   *
   * tmux hands this to a shell, so a whole command line works, and the process
   * replaces the shell rather than running inside it — when it exits the pane
   * closes, unless `remain-on-exit` says otherwise.
   */
  readonly shellCommand?: string;
}

/**
 * Which side the new pane takes, how big it is, and what runs in it.
 *
 * Without a size tmux halves the pane it splits.
 */
export interface SplitOptions extends SplitOptionsBase {
  /**
   * Which side of this pane the new one takes.
   *
   * tmux splits below by default and offers no other way to say "above" or
   * "left" than pairing the axis with `-b`.
   */
  readonly direction?: PaneDirection;
}

/**
 * How the keys are interpreted before tmux delivers them.
 *
 * The default resolves key names, so `\"C-c\"` interrupts rather than typing
 * three characters; `literal` turns that off for text that happens to look
 * like a key name.
 */
export interface SendKeysOptions extends CommandOptions {
  /** Append Enter after the keys. Defaults to true. */
  readonly enter?: boolean;
  /** Send the string literally instead of letting tmux resolve key names. */
  readonly literal?: boolean;
}

/** Options for {@link Pane.pasteBuffer}. */
export interface PasteBufferOptions extends CommandOptions {
  /** Request paste delimiters if the pane's application has enabled bracketed paste. */
  readonly bracketed?: boolean;
}

/** Options for {@link Server.cmd} and the handle-level `cmd`. */
export interface CmdOptions extends CommandOptions {
  /**
   * Address a different target than the handle's own, or `null` for none.
   *
   * A handle sends its own id by default, so `pane.cmd("clock-mode")` addresses
   * that pane. A few tmux commands take no target and reject one.
   */
  readonly target?: string | null;
}

/** Options for joining a pane into another window. */
export interface JoinOptions extends CommandOptions {
  /**
   * Which side of the target the joined pane takes.
   *
   * The same four choices `SplitOptions.direction` gives, for the same
   * reason: tmux reaches "above" and "left" only by pairing the axis with
   * `-b`.
   */
  readonly direction?: PaneDirection;
}

/** Options for writing a tmux option. */
export interface SetOptionOptions extends CommandOptions {
  /** Append to the option's current value rather than replacing it. */
  readonly append?: boolean;
}

/**
 * Which part of a pane is read, and in what form.
 *
 * A capture reads what the pane is showing, not what the program in it
 * intended: a redrawn screen and a scrolled-off line are both gone.
 */
export interface CaptureOptions extends CommandOptions {
  /**
   * Capture the screen saved underneath a full-screen program, tmux's `-a`.
   *
   * Not what that program is displaying — an ordinary capture already reads
   * that, because the program's display is the pane's visible grid. tmux saves
   * the *normal* screen when a program switches to the alternate one
   * (`screen_alternate_on` copies the grid into `saved_grid`, which is what
   * `-a` reads), so this answers with what an editor or a pager is covering
   * up, not with the editor or the pager.
   *
   * It exists only while such a program is running: tmux frees the saved grid
   * when the program leaves the alternate screen, and fails with "no alternate
   * screen" whenever there is nothing on it.
   */
  readonly alternateScreen?: boolean;
  /**
   * Last row to capture. Zero is the top visible row, negative offsets reach
   * into history, and `"-"` means the end of the visible pane.
   */
  readonly end?: number | "-";
  /**
   * Keep the escape sequences that colour and style the text, tmux's `-e`.
   *
   * Off by default, which reads the characters alone. On, the result is what a
   * terminal would render rather than what a person would read, so it is for
   * reproducing a display rather than for matching against.
   */
  readonly escapeSequences?: boolean;
  /** Join wrapped lines, matching tmux's `-J`. */
  readonly joinWrapped?: boolean;
  /** First line to capture. Negative offsets reach into scrollback history, and `"-"` means the start of history. */
  readonly start?: number | "-";
}

/** Limits for a plain-text read through {@link Pane.captureBounded}. */
export interface BoundedCaptureOptions extends Pick<CommandOptions, "signal" | "timeoutMs"> {
  /** Maximum UTF-8 bytes in the native grid response. */
  readonly byteLimit: number;
  /** Last row; omits `"-"` because bounded reads clamp by `lineLimit` and `byteLimit`. */
  readonly end?: number;
  /** Join wrapped lines, matching tmux's `-J`. */
  readonly joinWrapped?: boolean;
  /** Maximum physical rows to read, before joining wrapped lines. */
  readonly lineLimit: number;
  /** First row; omits `"-"` because bounded reads clamp by `lineLimit` and `byteLimit`. */
  readonly start?: number;
}

/** Text and range returned by {@link Pane.captureBounded}. */
export interface BoundedGridCapture {
  readonly byteClamped: boolean;
  readonly lines: readonly string[];
  readonly range: {
    readonly clamped: boolean;
    readonly end: number | undefined;
    readonly start: number | undefined;
  };
}

/** Select which fields must agree across successive visible pane samples. */
export type PaneStabilityMetric = "visible-text" | "visible-text-and-geometry";

/** Timing and state selection for {@link Pane.waitForStable}. */
export interface PaneStabilityOptions {
  readonly metric: PaneStabilityMetric;
  /** Minimum span of agreeing samples, in milliseconds. */
  readonly stableForMs: number;
  /** Overall deadline in milliseconds. Defaults to 30,000. */
  readonly timeoutMs?: number;
  /** Delay between samples when there is no output to wake a read. Defaults to 100 ms. */
  readonly pollIntervalMs?: number;
  readonly signal?: AbortLike;
}

/** The read of a visible pane that completed a stability wait. */
export interface PaneStabilitySample {
  readonly target: PaneRef;
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
  /** Bounds of the native read on this process's monotonic clock. */
  readonly startedMonotonicMs: number;
  readonly completedMonotonicMs: number;
}

/** One capture's literal text lookup, with text admission and retained-match bounds. */
export interface LocateTextOptions extends CaptureOptions {
  /** Positive safe integer; defaults to 1024 retained matches. */
  readonly maxMatches?: number;
  /** Positive safe integer; defaults to 1,048,576 UTF-16 code units, including joined newlines. */
  readonly maxTextCodeUnits?: number;
}

/** Zero-based UTF-16 positions in the returned capture lines joined with LF. Ends are exclusive. */
export interface TextLocation {
  readonly startUtf16: number;
  readonly endUtf16: number;
  readonly startLineIndex: number;
  readonly startLineOffsetUtf16: number;
  readonly endLineIndex: number;
  readonly endLineOffsetUtf16: number;
}

/** An immutable sample owned by a locator result, without live actions or observer continuity. */
export interface TextLocatorObservation {
  readonly kind: "sampled_text";
  readonly target: PaneRef;
  readonly lines: readonly string[];
  readonly capture: Readonly<
    Pick<CaptureOptions, "start" | "end" | "alternateScreen" | "escapeSequences" | "joinWrapped">
  >;
  /** This controller's monotonic clock, before dispatch and after receipt. */
  readonly startedMonotonicMs: number;
  readonly completedMonotonicMs: number;
}

/** Evidence that the selected fields agreed across an interval of sampled reads. */
export interface PaneStability {
  readonly metric: PaneStabilityMetric;
  /** Span from completion of the first agreeing read to the start of the last. */
  readonly observedStableMs: number;
  readonly observation: PaneStabilitySample;
}

interface TextLocatorResultBase {
  readonly observation: TextLocatorObservation;
  readonly literal: string;
  readonly matches: readonly TextLocation[];
  /** Exact unless truncated; then includes the one additional match establishing overflow. */
  readonly matchCountAtLeast: number;
  readonly truncated: boolean;
}

/** Only a unique result exposes a strict single match. */
export type TextLocatorResult = TextLocatorResultBase &
  (
    | { readonly status: "missing"; readonly match?: never }
    | { readonly status: "unique"; readonly match: TextLocation }
    | { readonly status: "ambiguous"; readonly match?: never }
  );

/** Match the presence or absence of literal text in the sampled screen. */
export type PaneCapturePredicate =
  | { readonly present: string; readonly absent?: never }
  | { readonly absent: string; readonly present?: never };

/** Screen selection and rendering for a pane observation. */
export type PaneCapturePolicy = Pick<
  CaptureOptions,
  "alternateScreen" | "end" | "escapeSequences" | "joinWrapped" | "start"
>;

/** An immutable capture and the time interval in which it was read. */
export interface PaneCaptureObservation {
  readonly capture: Readonly<PaneCapturePolicy>;
  readonly lines: readonly string[];
  /** Unix milliseconds after the capture returned. */
  readonly observedAt: number;
  readonly paneId: PaneId;
  /** Unix milliseconds before starting this capture. */
  readonly startedAt: number;
}

/** Timing and capture policy for {@link Pane.waitForCapture}. */
export interface PaneCaptureWaitOptions {
  readonly capture?: PaneCapturePolicy;
  /** Minimum delay between reads. A positive timer-safe integer, default 100 ms. */
  readonly pollIntervalMs?: number;
  readonly signal?: AbortLike;
  /** Whole wait deadline. A positive timer-safe integer, default 30 seconds. */
  readonly timeoutMs?: number;
}

/** Which physical rows to read, with tmux's history-entry times. */
export type CaptureRowsOptions = Omit<CaptureOptions, "joinWrapped">;

/** One physical display row from {@link Pane.captureRows}. */
export interface CapturedRow {
  /** Seconds since the Unix epoch when tmux moved the row to history, or null when unavailable. */
  readonly historyEnteredAt: number | null;
  /** The row's text, without the timestamp prefix. */
  readonly text: string;
}

/** Limits for a diagnostic cell read. */
export interface CaptureCellsOptions extends CommandOptions {
  /** Bound the whole export, including history. Defaults to 16,384 and admits at most 65,536 cells. */
  readonly maxCells?: number;
}

/** The name and encoded value tmux reports for a grid colour. */
export interface PaneCellColour {
  readonly name: string;
  readonly value: number;
}

/** OSC 8 hyperlink values from one cell. tmux's ambiguous `NONE` sentinel is retained verbatim. */
export interface PaneCellLink {
  readonly uri: string;
  readonly id: string;
}

/** A terminal cell sampled from the pane application's grid. Its array offset is its terminal column. */
export interface PaneCell {
  readonly glyph: string;
  /** Columns used by the glyph. A continuation occupies its array column with width zero. */
  readonly width: number;
  readonly continuation: boolean;
  /** The glyph's width extends past the right edge of this sample. */
  readonly clipped: boolean;
  readonly flags: number;
  readonly attributes: number;
  readonly foreground: PaneCellColour;
  readonly background: PaneCellColour;
  readonly underline: PaneCellColour;
  readonly link: PaneCellLink;
}

/** One immutable reading of the pane application's grid, in screen order. */
export interface PaneCellCapture {
  readonly target: PaneRef;
  readonly columns: number;
  readonly rows: readonly (readonly PaneCell[])[];
  readonly alternateScreen: boolean;
  /** Prefix rows tmux exported and the parser discarded. */
  readonly historyRows: number;
}

/** How a paste buffer is written to a file. */
export interface SaveBufferOptions extends CommandOptions {
  /** Append to the file rather than replacing it, tmux's `-a`. */
  readonly append?: boolean;
}

/** Which hook table the binding is written to, and whether it replaces or adds. */
export interface SetHookOptions extends CommandOptions {
  /**
   * Append with tmux's `-a`. Built-in hooks gain another command. For an
   * `@` user hook, tmux concatenates the supplied text with its scalar value.
   */
  readonly append?: boolean;
}

/**
 * Where a window is moved to, and what happens if something is already there.
 *
 * Moving is not linking: the window leaves the session it was in.
 */
export interface MoveWindowOptions extends CommandOptions {
  /** Destination index; tmux picks the next free one when omitted. */
  readonly index?: number;
  /**
   * Destination session; the window stays in its own session when omitted.
   *
   * Omitted means this window's session, not tmux's current one — tmux reads a
   * destination of `:3` as index 3 of whichever session it happens to consider
   * current, which is rarely the one a caller holding this window means.
   *
   * A {@link Session} handle is checked against this window's server before
   * the command runs. A string is not: a tmux id means something else on every
   * other daemon, and only a handle carries which one it came from.
   */
  readonly session?: Session | string;
}

/**
 * How far a pane boundary moves, and in which direction.
 *
 * A resize takes the space from a neighbour, so a pane with none on that side
 * cannot grow that way.
 */
export interface ResizeOptions extends CommandOptions {
  /**
   * Adjust by `amount` cells in this direction instead of setting a size.
   *
   * The relative form tmux offers as `-U`, `-D`, `-L`, and `-R`. Give it with
   * `amount`; `width` and `height` set an absolute size and are separate.
   */
  readonly direction?: ResizeAdjustmentDirection;
  /** How many cells to adjust by. Defaults to one. Needs `direction`. */
  readonly amount?: number;
  readonly height?: number;
  readonly width?: number;
}

/**
 * How far a window's own size moves, or what it is set to outright.
 *
 * Resizing a window has a side effect: tmux sets that window's `window-size`
 * option to `manual`, so it stops following the attached clients' terminals
 * until the option is put back.
 */
export interface ResizeWindowOptions extends ResizeOptions {
  /**
   * Grow to the largest size its attached clients allow, tmux's `-A`.
   *
   * A window with no client attached has no size to grow to, so this leaves
   * it where it is rather than failing.
   */
  readonly largest?: boolean;
  /** Shrink to the smallest size its attached clients allow, tmux's `-a`. */
  readonly smallest?: boolean;
}

/**
 * Where the shell command runs, and whether the call waits for it.
 *
 * The command runs on the machine the tmux *server* is on, not the caller's.
 */
export interface RunShellOptions extends CommandOptions {
  /** Pane the command's `#{pane_*}` formats resolve against. */
  readonly target?: string | null;
}

/**
 * Where a program runs.
 *
 * Uses a detached session, a background window in `from`'s session, or a split
 * beside `from`.
 */
export type ProgramPlacement = "session" | "split" | "window";

/**
 * Where a program started by {@link Server.spawn} runs, and what it gets.
 *
 * The program gets a pane of its own and a real terminal, on the machine the
 * tmux server is on. stderr shares the screen with stdout, and without `input`
 * the terminal is its stdin, so a program that pages or prompts (`git log`,
 * `sudo`) waits for keys as it would in a terminal.
 *
 * It gets the tmux server's environment with the `PATH` of this process, or of
 * {@link ServerOptions.environment}. An `sh` passes that on: it resets `IFS` and
 * `OPTIND`, sets `PPID`, and can drop a name that is no shell variable's, such
 * as `a-b`. {@link SpawnOptions.environment} passes each of them unchanged.
 */
export interface SpawnOptions {
  /**
   * The pane to run beside.
   *
   * Starts in its current directory, session, and tmux environment; variables
   * exported only inside its shell are not inherited.
   */
  readonly from?: Pane;
  /**
   * `"session"`, the default without `from`, is a detached session of the
   * program's own. With `from`, `"window"`, the default, is a background
   * window of that pane's session, and `"split"` splits that pane, leaving
   * focus where it was.
   */
  readonly placement?: ProgramPlacement;
  /**
   * Leave the pane in place once the program has ended, showing its output,
   * for a person to read; it is theirs to close. A kept split closes at the
   * next key pressed in it. {@link Program.kill} and `await using` still end
   * a running program.
   */
  readonly keep?: boolean;
  /**
   * The program's stdin, as bytes or UTF-8 text. It is written to a private
   * file the program reads, so it passes through no shell or tmux command,
   * and the terminal stays the program's output. Needs the tmux server on
   * this machine, as `stream` does.
   */
  readonly input?: string | Uint8Array;
  /**
   * Lease timeout in milliseconds before tmux ends the program.
   *
   * Renewed every third of this period; minimum 1000, default 60000, or `null`
   * to outlive this process. Removes the pane unless `keep` is set. An event
   * loop stall longer than this ends the program too. tmux drops the lease if
   * the client attached at the last renewal goes away with this process.
   */
  readonly orphanAfterMs?: number | null;
  /**
   * Directory the program starts in, taken as a literal path. Defaults to this
   * process's current directory, or the `from` pane's. One that cannot be
   * entered means the program never runs: see {@link ProgramStartError}.
   */
  readonly startDirectory?: string;
  /**
   * Variables added to the program's environment. They reach tmux as command
   * arguments, which `ps` on this machine shows while the command runs; pass a
   * secret through `input` instead. tmux replaces a `PATH` passed that way with
   * its client's, so the wrapper sets this one itself before finding `argv[0]`.
   */
  readonly environment?: Readonly<Record<string, string>>;
  /** Terminal width in columns, for `"session"`. Defaults to tmux's `default-size`. */
  readonly width?: number;
  /** Terminal height in rows, for `"session"`. Defaults to tmux's `default-size`. */
  readonly height?: number;
  /**
   * Lines of scrollback kept for {@link Program.output}, for `"session"`, up to
   * tmux's 2147483647. Defaults to 100000. When older lines scroll out,
   * {@link Program.output} and {@link Server.run} report `lostStart`.
   * The capture keeps at most this many rows plus the visible screen.
   */
  readonly historyLimit?: number;
  /**
   * Copy the program's terminal output for {@link Program.stream} and
   * {@link Program.streamBytes}. The tmux server needs access to the copy in
   * this process's temporary directory.
   */
  readonly stream?: boolean;
  /**
   * Stops program setup before it starts.
   *
   * Removes the pane and rejects with {@link TmuxTransportError} (`cancelled`),
   * whose `delivery` is `"not_started"`, `"indeterminate"`, or `"replied"` if the
   * program had started. Its message names a pane that may remain. Once
   * {@link Server.spawn} returns, the caller owns stopping the program.
   */
  readonly signal?: AbortLike;
  /**
   * Cap copied output in bytes before UTF-8 decoding. If output exceeds the
   * cap, {@link Program.streamBytes} yields the byte prefix and
   * {@link Program.stream} yields complete characters from it. The iterator
   * then throws {@link StreamLimitError} and the program runs on. No limit by
   * default, and the temporary directory may be memory-backed.
   */
  readonly maxStreamBytes?: number;
}

/** How long {@link Server.run} lets a program run, and how to stop it early. */
export interface RunOptions extends Omit<SpawnOptions, "maxStreamBytes" | "stream"> {
  /**
   * Capture stderr into a separate private file and return it as `stderr`.
   *
   * Keeps `output` stdout-only; requires the tmux server on this machine.
   */
  readonly separateStderr?: boolean;
  /**
   * Most bytes of stderr to return with `separateStderr`: the last the program
   * wrote. From 1 to 268435456, and 1048576 by default. When stderr was
   * longer, {@link ProgramResult.stderrLostStart} is set. The file holds all
   * of it until the run ends, in this process's temporary directory, which
   * may be memory-backed.
   *
   * versionadded: 0.1.10
   */
  readonly maxStderrBytes?: number;
  /**
   * Stop the program after this many milliseconds and report what it printed
   * with `timedOut` set. Counted once the program has started. A positive
   * timer-safe integer; no limit by default.
   */
  readonly timeoutMs?: number;
  /**
   * Stop the program when this fires.
   *
   * Rejects with {@link TmuxTransportError} (`cancelled`), carrying the
   * signal's reason as `cause` (`delivery: "written"` once started;
   * `"not_started"` or `"indeterminate"` before start; see
   * {@link SpawnOptions.signal}).
   */
  readonly signal?: AbortLike;
}

/** Options for {@link Program.stream} and {@link Program.streamBytes}. */
export interface ProgramStreamOptions {
  /** Ends the stream; the program runs on. */
  readonly signal?: AbortLike;
}

/** Options for {@link Program.wait}. */
export interface ProgramWaitOptions {
  /** Stops the wait; the program runs on. */
  readonly signal?: AbortLike;
  /** Maximum time to wait. A positive timer-safe integer; no limit by default. */
  readonly timeoutMs?: number;
}

/** Options for {@link Pane.waitForCommand}. */
export interface CommandWaitOptions extends ProgramWaitOptions {
  /**
   * Command line to type into the shell with Enter once armed.
   *
   * Without it, waits for the next command to finish, whoever typed it.
   */
  readonly send?: string;
}

/**
 * How a program ended: an exit status or the signal that ended it.
 *
 * One of the two is set, as for a Node child process: `exitCode` for a program
 * that exited, `signalCode` for one a signal ended. A program
 * {@link Server.run} or {@link Server.spawn} started runs under an `sh`, which
 * cannot tell a signal's death from the program exiting with 128 plus that
 * signal's number, so a program's own `exit 130` reads as `"SIGINT"`, as that
 * status means by convention.
 */
export interface ProgramExit {
  /** The exit status, or null when a signal ended the process. */
  readonly exitCode: number | null;
  /** The signal that ended the process, such as `"SIGKILL"`, or null. */
  readonly signalCode: string | null;
}

/** The screen and scrollback at the time of a {@link Program.output} call. */
export interface ProgramOutput {
  /** What tmux rendered, with wrapped lines joined. */
  readonly text: string;
  /** Whether the program had ended when tmux read the screen; a child of it can still write. */
  readonly ended: boolean;
  /** Whether the first lines scrolled past the history limit; always true with a limit of 0. */
  readonly lostStart: boolean;
  /**
   * Whether the last rows may be missing. True if the program ended without its end mark, on
   * the alternate screen, which hides the main screen's, or in a pane that was made lower, for
   * which tmux deletes the rows below the cursor. Always false while it runs.
   */
  readonly lostEnd: boolean;
}

/** What {@link Server.run} reports once the program has ended or been stopped. */
export interface ProgramResult extends ProgramExit {
  /**
   * Terminal output including scrollback, with wrapped lines joined.
   *
   * Control bytes such as NUL are dropped; use {@link Program.streamBytes} for
   * raw copied bytes.
   */
  readonly output: string;
  /**
   * The program's stderr as UTF-8 text, including a leading U+FEFF, when `separateStderr` was set.
   *
   * It holds at most the last `maxStderrBytes` bytes.
   */
  readonly stderr?: string;
  /**
   * Whether `stderr` lacks its start, which was longer than `maxStderrBytes`.
   * Set when `separateStderr` was.
   *
   * versionadded: 0.1.10
   */
  readonly stderrLostStart?: boolean;
  /** Whether the program exited with status 0. */
  readonly success: boolean;
  /** Whether `timeoutMs` stopped the program; its exit fields are then null. */
  readonly timedOut: boolean;
  /**
   * Whether `output` lacks its start, which scrolled past `historyLimit`. Always true with
   * `from` a session whose `history-limit` is 0.
   */
  readonly lostStart: boolean;
  /**
   * Whether `output` may be missing trailing bytes.
   *
   * True when the pane disappeared before readback, SIGKILL left completion
   * unproven, the program ended on the alternate screen, which hides the main
   * screen's last rows, or the pane was made lower, for which tmux deletes the
   * rows below the cursor; false on timeout (where `timedOut` is true).
   */
  readonly lostEnd: boolean;
}

/**
 * How the condition is decided: by running it, or by expanding it.
 *
 * By default tmux runs it with `/bin/sh` and reads the exit status. Asked to
 * treat it as a format instead, tmux expands it and counts it true when the
 * result is neither empty nor zero — no shell, and no process.
 */
export interface IfShellOptions extends CommandOptions {
  /** Command to run when the condition fails. */
  readonly otherwise?: string;
  /** Treat the condition as a tmux format rather than a shell command. */
  readonly format?: boolean;
  readonly target?: string | null;
}

/**
 * Whether a pane whose process is still alive may be restarted.
 *
 * Without it tmux refuses rather than killing what is running.
 */
export interface RespawnOptions extends CommandOptions {
  /** Replace a target that is still running rather than only a dead one. */
  readonly kill?: boolean;
  /** Literal working directory for the restarted command. */
  readonly startDirectory?: string;
  /**
   * Variables to set in the respawned process, tmux's `-e`.
   *
   * Each pair is passed as its own flag, so a value containing `=` arrives
   * whole rather than being split at the first one.
   */
  readonly environment?: Readonly<Record<string, string>>;
}

/**
 * Size, placement and lifetime of a popup, which floats over the window
 * rather than taking space from it.
 *
 * A popup is displayed on a target client rather than in the window, so it
 * needs one attached to be seen at all.
 */
export interface PopupOptions extends CommandOptions {
  readonly directory?: string;
  /** Close the popup when its command exits. */
  readonly closeOnExit?: boolean;
  readonly height?: string;
  readonly width?: string;
}

/**
 * One selectable line of a menu: its label, its shortcut, and what it runs.
 *
 * A separator is not one of these — see {@link MenuItem}.
 */
export interface MenuEntry {
  /** Single-character shortcut tmux binds to this entry. */
  readonly key: string;
  readonly command: string;
  readonly name: string;
}

/**
 * A menu entry, or a horizontal rule.
 *
 * tmux spells a separator as one empty argument rather than a name/key/command
 * triple, so modelling it as a distinct value keeps callers from fabricating
 * empty fields that tmux would reject.
 */
export type MenuItem = MenuEntry | "separator";

/** The next frame starts a new observation epoch for this reason. */
export type PaneScreenResetReason =
  | "initial"
  | "geometry"
  | "pane-process"
  | "reconnect"
  | "sample-gap";

/** One immutable, text-only observation of a pane's visible screen. */
export interface PaneScreenFrame {
  readonly paneId: PaneId;
  readonly daemon: DaemonIdentity;
  /** Increases on each reset. */
  readonly epoch: number;
  /** Increases among frames emitted by the same stream. */
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly lines: readonly string[];
  readonly reset?: PaneScreenResetReason;
}

/** Poll cadence, cancellation, and retry budget for one pane observer. */
export interface WatchPaneScreenOptions {
  /** Time between captures in milliseconds. Defaults to 250. */
  readonly intervalMs?: number;
  /** Retry count after a transport loss or inconsistent sample. Defaults to three. */
  readonly reconnectAttempts?: number;
  /** Deadline per capture. Defaults to the server's deadline or five seconds. */
  readonly timeoutMs?: number;
  readonly signal?: AbortLike;
}

/** A pull-based stream with one pending read at a time. */
export interface PaneScreenStream
  extends AsyncIterableIterator<PaneScreenFrame, undefined>, AsyncDisposable {
  /** Interrupt the pending read and stop sampling. */
  close(): Promise<void>;
  return(): Promise<IteratorResult<PaneScreenFrame, undefined>>;
}

/**
 * What the interactive chooser shows and what selecting a row runs.
 *
 * The chooser takes over a client's pane until it is dismissed, so this
 * needs an attached client to be visible at all.
 */
export interface ChooseTreeOptions extends CommandOptions {
  readonly sessionsOnly?: boolean;
  readonly windowsOnly?: boolean;
}

export type { OptionScope } from "./constants.js";

/** The server, session, window, or pane table that holds a hook. */
export type HookScope = OptionScopeValue;

// <libtmux-generated-hook-names>
interface ScopeHookNames {
  readonly server: ScopeHookNames["session"] | ScopeHookNames["window"];
  readonly session:
    | "after-bind-key"
    | "after-capture-pane"
    | "after-copy-mode"
    | "after-display-message"
    | "after-display-panes"
    | "after-kill-pane"
    | "after-list-buffers"
    | "after-list-clients"
    | "after-list-keys"
    | "after-list-panes"
    | "after-list-sessions"
    | "after-list-windows"
    | "after-load-buffer"
    | "after-lock-server"
    | "after-new-session"
    | "after-new-window"
    | "after-paste-buffer"
    | "after-pipe-pane"
    | "after-queue"
    | "after-refresh-client"
    | "after-rename-session"
    | "after-rename-window"
    | "after-resize-pane"
    | "after-resize-window"
    | "after-save-buffer"
    | "after-select-layout"
    | "after-select-pane"
    | "after-select-window"
    | "after-send-keys"
    | "after-set-buffer"
    | "after-set-environment"
    | "after-set-hook"
    | "after-set-option"
    | "after-show-environment"
    | "after-show-messages"
    | "after-show-options"
    | "after-split-window"
    | "after-swap-window"
    | "after-unbind-key"
    | "alert-activity"
    | "alert-bell"
    | "alert-silence"
    | "client-active"
    | "client-attached"
    | "client-closed"
    | "client-created"
    | "client-dark-theme"
    | "client-detached"
    | "client-focus-in"
    | "client-focus-out"
    | "client-light-theme"
    | "client-resized"
    | "client-session-changed"
    | "command-error"
    | "marked-pane-changed"
    | "session-added-to-group"
    | "session-closed"
    | "session-created"
    | "session-removed-from-group"
    | "session-renamed"
    | "session-window-changed"
    | "window-linked"
    | "window-unlinked";
  readonly window:
    | "pane-activity"
    | "pane-bell"
    | "pane-command-finished"
    | "pane-command-started"
    | "pane-created"
    | "pane-died"
    | "pane-exited"
    | "pane-focus-in"
    | "pane-focus-out"
    | "pane-mode-changed"
    | "pane-mode-entered"
    | "pane-mode-exited"
    | "pane-moved"
    | "pane-prompt-closed"
    | "pane-prompt-opened"
    | "pane-resized"
    | "pane-set-clipboard"
    | "pane-shell-prompt"
    | "pane-title-changed"
    | "window-closed"
    | "window-created"
    | "window-layout-changed"
    | "window-pane-changed"
    | "window-renamed"
    | "window-resized"
    | "window-unzoomed"
    | "window-zoomed";
  readonly pane:
    | "pane-activity"
    | "pane-bell"
    | "pane-command-finished"
    | "pane-command-started"
    | "pane-created"
    | "pane-died"
    | "pane-exited"
    | "pane-focus-in"
    | "pane-focus-out"
    | "pane-mode-changed"
    | "pane-mode-entered"
    | "pane-mode-exited"
    | "pane-moved"
    | "pane-prompt-closed"
    | "pane-prompt-opened"
    | "pane-resized"
    | "pane-set-clipboard"
    | "pane-shell-prompt"
    | "pane-title-changed";
}
// </libtmux-generated-hook-names>

/** A built-in hook available at a scope on at least one supported tmux release. */
export type NativeHookName<Scope extends HookScope = HookScope> = ScopeHookNames[Scope];

/** A built-in hook or a user hook named with tmux's `@` prefix. */
export type HookName<Scope extends HookScope = HookScope> = NativeHookName<Scope> | `@${string}`;

/** A hook name or one indexed element of a built-in hook. */
export type HookBindingName<Scope extends HookScope = HookScope> =
  | HookName<Scope>
  | `${NativeHookName<Scope>}[${bigint}]`;

/**
 * List built-in hooks a tmux release can store at a scope.
 *
 * The server scope includes tmux's global session and global window tables.
 * Pass the version from `server.version()` for a running server. On tmux 3.8 or newer,
 * user hooks appear in the matching handle's `showHooks()`.
 *
 * ```ts
 * import { hookNames } from "libtmux";
 * const paneHooks = hookNames("pane", await server.version());
 * if (paneHooks.includes("pane-title-changed")) {
 *   const command = "display-message 'title changed'";
 *   await pane.setHook("pane-title-changed", command);
 * }
 * ```
 */
export function hookNames<Scope extends HookScope>(
  scope: Scope,
  version: TmuxVersion | string,
): readonly NativeHookName<Scope>[] {
  return nativeHookNames(scope, version);
}

/** An application event name accepted by tmux's `set-hook -E`. */
export type UserEventName = `@${string}`;

/** The native filter and deadline for a one-shot event wait. */
export interface EventWaitOptions extends Pick<CommandOptions, "signal" | "timeoutMs"> {
  /** A tmux format evaluated against the event. A false answer leaves the waiter armed. */
  readonly filter?: string;
  /** Use line fields when every value fits on one line. Defaults to raw lines. */
  readonly payload?: "fields" | "raw";
}

/** Event output from a completed native wait. */
export interface HookEvent {
  readonly name: string;
  /**
   * The final sorted block of fields, including unrecognized keys and empty values.
   * Use for payloads with one line per value and the same keys in every event.
   * Multiline values can resemble field boundaries. See `lines` for the wire text.
   */
  readonly fields: ReadonlyMap<string, string> | undefined;
  /** The lines tmux printed, including any events the native filter rejected. */
  readonly lines: readonly string[];
}

/** A single native event waiter registered on the daemon. */
export interface ArmedEventWait extends AsyncDisposable {
  /**
   * Resolves with the native waiter reply. A matched event normally ends the
   * wait. A force-wake can return earlier rejected events. Cancellation
   * rejects with a transport error.
   */
  readonly result: Promise<HookEvent>;
  /** Cancel the pending wait and wait for its transport to close. */
  close(): Promise<void>;
}

/** The target whose tmux identity becomes the user event's payload. */
export interface EventFireOptions extends Omit<CommandOptions, "stdin"> {
  /** Omit to use tmux's current target. */
  readonly target?: PaneIdInput | WindowIdInput | SessionIdInput;
}

/** The hook table that stores a monitor. */
export type FormatMonitorScope =
  | { readonly scope: "server" }
  | { readonly scope: "session"; readonly target: SessionIdInput }
  | { readonly scope: "window"; readonly target: WindowIdInput }
  | { readonly scope: "pane"; readonly target: PaneIdInput };

/** The target whose format tmux samples in the scope's session context. */
export type FormatMonitorTarget =
  | "session"
  | "panes"
  | "windows"
  | { readonly pane: PaneIdInput }
  | { readonly window: WindowIdInput };

/** The expression to sample, and whether all changes or only true changes fire. */
export interface FormatMonitorDefinition {
  readonly format: string;
  readonly target: FormatMonitorTarget;
  /** In true mode an empty string and `"0"` do not fire. */
  readonly when?: "change" | "true";
}

/** Register a format monitor in a hook table. Defaults to the global session table. */
export interface CreateFormatMonitorOptions
  extends FormatMonitorDefinition, Omit<CommandOptions, "stdin"> {
  readonly at?: FormatMonitorScope;
}

/** One stored monitor, including monitors created by other tools. */
export interface FormatMonitorInfo {
  readonly name: UserEventName;
  readonly format: string;
  readonly target: FormatMonitorTarget;
  /** Undefined when tmux cannot report which rule was used for a borrowed monitor. */
  readonly when?: "change" | "true";
  /** Number of samples that caused tmux to fire this monitor's event. */
  readonly fireCount: number;
}

/** The previous and new sample with tmux's target attribution. */
export interface FormatMonitorChange {
  readonly last: string;
  readonly value: string;
  readonly pane?: PaneId;
  readonly session?: SessionId;
  readonly window?: WindowId;
  readonly windowIndex?: number;
}

/** A one-shot wait for a sampled change on an owned monitor. */
export interface ArmedMonitorWait extends AsyncDisposable {
  readonly result: Promise<FormatMonitorChange>;
  close(): Promise<void>;
}

/** One monitor in the connected tmux daemon, owned by its creator. */
export interface FormatMonitor extends AsyncDisposable {
  readonly name: UserEventName;
  /** Register a wait before making the change to observe. */
  arm(options?: Pick<CommandOptions, "signal" | "timeoutMs">): Promise<ArmedMonitorWait>;
  /** Replace the definition at the same scope and start a new sample baseline. */
  replace(definition: FormatMonitorDefinition): Promise<void>;
  /** Cancel its waits and remove the monitor. Safe to call more than once. */
  close(): Promise<void>;
}

/**
 * The tmux version a server is running.
 *
 * `raw` is tmux's own string, kept verbatim because a development build can
 * report forms such as `next-3.8` that the parsed fields flatten.
 */
export interface TmuxVersion {
  readonly major: number;
  readonly minor: number;
  readonly raw: string;
  readonly suffix: string;
}

/** The version a new session would use, and which tmux reported it. */
export interface TmuxVersionProbe {
  readonly source: "daemon" | "executable";
  readonly version: TmuxVersion;
}

/** Environments live at server (global) or session scope, as hooks do. */
export type EnvironmentScope = "server" | "session";

/**
 * A variable's state in a tmux environment.
 *
 * `null` is tmux's `-NAME`: the variable is present and marked for removal from
 * the environment of any process tmux starts. Absent from the map is the third
 * state, and means tmux carries no entry at all.
 */
export type EnvironmentValue = string | null;

/** Options for writing a tmux environment variable. */
export interface SetEnvironmentOptions extends CommandOptions {
  /** Expand tmux format strings in the value, matching tmux's `-F`. */
  readonly expandFormat?: boolean;
  /** Keep the variable out of `show-environment` output, matching tmux's `-h`. */
  readonly hidden?: boolean;
}

/**
 * A relative direction, or any window target tmux accepts.
 *
 * The intersection keeps the three literals in autocomplete instead of letting
 * the bare `string` swallow them.
 */
export type WindowTarget = "last" | "next" | "previous" | (string & Record<never, never>);

/**
 * tmux control-mode notifications, parsed into a discriminated union.
 *
 * Event names are tmux's own, verbatim and without the leading `%`, so they
 * grep against tmux(1) and the control-mode protocol. Field names are this
 * package's, so they read like the rest of the API. That is the same line
 * `format` draws: tmux's vocabulary for tmux's data, ours for our shape.
 */

/**
 * A pane produced output.
 *
 * One kind whichever way tmux wrote it. Under {@link WatchOptions.pauseAfterSeconds}
 * tmux writes `%extended-output` rather than `%output` for every pane, and a
 * caller that had to rename its own event on enabling a safety knob would find
 * out by receiving nothing at the moment backpressure began.
 */
export interface TmuxOutputEvent {
  /**
   * Milliseconds tmux held this data before writing it, where it reported one.
   *
   * Present only under {@link WatchOptions.pauseAfterSeconds}, which is what
   * asks tmux to report it, and rising is how a consumer notices it is falling
   * behind before tmux pauses the pane.
   */
  readonly age?: number;
  /**
   * Unescaped bytes received in this notification, when
   * {@link ConnectionOptions.outputBytes} is enabled. This subscriber owns the
   * buffer. UTF-8 carry can make its boundaries differ from `data`.
   */
  readonly bytes?: Uint8Array;
  readonly data: string;
  readonly kind: "output";
  /** This observer's attachment number, present with `bytes`. Reconnecting advances it. */
  readonly outputEpoch?: number;
  /** Connection-wide raw-output ordinal, starting at one before any subscriber’s queue can drop it. */
  readonly outputSequence?: number;
  readonly paneId: PaneId;
}

/** A window was added, closed, or linked into or out of a session. */
export interface TmuxWindowLifecycleEvent {
  readonly kind: "window-add" | "window-close" | "unlinked-window-add" | "unlinked-window-close";
  readonly windowId: WindowId;
}

/** A window was renamed. */
export interface TmuxWindowRenamedEvent {
  readonly kind: "window-renamed" | "unlinked-window-renamed";
  readonly name: string;
  readonly windowId: WindowId;
}

/** The active pane of a window changed. */
export interface TmuxWindowPaneChangedEvent {
  readonly kind: "window-pane-changed";
  readonly paneId: PaneId;
  readonly windowId: WindowId;
}

/**
 * A format tmux expands and reports whenever its value changes.
 *
 * ```ts
 * { format: "#{pane_current_command}", name: "cmd", scope: "all-panes" }
 * ```
 *
 * Reports arrive as {@link TmuxSubscriptionEvent}. tmux evaluates every
 * subscription at most once per second, so this reports a change rather than
 * every intermediate value.
 */
export interface FormatSubscription {
  /** A tmux format string. See `FORMATS` in the tmux manual. */
  readonly format: string;
  /**
   * The caller's label, echoed back on every report.
   *
   * Refused when it holds `:`, whitespace, or a control character: the
   * subscribe grammar splits on the colon and the report carries the name
   * unescaped.
   */
  readonly name: string;
  /**
   * What the format is expanded against. Omitted expands once per session.
   *
   * A window or pane id subscribes to that object; `"all-panes"` and
   * `"all-windows"` subscribe to each one in the attached session, reporting
   * separately for each.
   */
  readonly scope?: PaneId | WindowId | "all-panes" | "all-windows";
}

/**
 * A subscribed format expanded to a new value.
 *
 * tmux evaluates a subscription at most once per second and reports only when
 * the value differs from the last report for that object; the first evaluation
 * always reports. `windowId`, `windowIndex` and `paneId` are the object the
 * value was expanded against, and are absent for a session-scope subscription.
 *
 * The value is written raw, so a format expanding to a newline arrives as
 * further lines this parser cannot attribute. Keep a subscribed format on one
 * line.
 */
export interface TmuxSubscriptionEvent {
  readonly kind: "subscription-changed";
  /** The name given when subscribing. */
  readonly name: string;
  readonly paneId?: PaneId;
  readonly sessionId: SessionId;
  /** The expanded format. Empty when the format expanded to nothing. */
  readonly value: string;
  readonly windowId?: WindowId;
  /** The window's index within the session. */
  readonly windowIndex?: number;
}

/**
 * A window's layout changed.
 *
 * `layout` and `visibleLayout` carry whatever tmux hands this connection: on
 * 3.8 and later that is JSON, the same wire form a snapshot's
 * `window_layout` reports (the connection requests it on attach); before
 * 3.8 tmux has only the classic layout string, on both sides. Either is
 * an opaque token to compare for equality, not a grammar to parse.
 */
export interface TmuxLayoutChangeEvent {
  readonly flags: string;
  readonly kind: "layout-change";
  readonly layout: string;
  readonly visibleLayout: string;
  readonly windowId: WindowId;
}

/** The attached session changed, or a session was renamed. */
export interface TmuxSessionEvent {
  readonly kind: "session-changed" | "session-renamed";
  readonly name: string;
  readonly sessionId: SessionId;
}

/** The set of sessions changed. Carries no payload; re-read the server. */
export interface TmuxSessionsChangedEvent {
  readonly kind: "sessions-changed";
}

/** A session's active window changed. */
export interface TmuxSessionWindowChangedEvent {
  readonly kind: "session-window-changed";
  readonly sessionId: SessionId;
  readonly windowId: WindowId;
}

/** Another client switched sessions. */
export interface TmuxClientSessionChangedEvent {
  readonly client: string;
  readonly kind: "client-session-changed";
  readonly name: string;
  readonly sessionId: SessionId;
}

/** Another client detached. */
export interface TmuxClientDetachedEvent {
  readonly client: string;
  readonly kind: "client-detached";
}

/** A pane entered or left a mode such as copy mode. */
export interface TmuxPaneModeChangedEvent {
  readonly kind: "pane-mode-changed";
  readonly paneId: PaneId;
}

/** A paste buffer was written or deleted. */
export interface TmuxPasteBufferEvent {
  readonly buffer: string;
  readonly kind: "paste-buffer-changed" | "paste-buffer-deleted";
}

/**
 * tmux paused or resumed output for a pane that fell behind.
 *
 * This connection auto-resumes every `pause` with `refresh-client -A
 * <pane>:continue` (see {@link WatchOptions.pauseAfterSeconds}).
 * `pause`/`continue` and `off`/`on` are independent tmux pairs: mixing verbs
 * leaves output undelivered, and `off` freezes pty reads for every client.
 */
export interface TmuxPaneFlowEvent {
  readonly kind: "continue" | "pause";
  readonly paneId: PaneId;
}

/** tmux reported a message, or an error in its configuration. */
export interface TmuxMessageEvent {
  readonly kind: "config-error" | "message";
  readonly message: string;
}

/** The control-mode connection is ending. */
export interface TmuxExitEvent {
  readonly kind: "exit";
  readonly reason: string | undefined;
}

/**
 * A notification this version of the package does not model.
 *
 * tmux adds notifications between releases. Rather than drop them, they arrive
 * with their name and raw arguments so a consumer can handle one this package
 * has not caught up with yet.
 */
export interface TmuxUnknownEvent {
  readonly args: readonly string[];
  readonly kind: "unknown";
  readonly name: string;
}

/**
 * The connection dropped and was reopened.
 *
 * Anything tmux reported while it was down was missed; re-read the server if
 * the gap matters.
 */
export interface TmuxReconnectedEvent {
  readonly attempts: number;
  readonly kind: "reconnected";
}

/**
 * The connection dropped and a replacement is being opened.
 *
 * Emitted when the outage starts, where `reconnected` is emitted when tmux has
 * accepted the new attach. A consumer that treats spawning the replacement as
 * the end of the outage starts trusting a connection that is not carrying
 * anything yet — the two events exist so the gap has both of its edges.
 */
export interface TmuxReconnectingEvent {
  readonly attempts: number;
  readonly kind: "reconnecting";
}

// A predicate on one kind can narrow a shared payload only if each kind has its own union member.
type EventByKind<Event extends { readonly kind: string }> = {
  [Kind in Event["kind"]]: Event & { readonly kind: Kind };
}[Event["kind"]];

/**
 * Anything a control-mode connection can deliver, as one discriminated union.
 *
 * tmux pushes these; nothing here asked for them, and they arrive interleaved
 * with command replies. The union is open in practice — an unrecognised
 * notification arrives as {@link TmuxUnknownEvent} rather than being dropped,
 * so a `switch` should still have a default.
 */
export type TmuxEvent =
  | TmuxClientDetachedEvent
  | TmuxClientSessionChangedEvent
  | TmuxExitEvent
  | TmuxLayoutChangeEvent
  | EventByKind<TmuxMessageEvent>
  | TmuxOutputEvent
  | EventByKind<TmuxPaneFlowEvent>
  | TmuxPaneModeChangedEvent
  | EventByKind<TmuxPasteBufferEvent>
  | TmuxReconnectedEvent
  | TmuxReconnectingEvent
  | EventByKind<TmuxSessionEvent>
  | TmuxSessionWindowChangedEvent
  | TmuxSessionsChangedEvent
  | TmuxSubscriptionEvent
  | TmuxUnknownEvent
  | EventByKind<TmuxWindowLifecycleEvent>
  | TmuxWindowPaneChangedEvent
  | EventByKind<TmuxWindowRenamedEvent>;

/**
 * The part of `AbortSignal` this package uses.
 *
 * Typed structurally rather than as the global, because `AbortSignal` comes
 * from the DOM or Node type libraries and naming it would make these public
 * declarations require one. A real `AbortSignal` satisfies it.
 */
export interface AbortLike {
  addEventListener(type: "abort", listener: () => void, options?: { once?: boolean }): void;
  readonly aborted: boolean;
  /**
   * Why the caller abandoned the command, when they said.
   *
   * Carried onto the cancellation error as its `cause`, so `abort(myError)`
   * comes back rather than being replaced by a generic refusal. Optional
   * because the signal is typed structurally; a real `AbortSignal` has it.
   */
  readonly reason?: unknown;
  removeEventListener(type: "abort", listener: () => void): void;
}

/** Options shared by connected servers and event observers. */
export interface ConnectionOptions {
  /**
   * How many events to hold for a consumer that has fallen behind.
   *
   * On overflow the oldest event is dropped and {@link TmuxEventStream.dropped}
   * counts it. Buffering without a bound would let a slow consumer grow the
   * heap until the process dies, which is worse than losing an event.
   */
  readonly bufferSize?: number;
  /** Include owned raw payload bytes on output events. Defaults to false. */
  readonly outputBytes?: boolean;
  /**
   * Raw output payload bytes retained per subscriber, with `outputBytes`.
   * Defaults to 1 MiB. A positive safe integer; the event-count bound also
   * applies. Oversized notifications are discarded whole. This bounds raw
   * buffers, not metadata or total heap usage.
   */
  readonly maxBufferedOutputBytes?: number;
  /** Abort the connection when this signal fires. */
  readonly signal?: AbortLike;
  /**
   * Reopen the connection when it drops unexpectedly.
   *
   * Off by default: a stream that silently reattaches hides a tmux server
   * going away, and a caller that wants to know cannot get the notice back.
   * When enabled, a recovered connection reports itself as a `reconnected`
   * event so a consumer can tell that it missed whatever happened in the gap.
   *
   * A reconnect restores event delivery; commands use separate tmux clients.
   */
  readonly reconnect?: {
    /** Maximum retries per outage. A positive safe integer. */
    readonly attempts: number;
    /** Nonnegative base milliseconds; retry N waits N times this value. Defaults to 50. */
    readonly delayMs?: number;
  };
  /** Session to attach to. Defaults to whichever tmux considers most recent. */
  readonly target?: string;
}

/** Options for {@link Server.connect}. */
export type ConnectOptions = ConnectionOptions;

/** Timing for a whole-server state wait. */
export interface WaitForOptions {
  /** Maximum time to wait. A positive timer-safe integer; defaults to 30 seconds. */
  readonly timeoutMs?: number;
  /** Poll interval for unannounced changes. A positive timer-safe integer; defaults to 250 ms. */
  readonly pollIntervalMs?: number;
}

/** Options for {@link Server.watch}, a notification-only observer. */
export interface WatchOptions extends ConnectionOptions {
  /**
   * Seconds tmux may hold a pane's output before pausing that pane.
   *
   * Off by default, which leaves tmux's remedy for a client that falls behind:
   * at five minutes it drops the connection with "too far behind", losing
   * every other pane and every pending command with it.
   *
   * Set, tmux instead discards what it held for the one pane that fell behind
   * and emits `pause`. The connection asks the pane back and emits `continue`,
   * so the pair records what was missed rather than needing a response.
   */
  readonly pauseAfterSeconds?: number;
  /**
   * Formats to subscribe to, reported as {@link TmuxSubscriptionEvent}.
   *
   * A subscription belongs to one control client, so these are re-issued after
   * a reconnect; without that a recovered connection would stop reporting.
   */
  readonly subscriptions?: readonly FormatSubscription[];
}

/** Timing and cancellation for an armed pane text match. */
export interface PaneTextMatchOptions {
  /** Cancel while arming or matching and leave the stream open. */
  readonly signal?: AbortLike;
  /** Time to attach and match. A positive timer-safe integer, default 30 seconds. */
  readonly timeoutMs?: number;
}

/** A text match ready to receive pane output. */
export interface ArmedPaneTextMatch {
  /** The decoded notification that completed the match. */
  readonly matched: Promise<TmuxOutputEvent>;
}

/**
 * A live stream of tmux control-mode events.
 *
 * Async iterable and async disposable, so `await using` ends the connection on
 * scope exit even when the loop throws. The events are consumed, not replayed,
 * so a stream is iterated once.
 */
export interface TmuxEventStream extends AsyncDisposable {
  /**
   * Take the single reader. Its `return()` ends pending reads and waits for
   * cleanup. A subscription leaves its shared connection open.
   *
   * ```ts
   * if (await server.versionAtLeast("3.7")) {
   *   await using events = server.watch({ target: session.id });
   *   await events.ready();
   *   const reader = events[Symbol.asyncIterator]();
   *   await Promise.all([reader.next(), reader.return()]);
   * }
   * ```
   */
  [Symbol.asyncIterator](): AsyncGenerator<TmuxEvent, void, undefined>;

  /**
   * Register a literal text match before sending input to a pane.
   *
   * Await registration before causing the output. The match starts from that
   * registration and can span notifications. It sees decoded text including
   * terminal echo, so a match confirms receipt of text. Iteration of the
   * same stream can continue alongside the match.
   *
   * ```ts
   * await using events = server.watch({ target: session.id });
   * const { matched } = await events.armTextMatch(pane.id, "words 5");
   * await pane.sendKeys("count", { literal: true });
   * await matched;
   * ```
   *
   * @throws QueryValidationError when `paneId` is malformed.
   * @throws TypeError when `text` is empty, exceeds 4096 UTF-16 code units,
   * has an unpaired surrogate, or the deadline is invalid.
   * @throws LibTmuxError when this stream already has 32 pending matches.
   * @throws WaitTimeoutError when the attach and match exceed the deadline.
   * @throws TmuxTransportError of kind `cancelled` when `signal` aborts.
   * @throws OutputLostError when output pauses for the target pane, the
   * attached session changes, or the observer ends or reconnects. A source
   * failure is passed through when available.
   */
  armTextMatch(
    paneId: PaneIdInput,
    text: string,
    options?: PaneTextMatchOptions,
  ): Promise<ArmedPaneTextMatch>;
  /** End the connection. Safe to call more than once. */
  close(): Promise<void>;
  /**
   * Resolve with the first event `matches` accepts, or undefined if the
   * deadline passes or the stream is closed first.
   *
   * This consumes the stream, which is what iterating it does anyway. It exists
   * because every caller otherwise writes the same loop, deadline, and cleanup,
   * and forgetting the deadline turns a missed event into a hang.
   *
   * @throws LibTmuxError when the stream ends under the wait — the server
   * went away, or the connection dropped. Closing it on purpose is not that: a
   * caller cancelling, or a scope ending, answers undefined, because deciding
   * to stop waiting is not a failure anyone should have to catch. Undefined
   * therefore means the deadline passed or the wait was called off, and only
   * the deadline says the workload really did not print what was waited for.
   * `timeoutMs`, when set, must be a positive timer-safe integer.
   */
  find<Match extends TmuxEvent>(
    matches: (event: TmuxEvent) => event is Match,
    options?: { readonly timeoutMs?: number },
  ): Promise<Match | undefined>;
  find(
    matches: (event: TmuxEvent) => unknown,
    options?: { readonly timeoutMs?: number },
  ): Promise<TmuxEvent | undefined>;
  /**
   * Resolve once tmux has accepted the current attach, or reject with its reason.
   *
   * A control client is told nothing that happened before it attached, so a
   * change made between opening the stream and that moment is never announced
   * to it. Await this before making the change you intend to observe, or the
   * wait for it can outlive the event. During reconnect this waits for the
   * replacement client, and rejects if the connection cannot recover.
   */
  ready(): Promise<void>;
  /** Events discarded because the consumer fell behind. */
  readonly dropped: number;
  /** Raw output bytes discarded by event or byte overflow, when available. */
  readonly droppedOutputBytes?: number;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * A server with a persistent observation connection and daemon-lifetime tracking.
 *
 * Commands use the ordinary command engine. Disposing it closes the observation
 * connection and leaves the tmux server and its resources running.
 */
export interface ConnectedServer extends Server, AsyncDisposable {
  /** End the connection. Safe to call more than once. */
  close(): Promise<void>;
  /**
   * Open an independent view of the notifications arriving on this connection.
   *
   * Each call is its own subscription with its own buffer, so a `for await`
   * loop and a {@link waitFor} can run side by side.
   */
  subscribe(): TmuxEventStream;
  /**
   * Report a format whenever tmux expands it to a new value.
   *
   * Reports arrive on {@link subscribe} as {@link TmuxSubscriptionEvent}.
   * Re-using a name replaces that subscription. The connection re-issues its
   * subscriptions after a reconnect, because they belong to the control client
   * that went away.
   *
   * ```ts
   * await live.subscribeFormat({
   *   format: "#{pane_current_command}",
   *   name: "cmd",
   *   scope: "all-panes",
   * });
   * ```
   *
   * @throws TypeError when the name holds `:`, whitespace, or a control
   *   character, or the format holds a line break — each of which tmux would
   *   either misread or report unattributably.
   */
  subscribeFormat(subscription: FormatSubscription): Promise<void>;
  /** Stop reporting a subscription. Unknown names are accepted. */
  unsubscribeFormat(name: string): Promise<void>;
  /**
   * Resolve once the server satisfies `matches`, or reject on timeout.
   *
   * This is the join between a snapshot and the stream: it subscribes first,
   * then reads, so a change landing between those two steps is still seen.
   * Doing it the other way round — read, then subscribe — waits forever on a
   * condition that already came true. Notifications trigger immediate reads;
   * bounded polling covers state changes tmux does not announce. An unannounced
   * transition must persist until a sample to be observable.
   *
   * ```ts
   * await live.waitFor((server) => server.windows.exists({ name: "build" }));
   * ```
   *
   * @throws WaitTimeoutError when the deadline passes with the condition unmet.
   * @throws LibTmuxError when the connection ends first, which says nothing
   * about the condition and so is not the same answer.
   */
  waitFor(
    matches: (snapshot: ServerSnapshot) => boolean,
    options?: WaitForOptions,
  ): Promise<ServerSnapshot>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * A tmux command that has been described but not run.
 *
 * Every mutation here is two separable halves: the arguments, which are decided
 * from the options alone, and finding what they produced, which needs a
 * snapshot. Keeping them apart lets many mutations share one final snapshot
 * instead of taking one after every command.
 *
 * The type parameter is what the command resolves to, so a batch of mixed
 * operations still comes back typed one by one.
 */
export type PlannedOperation<T> =
  | {
      readonly argv: readonly string[];
      /**
       * Whether `resolve` reads the snapshot. Absent means it does.
       *
       * {@link Server.batch} takes its final snapshot only when some plan needs
       * one, so a batch of kills does not read a server it may have just
       * emptied. A plan that declares `false` is handed no snapshot, and its
       * `resolve` is typed to match.
       */
      readonly needsSnapshot?: true;
      /**
       * The `signal` and `timeoutMs` the plan was written with, which bound its
       * own command when a batch runs it.
       *
       * They combine with the batch's own: either signal abandons the command,
       * and the shorter deadline applies. A plan that names none is bound by
       * the batch's alone.
       */
      readonly options?: Pick<CommandOptions, "signal" | "timeoutMs">;
      /** What `argv` produced, read out of a snapshot taken after it ran. */
      readonly resolve: (snapshot: ServerSnapshot, lines: readonly string[]) => T;
    }
  | {
      readonly argv: readonly string[];
      readonly needsSnapshot: false;
      readonly options?: Pick<CommandOptions, "signal" | "timeoutMs">;
      /** What `argv` produced; there is no snapshot to read it from. */
      readonly resolve: (snapshot: undefined, lines: readonly string[]) => T;
    };

/**
 * The result tuple from {@link Server.batch}, in the plans' order.
 *
 * The tuple is writable even when the caller supplies readonly plans.
 *
 * ```ts
 * import type { BatchResults, PlannedOperation, Window } from "libtmux";
 *
 * type Plans = readonly [PlannedOperation<Window>, PlannedOperation<void>];
 * type Result = BatchResults<Plans>; // [Window, void]
 * ```
 */
export type BatchResults<Plans extends readonly PlannedOperation<unknown>[]> = {
  -readonly [K in keyof Plans]: Plans[K] extends PlannedOperation<infer R> ? R : never;
};

/**
 * The options a plan builder takes: the direct call's, less `stdin`.
 *
 * A plan honours `signal` and `timeoutMs` when {@link Server.batch} runs it. It
 * describes a command without running one, so there is nothing to feed `stdin`
 * to.
 */
export type PlanOptions<T extends CommandOptions> = T extends unknown ? Omit<T, "stdin"> : never;

/** One budget and request ceiling for an ordered wait over panes. */
export interface PaneTextGroupOptions {
  /** Maximum concurrent tmux reads. Defaults to 4. */
  readonly concurrency?: number;
  /** Stop the group's reads and return the evidence collected so far. */
  readonly signal?: AbortLike;
  /** One deadline for all slots in milliseconds. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
}

interface PaneTextSlot {
  readonly index: number;
  readonly pane: Pane;
}

/** Terminal pane text wait match at a given input slot. */
export interface PaneTextMatch extends PaneTextSlot {
  readonly delivery: "replied";
  readonly observation: string;
  readonly status: "complete";
}

/** Unfinished outcome at an ordered pane text wait slot. */
export interface PaneTextUnfinished extends PaneTextSlot {
  readonly delivery: DeliveryStatus;
  readonly error: unknown;
  readonly status: Exclude<OperationStatus, "complete">;
}

/** Result for one slot of an ordered pane text wait. */
export type PaneTextOutcome = PaneTextMatch | PaneTextUnfinished;

/** Outcome for waiting on all ordered panes in a group. */
export interface AllPaneTextResult {
  /** `settled` means each slot has a terminal observation or error. */
  readonly outcome: "settled" | "timed_out" | "cancelled";
  readonly outcomes: readonly PaneTextOutcome[];
}

/** Outcome for waiting on any matching pane in an ordered group. */
export type AnyPaneTextResult =
  | AllPaneTextResult
  | {
      readonly match: PaneTextMatch;
      readonly outcome: "matched";
      readonly outcomes: readonly PaneTextOutcome[];
    };
