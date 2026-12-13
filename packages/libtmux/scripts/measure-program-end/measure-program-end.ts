import { release } from "node:os";
import { runBoundedCommand } from "../../../../scripts/bounded_process/bounded_process.js";
import { MARK, RUN } from "../../src/_internal/operations/program_start.js";
import { parsePaneId } from "../../src/_internal/runtime/ids.js";
import { capabilitySince, hasCapability } from "../../src/_internal/support/capabilities.js";
import { enterSandbox, runWithCleanup } from "../../src/_internal/test/testkit.js";
import { Server } from "../../src/index.js";

const LINGER = "sleep 0.05 2>/dev/null || sleep 1; ";
if (!RUN.includes(LINGER))
  throw new Error("the wrapper no longer lingers the way this script cuts it");
const SHAPES: Readonly<Record<string, string>> = {
  bare: 'exec "$0" "$@"',
  unlingered: MARK + RUN.replace(LINGER, ""),
  shipped: MARK + RUN,
};
const LINES = 3000;
const EXPECTED = Array.from({ length: LINES }, (_, i) => String(i + 1)).join("\n");
const PATH_MARK = "ltx-measure-mark";

// `respawn-pane` and `wait-for -E` must share a native list. `Server.pipeline` uses separate clients.
async function tmux(binary: string, socket: string, args: readonly string[]): Promise<string> {
  const result = await runBoundedCommand([binary, "-S", socket, "-f", "/dev/null", ...args], {
    env: process.env,
    maxOutputBytes: 64 * 1024,
    timeoutMilliseconds: 15_000,
  });
  if (result.termination !== "exited" || result.exitCode !== 0) {
    throw new Error(
      `${binary} ${args[0]} ${result.termination} (${String(result.exitCode)}) ${result.stderr.trim()}`.trim(),
    );
  }
  return result.stdout;
}

interface Tally {
  whole: number;
  marked: number;
  markedButCut: number;
}

/** Run one program in a fresh session and read back what the pane kept. */
async function runOnce(
  binary: string,
  socket: string,
  script: string,
  argv: readonly string[],
): Promise<{ whole: boolean; marked: boolean }> {
  await tmux(binary, socket, [
    "new-session",
    "-d",
    "-s",
    "run",
    "-x",
    "80",
    "-y",
    "24",
    "--",
    "true",
    ";",
    "set",
    "-t",
    "=run:",
    "history-limit",
    "5000",
    ";",
    "set",
    "-w",
    "-t",
    "=run:",
    "remain-on-exit",
    "on",
    ";",
    "set",
    "-w",
    "-t",
    "=run:",
    "remain-on-exit-format",
    "",
  ]);
  const pane = parsePaneId(
    (await tmux(binary, socket, ["display", "-p", "-t", "=run:", "#{pane_id}"])).trim(),
  );
  await tmux(binary, socket, [
    "respawn-pane",
    "-k",
    "-t",
    pane,
    "--",
    "sh",
    "-c",
    script,
    ...argv,
    ";",
    "wait-for",
    "-E",
    "-F",
    `#{==:#{pane},${pane}}`,
    "pane-died",
  ]);
  const shown = await tmux(binary, socket, [
    "capture-pane",
    "-p",
    "-J",
    "-S",
    "-",
    "-E",
    "-",
    "-t",
    pane,
  ]);
  const exit = await tmux(binary, socket, [
    "display",
    "-p",
    "-t",
    pane,
    "#{pane_dead_status}:#{pane_path}",
  ]);
  const result = readCapture(shown, exit);
  await tmux(binary, socket, ["kill-session", "-t", "=run"]);
  return result;
}

/** Reject a failed producer before counting missing lines. */
export function readCapture(shown: string, exit: string): { whole: boolean; marked: boolean } {
  if (!exit.startsWith("0:")) throw new Error(`seq did not exit successfully (${exit.trim()})`);
  const path = exit.slice(2).trimEnd();
  return {
    marked: path === PATH_MARK,
    whole: shown.trimEnd() === EXPECTED,
  };
}

