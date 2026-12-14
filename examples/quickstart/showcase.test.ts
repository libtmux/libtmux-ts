import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runsPrograms } from "../test-support/with-server.js";

const examples = [
  ["navigate.ts", "work / editor / 2 panes"],
  ["../capture/send-keys.ts", "received build"],
  ["rename-window.ts", "editor renamed to build"],
  ["create-window.ts", "created build"],
  ["move-window.ts", "build moved to index 4"],
  ["set-layout.ts", "panes sit side by side"],
] as const;

async function verifyExample(file: string, expected: string): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ltx-showcase-test-"));
  try {
    const source = fileURLToPath(new URL(file, import.meta.url));
    const child = await Bun.$`${process.execPath} ${source}`
      .env({ ...process.env, TMPDIR: directory })
      .quiet()
      .nothrow();

    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.text().trim()).toBe(expected);
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test.each(examples)(
  "%s runs on a private server and prints its result",
  verifyExample,
  30_000,
);

test("isolates concurrent private examples", async () => {
  await Promise.all([
    verifyExample("navigate.ts", "work / editor / 2 panes"),
    verifyExample("create-window.ts", "created build"),
  ]);
}, 30_000);

test.skipIf(!runsPrograms)(
  "run-to-exit.ts prints the completed program's output",
  () => verifyExample("../program/run-to-exit.ts", "program finished"),
  30_000,
);
