import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sandboxEntryFailures } from "./sandbox_entry/sandbox_entry.js";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const legacyModule = /(?:^|[/])run_root\.(?:[cm]?[jt]s|[jt]sx)/u;
const implementationModule =
  /(?:^|[/])(?:cleanup|control_mode|deadlines|fixture_launch|handle_prototypes|node22|process_identity|reaper|records|sandbox|supervisor|temp_root|test_server)\.(?:[cm]?[jt]s|[jt]sx)/u;
const internalTestDirectory = "packages/libtmux/src/_internal/test/";
const testkitEntrypoint = "packages/libtmux/src/_internal/test/testkit.ts";
const boundaryChecker = "scripts/check-testkit-boundary.ts";
const recoveryAuthority = ["restore", "ReservationCapability"].join("");
// A fixture records its controller by canonical path and authenticates the
// daemon's argv against it, so a test that execs tmux by whatever spelling PATH
// happened to give — a symlinked prefix, a Homebrew or Nix link — launches a
// daemon the fixture refuses as foreign. Resolve it the way the library does.
const unresolvedTmux = /\bBun\.which\(\s*["'`]tmux["'`]\s*\)/u;
const testSource = /(?:^|[/])tests[/]/u;
const recoveryAuthorityFiles = new Set([
  "packages/libtmux/src/_internal/test/fixture_launch.ts",
  "packages/libtmux/src/_internal/test/reaper.ts",
]);
// A script's tests sit in its directory, and `bun test` enters the sandbox for them
// through the bunfig.toml preload, so only the scripts themselves are checked here.
const scriptDirectory = /^(?:packages\/[^/]+\/|examples\/)?scripts\/(?!(?:[^/]+\/)*tests\/)/u;
const needsNoSandbox: Readonly<Record<string, string>> = {
  "packages/libtmux/scripts/bench-modes.ts":
    "a manual benchmark; every server is on an explicit socket",
  "packages/libtmux/scripts/bench-program.ts":
    "a manual benchmark; every server is on an explicit socket",
  "packages/libtmux/scripts/bench-snapshot.ts":
    "a manual benchmark; every server is on an explicit socket",
  "packages/libtmux/scripts/check-tmux-compat.ts":
    "starts only the gates, each of which enters its own",
  "packages/libtmux/scripts/doc-examples/readme_world.ts": "imported by the gates, which enter it",
  "packages/libtmux/scripts/doc-examples/tmux_sweep.ts": "imported by the gates, which enter it",
  "scripts/check-ci-config/check-ci-config.ts":
    "reads the workflows, which name the tmux job, and starts nothing",
  "scripts/ci_plan/ci_plan.ts": "plans the tmux lanes as data and starts nothing",
};
const scripts = new Map<string, string>();
const listed =
  await new Bun.$.Shell()`git ls-files --cached --others --exclude-standard -- "*.ts" "*.mts" "*.cts" "*.tsx" "*.js" "*.mjs" "*.cjs" "*.jsx"`
    .cwd(repositoryRoot)
    .text();
const failures: string[] = [];

for (const file of listed.split("\n").filter((line) => line !== "")) {
  if (file === boundaryChecker) continue;
  // eslint-disable-next-line no-await-in-loop -- diagnostics preserve repository order.
  const source = await Bun.file(join(repositoryRoot, file)).text();
  if (scriptDirectory.test(file)) scripts.set(file, source);
  for (const [index, line] of source.split("\n").entries()) {
    if (legacyModule.test(line)) {
      failures.push(`${file}:${String(index + 1)}: run_root no longer exists; import testkit`);
      continue;
    }
    if (!file.startsWith(internalTestDirectory) && implementationModule.test(line)) {
      failures.push(`${file}:${String(index + 1)}: import through _internal/test/testkit`);
      continue;
    }
    if (testSource.test(file) && unresolvedTmux.test(line)) {
      failures.push(
        `${file}:${String(index + 1)}: resolve tmux with testkit's resolveControllerIdentity`,
      );
      continue;
    }
    if (line.includes(recoveryAuthority) && !recoveryAuthorityFiles.has(file)) {
      failures.push(`${file}:${String(index + 1)}: recovery authority belongs only to the reaper`);
      continue;
    }
    if (
      file.startsWith(internalTestDirectory) &&
      file !== testkitEntrypoint &&
      /(?:^|[/])testkit\.(?:[cm]?[jt]s|[jt]sx)/u.test(line)
    ) {
      failures.push(
        `${file}:${String(index + 1)}: implementation modules must import their leaves`,
      );
    }
  }
}

failures.push(...sandboxEntryFailures(scripts, needsNoSandbox));

if (failures.length > 0) {
  process.stderr.write(`Test-runtime boundary violations:\n${failures.join("\n")}\n`);
  process.exit(1);
}

process.stdout.write("Test-runtime imports use the supported testkit entrypoint\n");
