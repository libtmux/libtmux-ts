import { PANE_DIRECTION_FLAG_MAP, WINDOW_DIRECTION_FLAG_MAP } from "../../constants.js";
import { LibTmuxError } from "../../errors.js";
import type { Pane } from "../../pane.js";
import type { Session } from "../../session.js";
import {
  splitSize as authenticateSplitSize,
  type NewSessionOptions,
  type NewWindowOptions,
  type PlannedOperation,
  type SplitOptions,
} from "../../types.js";
import type { Window } from "../../window.js";
import { quoteCommand } from "../transport/lexer.js";
import { uniqueUnknownCommand } from "../transport/refusal.js";
import { isServerGone, literalFormat } from "./command.js";
import {
  DETACHED_SESSION_FORMAT,
  detachedServerError,
  detachedSessionError,
} from "./detached_session.js";
import { assertName } from "./names.js";

function requireIdentity(lines: readonly string[], command: string): string {
  const identity = lines[0];
  if (identity === undefined || identity === "") {
    throw new LibTmuxError(`${command} did not report the created object's identity`);
  }
  return identity;
}

/** Shared by every plan that creates something and then has to find it again. */
function found<T>(created: T | undefined, command: string, identity: string): T {
  if (created === undefined) {
    throw new LibTmuxError(`${command} created ${identity} but it was gone before it resolved`);
  }
  return created;
}

function newSessionArgs(options: NewSessionOptions): readonly string[] {
  return [
    "new-session",
    "-d",
    "-P",
    "-F",
    DETACHED_SESSION_FORMAT,
    ...(options.name === undefined
      ? []
      : ["-s", literalFormat(assertName("session", options.name))]),
    ...(options.groupWith === undefined ? [] : ["-t", options.groupWith]),
    ...(options.windowName === undefined
      ? []
      : ["-n", literalFormat(assertName("window", options.windowName))]),
    ...(options.startDirectory === undefined ? [] : ["-c", literalFormat(options.startDirectory)]),
    ...Object.entries(options.environment ?? {}).flatMap(([name, value]) => [
      "-e",
      `${name}=${value}`,
    ]),
    // A detached session has no client to size it, so tmux picks 80x24 and
    // every program in it formats to that. This is the only place the size can
    // be chosen at creation.
    ...(options.width === undefined ? [] : ["-x", String(options.width)]),
    ...(options.height === undefined ? [] : ["-y", String(options.height)]),
    // tmux reads its trailing arguments as the command; `--` keeps one that
    // begins with a dash from being taken for a flag.
    ...(options.shellCommand === undefined ? [] : ["--", options.shellCommand]),
  ];
}

function newWindowArgs(sessionId: string | null, options: NewWindowOptions): readonly string[] {
  if (options.index !== undefined) {
    if (!Number.isInteger(options.index) || options.index < 0 || options.index > 2_147_483_647) {
      throw new TypeError("window index must be an integer from 0 to 2147483647");
    }
    if (options.direction !== undefined) {
      throw new TypeError("window index cannot be combined with direction");
    }
  }
  const target =
    options.index === undefined ? sessionId : `${sessionId ?? ""}:${String(options.index)}`;
  return [
    "new-window",
    "-d",
    "-P",
    "-F",
    "#{window_id}",
    ...(target == null ? [] : ["-t", target]),
    ...(options.name === undefined
      ? []
      : ["-n", literalFormat(assertName("window", options.name))]),
    ...(options.direction === undefined ? [] : [WINDOW_DIRECTION_FLAG_MAP[options.direction]]),
    ...(options.startDirectory === undefined ? [] : ["-c", literalFormat(options.startDirectory)]),
    ...Object.entries(options.environment ?? {}).flatMap(([name, value]) => [
      "-e",
      `${name}=${value}`,
    ]),
    ...(options.shellCommand === undefined ? [] : ["--", options.shellCommand]),
  ];
}

function renderSplitSize(value: NonNullable<SplitOptions["size"]>): string {
  return String(authenticateSplitSize(value));
}

