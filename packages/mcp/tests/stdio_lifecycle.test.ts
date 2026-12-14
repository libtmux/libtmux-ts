import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  deadlineMs,
  makeTestDirectory,
  readProcessIdentity,
  resolveNode22,
  runWithCleanup,
  type TestServer,
} from "../../libtmux/src/_internal/test/testkit.js";
import { testControl, tmuxReaches } from "../../libtmux/tests/support/tmux_release.js";
import { serverFor, structured, withServer } from "./support/server_harness.js";

// start_program needs tmux 3.8.
const testProgram = tmuxReaches("3.8") ? test : test.skip;

type Runtime = "bun" | "node";

async function withProgram(
  fixture: TestServer,
  runtime: Runtime,
  body: (program: {
    readonly client: Client;
    readonly endInput: () => void;
    readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    readonly kill: (signal: NodeJS.Signals) => void;
    readonly stderr: () => string;
  }) => Promise<void>,
  script?: string,
  toolsets: string | null = "inspect",
): Promise<void> {
  const executable = runtime === "bun" ? process.execPath : await resolveNode22();
  const entry = new URL(
    runtime === "bun" ? "../src/server.ts" : "../dist/server.js",
    import.meta.url,
  );
  const home = await makeTestDirectory("ltx-mcp-eof-");
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    ...fixture.controllerEnvironment,
    HOME: home,
    LIBTMUX_SOCKET_PATH: fixture.socketPath,
    LIBTMUX_TMUX_BIN: fixture.tmuxExecutable,
    ...(toolsets === null ? {} : { LIBTMUX_TOOLSETS: toolsets }),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
  };
  delete environment.TMUX;
  delete environment.TMUX_PANE;
  if (toolsets === null) {
    delete environment.LIBTMUX_TOOLSETS;
    delete environment.LIBTMUX_TOOLS;
    delete environment.LIBTMUX_EXCLUDE_TOOLS;
  }
  const child = spawn(
    executable,
    script === undefined
      ? [fileURLToPath(entry)]
      : [
          ...(runtime === "node" ? ["--input-type=module"] : []),
          "--eval",
          `const entry = ${JSON.stringify(entry.href)};\n${script}`,
        ],
    { cwd: fileURLToPath(new URL("..", import.meta.url)), env: environment, stdio: "pipe" },
  );
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic += chunk;
  });
  const client = new Client({ name: "stdio-lifecycle", version: "0.0.0" });
  // The SDK supplies framing; this fixture owns process exit and stdin EOF.
  const transport = new StdioServerTransport(child.stdout, child.stdin);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        transport.onclose?.();
        resolve({ code, signal });
      });
    },
  );
  await runWithCleanup(
    () =>
      runWithCleanup(
        async () => {
          if (script === undefined) await client.connect(transport);
          await body({
            client,
            endInput: () => child.stdin.end(),
            exited,
            kill: (signal) => child.kill(signal),
            stderr: () => diagnostic,
          });
        },
        async () => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await exited;
          await client.close();
        },
      ),
    () => rm(home, { force: true, recursive: true }),
  );
}

/** A child run from a script connects nothing first, so its exit also waits for runtime start-up. */
const UNCONNECTED_EXIT_MS = 10_000;

async function boundedExit(
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
  boundMs = 1_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null } | "timed out"> {
  const abort = new AbortController();
  try {
    return await Promise.race([
      exited,
      delay(deadlineMs(boundMs), "timed out" as const, { signal: abort.signal }),
    ]);
  } finally {
    abort.abort();
  }
}

