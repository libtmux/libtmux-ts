import { describe, expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  OWNER_RECORD_NAME,
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { Server } from "../../src/server.js";
import { createIsolatedRunRoot } from "../support/run_root_harness.js";

function environmentWithoutLocale(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("LC_") && name !== "LANG" && name !== "LANGUAGE",
    ),
  );
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-locale-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({
          environment: environmentWithoutLocale(),
          runRoot,
          sessionName: "locale",
        });
        await runWithCleanup(
          () => body(fixture),
          () => fixture.dispose(),
        );
      },
      async () => {
        if (published === undefined) await reapOwnedRunRoot(runRoot);
        done = true;
      },
    );
  } finally {
    if (done) await rm(parent, { force: true, recursive: true });
  }
}

describe("capability probe", () => {
  /**
   * The probe runs before every other command, so whatever breaks it breaks
   * the library entirely. tmux sanitizes a literal tab out of
   * `display-message` output when the client's locale is not a UTF-8 one,
   * substituting `_` and running the fields together — and a stripped
   * environment is ordinary: a systemd unit, a container, cron, an MCP client
   * that curates what it passes on.
   */
  test("reads the daemon identity with no locale in the environment", async () => {
    await withServer(async (fixture) => {
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
      });

      await server.newSession({ name: "café" });
      const snapshot = await server.snapshot();
      expect(snapshot.sessions.one({ name: "café" }).name).toBe("café");
      expect((await server.version()).raw).toMatch(/^\d|^next-/u);
    });
  }, 60_000);
});

test("reaps a launched fixture after an identity record write fails without a locale", async () => {
  const { parent, root } = await createIsolatedRunRoot("locale-recovery");
  await runWithCleanup(
    async () => {
      const failure: unknown = await TestServer.create({
        environment: environmentWithoutLocale(),
        faultInjection: "identity-record-write",
        runRoot: root,
      }).then(
        async (fixture) => {
          await fixture.dispose();
          throw new Error("expected the injected identity-record-write failure");
        },
        (error: unknown) => error,
      );
      if (!(failure instanceof Error)) throw new Error("expected a fixture launch error");
      expect(failure.message).toBe("injected identity-record-write failure");
      expect(Reflect.get(failure, "cleanupError")).toBeUndefined();
      expect(await readdir(root)).toEqual([OWNER_RECORD_NAME]);
    },
    async () => {
      const report = await reapOwnedRunRoot(root);
      expect(report).toMatchObject({ leaks: [], rootRemoved: true });
      await rm(parent, { force: true, recursive: true });
    },
  );
}, 30_000);
