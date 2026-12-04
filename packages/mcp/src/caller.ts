/**
 * Where this process is, and where the human is looking.
 *
 * An agent driving tmux has two questions the tmux API does not answer on its
 * own: which pane am I running in, and which panes is somebody watching. The
 * first stops it from typing into its own terminal; the second stops it from
 * typing into someone else's.
 */

import { stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import type { AbortLike, ServerSnapshot } from "libtmux";
import type { Server } from "libtmux/server";
import { assertSafeRouteValue } from "./route.js";

/**
 * Why a pane input route was refused, and whether trying again could help.
 *
 * `retryable` is `false` exactly when the cause is this MCP server's own
 * frozen caller context (its environment, or its recorded socket, pid, pane,
 * or session) rather than another client's state: nothing read fresh on a
 * later call changes what this process was told about itself at startup.
 */
export interface InputProblem {
  readonly message: string;
  readonly retryable: boolean;
}

/**
 * What tmux exported into the process it started.
 *
 * `TMUX` is `socketPath,serverPid,sessionIndex`. The pane comes from
 * `TMUX_PANE` rather than from that session index. Input authorization checks
 * both against a fresh topology; a moved pane makes the inherited context stale.
 */
export interface CallerEnvironment {
  readonly problem: InputProblem | undefined;
  readonly paneId: string | undefined;
  readonly serverPid: string | undefined;
  readonly sessionId: string | undefined;
  readonly socketPath: string | undefined;
  readonly status: "attached" | "detached" | "invalid";
}

function hasUnsafeRouteByte(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit <= 0x1f || unit === 0x7f) return true;
  }
  return false;
}

/**
 * Read the caller's tmux context out of the environment.
 *
 * Parsed from the right. tmux writes `"%s,%ld,%d"` with the path first, so the
 * last two fields are the pid and the session index however many commas the
 * path holds — and a socket path may hold one. Only a complete pair of
 * variables is attached; partial or malformed context is unsafe, not detached.
 */
export function readCallerEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): CallerEnvironment {
  const raw = environment.TMUX;
  const pane = environment.TMUX_PANE;
  if (raw === undefined && pane === undefined) {
    return {
      paneId: undefined,
      problem: undefined,
      serverPid: undefined,
      sessionId: undefined,
      socketPath: undefined,
      status: "detached",
    };
  }
  const parts = raw?.split(",") ?? [];
  const sessionIndex = parts.at(-1);
  const serverPid = parts.at(-2);
  const socketPath = parts.slice(0, -2).join(",");
  if (
    raw === undefined ||
    pane === undefined ||
    parts.length < 3 ||
    !isAbsolute(socketPath) ||
    hasUnsafeRouteByte(socketPath) ||
    !/^[1-9][0-9]*$/u.test(serverPid ?? "") ||
    !/^(?:0|[1-9][0-9]*)$/u.test(sessionIndex ?? "") ||
    !/^%(?:0|[1-9][0-9]*)$/u.test(pane)
  ) {
    return {
      paneId: undefined,
      problem: {
        message: "The caller's TMUX and TMUX_PANE environment is incomplete or malformed.",
        retryable: false,
      },
      serverPid: undefined,
      sessionId: undefined,
      socketPath: undefined,
      status: "invalid",
    };
  }
  return {
    paneId: pane,
    problem: undefined,
    serverPid,
    sessionId: `$${sessionIndex}`,
    socketPath,
    status: "attached",
  };
}

export interface ServerAuthority {
  readonly endpointDevice: string;
  readonly endpointInode: string;
  readonly pid: string;
  readonly socketPath: string;
  readonly startTime: string;
}

/**
 * The daemon's identity, with the one variable-length field last.
 *
 * `;` rather than a tab because tmux sanitizes a literal tab out of
 * `display-message` output when the client's locale is not a UTF-8 one,
 * substituting `_` and running the fields together — which broke this read
 * entirely under a systemd unit, a container, or an MCP client that curates
 * the environment it passes on. A socket path may itself contain `;`, so it
 * goes last and takes every remaining field; the two before it are digits and
 * cannot.
 */
const AUTHORITY_FORMAT = "#{pid};#{start_time};#{socket_path}";

async function socketIdentity(path: string): Promise<{
  readonly endpointDevice: string;
  readonly endpointInode: string;
}> {
  let metadata: Awaited<ReturnType<typeof stat>>;
  try {
    metadata = await stat(path, { bigint: true });
  } catch (error) {
    throw new TypeError("tmux socket path does not name a usable local socket", { cause: error });
  }
  if (!metadata.isSocket()) {
    throw new TypeError("tmux socket path does not name a usable local socket");
  }
  return {
    endpointDevice: metadata.dev.toString(),
    endpointInode: metadata.ino.toString(),
  };
}

