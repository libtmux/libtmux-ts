import { describe, expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, rm, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setInterval as ticks } from "node:timers/promises";
import { SETTLE_MS } from "../../src/_internal/operations/program.js";
import {
  CONTROL_REGISTRATION_DEADLINE_MS,
  deadlineMs,
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import type { TmuxInvocationObserver } from "../../src/common.js";
import {
  LibTmuxError,
  ObjectNotFoundError,
  TmuxTransportError,
  TmuxServerRestartedError,
  VersionTooLowError,
  WaitTimeoutError,
} from "../../src/errors.js";
import { waitForAllPaneText, waitForAnyPaneText } from "../../src/index.js";
import type { Pane } from "../../src/pane.js";
import { Server } from "../../src/server.js";
import { waitForMarker } from "../support/converge.js";
import { writeTmuxProxy } from "../support/fake_tmux.js";
import { tmuxReaches } from "../support/tmux_release.js";

/** Whether a command reads a pane's exit status, which an exit wait does once its waiters are armed. */
function readsStatus(command: readonly string[]): boolean {
  return (
    command[0] === "display-message" && command.at(-1)?.includes("#{pane_dead_status}") === true
  );
}

async function withServer(
  body: (server: Server, fixture: TestServer) => Promise<void>,
  onInvocation?: TmuxInvocationObserver,
): Promise<void> {
  const parent = await makeTestDirectory("ltx-pane-wait-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run-root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "pane-wait" });
        const server = new Server({
          environment: fixture.controllerEnvironment,
          ...(onInvocation === undefined ? {} : { onInvocation }),
          maxInFlight: 1,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        await runWithCleanup(
          () => body(server, fixture),
          () => fixture.dispose(),
        );
      },
      async () => {
        if (published === undefined) await reapOwnedRunRoot(runRoot);
        done = true;
      },
    );
  } finally {
    // Kept when the reap failed, as the evidence of what it could not remove.
    if (done) await rm(parent, { force: true, recursive: true });
  }
}

async function paneRunning(server: Server, name: string, command: string): Promise<Pane> {
  const session = await server.newSession({ name, shellCommand: command });
  const pane = session.activePane;
  if (pane === undefined) throw new Error("a new session has a pane");
  return pane;
}

/**
 * A bash whose prompt marks each command's end with OSC 133. The first prompt
 * marks nothing, so a command sent before bash is ready is still the first end.
 */
async function markedShell(server: Server): Promise<Pane> {
  const session = await server.newSession({ name: "marked", shellCommand: MARKED_BASH });
  const pane = session.activePane;
  if (pane === undefined) throw new Error("a new session has a pane");
  return pane;
}

/** Variables given in the command, so they reach bash however tmux passes its own. */
const MARKED_BASH =
  "env PS1='ready$ ' " +
  `PROMPT_COMMAND='s=$?; [ -n "$r" ] && printf "\\033]133;D;%s\\007" "$s"; r=1' ` +
  "bash --norc --noprofile -i";

const supported = tmuxReaches("3.8");
const testWait = supported ? test.concurrent : test.skip;
const testWaitSerial = supported ? test : test.skip;
/** The refusal has nothing to refuse from 3.8, so there it is reported as skipped. */
const testRefusal = supported ? test.skip : test.concurrent;
const testMarked =
  supported && spawnSync("sh", ["-c", "command -v bash"]).status === 0
    ? test.concurrent
    : test.skip;

async function withDelayedTextPane(
  command: string,
  body: (pane: Pane, trace: string) => Promise<void>,
  onInvocation?: TmuxInvocationObserver,
): Promise<void> {
  const directory = await makeTestDirectory("ltx-slow-text-");
  try {
    await withServer(async (server) => {
      const pane = await paneRunning(
        server,
        "delayed-text",
        "printf 'already visible\\n'; sleep 30",
      );
      const trace = join(directory, "trace");
      const tmuxBin = await writeTmuxProxy(join(directory, "tmux"), {
        rules: [{ log: trace, passThrough: true, sleepSeconds: 5, when: command }],
        tmux: server.tmuxBin,
      });
      const socketPath = server.socketPath;
      if (socketPath === undefined) throw new Error("this fixture has its own socket");
      const slow = new Server({
        ...(onInvocation === undefined ? {} : { onInvocation }),
        socketPath,
        tmuxBin,
      });
      await body((await slow.snapshot()).panes.one({ id: pane.id }), trace);
    });
  } finally {
    await rm(directory, { recursive: true });
  }
}

describe("pane waits", () => {
  test.concurrent("times an unchanged visible sample and reports which state was compared", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(
        server,
        "stable",
        "stty -echo; printf 'ready\n'; read -r redraw; printf '\\033[2J\\033[Hchanged\n'; read -r hold",
      );
      const first = await pane.waitForStable({
        metric: "visible-text",
        stableForMs: 80,
        pollIntervalMs: 20,
        timeoutMs: 3_000,
      });
      expect(first.observation.lines).toEqual(["ready"]);
      await pane.sendKeys("redraw");
      const next = await pane.waitForStable({
        metric: "visible-text-and-geometry",
        stableForMs: 80,
        pollIntervalMs: 20,
        timeoutMs: 3_000,
      });
      expect(next.metric).toBe("visible-text-and-geometry");
      expect(next.observation.lines).toEqual(["changed"]);
      expect(first.observation.lines).toEqual(["ready"]);
      expect(next.observation.target.id).toBe(pane.id);
      expect(next.observedStableMs).toBeGreaterThanOrEqual(80);
      expect(Object.isFrozen(next.observation.lines)).toBe(true);
    });
  }, 40_000);

  test.concurrent("a pane moved to another session keeps a working stability wait on its original handle", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(server, "from", "printf 'constant\n'; read -r hold");
      const to = await server.newSession({ name: "to", shellCommand: "cat" });
      await pane.window!.move({ session: to, index: 1 });
      expect(await server.hasSession("from")).toBe(false);
      expect(await pane.capture()).toContain("constant");
      const stable = await pane.waitForStable({
        metric: "visible-text",
        stableForMs: 100,
        pollIntervalMs: 40,
        timeoutMs: 2000,
      });
      expect(stable.observation.lines).toContain("constant");
    });
  }, 10_000);

  for (const keepSession of [false, true]) {
    testWaitSerial(
      `follows a moving pane while its previous session ${keepSession ? "survives" : "ends"}`,
      async () => {
        await withServer(async (server) => {
          const pane = await paneRunning(server, "from", "cat");
          const from = pane.window!.session!;
          if (keepSession) await from.newWindow({ name: "remaining" });
          const to = await server.newSession({ name: "to", shellCommand: "cat" });
          const pending = pane.waitForStable({
            metric: "visible-text",
            stableForMs: 600,
            timeoutMs: deadlineMs(5_000),
          });
          // The wait owns its control client. Observe its attachment before moving the pane.
          try {
            const deadline = performance.now() + deadlineMs(CONTROL_REGISTRATION_DEADLINE_MS);
            /* eslint-disable no-await-in-loop -- Move only after the original session has its observer. */
            while (
              !(
                await server.cmd("list-clients", ["-t", from.id, "-F", "#{client_control_mode}"])
              ).includes("1")
            ) {
              if (performance.now() >= deadline)
                throw new Error("stability observer did not attach");
              await new Promise((resolve) => setTimeout(resolve, 15));
            }
            /* eslint-enable no-await-in-loop */
            await pane.window!.move({ session: to, index: 1 });
            await pane.sendKeys("arrived");
            expect((await pending).observation.lines).toContain("arrived");
            const after = await server.snapshot();
            expect(after.panes.one({ id: pane.id }).session?.id).toBe(to.id);
            expect(after.sessions.exists({ id: from.id })).toBe(keepSession);
          } finally {
            await pending.catch(() => {});
          }
        });
      },
      deadlineMs(10_000),
    );
  }

  test.concurrent("stops a stability wait without changing the pane", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(server, "cancel-stability", "cat");
      const caller = new AbortController();
      const reason = new Error("caller stopped waiting");
      const pending = pane.waitForStable({
        metric: "visible-text",
        stableForMs: 10_000,
        timeoutMs: 2_000,
        signal: caller.signal,
      });
      caller.abort(reason);
      await rejects(pending, { kind: "cancelled", cause: reason });
      await rejects(
        pane.waitForStable({ metric: "visible-text", stableForMs: 2_000, timeoutMs: 100 }),
        WaitTimeoutError,
      );
      expect(await server.hasSession("cancel-stability")).toBe(true);
    });
  }, 40_000);

  test("returns the captured screen that satisfies presence or absence", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(
        server,
        "observed",
        "stty -echo; printf 'region west\\n'; read -r redraw; printf '\\033[2J\\033[Hregion east\\n'; read -r keep",
      );
      const west = await pane.waitForCapture(
        { present: "region west" },
        { capture: { joinWrapped: true }, timeoutMs: 5_000 },
      );
      expect(west).toMatchObject({
        paneId: pane.id,
        lines: ["region west"],
        capture: { joinWrapped: true },
      });
      expect(west.startedAt).toBeLessThanOrEqual(west.observedAt);
      expect(Object.isFrozen(west.lines)).toBe(true);

      await pane.resize({ width: 30 });
      await pane.sendKeys("redraw", { literal: true });
      const east = await pane.waitForCapture({ present: "region east" }, { timeoutMs: 5_000 });
      const cleared = await pane.waitForCapture({ absent: "region west" }, { timeoutMs: 5_000 });
      expect(cleared.lines).toEqual(east.lines);
      expect(cleared.observedAt).toBeGreaterThanOrEqual(west.observedAt);
    });
  }, 40_000);

  test("retains capture observations on timeout and cancellation", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(server, "diagnostic", "cat");
      await pane.sendKeys("type-ahead", { enter: false, literal: true });
      await pane.waitForCapture({ present: "type-ahead" }, { timeoutMs: 5_000 });

      const deadline = pane.waitForCapture(
        { absent: "type-ahead" },
        { capture: { joinWrapped: true }, timeoutMs: 350 },
      );
      await expect(deadline).rejects.toMatchObject({
        cause: expect.any(WaitTimeoutError),
        code: "PaneCaptureWaitError",
        lastObservation: {
          capture: { joinWrapped: true },
          lines: ["type-ahead"],
          paneId: pane.id,
        },
      });

      await expect(
        pane.waitForCapture({ present: "missing" }, { signal: AbortSignal.timeout(350) }),
      ).rejects.toMatchObject({
        cause: { kind: "cancelled" },
        lastObservation: { lines: ["type-ahead"], paneId: pane.id },
      });
      await pane.kill();
      await expect(
        pane.waitForCapture({ absent: "type-ahead" }, { timeoutMs: 5_000 }),
      ).rejects.toMatchObject({ cause: expect.any(ObjectNotFoundError) });
    });
  }, 40_000);

  test("rejects a replacement daemon while retaining the original sample", async () => {
    const captured = Promise.withResolvers<void>();
    await withServer(
      async (server, fixture) => {
        const pane = (await server.snapshot()).panes.one();
        const waiting = pane
          .waitForCapture(
            { present: "replacement screen" },
            { pollIntervalMs: 1_200, timeoutMs: 10_000 },
          )
          .catch((error: unknown) => error);
        const deadline = setTimeout(() => captured.reject(new Error("no initial capture")), 5_000);
        try {
          await captured.promise;
        } finally {
          clearTimeout(deadline);
        }
        await fixture.replace("observation-replacement");
        const replacement = (await server.snapshot()).panes.one();
        expect(replacement.id).toBe(pane.id);
        await replacement.sendKeys("printf 'replacement screen\\n'", { literal: true });

        expect(await waiting).toMatchObject({
          cause: expect.any(TmuxServerRestartedError),
          lastObservation: { paneId: pane.id },
        });
      },
      ({ commands }) => {
        if (commands.some(([name]) => name === "capture-pane")) captured.resolve();
      },
    );
  }, 40_000);

  test("group wait at concurrency one reaches the second pane", async () => {
    await withServer(async (server) => {
      const silent = await paneRunning(server, "silent", "sleep 30");
      const ready = await paneRunning(server, "ready", "printf 'group-ready\\n'; exec sleep 30");
      const result = await waitForAnyPaneText([silent, ready], "group-ready", {
        concurrency: 1,
        timeoutMs: 1000,
      });
      expect(result.outcome).toBe("matched");
      if (result.outcome !== "matched") throw new Error("no pane matched");
      expect(result.match).toMatchObject({ index: 1, observation: "group-ready", pane: ready });
      expect(result.outcomes.map(({ status }) => status)).toEqual(["skipped", "complete"]);
      expect((await server.clients()).count()).toBe(0);
    });
  }, 30_000);

  test("group wait keeps duplicate and missing slots with typed causes", async () => {
    await withServer(async (server) => {
      const stale = await paneRunning(server, "stale", "sleep 30");
      const ready = await paneRunning(server, "ready", "printf 'group-ready\\n'; exec sleep 30");
      await stale.kill();
      const result = await waitForAllPaneText([ready, stale, ready], /group-ready/gu, {
        concurrency: 1,
        timeoutMs: 2000,
      });
      expect(result.outcome).toBe("settled");
      expect(result.outcomes.map(({ status, index }) => [index, status])).toEqual([
        [0, "complete"],
        [1, "failed"],
        [2, "complete"],
      ]);
      const missing = result.outcomes[1];
      if (missing?.status !== "failed") throw new Error("no failure at the missing pane");
      expect(missing.error).toBeInstanceOf(ObjectNotFoundError);
      expect(await waitForAllPaneText([], "anything")).toEqual({
        outcome: "settled",
        outcomes: [],
      });
    });
  }, 30_000);

  test("group wait returns earlier matches and typed timeout or cancellation", async () => {
    await withServer(async (server) => {
      const ready = await paneRunning(server, "ready", "printf 'group-ready\\n'; exec sleep 30");
      const silent = await paneRunning(server, "silent", "sleep 30");
      const partial = await waitForAllPaneText([ready, silent], "group-ready", { timeoutMs: 500 });
      expect(partial.outcome).toBe("timed_out");
      expect(partial.outcomes[0]).toMatchObject({ observation: "group-ready", status: "complete" });
      const expired = partial.outcomes[1];
      if (expired?.status === "complete" || expired === undefined) {
        throw new Error("the silent wait did not expire");
      }
      expect(
        expired.error instanceof WaitTimeoutError || expired.error instanceof TmuxTransportError,
      ).toBe(true);
      const why = new Error("the caller cancelled");
      const stopped = await waitForAnyPaneText([ready, silent], "group-ready", {
        signal: AbortSignal.abort(why),
      });
      expect(stopped.outcome).toBe("cancelled");
      for (const slot of stopped.outcomes) {
        if (slot.status !== "skipped") throw new Error("a cancelled slot was submitted");
        expect(slot.delivery).toBe("not_started");
        expect(slot.error).toBeInstanceOf(TmuxTransportError);
        expect(slot.error).toHaveProperty("cause", why);
      }
    });
  }, 30_000);

  test("group wait can finish with only failed slots", async () => {
    await withServer(async (server) => {
      const missing = await paneRunning(server, "missing", "sleep 30");
      await missing.kill();
      const result = await waitForAnyPaneText([missing, missing], /^$/u);
      expect(result.outcome).toBe("settled");
      expect(result.outcomes).toHaveLength(2);
      for (const slot of result.outcomes) {
        if (slot.status !== "failed") throw new Error("a missing screen supplied text");
        expect(slot.error).toBeInstanceOf(ObjectNotFoundError);
      }
    });
  }, 30_000);

  testRefusal(
    "refuses exit and command waits below tmux 3.8",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "old", "sleep 30");
        const refusal = { criteriaName: "pane wait", delivery: "not_started", since: "3.8" };
        for (const refused of [() => pane.waitForExit(), () => pane.waitForCommand()]) {
          // eslint-disable-next-line no-await-in-loop -- one refusal at a time.
          const failure = await refused().catch((error: unknown) => error);
          expect(failure).toBeInstanceOf(VersionTooLowError);
          expect(failure).toMatchObject(refusal);
        }
      });
    },
    40_000,
  );

  for (const wait of ["waitForExit", "waitForCommand"] as const) {
    testWait(
      `${wait} does not wait on a pane that someone emptied`,
      async () => {
        await withServer(async (server) => {
          await server.setGlobalOption("window", "remain-on-exit", "on");
          const pane = await paneRunning(server, "emptied", "sleep 30");
          const waiting = pane[wait]({ timeoutMs: deadlineMs(10_000) });
          // Emptied once the wait has read the pane, so only a later read can find it so.
          const settled = waiting.then(
            (value: unknown) => value,
            (error: unknown) => error,
          );
          await new Promise((resolve) => setTimeout(resolve, 500));
          await server.cmd("respawn-pane", ["-k", "-E", "-t", pane.id]);
          const end = await settled;
          // tmux 3.8 shows how the program ended once the pane is empty, which a read can find
          // before the respawn's event comes.
          if (wait === "waitForCommand" || tmuxReaches("3.8a") || end instanceof Error) {
            expect(String(end)).toMatch(/has exited|holds no process|no longer holds the program/u);
          } else expect(end).toEqual({ exitCode: null, signalCode: "SIGHUP" });
        });
      },
      40_000,
    );
  }

  testWait(
    "an exit wait takes a dead pane's exit from tmux's event and never reads it on a timer",
    async () => {
      let statusReads = 0;
      let timerReads = 0;
      let watching = false;
      const armed = Promise.withResolvers<void>();
      const waited = Promise.withResolvers<void>();
      await withServer(
        async (server) => {
          // A kept pane holds its status, so a read on a timer could answer as well as the event.
          await server.setGlobalOption("window", "remain-on-exit", "on");
          const pane = await paneRunning(server, "event", "read -r go; exit 7");
          watching = true;
          const waiting = pane.waitForExit({ timeoutMs: deadlineMs(20_000) });
          // The wait reads the status once its waiters are armed, then the pane twice on its timer.
          await armed.promise;
          await waited.promise;
          await server.cmd("send-keys", ["-t", pane.id, "Enter"]);
          expect(await waiting).toEqual({ exitCode: 7, signalCode: null });
          // Every read found the program running, so its status came with the event.
          expect(statusReads).toBe(1);
          expect(timerReads).toBeGreaterThanOrEqual(2);
        },
        ({ commands }) => {
          if (!watching) return;
          const formats = commands
            .filter(([name]) => name === "display-message")
            .map((command) => command.at(-1) ?? "");
          // The timer's read leaves out the status of a pane that is dead.
          if (formats.some((format) => format.includes("#{?pane_dead,,#{pane_dead_status}}"))) {
            timerReads += 1;
          } else if (formats.some((format) => format.includes("#{pane_dead_status}"))) {
            statusReads += 1;
            armed.resolve();
          }
          if (statusReads + timerReads >= 3) waited.resolve();
        },
      );
    },
    40_000,
  );

  for (const remain of ["on", "off"] as const) {
    testWait(
      `an exit wait reports an exit while a child writes on, with remain-on-exit ${remain}`,
      async () => {
        let lastRead = 0;
        await withServer(
          async (server) => {
            await server.setGlobalOption("window", "remain-on-exit", remain);
            // tmux fires no event until the child, which ends by itself, lets the terminal go. It
            // closes the terminal at the exit if it finds nothing unread there, so try again then.
            const command = "timeout -s KILL 30 yes bg & sleep 1; exit 4";
            let open = false;
            for (let tries = 0; !open && tries < 10; tries += 1) {
              // eslint-disable-next-line no-await-in-loop -- only until the terminal stays open.
              const pane = await paneRunning(server, `writer-${String(tries)}`, command);
              // eslint-disable-next-line no-await-in-loop -- as above.
              expect(await pane.waitForExit({ timeoutMs: deadlineMs(10_000) })).toEqual({
                exitCode: 4,
                signalCode: null,
              });
              const shown = ["-p", "-t", pane.id, "#{pane_dead}|#{pane_dead_status}"];
              const isOpen = async (): Promise<boolean> =>
                (await server.cmd("display-message", shown))[0] === "0|4";
              // eslint-disable-next-line no-await-in-loop -- as above.
              if (await isOpen()) {
                // eslint-disable-next-line no-await-in-loop -- as above.
                await pane.waitForExit({ timeoutMs: deadlineMs(10_000) });
                const since = performance.now() - lastRead;
                // eslint-disable-next-line no-await-in-loop -- as above.
                open = await isOpen();
                // What the program wrote last gets its time to reach tmux, though the exit shows.
                if (open) expect(since).toBeGreaterThan(SETTLE_MS - 20);
              }
              // eslint-disable-next-line no-await-in-loop -- as above.
              await pane.kill().catch(() => undefined);
            }
            expect(open).toBe(true);
          },
          ({ commands }) => {
            if (commands.some(readsStatus)) lastRead = performance.now();
          },
        );
      },
      90_000,
    );
  }

  testWait(
    "an exit wait whose waiters ended early reads the pane's status until it has one",
    async () => {
      await withServer(async (_owner, fixture) => {
        const native = new NodeSpawnTransport();
        const waiters = new Set<AbortController>();
        let statusReads = 0;
        let armed = Promise.withResolvers<void>();
        const server = new Server({
          engine: {
            async execute(request) {
              const status = request.commands.some(
                (command) =>
                  command[0] === "display-message" &&
                  command.at(-1)?.includes("#{pane_dead_status}") === true,
              );
              if (status) statusReads += 1;
              const waiter = request.commands.some(
                (command) => command[0] === "wait-for" && command.includes("-E"),
              );
              // Once the first read has its answer, only a later one can see the exit.
              if (!waiter)
                return native.execute(request).finally(status ? armed.resolve : undefined);
              // Each waiter's tmux client can be ended from here, as a lost connection ends it.
              const cut = new AbortController();
              const forward = (): void => cut.abort(request.signal?.reason);
              request.signal?.addEventListener("abort", forward, { once: true });
              waiters.add(cut);
              try {
                return await native.execute({ ...request, signal: cut.signal });
              } finally {
                request.signal?.removeEventListener("abort", forward);
                waiters.delete(cut);
              }
            },
          },
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
        });
        await server.setGlobalOption("window", "remain-on-exit", "on");
        const pane = await paneRunning(server, "cut", "read -r go; exit 7");
        const waiting = pane.waitForExit({ timeoutMs: deadlineMs(10_000) });
        await armed.promise;
        expect(waiters.size).toBe(3);
        for (const cut of waiters) cut.abort(new Error("the waiter's client ended"));
        // No event can answer now, so the status has to come from a read.
        await server.cmd("send-keys", ["-t", pane.id, "Enter"]);
        expect(await waiting).toEqual({ exitCode: 7, signalCode: null });
        expect(statusReads).toBeGreaterThanOrEqual(2);

        // Nor can one tell of a respawn, which a read finds by the process number.
        const other = await paneRunning(server, "cut-again", "sleep 30");
        statusReads = 0;
        armed = Promise.withResolvers<void>();
        const replaced = other.waitForExit({ timeoutMs: deadlineMs(10_000) });
        replaced.catch(() => undefined);
        await armed.promise;
        for (const cut of waiters) cut.abort(new Error("the waiter's client ended"));
        await server.cmd("respawn-pane", ["-k", "-t", other.id, "sleep 30"]);
        await rejects(replaced, /was respawned and no longer holds the program/u);
      });
    },
    40_000,
  );

  testWait(
    "an exit wait still reports a program that exited at once",
    async () => {
      await withServer(async (server) => {
        await server.setGlobalOption("window", "remain-on-exit", "on");
        const pane = await paneRunning(server, "instant", "exit 3");
        expect(await pane.waitForExit({ timeoutMs: deadlineMs(10_000) })).toEqual({
          exitCode: 3,
          signalCode: null,
        });
      });
    },
    40_000,
  );

  testWait(
    "a pane that closes reports the status it took with it",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "closing", "sleep 1; exit 7");
        expect(await pane.waitForExit({ timeoutMs: 10_000 })).toEqual({
          exitCode: 7,
          signalCode: null,
        });
      });
    },
    40_000,
  );

  testWait(
    "a kept pane reports its signal, and one already dead answers at once",
    async () => {
      await withServer(async (server) => {
        await server.setGlobalOption("window", "remain-on-exit", "on");
        const pane = await paneRunning(server, "kept", "sleep 0.5; kill -TERM $$");
        expect(await pane.waitForExit({ timeoutMs: 10_000 })).toEqual({
          exitCode: null,
          signalCode: "SIGTERM",
        });
        const started = performance.now();
        expect(await pane.waitForExit({ timeoutMs: 10_000 })).toEqual({
          exitCode: null,
          signalCode: "SIGTERM",
        });
        expect(performance.now() - started).toBeLessThan(1000);
        // A dead pane will finish no command, so a command wait on it rejects.
        await rejects(pane.waitForCommand({ timeoutMs: 10_000 }), LibTmuxError);
      });
    },
    40_000,
  );

  for (const [respawn, args] of [
    ["another program that ends at once", ["exit 42"]],
    ["another program that runs on", ["sleep 30"]],
    ["no program", ["-E"]],
  ] as const) {
    testWait(
      `an exit wait on a pane that is given ${respawn} rejects`,
      async () => {
        const armed = Promise.withResolvers<void>();
        await withServer(
          async (server) => {
            await server.setGlobalOption("window", "remain-on-exit", "on");
            const pane = await paneRunning(server, "respawned", "sleep 30");
            const waiting = pane
              .waitForExit({ timeoutMs: deadlineMs(20_000) })
              .catch((error: unknown) => error);
            await armed.promise;
            await server.cmd("respawn-pane", ["-k", "-t", pane.id, ...args]);
            const error = await waiting;
            expect(error).toBeInstanceOf(ObjectNotFoundError);
            // From 3.8a on a read can find the pane empty before the event comes.
            expect(String(error)).toMatch(/: the pane was (?:respawned|emptied) and /u);
          },
          ({ commands }) => {
            if (commands.some(readsStatus)) armed.resolve();
          },
        );
      },
      40_000,
    );
  }

  testWait(
    "an exit wait keeps the exit of a program whose pane a hook empties at its end",
    async () => {
      const armed = Promise.withResolvers<void>();
      await withServer(
        async (server) => {
          await server.setGlobalOption("window", "remain-on-exit", "on");
          const pane = await paneRunning(server, "emptied", "read -r go; exit 3");
          await server.cmd("set-hook", ["-p", "-t", pane.id, "pane-died", "respawn-pane -k -E"]);
          const waiting = pane.waitForExit({ timeoutMs: deadlineMs(20_000) });
          await armed.promise;
          await server.cmd("send-keys", ["-t", pane.id, "Enter"]);
          expect(await waiting).toEqual({ exitCode: 3, signalCode: null });
        },
        ({ commands }) => {
          if (commands.some(readsStatus)) armed.resolve();
        },
      );
    },
    40_000,
  );

  testWait(
    "a pane killed from outside, which fires no event, is reported missing",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "killed", "sleep 30");
        const text = await paneRunning(server, "watched", "sleep 30");
        const waiting = pane.waitForExit({ timeoutMs: 20_000 }).catch((error: unknown) => error);
        const reading = text
          .waitForText("never", { timeoutMs: 20_000 })
          .catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await server.cmd("kill-pane", ["-t", pane.id]);
        await server.cmd("kill-pane", ["-t", text.id]);
        // Each wait names the pane in its message.
        const gone = (target: Pane): ObjectNotFoundError =>
          new ObjectNotFoundError({ message: `${target.id}: the pane is gone` });
        for (const [target, error] of [
          [pane, await waiting],
          [text, await reading],
          [text, await text.waitForText("never").catch((error: unknown) => error)],
          [pane, await pane.waitForExit().catch((error: unknown) => error)],
          [pane, await pane.waitForCommand().catch((error: unknown) => error)],
        ] as const) {
          expect(error).toBeInstanceOf(ObjectNotFoundError);
          expect(error).toMatchObject({ message: gone(target).message });
        }
      });
    },
    40_000,
  );

  testWait(
    "a wait running when its daemon is replaced refuses the pane that took its id",
    async () => {
      const armed = Promise.withResolvers<void>();
      await withServer(
        async (server, fixture) => {
          const pane = (await server.snapshot()).panes.one();
          const outcome = (wait: Promise<unknown>): Promise<unknown> =>
            wait.catch((error: unknown) =>
              error instanceof TmuxServerRestartedError
                ? "restarted"
                : error instanceof ObjectNotFoundError
                  ? "gone"
                  : error,
            );
          const exiting = outcome(pane.waitForExit({ timeoutMs: deadlineMs(20_000) }));
          const finishing = outcome(pane.waitForCommand({ timeoutMs: deadlineMs(20_000) }));
          await armed.promise;
          await fixture.replace("wait-replacement");
          await server.setGlobalOption("window", "remain-on-exit", "on");
          const replacement = (await server.snapshot()).panes.one();
          expect(replacement.id).toBe(pane.id);
          await server.cmd("respawn-pane", ["-k", "-t", replacement.id, "exit 9"]);
          expect(await replacement.waitForExit({ timeoutMs: deadlineMs(10_000) })).toEqual({
            exitCode: 9,
            signalCode: null,
          });
          // A read between the two daemons finds no pane, and one after them is refused.
          const refused: unknown[] = ["restarted", "gone"];
          expect(refused).toContain(await exiting);
          expect(refused).toContain(await finishing);
        },
        ({ commands }) => {
          const status = commands.some((command) =>
            command.at(-1)?.includes("#{pane_dead_status}"),
          );
          if (status) armed.resolve();
        },
      );
    },
    60_000,
  );

  testWait(
    "giving up leaves the program running",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "slow", "sleep 30");
        await rejects(pane.waitForExit({ timeoutMs: 300 }), WaitTimeoutError);
        const stop = new AbortController();
        setTimeout(() => stop.abort(new Error("enough")), 300);
        const aborted = await pane
          .waitForExit({ signal: stop.signal })
          .catch((error: unknown) => error);
        expect(aborted).toBeInstanceOf(TmuxTransportError);
        expect((aborted as TmuxTransportError).kind).toBe("cancelled");
        expect((await pane.refreshed()).format.pane_dead).toBe("0");
      });
    },
    40_000,
  );

  testMarked(
    "a marked shell reports a sent command's status, and a typed one's",
    async () => {
      await withServer(async (server) => {
        const pane = await markedShell(server);
        expect(await pane.waitForCommand({ send: "(exit 4)", timeoutMs: 10_000 })).toBe(4);
        const typed = pane.waitForCommand({ timeoutMs: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await pane.sendKeys("false");
        expect(await typed).toBe(1);
      });
    },
    40_000,
  );

  testWait(
    "a wait on its server's last pane reports the pane gone when the server goes with it",
    async () => {
      const directory = await makeTestDirectory("ltx-pane-wait-last-");
      const lone = new Server({ configFile: "/dev/null", socketPath: join(directory, "s") });
      try {
        const pane = await paneRunning(lone, "only", "sleep 60");
        const gone = { message: `${pane.id}: the pane is gone` };
        const waiting = pane
          .waitForText("never", { timeoutMs: 20_000 })
          .catch((error: unknown) => error);
        await new Promise((resolve) => setTimeout(resolve, 300));
        await lone.cmd("kill-pane", ["-t", pane.id]);
        expect(await waiting).toBeInstanceOf(ObjectNotFoundError);
        expect(await waiting).toMatchObject(gone);
        for (const later of [
          await pane.waitForText("never").catch((error: unknown) => error),
          await pane.waitForExit().catch((error: unknown) => error),
          await pane.waitForCommand().catch((error: unknown) => error),
        ]) {
          expect(later).toBeInstanceOf(ObjectNotFoundError);
          expect(later).toMatchObject(gone);
        }
      } finally {
        if (await lone.isAlive()) await lone.kill();
        await rm(directory, { force: true, recursive: true });
      }
    },
    40_000,
  );

  testWait(
    "a wait whose server dies during a read reports the pane gone",
    async () => {
      const directory = await makeTestDirectory("ltx-pane-wait-died-");
      const dieMidRead = async (kind: "Program.wait" | "waitForExit"): Promise<void> => {
        const lone = new Server({ configFile: "/dev/null", socketPath: join(directory, kind) });
        let paneId: string;
        let waiting: Promise<unknown>;
        if (kind === "waitForExit") {
          const pane = await paneRunning(lone, "only", "sleep 60");
          paneId = pane.id;
          waiting = pane.waitForExit({ timeoutMs: 20_000 }).catch((error: unknown) => error);
        } else {
          const program = await lone.spawn(["sleep", "60"], { orphanAfterMs: null });
          paneId = program.pane.id;
          waiting = program.wait({ timeoutMs: 20_000 }).catch((error: unknown) => error);
        }
        const [pid] = await lone.cmd("display-message", ["-p", "#{pid}"]);
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Stopped, the server leaves the wait's next read connected and waiting.
        process.kill(Number(pid), "SIGSTOP");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        process.kill(Number(pid), "SIGKILL");
        const error = await waiting;
        expect(error).toBeInstanceOf(ObjectNotFoundError);
        expect(error).toMatchObject({ message: `${paneId}: the pane is gone` });
      };
      try {
        await dieMidRead("waitForExit");
        await dieMidRead("Program.wait");
      } finally {
        await rm(directory, { force: true, recursive: true });
      }
    },
    40_000,
  );

  testWait(
    "a command wait on a pane killed from outside is reported missing",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "unmarked", "sleep 30");
        const waiting = pane.waitForCommand({ timeoutMs: 20_000 });
        await new Promise((resolve) => setTimeout(resolve, 300));
        await server.cmd("kill-pane", ["-t", pane.id]);
        await rejects(waiting, ObjectNotFoundError);
      });
    },
    40_000,
  );
  testWait(
    "a text wait wakes on the pane's output, well before its once-a-second read",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "text", "sleep 0.4; echo 'first ready'; sleep 30");
        const started = performance.now();
        expect(await pane.waitForText("ready", { timeoutMs: 10_000 })).toBe("first ready");
        // The output came at 0.4 s; a read woken by it lands long before the 1 s read would.
        expect(performance.now() - started).toBeLessThan(900);
        expect(await pane.waitForText(/^first/u)).toBe("first ready");
        // Each later line wakes another read.
        await server.cmd("send-keys", ["-t", pane.id, "-l", "x"]);
        const counting = await paneRunning(
          server,
          "counting",
          "for n in 1 2 3 4 5 6 7 8; do echo line$n; sleep 0.1; done; sleep 30",
        );
        expect(await counting.waitForText("line8", { timeoutMs: 10_000 })).toBe("line8");
        // A line wider than the pane wraps on screen and still matches, and returns, whole.
        const wide = `${"a".repeat(30)}${"b".repeat(30)}tail`;
        const narrow = await server.newSession({
          name: "narrow",
          shellCommand: `printf '%s\\n' ${wide}; sleep 30`,
          width: 20,
        });
        const wrapped = narrow.activePane;
        if (wrapped === undefined) throw new Error("a new session has a pane");
        expect(await wrapped.waitForText(/a+b+tail/u, { timeoutMs: 10_000 })).toBe(wide);
      });
    },
    40_000,
  );

  test.concurrent("finds visible, future and wrapped text on supported tmux releases", async () => {
    await withServer(async (server) => {
      const wide = `${"a".repeat(30)}${"b".repeat(30)}tail`;
      const session = await server.newSession({
        name: "text-across-releases",
        shellCommand: "cat",
        width: 20,
      });
      const pane = session.panes.one();

      await pane.sendKeys(wide, { literal: true });
      expect(await pane.waitForText(/a+b+tail/u, { timeoutMs: 5_000 })).toBe(wide);
      expect(await pane.waitForText(wide, { timeoutMs: 5_000 })).toBe(wide);
      const pending = pane.waitForText("fresh", { timeoutMs: 5_000 });
      await pane.sendKeys("fresh", { literal: true });
      expect(await pending).toBe("fresh");
    });
  }, 40_000);

  test("honours the deadline and cancellation during a delayed text capture", async () => {
    await withDelayedTextPane("capture-pane", async (pane, trace) => {
      const started = performance.now();
      await rejects(pane.waitForText("absent", { timeoutMs: 2_000 }), WaitTimeoutError);
      expect(performance.now() - started).toBeLessThan(3_000);
      expect((await readFile(trace, "utf8")).match(/capture-pane/gu)).toHaveLength(1);
      await unlink(trace);

      const controller = new AbortController();
      const reason = new Error("caller stopped the capture");
      const pending = pane
        .waitForText("already visible", { signal: controller.signal, timeoutMs: 10_000 })
        .catch((error: unknown) => error);
      try {
        await waitForMarker(trace, (line) => line.endsWith("\n"), deadlineMs(3_000));
        const cancelledAt = performance.now();
        controller.abort(reason);
        expect(await pending).toMatchObject({ cause: reason, kind: "cancelled" });
        expect(performance.now() - cancelledAt).toBeLessThan(1_000);
      } finally {
        controller.abort(reason);
        await pending;
      }
      expect((await readFile(trace, "utf8")).match(/capture-pane/gu)).toHaveLength(1);
    });
  }, 40_000);

  testWait(
    "honours the text deadline while arming the tmux event",
    async () => {
      let cancelledAt = Infinity;
      let reason: unknown;
      await withDelayedTextPane(
        "wait-for.*-E.*pane-activity",
        async (pane, trace) => {
          const started = performance.now();
          const timeout = await pane
            .waitForText("already visible", { timeoutMs: 2_000 })
            .catch((error: unknown) => error);
          expect(timeout).toBeInstanceOf(WaitTimeoutError);
          expect(reason).toBe(timeout);
          expect(cancelledAt - started).toBeLessThan(3_000);
          expect(await readFile(trace, "utf8")).toContain("pane-activity");
        },
        ({ commands, error }) => {
          // The channel cleanup runs after the event client stops.
          if (
            error instanceof TmuxTransportError &&
            error.kind === "cancelled" &&
            commands.some((args) => args.includes("pane-activity"))
          ) {
            reason = error.cause;
            cancelledAt = performance.now();
          }
        },
      );
    },
    40_000,
  );

  test.concurrent("a text wait gives up, is cancelled, and stops at a dead pane", async () => {
    await withServer(async (server) => {
      const pane = await paneRunning(server, "quiet", "sleep 30");
      await rejects(pane.waitForText("never", { timeoutMs: 300 }), WaitTimeoutError);
      const cancelled = await pane
        .waitForText("never", { signal: AbortSignal.timeout(300) })
        .catch((error: unknown) => error);
      expect(cancelled).toBeInstanceOf(TmuxTransportError);
      expect(cancelled).toMatchObject({ delivery: "replied", kind: "cancelled" });
      await pane.kill();
      await rejects(pane.waitForText("never", { timeoutMs: 2_000 }), ObjectNotFoundError);
      const dying = await server.newSession({ name: "dying", shellCommand: "sleep 0.3" });
      await server.cmd("set-option", ["-w", "-t", "=dying:", "remain-on-exit", "on"]);
      const dead = dying.activePane;
      if (dead === undefined) throw new Error("a new session has a pane");
      await rejects(dead.waitForText("never", { timeoutMs: 10_000 }), LibTmuxError);
      // No waiter outlives the waits that armed it.
      const socket = server.socketPath ?? "";
      expect(socket).not.toBe("");
      const waiters = spawnSync("ps", ["-eo", "args="])
        .stdout.toString()
        .split("\n")
        .filter((args) => args.includes(socket) && args.includes("pane-activity"));
      expect(waiters).toEqual([]);
    });
  }, 40_000);
});

