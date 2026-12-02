import { expect } from "bun:test";
import { testControl } from "../../packages/libtmux/tests/support/tmux_release.js";
import { withServer } from "../test-support/with-server.js";
import { connectTournament, playTournament } from "./tournament.js";

testControl(
  "the stdio tournament reads all 28 boards in ordered batches and follows a moved board",
  async () => {
    await withServer(async (fixture) => {
      const client = await connectTournament(fixture.socketPath, {
        ...fixture.controllerEnvironment,
        LIBTMUX_TMUX_BIN: fixture.tmuxExecutable,
      });
      try {
        const { batchSizes, delta, matches, scores } = await playTournament(client, 8);
        expect(batchSizes).toEqual([16, 12]);
        expect(new Set(matches.map(({ home, away }) => [home, away].sort().join(" "))).size).toBe(
          28,
        );
        expect(scores.map((score) => score?.id)).toEqual(
          Array.from({ length: 28 }, (_, i) => i + 1),
        );
        expect(scores.at(0)).toEqual({ id: 1, home: 2, away: 0 });
        expect(scores.at(-1)).toEqual({ id: 28, home: 0, away: 1 });
        expect(delta).toContain("BOARD 28 0 1");
      } finally {
        await client.close();
      }
    });
  },
  60_000,
);
