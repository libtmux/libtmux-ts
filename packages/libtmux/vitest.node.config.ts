/**
 * The unit and integration suites on Node 22, against `dist`.
 *
 * Bun runs these files against `src`. This runs the same files against the
 * artifact a Node consumer loads, with `bun:test` answered by a vitest shim.
 * `LTX_NODE_SUITE` picks `unit` or `integration`.
 *
 * Each excluded file checks the repository or runs Bun as the program under
 * test. Vitest selects every test in the remaining files, including table
 * cases whose names contain line breaks from tmux diagnostics.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const REPOSITORY_GATES: Readonly<Record<string, string>> = {
  "integration/sandbox_runner": "starts a supervisor under bun",
  "integration/test_runners": "the repository's own runners, spawned under bun",
  "unit/error_identity": "bundles a consumer with Bun.build",
  "unit/package_contract": "checks the manifest and spawns bun",
  "unit/sandbox_control":
    "starts bun test from each directory whose bunfig.toml enters the sandbox",
  "unit/thrown_exports": "scans source text",
  "unit/typescript_api": "the tsc runner the gates share",
};

const suite = process.env.LTX_NODE_SUITE ?? "unit";

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "bun:test",
        replacement: fileURLToPath(new URL("./tests/support/bun_test_on_node.ts", import.meta.url)),
      },
      // The suites import `../../src/…`; Node's lane tests what was emitted.
      { find: /^((?:\.\.\/)+)src\//u, replacement: "$1dist/" },
    ],
  },
  test: {
    exclude: Object.keys(REPOSITORY_GATES).map((gate) => `tests/${gate}.test.ts`),
    include: [`tests/${suite}/**/*.test.ts`],
    pool: "forks",
    setupFiles: ["./tests/support/sandbox_preload.ts"],
  },
});
