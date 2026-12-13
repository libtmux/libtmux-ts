import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({ name: "work" });
    const window = await session.newWindow({ name: "build" });
    console.log("created", window.name);
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
