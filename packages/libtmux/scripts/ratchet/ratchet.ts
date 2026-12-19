import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readApiSurface, readRootExports } from "../api_surface/api_surface.js";
import { packageRoot } from "../package_root.js";

/**
 * Counts of things the library should have fewer of, and the rule that holds
 * each to its recorded ceiling.
 *
 * A count belongs here when it should fall over several changes. One that must
 * stay at zero is a test's job.
 */

/** Each metric's ceiling, by name. */
export type Baseline = Readonly<Record<string, number>>;

/**
 * Every way the measured counts disagree with the baseline.
 *
 * A lower count fails as well as a higher one: a ceiling nobody lowered is
 * room the next change spends without anyone deciding to.
 */
export function judge(baseline: Baseline, measured: Baseline): readonly string[] {
  const failures: string[] = [];
  for (const [name, ceiling] of Object.entries(baseline)) {
    const count = measured[name];
    if (count === undefined) {
      failures.push(`${name}: in the baseline but not measured`);
    } else if (count > ceiling) {
      failures.push(`${name}: ${String(count)} is over the ceiling of ${String(ceiling)}`);
    } else if (count < ceiling) {
      failures.push(
        `${name}: ${String(count)} is under the ceiling of ${String(ceiling)}; lower it with --write`,
      );
    }
  }
  for (const name of Object.keys(measured)) {
    if (baseline[name] === undefined) failures.push(`${name}: measured but not in the baseline`);
  }
  return failures;
}

/**
 * The baseline with every lower count recorded.
 *
 * @throws Error if a count rose, or the two name different metrics. Raising a
 * ceiling is an edit to the baseline file that a reviewer reads.
 */
export function tighten(baseline: Baseline, measured: Baseline): Baseline {
  const blocking = judge(baseline, measured).filter((failure) => !failure.endsWith("--write"));
  if (blocking.length > 0) {
    throw new Error(`--write only lowers a ceiling:\n  ${blocking.join("\n  ")}`);
  }
  return Object.fromEntries(Object.keys(baseline).map((name) => [name, measured[name] ?? 0]));
}

interface DocBlock {
  /** Lines of prose: outside a fenced example, before the first tag. */
  readonly proseLines: number;
  readonly summary: string;
}

/** The prose of each doc comment in `source`. */
export function docBlocks(source: string): readonly DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const match of source.matchAll(/\/\*\*(?!\*|\/)([^]*?)\*\//gu)) {
    const lines = (match[1] ?? "").split("\n").map((line) => line.replace(/^\s*\* ?/u, ""));
    const firstParagraph: string[] = [];
    let proseLines = 0;
    let fenced = false;
    let pastFirstParagraph = false;
    for (const line of lines) {
      if (line.startsWith("```")) {
        fenced = !fenced;
        continue;
      }
      if (fenced) continue;
      if (line.startsWith("@")) break;
      if (line.trim() === "") {
        pastFirstParagraph ||= firstParagraph.length > 0;
        continue;
      }
      proseLines += 1;
      if (!pastFirstParagraph) firstParagraph.push(line.trim());
    }
    const paragraph = firstParagraph.join(" ");
    const summary = /^.*?[.!?](?=\s|$)/u.exec(paragraph)?.[0] ?? paragraph;
    blocks.push({ proseLines, summary });
  }
  return blocks;
}

/** Runs of consecutive `//` lines longer than two. */
export function longCommentRuns(source: string): number {
  let count = 0;
  let run = 0;
  for (const line of [...source.split("\n"), ""]) {
    if (/^\s*\/\//u.test(line)) {
      run += 1;
      continue;
    }
    if (run > 2) count += 1;
    run = 0;
  }
  return count;
}

async function sourcesUnder(directory: string, recursive: boolean): Promise<readonly string[]> {
  const entries = await readdir(join(packageRoot, directory), { recursive, withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name))
    // Generated modules and the unpublished test harness are not hand-kept prose.
    .filter((path) => !path.includes("/_generated/") && !path.includes("/_internal/test/"))
    .toSorted();
  return Promise.all(paths.map((path) => readFile(path, "utf8")));
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Count everything the baseline names, from the package's files. */
export async function measure(): Promise<Baseline> {
  const [manifest, readme, modules, shipped, rootExports, classes] = await Promise.all([
    readFile(join(packageRoot, "package.json"), "utf8"),
    readFile(join(packageRoot, "README.md"), "utf8"),
    // The top level of `src` is what a consumer imports and hovers over.
    sourcesUnder("src", false),
    sourcesUnder("src", true),
    readRootExports(),
    readApiSurface(),
  ]);
  const blocks = modules.flatMap((source) => docBlocks(source));
  const methods = (owner: string): number =>
    classes
      .filter(({ name }) => name === owner)
      .flatMap(({ members }) => members)
      .filter(({ kind }) => kind === "method").length;
  return {
    "comment-runs-over-2-lines": sum(shipped.map((source) => longCommentRuns(source))),
    "deprecated-tags": sum(modules.map((source) => source.match(/@deprecated\b/gu)?.length ?? 0)),
    "doc-blocks-over-10-lines": blocks.filter(({ proseLines }) => proseLines > 10).length,
    "doc-summaries-over-120-characters": blocks.filter(({ summary }) => summary.length > 120)
      .length,
    "pane-methods": methods("Pane"),
    "readme-lines": readme.trimEnd().split("\n").length,
    "root-exports": rootExports.length,
    "server-methods": methods("Server"),
    "subpath-exports": Object.keys((JSON.parse(manifest) as { exports: object }).exports).length,
  };
}
