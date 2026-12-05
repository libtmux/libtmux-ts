import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { enterSandbox, SANDBOX_ENV } from "../../packages/libtmux/src/_internal/test/testkit.js";

const command = process.argv.slice(2);
if (command.length === 0) {
  process.stderr.write(
    "usage: bun scripts/tmux_isolation/check-tmux-isolation.ts <command> [argument ...]\n",
  );
  process.exit(2);
}

const tmuxBin = process.env["LIBTMUX_TMUX_BIN"] ?? "tmux";
const outside = { ...process.env };
delete outside[SANDBOX_ENV];
const decoy = await enterSandbox(outside, { tmux: tmuxBin });
const logDirectory = join(decoy.root, "logs");
const socket = join(decoy.root, "decoy");
const named = join(decoy.root, `tmux-${String(process.getuid?.() ?? 0)}`);

function tmux(args: readonly string[], env = outside, cwd = decoy.root): SpawnSyncReturns<string> {
  return spawnSync(tmuxBin, args, {
    cwd,
    encoding: "utf8",
    env,
    killSignal: "SIGKILL",
    timeout: 5_000,
  });
}

const cancellation = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => cancellation.abort());
}

let code = 1;
try {
  await mkdir(logDirectory, { mode: 0o700 });
  const startup = tmux(
    ["-vv", "-f", "/dev/null", "-S", socket, "new-session", "-d", "-s", "decoy", "sleep", "86400"],
    outside,
    logDirectory,
  );
  if (startup.status !== 0) throw new Error("could not start the tmux decoy");

  const identity = tmux(["-S", socket, "display-message", "-p", "#{pid} #{pane_id}"]);
  const id = identity.status === 0 && /^(\d+) (%\d+)$/u.exec(identity.stdout.trim());
  if (!id) {
    throw new Error("could not identify the tmux decoy");
  }
  const [, pid, pane] = id;
  const log = join(logDirectory, `tmux-server-${pid}.log`);
  const inside: NodeJS.ProcessEnv = { ...outside, TMUX: `${socket},${pid},0`, TMUX_PANE: pane };
  delete inside[SANDBOX_ENV];

  async function clients(): Promise<number> {
    return (await readFile(log, "utf8")).split("\n").filter((line) => line.includes(" new client "))
      .length;
  }

  const beforeControl = await clients();
  if (tmux(["list-sessions"], inside).status !== 0 || (await clients()) <= beforeControl) {
    throw new Error("the tmux decoy missed a bare client");
  }

  tmux(["-L", "isolation-probe", "list-sessions"], inside);
  if (!existsSync(named)) throw new Error("the tmux decoy missed a named socket lookup");
  await rmdir(named);
  const beforeCommand = await clients();

  code = await Bun.spawn(command, {
    env: inside,
    killSignal: "SIGKILL",
    signal: cancellation.signal,
    stdio: ["inherit", "inherit", "inherit"],
  }).exited;

  const findings: string[] = [];
  if ((await clients()) > beforeCommand) findings.push("reached the server named by TMUX");
  if (tmux(["-S", socket, "has-session", "-t", "=decoy"]).status !== 0) {
    findings.push("the decoy session disappeared");
  }
  if (existsSync(named)) findings.push("resolved a socket under the caller's TMUX_TMPDIR");
  if (findings.length > 0) throw new Error(findings.join("\n"));
} catch (error) {
  process.stderr.write(`tmux isolation check failed\n${String(error)}\n`);
  code = 1;
} finally {
  tmux(["-S", socket, "kill-server"]);
  // The verbose log can contain the gate's environment.
  try {
    await rm(logDirectory, { force: true, recursive: true });
  } finally {
    try {
      await decoy.release();
    } catch {
      process.stderr.write("The tmux decoy directory needed cleanup after the check\n");
      code = 1;
    }
  }
}
process.exitCode = code;
