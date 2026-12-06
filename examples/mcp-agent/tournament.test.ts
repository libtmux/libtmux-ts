import { expect } from "bun:test";
import * as release from "../../packages/libtmux/tests/support/tmux_release.js";
import { withServer } from "../test-support/with-server.js";
import { connectTournament, playTournament } from "./tournament.js";

release.testControl(
  "the stdio tournament reads all 28 boards in ordered batches " +
    "and follows a moved board",
  async () => {
    await withServer(async (fixture) => {
      const client = await connectTournament(fixture.socketPath, {
        ...fixture.controllerEnvironment,
        LIBTMUX_TMUX_BIN: fixture.tmuxExecutable,
      });
      try {
        const { batchSizes, delta, matches, scores, standings } =
          await playTournament(client, 8);
        expect(batchSizes).toEqual([16, 12]);
        expect(
          new Set(
            matches.map(({ home, away }) => [home, away].sort().join(" ")),
          ).size,
        ).toBe(28);
        expect(scores.map((score) => score?.id)).toEqual(
          Array.from({ length: 28 }, (_, i) => i + 1),
        );
        expect(scores.at(0)).toEqual({ id: 1, home: 2, away: 0 });
        expect(scores.at(-1)).toEqual({ id: 28, home: 0, away: 1 });
        expect(delta).toContain("BOARD 28 0 1");
        expect(standings.map(({ team, points }) => [team, points])).toEqual([
          ["Foxes", 9],
          ["Lynx", 9],
          ["Owls", 7],
          ["Bears", 7],
          ["Hawks", 7],
          ["Ravens", 7],
          ["Wolves", 6],
          ["Otters", 6],
        ]);
      } finally {
        await client.close();
      }
    });
  },
  60_000,
);
