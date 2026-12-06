import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  makeTestDirectory,
  procStatExited,
} from "../../../packages/libtmux/src/_internal/test/testkit.js";

const wrapper = fileURLToPath(new URL("../check-tmux-isolation.ts", import.meta.url));

async function check(
  command: readonly string[],
  env = process.env,
): Promise<{ readonly code: number; readonly stderr: string }> {
  const child = Bun.spawn([process.execPath, wrapper, ...command], {
    env,
    stderr: "pipe",
    stdout: "ignore",
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { code, stderr };
}

test("preserves the exit status of an isolated command", async () => {
  expect(await check([process.execPath, "-e", "process.exit(0)"])).toEqual({
    code: 0,
    stderr: "",
  });
  expect(await check([process.execPath, "-e", "process.exit(7)"])).toEqual({
    code: 7,
    stderr: "",
  });
});

test("detects a client that only reads the caller's server", async () => {
  const result = await check(["tmux", "list-sessions"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("reached the server named by TMUX");
  expect(result.stderr).not.toContain("decoy session disappeared");
});

test("detects the loss of the decoy session", async () => {
  const result = await check(["tmux", "kill-server"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("decoy session disappeared");
});

test("detects a named lookup even when no server is listening there", async () => {
  const result = await check(["tmux", "-L", "unused", "list-sessions"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("resolved a socket under the caller's TMUX_TMPDIR");
});

test("stops a named server and keeps its environment-derived name out of diagnostics", async () => {
  const evidence = await makeTestDirectory("ltx-decoy-test-");
  const rootRecord = join(evidence, "root");
  const secret = "ltx-ambient-sentinel";
  const script = [
    "const { LTX_TEST_DECOY_NAME, LTX_TEST_DECOY_RECORD, TMUX_TMPDIR } = process.env;",
    "await Bun.write(LTX_TEST_DECOY_RECORD, TMUX_TMPDIR);",
    'const result = Bun.spawnSync(["tmux", "-L", LTX_TEST_DECOY_NAME, "-f", "/dev/null", "new-session", "-d", "sleep", "600"], { env: process.env });',
    "if (result.exitCode !== 0) process.exit(8);",
    'await Bun.write(LTX_TEST_DECOY_RECORD + ".pid", Bun.spawnSync(["tmux", "-L", LTX_TEST_DECOY_NAME, "display-message", "-p", "#{pid}"], { env: process.env }).stdout);',
  ].join("\n");
  try {
    const result = await check([process.execPath, "-e", script], {
      ...process.env,
      LTX_TEST_DECOY_NAME: secret,
      LTX_TEST_DECOY_RECORD: rootRecord,
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("resolved a socket under the caller's TMUX_TMPDIR");
    expect(result.stderr).not.toContain(secret);
    const root = await readFile(rootRecord, "utf8");
    const pid = (await readFile(rootRecord + ".pid", "utf8")).trim();
    expect(pid).toMatch(/^\d+$/u);
    expect(existsSync(root)).toBe(false);
    // Detached tmux daemons can remain in /proc as zombies until init collects them.
    const processStat = `/proc/${pid}/stat`;
    const stopped = async () => {
      const stat = await readFile(processStat, "utf8").catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
        throw error;
      });
      return stat === "" || procStatExited(stat);
    };
    const deadline = Date.now() + 1_000;
    // eslint-disable-next-line no-await-in-loop -- the daemon can exit just after the socket closes.
    while (!(await stopped()) && Date.now() < deadline) {
      // eslint-disable-next-line no-await-in-loop -- pace the poll.
      await Bun.sleep(10);
    }
    expect(await stopped()).toBe(true);
  } finally {
    await rm(evidence, { force: true, recursive: true });
  }
});

test.skipIf(!Bun.which("mise"))("mise gives same-named checkouts separate sockets", async () => {
  const root = await makeTestDirectory("ltx-mise-");
  async function socket(cwd: string): Promise<string> {
    const child = Bun.spawn(["mise", "exec", "--", "printenv", "LIBTMUX_SOCKET"], {
      cwd,
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        MISE_CONFIG_DIR: join(root, "config"),
        MISE_DATA_DIR: join(root, "data"),
        MISE_STATE_DIR: join(root, "state"),
        MISE_TRUSTED_CONFIG_PATHS: root,
        MISE_OFFLINE: "1",
      },
      stdout: "pipe",
    });
    const [status, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    expect(status).toBe(0);
    return output.trim();
  }
  try {
    const config = new URL("../../../.mise.toml", import.meta.url);
    const [left, right] = await Promise.all(
      ["left", "right"].map(async (parent) => {
        const cwd = join(root, parent, "shared");
        await mkdir(cwd, { recursive: true });
        await copyFile(config, join(cwd, ".mise.toml"));
        return socket(cwd);
      }),
    );
    expect(left).toMatch(/^libtmux-ts-/);
    expect(right).toMatch(/^libtmux-ts-/);
    expect(right).not.toBe(left);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
