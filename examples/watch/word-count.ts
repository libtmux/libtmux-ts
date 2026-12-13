import { Server } from "libtmux";

const args = process.argv.slice(2);
const text = args.length === 0 ? "hello from libtmux" : args.join(" ");

await Server.withPrivate(
  async (server) => {
    const session = await server.newSession({
      name: "work",
      shellCommand: "cat",
    });
    await server.withConnection(
      async (live) => {
        // Subscribe before opening the window so the stream buffers its event.
        const windows = live.subscribe();
        const worker = await session.newWindow({
          name: "counter",
          shellCommand:
            `awk '$0 == "count" { $0 = ENVIRON["WORD_COUNT_TEXT"]; ` +
            `print "words", NF; fflush() }'`,
        });
        const opened = await windows.find(
          (event) =>
            event.kind === "window-add" && event.windowId === worker.id,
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
            if (event.kind !== "output" || event.paneId !== pane.id)
              return false;
            output += event.data;
            // The reply can span events after the echoed request.
            reply = /^words \d+(?=\r?\n)/mu.exec(output)?.[0];
            return reply !== undefined;
          },
          { timeoutMs: 5_000 },
        );
        if (reply === undefined)
          throw new Error("The counter did not print a word count");
        console.log("output", pane.id, reply);
      },
      { target: session.id },
    );
  },
  { environment: { ...process.env, SHELL: "/bin/sh", WORD_COUNT_TEXT: text } },
);
