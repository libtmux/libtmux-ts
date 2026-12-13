import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { TmuxEngine } from "libtmux/engine";
import { Server } from "libtmux/server";
import type { ToolContext } from "../src/context.js";
import { buildInstructions } from "../src/instructions.js";
import { MAX_INLINE_REQUEST_BYTES, MAX_RESULT_BYTES, resolvePolicy } from "../src/policy.js";
import type { ToolRegistrar } from "../src/register.js";
import { createTmuxMcpServer, serverFromEnvironment } from "../src/server.js";
import { inspectServerStartup } from "../src/startup.js";
import { isFailure, resolvedPaneInputTargetIds } from "../src/target_resolution.js";
import { registerDiscovery } from "../src/tools/discovery.js";
import { SearchMatchBudget } from "../src/tools/search.js";
import { ReadBatchAccumulator, readBatchWireBytes } from "../src/tools/target.js";
import { checkedEngine } from "./support/checked_engine.js";

test.each(["snapshot", "socket"] as const)(
  "get_server_info cancels its in-flight %s read",
  async (stage) => {
    const controller = new AbortController();
    const reason = new Error("caller stopped discovery");
    const entered = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<never>();
    let observed: AbortSignal | undefined;
    let joined = false;
    const aborted = (): void => {
      joined = true;
      blocked.reject(reason);
    };
    const hold = (signal: AbortSignal | undefined): Promise<never> => {
      observed = signal;
      signal?.addEventListener("abort", aborted, { once: true });
      entered.resolve();
      return blocked.promise;
    };
    const context = {
      snapshot: (signal?: AbortSignal) =>
        stage === "snapshot"
          ? hold(signal)
          : Promise.resolve({
              capabilities: {},
            }),
      tmux: {
        cmd: (_command: string, _args: readonly string[], options: { signal?: AbortSignal }) =>
          hold(options.signal),
      },
    } as unknown as ToolContext;
    type Handler = (
      args: Readonly<Record<string, never>>,
      extra: { readonly signal: AbortSignal },
    ) => Promise<unknown>;
    const handlers = new Map<string, Handler>();
    registerDiscovery(
      {
        registerTool(name: string, _config: unknown, handler: Handler): object {
          handlers.set(name, handler);
          return {};
        },
      } as unknown as ToolRegistrar,
      context,
    );
    const handler = handlers.get("get_server_info");
    if (handler === undefined) throw new Error("get_server_info is not registered");
    const outcome = handler({}, { signal: controller.signal }).then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ error }),
    );
    try {
      await entered.promise;
      expect(observed).toBe(controller.signal);
      controller.abort(reason);
      expect((await outcome).error).toBe(reason);
      expect(joined).toBe(true);
    } finally {
      observed?.removeEventListener("abort", aborted);
      blocked.reject(reason);
      await outcome;
    }
  },
);

const TOOLS_BY_TOOLSET = {
  inspect: [
    "call_read_tools_batch",
    "capture_pane",
    "capture_since",
    "find_pane_by_position",
    "get_pane_info",
    "get_server_info",
    "get_session_info",
    "get_tmux_variables",
    "get_window_info",
    "list_panes",
    "list_sessions",
    "list_windows",
    "read_program",
    "search_panes",
    "show_option",
    "show_environment",
    "show_hooks",
    "snapshot_pane",
    "wait_for_exit",
    "wait_for_text",
  ],
  manage: [
    "move_window",
    "rename_session",
    "rename_window",
    "resize_pane",
    "resize_window",
    "select_layout",
    "select_pane",
    "select_window",
    "set_history_limit",
    "set_mouse_enabled",
    "set_pane_title",
    "signal_channel",
    "swap_pane",
    "wait_for_channel",
  ],
  execute: [
    "create_session",
    "create_window",
    "paste_text",
    "respawn_pane",
    "run_program",
    "run_shell_command",
    "send_keys",
    "send_keys_batch",
    "set_synchronize_panes",
    "split_window",
    "start_program",
    "stop_program",
  ],
  teardown: ["clear_pane_scrollback", "kill_pane", "kill_session", "kill_window"],
} as const;

type Toolset = keyof typeof TOOLS_BY_TOOLSET;
const TOOLSETS = Object.keys(TOOLS_BY_TOOLSET) as Toolset[];
const READ_BATCH_TOOLS = [
  "list_sessions",
  "list_windows",
  "list_panes",
  "get_pane_info",
  "get_server_info",
  "capture_pane",
  "capture_since",
  "search_panes",
  "show_option",
  "show_hooks",
  "show_environment",
  "get_session_info",
  "get_window_info",
  "find_pane_by_position",
  "get_tmux_variables",
  "snapshot_pane",
] as const;
const SOURCE_CATALOG_ORDER = [
  "list_sessions",
  "list_windows",
  "list_panes",
  "get_pane_info",
  "get_server_info",
  "capture_pane",
  "capture_since",
  "search_panes",
  "send_keys",
  "paste_text",
  "run_shell_command",
  "run_program",
  "start_program",
  "read_program",
  "stop_program",
  "create_session",
  "create_window",
  "split_window",
  "rename_session",
  "rename_window",
  "respawn_pane",
  "kill_pane",
  "kill_window",
  "kill_session",
  "resize_pane",
  "select_pane",
  "select_window",
  "select_layout",
  "swap_pane",
  "move_window",
  "resize_window",
  "set_pane_title",
  "show_option",
  "show_hooks",
  "show_environment",
  "wait_for_text",
  "wait_for_exit",
  "get_session_info",
  "get_window_info",
  "find_pane_by_position",
  "get_tmux_variables",
  "snapshot_pane",
  "wait_for_channel",
  "signal_channel",
  "set_mouse_enabled",
  "set_history_limit",
  "set_synchronize_panes",
  "send_keys_batch",
  "clear_pane_scrollback",
  "call_read_tools_batch",
] as const;

/**
 * A server whose every tmux call fails the case. These cases read the surface
 * and never tmux, and a server with no engine would reach the default socket of
 * whoever runs them.
 */
