import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Server, TmuxTransportError, type Pane } from "libtmux";

function firstDifference(
  wanted: readonly string[],
  seen: readonly string[],
): string {
  const row = wanted.findIndex((line, index) => line !== seen[index]);
  const index = row === -1 ? wanted.length : row;
  const expected = wanted[index];
  const actual = seen[index];
  const actualPoints = Array.from(actual ?? "");
  const expectedPoints = Array.from(expected ?? "");
  const column = expectedPoints.findIndex(
    (point, offset) => point !== actualPoints[offset],
  );
  const position = column === -1 ? expectedPoints.length : column;
  const rowNumber = String(index + 1);
  const columnNumber = String(position + 1);
  const expectedRow = JSON.stringify(expected) ?? "<no row>";
  const actualRow = JSON.stringify(actual) ?? "<no row>";
  return (
    `row ${rowNumber}, column ${columnNumber} (Unicode code points): ` +
    `expected ${expectedRow}, saw ${actualRow}`
  );
}

export async function expectScreen(
  pane: Pane,
  wanted: readonly string[],
  timeoutMs = 4_000,
): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  // Keep the timer active while reads and sleeps release their abort listeners.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let seen: readonly string[] = [];
  try {
    while (!signal.aborted) {
      // eslint-disable-next-line no-await-in-loop -- Poll frames in order.
      seen = await pane.capture({ signal });
      if (
        seen.length === wanted.length &&
        wanted.every((line, index) => line === seen[index])
      ) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop -- Use the capture deadline.
      await delay(20, undefined, { signal });
    }
  } catch (error) {
    const cancelled =
      (error instanceof TmuxTransportError && error.kind === "cancelled") ||
      (error instanceof Error && error.name === "AbortError");
    if (!signal.aborted || !cancelled) throw error;
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`screen mismatch at ${firstDifference(wanted, seen)}`);
}

export async function checkInventory(
  server: Server,
  wrongGolden = false,
): Promise<void> {
  const fixture = fileURLToPath(new URL("inventory.ts", import.meta.url));
  await using inventory = await server.spawn([process.execPath, fixture], {
    width: 42,
    height: 8,
  });
  const { pane } = inventory;
  await expectScreen(pane, ["Inventory", "42x8", "> Apples: 12 in stock"]);
  await pane.sendKeys("n", { literal: true, enter: false });
  await expectScreen(pane, ["Inventory", "42x8", "> 茶: 12 in stock"]);

  const window = pane.window;
  if (window === undefined) throw new Error("expected the inventory window");
  await window.resize({ width: 22, height: 7 });
  await expectScreen(pane, ["Inventory", "22x7", "> 茶: in stock"]);
  if (wrongGolden) {
    await expectScreen(pane, ["Inventory", "22x7", "> 茶: no stock"], 250);
  }
}

if (import.meta.main) {
  const directory = await mkdtemp(join(tmpdir(), "ltx-golden-"));
  const server = new Server({
    socketPath: join(directory, "tmux"),
    configFile: "/dev/null",
  });
  try {
    await checkInventory(server, process.argv.includes("--wrong"));
    console.log("inventory screens match");
  } finally {
    try {
      if (await server.isAlive()) await server.kill();
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  }
}
