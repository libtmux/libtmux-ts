import { nearest } from "./selection/validation.js";

/**
 * What each options bag holds, checked when a public call receives one.
 *
 * Types are erased, so a caller in plain JavaScript, or one that built the
 * bag from data, can misspell a key or pass the wrong kind of value. Left
 * alone, the first is ignored and the second fails far from the call.
 */

/** What `typeof` tells apart, with `null` named and an array left an object. */
type Kind = "boolean" | "function" | "null" | "number" | "object" | "string";

/** Each option's name, with every kind of value it takes. */
export type OptionShape = Readonly<Record<string, readonly Kind[]>>;

export const COMMAND_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
} as const;

export const ACTIVITY_JOURNAL_OPTIONS = {
  capture: ["function"],
  daemon: ["object"],
  maxBytes: ["number"],
  maxEntries: ["number"],
  source: ["string"],
} as const;

export const BOUNDED_CAPTURE_OPTIONS = {
  byteLimit: ["number"],
  end: ["number"],
  joinWrapped: ["boolean"],
  lineLimit: ["number"],
  signal: ["object"],
  start: ["number"],
  timeoutMs: ["null", "number"],
} as const;

export const CAPTURE_CELLS_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  maxCells: ["number"],
} as const;

export const CAPTURE_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  alternateScreen: ["boolean"],
  end: ["number", "string"],
  escapeSequences: ["boolean"],
  joinWrapped: ["boolean"],
  start: ["number", "string"],
} as const;

export const CAPTURE_ROWS_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  alternateScreen: ["boolean"],
  end: ["number", "string"],
  escapeSequences: ["boolean"],
  start: ["number", "string"],
} as const;

export const CHOOSE_TREE_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  sessionsOnly: ["boolean"],
  windowsOnly: ["boolean"],
} as const;

export const CMD_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  target: ["null", "string"],
} as const;

export const COMMAND_WAIT_OPTIONS = {
  send: ["string"],
  signal: ["object"],
  timeoutMs: ["number"],
} as const;

export const CONNECTION_OPTIONS = {
  bufferSize: ["number"],
  maxBufferedOutputBytes: ["number"],
  outputBytes: ["boolean"],
  reconnect: ["object"],
  signal: ["object"],
  target: ["string"],
} as const;

export const CREATE_FORMAT_MONITOR_OPTIONS = {
  at: ["object"],
  format: ["string"],
  signal: ["object"],
  target: ["object", "string"],
  timeoutMs: ["null", "number"],
  when: ["string"],
} as const;

export const EVENT_FIRE_OPTIONS = {
  signal: ["object"],
  target: ["string"],
  timeoutMs: ["null", "number"],
} as const;

export const EVENT_WAIT_OPTIONS = {
  filter: ["string"],
  payload: ["string"],
  signal: ["object"],
  timeoutMs: ["null", "number"],
} as const;

export const IF_SHELL_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  format: ["boolean"],
  otherwise: ["string"],
  target: ["null", "string"],
} as const;

export const JOIN_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  direction: ["string"],
} as const;

export const JOURNAL_READ_OPTIONS = {
  after: ["number"],
  limit: ["number"],
} as const;

export const LOCATE_TEXT_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  alternateScreen: ["boolean"],
  end: ["number", "string"],
  escapeSequences: ["boolean"],
  joinWrapped: ["boolean"],
  maxMatches: ["number"],
  maxTextCodeUnits: ["number"],
  start: ["number", "string"],
} as const;

export const MOVE_WINDOW_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  index: ["number"],
  session: ["object", "string"],
} as const;

export const NEW_SESSION_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  environment: ["object"],
  groupWith: ["string"],
  height: ["number"],
  name: ["string"],
  shellCommand: ["string"],
  startDirectory: ["string"],
  width: ["number"],
  windowName: ["string"],
} as const;

export const NEW_WINDOW_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  direction: ["string"],
  environment: ["object"],
  index: ["number"],
  name: ["string"],
  shellCommand: ["string"],
  startDirectory: ["string"],
} as const;

export const PANE_CAPTURE_WAIT_OPTIONS = {
  capture: ["object"],
  pollIntervalMs: ["number"],
  signal: ["object"],
  timeoutMs: ["number"],
} as const;

export const PANE_SET_OPTIONS = {
  concurrency: ["number"],
  maxTargets: ["number"],
} as const;

export const PANE_STABILITY_OPTIONS = {
  metric: ["string"],
  pollIntervalMs: ["number"],
  signal: ["object"],
  stableForMs: ["number"],
  timeoutMs: ["number"],
} as const;

export const PANE_TAIL_OPTIONS = {
  maxBytes: ["number"],
} as const;

export const PANE_TEXT_GROUP_OPTIONS = {
  concurrency: ["number"],
  signal: ["object"],
  timeoutMs: ["number"],
} as const;

