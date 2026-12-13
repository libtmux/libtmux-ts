import { expect, spyOn, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TmuxInvocationReport } from "libtmux";
import { Server } from "libtmux/server";
import { testControl, tmuxReaches } from "../../libtmux/tests/support/tmux_release.js";
import { createTmuxMcpServer } from "../src/server.js";
import { serverFor, structured, withServer } from "./support/server_harness.js";

for (const [tool, live] of [
  ["capture_pane", false],
  ["capture_since", false],
  ["capture_since", true],
  ["wait_for_text", true],
  ["wait_for_text", false],
] as const) {
  for (const operation of ["list-panes", "capture-pane"] as const) {
    (live ? testControl : test)(
      `${tool} cancels an in-flight ${operation} with live output ${live ? "on" : "off"}`,
      async () => {
        await withServer(async (fixture) => {
          const admin = serverFor(fixture);
          const paneId = (await admin.panes()).one().id;
          const stopped = Promise.withResolvers<TmuxInvocationReport>();
          const tmux = new Server({
            environment: fixture.controllerEnvironment,
            onInvocation(report) {
              if (
                report.error &&
                report.commands.some((cmd) => cmd.some((arg) => arg.includes(operation)))
              ) {
                stopped.resolve(report);
              }
            },
            socketPath: fixture.socketPath,
            tmuxBin: fixture.tmuxExecutable,
          });
          const mcp = createTmuxMcpServer(tmux, {
            callerEnvironment: {},
            environment: { LIBTMUX_MCP_LIVE: live ? "1" : "0", LIBTMUX_TOOLSETS: "inspect" },
          });
          const client = new Client({ name: "capture-cancellation", version: "1" });
          const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
          const call = {
            arguments: tool === "wait_for_text" ? { paneId, timeoutMs: 100 } : { paneId },
            name: tool,
          };
          try {
            await mcp.connect(serverSide);
            await client.connect(clientSide);
            const hook = `after-${operation}` as const;
            await admin.setHook(hook, "wait-for -S read-entered ; wait-for read-release");
            let report;
            try {
              const controller = new AbortController();
              const request = client.callTool(call, undefined, { signal: controller.signal });
              await admin.cmd("wait-for", ["read-entered"], { timeoutMs: 3_000 });
              controller.abort();
              await expect(request).rejects.toThrow();
              // tmux still holds the reply. Only cancellation can settle the transport here.
              report = await Promise.race([
                stopped.promise,
                delay(1_000, undefined, { ref: false }),
              ]);
            } finally {
              await admin.unsetHook(hook);
              await admin.cmd("wait-for", ["-S", "read-release"]);
            }
            const next = await client.callTool(call);
            expect(next.isError).not.toBe(true);
            if (tool === "capture_since")
              expect(next).toMatchObject({ structuredContent: { streaming: live } });
            expect(report?.error).toMatchObject({ kind: "cancelled" });
          } finally {
            await client.close();
            await mcp.close();
          }
        });
      },
      10_000,
    );
  }
}

for (const [tool, expected] of [
  ["wait_for_text", { outcome: "timed_out" }],
  ["capture_since", { streaming: true, text: "" }],
  ["read_program", { outcome: "running" }],
] as const) {
  const supported = tool === "read_program" && !tmuxReaches("3.8") ? test.skip : testControl;

  supported(
    `${tool} ends its wait while wall time stands still`,
    async () => {
      await withServer(async (fixture) => {
        const tmux = serverFor(fixture);
        const mcp = createTmuxMcpServer(tmux, {
          callerEnvironment: {},
          environment: { LIBTMUX_TOOLSETS: "inspect,execute" },
        });
        const client = new Client({ name: "elapsed-wait", version: "1" });
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        try {
          await mcp.connect(serverSide);
          await client.connect(clientSide);
          const paneId = (await tmux.panes()).one().id;
          const timeoutMs = 100;
          let args: Record<string, unknown>;
          if (tool === "read_program") {
            const run = await client.callTool({
              name: "start_program",
              arguments: { argv: ["sleep", "10"] },
            });
            const { programId } = structured<{ programId: string }>(run);
            args = { programId, timeoutMs };
          } else if (tool === "capture_since") {
            const seed = await client.callTool({ name: tool, arguments: { paneId } });
            const { cursor } = structured<{ cursor: string }>(seed);
            expect(cursor).toBeString();
            args = { cursor, paneId, waitMs: timeoutMs };
          } else {
            args = { paneId, patterns: ["missing-marker"], timeoutMs };
          }

          const wall = spyOn(Date, "now").mockReturnValue(Date.now());
          try {
            const result = await client.callTool({ name: tool, arguments: args }, undefined, {
              signal: AbortSignal.timeout(2_000),
            });
            expect(result.structuredContent, JSON.stringify(result.content)).toMatchObject({
              effectiveTimeoutMs: timeoutMs,
              ...expected,
            });
          } finally {
            wall.mockRestore();
          }
        } finally {
          await client.close();
          await mcp.close();
        }
      });
    },
    10_000,
  );
}
