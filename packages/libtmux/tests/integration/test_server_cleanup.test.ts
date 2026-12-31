import { describe, expect, spyOn, test } from "bun:test";
import fileOperations, {
  access,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import {
  prepareRunRoot,
  readFixtureRecord,
  readProcessIdentity,
  reapOwnedRunRoot,
  resolveControllerIdentity,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { waitForPathAbsent, waitForProcessExit } from "../support/converge.js";
import { writeProbe, writeTmuxProxy } from "../support/fake_tmux.js";
import {
  createIsolatedRunRoot,
  removeIsolatedRunRoot,
  waitForOwnReservations,
  withTemporaryRunRoot,
} from "../support/run_root_harness.js";
import { reapRedLaunch } from "../support/tmux_cleanup.js";

// A Bun spy on a module namespace reaches named imports at once, and since 1.5.0
// a sync undoes it. A Node spy is on the default export and needs the sync.
const publishSpy = process.versions.bun ? (): void => {} : syncBuiltinESMExports;

async function writeExitStatusWrapper(parent: string, status: number): Promise<string> {
  return writeProbe(join(parent, `tmux-exit-${String(status)}`), { exit: status });
}
async function writeLoggingTmuxWrapper(parent: string, callLog: string): Promise<string> {
  const tmux = (await resolveControllerIdentity("tmux")).executablePath;
  return writeTmuxProxy(join(parent, "tmux-call-log"), { log: callLog, tmux });
}
describe("TestServer cleanup", () => {
  for (const fault of [
    "after-launch",
    "identity-record-write",
    "after-identity-record",
    "before-readiness",
  ] as const) {
    test(`cleans socket, record, reservation, and daemon after ${fault} failure`, async () => {
      await withTemporaryRunRoot(`fault-${fault}`, async (runRoot) => {
        let unexpected: TestServer | undefined;
        try {
          unexpected = await TestServer.create({ runRoot, faultInjection: fault } as never);
        } catch (error) {
          expect(String(error)).toContain(`injected ${fault} failure`);
        }
        if (unexpected !== undefined) {
          await unexpected.dispose();
          throw new Error(`expected injected ${fault} failure`);
        }
        await waitForOwnReservations(runRoot);
      });
    });
  }

  test("preserves a body failure when fixture cleanup also reports a leak", async () => {
    const parent = await makeTestDirectory("ltx4-create-cleanup-primary-");
    const runRoot = join(parent, "root");
    await prepareRunRoot(runRoot);
    const primary = new Error("body failed before cleanup");
    let unexpected: string | undefined;
    try {
      let received: unknown;
      try {
        await TestServer.run({ runRoot }, async (server) => {
          unexpected = join(server.reservationPath, "unexpected");
          await writeFile(unexpected, "keep", { mode: 0o600 });
          throw primary;
        });
      } catch (error) {
        received = error;
      }
      expect(received).toBe(primary);
      expect(String((primary as Error & { cleanupError: unknown }).cleanupError)).toContain(
        "unexpected",
      );
    } finally {
      if (unexpected !== undefined) await unlink(unexpected).catch(() => undefined);
      await reapOwnedRunRoot(runRoot).catch(() => undefined);
      await rm(parent, { force: true, recursive: true });
    }
  });

  test("survives repeated immediate socket unlink cleanup after observed readiness", async () => {
    await withTemporaryRunRoot("unlink-stress", async (runRoot) => {
      for (let iteration = 0; iteration < 20; iteration += 1) {
        // eslint-disable-next-line no-await-in-loop -- each fixture lifecycle is the stress subject.
        const server = await TestServer.create({ runRoot });
        // eslint-disable-next-line no-await-in-loop -- unlink is deliberately immediate after create resolves.
        await rm(server.socketPath);
        // eslint-disable-next-line no-await-in-loop -- exact cleanup must settle before the next lifecycle.
        await server.dispose();
        // eslint-disable-next-line no-await-in-loop -- every iteration proves its reservation is gone.
        await expect(access(server.reservationPath)).rejects.toMatchObject({ code: "ENOENT" });
      }
      await waitForOwnReservations(runRoot);
    });
  }, 30_000);

  test("publishes replacement authority before returning the successor", async () => {
    await withTemporaryRunRoot("replacement", async (runRoot) => {
      const server = await TestServer.create({ runRoot, sessionName: "predecessor" });
      const predecessor = server.daemonIdentity;
      try {
        await server.replace("successor");
        expect(server.daemonIdentity).not.toEqual(predecessor);
        expect(server.sessionName).toBe("successor");
        expect((await server.executeText(["display-message", "-p", "#S"])).stdout).toEqual([
          "successor",
        ]);
        const record = await readFixtureRecord(server.reservationPath);
        expect(record.phase).toBe("running");
        if (record.phase !== "running") throw new Error("replacement was not promoted");
        expect(record.daemon).toEqual(server.daemonIdentity);
      } finally {
        await server.dispose();
      }
      await waitForProcessExit(server.daemonIdentity.pid);
    });
  });

  test("serializes disposal behind an active replacement launch", async () => {
    await withTemporaryRunRoot("replacement-dispose", async (runRoot) => {
      let bootstrapRequests = 0;
      let disposal: Promise<void> | undefined;
      const server: TestServer = await TestServer.create({
        requestObserver: (request) => {
          if (request.purpose !== "bootstrap") return;
          bootstrapRequests += 1;
          if (bootstrapRequests === 2) disposal = server.dispose();
        },
        runRoot,
        sessionName: "predecessor",
      });
      try {
        await server.replace("successor");
        if (disposal === undefined) throw new Error("replacement launch did not request disposal");
        const successorPid = server.daemonIdentity.pid;
        await disposal;
        await waitForProcessExit(successorPid);
        await expect(access(server.reservationPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await server.dispose().catch(() => undefined);
      }
    });
  });

  test("uses the authenticated daemon executable for the cleanup PID guard", async () => {
    const parent = await makeTestDirectory("ltx4-cleanup-executable-");
    const runRoot = join(parent, "root");
    const callLog = join(parent, "tmux-calls.log");
    await prepareRunRoot(runRoot);
    const wrapper = await writeLoggingTmuxWrapper(parent, callLog);
    let server: TestServer | undefined;
    try {
      server = await TestServer.create({ launchExecutable: wrapper, runRoot });
      const startupCalls = await readFile(callLog, "utf8");
      expect(startupCalls).toContain("new-session");

      await server.dispose();
      server = undefined;

      expect(await readFile(callLog, "utf8")).toBe(startupCalls);
    } finally {
      await server?.dispose().catch(() => undefined);
      await reapOwnedRunRoot(runRoot).catch(() => undefined);
      await rm(parent, { force: true, recursive: true });
    }
  });

  for (const mutation of ["add-unexpected", "replace-socket"] as const) {
    test(`preserves cleanup evidence after ${mutation}`, async () => {
      const parent = await makeTestDirectory("ltx4-cleanup-mutation-");
      const runRoot = join(parent, "root");
      const recoverySocket = join(parent, "recovery.sock");
      await prepareRunRoot(runRoot);
      const server = await TestServer.create({ runRoot });
      try {
        if (mutation === "add-unexpected") {
          await writeFile(join(server.reservationPath, "unexpected"), "keep", { mode: 0o600 });
        } else {
          await rename(server.socketPath, recoverySocket);
          await writeFile(server.socketPath, "replacement", { mode: 0o600 });
        }
        await expect(server.dispose()).rejects.toThrow();
        expect((await stat(server.recordPath)).isFile()).toBe(true);
        if (mutation === "add-unexpected") {
          expect(await readFile(join(server.reservationPath, "unexpected"), "utf8")).toBe("keep");
          expect((await stat(server.socketPath)).isSocket()).toBe(true);
        } else {
          expect((await stat(server.socketPath)).isFile()).toBe(true);
          expect(await readFile(server.socketPath, "utf8")).toBe("replacement");
        }
      } finally {
        await unlink(join(server.reservationPath, "unexpected")).catch(() => undefined);
        const socket = await stat(server.socketPath).catch(() => undefined);
        if (socket?.isFile() === true) await unlink(server.socketPath);
        if ((await stat(recoverySocket).catch(() => undefined))?.isSocket() === true) {
          await rename(recoverySocket, server.socketPath);
        }
        await reapOwnedRunRoot(runRoot).catch(() => undefined);
        await rm(parent, { force: true, recursive: true });
      }
    });
  }

  test.each([
    ["releases the fixture if tmux exits during identity confirmation", "comm", 2, "missing", true],
    ["releases the fixture if tmux exits before revalidation", "environ", 1, "captured", true],
    [
      "releases the fixture when the last session closes before the probe",
      "environ",
      2,
      "captured",
      true,
    ],
    ["releases the fixture if its socket vanishes at exit", "environ", 2, "removed", true],
    [
      "releases the fixture if tmux exits during launch authentication",
      "environ",
      1,
      "missing",
      true,
    ],
    [
      "releases the fixture if tmux exits during socket authentication",
      "environ",
      2,
      "missing",
      true,
    ],
    [
      "retains the fixture if launch evidence is missing while tmux is live",
      "environ",
      1,
      "missing",
      false,
    ],
    ["releases an exited fixture with an empty command line", "cmdline", 1, "empty", true],
    ["releases an exited fixture with an empty environment", "environ", 2, "empty", true],
    ["retains a live fixture with an empty command line", "cmdline", 1, "empty", false],
    ["rejects a truncated command line after the fixture exits", "cmdline", 1, "truncated", true],
  ] as const)(
    "%s",
    async (_description, entry, failingRead, result, exits) => {
      const { parent, root } = await createIsolatedRunRoot("proc-exit");
      try {
        const server = await TestServer.create({ runRoot: root });
        const pid = server.daemonIdentity.pid;
        const evidence = `/proc/${String(pid)}/${entry}`;
        const before = await readProcessIdentity(pid);
        expect(before).toBeDefined();
        const record = await readFile(server.recordPath, "utf8");
        const read = readFile;
        const files = process.versions.bun ? await import("node:fs/promises") : fileOperations;
        let reads = 0;
        let missing = false;
        const observeRead = async (...args: Parameters<typeof readFile>) => {
          if (args[0] !== evidence || ++reads !== failingRead) return read(...args);
          if (result === "captured" || result === "removed") {
            const snapshot = await read(...args);
            const killed = await server.executeRaw(["kill-session", "-t", server.sessionId]);
            expect(killed.exitCode).toBe(0);
            await waitForPathAbsent(evidence);
            if (result === "removed") await unlink(server.socketPath);
            return snapshot;
          }
          if (exits) {
            await server.executeRaw(["kill-server"]);
            await waitForPathAbsent(evidence);
          }
          if (result === "empty") return Buffer.alloc(0);
          if (result === "truncated") return Buffer.from("tmux");
          if (!exits) {
            throw Object.assign(new Error("unavailable fixture environment"), { code: "ENOENT" });
          }
          try {
            return await read(...args);
          } catch (error) {
            missing = (error as NodeJS.ErrnoException).code === "ENOENT";
            throw error;
          }
        };
        // Forward every overload unchanged once the process transition is observed.
        const intercept = spyOn(files, "readFile").mockImplementation(
          observeRead as typeof readFile,
        );
        try {
          publishSpy();
          if (result === "truncated") {
            await expect(server.dispose()).rejects.toThrow(
              "daemon command line has invalid NUL framing",
            );
            expect(await readFile(server.recordPath, "utf8")).toBe(record);
          } else if (exits) {
            await server.dispose();
            if (result === "missing") expect(missing).toBe(true);
            await expect(access(server.reservationPath)).rejects.toMatchObject({ code: "ENOENT" });
          } else {
            const reason =
              result === "empty"
                ? "daemon command line is empty"
                : "unavailable fixture environment";
            await expect(server.dispose()).rejects.toThrow(reason);
            expect(await readProcessIdentity(pid)).toEqual(before);
            expect(await readFile(server.recordPath, "utf8")).toBe(record);
            expect((await stat(server.socketPath)).isSocket()).toBe(true);
          }
          expect(reads).toBeGreaterThanOrEqual(failingRead);
        } finally {
          intercept.mockRestore();
          publishSpy();
        }
      } finally {
        await removeIsolatedRunRoot(parent, root);
      }
    },
    30_000,
  );

  test("accepts authenticated socket disappearance after the daemon exits", async () => {
    const parent = await makeTestDirectory("ltx4-cleanup-socket-move-");
    const runRoot = join(parent, "root");
    const movedSocket = join(parent, "moved-socket");
    await prepareRunRoot(runRoot);
    const server = await TestServer.create({ runRoot });
    try {
      await reapRedLaunch(server.socketPath);
      await waitForProcessExit(server.daemonIdentity.pid);
      await rename(server.socketPath, movedSocket);
      await server.dispose();
      await expect(stat(server.recordPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(movedSocket)).isSocket()).toBe(true);
    } finally {
      await unlink(movedSocket).catch(() => undefined);
      await reapOwnedRunRoot(runRoot).catch(() => undefined);
      await rm(parent, { force: true, recursive: true });
    }
  });

  test("cleans a failed startup without a daemon, registry, socket, or reservation", async () => {
    await withTemporaryRunRoot("startup-failure", async (runRoot) => {
      await expect(
        TestServer.create({
          runRoot,
          launchExecutable: join(runRoot, "missing-tmux"),
        }),
      ).rejects.toThrow();

      await waitForOwnReservations(runRoot);
    });
  });

  for (const status of [1, 7]) {
    test(`preserves a pre-authority launch failure with status ${String(status)}`, async () => {
      const parent = await makeTestDirectory("ltx4-launch-status-");
      const runRoot = join(parent, "run");
      await prepareRunRoot(runRoot);
      const wrapper = await writeExitStatusWrapper(parent, status);
      try {
        let failure: unknown;
        try {
          await TestServer.create({ launchExecutable: wrapper, runRoot });
        } catch (error) {
          failure = error;
        }
        expect(String(failure)).toContain(`status ${String(status)}`);
        expect((failure as Error & { cleanupError?: unknown }).cleanupError).toBeDefined();
        const reservations = (await readdir(runRoot)).filter((entry) => entry !== ".owner.json");
        expect(reservations).toHaveLength(1);
        expect((await readFixtureRecord(join(runRoot, reservations[0]!))).phase).toBe("launching");
      } finally {
        await reapOwnedRunRoot(runRoot).catch(() => undefined);
        await rm(parent, { force: true, recursive: true });
      }
    });
  }

  test("cleans the fixture when its test body throws", async () => {
    await withTemporaryRunRoot("throwing-body", async (runRoot) => {
      const primary = new Error("primary test failure");
      await expect(
        TestServer.run({ runRoot }, async () => {
          throw primary;
        }),
      ).rejects.toBe(primary);

      await waitForOwnReservations(runRoot);
    });
  });

  test("rejects an overlong Unix socket path before attempting tmux spawn", async () => {
    const parent = await makeTestDirectory("ltx4-long-");
    const runRoot = join(parent, "x".repeat(120));
    await prepareRunRoot(runRoot);
    try {
      await expect(
        TestServer.create({
          runRoot,
          launchExecutable: join(runRoot, "also-missing"),
        }),
      ).rejects.toThrow("Unix socket path");
      expect(await readFile(join(runRoot, ".owner.json"), "utf8")).toContain("libtmux-test-run-v2");
      expect((await reapOwnedRunRoot(runRoot)).reservationsFound).toBe(0);
    } finally {
      await reapOwnedRunRoot(runRoot);
      await rm(parent, { force: true, recursive: true });
    }
  });

  test("measures the conservative socket limit in UTF-8 bytes before spawn", async () => {
    const parent = await makeTestDirectory("ltx4-byte-limit-");
    const runRoot = join(parent, "雪".repeat(40));
    await prepareRunRoot(runRoot);
    try {
      await expect(
        TestServer.create({
          runRoot,
          launchExecutable: join(runRoot, "missing-tmux"),
        }),
      ).rejects.toThrow("103 UTF-8 bytes");
      expect((await reapOwnedRunRoot(runRoot)).reservationsFound).toBe(0);
    } finally {
      await reapOwnedRunRoot(runRoot);
      await rm(parent, { force: true, recursive: true });
    }
  });
});
