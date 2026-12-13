import { expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MINIMUM_TMUX,
  Server,
  ServerNotLocalError,
  TmuxServerRestartedError,
  TmuxTransportError,
  VersionTooLowError,
} from "libtmux";
import { buildInstructions } from "../src/instructions.js";
import { createTmuxMcpServer } from "../src/server.js";
import { checkedEngine } from "./support/checked_engine.js";

const noCommand = (): Promise<never> => Promise.reject(new Error("no command may run"));
const unreachable = checkedEngine(noCommand, "3.2a");

async function call(
  name: string,
  server = new Server({ engine: unreachable }),
  excludeTools?: string,
): Promise<{ isError: boolean; text: string }> {
  const mcp = createTmuxMcpServer(server, {
    environment: {
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLSETS: "inspect,execute",
      LIBTMUX_EXCLUDE_TOOLS: excludeTools,
    },
  });
  const client = new Client({ name: "version-refusal-test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
  try {
    const args = name === "list_sessions" ? {} : { argv: ["true"] };
    const result = await client.callTool({ arguments: args, name });
    expect(result.structuredContent).toBeUndefined();
    const [content] = result.content as { text: string }[];
    return {
      isError: result.isError === true,
      text: content!.text,
    };
  } finally {
    await client.close();
    await mcp.close();
  }
}

for (const [name, method] of [
  ["run_program", "run"],
  ["start_program", "spawn"],
] as const) {
  for (const error of [
    new VersionTooLowError({
      criteriaName: "tmux",
      delivery: "replied",
      serverVersion: "3.2a",
      since: "3.3a",
      remedy: "Upgrade tmux",
    }),
    new TmuxTransportError("incomplete screen", { delivery: "replied", kind: "protocol" }),
    new TmuxTransportError("client stopped", {
      delivery: "indeterminate",
      endpointFailure: "unreachable",
      kind: "spawn",
    }),
    new TmuxServerRestartedError("tmux restarted", { delivery: "indeterminate" }),
  ]) {
    test(`${name} warns before a retry after ${error.message}`, async () => {
      const server = new Server({ engine: unreachable });
      const launch = spyOn(server, method).mockRejectedValue(error);
      try {
        const refused = await call(name, server);
        expect(launch).toHaveBeenCalledTimes(1);
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain(error.message);
        expect(refused.text).toContain("Check its effects before retrying");
        expect(refused.text).not.toContain("run_shell_command");
        if (error instanceof TmuxTransportError && error.endpointFailure !== undefined) {
          expect(refused.text).toContain("report these settings");
        }
      } finally {
        launch.mockRestore();
      }
    });
  }

  test(`${name} suggests the shell only for an available fallback before launch`, async () => {
    const old = await call(name);
    expect(old.isError).toBe(true);
    expect(old.text).toContain("3.3a");
    expect(old.text).not.toContain("run_shell_command");
    const server = new Server({ engine: checkedEngine(noCommand, "3.6a") });
    const tooOld = await call(name, server);
    expect(tooOld.isError).toBe(true);
    expect(tooOld.text).toContain("run_shell_command");
    const excluded = await call(name, server, "run_shell_command");
    expect(excluded.isError).toBe(true);
    expect(excluded.text).toContain("3.8");
    expect(excluded.text).not.toContain("run_shell_command");
  });
}

test("start_program suggests run_program only if the server offers it", async () => {
  const server = new Server({ engine: unreachable });
  const error = new ServerNotLocalError("The server cannot share the copy.");
  const launch = spyOn(server, "spawn").mockRejectedValue(error);
  try {
    const enabled = await call("start_program", server);
    expect(enabled.text).toContain("run_program");
    const excluded = await call("start_program", server, "run_program");
    expect(excluded.isError).toBe(true);
    expect(excluded.text).toContain(error.message);
    expect(excluded.text).not.toContain("run_program");
  } finally {
    launch.mockRestore();
  }
});

test("a tmux below the minimum is a result that names the remedy", async () => {
  const refused = await call("list_sessions");
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain("libtmux needs tmux 3.3a or newer. The reported version is 3.2a");
  expect(refused.text).toContain("report it");
  expect(refused.text).not.toContain("pin the previous");
  // The reason stands without the remedy, which the hint carries once.
  expect(refused.text.split("Start or restart the server with tmux 3.3a or newer")).toHaveLength(2);
});

test("the instructions name the minimum the library enforces", () => {
  expect(buildInstructions({ liveEnabled: true, tools: new Set() } as never)).toContain(
    `tmux ${MINIMUM_TMUX} daemon or newer`,
  );
});

test("the advertised minimum is the one libtmux enforces", async () => {
  const at = new Server({
    engine: checkedEngine(() => Promise.reject(new Error("x")), MINIMUM_TMUX),
  });
  expect((await at.version()).raw).toBe(MINIMUM_TMUX);
  const below = new Server({ engine: checkedEngine(() => Promise.reject(new Error("x")), "3.3") });
  await expect(below.version()).rejects.toBeInstanceOf(VersionTooLowError);
});
