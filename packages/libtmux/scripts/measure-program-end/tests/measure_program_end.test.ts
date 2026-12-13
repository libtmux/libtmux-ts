import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { runBoundedCommand } from "../../../../../scripts/bounded_process/bounded_process.js";
import { makeTestDirectory, runWithCleanup } from "../../../src/_internal/test/testkit.js";
import { writeProbe } from "../../../tests/support/fake_tmux.js";
import { readCapture } from "../measure-program-end.js";

test("a failed client cannot produce a loss count", async () => {
  const directory = await makeTestDirectory("ltx-measure-");
  await runWithCleanup(
    async () => {
      const tmux = await writeProbe(join(directory, "tmux"), { exit: 17 });
      const script = join(import.meta.dir, "..", "measure-program-end.ts");
      const result = await runBoundedCommand([process.execPath, script, "1", "1", tmux], {
        env: process.env,
        maxOutputBytes: 64 * 1024,
        timeoutMilliseconds: 15_000,
      });
      expect(result.termination).toBe("exited");
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("status 17");
      expect(result.stdout).not.toContain("lost");
    },
    () => rm(directory, { force: true, recursive: true }),
  );
}, 20_000);

test("a surviving last line does not prove a complete capture", () => {
  expect(readCapture("1\n3000\n", "0:ltx-measure-mark\n")).toEqual({ whole: false, marked: true });
  const lines = Array.from({ length: 3000 }, (_, i) => String(i + 1)).join("\n");
  expect(readCapture(lines + "\n", "0:\n")).toEqual({ whole: true, marked: false });
});

test.each(["7:\n", ":\n", ""])("rejects a failed or missing exit status %j", (reply) => {
  expect(() => readCapture("", reply)).toThrow("seq did not exit successfully");
});
