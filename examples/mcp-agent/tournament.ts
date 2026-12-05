import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import * as stdio from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Server } from "libtmux/server";

const batchLimit = 16;
const session = "tournament";
const archive = "archive";
const roster = [
  "Foxes",
  "Owls",
  "Bears",
  "Hawks",
  "Wolves",
  "Lynx",
  "Ravens",
  "Otters",
];

interface Match {
  readonly id: number;
  readonly home: string;
  readonly away: string;
  readonly paneId: string;
  readonly windowId: string;
}

interface Score {
  readonly id: number;
  readonly home: number;
  readonly away: number;
}

type Input = { readonly paneId: string; readonly keys: string };

async function call<T>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError === true || result.structuredContent === undefined) {
    throw new Error(name + ": " + JSON.stringify(result.content));
  }
  return result.structuredContent as T;
}

export async function connectTournament(
  socketPath: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<Client> {
  const env = { ...environment };
  for (const name of Object.keys(env)) {
    if (
      name.startsWith("LIBTMUX_") &&
      name !== "LIBTMUX_TMUX_BIN" &&
      name !== "LIBTMUX_TMUX_CONFIG"
    ) {
      delete env[name];
    }
  }
  delete env.TMUX;
  delete env.TMUX_PANE;
  const client = new Client({ name: "tournament", version: "0.0.0" });
  const transport = new stdio.StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(
        new URL("../../packages/mcp/src/server.ts", import.meta.url),
      ),
    ],
    env: {
      ...env,
      LIBTMUX_SOCKET_PATH: socketPath,
      LIBTMUX_TOOLSETS: "inspect,execute,manage",
    },
  });
  try {
    await client.connect(transport);
  } catch (error) {
    await client.close();
    throw error;
  }
  return client;
}

/** Rotate one fixed team through the field, using a bye for an odd roster. */
function rounds(teams: readonly string[]): [string, string][][] {
  const ring = teams.length % 2 === 0 ? [...teams] : [...teams, undefined];
  return Array.from({ length: ring.length - 1 }, () => {
    const matches: [string, string][] = [];
    for (let index = 0; index < ring.length / 2; index++) {
      const home = ring[index];
      const away = ring[ring.length - 1 - index];
      if (home !== undefined && away !== undefined) matches.push([home, away]);
    }
    ring.splice(1, 0, ring.pop());
    return matches;
  });
}

async function typeLines(
  client: Client,
  lines: readonly Input[],
): Promise<void> {
  for (let index = 0; index < lines.length; index += batchLimit) {
    const operations = lines
      .slice(index, index + batchLimit)
      .map(({ keys, paneId }) => ({
        keys,
        paneId,
        enter: true,
        literal: true,
      }));
    // eslint-disable-next-line no-await-in-loop -- Stop after a partial write.
    const result = await call<{ completed: number }>(
      client,
      "send_keys_batch",
      { operations },
    );
    if (result.completed !== operations.length)
      throw new Error("Only part of an input batch ran");
  }
}

async function seedBoards(
  client: Client,
  teams: readonly string[],
): Promise<Match[]> {
  await call(client, "create_session", {
    name: session,
    width: 100,
    height: 48,
  });
  const matches: Match[] = [];
  for (const [round, pairs] of rounds(teams).entries()) {
    /* eslint-disable no-await-in-loop -- tmux topology changes are ordered. */
    const tab = await call<{ paneId: string; window: { id: string } }>(
      client,
      "create_window",
      {
        name: "Round " + String(round + 1),
        session,
      },
    );
    let paneId = tab.paneId;
    for (const [index, [home, away]] of pairs.entries()) {
      if (index > 0) {
        const split = await call<{ pane: { id: string } }>(
          client,
          "split_window",
          {
            paneId,
            direction: "below",
          },
        );
        paneId = split.pane.id;
      }
      matches.push({
        id: matches.length + 1,
        home,
        away,
        paneId,
        windowId: tab.window.id,
      });
    }
    /* eslint-enable no-await-in-loop */
  }
  // Each worker accepts referee events on stdin and prints a fresh score line.
  const worker =
    'h=0; a=0; while :; do printf "BOARD %s %s %s\\n" "$0" "$h" "$a"; ' +
    'IFS= read -r goal || exit; case "$goal" in ' +
    "home) h=$((h+1));; away) a=$((a+1));; esac; done";
  await typeLines(
    client,
    matches.map(({ id, paneId }) => ({
      paneId,
      keys: `exec /bin/sh -c '${worker}' ${String(id)}`,
    })),
  );
  return matches;
}