for (const runtime of ["bun", "node"] as const) {
  for (const recovery of ["C-c", "C-d", "respawn"] as const) {
    testControl(
      `${runtime} can recover a timed-out shell command with ${recovery} using default tools`,
      async () => {
        await withServer(async (fixture) => {
          // A login shell can still be running a startup job at the first preflight.
          const server = serverFor(fixture);
          await server.setGlobalOption("session", "default-shell", "/bin/sh");
          await server.setGlobalOption(
            "session",
            "default-command",
            "ENV=/dev/null exec /bin/sh -i",
          );
          await withProgram(
            fixture,
            runtime,
            async ({ client }) => {
              const created = await client.callTool({
                name: "create_session",
                arguments: { name: "recover" },
              });
              const { paneId } = structured<{ paneId: string }>(created);
              const run = (command: string, timeoutMs: number) =>
                client.callTool({
                  name: "run_shell_command",
                  arguments: { command, paneId, timeoutMs },
                });
              const ready = await run(":", 2_000);
              expect(ready.structuredContent, JSON.stringify(ready.content)).toMatchObject({
                outcome: "completed",
              });
              const timed = await run("cat", 1_000);
              expect(timed.structuredContent).toMatchObject({
                outcome: "timed_out",
                paneId,
                stillRunning: true,
              });
              const recovered = await client.callTool(
                recovery === "respawn"
                  ? { name: "respawn_pane", arguments: { killFirst: true, paneId } }
                  : { name: "send_keys", arguments: { enter: false, keys: recovery, paneId } },
              );
              expect(
                recovered.isError,
                JSON.stringify([timed.content, recovered.content]),
              ).not.toBe(true);

              const after = await run("printf '%s\\n' recovered", 2_000);
              expect(after.structuredContent, JSON.stringify(after.content)).toMatchObject({
                exitStatus: 0,
                outcome: "completed",
                output: "recovered",
                paneId,
              });
              const guidance = (timed as CallToolResult).content.find(
                (item) => item.type === "text",
              );
              expect(guidance?.text).toContain(
                recovery === "respawn" ? "killFirst=true" : `keys="${recovery}"`,
              );
            },
            undefined,
            null,
          );
        });
      },
      15_000,
    );
  }

  for (const state of ["active", "completed"] as const) {
    testControl(
      `${runtime} stdin EOF closes the ${state} live wait and preserves the keeper`,
      async () => {
        await withServer(async (fixture) => {
          const keeper = async (): Promise<string> =>
            (
              await fixture.executeText([
                "display-message",
                "-p",
                "-t",
                "mcp",
                "#{pid}\t#{session_id}\t#{window_id}\t#{pane_id}",
              ])
            ).stdout.join("\n");
          const clients = async (): Promise<string> =>
            (await fixture.executeText(["list-clients", "-F", "#{client_pid}"])).stdout.join("\n");
          const before = await keeper();
          expect(before.trim()).toMatch(/^\d+\t\$\d+\t@\d+\t%\d+$/u);
          expect((await clients()).trim()).toBe("");
          await withProgram(fixture, runtime, async ({ client, endInput, exited, stderr }) => {
            const panes = structured<{ panes: readonly { id: string }[] }>(
              await client.callTool({ name: "list_panes", arguments: { session: "mcp" } }),
            ).panes;
            expect(panes).toHaveLength(1);
            const paneId = panes[0]?.id;
            expect(paneId).toMatch(/^%\d+$/u);
            const seeded = structured<{ cursor: string }>(
              await client.callTool({ name: "capture_since", arguments: { paneId } }),
            );
            expect(seeded.cursor).toBeString();
            const controlPids = (await clients()).trim().split("\n").map(Number);
            expect(controlPids).toHaveLength(1);
            const identities = await Promise.all(controlPids.map(readProcessIdentity));
            expect(identities.every((identity) => identity !== undefined)).toBe(true);
            const waiting = client
              .callTool({
                name: "wait_for_text",
                arguments: {
                  paneId,
                  cursor: seeded.cursor,
                  patterns: ["unprinted-eof-lifecycle-marker"],
                  timeoutMs: state === "active" ? 30_000 : 25,
                },
              })
              .then(
                (value) => ({ value }),
                (error: unknown) => ({ error }),
              );
            if (state === "completed") {
              const result = await waiting;
              expect("value" in result).toBe(true);
              if ("value" in result) {
                expect(structured<{ outcome: string }>(result.value).outcome).toBe("timed_out");
              }
            } else {
              expect(
                (await client.callTool({ name: "get_server_info", arguments: {} })).isError,
              ).not.toBe(true);
            }
            endInput();
            expect(await boundedExit(exited), stderr()).toEqual({ code: 0, signal: null });
            await waiting;
            expect(await keeper()).toBe(before);
            expect((await clients()).trim()).toBe("");
            expect(await Promise.all(controlPids.map(readProcessIdentity))).toEqual(
              identities.map(() => undefined),
            );
          });
        });
      },
      15_000,
    );
  }

  test.each([
    { name: "immediate EOF", script: "const { main } = await import(entry); await main();" },
    {
      name: "EOF, leaving no signal handler behind",
      script: `
        const { main } = await import(entry);
        await main();
        const left = ["SIGHUP", "SIGINT", "SIGTERM"].filter((signal) => process.listenerCount(signal) > 0);
        if (left.length > 0) throw new Error("left handlers for " + left.join(" "));
      `,
    },
    {
      name: "EOF observed before main starts",
      script: `
        const ended = new Promise((resolve) => process.stdin.once("end", resolve));
        process.stdin.resume();
        await ended;
        const { main } = await import(entry);
        await main();
      `,
    },
    {
      name: "protocol close during connect",
      script: `
        const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
        const start = StdioServerTransport.prototype.start;
        StdioServerTransport.prototype.start = async function () {
          await start.call(this);
          await this.close();
        };
        const { main } = await import(entry);
        await main();
      `,
    },
  ])(
    `${runtime} main joins $name`,
    async ({ name, script }) => {
      await withServer(async (fixture) => {
        await withProgram(
          fixture,
          runtime,
          async ({ endInput, exited, stderr }) => {
            if (name !== "protocol close during connect") endInput();
            expect(await boundedExit(exited, UNCONNECTED_EXIT_MS), stderr()).toEqual({
              code: 0,
              signal: null,
            });
          },
          script,
        );
      });
    },
    15_000,
  );

  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    testProgram(
      `${runtime} ${signal} ends the started programs before the server exits`,
      async () => {
        await withServer(async (fixture) => {
          await withProgram(
            fixture,
            runtime,
            async ({ client, exited, kill, stderr }) => {
              const started = structured<{ programId: string }>(
                await client.callTool({
                  arguments: { argv: ["sleep", "300"], lifetimeMs: 600_000 },
                  name: "start_program",
                }),
              );
              expect(started.programId).toBeString();
              kill(signal);
              expect(await boundedExit(exited), stderr()).toEqual({
                code: 128 + osConstants.signals[signal],
                signal: null,
              });
              const sessions = await fixture.executeText([
                "list-sessions",
                "-F",
                "#{session_name}",
              ]);
              expect(sessions.stdout.filter((name) => name.startsWith("libtmux-program-"))).toEqual(
                [],
              );
            },
            undefined,
            "inspect,execute",
          );
        });
      },
      15_000,
    );
  }

  test.each([
    {
      name: "connect failure",
      message: "stdio-start-probe",
      script: `
        const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
        StdioServerTransport.prototype.start = async function () {
          throw new Error("stdio-start-probe");
        };
        const { main } = await import(entry);
        await main();
      `,
    },
    {
      name: "backend close failure",
      message: "backend-close-probe",
      script: `
        const { LiveHub } = await import(new URL("./live.js", entry));
        LiveHub.prototype.close = async function () {
          throw new Error("backend-close-probe");
        };
        const { main } = await import(entry);
        await main();
      `,
    },
  ])(
    `${runtime} main preserves $name`,
    async ({ message, script }) => {
      await withServer(async (fixture) => {
        await withProgram(
          fixture,
          runtime,
          async ({ endInput, exited, stderr }) => {
            endInput();
            expect(await boundedExit(exited, UNCONNECTED_EXIT_MS), stderr()).toEqual({
              code: 1,
              signal: null,
            });
            expect(stderr()).toContain(message);
          },
          script,
        );
      });
    },
    15_000,
  );
}

