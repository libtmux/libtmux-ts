import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Server } from "libtmux";

const directory = await mkdtemp(join(tmpdir(), "ltx-ex-"));
const server = new Server({
  socketPath: join(directory, "s"),
  configFile: "/dev/null",
  environment: { ...process.env, SHELL: "/bin/sh" },
});

try {
  const session = await server.newSession({
    name: "keys",
    shellCommand: `while IFS= read -r line; do printf 'received %s\\n' "$line"; done`,
  });
  const pane = session.panes.one();
  await pane.sendKeys("build", { literal: true });

  const deadline = Date.now() + 5_000;
  let reply: string | undefined;
  while (reply === undefined && Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop -- Read after the shell has handled the keys.
    reply = (await pane.capture()).find((line) => line.startsWith("received "));
    // eslint-disable-next-line no-await-in-loop -- Poll until the reply reaches the pane.
    if (reply === undefined) await delay(25);
  }
  if (reply === undefined) throw new Error("The pane did not reply");
  console.log(reply);
} finally {
  try {
    if (await server.isAlive()) await server.kill();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