interface BoardBatch {
  readonly truncated: boolean;
  readonly results: readonly {
    readonly index: number;
    readonly success: boolean;
    readonly resultTruncated: boolean;
    readonly error: string | null;
    readonly result: {
      readonly structuredContent?: { content: string; pane: { id: string } };
    } | null;
  }[];
}

async function readBoards(
  client: Client,
  matches: readonly Match[],
): Promise<{
  scores: (Score | undefined)[];
  batchSizes: number[];
}> {
  const scores: (Score | undefined)[] = [];
  const batchSizes: number[] = [];
  for (let index = 0; index < matches.length; index += batchLimit) {
    const part = matches.slice(index, index + batchLimit);
    // eslint-disable-next-line no-await-in-loop -- Keep batches in order.
    const batch = await call<BoardBatch>(client, "call_read_tools_batch", {
      operations: part.map(({ paneId }) => ({
        tool: "snapshot_pane",
        arguments: { paneId },
      })),
    });
    if (batch.truncated || batch.results.length !== part.length)
      throw new Error("Incomplete board batch");
    batchSizes.push(batch.results.length);
    for (const [slot, row] of batch.results.entries()) {
      const view = row.result?.structuredContent;
      const match = part[slot];
      if (
        !row.success ||
        row.resultTruncated ||
        row.index !== slot ||
        view?.pane.id !== match?.paneId
      ) {
        throw new Error(
          "Unreadable board: " + (row.error ?? "unexpected result row"),
        );
      }
      const latest = view?.content
        .match(/^BOARD (\d+) (\d+) (\d+)$/gmu)
        ?.at(-1)
        ?.split(" ");
      scores.push(
        latest === undefined
          ? undefined
          : {
              id: Number(latest[1]),
              home: Number(latest[2]),
              away: Number(latest[3]),
            },
      );
    }
  }
  return { scores, batchSizes };
}

async function expectBoards(
  client: Client,
  matches: readonly Match[],
  expected: readonly Score[],
) {
  const deadline = Date.now() + 8_000;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- Poll until boards redraw.
    const observed = await readBoards(client, matches);
    if (
      expected.every((score, i) => {
        const actual = observed.scores[i];
        return (
          actual?.id === score.id &&
          actual.home === score.home &&
          actual.away === score.away
        );
      })
    )
      return observed;
    if (Date.now() >= deadline) {
      throw new Error(
        "Expected " +
          JSON.stringify(expected) +
          "; rendered " +
          JSON.stringify(observed.scores),
      );
    }
    // eslint-disable-next-line no-await-in-loop -- Pace the board reads.
    await delay(20);
  }
}

interface Watch {
  readonly cursor: string | null;
  readonly seeded: boolean;
  readonly text: string;
}

async function archiveRound(client: Client, match: Match): Promise<string> {
  const { paneId, windowId } = match;
  const before = await call<Watch>(client, "capture_since", { paneId });
  if (before.cursor === null)
    throw new Error(
      "This example needs live pane watches and tmux 3.7 or newer",
    );

  const { session: destination } = await call<{ session: { id: string } }>(
    client,
    "create_session",
    {
      name: archive,
    },
  );
  const { window } = await call<{
    window: { placements: readonly { sessionId: string }[] };
  }>(client, "move_window", { windowId, session: destination.id });
  if (
    !window.placements.some(({ sessionId }) => sessionId === destination.id)
  ) {
    throw new Error("Round did not reach the archive");
  }

  const stale = (await client.callTool({
    name: "capture_since",
    arguments: { paneId, cursor: before.cursor },
  })) as CallToolResult;
  const earlierStream =
    `Cursor ${before.cursor} belongs to another pane or an earlier stream; ` +
    `pane ${paneId} is now at `;
  if (
    stale.isError !== true ||
    !stale.content.some(
      (block) => block.type === "text" && block.text.startsWith(earlierStream),
    )
  ) {
    throw new Error(
      "Expected the pre-move cursor to belong to the earlier stream",
    );
  }
  const after = await call<Watch>(client, "capture_since", { paneId });
  if (
    !after.seeded ||
    after.cursor === null ||
    !after.text.includes("BOARD " + String(match.id) + " ")
  ) {
    throw new Error("Could not reseed the archived board");
  }
  await typeLines(client, [{ paneId, keys: "away" }]);
  const pattern = "BOARD " + String(match.id) + " 0 1";
  const delta = await call<{ outcome: string; output: string }>(
    client,
    "wait_for_text",
    {
      paneId,
      cursor: after.cursor,
      patterns: [pattern],
      timeoutMs: 2_000,
    },
  );
  if (delta.outcome !== "matched")
    throw new Error("The archived board did not report the new goal");
  return delta.output;
}