function untouchedServer(environment: Readonly<Record<string, string | undefined>> = {}): Server {
  return new Server({
    engine: checkedEngine(() => Promise.reject(new Error("this case must not reach tmux"))),
    environment,
  });
}

async function withClient(
  environment: Readonly<Record<string, string | undefined>>,
  body: (client: Client) => Promise<void>,
  tmux: Server = untouchedServer(),
  serverOptions: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  const mcp = createTmuxMcpServer(tmux, {
    environment,
    ...serverOptions,
  } as Parameters<typeof createTmuxMcpServer>[1]);
  const client = new Client({ name: "capability-manifest-test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
  try {
    await body(client);
  } finally {
    await client.close();
    await mcp.close();
  }
}

test("discovery and calls reject unknown top-level tool arguments", async () => {
  await withClient(
    { LIBTMUX_TOOLSETS: Object.keys(TOOLS_BY_TOOLSET).join(",") },
    async (client) => {
      const { tools } = await client.listTools();
      expect(
        tools
          .filter((tool) => tool.inputSchema.additionalProperties !== false)
          .map((tool) => tool.name),
      ).toEqual([]);
      const args = { pattern: "done", widnowId: "@0" };
      const requests = [
        { name: "search_panes", arguments: args },
        {
          name: "call_read_tools_batch",
          arguments: { operations: [{ tool: "search_panes", arguments: args }] },
        },
        { name: "create_window", arguments: { session: "$0", widnowId: "@0" } },
      ];
      const replies = await Promise.all(requests.map((request) => client.callTool(request)));
      for (const result of replies) {
        expect(result.isError).toBe(true);
        const text = JSON.stringify(result.content);
        expect(text).toContain("-32602");
        expect(text).toContain("widnowId");
      }
    },
  );
});

function expectCapabilityRows(
  tools: readonly Tool[],
  rows: readonly { readonly name: string }[],
): void {
  for (const tool of tools) {
    const metadata = tool._meta?.["com.git-pull.libtmux-mcp/capability"];
    if (typeof metadata !== "object" || metadata === null) {
      throw new Error(`Missing capabilities for ${tool.name}`);
    }
    const { annotations, description, inputSchema, name, outputSchema, title } = tool;
    const fields = { annotations, description, inputSchema, name, outputSchema, title };
    expect(
      rows.find((entry) => entry.name === name),
      name,
    ).toEqual({ ...metadata, ...fields });
    for (const key of Object.keys(fields)) expect(metadata, name).not.toHaveProperty(key);
  }
}

test("discovery describes the observation tools the caller can use", async () => {
  await withClient({ LIBTMUX_TOOLSETS: "" }, async (client) => {
    expect(client.getInstructions()).not.toContain("Live observation");
  });

  await withClient({ LIBTMUX_TOOLSETS: "", LIBTMUX_TOOLS: "wait_for_text" }, async (client) => {
    const [wait] = (await client.listTools()).tools;
    expect(client.getInstructions()).toContain("1 structured tool is enabled");
    expect(wait?.description).toContain("3.7");
    expect(wait?.description).toMatch(/poll/iu);
    expect(wait?.description).not.toContain("run_shell_command");
    expect(JSON.stringify(wait?.inputSchema.properties?.cursor)).toContain("30 seconds");
    expect(JSON.stringify(wait?.outputSchema)).not.toContain("no_stream");
    expect(JSON.stringify(wait?.outputSchema)).not.toContain("capture_pane");
  });

  await withClient({ LIBTMUX_TOOLSETS: "", LIBTMUX_TOOLS: "capture_since" }, async (client) => {
    const [capture] = (await client.listTools()).tools;
    expect(capture?.description).toContain("3.7");
    expect(capture?.description).not.toContain("capture_pane");
    expect(JSON.stringify(capture?.inputSchema.properties?.cursor)).toContain("30 seconds");
    expect(client.getInstructions()).not.toContain("wait_for_text");
  });

  await withClient({ LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: "inspect" }, async (client) => {
    const wait = (await client.listTools()).tools.find((tool) => tool.name === "wait_for_text");
    expect(wait?.description).toContain("Poll");
    expect(wait?.description).not.toContain("notifications");
    expect(JSON.stringify(wait?.inputSchema.properties?.cursor)).not.toContain("30 seconds");
    expect(client.getInstructions()).toContain("LIBTMUX_MCP_LIVE=0");
  });
});

test("one manifest governs every toolset subset, selection, metadata, and reporting", async () => {
  expect(() => resolvePolicy({ LIBTMUX_SAFETY: "readonly" })).toThrow(
    /LIBTMUX_SAFETY.*LIBTMUX_TOOLSETS/u,
  );
  expect(() => resolvePolicy({ LIBTMUX_MCP_TOOLS: "list_sessions" })).toThrow(
    /LIBTMUX_MCP_TOOLS.*LIBTMUX_TOOLSETS.*LIBTMUX_TOOLS/u,
  );
  expect(() => resolvePolicy({ LIBTMUX_TOOLSETS: "inspect," })).toThrow(/empty token/u);
  expect(resolvePolicy({ LIBTMUX_TOOLSETS: "" }).toolsets.size).toBe(0);
  expect(() => resolvePolicy({ LIBTMUX_TOOLS: "" })).toThrow(/LIBTMUX_TOOLS.*empty token/u);
  expect(() => resolvePolicy({ LIBTMUX_EXCLUDE_TOOLS: "" })).toThrow(
    /LIBTMUX_EXCLUDE_TOOLS.*empty token/u,
  );
  expect(() => serverFromEnvironment({ LIBTMUX_TOOLS: "not_a_tool" })).toThrow(
    /unknown tool.*not_a_tool/u,
  );

  for (let mask = 0; mask < 1 << TOOLSETS.length; mask += 1) {
    const selected = TOOLSETS.filter((_, index) => (mask & (1 << index)) !== 0);
    const expected = selected.flatMap((toolset) => TOOLS_BY_TOOLSET[toolset]).sort();
    // eslint-disable-next-line no-await-in-loop -- each case owns one server lifecycle.
    await withClient(
      { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: selected.join(",") },
      async (client) => {
        expect((await client.listTools()).tools.map(({ name }) => name).sort()).toEqual(expected);
      },
    );
  }

  expect(() =>
    createTmuxMcpServer(untouchedServer(), {
      environment: { LIBTMUX_TOOLS: "not_a_tool", LIBTMUX_TOOLSETS: "" },
    }),
  ).toThrow(/unknown tool.*not_a_tool/u);

  await withClient(
    {
      LIBTMUX_EXCLUDE_TOOLS: "list_sessions,kill_pane",
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "run_shell_command,kill_pane",
      LIBTMUX_TOOLSETS: "inspect",
    },
    async (client) => {
      const tools = (await client.listTools()).tools;
      const listedNames = tools.map(({ name }) => name);
      const names = [...listedNames].sort();
      expect(names).toEqual(
        [
          ...TOOLS_BY_TOOLSET.inspect.filter((name) => name !== "list_sessions"),
          "run_shell_command",
        ].sort(),
      );
      expect(names).not.toContain("display_message");
      expect(names).not.toContain("pipe_pane");
      expect(names).not.toContain("set_option");

      const listed = tools.find(({ name }) => name === "run_shell_command");
      expect(listed?.description).toMatch(
        /^Run a shell command in a pane with your user's permissions\./u,
      );
      expect(listed?.annotations).toEqual({
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
        readOnlyHint: false,
      });
      // Every tool carries that same value, which is the point: a host that
      // auto-approves on annotations alone approves none of them, and the
      // capability row is what tells one tool from another. Five separately
      // named constants that were all one value used to sit at the call sites
      // implying otherwise, and the registrar overwrote whatever they passed.
      const annotated = tools.filter((tool) => tool.annotations !== undefined);
      expect(annotated).toHaveLength(tools.length);
      for (const tool of annotated) {
        expect(tool.annotations, tool.name).toEqual({
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
          readOnlyHint: false,
        });
      }

      const listedBatch = tools.find(({ name }) => name === "call_read_tools_batch");
      expect(listedBatch?.description).toContain("inner tools receive no separate approval");
      expect(listedBatch?.description).toContain("explicit stop and truncation accounting");

      expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual([
        "tmux://capabilities",
      ]);
      expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
      expect(client.getServerCapabilities()?.prompts).toBeUndefined();
      const resource = await client.readResource({ uri: "tmux://capabilities" });
      const content = resource.contents[0];
      const text = content !== undefined && "text" in content ? content.text : undefined;
      expect(typeof text).toBe("string");
      const report = JSON.parse(text as string) as {
        readonly effectiveTools: readonly string[];
        readonly tools: readonly { readonly name: string }[];
      };
      expect(report.effectiveTools).toEqual(listedNames);
      expect(report.tools.map(({ name }) => name)).toEqual(listedNames);
      expectCapabilityRows(tools, report.tools);
      const readBatch = report.tools.find(({ name }) => name === "call_read_tools_batch") as
        | { readonly nestedAuthority?: readonly string[] }
        | undefined;
      expect(readBatch?.nestedAuthority).toEqual(
        READ_BATCH_TOOLS.filter((name) => name !== "list_sessions"),
      );
    },
  );

  await withClient(
    {
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "call_read_tools_batch",
      LIBTMUX_TOOLSETS: "",
    },
    async (client) => {
      const resource = await client.readResource({ uri: "tmux://capabilities" });
      const content = resource.contents[0];
      const text = content !== undefined && "text" in content ? content.text : undefined;
      const report = JSON.parse(text as string) as {
        readonly tools: readonly {
          readonly amplifiesFutureInput: boolean;
          readonly name: string;
          readonly nestedAuthority: readonly string[];
        }[];
      };
      expect(report.tools).toEqual([
        expect.objectContaining({
          name: "call_read_tools_batch",
          nestedAuthority: READ_BATCH_TOOLS,
          outputClasses: [
            "tmux-metadata",
            "terminal-content",
            "process-environment",
            "configured-command",
          ],
        }),
      ]);
      const batch = await client.callTool({
        arguments: { operations: [{ tool: "list_sessions" }] },
        name: "call_read_tools_batch",
      });
      expect(batch.isError).not.toBe(true);
      const structured = batch.structuredContent as
        | {
            readonly failed?: number;
            readonly results?: readonly {
              readonly result?: {
                readonly content?: readonly unknown[];
                readonly isError?: boolean;
              };
            }[];
            readonly stoppedAt?: number | null;
            readonly succeeded?: number;
          }
        | undefined;
      expect(structured).toMatchObject({ failed: 1, stoppedAt: 0, succeeded: 0 });
      expect(structured?.results?.[0]?.result?.content).toBeArray();
      expect(structured?.results?.[0]?.result?.isError).toBe(true);
      expect(JSON.stringify(structured)).toContain("stopped nested call");
      expect(JSON.stringify(structured)).not.toContain("outside the effective surface");
    },
    new Server({
      engine: checkedEngine((request) =>
        Promise.resolve({
          cmd: [...request.commands[0]],
          exitCode: 1,
          signal: null,
          stderr: new TextEncoder().encode("stopped nested call"),
          stdout: new Uint8Array(),
        }),
      ),
    }),
  );
  // One test builds every toolset subset and drives the whole manifest, so its
  // cost is the product of both: about 5s here, which lands on the runner's
  // 5s default and fails or passes by machine speed rather than by behaviour.
}, 30_000);

test("target inventory pins an unselected socket and commandless spawn schemas", async () => {
  const selected = serverFromEnvironment({});
  expect(selected.socketName).toBeUndefined();
  expect(selected.socketPath).toBeUndefined();
  expect(selected.configFile).toBeUndefined();

  await withClient(
    { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: "inspect,manage,execute,teardown" },
    async (client) => {
      const tools = (await client.listTools()).tools;
      expect(tools.map(({ name }) => name)).toEqual([...SOURCE_CATALOG_ORDER]);
      expect(tools).toHaveLength(50);

      // An agent picks a tool from its schema alone, so a parameter with no
      // description is one it has to guess at. This runs against every
      // toolset, recursing into array items too, which is where
      // `send_keys_batch`'s per-operation fields live.
      const undescribed: string[] = [];
      const walk = (label: string, schema: unknown): void => {
        const node = schema as {
          allOf?: readonly unknown[];
          anyOf?: readonly unknown[];
          items?: unknown;
          oneOf?: readonly unknown[];
          properties?: Record<string, unknown>;
        };
        for (const [name, child] of Object.entries(node.properties ?? {})) {
          if (!(child as { description?: string }).description)
            undescribed.push(`${label}.${name}`);
          walk(`${label}.${name}`, child);
        }
        if (node.items !== undefined) walk(`${label}[]`, node.items);
        for (const key of ["allOf", "anyOf", "oneOf"] as const) {
          node[key]?.forEach((branch, index) => walk(`${label}|${key}[${String(index)}]`, branch));
        }
      };
      for (const tool of tools) walk(tool.name, tool.inputSchema);
      expect(undescribed.length, `undescribed: ${undescribed.join(", ")}`).toBe(0);

      const controlledOpeners = [
        {
          names: [
            "find_pane_by_position",
            "get_pane_info",
            "get_server_info",
            "get_session_info",
            "get_window_info",
            "list_panes",
            "list_sessions",
            "list_windows",
            "wait_for_exit",
          ],
          opener: "Inspect tmux metadata; accepts no client-supplied executable input.",
        },
        {
          names: [
            "call_read_tools_batch",
            "capture_pane",
            "capture_since",
            "read_program",
            "search_panes",
            "snapshot_pane",
            "wait_for_text",
          ],
          opener:
            "Read pane output; accepts no client-supplied executable input. Returned content may be sensitive or untrusted.",
        },
        {
          names: ["show_environment"],
          opener:
            "Read the tmux environment; accepts no client-supplied executable input. Returned values may contain secrets.",
        },
        {
          names: ["get_tmux_variables", "show_hooks", "show_option"],
          opener:
            "Read configured tmux commands; accepts no client-supplied executable input. Returned values may contain executable configuration.",
        },
        {
          names: [...TOOLS_BY_TOOLSET.manage, "set_synchronize_panes", "stop_program"],
          opener: "Change tmux state; no client-supplied executable input.",
        },
        {
          names: ["create_session", "create_window", "respawn_pane", "split_window"],
          opener: "Start a pane's configured process; accepts no command payload.",
        },
        {
          names: ["paste_text", "send_keys", "send_keys_batch"],
          opener:
            "Send input to a pane's program; a shell that receives it runs it with your user's permissions.",
        },
        {
          names: ["run_shell_command"],
          opener: "Run a shell command in a pane with your user's permissions.",
        },
        {
          names: ["run_program", "start_program"],
          opener: "Run a program in a new pane of its own with your user's permissions.",
        },
        {
          names: TOOLS_BY_TOOLSET.teardown,
          opener: "Delete tmux state; accepts no command payload.",
        },
      ] as const;
      expect(controlledOpeners.reduce((count, group) => count + group.names.length, 0)).toBe(50);
      for (const { names, opener } of controlledOpeners) {
        for (const name of names) {
          expect(tools.find((tool) => tool.name === name)?.description, name).toStartWith(
            `${opener} `,
          );
        }
      }

      const properties = (name: string): readonly string[] => {
        const schema = tools.find((tool) => tool.name === name)?.inputSchema;
        return Object.keys(schema?.properties ?? {}).sort();
      };
      expect(properties("create_session")).toEqual([
        "height",
        "name",
        "startDirectory",
        "width",
        "windowName",
      ]);
      expect(properties("create_window")).toEqual(["name", "session", "startDirectory"]);
      expect(properties("split_window")).toEqual(["direction", "paneId", "startDirectory"]);
      expect(properties("respawn_pane")).toEqual([
        "force",
        "killFirst",
        "paneId",
        "startDirectory",
      ]);
      for (const name of ["create_session", "create_window", "split_window", "respawn_pane"]) {
        expect(properties(name)).not.toContain("shellCommand");
        expect(properties(name)).not.toContain("environment");
      }

      const resource = await client.readResource({ uri: "tmux://capabilities" });
      const content = resource.contents[0];
      const text = content !== undefined && "text" in content ? content.text : undefined;
      const report = JSON.parse(text as string) as {
        readonly boundary: Readonly<Record<string, boolean>>;
        readonly connection: Readonly<Record<string, unknown>>;
        readonly effectiveTools: readonly string[];
        readonly frozen: boolean;
        readonly schemaVersion: number;
        readonly tools: readonly {
          readonly amplifiesFutureInput: boolean;
          readonly inputSchema: {
            readonly properties?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
          };
          readonly inputLiteralization: Readonly<Record<string, string>>;
          readonly name: string;
          readonly nestedAuthority: readonly string[];
          readonly tmuxEffects: readonly string[];
        }[];
      };
      expect(report).toMatchObject({
        boundary: {
          dynamicResources: false,
          hostCommandExecution: false,
          oneSocketPerProcess: true,
          perCallSocketSelection: false,
        },
        connection: {
          attachCommand: expect.any(String),
          configurationProvenance: expect.any(String),
          resolvedSocketPath: null,
          serverState: expect.any(String),
          socketProvenance: expect.any(String),
          socketSelector: expect.any(String),
        },
        frozen: true,
        schemaVersion: 1,
      });
      expect(report.effectiveTools).toEqual([...SOURCE_CATALOG_ORDER]);
      expect(report.tools.map(({ name }) => name)).toEqual([...SOURCE_CATALOG_ORDER]);
      expectCapabilityRows(tools, report.tools);
      expect(
        report.tools
          .filter(({ amplifiesFutureInput }) => amplifiesFutureInput)
          .map(({ name }) => name),
      ).toEqual(["set_synchronize_panes"]);
      for (const definition of report.tools) {
        expect(Object.keys(definition).sort()).toEqual([
          "amplifiesFutureInput",
          "annotations",
          "description",
          "inputLiteralization",
          "inputSchema",
          "mayExposeSecrets",
          "mayReturnUntrustedContent",
          "name",
          "nestedAuthority",
          "outputClasses",
          "outputSchema",
          "processReach",
          "title",
          "tmuxEffects",
          "toolset",
        ]);
        expect(definition).not.toHaveProperty("inputSinks");
        expect(definition).not.toHaveProperty("tmuxFormatControls");
        expect(
          Object.values(definition.inputLiteralization).every(
            (strategy) => strategy === "double-hash-once" || strategy === "validated-variable-name",
          ),
        ).toBe(true);
      }
      expect(report).toMatchObject({
        executionAuthority: "tmux-user",
        hostCommandTools: 0,
        operatingSystemBoundary: "none",
        socket: { namespaceBoundary: "tmux-objects-only" },
        toolCount: 50,
        toolFilteringBoundary: "interface-shaping-not-authorization",
      });
      expect(report.tools.find(({ name }) => name === "snapshot_pane")?.nestedAuthority).toEqual(
        [],
      );
      expect(report.tools.find(({ name }) => name === "send_keys_batch")?.nestedAuthority).toEqual(
        [],
      );
      const readBatch = report.tools.find(({ name }) => name === "call_read_tools_batch");
      const tmuxVariables = report.tools.find(({ name }) => name === "get_tmux_variables");
      expect(tmuxVariables?.inputLiteralization).toEqual({
        names: "validated-variable-name",
      });
      expect(readBatch?.tmuxEffects).toEqual(["observe"]);
      expect(report.tools.find(({ name }) => name === "capture_since")?.tmuxEffects).toEqual([
        "observe",
      ]);
      expect(tools.find(({ name }) => name === "set_synchronize_panes")?.description).toContain(
        "Pane overrides still determine each effective configured cohort",
      );
      expect(properties("send_keys")).toContain("paneId");
      const sendKeysOutput = tools.find(({ name }) => name === "send_keys")?.outputSchema;
      expect(sendKeysOutput?.properties).toHaveProperty("resolvedPaneIds");
      const sendBatchOutput = tools.find(({ name }) => name === "send_keys_batch")?.outputSchema;
      expect(sendBatchOutput?.properties).toHaveProperty("targets");
      const searchOutput = tools.find(({ name }) => name === "search_panes")?.outputSchema;
      for (const field of [
        "matchingByteClamped",
        "matchingLineClamped",
        "matchingTimeClamped",
        "paneLimitClamped",
      ]) {
        expect(searchOutput?.properties).toHaveProperty(field);
      }
      for (const name of ["search_panes", "wait_for_text"]) {
        const regex = tools.find((tool) => tool.name === name)?.inputSchema.properties?.regex;
        expect(regex, name).toMatchObject({ type: "boolean" });
        expect(regex, name).not.toHaveProperty("const");
      }
    },
  );
});

test("the MCP README names every manifest tool", async () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  await withClient(
    { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: "inspect,manage,execute,teardown" },
    async (client) => {
      for (const { name } of (await client.listTools()).tools) {
        expect(readme, name).toContain(`\`${name}\``);
      }
    },
  );
});

test("search matching has one deterministic aggregate byte budget", () => {
  const budget = new SearchMatchBudget(4);
  expect(budget.take("é")).toBe(true);
  expect(budget.take("")).toBe(true);
  expect(budget.take("")).toBe(false);

  const defaultBudget = new SearchMatchBudget();
  expect(defaultBudget.take("x".repeat(256 * 1024 - 1))).toBe(true);
  expect(defaultBudget.take("")).toBe(false);

  let now = 0;
  const lineBudget = new SearchMatchBudget(100, 2, 5_000, () => now);
  expect(lineBudget.take("")).toBe(true);
  expect(lineBudget.take("")).toBe(true);
  expect(lineBudget.take("")).toBe(false);
  expect(lineBudget.exhaustedBy).toBe("lines");

  const timeBudget = new SearchMatchBudget(100, 20, 5, () => now);
  now = 5;
  expect(timeBudget.take("text")).toBe(false);
  expect(timeBudget.exhaustedBy).toBe("time");
});

test("search matching stops after five elapsed seconds by default", () => {
  const elapsed = spyOn(performance, "now").mockReturnValue(0);
  try {
    const budget = new SearchMatchBudget();
    expect(budget.take("first")).toBe(true);
    elapsed.mockReturnValue(5_000);
    expect(budget.take("last")).toBe(false);
    expect(budget.exhaustedBy).toBe("time");
  } finally {
    elapsed.mockRestore();
  }
});

test("tmux-format-bearing input is literalized exactly once", async () => {
  const commands: (readonly string[])[] = [];
  const engine: TmuxEngine = checkedEngine((request) => {
    commands.push(request.commands[0]);
    return Promise.resolve({
      cmd: [],
      exitCode: 1,
      signal: null,
      stderr: new TextEncoder().encode("stop after recording arguments"),
      stdout: new Uint8Array(),
    });
  });

  await withClient(
    { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: "execute" },
    async (client) => {
      const result = await client.callTool({
        arguments: {
          name: "session-#{session_name}",
          startDirectory: "/tmp/#{host}",
          windowName: "window-#H",
        },
        name: "create_session",
      });
      expect(result.isError).toBe(true);

      const hashes = "#".repeat(Math.floor(MAX_INLINE_REQUEST_BYTES / 3));
      const oversized = await client.callTool({
        arguments: { name: hashes, windowName: hashes },
        name: "create_session",
      });
      expect(JSON.stringify(oversized.content)).toContain("combined limit");
    },
    new Server({ engine }),
  );
  expect(commands[0]).toEqual(
    expect.arrayContaining(["session-##{session_name}", "/tmp/##{host}", "window-##H"]),
  );
  expect(commands).toHaveLength(1);
  expect(commands[0]).not.toEqual(
    expect.arrayContaining(["session-####{session_name}", "/tmp/####{host}", "window-####H"]),
  );
});

test.each(["3.3a"])(
  "paste_text names its tmux 3.4 requirement on %s and sends nothing",
  async (version) => {
    const commands: (readonly string[])[] = [];
    const engine: TmuxEngine = checkedEngine((request) => {
      commands.push(request.commands[0]);
      return Promise.resolve({
        cmd: [],
        exitCode: 0,
        signal: null,
        stderr: new Uint8Array(),
        stdout: new Uint8Array(),
      });
    }, version);

    await withClient(
      { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TOOLSETS: "execute" },
      async (client) => {
        const result = await client.callTool({
          arguments: { paneId: "%1", text: "hello" },
          name: "paste_text",
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain("paste_text needs tmux 3.4 or newer");
        expect(JSON.stringify(result.content)).toContain(version);
      },
      new Server({ engine }),
    );
    expect(commands.map(([name]) => name)).not.toContain("load-buffer");
    expect(commands.map(([name]) => name)).not.toContain("delete-buffer");
  },
);

test("startup env uses the shared socket name, socket path, and config contract", () => {
  const named = serverFromEnvironment({ LIBTMUX_SOCKET: "literal-name" });
  expect(named.socketName).toBe("literal-name");
  expect(named.socketPath).toBeUndefined();

  const path = serverFromEnvironment({ LIBTMUX_SOCKET_PATH: "/tmp/libtmux-mcp.sock" });
  expect(path.socketName).toBeUndefined();
  expect(path.socketPath).toBe("/tmp/libtmux-mcp.sock");

  const configured = serverFromEnvironment({ LIBTMUX_TMUX_CONFIG: "/tmp/tmux.conf" });
  expect(configured.configFile).toBe("/tmp/tmux.conf");
  for (const invalid of ["", "relative.conf", "user"]) {
    expect(() => serverFromEnvironment({ LIBTMUX_TMUX_CONFIG: invalid })).toThrow(
      /LIBTMUX_TMUX_CONFIG.*absolute path/u,
    );
  }

  // tmux ignores -L beside -S, and libtmux-mcp in Python lets the path win.
  const both = serverFromEnvironment({
    LIBTMUX_SOCKET: "literal-name",
    LIBTMUX_SOCKET_PATH: "/tmp/libtmux-mcp.sock",
  });
  expect(both.socketPath).toBe("/tmp/libtmux-mcp.sock");
  expect(both.socketName).toBeUndefined();

  // A blank variable is unset, each one alone.
  for (const blank of ["", "  "]) {
    const unset = serverFromEnvironment({ LIBTMUX_SOCKET: blank, LIBTMUX_SOCKET_PATH: blank });
    expect(unset.socketName).toBeUndefined();
    expect(unset.socketPath).toBeUndefined();
    expect(
      serverFromEnvironment({ LIBTMUX_SOCKET: "literal-name", LIBTMUX_SOCKET_PATH: blank })
        .socketName,
    ).toBe("literal-name");
  }

  // No socket is chosen for the caller, and TMUX is left for tmux to follow.
  const inside = serverFromEnvironment({ TMUX: "/tmp/tmux-1000/work,123,0", TMUX_PANE: "%0" });
  expect(inside.socketName).toBeUndefined();
  expect(inside.socketPath).toBeUndefined();

  expect(() => serverFromEnvironment({ LIBTMUX_SOCKET_PATH: "relative.sock" })).toThrow(
    /LIBTMUX_SOCKET_PATH must be absolute/u,
  );
  expect(() => serverFromEnvironment({ LIBTMUX_SOCKET_NAME: "old" })).toThrow(
    /LIBTMUX_SOCKET_NAME is retired/u,
  );
});

test("startup route rejects only ASCII controls and DEL", () => {
  for (let byte = 0; byte <= 0xff; byte += 1) {
    const value = `route'${String.fromCharCode(byte)}value`;
    const invalid = byte <= 0x1f || byte === 0x7f;
    const create = (field: "bin" | "name" | "path") =>
      serverFromEnvironment(
        field === "bin"
          ? { LIBTMUX_TMUX_BIN: value }
          : field === "name"
            ? { LIBTMUX_SOCKET: value }
            : { LIBTMUX_SOCKET_PATH: `/tmp/${value}` },
      );
    for (const field of ["bin", "name", "path"] as const) {
      if (invalid) {
        expect(() => create(field), `${field} accepted byte 0x${byte.toString(16)}`).toThrow(
          /ASCII control|DEL/u,
        );
      } else {
        const server = create(field);
        expect(
          field === "bin"
            ? server.tmuxBin
            : field === "name"
              ? server.socketName
              : server.socketPath,
        ).toBe(field === "path" ? `/tmp/${value}` : value);
      }
    }
  }
});

/** A daemon reports its socket. With none listening only the client can answer. */
function daemonEngine(reported: string | undefined, commands: (readonly string[])[]): TmuxEngine {
  if (reported === undefined) {
    return {
      async execute(request) {
        commands.push(request.commands[0]);
        const client = request.globalArgs.includes("-V");
        return {
          cmd: [],
          exitCode: client ? 0 : 1,
          signal: null,
          stderr: new TextEncoder().encode(
            client ? "" : "no server running on /tmp/ltx-inspect/socket\n",
          ),
          stdout: new TextEncoder().encode(client ? "tmux 3.7d\n" : ""),
        };
      },
    };
  }
  return checkedEngine((request) => {
    commands.push(request.commands[0]);
    return Promise.resolve({
      cmd: [],
      exitCode: 0,
      signal: null,
      stderr: new Uint8Array(),
      stdout: new TextEncoder().encode(`${reported}\n`),
    });
  });
}

test("show_option reports the selected socket when a direct command finds no server", async () => {
  await withClient(
    {},
    async (client) => {
      const result = await client.callTool({
        name: "show_option",
        arguments: { name: "buffer-limit" },
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      const text = JSON.stringify(result.content);
      expect(text).toContain("LIBTMUX_SOCKET_PATH=/tmp/ltx-inspect/socket");
      expect(text).toContain("create_session");
    },
    new Server({ engine: daemonEngine(undefined, []), socketPath: "/tmp/ltx-inspect/socket" }),
  );
});

test("startup inspection starts no server and reports what tmux would pick", async () => {
  const commands: (readonly string[])[] = [];
  const absent = await inspectServerStartup(
    new Server({
      engine: daemonEngine(undefined, commands),
      environment: { TMUX_TMPDIR: "/tmp/ltx-inspect" },
    }),
    { TMUX_TMPDIR: "/tmp/ltx-inspect" },
  );
  expect(commands.map(([name]) => name)).not.toContain("start-server");
  expect(absent).toMatchObject({
    configurationProvenance: "user-configured",
    serverState: "absent",
  });
  expect(absent.resolvedSocketPath).toBe(
    `/tmp/ltx-inspect/tmux-${String(process.getuid?.())}/default`,
  );

  // Inside tmux the socket is the one TMUX names, not tmux's default.
  const environment = {
    TMUX: "/tmp/ltx-inspect/pane-socket,123,0",
    TMUX_TMPDIR: "/tmp/ltx-inspect",
  };
  const inside = await inspectServerStartup(
    new Server({ engine: daemonEngine(undefined, []), environment }),
    environment,
  );
  expect(inside).toMatchObject({
    resolvedSocketPath: "/tmp/ltx-inspect/pane-socket",
    serverState: "absent",
  });

  const existing = await inspectServerStartup(
    new Server({ engine: daemonEngine("/tmp/ltx-inspect/live.sock", []), environment: {} }),
    {},
  );
  expect(existing).toMatchObject({
    configurationProvenance: "unknown",
    resolvedSocketPath: "/tmp/ltx-inspect/live.sock",
    serverState: "existing",
  });
});

test("synchronize-panes resolves the effective configured cohort", async () => {
  const pane = (source: boolean | null, peer: boolean | null) => {
    const panes = [
      { id: "%2", synchronized: peer },
      { id: "%1", synchronized: source },
      { id: "%2", synchronized: peer },
    ];
    return {
      ...panes[1]!,
      window: {
        panes: { toArray: () => panes },
        showResolvedOptions: () => Promise.resolve(new Map([["synchronize-panes", "on"]])),
      },
    };
  };
  expect(await resolvedPaneInputTargetIds(pane(false, true))).toEqual(["%1"]);
  expect(await resolvedPaneInputTargetIds(pane(true, false))).toEqual(["%1"]);
  expect(await resolvedPaneInputTargetIds(pane(true, true))).toEqual(["%1", "%2"]);

  expect(isFailure(await resolvedPaneInputTargetIds(pane(null, true)))).toBe(true);
  expect(isFailure(await resolvedPaneInputTargetIds(pane(true, null)))).toBe(true);
});

test("read batch preserves nested results within the shared result ceiling", async () => {
  expect(MAX_RESULT_BYTES).toBe(1_000_000);
  const huge = "x".repeat(MAX_RESULT_BYTES * 2);
  const bounded = new ReadBatchAccumulator(1);
  expect(
    bounded.append({
      result: {
        content: [{ text: huge, type: "text" }],
        structuredContent: { value: huge },
      },
      tool: "list_sessions",
    }),
  ).toBe(true);
  expect(bounded.finish()).toMatchObject({
    failed: 0,
    onError: "stop",
    results: [
      {
        error: null,
        index: 0,
        result: null,
        resultTruncated: true,
        success: true,
        tool: "list_sessions",
      },
    ],
    stoppedAt: null,
    succeeded: 1,
    truncated: true,
    truncatedBytes: expect.any(Number),
  });

  const envelopeBounded = new ReadBatchAccumulator(1);
  envelopeBounded.append({
    result: {
      content: [{ text: "x".repeat(850_000), type: "text" }],
      structuredContent: { value: "x".repeat(850_000) },
    },
    tool: "list_sessions",
  });
  const requestId = "request-".repeat(25_000);
  const envelope = envelopeBounded.finish("stop", (answer) =>
    readBatchWireBytes(answer, requestId),
  );
  expect(envelope.results[0]).toMatchObject({
    index: 0,
    result: null,
    resultTruncated: true,
    tool: "list_sessions",
  });
  expect(readBatchWireBytes(envelope, requestId)).toBeLessThanOrEqual(MAX_RESULT_BYTES);

  await withClient(
    {
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "call_read_tools_batch",
      LIBTMUX_TOOLSETS: "",
    },
    async (client) => {
      const answer = await client.callTool({
        arguments: {
          onError: "continue",
          operations: Array.from({ length: 16 }, () => ({ tool: "list_sessions" })),
        },
        name: "call_read_tools_batch",
      });
      const structured = answer.structuredContent as
        | {
            readonly failed?: number;
            readonly onError?: string;
            readonly results?: readonly {
              readonly index?: number;
              readonly result?: {
                readonly content?: readonly unknown[];
                readonly isError?: boolean;
              } | null;
              readonly resultTruncated?: boolean;
              readonly success?: boolean;
            }[];
            readonly stoppedAt?: number | null;
            readonly succeeded?: number;
            readonly truncated?: boolean;
            readonly truncatedBytes?: number;
          }
        | undefined;
      expect(structured?.results?.[0]?.result?.content).toBeArray();
      expect(structured).toMatchObject({
        failed: 16,
        onError: "continue",
        stoppedAt: null,
        succeeded: 0,
        truncated: false,
        truncatedBytes: 0,
      });
      expect(structured?.results?.map(({ index }) => index)).toEqual(
        Array.from({ length: 16 }, (_, index) => index),
      );
      expect(structured?.results?.every(({ resultTruncated }) => !resultTruncated)).toBe(true);
      expect(structured?.truncated).toBe(false);
      expect(Buffer.byteLength(JSON.stringify(structured), "utf8")).toBeLessThanOrEqual(
        MAX_RESULT_BYTES,
      );
    },
    new Server({
      engine: checkedEngine((request) =>
        Promise.resolve({
          cmd: [...request.commands[0]],
          exitCode: 1,
          signal: null,
          stderr: new TextEncoder().encode("stopped nested call"),
          stdout: new Uint8Array(),
        }),
      ),
    }),
  );
});

test("read batch schema exposes only its exclusion-pruned nested authority", async () => {
  await withClient(
    {
      LIBTMUX_EXCLUDE_TOOLS: "list_sessions",
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "call_read_tools_batch",
      LIBTMUX_TOOLSETS: "",
    },
    async (client) => {
      const batch = (await client.listTools()).tools.find(
        ({ name }) => name === "call_read_tools_batch",
      );
      const schema = JSON.stringify(batch?.inputSchema);
      expect(schema).not.toContain("list_sessions");
      expect(schema).toContain("capture_pane");
      expect(schema).toContain('"const":"capture_pane"');
      expect(schema).toContain('"paneId"');
    },
  );

  await withClient(
    {
      LIBTMUX_EXCLUDE_TOOLS: READ_BATCH_TOOLS.join(","),
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "call_read_tools_batch",
      LIBTMUX_TOOLSETS: "",
    },
    async (client) => {
      const batch = (await client.listTools()).tools.find(
        ({ name }) => name === "call_read_tools_batch",
      );
      expect(JSON.stringify(batch?.inputSchema)).toContain('"not":{}');
      expect(batch?._meta?.["com.git-pull.libtmux-mcp/capability"]).toMatchObject({
        nestedAuthority: [],
        outputClasses: [],
        tmuxEffects: ["observe"],
      });
      const rejected = await client.callTool({
        arguments: { operations: [{ tool: "list_sessions" }] },
        name: "call_read_tools_batch",
      });
      expect(rejected.isError).toBe(true);
    },
  );
});

test("read batch capability unions follow its effective nested authority", async () => {
  await withClient(
    {
      LIBTMUX_EXCLUDE_TOOLS: READ_BATCH_TOOLS.filter((name) => name !== "list_sessions").join(","),
      LIBTMUX_MCP_LIVE: "0",
      LIBTMUX_TOOLS: "call_read_tools_batch",
      LIBTMUX_TOOLSETS: "",
    },
    async (client) => {
      const batch = (await client.listTools()).tools.find(
        ({ name }) => name === "call_read_tools_batch",
      );
      expect(batch?._meta?.["com.git-pull.libtmux-mcp/capability"]).toMatchObject({
        nestedAuthority: ["list_sessions"],
        outputClasses: ["tmux-metadata"],
        tmuxEffects: ["observe"],
      });
    },
  );
});

test("no startup state puts teardown in the implicit surface", async () => {
  const cases = [
    { configurationProvenance: "unknown", serverState: "existing" },
    { configurationProvenance: "user-configured", serverState: "absent" },
  ] as const;

  for (const startup of cases) {
    // eslint-disable-next-line no-await-in-loop -- each state case owns one server lifecycle.
    await withClient(
      { LIBTMUX_MCP_LIVE: "0" },
      async (client) => {
        const names = (await client.listTools()).tools.map(({ name }) => name);
        expect(names.includes("kill_session")).toBe(false);
        expect(names).toHaveLength(46);

        const resource = await client.readResource({ uri: "tmux://capabilities" });
        const content = resource.contents[0];
        const text = content !== undefined && "text" in content ? content.text : undefined;
        const report = JSON.parse(text as string) as {
          readonly socket: {
            readonly configurationProvenance: string;
            readonly serverState: string;
          };
        };
        expect(report.socket.configurationProvenance).toBe(startup.configurationProvenance);
        expect(report.socket.serverState).toBe(startup.serverState);
      },
      untouchedServer(),
      { startup },
    );
  }
});

test("the capability report names what chose the socket", async () => {
  const cases = [
    { provenance: "tmux-choice", selector: "tmux-choice", server: untouchedServer() },
    {
      provenance: "socket-name",
      selector: "name:ltx-report",
      server: untouchedServer({ LIBTMUX_SOCKET: "ltx-report" }),
    },
    {
      provenance: "socket-path",
      selector: "path:/tmp/ltx-report.sock",
      server: untouchedServer({ LIBTMUX_SOCKET_PATH: "/tmp/ltx-report.sock" }),
    },
  ] as const;

  for (const { provenance, selector, server } of cases) {
    // eslint-disable-next-line no-await-in-loop -- each case owns one server lifecycle.
    await withClient(
      { LIBTMUX_MCP_LIVE: "0" },
      async (client) => {
        const resource = await client.readResource({ uri: "tmux://capabilities" });
        const content = resource.contents[0];
        const text = content !== undefined && "text" in content ? content.text : undefined;
        const report = JSON.parse(text as string) as {
          readonly connection: {
            readonly socketProvenance: string;
            readonly socketSelector: string;
          };
          readonly socket: { readonly selectionProvenance: string; readonly selector: string };
        };
        expect(report.connection).toMatchObject({
          socketProvenance: provenance,
          socketSelector: selector,
        });
        expect(report.socket).toMatchObject({ selectionProvenance: provenance, selector });
        expect(text).not.toContain("default-dedicated");
      },
      server,
    );
  }
});

test("server instructions describe input literalization rather than input sinks", async () => {
  const instructions = buildInstructions(resolvePolicy({ LIBTMUX_MCP_LIVE: "0" }));
  expect(instructions).toContain("input literalization");
  expect(instructions).not.toContain("input sinks");

  await withClient({ LIBTMUX_MCP_LIVE: "0" }, async (client) => {
    const advertised = client.getInstructions();
    expect(advertised).toContain("input literalization");
    expect(advertised).not.toContain("input sinks");
  });
});
