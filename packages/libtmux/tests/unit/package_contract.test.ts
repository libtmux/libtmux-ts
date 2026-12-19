import { describe, expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BunConnectionOptions } from "node:tls";
import { fileURLToPath } from "node:url";
import { deadlineMs, makeTestDirectory } from "../../src/_internal/test/testkit.js";

interface PackageManifest {
  author: string;
  bugs: Record<string, string>;
  dependencies: Record<string, string>;
  description: string;
  homepage: string;
  keywords: string[];
  license: string;
  repository: Record<string, string>;
  devDependencies: Record<string, string>;
  engines: Record<string, string>;
  exports: Record<string, string | Record<string, string>>;
  files: string[];
  main: string;
  name: string;
  overrides: Record<string, string>;
  packageManager: string;
  private: boolean;
  scripts: Record<string, string>;
  sideEffects: boolean;
  trustedDependencies: string[];
  type: string;
  types: string;
  version: string;
}

interface TypeScriptConfig {
  compilerOptions?: Record<string, unknown>;
  exclude?: string[];
  files?: string[];
  include?: string[];
}

const expectedScripts = {
  build:
    'test -n "$LIBTMUX_PREBUILT" && test -d dist || (bun run generate:check && rm -rf dist && tsc -p tsconfig.build.json)',
  capabilities: "bun scripts/emit-capabilities/emit-capabilities.ts --write",
  "capabilities:catalogue": "bun scripts/emit-capabilities/generate-catalogue.ts",
  "capabilities:check": "bun scripts/emit-capabilities/emit-capabilities.ts --check",
  format: "oxfmt --write .",
  "format:check": "oxfmt --check .",
  generate: "bun scripts/generate-formats/generate-formats.ts --write",
  "docs:api": "bun scripts/generate-api-docs.ts",
  "docs:api:check": "bun scripts/generate-api-docs.ts --check",
  "docs:criteria": "bun scripts/generate-field-docs.ts",
  "docs:criteria:check": "bun scripts/generate-field-docs.ts --check",
  "generate:check": "bun scripts/generate-formats/generate-formats.ts --check",
  lint: "oxlint . --ignore-pattern tests/fixtures/type-aware-lint/** --deny-warnings --report-unused-disable-directives && bun scripts/check-type-aware-lint.ts",
  "lint:unused": "knip",
  ratchet: "bun scripts/ratchet/check-ratchet.ts",
  "test:integration": "bun scripts/run-integration-tests.ts",
  "test:node": "bun run build && bun scripts/test-node.ts --expect-major 22",
  "test:compat": "bun scripts/check-tmux-compat.ts",
  "test:coverage": "bun run build && bun scripts/check-coverage.ts",
  "test:package":
    "bun run build && bun ../../scripts/check-source-maps/check-source-maps.ts && bun scripts/check-package.ts && bun ../../scripts/check-package-analysis/check-package-analysis.ts",
  "test:readme": "bun scripts/doc-examples/check-readme-runs.ts",
  "test:symbols": "bun scripts/doc-examples/check-symbol-runs.ts",
  "test:install": "bun run build && bun scripts/check-install.ts",
  "test:type-performance": "bun scripts/check-type-performance/check-type-performance.ts --check",
  "test:types": "tsc -p tests/types/tsconfig.json --noEmit && bun run test:type-performance",
  typecheck: "tsc -p tsconfig.json --noEmit",
  "typecheck:tests": "tsc -p tsconfig.tests.json --noEmit",
  "typecheck:ambient-free": "bun run build && tsc -p tests/fixtures/ambient-free/tsconfig.json",
  "typecheck:readme": "bun scripts/doc-examples/check-readme-examples.ts",
  "typecheck:symbols": "bun scripts/doc-examples/check-symbol-examples.ts",
  "typecheck:tooling": "tsc -p tsconfig.tooling.json --noEmit",
  "test:unit": "bun run build && bun scripts/run-unit-tests.ts",
};

// Zero runtime dependencies is a property worth gating, not a coincidence:
// a consumer installs a tmux client and gets exactly that, with nothing
// third-party to audit, pin, or deduplicate. src/_internal/validate.ts covers
// what Zod covered.
const expectedDependencies = {};

