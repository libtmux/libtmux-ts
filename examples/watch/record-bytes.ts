import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { Server, type TmuxEventStream } from "libtmux";

/** Yield original output bytes in order across panes on this subscription. */
export async function* rawOutputRecords(events: TmuxEventStream) {
  let lastSequence: number | undefined;
  let lastEpoch: number | undefined;
  for await (const event of events) {
    if (event.kind === "output") {
      const {
        bytes,
        outputEpoch: epoch,
        outputSequence: sequence,
        paneId,
      } = event;
      if (!bytes || epoch === undefined || sequence === undefined)
        throw new TypeError(
          "enable outputBytes on the watcher to record pane bytes",
        );
      if (lastEpoch !== undefined && epoch !== lastEpoch) {
        yield {
          kind: "attachment-changed",
          from: lastEpoch,
          to: epoch,
        } as const;
      }
      if (lastSequence !== undefined && sequence > lastSequence + 1) {
        yield {
          kind: "missed-output",
          first: lastSequence + 1,
          last: sequence - 1,
        } as const;
      }
      yield {
        kind: "output",
        paneId,
        sequence,
        epoch,
        base64: Buffer.from(bytes).toString("base64"),
      } as const;
      lastSequence = sequence;
      lastEpoch = epoch;
    } else if (event.kind === "pause" || event.kind === "continue") {
      yield { kind: event.kind, paneId: event.paneId } as const;
    } else if (event.kind === "reconnecting" || event.kind === "reconnected") {
      yield { kind: event.kind, attempts: event.attempts } as const;
    }
  }
  yield {
    kind: "end",
    droppedEvents: events.dropped,
    droppedBytes: events.droppedOutputBytes,
  } as const;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const target = process.argv[2];
  if (!target) throw new Error("pass the session name or ID to observe");
  const events = new Server().watch({
    target,
    outputBytes: true,
    pauseAfterSeconds: 1,
    reconnect: { attempts: 2 },
  });
  const interrupt = new AbortController();
  let blockedAtExit = false;
  const stop = (): void => {
    interrupt.abort();
    void events.close();
  };
  process.once("SIGINT", stop);
  try {
    await events.ready();
    for await (const record of rawOutputRecords(events)) {
      if (process.stdout.write(JSON.stringify(record) + "\n")) continue;
      try {
        await once(process.stdout, "drain", { signal: interrupt.signal });
      } catch (error) {
        if (!interrupt.signal.aborted) throw error;
        blockedAtExit = true;
        break;
      }
    }
  } finally {
    process.removeListener("SIGINT", stop);
    await events.close();
  }
  // An unread pipe can keep the process alive after the tmux client has closed.
  if (blockedAtExit) process.exit(0);
}
