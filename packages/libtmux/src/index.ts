export {
  ActivityJournal,
  type ActivityJournalOptions,
  type ActivityJournalSnapshot,
  type JournalEntry,
} from "./activity_journal.js";
export { Client } from "./client.js";
export { Pane, type PanePlans } from "./pane.js";
export { Program } from "./program.js";
export { Server, type DaemonIdentity, type ServerOptions } from "./server.js";
export { Session, type SessionPlans } from "./session.js";
export { Window, type WindowPlans } from "./window.js";

export {
  capabilityManifest,
  tmuxCatalogue,
  type CapabilityManifest,
  type TmuxBuiltinOptionName,
  type TmuxCatalogue,
  type TmuxCatalogueEntry,
  type TmuxHookEntry,
  type TmuxOptionEntry,
  type TmuxOptionInput,
  type TmuxOptionKind,
  type TmuxOptionMap,
  type TmuxOptionName,
} from "./capabilities.js";

export {
  compileBoundedRegex,
  decodeWhereDocument,
  encodeWhereDocument,
  type ClientWhere,
  type PaneWhere,
  type RegexCriteriaData,
  type Selection,
  type SessionWhere,
  type WhereDocumentV1,
  type WhereOf,
  type WindowWhere,
} from "./selection.js";

export type {
  AbortLike,
  CapabilityAvailability,
  CapabilityCommand,
  CapabilityHandling,
  CapabilityId,
  CapabilityRecord,
  CaptureOptions,
  ConnectOptions,
  ConnectionOptions,
  CmdOptions,
  ConnectedServer,
  ChooseTreeOptions,
  CommandWaitOptions,
  EnvironmentScope,
  EnvironmentValue,
  HookScope,
  IfShellOptions,
  JoinOptions,
  MenuEntry,
  MenuItem,
  MoveWindowOptions,
  PasteBufferOptions,
  PaneStability,
  PaneStabilityMetric,
  PaneStabilityOptions,
  PaneStabilitySample,
  PlannedOperation,
  NewSessionOptions,
  NewWindowOptions,
  PopupOptions,
  ProgramExit,
  ProgramPlacement,
  ProgramResult,
  ProgramStreamOptions,
  ProgramWaitOptions,
  RespawnOptions,
  ResizeOptions,
  ResizeWindowOptions,
  RunOptions,
  RunShellOptions,
  SaveBufferOptions,
  SendKeysOptions,
  ServerSnapshot,
  ServerCapabilities,
  SnapshotOptions,
  SetEnvironmentOptions,
  SetHookOptions,
  SetOptionOptions,
  SplitCellSize,
  SplitOptions,
  SplitPercentage,
  SplitSize,
  SpawnOptions,
  TmuxClientDetachedEvent,
  TmuxClientSessionChangedEvent,
  TmuxEvent,
  TmuxEventStream,
  TmuxExitEvent,
  TmuxFormatSupport,
  TmuxLayoutChangeEvent,
  TmuxMessageEvent,
  TmuxOutputEvent,
  TmuxPaneFlowEvent,
  TmuxPaneModeChangedEvent,
  TmuxPasteBufferEvent,
  TmuxReconnectedEvent,
  TmuxReconnectingEvent,
  TmuxSessionEvent,
  TmuxSessionWindowChangedEvent,
  TmuxSessionsChangedEvent,
  TmuxUnknownEvent,
  TmuxVersion,
  TmuxWindowLifecycleEvent,
  TmuxWindowPaneChangedEvent,
  TmuxWindowRenamedEvent,
  WatchOptions,
  WindowTarget,
  WorkaroundAvailability,
  WorkaroundId,
  WorkaroundRecord,
} from "./types.js";
export { isSplitSize, isTmuxName, splitSize } from "./types.js";

export {
  PaneTail,
  type PaneCursorProblem,
  type PaneTailChange,
  type PaneTailEndReason,
  type PaneTailOptions,
  type PaneTailRead,
} from "./pane_tail.js";

export {
  LibTmuxError,
  type LibTmuxErrorCode,
  MultipleMatchesError,
  MultipleObjectsError,
  NoMatchError,
  ObjectNotFoundError,
  QueryValidationError,
  TmuxCommandError,
  TmuxServerRestartedError,
  TmuxTransportError,
  type TmuxTransportErrorKind,
  OutputLostError,
  ProgramStartError,
  type ProgramStartFailure,
  ServerNotLocalError,
  StreamLimitError,
  VersionTooLowError,
  WaitTimeoutError,
} from "./errors.js";
export type {
  CommandOptions,
  DeliveryStatus,
  PaneId,
  PaneIdInput,
  SafeInteger,
  SessionId,
  SessionIdInput,
  TmuxInvocationObserver,
  TmuxInvocationReport,
  TmuxId,
  TmuxIdInput,
  TmuxIdKind,
  WindowId,
  WindowIdInput,
} from "./common.js";
export { assertSupportedTmux, isSafeInteger, MINIMUM_TMUX, safeInteger } from "./common.js";
export {
  OptionScope,
  PaneDirection,
  ResizeAdjustmentDirection,
  WindowDirection,
} from "./constants.js";

/** @deprecated Use {@link LibTmuxError}. Removed at `0.1.0`. */
export { LibTmuxException } from "./errors.js";
/** @deprecated Use {@link ObjectNotFoundError}. Removed at `0.1.0`. */
export { ObjectDoesNotExist } from "./errors.js";
/** @deprecated Use {@link MultipleObjectsError}. Removed at `0.1.0`. */
export { MultipleObjectsReturned } from "./errors.js";
/** @deprecated Use {@link VersionTooLowError}. Removed at `0.1.0`. */
export { VersionTooLow } from "./errors.js";
/** @deprecated Use {@link WaitTimeoutError}. Removed at `0.1.0`. */
export { WaitTimeout } from "./errors.js";
/** @deprecated Use {@link TmuxServerRestartedError}. Removed at `0.1.0`. */
export { TmuxServerRestarted } from "./errors.js";

export type { ShellCommandOptions, ShellCommandResult } from "./shell-command.js";