describe("native events", () => {
  testWait(
    "cancelling after event registration leaves no pending signal",
    async () => {
      const directory = await makeTestDirectory("ltx-register-");
      try {
        await withServer(async (server, fixture) => {
          // Delay the plain wait. Let the registration and cleanup lists reach tmux.
          const receipt = /^(?!.*wait-for.*wait-for).*wait-for[' ]+\w/u;
          const tmuxBin = await writeTmuxProxy(join(directory, "tmux"), {
            rules: [{ when: receipt.source, sleepSeconds: 15 }],
            tmux: fixture.tmuxExecutable,
          });
          const timeouts: unknown[] = [];
          let channel: string | undefined;
          const slow = new Server({
            environment: fixture.controllerEnvironment,
            socketPath: fixture.socketPath,
            tmuxBin,
            onInvocation: ({ commands, error }) => {
              if (error instanceof TmuxTransportError && error.kind === "timeout")
                timeouts.push(error);
              channel ??= commands.find(
                ([name, flag]) => name === "wait-for" && flag === "-S",
              )?.[2];
            },
          });
          const controller = new AbortController();
          const pending = slow
            .armEvent("@pending", { signal: controller.signal })
            .catch((error: unknown) => error);
          try {
            const signal = AbortSignal.timeout(10_000);
            for await (const _ of ticks(15, undefined, { signal })) {
              if ((await server.cmd("wait-for", ["-E", "-l", "@pending"])).length === 1) break;
            }
          } finally {
            controller.abort(new Error("registration cancelled"));
            await pending;
          }
          expect(await pending).toMatchObject({
            cause: controller.signal.reason,
            kind: "cancelled",
          });
          expect(await server.cmd("wait-for", ["-E", "-l", "@pending"])).toEqual([]);
          expect(timeouts).toEqual([]);
          if (channel === undefined) throw new Error("registration never signalled");
          await rejects(server.cmd("wait-for", [channel], { timeoutMs: 250 }), { kind: "timeout" });
        });
      } finally {
        await rm(directory, { recursive: true });
      }
    },
    40_000,
  );
  testWait(
    "arms before an immediate event and keeps only admitted fields",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "selected", "sleep 30");
        const wrong = await paneRunning(server, "rejected", "sleep 30");
        await using wait = await server.armEvent("@run-ready", {
          filter: `#{==:#{pane},${pane.id}}`,
          payload: "fields",
          timeoutMs: 5000,
        });
        await server.fireEvent("@run-ready", { target: wrong.id });
        await server.fireEvent("@run-ready", { target: wrong.id });
        await server.fireEvent("@run-ready", { target: pane.id });
        const event = await wait.result;
        expect(event.name).toBe("@run-ready");
        expect(event.fields?.get("pane")).toBe(pane.id);
        expect(event.fields?.get("session")).toBe(pane.session?.id);
        expect(event.lines.filter((line) => line === `pane=${wrong.id}`)).toHaveLength(2);
      });
    },
    40_000,
  );
  test("binds the event and monitor floors to the daemon", async () => {
    await withServer(async (server) => {
      if (await server.versionAtLeast("3.8")) return;
      await expect(server.armEvent("@too-old")).rejects.toBeInstanceOf(VersionTooLowError);
      await expect(server.fireEvent("@too-old")).rejects.toBeInstanceOf(VersionTooLowError);
      await expect(server.showFormatMonitors()).rejects.toBeInstanceOf(VersionTooLowError);
      await expect(
        server.createFormatMonitor({
          format: "#{session_name}",
          target: "session",
        }),
      ).rejects.toBeInstanceOf(VersionTooLowError);
    });
  }, 40_000);

  testWait(
    "cancels before registration and removes a blocked client",
    async () => {
      await withServer(async (server) => {
        const early = new AbortController();
        const earlyReason = new Error("consumer stopped during registration");
        const pending = server.armEvent("@before-registration", { signal: early.signal });
        early.abort(earlyReason);
        await rejects(pending, { kind: "cancelled", cause: earlyReason });

        const controller = new AbortController();
        await using wait = await server.armEvent("@cancelled", { signal: controller.signal });
        expect(await server.cmd("wait-for", ["-E", "-l", "@cancelled"])).toHaveLength(1);
        const reason = new Error("consumer stopped waiting");
        controller.abort(reason);
        await rejects(wait.result, { kind: "cancelled", cause: reason });
        await wait.close();
        expect(await server.cmd("wait-for", ["-E", "-l", "@cancelled"])).toEqual([]);
      });
    },
    40_000,
  );

  testWait(
    "a native wake without an event cannot fabricate delivery",
    async () => {
      await withServer(async (server) => {
        await using wait = await server.armEvent("@forced-wake", { timeoutMs: 5000 });
        const [client] = await server.cmd("wait-for", ["-E", "-l", "@forced-wake"]);
        if (client === undefined) throw new Error("the native waiter did not register");
        await server.cmd("wait-for", ["-E", "-w", client, "@forced-wake"]);
        await rejects(wait.result, /before an event arrived/u);
      });
    },
    40_000,
  );

  testWait(
    "a daemon shutdown cannot make a rejected event look matched",
    async () => {
      await withServer(async (server) => {
        await using wait = await server.armEvent("@rejected", { filter: "0", timeoutMs: 5000 });
        await server.fireEvent("@rejected");
        expect(await server.cmd("wait-for", ["-E", "-l", "@rejected"])).toHaveLength(1);
        await server.kill();
        await rejects(wait.result, /before a matching event arrived/u);
      });
    },
    40_000,
  );

  testWait(
    "returns a matching session-closed event from the daemon's final session",
    async () => {
      await withServer(async (server) => {
        const session = (await server.snapshot()).sessions.one();
        await using wait = await server.armEvent("session-closed", {
          filter: "1",
          payload: "fields",
          timeoutMs: 5000,
        });
        await session.kill();
        expect((await wait.result).fields?.get("session")).toBe(session.id);
      });
    },
    40_000,
  );

  testWait(
    "reports a removed event target and leaves the wait cancellable",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "removed", "sleep 30");
        await using wait = await server.armEvent("@removed", { timeoutMs: 5000 });
        await pane.kill();
        await rejects(server.fireEvent("@removed", { target: pane.id }), ObjectNotFoundError);
        await wait.close();
        await rejects(wait.result, { kind: "cancelled" });
      });
    },
    40_000,
  );

  testWait(
    "gives a multiline event its native transcript",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "multiline", "cat");
        await using wait = await server.armEvent("after-send-keys", { timeoutMs: 5000 });
        await pane.sendKeys("line\nvalue=looks-like-field", { literal: true, enter: false });
        const received = await wait.result;
        expect(received.fields).toBeUndefined();
        expect(received.lines).toContain("event=after-send-keys");
        expect(received.lines).toContain("value=looks-like-field");
      });
    },
    40_000,
  );
});

