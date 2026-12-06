import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBoundedCommand } from "../bounded_process/bounded_process.js";
import { npmPack } from "../npm_pack/npm_pack.js";
import { assertPackedReadmeLinks } from "../npm_pack/packed_readme.js";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const packageRoot = process.cwd();
const MAX_ANALYZER_OUTPUT_BYTES = 4 * 1024 * 1024;

function binary(name: string): string {
  const path = join(repositoryRoot, "node_modules", ".bin", name);
  if (!existsSync(path)) throw new Error(`${name} is not installed at the workspace root`);
  return path;
}

async function run(command: readonly string[]): Promise<void> {
  const result = await runBoundedCommand(command, {
    cwd: packageRoot,
    env: { ...process.env },
    maxOutputBytes: MAX_ANALYZER_OUTPUT_BYTES,
    timeoutMilliseconds: 60_000,
  });
  if (result.termination === "timed_out") {
    throw new Error(`${command[0] ?? "analyzer"} exceeded 60000ms`);
  }
  if (result.termination === "output_limit_exceeded") {
    throw new Error(
      `${command[0] ?? "analyzer"} exceeded ${String(MAX_ANALYZER_OUTPUT_BYTES)} output bytes`,
    );
  }
  if (result.exitCode !== 0) {
    throw new Error(
      `${command.join(" ")} exited ${String(result.exitCode)}\n${result.stdout}${result.stderr}`,
    );
  }
}

const directory = await mkdtemp(join(tmpdir(), "ltx-package-analysis-"));
try {
  const artifact = await npmPack(packageRoot, directory);
  await assertPackedReadmeLinks(artifact);
  await run([binary("publint"), "run", artifact.tarballPath]);
  await run([binary("attw"), artifact.tarballPath, "--profile", "esm-only"]);
  const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as {
    readonly name: string;
    readonly version: string;
  };
  process.stdout.write(
    `${JSON.stringify({
      analyzed: `${manifest.name}@${manifest.version}`,
      protocol: "package-analysis-v1",
      status: "passed",
    })}\n`,
  );
} finally {
  await rm(directory, { force: true, recursive: true });
}
