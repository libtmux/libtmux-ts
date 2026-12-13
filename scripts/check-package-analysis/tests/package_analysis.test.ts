import { expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestDirectory } from "../../../packages/libtmux/src/_internal/test/testkit.js";
import {
  killIfRunning,
  processExists,
  waitForMarker,
  waitForProcessExit,
} from "../../../packages/libtmux/tests/support/converge.js";

const checker = fileURLToPath(new URL("../check-package-analysis.ts", import.meta.url));

test.skipIf(process.platform === "win32")(
  "bounds an analyzer descendant that keeps its output pipes open",
  async () => {
    const root = await makeTestDirectory("ltx-package-analysis-bound-");
    const packageRoot = join(root, "package");
    const marker = join(root, "descendant.pid");
    const bunPreload = join(root, "bun-preload.mjs");
    const nodePreload = join(root, "node-preload.mjs");
    await mkdir(packageRoot);
    await Bun.write(
      bunPreload,
      `
const spawn = Bun.spawn.bind(Bun);
const schedule = globalThis.setTimeout;
let analyzerStarted = false;
Bun.spawn = (command, options) => {
  const child = spawn(command, options);
  const executable = Array.isArray(command) ? command[0] : command.cmd?.[0];
  if (typeof executable === "string" && executable.endsWith("/publint")) {
    analyzerStarted = true;
  }
  return child;
};
globalThis.setTimeout = (callback, delay, ...arguments_) => {
  const timer = schedule(callback, delay, ...arguments_);
  if (analyzerStarted && delay === 60_000) {
    // The test closes stdin once the descendant owns both output pipes.
    void Bun.stdin.text().then(() => {
      clearTimeout(timer);
      callback(...arguments_);
    });
  }
  return timer;
};
`,
    );
    await Bun.write(
      nodePreload,
      `
import { spawn } from "node:child_process";

if (process.argv.some((argument) => argument.includes("publint"))) {
  spawn(
    process.execPath,
    ["-e", ${JSON.stringify(
      [
        'process.on("SIGTERM", () => {});',
        'require("node:fs").writeFileSync(process.argv[1], process.pid + "\\n");',
        "setTimeout(() => process.exit(0), 4_000);",
      ].join("\n"),
    )}, ${JSON.stringify(marker)}],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  setInterval(() => {}, 60_000);
}
`,
    );
    await Bun.write(
      join(packageRoot, "package.json"),
      `${JSON.stringify({
        files: ["index.d.ts", "index.js"],
        name: "ltx-package-analysis-fixture",
        type: "module",
        version: "1.0.0",
      })}\n`,
    );
    await Promise.all([
      writeFile(join(packageRoot, "README.md"), "# Analysis fixture\n"),
      writeFile(join(packageRoot, "index.d.ts"), "export declare const value: number;\n"),
      writeFile(join(packageRoot, "index.js"), "export const value = 1;\n"),
    ]);

    const analysis = Bun.spawn([process.execPath, "--preload", bunPreload, checker], {
      cwd: packageRoot,
      env: {
        ...process.env,
        BUN_FEATURE_FLAG_NO_ORPHANS: "0",
        NODE_OPTIONS: `--import=${nodePreload}`,
      },
      stdin: "pipe",
      stderr: "pipe",
      stdout: "pipe",
    });
    const completion = Promise.all([
      analysis.exited,
      new Response(analysis.stdout).text(),
      new Response(analysis.stderr).text(),
    ]);
    let descendantPid = 0;

    try {
      const ready = await waitForMarker(marker, (text) => /^[1-9]\d*\n$/u.test(text), 10_000).then(
        (pid) => ({ pid: Number(pid) }),
        (cause: unknown) => ({ cause }),
      );
      if ("pid" in ready) descendantPid = ready.pid;
      const startedAt = performance.now();
      await analysis.stdin.end();
      const [exitCode, stdout, stderr] = await completion;
      if ("cause" in ready) {
        throw new Error(
          `Analyzer child did not report its PID. Checker exited ${String(exitCode)}\n${stdout}${stderr}`,
          { cause: ready.cause },
        );
      }
      expect(exitCode).not.toBe(0);
      expect(stdout).toBe("");
      expect(stderr).toContain("publint exceeded 60000ms");
      await waitForProcessExit(descendantPid);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect(processExists(descendantPid)).toBe(false);
    } finally {
      if (processExists(analysis.pid)) killIfRunning(analysis.pid);
      if (descendantPid > 0) killIfRunning(descendantPid);
      await completion.catch(() => undefined);
      await rm(root, { force: true, recursive: true });
    }
  },
  20_000,
);