function splitWindowArgs(target: string | null, options: SplitOptions): readonly string[] {
  if (options.direction !== undefined && options.vertical !== undefined) {
    throw new TypeError("Choose direction without the deprecated vertical option");
  }
  return [
    "split-window",
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
    ...(options.direction === undefined
      ? options.vertical === false
        ? ["-h"]
        : []
      : PANE_DIRECTION_FLAG_MAP[options.direction]),
    ...(target == null ? [] : ["-t", target]),
    ...(options.size === undefined ? [] : ["-l", renderSplitSize(options.size)]),
    ...(options.startDirectory === undefined ? [] : ["-c", literalFormat(options.startDirectory)]),
    ...Object.entries(options.environment ?? {}).flatMap(([name, value]) => [
      "-e",
      `${name}=${value}`,
    ]),
    ...(options.shellCommand === undefined ? [] : ["--", options.shellCommand]),
  ];
}

export interface SessionPlan extends PlannedOperation<Session> {
  explainSnapshotFailure(cause: unknown, lines: readonly string[]): unknown;
}

export function planNewSession(options: NewSessionOptions = {}): SessionPlan {
  return {
    argv: newSessionArgs(options),
    explainSnapshotFailure: (cause, lines) => {
      if (!isServerGone(cause)) return cause;
      const creation = lines[0] ?? "";
      const exitUnattached = creation.split("\t")[3] ?? "";
      return detachedSessionError(creation, cause) ?? detachedServerError(exitUnattached, cause);
    },
    resolve: (snapshot, lines) => {
      const creation = requireIdentity(lines, "new-session");
      const [identity = ""] = creation.split("\t");
      const session = snapshot.sessions.first({ id: identity });
      if (session === undefined) {
        const error = detachedSessionError(creation);
        if (error !== undefined) throw error;
      }
      return found(session, "new-session", identity);
    },
  };
}

export function planNewWindow(
  sessionId: string | null,
  options: NewWindowOptions = {},
): PlannedOperation<Window> {
  return {
    argv: newWindowArgs(sessionId, options),
    resolve: (snapshot, lines) => {
      const identity = requireIdentity(lines, "new-window");
      return found(
        snapshot.windows
          .filter(
            (window: Window) => window.id === identity && window.format.session_id === sessionId,
          )
          .first(),
        "new-window",
        identity,
      );
    },
  };
}

export function planSplitWindow(
  target: string | null,
  options: SplitOptions = {},
): PlannedOperation<Pane> {
  return {
    argv: splitWindowArgs(target, options),
    resolve: (snapshot, lines) => {
      const identity = requireIdentity(lines, "split-window");
      return found(snapshot.panes.first({ id: identity }), "split-window", identity);
    },
  };
}

export function planKill(
  command: "kill-pane" | "kill-session" | "kill-window",
  target: string | null,
): PlannedOperation<void> {
  return {
    argv: [command, ...(target == null ? [] : ["-t", target])],
    resolve: () => undefined,
  };
}

function conditionalTargetMutation(
  target: string,
  condition: string,
  command: readonly string[],
  refusalReason: string,
): readonly string[] {
  return [
    "if-shell",
    "-F",
    "-t",
    target,
    condition,
    quoteCommand(command),
    quoteCommand([uniqueUnknownCommand(refusalReason)]),
  ];
}

/** Destroy a pane only while its window has one placement. */
export function planKillPaneIfUnshared(target: string): PlannedOperation<void> {
  return {
    argv: conditionalTargetMutation(
      target,
      "#{==:#{window_linked},0}",
      ["kill-pane", "-t", target],
      "shared-window",
    ),
    resolve: () => undefined,
  };
}

/** Remove one ungrouped placement, destroying the window only when it is last. */
export function planRemoveWindowPlacement(target: string): PlannedOperation<void> {
  return {
    argv: conditionalTargetMutation(
      target,
      "#{==:#{session_grouped},0}",
      ["unlink-window", "-k", "-t", target],
      "grouped-session",
    ),
    resolve: () => undefined,
  };
}
