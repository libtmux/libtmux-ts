import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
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
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