const expectedDevDependencies = {
  "@types/bun": "1.4.5",
  // Held at the floor deliberately: `engines.node` is ">=22", and types
  // describing a newer Node would compile calls the floor cannot run. The root
  // `overrides` pins it for the whole workspace, so a manifest naming anything
  // else would name a version that does not install.
  "@types/node": "22.20.7",
  knip: "6.54.0",
  oxfmt: "0.82.0",
  oxlint: "1.97.0",
  "oxlint-tsgolint": "7.0.2009",
  typescript: "7.0.2",
  // The oldest TypeScript a consumer may hold. Aliased rather than a second
  // `typescript` entry because `test:install` compiles its fixture with both:
  // the declarations being built by the newest says nothing about whether an
  // older one can read them, and 5.6 ships no `ES2024` lib at all.
  "typescript-floor": "npm:typescript@5.7.3",
  // Runs the Bun suites on Node against `dist`, `bun:test` answered by a shim.
  vitest: "5.1.2",
  zod: "4.6.7",
};

const tsRoot = new URL("../..", import.meta.url);
const tsRootPath = fileURLToPath(tsRoot);
const _bunTlsCompatibility: BunConnectionOptions = { key: [{ pem: "test key" }] };

const canonicalNumber = /^(?:0|[1-9][0-9]*)$/u;
const semverIdentifier = /^[0-9A-Za-z-]+$/u;
const digits = /^[0-9]+$/u;

function hasValidIdentifiers(value: string, canonicalNumeric: boolean): boolean {
  return value
    .split(".")
    .every(
      (identifier) =>
        semverIdentifier.test(identifier) &&
        (!canonicalNumeric || !digits.test(identifier) || canonicalNumber.test(identifier)),
    );
}

function isSemVer(value: string): boolean {
  const buildSeparator = value.indexOf("+");
  const release = buildSeparator < 0 ? value : value.slice(0, buildSeparator);
  const build = buildSeparator < 0 ? undefined : value.slice(buildSeparator + 1);
  if (build !== undefined && !hasValidIdentifiers(build, false)) return false;

  const prereleaseSeparator = release.indexOf("-");
  const core = prereleaseSeparator < 0 ? release : release.slice(0, prereleaseSeparator);
  const prerelease = prereleaseSeparator < 0 ? undefined : release.slice(prereleaseSeparator + 1);
  if (prerelease !== undefined && !hasValidIdentifiers(prerelease, true)) return false;

  const coreIdentifiers = core.split(".");
  return (
    coreIdentifiers.length === 3 && coreIdentifiers.every((part) => canonicalNumber.test(part))
  );
}

async function readJson<T>(relativePath: string): Promise<T> {
  return JSON.parse(await readFile(new URL(relativePath, tsRoot), "utf8")) as T;
}

async function runBoundedCommand(command: readonly string[], cwd: string) {
  const timeoutMs = deadlineMs(10_000);
  const killAfterMs = deadlineMs(10_500);
  const child = Bun.spawn([...command], { cwd, stderr: "pipe", stdout: "pipe" });
  let deadlineReached = false;
  const terminate = setTimeout(() => {
    deadlineReached = true;
    child.kill("SIGTERM");
  }, timeoutMs);
  const kill = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  try {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (deadlineReached) throw new Error(`subprocess exceeded deadline: ${command.join(" ")}`);
    return { exitCode, stderr, stdout };
  } finally {
    clearTimeout(terminate);
    clearTimeout(kill);
  }
}