async function probe(
  binary: string,
  shape: string,
  runs: number,
  signal: AbortSignal,
): Promise<Tally> {
  const tally: Tally = { marked: 0, markedButCut: 0, whole: 0 };
  const script = SHAPES[shape] ?? "";
  const argv =
    shape === "bare" ? ["seq", "1", String(LINES)] : ["seq", PATH_MARK, "1", String(LINES)];
  return Server.withPrivate(
    async (server) => {
      const socket = server.socketPath;
      if (socket === undefined) throw new Error("missing private socket");
      await server.cmd("new-session", ["-d", "-s", "keep", "--", "cat"]);
      for (let run = 0; run < runs && !signal.aborted; run += 1) {
        // eslint-disable-next-line no-await-in-loop -- Each probe reuses the session name.
        const { marked, whole } = await runOnce(binary, socket, script, argv);
        tally.whole += whole ? 1 : 0;
        tally.marked += marked ? 1 : 0;
        tally.markedButCut += marked && !whole ? 1 : 0;
      }
      return tally;
    },
    { tmuxBin: binary },
  );
}

async function measureShape(binary: string, shape: string, runs: number): Promise<Tally> {
  const stop = new AbortController();
  const probes = Array.from({ length: 3 }, () => probe(binary, shape, runs, stop.signal));
  const results = await Promise.all(probes).catch(async (cause: unknown) => {
    stop.abort();
    await Promise.allSettled(probes);
    throw cause;
  });
  const tally: Tally = { marked: 0, markedButCut: 0, whole: 0 };
  for (const one of results) {
    tally.whole += one.whole;
    tally.marked += one.marked;
    tally.markedButCut += one.markedButCut;
  }
  return tally;
}

async function main(): Promise<void> {
  const [runsArgument, roundsArgument, ...binaries] = process.argv.slice(2);
  const runs = Number(runsArgument);
  const rounds = Number(roundsArgument);
  if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isSafeInteger(rounds) || rounds < 1) {
    throw new TypeError(
      "usage: bun packages/libtmux/scripts/measure-program-end/measure-program-end.ts <runs per probe> <rounds> <tmux>...",
    );
  }
  if (binaries.length === 0) throw new TypeError("name at least one tmux binary");
  const sandbox = await enterSandbox();
  const range = (values: readonly number[]): string =>
    `${String(Math.min(...values))}-${String(Math.max(...values))}`;
  await runWithCleanup(async () => {
    for (const binary of binaries) {
      // eslint-disable-next-line no-await-in-loop -- one tmux at a time.
      const { version: detected } = await Server.withPrivate((server) => server.probeVersion(), {
        tmuxBin: binary,
      });
      const version = `tmux ${detected.raw}`;
      if (!hasCapability("program-run", detected)) {
        throw new Error(
          `${binary} reports ${version}. Program runs require tmux ${capabilitySince("program-run").raw} or newer.`,
        );
      }
      const started = performance.now();
      const seen = new Map<string, Tally[]>(Object.keys(SHAPES).map((shape) => [shape, []]));
      for (let round = 1; round <= rounds; round += 1) {
        for (const shape of Object.keys(SHAPES)) {
          // eslint-disable-next-line no-await-in-loop -- one shape at a time, three probes at once.
          const tally = await measureShape(binary, shape, runs);
          seen.get(shape)?.push(tally);
          console.log(
            `${version} round ${String(round)} ${shape}: whole ${String(tally.whole)} of ` +
              `${String(runs * 3)}, mark shown ${String(tally.marked)}, ` +
              `mark on a cut run ${String(tally.markedButCut)}`,
          );
        }
      }
      for (const [shape, tallies] of seen) {
        const lost = tallies.map((tally) => runs * 3 - tally.whole);
        const markedButCut = tallies.reduce((total, tally) => total + tally.markedButCut, 0);
        console.log(
          `${version} ${shape} over ${String(rounds)} ${rounds === 1 ? "round" : "rounds"}: lost ${range(lost)} of ` +
            `${String(runs * 3)} a round, ${String(lost.reduce((a, b) => a + b, 0))} in all; ` +
            `mark on a cut run ${String(markedButCut)}`,
        );
      }
      console.log(
        `${binary} on ${process.platform} ${release()} ${process.arch}, 80x24, ${(performance.now() - started).toFixed(0)} ms`,
      );
    }
  }, sandbox.release);
}

if (import.meta.main) await main();
