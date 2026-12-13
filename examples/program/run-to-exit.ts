import { Server } from "libtmux";

await Server.withPrivate(
  async (server) => {
    // Running a program requires tmux 3.8 or newer.
    const result = await server.run(
      ["/bin/printf", "%s\\n", "program finished"],
      {
        timeoutMs: 5_000,
      },
    );
    if (!result.success)
      throw new Error(`The program did not finish: ${result.output}`);
    if (result.lostStart || result.lostEnd)
      throw new Error("The program output may be incomplete");
    console.log(result.output);
  },
  { environment: { ...process.env, SHELL: "/bin/sh" } },
);