function sameSocketIdentity(
  left: Pick<ServerAuthority, "endpointDevice" | "endpointInode">,
  right: Pick<ServerAuthority, "endpointDevice" | "endpointInode">,
): boolean {
  return left.endpointDevice === right.endpointDevice && left.endpointInode === right.endpointInode;
}

/** Read one daemon's physical socket and complete process generation together. */
export async function readServerAuthority(
  tmux: Server,
  signal?: AbortLike,
): Promise<ServerAuthority> {
  const lines = await tmux.cmd("display-message", ["-p", AUTHORITY_FORMAT], {
    ...(signal === undefined ? {} : { signal }),
    target: null,
  });
  const fields = lines.length === 1 ? lines[0]?.split(";") : undefined;
  const pid = fields?.[0];
  const startTime = fields?.[1];
  // Rejoined, not indexed: a socket path containing `;` arrives split.
  const socketPath = fields === undefined ? undefined : fields.slice(2).join(";");
  if (
    (fields?.length ?? 0) < 3 ||
    socketPath === undefined ||
    socketPath === "" ||
    !isAbsolute(socketPath) ||
    !/^[1-9][0-9]*$/u.test(pid ?? "") ||
    !/^[1-9][0-9]*$/u.test(startTime ?? "")
  ) {
    throw new TypeError("tmux returned no usable socket and daemon identity");
  }
  assertSafeRouteValue("tmux socket path", socketPath);
  const selectedPath = tmux.socketPath ?? socketPath;
  if (!isAbsolute(selectedPath)) {
    throw new TypeError("tmux returned no usable socket and daemon identity");
  }
  assertSafeRouteValue("selected tmux socket path", selectedPath);
  return Object.freeze({
    ...(await socketIdentity(selectedPath)),
    pid: pid ?? "",
    socketPath,
    startTime: startTime ?? "",
  });
}

/** A client tmux is currently drawing for, and what it is showing. */
export interface AttachedClient {
  readonly activePaneId: string | undefined;
  /** A control-mode client is a program, not a person watching a terminal. */
  readonly controlMode: boolean;
  readonly name: string;
  readonly sessionName: string | undefined;
  readonly tty: string | undefined;
}

export interface CallerIdentity {
  /** Panes a human client currently has active, which are the risky ones. */
  readonly attendedPaneIds: readonly string[];
  readonly clients: readonly AttachedClient[];
  /** The pane this MCP process runs in, when it runs inside tmux at all. */
  readonly callerPaneId: string | undefined;
  /**
   * Whether the caller's pane lives on the server this process drives.
   *
   * Requires the physical socket, daemon process, pane, and session to agree
   * with one authenticated observation.
   */
  readonly callerPaneIsOnThisServer: boolean;
  /** A malformed or incoherent caller/client context blocks every pane input route. */
  readonly inputProblem?: InputProblem;
  readonly serverPid: string | undefined;
  readonly serverSocketPath?: string;
  readonly serverStartTime?: string;
}

/**
 * Resolve who is where, from one snapshot and one identity read.
 *
 * Takes the snapshot rather than acquiring one so a tool that already has an
 * instant reports on that instant instead of a later one.
 */
