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
  const window = await session.newWindow({ name: "build" });
  await window.move({ index: 4 });

  const snapshot = await server.snapshot();
  const moved = snapshot.sessions
    .one({ id: session.id })
    .windows.one({ id: window.id });
  console.log(moved.name, "moved to index", moved.index);
} finally {
  try {
    if (await server.isAlive()) await server.kill();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
