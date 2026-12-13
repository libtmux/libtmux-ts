import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import {
  fencedBlocks,
  readGuideDocuments,
  readGuideExamples,
  splitForExecution,
} from "../../scripts/doc-examples/example_harness.js";

/**
 * The README is the package's documentation, so it is gated like the rest of
 * the surface. An operation a caller can reach that the README never names is
 * undiscoverable, and nothing else in the build would notice it was added.
 */

const handleModules = ["server", "session", "window", "pane", "client"] as const;

/** Operations declared on a handle, excluding the generated field accessors. */
async function operationsOf(module: string): Promise<readonly string[]> {
  const source = await readFile(new URL(`../../src/${module}.ts`, import.meta.url), "utf8");
  return [...source.matchAll(/^ {2}([a-zA-Z][a-zA-Z]*)\(/gmu)]
    .map((match) => match[1]!)
    .filter((name) => name !== "constructor");
}

async function guideText(): Promise<string> {
  return (await readGuideDocuments()).map(({ markdown }) => markdown).join("\n");
}

describe("Guide coverage", () => {
  test("recipes avoid killing a server selected by socket name", async () => {
    const readme = await readFile(new URL("../../../../README.md", import.meta.url), "utf8");
    const examples = [
      ...fencedBlocks(readme, (line) => `root README.md:${String(line)}`),
      ...(await readGuideExamples()),
    ];
    const shared = examples.filter(
      ({ code }) => /\bsocketName\s*:/u.test(code) && /\bserver\.kill\(/u.test(code),
    );
    expect(shared.map(({ origin }) => origin)).toEqual([]);
  });

  test("includes every handwritten guide with a TypeScript example", async () => {
    const docs = new URL("../../docs/", import.meta.url);
    const checked = new Set((await readGuideDocuments()).map(({ path }) => path));
    // The symbol and workspace checks cover the two generated references.
    const unchecked = (await readdir(docs)).filter(
      (file) =>
        file.endsWith(".md") &&
        file !== "api.md" &&
        file !== "criteria.md" &&
        !checked.has(`docs/${file}`),
    );
    const missed = await Promise.all(
      unchecked.map(async (file) =>
        fencedBlocks(
          await readFile(new URL(file, docs), "utf8"),
          (line) => `docs/${file}:${String(line)}`,
        ),
      ),
    );
    expect(missed.flat().map(({ origin }) => origin)).toEqual([]);
  });

  test("shows every operation in a TypeScript example", async () => {
    const blocks = (await readGuideExamples()).map(({ code }) => code).join("\n");

    const declared = await Promise.all(
      handleModules.map(async (module) =>
        (await operationsOf(module)).map((operation) => `${module}.${operation}`),
      ),
    );

    const unshown = declared
      .flat()
      .map((entry) => entry.slice(entry.indexOf(".") + 1))
      .filter((operation) => !blocks.includes(`${operation}(`));

    expect([...new Set(unshown)]).toEqual([]);
  });

  test("names every operation a handle exposes", async () => {
    const guides = await guideText();
    const declared = await Promise.all(
      handleModules.map(async (module) =>
        (await operationsOf(module)).map((operation) => `${module}.${operation}`),
      ),
    );

    const missing = declared
      .flat()
      .filter((entry) => !guides.includes(entry.slice(entry.indexOf(".") + 1)));

    expect(missing).toEqual([]);
  });

  test("documents every runtime export", async () => {
    const guides = await guideText();
    const root = (await import("../../src/index.js")) as Record<string, unknown>;

    const missing = Object.keys(root).filter((name) => !guides.includes(name));

    expect(missing).toEqual([]);
  });

  test("shows the entrypoints the package publishes in the README", async () => {
    const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
    const manifest = JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { exports: Record<string, unknown> };

    // A subpath nobody documents is a subpath nobody can find.
    const subpaths = Object.keys(manifest.exports).filter(
      (name) => name !== "." && name !== "./package.json",
    );
    const missing = subpaths.filter((name) => !readme.includes(name.replace("./", "libtmux/")));

    expect(missing).toEqual([]);
  });
});

describe("documentation example imports", () => {
  test("rejects an unpublished specifier even if its source file exists", () => {
    expect(() =>
      splitForExecution('import { PaneTail } from "libtmux/pane_tail";', new Map()),
    ).toThrow(/libtmux\/pane_tail/u);
  });

  test("preserves the two spaces in a quoted export name", () => {
    const code = 'import { "two  spaces" as value } from "./catalog.mjs";\nvalue;';
    const { body, imports } = splitForExecution(code, new Map());

    expect(body).toBe("value;");
    expect(imports).toBe('import { "two  spaces" as value } from "./catalog.mjs";');
  });

  test("hoists a wrapped import with a line comment between names", () => {
    const code = [
      "import {",
      "  first,",
      "  // The second export is named by a string literal.",
      '  "two, names" as second,',
      '} from "./catalog.mjs";',
      "first + second;",
    ].join("\n");
    const { body, imports } = splitForExecution(code, new Map());

    expect(body).toBe("first + second;");
    expect(imports).toBe('import { first, "two, names" as second } from "./catalog.mjs";');
  });

  test("hoists a wrapped import from a published entrypoint", () => {
    const code = [
      "import {",
      "  flattenInvocation,",
      "  guardRequest,",
      "  type TmuxInvocationRequest,",
      '} from "libtmux/engine";',
      "const guard = guardRequest;",
    ].join("\n");
    const { body, imports } = splitForExecution(code, new Map());

    expect(body).toBe("const guard = guardRequest;");
    expect(imports).toBe(
      'import { flattenInvocation, guardRequest, type TmuxInvocationRequest } from "../../src/engine.js";',
    );
  });
});

describe("generated API reference", () => {
  test("covers root helpers and public type aliases", async () => {
    const api = await readFile(new URL("../../docs/api.md", import.meta.url), "utf8");
    const rootEntries = [...api.matchAll(/^### (`[^`]+`(?: type)?)$/gmu)].map((match) => match[1]!);

    expect(rootEntries).toEqual([
      "`waitForAnyPaneText`",
      "`waitForAllPaneText`",
      "`ownSession`",
      "`ownWindow`",
      "`ownPane`",
      "`adoptSession`",
      "`adoptWindow`",
      "`adoptPane`",
      "`withOwned`",
      "`findOrCreateSession`",
      "`findOrCreateWindow`",
      "`findOrCreatePane`",
      "`capabilityManifest`",
      "`tmuxCatalogue`",
      "`compileBoundedRegex`",
      "`encodeWhereDocument`",
      "`decodeWhereDocument`",
      "`isTmuxName`",
      "`isSplitSize`",
      "`splitSize`",
      "`hookNames`",
      "`isTmuxEndpointError`",
      "`isServerGone`",
      "`isSafeInteger`",
      "`safeInteger`",
      "`assertSupportedTmux`",
      "`MINIMUM_TMUX`",
      "`SplitCellSize` type",
      "`SplitPercentage` type",
      "`SplitSize` type",
      "`BatchResults` type",
      "`SafeInteger` type",
      "`ShellCommandResult` type",
    ]);
  });

  test("maps snapshot reads to their tmux tokens, decoded types and supported versions", async () => {
    const api = await readFile(new URL("../../docs/api.md", import.meta.url), "utf8");
    const lines = new Set(api.split("\n"));
    for (const line of [
      "[Snapshot fields](#pane-fields)",
      "| `pane.id` | `#{pane_id}` | `PaneId` | 3.3a |",
      "| `pane.panePid` | `#{pane_pid}` | `SafeInteger` or `null` | 3.3a |",
      "| `window.modalPane` | `#{window_modal_pane}` | `PaneId` or `null` | 3.8 |",
      "#### `Client.session`",
      "| `client.clientSession` | `#{client_session}` | `string` or `null` | 3.3a |",
    ]) {
      expect(lines.has(line), line).toBe(true);
    }
  });

  test("gives member headings unique anchors", async () => {
    const api = await readFile(new URL("../../docs/api.md", import.meta.url), "utf8");
    const headings = [...api.matchAll(/^#### `([^`]+)`$/gmu)].map((match) => match[1]!);
    const duplicates = headings.filter((heading, index) => headings.indexOf(heading) !== index);

    expect(duplicates).toEqual([]);
  });
});
