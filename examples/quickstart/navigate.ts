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
  const editor = await session.newWindow({ name: "editor" });
  await editor.split();

  const snapshot = await server.snapshot();
  const work = snapshot.sessions.one({ name: "work" });
  const window = work.windows.one({ name: "editor" });
  console.log(
    `${work.name} / ${window.name} / ${String(window.panes.length)} panes`,
  );
} finally {
  try {
    if (await server.isAlive()) await server.kill();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
