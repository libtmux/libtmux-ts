import { Server } from "../../packages/libtmux/src/server.js";

// Capture the explicit endpoint before the sandbox clears tmux socket aliases.
const arenaEnvironment = {
  LIBTMUX_ARENA_DESCRIPTOR: process.env.LIBTMUX_ARENA_DESCRIPTOR,
  LIBTMUX_ARENA_ARTIFACT: process.env.LIBTMUX_ARENA_ARTIFACT,
  LIBTMUX_SOCKET_PATH: process.env.LIBTMUX_SOCKET_PATH,
  LIBTMUX_TMUX_BIN: process.env.LIBTMUX_TMUX_BIN,
};

export type ArenaRoute =
  | { readonly kind: "fixture" }
  | {
      readonly kind: "arena";
      readonly socketPath: string;
      readonly tmuxBin: string;
    };

export function arenaRoute(
  artifact: string,
  environment: Readonly<Record<string, string | undefined>> = arenaEnvironment,
): ArenaRoute {
  if (
    environment.LIBTMUX_ARENA_DESCRIPTOR === undefined ||
    environment.LIBTMUX_ARENA_DESCRIPTOR === ""
  ) {
    return { kind: "fixture" };
  }
  const actualArtifact = environment.LIBTMUX_ARENA_ARTIFACT;
  const socketPath = environment.LIBTMUX_SOCKET_PATH;
  const tmuxBin = environment.LIBTMUX_TMUX_BIN;
  if (
    actualArtifact === undefined ||
    actualArtifact === "" ||
    socketPath === undefined ||
    socketPath === "" ||
    tmuxBin === undefined ||
    tmuxBin === ""
  ) {
    throw new Error("arena contract is incomplete");
  }
  if (actualArtifact !== artifact) {
    throw new Error(`arena artifact does not select ${artifact}`);
  }
  return { kind: "arena", socketPath, tmuxBin };
}

export function arenaServer(
  route: ArenaRoute,
  environment: Readonly<Record<string, string | undefined>>,
): Server | undefined {
  if (route.kind === "fixture") return undefined;
  return new Server({
    environment,
    socketPath: route.socketPath,
    tmuxBin: route.tmuxBin,
  });
}

/** The one `LIBTMUX_ARENA_EVIDENCE` line the docs-arena supervisor requires. */
export async function arenaEvidence(
  artifact: string,
  server: Server,
  socketPath: string,
): Promise<string> {
  const { pid } = await server.daemonIdentity();
  const [actualSocketPath] = await server.cmd("display-message", [
    "-p",
    "#{socket_path}",
  ]);
  const challenge = (await server.showGlobalOptions("session")).get(
    "@libtmux_arena_challenge",
  );
  const serverPid = Number(pid);
  if (!Number.isSafeInteger(serverPid) || serverPid < 1) {
    throw new Error("arena server reported an invalid pid");
  }
  if (actualSocketPath !== socketPath) {
    throw new Error("arena socket does not match requested endpoint");
  }
  if (challenge === undefined || challenge === "")
    throw new Error("arena challenge is empty");
  return JSON.stringify({
    artifact,
    challenge,
    schema: 1,
    server_pid: serverPid,
    socket_path: actualSocketPath,
  });
}

// An arena rerun reuses the example's fixed session names on the same daemon.
export async function arenaReset(
  server: Server,
  sessionNames: readonly string[],
): Promise<void> {
  const snapshot = await server.snapshot();
  for (const name of sessionNames) {
    const found = snapshot.sessions.first({ name });
    // eslint-disable-next-line no-await-in-loop -- Keep the caller's order.
    if (found !== undefined) await found.kill().catch(() => undefined);
  }
}