export async function resolveCallerIdentity(
  tmux: Server,
  snapshot: ServerSnapshot,
  caller: CallerEnvironment = readCallerEnvironment(),
  authority?: ServerAuthority,
): Promise<CallerIdentity> {
  const observed = authority ?? (await readServerAuthority(tmux));
  const attachedClients = snapshot.clients.toArray();
  const panePlacements = snapshot.panes.toArray();
  // A client's own reported state can catch up on a later snapshot; this
  // process's frozen view of itself cannot, so the two get different advice.
  const clientProblem = (message: string): InputProblem => ({ message, retryable: true });
  const callerProblem = (message: string): InputProblem => ({ message, retryable: false });
  let inputProblem = caller.problem;
  const clients = attachedClients.map((client): AttachedClient => ({
    activePaneId: client.pane?.id,
    controlMode: client.controlMode === true,
    name: client.name ?? "",
    sessionName: client.session?.name ?? undefined,
    tty: client.tty ?? undefined,
  }));

  // A terminal client sees every split in its window. Only a confirmed zoom
  // narrows that to its active pane; an absent flag keeps the conservative set.
  const attended = attachedClients.flatMap((client) => {
    if (typeof client.controlMode !== "boolean") {
      inputProblem ??= clientProblem("A tmux client has no usable control-mode state.");
      return [];
    }
    if (client.controlMode) return [];
    const pane = client.pane;
    if (pane === undefined || !/^%(?:0|[1-9][0-9]*)$/u.test(pane.id)) {
      inputProblem ??= clientProblem("A terminal tmux client has no usable active-pane state.");
      return [];
    }
    const window = client.window;
    if (window === undefined || typeof window.zoomedFlag !== "boolean") {
      inputProblem ??= clientProblem("A terminal tmux client has no usable zoom state.");
      return [];
    }
    const sessionId = client.session?.id;
    if (
      !/^\$(?:0|[1-9][0-9]*)$/u.test(sessionId ?? "") ||
      !/^@(?:0|[1-9][0-9]*)$/u.test(window.id)
    ) {
      inputProblem ??= clientProblem(
        "A terminal tmux client has no usable session or window state.",
      );
      return [];
    }
    const matchesPlacement = (candidate: (typeof panePlacements)[number]): boolean =>
      candidate.format.session_id === sessionId &&
      (candidate.window?.id ?? candidate.format.window_id) === window.id;
    if (
      !panePlacements.some((candidate) => candidate.id === pane.id && matchesPlacement(candidate))
    ) {
      inputProblem ??= clientProblem(
        "A terminal tmux client's active pane disagrees with its session or window placement.",
      );
      return [];
    }
    if (window.zoomedFlag) return [pane.id];
    const visible = window.panes.toArray();
    if (visible.some((candidate) => !/^%(?:0|[1-9][0-9]*)$/u.test(candidate.id))) {
      inputProblem ??= clientProblem("A terminal tmux client has malformed visible-pane state.");
      return [];
    }
    if (
      visible.some(
        (candidate) =>
          !panePlacements.some(
            (placement) => placement.id === candidate.id && matchesPlacement(placement),
          ),
      )
    ) {
      inputProblem ??= clientProblem(
        "A terminal tmux client's visible panes disagree with its session or window placement.",
      );
      return [];
    }
    if (!visible.some((candidate) => candidate.id === pane.id)) {
      inputProblem ??= clientProblem(
        "A terminal tmux client's active pane is absent from its visible window.",
      );
      return [];
    }
    return visible.map((candidate) => candidate.id);
  });

  let sameServer = false;
  let selectsServer = false;
  if (caller.status === "attached") {
    const callerPath = caller.socketPath ?? "";
    const sameNamedEndpoint = normalize(callerPath) === normalize(observed.socketPath);
    if (callerPath === observed.socketPath) {
      selectsServer = true;
    } else if (caller.serverPid === observed.pid) {
      try {
        selectsServer = sameSocketIdentity(await socketIdentity(callerPath), observed);
        if (!selectsServer) {
          inputProblem ??= callerProblem(
            "The caller's tmux socket alias does not select the observed daemon.",
          );
        }
      } catch {
        inputProblem ??= callerProblem("The caller's tmux socket alias is no longer usable.");
      }
    } else if (sameNamedEndpoint) {
      inputProblem ??= callerProblem(
        "The caller's tmux pane, session, or daemon generation is no longer current.",
      );
    }
  }
  if (caller.status === "attached" && selectsServer) {
    const paneMatchesSession = panePlacements.some(
      (candidate) =>
        candidate.id === caller.paneId && candidate.format.session_id === caller.sessionId,
    );
    const sessionExists = snapshot.sessions
      .toArray()
      .some((session) => session.id === caller.sessionId);
    if (caller.serverPid !== observed.pid || !paneMatchesSession || !sessionExists) {
      inputProblem ??= callerProblem(
        "The caller's tmux pane, session, or daemon generation is no longer current.",
      );
    } else {
      sameServer = true;
    }
  }

  return {
    attendedPaneIds: [...new Set(attended)],
    callerPaneId: caller.paneId,
    callerPaneIsOnThisServer: sameServer,
    clients,
    ...(inputProblem === undefined ? {} : { inputProblem }),
    serverPid: observed.pid,
    serverSocketPath: observed.socketPath,
    serverStartTime: observed.startTime,
  };
}

/** Whether writing to `paneId` would type into this process's own terminal. */
export function isCallerPane(identity: CallerIdentity, paneId: string): boolean {
  return identity.callerPaneIsOnThisServer && identity.callerPaneId === paneId;
}

/** Whether a person is currently looking at `paneId`. */
export function isAttended(identity: CallerIdentity, paneId: string): boolean {
  return identity.attendedPaneIds.includes(paneId);
}