export const PASTE_BUFFER_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  bracketed: ["boolean"],
} as const;

export const PIPE_OPTIONS = {
  toggle: ["boolean"],
} as const;

export const POPUP_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  closeOnExit: ["boolean"],
  directory: ["string"],
  height: ["string"],
  width: ["string"],
} as const;

export const PRIVATE_SERVER_OPTIONS = {
  environment: ["object"],
  maxInFlight: ["number"],
  tmuxBin: ["string"],
} as const;

export const PROGRAM_STREAM_OPTIONS = {
  signal: ["object"],
} as const;

export const PROGRAM_WAIT_OPTIONS = {
  signal: ["object"],
  timeoutMs: ["number"],
} as const;

export const RESIZE_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  amount: ["number"],
  direction: ["string"],
  height: ["number"],
  width: ["number"],
} as const;

export const RESIZE_WINDOW_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  amount: ["number"],
  direction: ["string"],
  height: ["number"],
  largest: ["boolean"],
  smallest: ["boolean"],
  width: ["number"],
} as const;

export const RESPAWN_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  environment: ["object"],
  kill: ["boolean"],
  startDirectory: ["string"],
} as const;

export const RUN_OPTIONS = {
  environment: ["object"],
  from: ["object"],
  height: ["number"],
  historyLimit: ["number"],
  input: ["object", "string"],
  keep: ["boolean"],
  maxStderrBytes: ["number"],
  orphanAfterMs: ["null", "number"],
  placement: ["string"],
  separateStderr: ["boolean"],
  signal: ["object"],
  startDirectory: ["string"],
  timeoutMs: ["number"],
  width: ["number"],
} as const;

export const RUN_SHELL_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  target: ["null", "string"],
} as const;

export const SAVE_BUFFER_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  append: ["boolean"],
} as const;

export const SEND_KEYS_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  enter: ["boolean"],
  literal: ["boolean"],
} as const;

export const SERVER_OPTIONS = {
  colors: ["number"],
  configFile: ["string"],
  engine: ["object"],
  environment: ["object"],
  maxInFlight: ["number"],
  onInvocation: ["function"],
  socketName: ["string"],
  socketPath: ["string"],
  timeoutMs: ["null", "number"],
  tmuxBin: ["string"],
} as const;

export const SET_ENVIRONMENT_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  expandFormat: ["boolean"],
  hidden: ["boolean"],
} as const;

export const SET_HOOK_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  append: ["boolean"],
} as const;

export const SET_OPTION_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  append: ["boolean"],
} as const;

export const SHELL_COMMAND_OPTIONS = {
  signal: ["object"],
  suppressHistory: ["boolean"],
  timeoutMs: ["number"],
} as const;

export const SNAPSHOT_OPTIONS = {
  signal: ["object"],
} as const;

export const SPAWN_OPTIONS = {
  environment: ["object"],
  from: ["object"],
  height: ["number"],
  historyLimit: ["number"],
  input: ["object", "string"],
  keep: ["boolean"],
  maxStreamBytes: ["number"],
  orphanAfterMs: ["null", "number"],
  placement: ["string"],
  signal: ["object"],
  startDirectory: ["string"],
  stream: ["boolean"],
  width: ["number"],
} as const;

export const SPLIT_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  direction: ["string"],
  environment: ["object"],
  shellCommand: ["string"],
  size: ["number", "string"],
  startDirectory: ["string"],
} as const;

export const UNNAMED_SESSION_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  environment: ["object"],
  groupWith: ["string"],
  height: ["number"],
  shellCommand: ["string"],
  startDirectory: ["string"],
  width: ["number"],
  windowName: ["string"],
} as const;

export const UNNAMED_WINDOW_OPTIONS = {
  signal: ["object"],
  stdin: ["object", "string"],
  timeoutMs: ["null", "number"],
  direction: ["string"],
  environment: ["object"],
  index: ["number"],
  shellCommand: ["string"],
  startDirectory: ["string"],
} as const;

export const WATCH_OPTIONS = {
  bufferSize: ["number"],
  maxBufferedOutputBytes: ["number"],
  outputBytes: ["boolean"],
  pauseAfterSeconds: ["number"],
  reconnect: ["object"],
  signal: ["object"],
  subscriptions: ["object"],
  target: ["string"],
} as const;

export const WATCH_PANE_SCREEN_OPTIONS = {
  intervalMs: ["number"],
  reconnectAttempts: ["number"],
  signal: ["object"],
  timeoutMs: ["number"],
} as const;

function kindOf(value: unknown): string {
  return value === null ? "null" : typeof value;
}

