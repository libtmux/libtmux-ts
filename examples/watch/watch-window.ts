import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "libtmux";

const directory = await mkdtemp(join(tmpdir(), "ltx-watch-example-"));
const server = new Server({
  socketPath: join(directory, "s"),
  configFile: "/dev/null",
  environment: { ...process.env, SHELL: "/bin/sh" },
});
try {
  const session = await server.newSession({ name: "work" });
  const events = server.watch({ target: session.id });
  try {
    await events.ready();

    const worker = await session.newWindow({
      name: "build",
      shellCommand: "exec awk '{ print toupper($0); fflush() }'",
    });
    const pane = worker.panes.one();
    let opened = false;
    let output = "";
    let reply: string | undefined;
    const deadline = setTimeout(() => void events.close(), 5_000);
    try {
      for await (const event of events) {
        if (
          !opened &&
          event.kind === "window-add" &&
          event.windowId === worker.id
        ) {
          opened = true;
          console.log(event.kind);
          await pane.sendKeys("ready", { literal: true });
        } else if (
          opened &&
          event.kind === "output" &&
          event.paneId === pane.id
        ) {
          output += event.data;
          reply = /^READY(?=\r?\n)/mu.exec(output)?.[0];
          if (reply !== undefined) break;
        }
      }
    } finally {
      clearTimeout(deadline);
    }
    if (!opened) throw new Error("The worker window did not open");
    if (reply === undefined) throw new Error("The worker did not answer");
    console.log(reply);
    // window-add
    // READY
  } finally {
    await events.close();
  }
} finally {
  if (await server.isAlive()) await server.kill();
  await rm(directory, { recursive: true, force: true });
}
