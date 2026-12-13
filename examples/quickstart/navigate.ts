import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({ name: "work" });
    const editor = await session.newWindow({ name: "editor" });
    await editor.split();

    const snapshot = await server.snapshot();
    const work = snapshot.sessions.one({ name: "work" });
    const window = work.windows.one({ name: "editor" });
    console.log(
      `${work.name} / ${window.name} / ${String(window.panes.length)} panes`,
    );
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
