import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "libtmux";

const directory = await mkdtemp(join(tmpdir(), "ltx-ex-"));
const server = new Server({
  socketPath: join(directory, "s"),
  configFile: "/dev/null",
  environment: { ...process.env, SHELL: "/bin/sh" },
});

try {
  // Running a program requires tmux 3.8 or newer.
  const result = await server.run(
    ["/bin/printf", "%s\\n", "program finished"],
    {
      timeoutMs: 5_000,
    },
  );
  if (!result.success)
    throw new Error(`The program did not finish: ${result.output}`);
  console.log(result.output);
} finally {
  try {
    if (await server.isAlive()) await server.kill();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
