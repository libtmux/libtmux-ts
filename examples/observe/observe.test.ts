import { describe, expect, test } from "bun:test";
import { ActivityJournal, Server } from "libtmux";
import { withServer } from "../test-support/with-server.js";
import { whatTheLibraryIsDoing } from "./observe.js";

describe("observe", () => {
  test("counts what the library sent and what waited", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });
      const session = (await server.snapshot()).sessions.one();
      await session.newWindow({ name: "observed" });
      await session.newWindow({ name: "observed-too" });

      const run = await whatTheLibraryIsDoing(server);

      // The two claims the README rests on, measured rather than asserted.
      expect(run.snapshotCalls).toBe(1);
      // The probe, then the snapshot — paid once per server, not per call.
      expect(run.firstCallCalls).toBe(2);
      expect(run.queryCalls).toBe(0);
      // One slot and four concurrent snapshots: three of them had to wait.
      expect(run.queued).toBe(3);

      // The shape the README describes, asserted rather than restated: the
      // The version read and each snapshot take one invocation.
      // carrying an identity read and four listings.
      expect(run.reports[0]?.commands.map((command) => command[0])).toEqual([
        "run-shell",
      ]);
      for (const report of run.reports.slice(1)) {
        expect(report.commands.map((command) => command[0])).toEqual([
          "display-message",
          "list-sessions",
          "list-windows",
          "list-panes",
          "list-clients",
        ]);
      }

      // Every report carries what the invocation cost and how it ended.
      expect(run.reports.length).toBeGreaterThan(0);
      for (const [index, report] of run.reports.entries()) {
        expect(report.delivery).toBe("replied");
        // tmux answers the version read by refusing the command it expands to.
        expect(report.exitCode).toBe(index === 0 ? 1 : 0);
        expect(report.error).toBeUndefined();
      }
    });
  }, 60_000);
});

test("records a snapshot from the selected socket", async () => {
  await withServer(async (fixture) => {
    const server = new Server({
      socketPath: fixture.socketPath,
      tmuxBin: fixture.tmuxExecutable,
    });
    const { socketPath } = server;
    if (socketPath === undefined) {
      throw new Error("this example needs a socket-path server");
    }
    const journal = new ActivityJournal({ source: "worker" });
    try {
      const tracked = new Server({
        socketPath,
        onInvocation: journal.onInvocation,
      });
      await tracked.snapshot();
      const page = journal.read({ after: 0, limit: 10 });
      expect(page.entries.some((entry) => entry.kind === "invocation")).toBe(
        true,
      );
    } finally {
      await journal.close();
    }
  });
});

test("closing a journal leaves its connection usable", async () => {
  await withServer(async (fixture) => {
    const server = new Server({
      socketPath: fixture.socketPath,
      tmuxBin: fixture.tmuxExecutable,
    });
    if (!(await server.versionAtLeast("3.7"))) return;
    const session = (await server.snapshot()).sessions.one();
    const pane = session.activePane!;
    await using live = await server.connect({ target: session.id });
    const journal = new ActivityJournal({
      source: "terminal",
      daemon: await server.daemonIdentity(),
      capture: (kind, text) => (kind === "output" ? text : undefined),
    });
    const source = live.subscribe();
    const done = journal.consume(source);
    await source.ready();
    await using windowEvents = live.subscribe();
    await windowEvents.ready();
    const windowEvent = windowEvents.find(
      (event) => event.kind === "window-add",
      {
        timeoutMs: 3000,
      },
    );
    const opened = await session.newWindow({
      name: "activity-journal",
      shellCommand: "cat",
    });
    expect((await windowEvent)?.kind).toBe("window-add");
    await using paneEvents = live.subscribe();
    await paneEvents.ready();
    const output = paneEvents.find(
      (event) =>
        event.kind === "output" &&
        event.paneId === opened.activePane!.id &&
        event.data.includes("journal-output"),
      { timeoutMs: 3000 },
    );
    await opened.activePane!.sendKeys("journal-output");
    expect((await output)?.kind).toBe("output");
    await journal.close();
    await done;
    expect(
      journal
        .read()
        .entries.some(
          (entry) =>
            entry.kind === "output" && entry.text?.includes("journal-output"),
        ),
    ).toBe(true);
    expect(
      journal
        .read()
        .entries.some(
          (entry) => entry.kind === "event" && entry.event === "window-add",
        ),
    ).toBe(true);
    expect(await pane.capture()).toBeArray();
    await using borrowed = live.subscribe();
    await borrowed.ready();
  });
}, 15_000);
