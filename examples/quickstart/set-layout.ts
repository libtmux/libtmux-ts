import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "libtmux";

const directory = await mkdtemp(join(tmpdir(), "ltx-ex-"));
const server = new Server({
  socketPath: join(directory, "s"),
  configFile: "/dev/null",
  environment: { ...process.env, SHELL: "/bin/sh" },
});

try {
  const session = await server.newSession({ name: "work" });
  const window = session.windows.one();
  await window.split();
  await window.selectLayout("even-horizontal");

  const [left, right] = (await window.refreshed()).panes.toArray();
  if (
    left === undefined ||
    right === undefined ||
    left.format.pane_top !== right.format.pane_top ||
    left.format.pane_left === right.format.pane_left
  ) {
    throw new Error("Expected two panes side by side");
  }
  console.log("panes sit side by side");
} finally {
  try {
    if (await server.isAlive()) await server.kill();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
