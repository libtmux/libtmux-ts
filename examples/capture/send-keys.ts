import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({
      name: "keys",
      shellCommand:
        `while IFS= read -r line; do ` +
        `printf 'received %s\\n' "$line"; done`,
    });
    const pane = session.panes.one();
    await pane.sendKeys("build", { literal: true });

    const reply = await pane.waitForText(/^received build$/u, {
      timeoutMs: 5_000,
    });
    console.log(reply);
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
