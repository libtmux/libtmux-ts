import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { makeTestDirectory } from "../../../packages/libtmux/src/_internal/test/testkit.js";

const checker = "scripts/check-ci-config/check-ci-config.ts";
const workflow = ".github/workflows/publish.yml";
const command = "bun scripts/publish-release/release-notes.ts";

async function check(publication: string) {
  const directory = await makeTestDirectory("ltx-ci-config-");
  try {
    const files = [".github/workflows/typescript.yml", checker, "scripts/ci_apt/ci_apt.ts"];
    await Promise.all(
      files.map((path) =>
        Bun.write(join(directory, path), Bun.file(new URL("../../../" + path, import.meta.url))),
      ),
    );
    await Bun.write(join(directory, "package.json"), "{}");
    await Bun.write(
      join(directory, ".github/dependabot.yml"),
      `version: 2
updates:
  - package-ecosystem: bun
    directory: /
    schedule:
      interval: weekly
`,
    );
    await Bun.write(join(directory, workflow), publication);
    const child = Bun.spawn(["bun", checker], {
      cwd: directory,
      stderr: "pipe",
      stdout: "ignore",
    });
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { exitCode, stderr };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const source = await Bun.file(new URL("../../../" + workflow, import.meta.url)).text();

test("accepts the checked-in release workflow", async () => {
  const result = await check(source);
  expect(result.stderr).toBe("");
  expect(result.exitCode).toBe(0);
});

test.each([
  ["missing", ""],
  ["skipped", `if: false\n        run: ${command}`],
  ["optional", `continue-on-error: true\n        run: ${command}`],
  ["replaced", "run: echo notes"],
  ["masked", `run: ${command} || true`],
  ["duplicated", `run: ${command}\n      - run: ${command}`],
])("rejects a release notes command that is %s", async (_reason, replacement) => {
  const edited = source.replace(`run: ${command}`, replacement);
  expect(edited).not.toBe(source);
  const result = await check(edited);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("release notes step");
});
