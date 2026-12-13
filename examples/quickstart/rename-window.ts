import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({
      name: "work",
      windowName: "editor",
    });
    const window = session.windows.one();
    await window.rename("build");
    console.log(window.name, "renamed to", (await window.refreshed()).name);
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
