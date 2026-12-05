import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { npmPack } from "../npm_pack.js";
import { assertPackedReadmeLinks } from "../packed_readme.js";

test("checks links and headings against the published tarball", async () => {
  const root = await mkdtemp(join(tmpdir(), "ltx-packed-readme-"));
  const packageRoot = join(root, "source");
  const output = join(root, "artifacts");

  try {
    const manifest = (files: readonly string[]) =>
      writeFile(
        join(packageRoot, "package.json"),
        JSON.stringify({ files, name: "readme-links-fixture", version: "1.0.0" }),
      );
    await mkdir(join(packageRoot, "docs"), { recursive: true });
    await Promise.all([
      manifest(["docs"]),
      writeFile(
        join(packageRoot, "README.md"),
        [
          "# Example",
          "Read the [contract](docs/contracts.md#contract), or the [whole folder](docs/).",
          "See the [installation](#installation) section.",
          "See [the optional guide][guide].",
          "See the [website](https://example.com/docs).",
          "",
          "[guide]: docs/guide.md",
          "",
          "## Installation",
        ].join("\n"),
      ),
      writeFile(join(packageRoot, "docs", "contracts.md"), "# Contract\n"),
      writeFile(join(packageRoot, "docs", "guide.md"), "# Guide\n"),
    ]);

    await assertPackedReadmeLinks(await npmPack(packageRoot, output));

    await writeFile(join(packageRoot, "docs", "contracts.md"), "# Changed\n");
    const wrongHeading = await npmPack(packageRoot, output);
    await expect(assertPackedReadmeLinks(wrongHeading)).rejects.toThrow(
      "README.md links to a missing heading in docs/contracts.md#contract",
    );

    await rm(join(packageRoot, "docs", "guide.md"));
    await writeFile(join(packageRoot, "docs", "contracts.md"), "# Contract\n");
    const missingReference = await npmPack(packageRoot, output);
    await expect(assertPackedReadmeLinks(missingReference)).rejects.toThrow(
      "README.md links to docs/guide.md, which is absent from the tarball",
    );

    await manifest([]);
    const missingDoc = await npmPack(packageRoot, output);
    await expect(assertPackedReadmeLinks(missingDoc)).rejects.toThrow(
      "README.md links to docs/contracts.md#contract, which is absent from the tarball",
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