if (Bun.which("fish") !== null) {
  testControl(
    "run_shell_command runs and recovers via C-c in an interactive fish pane",
    async () => {
      await withServer(async (fixture) => {
        const fish = Bun.which("fish") ?? "fish";
        const server = serverFor(fixture);
        await server.setGlobalOption("session", "default-shell", fish);
        await server.setGlobalOption("session", "default-command", `exec ${fish} --no-config -i`);
        await withProgram(
          fixture,
          "bun",
          async ({ client }) => {
            const created = await client.callTool({
              name: "create_session",
              arguments: { name: "fish-mcp" },
            });
            const { paneId } = structured<{ paneId: string }>(created);
            const run = (command: string, timeoutMs: number) =>
              client.callTool({
                name: "run_shell_command",
                arguments: { command, paneId, timeoutMs },
              });
            const ok = await run("set -l x fish-mcp; echo $x; exit 7", 4_000);
            expect(ok.structuredContent, JSON.stringify(ok.content)).toMatchObject({
              exitStatus: 7,
              outcome: "completed",
              output: "fish-mcp",
              paneId,
            });
            const timed = await run("cat", 1_000);
            expect(timed.structuredContent).toMatchObject({
              outcome: "timed_out",
              paneId,
              stillRunning: true,
            });
            const sent = await client.callTool({
              name: "send_keys",
              arguments: { enter: false, keys: "C-c", paneId },
            });
            expect(sent.isError).not.toBe(true);
            await delay(150);
            const recovered = await run("printf '%s\\n' recovered", 3_000);
            expect(recovered.structuredContent, JSON.stringify(recovered.content)).toMatchObject({
              exitStatus: 0,
              outcome: "completed",
              output: "recovered",
              paneId,
            });
          },
          undefined,
          null,
        );
      });
    },
    20_000,
  );
}