/**
 * Refuse an options bag holding a key the call does not read or a value of a
 * kind the option does not take.
 *
 * `undefined` counts as absent, for the bag and for each option.
 *
 * @throws TypeError naming the call and the option, with the nearest known
 * names beside an unknown one.
 */
export function checkOptions(call: string, options: unknown, shape: OptionShape): void {
  if (options === undefined) return;
  if (kindOf(options) !== "object" || Array.isArray(options)) {
    const received = Array.isArray(options) ? "array" : kindOf(options);
    throw new TypeError(`${call}: options must be an object, not ${received}`);
  }
  for (const [name, value] of Object.entries(options as object)) {
    if (!Object.hasOwn(shape, name)) {
      throw new TypeError(`${call}: unknown option "${name}"${nearest(name, Object.keys(shape))}`);
    }
    const kinds = shape[name] ?? [];
    if (value !== undefined && !kinds.includes(kindOf(value) as Kind)) {
      throw new TypeError(
        `${call}: option "${name}" must be ${kinds.join(" or ")}, not ${kindOf(value)}`,
      );
    }
  }
}

/**
 * {@link checkOptions} for a call that answers with a promise.
 *
 * The refusal is a rejection, so a `catch` attached to the call sees it, as it
 * sees every other failure of that call.
 */
export function rejectedOptions(
  call: string,
  options: unknown,
  shape: OptionShape,
): Promise<never> | undefined {
  try {
    checkOptions(call, options, shape);
    return undefined;
  } catch (error) {
    return Promise.reject(error);
  }
}

function receivedKind(value: unknown): string {
  return Array.isArray(value) ? "array" : kindOf(value);
}

const CAPTURE_ROW_MIN = -2_147_483_648;
const CAPTURE_ROW_MAX = 32_767;

/** Refuse `start` or `end` capture bounds outside tmux's `INT_MIN..SHRT_MAX` range or wrong kind. */
export function checkCaptureBounds(call: string, options: unknown): void {
  if (options === undefined || kindOf(options) !== "object" || Array.isArray(options)) return;
  const record = options as Record<string, unknown>;
  for (const key of ["start", "end"] as const) {
    const value = record[key];
    if (value === undefined || value === "-") continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value)) {
      throw new TypeError(
        `${call}: option "${key}" must be an integer or "-", not ${receivedKind(value)}`,
      );
    }
    if (value < CAPTURE_ROW_MIN || value > CAPTURE_ROW_MAX) {
      throw new RangeError(
        `${call}: option "${key}" must be between ${String(CAPTURE_ROW_MIN)} and ${String(CAPTURE_ROW_MAX)}`,
      );
    }
  }
}

/** {@link checkCaptureBounds} for a call that answers with a promise. */
export function rejectedCaptureBounds(call: string, options: unknown): Promise<never> | undefined {
  try {
    checkCaptureBounds(call, options);
    return undefined;
  } catch (error) {
    return Promise.reject(error);
  }
}

/** Refuse a positional argument that is not a string. */
export function checkStringArg(call: string, param: string, value: unknown): void {
  if (typeof value !== "string") {
    throw new TypeError(`${call}: ${param} must be string, not ${receivedKind(value)}`);
  }
}

/** {@link checkStringArg} for a call that answers with a promise. */
export function rejectedStringArg(
  call: string,
  param: string,
  value: unknown,
): Promise<never> | undefined {
  try {
    checkStringArg(call, param, value);
    return undefined;
  } catch (error) {
    return Promise.reject(error);
  }
}

/** {@link checkStringArg} for an optional positional string argument. */
export function rejectedOptionalStringArg(
  call: string,
  param: string,
  value: unknown,
): Promise<never> | undefined {
  if (value === undefined) return undefined;
  return rejectedStringArg(call, param, value);
}

/** Refuse a positional argument whose runtime kind is not in `kinds`. */
export function rejectedArgKinds(
  call: string,
  param: string,
  value: unknown,
  kinds: readonly Kind[],
): Promise<never> | undefined {
  const actual = receivedKind(value);
  if (!kinds.includes(actual as Kind)) {
    return Promise.reject(
      new TypeError(`${call}: ${param} must be ${kinds.join(" or ")}, not ${actual}`),
    );
  }
  return undefined;
}

/** Refuse an optional positional `args` list that is not an array of strings. */
export function rejectedCommandArgs(call: string, args: unknown): Promise<never> | undefined {
  if (args === undefined) return undefined;
  if (!Array.isArray(args)) {
    return Promise.reject(
      new TypeError(`${call}: args must be array of strings, not ${receivedKind(args)}`),
    );
  }
  for (const [index, entry] of args.entries()) {
    if (typeof entry !== "string") {
      return Promise.reject(
        new TypeError(`${call}: args[${String(index)}] must be string, not ${receivedKind(entry)}`),
      );
    }
  }
  return undefined;
}
