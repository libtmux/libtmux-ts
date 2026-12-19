import type * as shapes from "../../src/_internal/option_shapes.js";
import type { ActivityJournal, ActivityJournalOptions } from "../../src/activity_journal.js";
import type { CommandOptions } from "../../src/common.js";
import type { Pane } from "../../src/pane.js";
import type { PaneSetOptions } from "../../src/pane_set.js";
import type { PaneTailOptions } from "../../src/pane_tail.js";
import type { ServerOptions } from "../../src/server.js";
import type { ShellCommandOptions } from "../../src/shell-command.js";
import type {
  BoundedCaptureOptions,
  CaptureCellsOptions,
  CaptureOptions,
  CaptureRowsOptions,
  ChooseTreeOptions,
  CmdOptions,
  CommandWaitOptions,
  ConnectionOptions,
  CreateFormatMonitorOptions,
  EventFireOptions,
  EventWaitOptions,
  IfShellOptions,
  JoinOptions,
  LocateTextOptions,
  MoveWindowOptions,
  NewSessionOptions,
  NewWindowOptions,
  PaneCaptureWaitOptions,
  PaneStabilityOptions,
  PaneTextGroupOptions,
  PasteBufferOptions,
  PopupOptions,
  ProgramStreamOptions,
  ProgramWaitOptions,
  ResizeOptions,
  ResizeWindowOptions,
  RespawnOptions,
  RunOptions,
  RunShellOptions,
  SaveBufferOptions,
  SendKeysOptions,
  SetEnvironmentOptions,
  SetHookOptions,
  SetOptionOptions,
  SnapshotOptions,
  SpawnOptions,
  SplitOptions,
  WatchOptions,
  WatchPaneScreenOptions,
} from "../../src/types.js";
import type { Equal, Expect } from "./assert.js";

/** The options type each runtime table describes. */
interface Described {
  readonly ACTIVITY_JOURNAL_OPTIONS: ActivityJournalOptions;
  readonly BOUNDED_CAPTURE_OPTIONS: BoundedCaptureOptions;
  readonly CAPTURE_CELLS_OPTIONS: CaptureCellsOptions;
  readonly CAPTURE_OPTIONS: CaptureOptions;
  readonly CAPTURE_ROWS_OPTIONS: CaptureRowsOptions;
  readonly CHOOSE_TREE_OPTIONS: ChooseTreeOptions;
  readonly CMD_OPTIONS: CmdOptions;
  readonly COMMAND_OPTIONS: CommandOptions;
  readonly COMMAND_WAIT_OPTIONS: CommandWaitOptions;
  readonly CONNECTION_OPTIONS: ConnectionOptions;
  readonly CREATE_FORMAT_MONITOR_OPTIONS: CreateFormatMonitorOptions;
  readonly EVENT_FIRE_OPTIONS: EventFireOptions;
  readonly EVENT_WAIT_OPTIONS: EventWaitOptions;
  readonly IF_SHELL_OPTIONS: IfShellOptions;
  readonly JOIN_OPTIONS: JoinOptions;
  readonly JOURNAL_READ_OPTIONS: NonNullable<Parameters<ActivityJournal["read"]>[0]>;
  readonly LOCATE_TEXT_OPTIONS: LocateTextOptions;
  readonly MOVE_WINDOW_OPTIONS: MoveWindowOptions;
  readonly NEW_SESSION_OPTIONS: NewSessionOptions;
  readonly NEW_WINDOW_OPTIONS: NewWindowOptions;
  readonly PANE_CAPTURE_WAIT_OPTIONS: PaneCaptureWaitOptions;
  readonly PANE_SET_OPTIONS: PaneSetOptions;
  readonly PANE_STABILITY_OPTIONS: PaneStabilityOptions;
  readonly PANE_TAIL_OPTIONS: PaneTailOptions;
  readonly PANE_TEXT_GROUP_OPTIONS: PaneTextGroupOptions;
  readonly PASTE_BUFFER_OPTIONS: PasteBufferOptions;
  readonly PIPE_OPTIONS: NonNullable<Parameters<Pane["pipeTo"]>[1]>;
  readonly POPUP_OPTIONS: PopupOptions;
  readonly PRIVATE_SERVER_OPTIONS: Pick<ServerOptions, "environment" | "maxInFlight" | "tmuxBin">;
  readonly PROGRAM_STREAM_OPTIONS: ProgramStreamOptions;
  readonly PROGRAM_WAIT_OPTIONS: ProgramWaitOptions;
  readonly RESIZE_OPTIONS: ResizeOptions;
  readonly RESIZE_WINDOW_OPTIONS: ResizeWindowOptions;
  readonly RESPAWN_OPTIONS: RespawnOptions;
  readonly RUN_OPTIONS: RunOptions;
  readonly RUN_SHELL_OPTIONS: RunShellOptions;
  readonly SAVE_BUFFER_OPTIONS: SaveBufferOptions;
  readonly SEND_KEYS_OPTIONS: SendKeysOptions;
  readonly SERVER_OPTIONS: ServerOptions;
  readonly SET_ENVIRONMENT_OPTIONS: SetEnvironmentOptions;
  readonly SET_HOOK_OPTIONS: SetHookOptions;
  readonly SET_OPTION_OPTIONS: SetOptionOptions;
  readonly SHELL_COMMAND_OPTIONS: ShellCommandOptions;
  readonly SNAPSHOT_OPTIONS: SnapshotOptions;
  readonly SPAWN_OPTIONS: SpawnOptions;
  readonly SPLIT_OPTIONS: SplitOptions;
  readonly UNNAMED_SESSION_OPTIONS: Omit<NewSessionOptions, "name">;
  readonly UNNAMED_WINDOW_OPTIONS: Omit<NewWindowOptions, "name">;
  readonly WATCH_OPTIONS: WatchOptions;
  readonly WATCH_PANE_SCREEN_OPTIONS: WatchPaneScreenOptions;
}

