import { Server } from "libtmux";

await Server.withPrivate(async (server) => {
  const session = await server.newSession({ name: "work" });
  const events = server.watch({
    target: session.id,
    signal: AbortSignal.timeout(5_000),
  });
  try {
    await events.ready();
    const worker = await session.newWindow({
      name: "build",
      shellCommand: "exec awk '{ print toupper($0); fflush() }'",
    });
    const pane = worker.panes.one();
    let output = "";
    for await (const event of events) {
      if (event.kind === "window-add" && event.windowId === worker.id) {
        console.log(event.kind);
        await pane.sendKeys("ready", { literal: true });
      }
      if (event.kind !== "output" || event.paneId !== pane.id) continue;
      output += event.data;
      const reply = /^READY(?=\r?\n)/mu.exec(output)?.[0];
      if (reply !== undefined) {
        console.log(reply);
        return;
      }
    }
    throw new Error("The worker did not answer");
  } finally {
    await events.close();
  }
});
// window-add
// READY
