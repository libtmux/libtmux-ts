import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { TmuxInvocationReport } from "libtmux";
import { Server } from "libtmux/server";
import { testControl } from "../../libtmux/tests/support/tmux_release.js";
import { createTmuxMcpServer } from "../src/server.js";
import { serverFor, withServer } from "./support/server_harness.js";

for (const [tool, live] of [
  ["capture_pane", false],
  ["capture_since", false],
  ["capture_since", true],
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
          const call = { arguments: { paneId }, name: tool };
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
