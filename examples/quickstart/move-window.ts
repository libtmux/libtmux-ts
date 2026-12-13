import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({ name: "work" });
    const window = await session.newWindow({ name: "build" });
    await window.move({ index: 4 });

    const snapshot = await server.snapshot();
    const moved = snapshot.sessions
      .one({ id: session.id })
      .windows.one({ id: window.id });
    console.log(moved.name, "moved to index", moved.index);
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
