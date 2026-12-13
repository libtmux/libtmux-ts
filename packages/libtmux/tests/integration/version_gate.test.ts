import { describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { WHERE_FIELDS_V1, type WhereField } from "../../src/_generated/where_fields.js";
import { compareTmuxVersions, parseTmuxVersion } from "../../src/_internal/runtime/tmux_version.js";
import {
  prepareRunRoot,
  reapOwnedRunRoot,
  runWithCleanup,
  TestServer,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import { NodeSpawnTransport } from "../../src/_internal/transport/node_spawn_transport.js";
import { TmuxServerRestartedError, VersionTooLowError } from "../../src/errors.js";
import { Server } from "../../src/server.js";
import { probeMarker } from "../support/version_probe.js";

/**
 * A query naming a field the server predates is refused, not answered empty.
 *
 * tmux answers for the fields its release knows and says nothing about the
 * rest, so a criterion on a newer field used to match nothing — the same
 * answer as "no pane has this", which is a different statement. The typed row
 * already drew that line by answering `null` rather than `false`; this is the
 * same line drawn for queries.
 *
 * Written against whichever tmux is installed rather than a fixed version, so
 * it exercises the refusal on every release in the matrix that predates a
 * field and the ordinary path on every release that has one.
 */

function serverFor(fixture: TestServer): Server {
  return new Server({
    environment: fixture.controllerEnvironment,
    socketPath: fixture.socketPath,
    tmuxBin: fixture.tmuxExecutable,
  });
}

function criterionFor(domain: WhereField["domain"]): string {
  switch (domain) {
    case "boolean":
    case "number":
    case "uint64":
      return "0";
    case "time":
      return "1";
    case "pane-id":
      return "%0";
    case "session-id":
      return "$0";
    case "window-id":
      return "@0";
    case "string":
      return "x";
  }
}

async function withServer(body: (fixture: TestServer) => Promise<void>): Promise<void> {
  const parent = await makeTestDirectory("ltx-version-gate-");
  const published = process.env.LIBTMUX_TEST_RUN_ROOT;
  const runRoot = published ?? join(parent, "run, root");
  if (published === undefined) await prepareRunRoot(runRoot);
  let done = false;
  try {
    await runWithCleanup(
      async () => {
        const fixture = await TestServer.create({ runRoot, sessionName: "gate" });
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

test("a cut-off version probe reads the daemon again before one append", async () => {
  await withServer(async (fixture) => {
    const native = new NodeSpawnTransport();
    const markers = new Set<string>();
    let sent = 0;
    const server = new Server({
      environment: fixture.controllerEnvironment,
      socketPath: fixture.socketPath,
      tmuxBin: fixture.tmuxExecutable,
      engine: {
        async execute(request) {
          if (request.commands.some(([command]) => command === "set-option")) sent++;
          const result = await native.execute(request);
          const marker = probeMarker(request);
          if (marker === undefined) return result;
          markers.add(marker);
          if (markers.size > 1) return result;
          const stderr = new TextDecoder().decode(result.stderr);
          return {
            ...result,
            stderr: new TextEncoder().encode(stderr.slice(0, stderr.indexOf("/") + 1) + "\n"),
          };
        },
      },
    });
    await server.cmd("set-option", ["-ga", "@probe", "x"]);
    expect(markers.size).toBe(2);
    expect(sent).toBe(1);
    expect(await serverFor(fixture).cmd("show-options", ["-gqv", "@probe"])).toEqual(["x"]);
  });
}, 40_000);

describe("querying a field the server predates", () => {
  test("reports observation format availability for the connected release", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const actual = await server.version();
      const supported = compareTmuxVersions(actual, parseTmuxVersion("3.8")) >= 0;
      const pane = snapshot.panes.one();
      const window = snapshot.windows.one();
      const fields = [
        ["history_added", pane, "historyAdded"],
        ["history_collected", pane, "historyCollected"],
        ["history_generation", pane, "historyGeneration"],
        ["pane_output_generation", pane, "outputGeneration"],
        ["pane_last_output_time", pane, "lastOutputTime"],
        ["pane_modal_flag", pane, "modalFlag"],
        ["window_modal_pane", window, "modalPane"],
      ] as const;
      const reports = await Promise.all(fields.map(([token]) => server.formatSupport(token)));

      for (const [index, [token, handle, alias]] of fields.entries()) {
        const scope = token === "window_modal_pane" ? "window" : "pane";
        expect(reports[index], token).toEqual({
          scope,
          since: "3.8",
          supported,
          version: actual.raw,
        });
        if (supported) {
          expect(handle.format[token], token).not.toBeNull();
        } else {
          expect(handle.format[token], token).toBeNull();
          const selection = token === "window_modal_pane" ? snapshot.windows : snapshot.panes;
          expect(() => selection.where({ [alias]: null })).toThrow(VersionTooLowError);
        }
      }
      if (!supported) {
        expect(pane.historyAdded).toBeNull();
        expect(pane.historyCollected).toBeNull();
        expect(pane.historyGeneration).toBeNull();
        expect(pane.outputGeneration).toBeNull();
        expect(pane.lastOutputTime).toBeNull();
        expect(pane.modalFlag).toBeNull();
        expect(window.modalPane).toBeNull();
      }
    });
  }, 40_000);

  test("rebinds after one daemon replacement and fails on repeated churn", async () => {
    await withServer(async (fixture) => {
      const native = new NodeSpawnTransport();
      let skew = false;
      let skewedObservations = 0;
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
        engine: {
          async execute(request) {
            const result = await native.execute(request);
            if (!skew) return result;
            const stdout = new TextDecoder().decode(result.stdout);
            if (!stdout.startsWith("ltxI")) return result;
            // A different reply identity invalidates each of the two attempts.
            const pid = 10 + (skewedObservations++ % 2);
            const changed = stdout.replace(/^ltxI[1-9]\d*;/u, `ltxI${String(pid)};`);
            return { ...result, stdout: new TextEncoder().encode(changed) };
          },
        },
      });
      const before = await server.formatSupport("pane_output_generation");
      const stale = (await server.snapshot()).panes.one();

      await fixture.replace("replacement");
      expect(await server.formatSupport("pane_output_generation")).toEqual(before);
      expect((await server.snapshot()).daemonIdentity.pid).toBe(String(fixture.daemonIdentity.pid));
      expect(() => stale.refreshed()).toThrow(TmuxServerRestartedError);

      skew = true;
      await expect(server.formatSupport("pane_output_generation")).rejects.toThrow(
        "daemon changed repeatedly during acquisition",
      );
      expect(skewedObservations).toBe(2);
    });
  }, 40_000);

  test("refuses it by name, and answers every field the server does have", async () => {
    await withServer(async (fixture) => {
      const server = serverFor(fixture);
      const snapshot = await server.snapshot();
      const raw = (await server.cmd("display-message", ["-p", "#{version}"], { target: null }))[0];
      expect(raw).toBeDefined();
      const running = parseTmuxVersion(raw ?? "");

      const available = WHERE_FIELDS_V1.pane.filter(
        (field) => compareTmuxVersions(running, parseTmuxVersion(field.since)) >= 0,
      );
      const tooNew = WHERE_FIELDS_V1.pane.filter(
        (field) => compareTmuxVersions(running, parseTmuxVersion(field.since)) < 0,
      );

      // A partition that put everything on one side would make half of this
      // vacuous, so the halves are asserted before they are used.
      expect(available.length).toBeGreaterThan(0);
      expect(available.length + tooNew.length).toBe(WHERE_FIELDS_V1.pane.length);
      expect(() => snapshot.sessions.where({ activeWindow: { is: null } }).count()).not.toThrow();

      for (const field of available) {
        expect(() =>
          snapshot.panes.where({ [field.criteriaName]: criterionFor(field.domain) }).count(),
        ).not.toThrow();
      }

      for (const field of tooNew) {
        const thrown = ((): unknown => {
          try {
            snapshot.panes
              .where({
                [field.criteriaName]: criterionFor(field.domain),
              })
              .count();
            return undefined;
          } catch (error) {
            return error;
          }
        })();
        expect(thrown).toBeInstanceOf(VersionTooLowError);
        // Both versions, because "unsupported" without them leaves a caller
        // guessing which half to change.
        expect((thrown as VersionTooLowError).message).toContain(field.since);
        expect((thrown as VersionTooLowError).message).toContain(raw ?? "");
        expect((thrown as VersionTooLowError).criteriaName).toBe(field.criteriaName);
      }
    });
  }, 40_000);
});

describe("a refused command on the same daemon", () => {
  for (const guard of ["identity", "version"] as const) {
    test(`an interrupted ${guard} check allows one append to the original session`, async () => {
      await withServer(async (fixture) => {
        const native = new NodeSpawnTransport();
        let attempts = 0;
        const server = new Server({
          environment: fixture.controllerEnvironment,
          socketPath: fixture.socketPath,
          tmuxBin: fixture.tmuxExecutable,
          engine: {
            async execute(request) {
              if (!request.commands.some(([name]) => name === "set-option")) {
                return native.execute(request);
              }
              attempts++;
              if (attempts > 1) return native.execute(request);
              // Make tmux refuse the first check as it does on a timed-out format.
              const daemon = request.daemonGuard;
              if (daemon === undefined) throw new Error("missing session guard");
              if (guard === "identity") {
                return native.execute({
                  ...request,
                  daemonGuard: { ...daemon, pid: daemon.pid + "0" },
                });
              }
              const [fence, ...rest] = request.commands;
              if (fence[0] !== "if-shell") throw new Error("missing version check");
              return native.execute({
                ...request,
                commands: [["if-shell", "-F", "", ...fence.slice(3)], ...rest],
              });
            },
          },
        });
        const original = (await server.sessions()).one();
        await original.cmd("set-option", ["-a", "@calls", "x"]);
        expect(attempts).toBe(2);
        expect(await original.cmd("show-options", ["-v", "@calls"])).toEqual(["x"]);
      });
    }, 40_000);
  }
  test("a replacement cannot take a retried command that originally needed no ID", async () => {
    await withServer(async (fixture) => {
      const native = new NodeSpawnTransport();
      let attempts = 0;
      const server = new Server({
        environment: fixture.controllerEnvironment,
        socketPath: fixture.socketPath,
        tmuxBin: fixture.tmuxExecutable,
        engine: {
          async execute(request) {
            if (!request.commands.some(([name]) => name === "set-option"))
              return native.execute(request);
            attempts++;
            if (attempts === 1) {
              const [fence, ...rest] = request.commands;
              return native.execute({
                ...request,
                commands: [["if-shell", "-F", "", ...fence.slice(3)], ...rest],
              });
            }
            await fixture.replace("replacement");
            return native.execute(request);
          },
        },
      });
      const outcome = await server
        .cmd("set-option", ["-ag", "@calls", "x"], { target: null })
        .catch((error: unknown) => error);
      expect(attempts).toBe(2);
      expect(outcome instanceof Error && outcome.constructor).toBe(TmuxServerRestartedError);
      expect(outcome).toMatchObject({ code: "TmuxServerRestartedError", delivery: "not_started" });
      const value = await serverFor(fixture).cmd("show-options", ["-gqv", "@calls"], {
        target: null,
      });
      expect(value).toEqual([]);
    });
  }, 40_000);
});