/** The kinds `checkOptions` tells apart, read off a type. */
type KindOf<Value> = Value extends null
  ? "null"
  : Value extends undefined
    ? never
    : Value extends string
      ? "string"
      : Value extends number
        ? "number"
        : Value extends boolean
          ? "boolean"
          : Value extends (...args: never) => unknown
            ? "function"
            : "object";

type KindsOf<Options> = { -readonly [Name in keyof Options]-?: KindOf<Options[Name]> };
type Listed<Shape> = {
  -readonly [Name in keyof Shape]: Shape[Name] extends readonly (infer Kind)[] ? Kind : never;
};
type Tables = Omit<
  typeof shapes,
  | "checkCaptureBounds"
  | "checkOptions"
  | "checkStringArg"
  | "rejectedArgKinds"
  | "rejectedCaptureBounds"
  | "rejectedCommandArgs"
  | "rejectedOptions"
  | "rejectedOptionalStringArg"
  | "rejectedStringArg"
>;

// Every table is described, and every description has a table.
type _AllDescribed = Expect<Equal<keyof Tables, keyof Described>>;

// A table lists each option of its type with every kind it takes, and no other.
type Drifted = {
  [Name in keyof Described]: Equal<Listed<Tables[Name]>, KindsOf<Described[Name]>> extends true
    ? never
    : Name;
}[keyof Described];
// Written so a failure names the table.
type _NoTableDrifted = Expect<[Drifted] extends [never] ? true : { readonly drifted: Drifted }>;

// The comparison tells each drift apart: a missing kind, a wrong one, a missing key, a stray one.
interface Sample {
  readonly size?: number | string;
  readonly timeoutMs?: number | null;
}
type Matches<Shape> = Equal<Listed<Shape>, KindsOf<Sample>>;
type _Exact = Expect<Matches<{ size: ["number", "string"]; timeoutMs: ["null", "number"] }>>;
type _MissingKind = Expect<
  Equal<Matches<{ size: ["number"]; timeoutMs: ["null", "number"] }>, false>
>;
type _WrongKind = Expect<
  Equal<Matches<{ size: ["number", "string"]; timeoutMs: ["boolean", "number"] }>, false>
>;
type _MissingKey = Expect<Equal<Matches<{ size: ["number", "string"] }>, false>>;
type _StrayKey = Expect<
  Equal<
    Matches<{ extra: ["string"]; size: ["number", "string"]; timeoutMs: ["null", "number"] }>,
    false
  >
>;

// CaptureOptions / CaptureRowsOptions accept "-" sentinel and reject arbitrary strings.
const _okCapture: CaptureOptions = { start: "-", end: "-" };
const _okCaptureRows: CaptureRowsOptions = { start: "-", end: 0 };
// @ts-expect-error CaptureOptions.start only accepts integer or "-".
const _badCapture: CaptureOptions = { start: "bogus" };
// @ts-expect-error CaptureRowsOptions.end only accepts integer or "-".
const _badCaptureRows: CaptureRowsOptions = { end: "bogus" };
export type _CaptureBoundsChecked = [
  typeof _okCapture,
  typeof _okCaptureRows,
  typeof _badCapture,
  typeof _badCaptureRows,
];