describe("format monitors", () => {
  testWait(
    "samples changes with exact multiline values and protects borrowed state",
    async () => {
      await withServer(async (server) => {
        const pane = await paneRunning(server, "monitored", "sleep 30");
        const at = { scope: "pane", target: pane.id } as const;
        await pane.setOption("@phase", "0");
        const format = "#{@phase}";
        await using monitor = await server.createFormatMonitor({
          at,
          format,
          target: { pane: pane.id },
          when: "true",
        });
        expect(await server.showFormatMonitors()).toHaveLength(0);
        expect(await server.showFormatMonitors(at)).toMatchObject([
          { name: monitor.name, format, target: { pane: pane.id }, when: "true", fireCount: 0 },
        ]);
        await using other = await server.createFormatMonitor({
          at,
          format,
          target: { pane: pane.id },
        });
        await using wait = await monitor.arm({ timeoutMs: 8000 });
        await new Promise((resolve) => setTimeout(resolve, 1100));
        expect(
          (await server.showFormatMonitors(at)).find(({ name }) => name === monitor.name)
            ?.fireCount,
        ).toBe(0);
        await pane.setOption("@phase", "");
        await new Promise((resolve) => setTimeout(resolve, 1100));
        expect(
          (await server.showFormatMonitors(at)).find(({ name }) => name === monitor.name)
            ?.fireCount,
        ).toBe(0);
        const value = "hello\nvalue=forged\nevent=@looks-real\t~0A";
        await pane.setOption("@phase", value);
        expect(await wait.result).toMatchObject({ last: "", value, pane: pane.id });
        const cancelled = new AbortController();
        const reason = new Error("consumer stopped sampling");
        await using pending = await monitor.arm({ signal: cancelled.signal });
        cancelled.abort(reason);
        await rejects(pending.result, { kind: "cancelled", cause: reason });
        await monitor.replace({ format: "new }:#{@phase}", target: { pane: pane.id } });
        expect(
          (await server.showFormatMonitors(at)).find(({ name }) => name === monitor.name),
        ).toMatchObject({
          format: "new }:#{@phase}",
          when: "change",
          fireCount: 0,
        });
        await pane.setHook(monitor.name, "display-message borrowed");
        await monitor.close();
        expect((await server.showFormatMonitors(at)).map(({ name }) => name)).toEqual([other.name]);
        expect((await pane.showHooks()).get(monitor.name)).toEqual(["display-message borrowed"]);
      });
    },
    40_000,
  );
});
