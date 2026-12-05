import { randomUUID } from "node:crypto";
import { Server } from "libtmux";

export async function observePaneOutput(server: Server) {
  const session = await server.newSession({
    name: "output-observation",
    shellCommand:
      'while IFS= read -r message; do printf "observed:%s" "$message"; done',
  });
  const support = await server.formatSupport("pane_output_generation");
  if (!support.supported)
    return {
      supported: false,
      version: support.version,
      since: support.since,
    } as const;

  const before = session.panes.one();
  await using events = server.watch({ target: session.id });
  await events.ready();
  const printed = events.find(
    (event) =>
      event.kind === "output" &&
      event.paneId === before.id &&
      event.data.includes("observed:progress"),
    { timeoutMs: 5_000 },
  );
  await before.sendKeys("progress");
  if ((await printed)?.kind !== "output")
    throw new Error("expected pane output");

  const after = await before.refreshed();
  return {
    supported: true,
    previousOutputGeneration: before.outputGeneration,
    outputGeneration: after.outputGeneration,
    lastOutputTime: after.lastOutputTime,
    historyAdded: after.historyAdded,
    historyCollected: after.historyCollected,
    historyGeneration: after.historyGeneration,
    modalFlag: after.modalFlag,
    modalPane: after.window?.modalPane ?? null,
  } as const;
}

if (import.meta.main) {
  const server = new Server({
    configFile: "/dev/null",
    socketName: `libtmux-output-${randomUUID()}`,
  });
  try {
    console.log(await observePaneOutput(server));
  } finally {
    if (await server.isAlive()) await server.kill();
  }
}