describe("package contract", () => {
  test("recognizes strict SemVer syntax without an ambiguous expression", () => {
    for (const version of ["0.0.0", "1.2.3-alpha.1", "1.2.3-alpha-1+build.7"]) {
      expect(isSemVer(version)).toBe(true);
    }
    for (const version of ["01.2.3", "1.2", "1.2.3-01", "1.2.3-", "1.2.3+build+again"]) {
      expect(isSemVer(version)).toBe(false);
    }
  });

  test("publishes the declared ESM entrypoints", async () => {
    const packageManifest = await readJson<PackageManifest>("package.json");

    // The root entrypoint is the surface a consumer actually imports.
    expect(Object.keys(await import("../../src/index.js")).toSorted()).toEqual([
      "ActivityJournal",
      "Client",
      "LibTmuxError",
      "LibTmuxException",
      "MINIMUM_TMUX",
      "MultipleMatchesError",
      "MultipleObjectsError",
      "MultipleObjectsReturned",
      "NoMatchError",
      "ObjectDoesNotExist",
      "ObjectNotFoundError",
      "OptionScope",
      "OutputLostError",
      "Pane",
      "PaneCaptureWaitError",
      "PaneDirection",
      "PaneSet",
      "PaneTail",
      "Program",
      "ProgramStartError",
      "QueryValidationError",
      "ResizeAdjustmentDirection",
      "Server",
      "ServerNotLocalError",
      "Session",
      "StreamLimitError",
      "TmuxAcquisitionError",
      "TmuxBatchError",
      "TmuxCommandError",
      "TmuxServerRestarted",
      "TmuxServerRestartedError",
      "TmuxTransportError",
      "UnsupportedCellCaptureError",
      "VersionTooLow",
      "VersionTooLowError",
      "WaitTimeout",
      "WaitTimeoutError",
      "Window",
      "WindowDirection",
      "adoptPane",
      "adoptSession",
      "adoptWindow",
      "assertSupportedTmux",
      "capabilityManifest",
      "compileBoundedRegex",
      "decodeWhereDocument",
      "encodeWhereDocument",
      "findOrCreatePane",
      "findOrCreateSession",
      "findOrCreateWindow",
      "hookNames",
      "isSafeInteger",
      "isServerGone",
      "isSplitSize",
      "isTmuxEndpointError",
      "isTmuxName",
      "ownPane",
      "ownSession",
      "ownWindow",
      "safeInteger",
      "splitSize",
      "tmuxCatalogue",
      "waitForAllPaneText",
      "waitForAnyPaneText",
      "withOwned",
    ]);
    expect(packageManifest.name).toBe("libtmux");
    // Stable and prerelease manifests share the same coordinated release path.
    // The exact number is not pinned: a gate edited per release is no gate.
    expect(isSemVer(packageManifest.version)).toBe(true);
    // Every package in the workspace ships together under one version, so a
    // tag names a state of the whole repository rather than of one package.
    const [mcpManifest, workspaceManifest, cliManifest] = (await Promise.all(
      ["mcp", "workspace", "workspace-cli"].map(async (sibling) =>
        JSON.parse(
          await readFile(new URL(`../../../${sibling}/package.json`, import.meta.url), "utf8"),
        ),
      ),
    )) as [
      { homepage: string; version: string },
      { homepage: string; version: string },
      { homepage: string; version: string },
    ];
    for (const sibling of [mcpManifest, workspaceManifest, cliManifest]) {
      expect(sibling.version).toBe(packageManifest.version);
    }
    // Published: `files` and `exports` below are what a consumer receives.
    expect(packageManifest.private).toBeUndefined();
    expect(packageManifest.license).toBe("MIT");
    expect(packageManifest.description).toContain("tmux");
    expect(packageManifest.description).toContain("Node.js");
    expect(packageManifest.homepage).toBe("https://libtmux.org/en/ts/latest/core/");
    expect(mcpManifest.homepage).toBe("https://libtmux.org/en/ts/latest/mcp/");
    expect(workspaceManifest.homepage).toBe("https://libtmux.org/en/ts/latest/workspace/");
    expect(cliManifest.homepage).toBe("https://libtmux.org/en/ts/latest/workspace/");
    expect(packageManifest.repository).toEqual({
      type: "git",
      url: "git+https://github.com/libtmux/libtmux-ts.git",
      directory: "packages/libtmux",
    });
    expect(packageManifest.bugs).toEqual({
      url: "https://github.com/libtmux/libtmux-ts/issues",
    });
    expect(packageManifest.author).toBe("Tony Narlock <tony@git-pull.com>");
    expect(packageManifest.keywords).toEqual(
      expect.arrayContaining(["bun", "nodejs", "tmux", "typescript"]),
    );
    expect(packageManifest.type).toBe("module");
    expect(packageManifest.main).toBe("./dist/index.js");
    expect(packageManifest.types).toBe("./dist/index.d.ts");
    expect(packageManifest.files).toEqual([
      "assets",
      "CHANGELOG.md",
      "dist",
      "docs",
      "!dist/_internal/test",
      "src",
      "!src/_internal/test",
    ]);
    expect(packageManifest.sideEffects).toBe(false);
    expect(packageManifest.trustedDependencies).toEqual([]);
    expect(Object.keys(packageManifest.exports)).toEqual([
      ".",
      "./package.json",
      "./capabilities",
      "./common",
      "./errors",
      "./exc",
      "./constants",
      "./types",
      "./field-types",
      "./server",
      "./session",
      "./window",
      "./pane",
      "./pane-set",
      "./pane-tail",
      "./program",
      "./activity-journal",
      "./client",
      "./selection",
      "./lifecycle",
      "./engine",
      "./shell-command",
      "./testing",
    ]);
    expect(packageManifest.exports["."]).toEqual({
      types: "./dist/index.d.ts",
      bun: "./src/index.ts",
      import: "./dist/index.js",
      default: "./dist/index.js",
    });
    expect(packageManifest.exports["./package.json"]).toBe("./package.json");
    expect(packageManifest.exports["./capabilities"]).toEqual({
      types: "./dist/capabilities.d.ts",
      bun: "./src/capabilities.ts",
      import: "./dist/capabilities.js",
      default: "./dist/capabilities.js",
    });
    expect(packageManifest.exports["./common"]).toEqual({
      types: "./dist/common.d.ts",
      bun: "./src/common.ts",
      import: "./dist/common.js",
      default: "./dist/common.js",
    });
    expect(packageManifest.exports["./errors"]).toEqual({
      types: "./dist/errors.d.ts",
      bun: "./src/errors.ts",
      import: "./dist/errors.js",
      default: "./dist/errors.js",
    });
    expect(packageManifest.exports["./exc"]).toEqual({
      types: "./dist/exc.d.ts",
      bun: "./src/exc.ts",
      import: "./dist/exc.js",
      default: "./dist/exc.js",
    });
    expect(packageManifest.exports["./constants"]).toEqual({
      types: "./dist/constants.d.ts",
      bun: "./src/constants.ts",
      import: "./dist/constants.js",
      default: "./dist/constants.js",
    });
    expect(packageManifest.exports["./types"]).toEqual({
      types: "./dist/types.d.ts",
      bun: "./src/types.ts",
      import: "./dist/types.js",
      default: "./dist/types.js",
    });
    expect(packageManifest.exports["./field-types"]).toEqual({
      types: "./dist/field_types.d.ts",
      bun: "./src/field_types.ts",
      import: "./dist/field_types.js",
      default: "./dist/field_types.js",
    });
    expect(packageManifest.exports["./shell-command"]).toEqual({
      types: "./dist/shell-command.d.ts",
      bun: "./src/shell-command.ts",
      import: "./dist/shell-command.js",
      default: "./dist/shell-command.js",
    });
    expect(packageManifest.exports["./pane-tail"]).toEqual({
      types: "./dist/pane_tail.d.ts",
      bun: "./src/pane_tail.ts",
      import: "./dist/pane_tail.js",
      default: "./dist/pane_tail.js",
    });
    expect(packageManifest.exports["./activity-journal"]).toEqual({
      types: "./dist/activity_journal.d.ts",
      bun: "./src/activity_journal.ts",
      import: "./dist/activity_journal.js",
      default: "./dist/activity_journal.js",
    });
    for (const model of [
      "server",
      "session",
      "window",
      "pane",
      "client",
      "selection",
      "lifecycle",
      "engine",
    ]) {
      expect(packageManifest.exports[`./${model}`]).toEqual({
        types: `./dist/${model}.d.ts`,
        bun: `./src/${model}.ts`,
        import: `./dist/${model}.js`,
        default: `./dist/${model}.js`,
      });
    }
    for (const target of Object.values(packageManifest.exports)) {
      if (typeof target !== "string") {
        expect(Object.keys(target)).toEqual(["types", "bun", "import", "default"]);
      }
    }

    const serializedExports = JSON.stringify(packageManifest.exports);
    expect(serializedExports).not.toContain("require");
    expect(Object.keys(packageManifest.exports)).not.toContain("./*");
    expect(Object.keys(packageManifest.exports)).not.toContain("./dist/*");
  });

  test("publishes the batch error through the root and errors entrypoints", async () => {
    const { TmuxBatchError } = await import("libtmux");
    expect(TmuxBatchError.code).toBe("TmuxBatchError");
    expect((await import("libtmux/errors")).TmuxBatchError).toBe(TmuxBatchError);
    expect(await import("libtmux/exc")).not.toHaveProperty("TmuxBatchError");
  });

  test("pins the complete dependency boundary to the accepted runtime floors", async () => {
    const packageManifest = await readJson<PackageManifest>("package.json");

    const [rootManifest, mcpManifest, workspaceManifest, cliManifest] = await Promise.all([
      readJson<Pick<PackageManifest, "devDependencies" | "engines" | "overrides">>(
        "../../package.json",
      ),
      readJson<{
        dependencies?: Record<string, string>;
        engines: Record<string, string>;
      }>("../mcp/package.json"),
      readJson<{
        engines: Record<string, string>;
        peerDependencies?: Record<string, string>;
      }>("../workspace/package.json"),
      readJson<{
        dependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      }>("../workspace-cli/package.json"),
    ]);
    const runtimeManifests = [rootManifest, packageManifest, mcpManifest, workspaceManifest];
    for (const manifest of runtimeManifests) {
      expect(manifest.engines).toEqual({ node: ">=22", bun: ">=1.3.14" });
    }
    expect(mcpManifest.dependencies?.libtmux).toBe(packageManifest.version);
    expect(workspaceManifest.peerDependencies?.libtmux).toBe(packageManifest.version);
    // A command has no host project to provide a peer, and Yarn installs none:
    // `yarn dlx` could not load libtmux while the CLI declared it as one.
    expect(cliManifest.dependencies?.libtmux).toBe(packageManifest.version);
    expect(cliManifest.peerDependencies).toBeUndefined();
    // Absent, not empty: an empty `dependencies` object is noise in a manifest.
    expect(packageManifest.dependencies ?? {}).toEqual(expectedDependencies);
    expect(packageManifest.devDependencies).toEqual(expectedDevDependencies);
    const nodeTypes = packageManifest.devDependencies["@types/node"];
    expect(rootManifest.devDependencies["@types/node"]).toBe(nodeTypes);
    expect(rootManifest.overrides["@types/node"]).toBe(nodeTypes);

    const lockfile = await readFile(new URL("../../bun.lock", tsRoot), "utf8");
    expect(lockfile).not.toContain('"bun-types/@types/node"');
  });

  test("turns off only the lint rule that @types/bun breaks in tests", async () => {
    const config = JSON.parse(
      await readFile(new URL("../../../../.oxlintrc.json", import.meta.url), "utf8"),
    ) as {
      overrides?: Array<{ files?: string[]; rules?: Record<string, unknown> }>;
      rules?: Record<string, unknown>;
    };
    const rootTsconfig = JSON.parse(
      await readFile(new URL("../../../../tsconfig.json", import.meta.url), "utf8"),
    ) as { files?: string[]; references?: Array<{ path: string }> };
    const offEntries = (rules: Record<string, unknown> = {}) =>
      Object.fromEntries(
        Object.entries(rules).filter(
          ([, value]) => value === "off" || (Array.isArray(value) && value[0] === "off"),
        ),
      );

    // Root references keep scripts/** and libtmux tests/** out of tsgolint's
    // unconfigured fallback project so ESNext.Disposable and Bun types resolve.
    expect(rootTsconfig).toEqual({
      files: [],
      references: [
        { path: "./tsconfig.tooling.json" },
        { path: "./packages/libtmux/tsconfig.tooling.json" },
        { path: "./packages/libtmux/tests/types/tsconfig.json" },
      ],
    });
    expect(offEntries(config.rules)).toEqual({});
    // @types/bun types `expect(...).rejects.toThrow(...)` as `void` rather than `Promise<void>`.
    expect(
      (config.overrides ?? [])
        .map((override) => ({ files: override.files, off: offEntries(override.rules) }))
        .filter((override) => Object.keys(override.off).length > 0),
    ).toEqual([{ files: ["**/*.test.ts"], off: { "typescript/await-thenable": "off" } }]);
  });

  /**
   * A deprecation with no removal point is a promise nobody can plan around.
   * `0.1.0` is where every one in this package goes: the alphas precede it,
   * and semantic versioning starts applying there.
   */
  test("says what is true of every deprecation in this release", async () => {
    const root = new URL("../../src/", import.meta.url).pathname;
    const missing: string[] = [];
    let tags = 0;

    for await (const relative of new Bun.Glob("**/*.ts").scan({ cwd: root })) {
      const text = await readFile(`${root}${relative}`, "utf8");
      for (const block of text.matchAll(/\/\*\*[\s\S]*?\*\//gu)) {
        if (!block[0].includes("@deprecated")) continue;
        tags += 1;
        if (!/Exported in 0\.1\.x; no removal is scheduled\./u.test(block[0])) {
          missing.push(`${relative}: ${block[0].replaceAll(/\s+/gu, " ").slice(0, 70)}`);
        }
      }
    }

    // A scan that matched nothing would report a clean tree.
    expect(tags).toBeGreaterThanOrEqual(35);
    expect(missing).toEqual([]);
  });

  test("exposes exactly the scripts the gates run, and no others", async () => {
    const packageManifest = await readJson<PackageManifest>("package.json");

    expect(packageManifest.scripts).toEqual(expectedScripts);
  });

  test("isolates Node source types from Bun tooling types and invalid fixtures", async () => {
    const source = await readJson<TypeScriptConfig>("tsconfig.json");
    const build = await readJson<TypeScriptConfig>("tsconfig.build.json");
    const tooling = await readJson<TypeScriptConfig>("tsconfig.tooling.json");
    const lintFixture = await readJson<TypeScriptConfig>(
      "tests/fixtures/type-aware-lint/tsconfig.json",
    );

    expect(source.include).toEqual(["src/**/*.ts"]);
    expect(source.compilerOptions).toMatchObject({
      declaration: true,
      erasableSyntaxOnly: true,
      exactOptionalPropertyTypes: true,
      isolatedDeclarations: true,
      isolatedModules: true,
      lib: ["ES2024", "ESNext.Disposable"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      noUncheckedIndexedAccess: true,
      rootDir: "src",
      strict: true,
      target: "ES2024",
      types: ["node"],
      verbatimModuleSyntax: true,
    });
    expect(source.compilerOptions?.skipLibCheck).not.toBe(true);
    expect(build.compilerOptions).toMatchObject({
      declaration: true,
      declarationMap: true,
      inlineSources: false,
      noEmit: false,
      outDir: "dist",
      sourceMap: true,
    });
    expect(build.compilerOptions).not.toHaveProperty("sourceRoot");
    expect(tooling.compilerOptions?.types).toEqual(["bun", "node"]);
    expect(tooling.compilerOptions).not.toHaveProperty("paths");
    expect(tooling.files).toBeUndefined();
    expect(tooling.include).toEqual([
      "scripts/**/*.ts",
      "tests/integration/**/*.ts",
      "tests/unit/**/*.ts",
      "tests/fixtures/**/*.ts",
      "tests/support/**/*.ts",
    ]);
    expect(tooling.exclude).toContain("tests/types/**");
    expect(tooling.exclude).toContain("tests/fixtures/negative-declarations/**");
    expect(tooling.exclude).toContain("tests/fixtures/type-aware-lint/no_floating_promise.ts");
    expect(lintFixture.files).toEqual(["../../support/bun-tooling.d.ts"]);
  });

  async function checkLintDiagnostic(): Promise<void> {
    const { exitCode, stdout, stderr } = await runBoundedCommand(
      ["bun", "scripts/check-type-aware-lint.ts"],
      tsRootPath,
    );

    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.trim()).toBe(
      "Type-aware lint fixture produced typescript/no-floating-promises with nonzero status",
    );

    const harness = await readFile(new URL("scripts/check-type-aware-lint.ts", tsRoot), "utf8");
    expect(harness).toContain('"../node_modules/.bin/tsc"');
    expect(harness).toContain("output.diagnostics.length !== 1");
    expect(harness).toContain('entry.severity !== "error"');
    expect(harness).toContain("fileURLToPath");
    expect(tsRootPath).not.toContain("%20");
  }

  test(
    "proves the exact type-aware no-floating-promises diagnostic",
    checkLintDiagnostic,
    deadlineMs(12_500),
  );

  async function checkDeclarations(): Promise<void> {
    const temporary = await makeTestDirectory("ltx5-declarations-");
    const outputDirectory = join(temporary, "types");
    const configPath = join(temporary, "tsconfig.json");
    await writeFile(
      configPath,
      `${JSON.stringify(
        {
          extends: join(tsRootPath, "tsconfig.build.json"),
          compilerOptions: {
            emitDeclarationOnly: true,
            inlineSources: false,
            outDir: outputDirectory,
            sourceMap: false,
            typeRoots: [join(tsRootPath, "node_modules/@types")],
          },
        },
        null,
        2,
      )}\n`,
    );
    try {
      const { exitCode, stderr, stdout } = await runBoundedCommand(
        [join(tsRootPath, "node_modules/.bin/tsc"), "-p", configPath],
        tsRootPath,
      );
      expect(exitCode, `${stdout}${stderr}`).toBe(0);

      const declarations = await Promise.all([
        readFile(join(outputDirectory, "index.d.ts"), "utf8"),
        readFile(join(outputDirectory, "field_types.d.ts"), "utf8"),
      ]);
      // The root entrypoint carries the public surface, so it has to name the
      // classes rather than be empty.
      for (const symbol of ["Server", "Session", "Window", "Pane", "Client", "Selection"]) {
        expect(declarations[0]).toContain(symbol);
      }
      // No public declaration may name an internal module or the runtime
      // plumbing behind it.
      const forbiddenEverywhere = [
        "_generated",
        "_internal",
        "Bun",
        "CommandTransport",
        "FormatProtocolError",
        "GuardCodec",
        "GuardFactory",
        "TmuxCapabilities",
        "Zod",
        "transport",
        "zod",
      ];
      for (const declaration of declarations) {
        for (const forbidden of forbiddenEverywhere) {
          expect(declaration).not.toContain(forbidden);
        }
      }
      // The field-types entrypoint additionally must not drag the model classes
      // in; the root entrypoint is where those legitimately live.
      expect(declarations[1]).not.toContain("Server");

      await writeFile(
        join(temporary, "package.json"),
        `${JSON.stringify(
          {
            exports: {
              ".": { types: "./types/index.d.ts" },
              "./engine": { types: "./types/engine.d.ts" },
              "./field-types": { types: "./types/field_types.d.ts" },
              "./server": { types: "./types/server.d.ts" },
              "./types": { types: "./types/types.d.ts" },
            },
            name: "libtmux",
            type: "module",
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        join(temporary, "consumer.ts"),
        `import {
  Client,
  LibTmuxException,
  NoMatchError,
  Pane,
  Server,
  Session,
  Window,
  type CaptureOptions,
  type DaemonIdentity,
  type NewSessionOptions,
  type PaneId,
  type PaneIdInput,
  type Selection,
  type ServerSnapshot,
  type SessionId,
  type SessionIdInput,
  type SessionWhere,
  type TmuxFormatSupport,
  type WindowId,
  type WindowIdInput,
} from "libtmux";
import {
  MAX_PACKED_ARGV_BYTES,
  MAX_PACKED_ARGV_COUNT,
  type TmuxEngine,
  type TmuxInvocationRequest,
} from "libtmux/engine";
import type { DecodedFormatValue, RowWithIdentities } from "libtmux/field-types";
import { Server as ServerFromSubpath, type DaemonIdentity as ServerDaemonIdentity } from "libtmux/server";
import type { AbortLike } from "libtmux/types";

// The root entrypoint must be usable exactly as a published consumer sees it.
declare const rootServer: Server;
declare const rootSnapshot: ServerSnapshot;
declare const rootSessions: Selection<Session>;
declare const rootWindow: Window;
declare const rootPane: Pane;
declare const rootClient: Client;
declare const rootCriteria: SessionWhere;
declare const rootCapture: CaptureOptions;
declare const rootNewSession: NewSessionOptions;
declare const daemonIdentity: DaemonIdentity;
declare const engine: TmuxEngine;
declare const request: TmuxInvocationRequest;
declare const abortLike: AbortLike;
declare const paneIdentityRow: RowWithIdentities<"pane_id">;
declare const decodedPaneId: DecodedFormatValue<"pane_id">;
const exactPackedArgvLimit: 16364 = MAX_PACKED_ARGV_BYTES;
const exactPackedArgvCount: 1000 = MAX_PACKED_ARGV_COUNT;
const daemonIdentityFromServer: ServerDaemonIdentity = daemonIdentity;
const requiredDaemonIdentity: Promise<DaemonIdentity> = rootServer.daemonIdentity();
const capturedDaemonIdentity: DaemonIdentity = rootSnapshot.daemonIdentity;
const paneIdFromRequiredRow: PaneId = paneIdentityRow.pane_id;
const paneIdFromDecoder: PaneId = decodedPaneId;
const sessionId: SessionId = rootSnapshot.sessions.one().id;
const windowId: WindowId = rootWindow.id;
const paneId: PaneId = rootPane.id;
const formatSupport: Promise<TmuxFormatSupport> = rootServer.formatSupport("pane_output_generation");
const outputGeneration: bigint | null = rootPane.outputGeneration;
const modalPane: PaneId | null = rootWindow.modalPane;
const rawModalPane: PaneId | "" | null = rootWindow.format.window_modal_pane;
const observationQuery = rootSnapshot.panes.where({
  historyAdded: 0,
  lastOutputTime: rootPane.lastOutputTime,
  modalFlag: false,
  outputGeneration: { in: [9007199254740993n, "18446744073709551615"] },
});
const modalQuery = rootSnapshot.windows.where({ modalPane });
// @ts-expect-error Output generations use bigint and canonical decimal text.
rootSnapshot.panes.where({ outputGeneration: 1 });
const rawSessionId: SessionIdInput = "$1";
const rawWindowId: WindowIdInput = "@1";
const rawPaneId: PaneIdInput = "%1";
// @ts-expect-error A pane ID already read from the package is not session input.
const wrongSessionId: SessionIdInput = rootPane.id;
void [
  rootServer.snapshot,
  rootSnapshot.sessions,
  rootSessions.where(rootCriteria),
  rootWindow.panes,
  rootPane.capture(rootCapture),
  rootClient.session,
  rootServer.newSession(rootNewSession),
  engine.execute(request),
  abortLike.aborted,
  exactPackedArgvLimit,
  exactPackedArgvCount,
  daemonIdentityFromServer,
  requiredDaemonIdentity,
  capturedDaemonIdentity,
  paneIdFromRequiredRow,
  paneIdFromDecoder,
  sessionId,
  windowId,
  paneId,
  rawSessionId,
  rawWindowId,
  rawPaneId,
  wrongSessionId,
  formatSupport,
  outputGeneration,
  modalPane,
  rawModalPane,
  observationQuery,
  modalQuery,
  LibTmuxException,
  NoMatchError,
  ServerFromSubpath,
];

// @ts-expect-error The format vocabulary is internal; there is no neo subpath.
void import("libtmux/neo");
// @ts-expect-error Internal package paths are not exported.
void import("libtmux/_internal/codec/guard_codec.js");
`,
      );
      const consumerConfigPath = join(temporary, "consumer-tsconfig.json");
      await writeFile(
        consumerConfigPath,
        `${JSON.stringify(
          {
            compilerOptions: {
              // Server.watch returns an async disposable, so a consumer needs
              // the lib that declares Symbol.asyncDispose. Requiring it is the
              // cost of shipping `await using`; the README states it.
              lib: ["ES2024", "ESNext.Disposable"],
              module: "NodeNext",
              moduleResolution: "NodeNext",
              noEmit: true,
              skipLibCheck: false,
              strict: true,
              target: "ES2024",
              types: [],
              verbatimModuleSyntax: true,
            },
            files: ["consumer.ts"],
          },
          null,
          2,
        )}\n`,
      );
      const consumer = await runBoundedCommand(
        [join(tsRootPath, "node_modules/.bin/tsc"), "-p", consumerConfigPath],
        temporary,
      );
      expect(consumer.exitCode, `${consumer.stdout}${consumer.stderr}`).toBe(0);
    } finally {
      await rm(temporary, { force: true, recursive: true });
    }
  }

  test("emits self-contained public declarations", checkDeclarations, deadlineMs(25_000));
});
