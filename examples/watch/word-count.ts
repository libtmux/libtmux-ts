import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server } from "libtmux";

const args = process.argv.slice(2);
const text = args.length === 0 ? "hello from libtmux" : args.join(" ");
const directory = await mkdtemp(join(tmpdir(), "ltx-wc-"));
const socketPath = join(directory, "s");
const server = new Server({
  socketPath,
  configFile: "/dev/null",
  environment: { ...process.env, SHELL: "/bin/sh", WORD_COUNT_TEXT: text },
});

try {
  const session = await server.newSession({
    name: "work",
    shellCommand: "cat",
  });
  const live = await server.connect({ target: session.id });
  try {
    // Subscribe before opening the window so the stream buffers its event.
    const windows = live.subscribe();
    const worker = await session.newWindow({
      name: "counter",
      shellCommand:
        `awk '$0 == "count" { $0 = ENVIRON["WORD_COUNT_TEXT"]; ` +
        `print "words", NF; fflush() }'`,
    });
    const opened = await windows.find(
      (event) => event.kind === "window-add" && event.windowId === worker.id,
      { timeoutMs: 5_000 },
    );
    if (opened === undefined)
      throw new Error("No window-add event for the counter");
    console.log(opened.kind, worker.id, "counter");

    const pane = worker.panes.one();
    const replies = live.subscribe();
    await pane.sendKeys("count", { literal: true });

    let output = "";
    let reply: string | undefined;
    await replies.find(
      (event) => {
        if (event.kind !== "output" || event.paneId !== pane.id) return false;
        output += event.data;
        // A reply line may span notifications and follows the echoed request.
        reply = /^words \d+(?=\r?\n)/mu.exec(output)?.[0];
        return reply !== undefined;
      },
      { timeoutMs: 5_000 },
    );
    if (reply === undefined)
      throw new Error("The counter did not print a word count");
    console.log("output", pane.id, reply);
  } finally {
    await live.close();
  }
} finally {
  try {
    if (await server.isAlive()) {
      await server.kill().catch(async (error: unknown) => {
        if (await server.isAlive()) throw error;
      });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
