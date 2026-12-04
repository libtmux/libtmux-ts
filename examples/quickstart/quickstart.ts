import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Server, TmuxCommandError, type ServerSnapshot } from "libtmux";

/** Create a session, add a window, split it and query the result. */
export async function quickstart(server: Server): Promise<ServerSnapshot> {
  // Acquire the snapshot after the mutations so it includes the editor window.
  // Its fields and queries then resolve locally.
  const session = await server.newSession({ name: "quickstart" });
  const editor = await session.newWindow({ name: "editor" });
  await editor.split();

  const snapshot = await server.snapshot();

  // Declarative filtering, serializable and stable on the wire.
  const found = snapshot.windows.where({ name: "editor" }).one();

  // Relations are plain properties: no await, no tmux command.
  const paneCount = found.panes.length;
  if (paneCount !== 2) throw new Error(`expected two panes, saw ${String(paneCount)}`);

  // A criterion is spelled like the handle accessor it filters.
  if (snapshot.panes.count({ currentCommand: { contains: "" } }) === 0) {
    throw new Error("expected panes to report a current command");
  }
  const first = found.panes.at(0);
  if (first === undefined) throw new Error("expected a pane");
  await first.sendKeys("echo hello-from-libtmux", { literal: true });

  // A held window is what tmux said when it was read: renaming it changes tmux, not the handle.
  const window = snapshot.windows.one({ name: "editor" });
  await window.rename("build");
  const stale = window.name;
  const fresh = (await window.refreshed()).name;
  console.log(stale, fresh);
  // editor build
  if (stale !== "editor" || fresh !== "build")
    throw new Error("expected refreshed() to read the rename");

  // Failures carry their parts rather than a formatted sentence.
  try {
    await server.setOption("not-a-real-option", "1");
  } catch (error) {
    if (!(error instanceof TmuxCommandError)) throw error;
    if (error.args[0] !== "set-option") throw error;
  }

  return snapshot;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const directory = await mkdtemp(join(tmpdir(), "ltx-qs-"));
  const server = new Server({
    socketPath: join(directory, "s"),
    configFile: "/dev/null",
    environment: { ...process.env, SHELL: "/bin/sh" },
  });

  try {
    await quickstart(server);
  } finally {
    try {
      if (await server.isAlive()) await server.kill();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}
