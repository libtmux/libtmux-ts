import { expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { docBlocks, judge, longCommentRuns, measure, tighten } from "../ratchet.js";

const baselinePath = fileURLToPath(new URL("../baseline.json", import.meta.url));

test("a count at its ceiling holds", () => {
  expect(judge({ names: 3 }, { names: 3 })).toEqual([]);
});

test("a count over its ceiling fails", () => {
  expect(judge({ names: 3 }, { names: 4 })).toEqual(["names: 4 is over the ceiling of 3"]);
});

test("a count under its ceiling fails until the ceiling is lowered", () => {
  expect(judge({ names: 3 }, { names: 2 })).toEqual([
    "names: 2 is under the ceiling of 3; lower it with --write",
  ]);
  expect(tighten({ names: 3 }, { names: 2 })).toEqual({ names: 2 });
});

test("a metric named on one side only fails", () => {
  expect(judge({ names: 3 }, { lines: 1 })).toEqual([
    "names: in the baseline but not measured",
    "lines: measured but not in the baseline",
  ]);
});

test("tightening refuses to raise a ceiling", () => {
  expect(() => tighten({ lines: 9, names: 3 }, { lines: 8, names: 4 })).toThrow(
    "names: 4 is over the ceiling of 3",
  );
});

test("a doc block's prose leaves out its example and its tags", () => {
  const source = [
    "/**",
    " * Read the pane. It reads",
    " * twice.",
    " *",
    " * A second paragraph.",
    " *",
    " * ```ts",
    " * const text = await pane.capture();",
    " * ```",
    " *",
    " * @throws Error when the pane is gone.",
    " */",
  ].join("\n");
  expect(docBlocks(source)).toEqual([{ proseLines: 3, summary: "Read the pane." }]);
});

test("a summary with no full stop is the whole first paragraph", () => {
  expect(docBlocks("/**\n * The pane's width\n * in cells\n */")).toEqual([
    { proseLines: 2, summary: "The pane's width in cells" },
  ]);
});

test("single-line doc blocks are counted and decorative comments are ignored", () => {
  const source = [
    "/*** divider ***/",
    "/**/",
    `/** ${"x".repeat(125)} */`,
    "export const a = 1;",
  ].join("\n");
  expect(docBlocks(source)).toEqual([{ proseLines: 1, summary: "x".repeat(125) }]);
});

test("only a comment run past two lines counts", () => {
  const source = ["// one", "// two", "const a = 1;", "  // one", "  // two", "  // three", ""];
  expect(longCommentRuns(source.join("\n"))).toBe(1);
});

test("the recorded baseline matches the tree", async () => {
  const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as Record<string, number>;
  expect(judge(baseline, await measure())).toEqual([]);
});

test("the command fails on a stale baseline and --write repairs only a lowered one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ltx-ratchet-"));
  try {
    const command = fileURLToPath(new URL("../check-ratchet.ts", import.meta.url));
    const copy = join(directory, "baseline.json");
    await cp(baselinePath, copy);
    const run = (...flags: string[]) =>
      Bun.spawnSync({
        cmd: ["bun", command, `--baseline=${copy}`, ...flags],
        stderr: "pipe",
        stdout: "pipe",
      });
    const recorded = JSON.parse(await readFile(copy, "utf8")) as Record<string, number>;
    expect(run().exitCode).toBe(0);

    const loose = { ...recorded, "readme-lines": (recorded["readme-lines"] ?? 0) + 1 };
    await writeFile(copy, JSON.stringify(loose));
    const stale = run();
    expect(stale.exitCode).toBe(1);
    expect(stale.stderr.toString()).toContain("lower it with --write");
    expect(run("--write").exitCode).toBe(0);
    expect(JSON.parse(await readFile(copy, "utf8"))).toEqual(recorded);

    const tight = { ...recorded, "readme-lines": (recorded["readme-lines"] ?? 0) - 1 };
    await writeFile(copy, JSON.stringify(tight));
    expect(run().stderr.toString()).toContain("is over the ceiling of");
    expect(run("--write").exitCode).not.toBe(0);
    expect(JSON.parse(await readFile(copy, "utf8"))).toEqual(tight);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