function rankTeams(
  teams: readonly string[],
  matches: readonly Match[],
  scores: readonly (Score | undefined)[],
) {
  const table = new Map(
    teams.map((team) => [team, { team, points: 0, difference: 0, scored: 0 }]),
  );
  for (const [index, match] of matches.entries()) {
    const score = scores[index];
    if (score?.id !== match.id)
      throw new Error("Missing rendered score for match " + String(match.id));
    for (const [team, goals, conceded] of [
      [match.home, score.home, score.away],
      [match.away, score.away, score.home],
    ] as const) {
      const row = table.get(team)!;
      row.points += goals > conceded ? 3 : Number(goals === conceded);
      row.difference += goals - conceded;
      row.scored += goals;
    }
  }
  return [...table.values()].sort(
    (left, right) =>
      right.points - left.points ||
      right.difference - left.difference ||
      right.scored - left.scored,
  );
}

export async function playTournament(client: Client, teamCount: 3 | 8) {
  const teams = roster.slice(0, teamCount);
  const matches = await seedBoards(client, teams);
  const baseline = matches.map(({ id }) => ({ id, home: 0, away: 0 }));
  await expectBoards(client, matches, baseline);
  const first = matches[0];
  const last = matches.at(-1);
  if (first === undefined || last === undefined)
    throw new Error("The schedule has no matches");

  await typeLines(client, [
    { paneId: first.paneId, keys: "home" },
    { paneId: first.paneId, keys: "home" },
  ]);
  const expected = baseline.map(({ id }) => ({
    id,
    home: id === first.id ? 2 : 0,
    away: id === last.id ? 1 : 0,
  }));
  const delta = await archiveRound(client, last);
  const final = await expectBoards(client, matches, expected);
  return {
    ...final,
    matches,
    delta,
    standings: rankTeams(teams, matches, final.scores),
  };
}

async function main(): Promise<void> {
  const teamCount = Bun.argv.includes("--eight") ? 8 : 3;
  const directory = await mkdtemp("/tmp/ltx-tournament-");
  const socketPath = join(directory, "s");
  const configFile = join(directory, "tmux.conf");
  const tmuxBin = process.env.LIBTMUX_TMUX_BIN ?? "tmux";
  const server = new Server({ socketPath, tmuxBin });
  try {
    await writeFile(
      configFile,
      "set -g default-shell /bin/sh\n" +
        "set -g default-command 'ENV= exec /bin/sh -i'\n",
    );
    const client = await connectTournament(socketPath, {
      ...process.env,
      LIBTMUX_TMUX_CONFIG: configFile,
    });
    try {
      const { matches, scores, batchSizes, standings } = await playTournament(
        client,
        teamCount,
      );
      for (const [index, score] of scores.entries()) {
        const match = matches[index];
        if (match === undefined || score === undefined)
          throw new Error("Missing result");
        console.log(
          match.home +
            " " +
            String(score.home) +
            "–" +
            String(score.away) +
            " " +
            match.away,
        );
      }
      console.log("Standings");
      for (const [index, row] of standings.entries()) {
        console.log(`${index + 1}. ${row.team}  ${row.points} pts`);
      }
      console.log("Ordered read batches: " + batchSizes.join(" + "));
      console.log(
        "Final round moved to archive. The old cursor expired " +
          "and a fresh watch saw the goal.",
      );
    } finally {
      await client.close();
    }
  } finally {
    if ((await readdir(directory)).includes("s")) await server.kill();
    await rm(directory, { force: true, recursive: true });
  }
}

if (import.meta.main) await main();
