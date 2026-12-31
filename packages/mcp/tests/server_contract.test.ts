import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { controlSupported, tmuxAtLeast } from "../../libtmux/tests/support/tmux_release.js";
import { buildInstructions } from "../src/instructions.js";
import { describeStartupFailure } from "../src/server.js";
import { describeStartup, shellQuote } from "../src/startup.js";
import { serverFor, structured, withClient, withServer } from "./support/server_harness.js";

const testControl = controlSupported ? test.concurrent : test.skip;

test.concurrent("pane corners follow the visible layout through zoom and restore", async () => {
  await withServer(async (fixture) => {
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string; windowId: string }>(
        await client.callTool({ name: "create_session", arguments: { name: "corners" } }),
      );
      const split = structured<{ pane: { id: string } }>(
        await client.callTool({ name: "split_window", arguments: { paneId: created.paneId } }),
      );
      const checkCorners = async (zoomed: boolean): Promise<void> => {
        const resized = await client.callTool({
          name: "resize_pane",
          arguments: { paneId: split.pane.id, zoom: zoomed },
        });
        expect(resized.isError).not.toBe(true);
        await Promise.all(
          ["top-left", "top-right", "bottom-left", "bottom-right"].map(async (corner) => {
            const target = `${created.windowId}.{${corner}}`;
            const native = await fixture.executeText([
              "display-message",
              "-p",
              "-t",
              target,
              "#{pane_id}",
            ]);
            const result = structured<{ pane: { id: string } }>(
              await client.callTool({
                name: "find_pane_by_position",
                arguments: { corner, windowId: created.windowId },
              }),
            );
            expect(result.pane.id).toBe(native.stdout[0]!);
            if (zoomed) expect(result.pane.id).toBe(split.pane.id);
          }),
        );
      };
      await checkCorners(true);
      await checkCorners(false);
    });
  });
});

async function waitForScreen(client: Client, paneId: string, pattern: RegExp): Promise<void> {
  const deadline = performance.now() + 8_000;
  let screen = "";
  while (performance.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop -- each capture observes a later screen.
    const reply = await client.callTool({ arguments: { paneId }, name: "capture_pane" });
    screen = structured<{ text: string }>(reply).text;
    if (pattern.test(screen)) return;
    // eslint-disable-next-line no-await-in-loop -- poll until the output arrives.
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  expect(screen).toMatch(pattern);
}

testControl(
  "the stdio server executes the retained capability surface end to end",
  async () => {
    await withServer(async (fixture) => {
      await fixture.executeText(["set-option", "-g", "default-command", "sh"]);
      await withClient(fixture, async (client) => {
        const tools = await client.listTools();
        expect(tools.tools).toHaveLength(50);
        expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual([
          "tmux://capabilities",
        ]);
        const capabilityResource = await client.readResource({ uri: "tmux://capabilities" });
        const capabilityContent = capabilityResource.contents[0];
        const capabilityText =
          capabilityContent !== undefined && "text" in capabilityContent
            ? capabilityContent.text
            : "";
        const capabilityReport = JSON.parse(capabilityText) as {
          readonly connection: {
            readonly attachCommand: string;
            readonly resolvedSocketPath: string;
          };
          readonly frozen: boolean;
        };
        expect(capabilityReport).toMatchObject({
          connection: {
            attachCommand: expect.stringContaining(" -N -S "),
            resolvedSocketPath: fixture.socketPath,
          },
          frozen: true,
        });

        const created = structured<{
          paneId: string;
          session: { id: string };
          windowId: string;
        }>(
          await client.callTool({
            arguments: { height: 30, name: "mcp-contract", width: 100, windowName: "main" },
            name: "create_session",
          }),
        );
        expect(created.paneId).toMatch(/^%\d+$/u);
        expect(created.session.id).toMatch(/^\$\d+$/u);
        expect(created.windowId).toMatch(/^@\d+$/u);
        const direct = (await serverFor(fixture).snapshot()).sessions.one({ name: "mcp-contract" });
        expect(typeof direct.id, JSON.stringify(direct.format)).toBe("string");
        expect(typeof created.session.id).toBe("string");

        const renameAnswer = await client.callTool({
          arguments: { name: "mcp-renamed", session: created.session.id },
          name: "rename_session",
        });
        expect(renameAnswer.isError, JSON.stringify(renameAnswer)).not.toBe(true);
        const renamed = structured<{ session: { name: string } }>(renameAnswer);
        expect(renamed.session.name).toBe("mcp-renamed");

        const command = structured<{ exitStatus: number | null; outcome: string; output: string }>(
          await client.callTool({
            arguments: { command: "printf 'regex-42\\n'", paneId: created.paneId },
            name: "run_shell_command",
          }),
        );
        expect(command).toMatchObject({ exitStatus: 0, outcome: "completed", output: "regex-42" });

        const search = structured<{ matches: readonly { paneId: string; text: string }[] }>(
          await client.callTool({
            arguments: {
              pattern: "^regex-[0-9]+$",
              regex: true,
              session: created.session.id,
            },
            name: "search_panes",
          }),
        );
        expect(search.matches).toContainEqual(
          expect.objectContaining({ paneId: created.paneId, text: "regex-42" }),
        );

        const seeded = structured<{ cursor: string | null }>(
          await client.callTool({ arguments: { paneId: created.paneId }, name: "capture_since" }),
        );
        expect(seeded.cursor).toBeString();
        const waiting = client.callTool({
          arguments: {
            cursor: seeded.cursor,
            paneId: created.paneId,
            patterns: ["wait-[0-9][0-9]"],
            regex: true,
            timeoutMs: 2_000,
          },
          name: "wait_for_text",
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        await fixture.executeText([
          "send-keys",
          "-t",
          created.paneId,
          "printf 'wait-77\\n'",
          "Enter",
        ]);
        expect(
          structured<{ matched: string | null; outcome: string }>(await waiting),
        ).toMatchObject({
          matched: "wait-[0-9][0-9]",
          outcome: "matched",
        });

        const batch = structured<{
          failed: number;
          results: readonly { result: { content: readonly unknown[] }; tool: string }[];
          stoppedAt: number | null;
          succeeded: number;
          truncated: boolean;
          truncatedBytes: number;
        }>(
          await client.callTool({
            arguments: {
              operations: [
                { tool: "list_sessions" },
                { arguments: { paneId: created.paneId }, tool: "get_pane_info" },
              ],
            },
            name: "call_read_tools_batch",
          }),
        );
        expect(batch).toMatchObject({
          failed: 0,
          stoppedAt: null,
          succeeded: 2,
          truncated: false,
          truncatedBytes: 0,
        });
        expect(batch.results.map(({ tool }) => tool)).toEqual(["list_sessions", "get_pane_info"]);
        expect(batch.results.every(({ result }) => result.content.length > 0)).toBe(true);

        const call = async (name: string, arguments_: Readonly<Record<string, unknown>> = {}) => {
          const answer = await client.callTool({ arguments: arguments_, name });
          expect(answer.isError, `${name}: ${JSON.stringify(answer.content)}`).not.toBe(true);
          return answer;
        };

        const extraWindow = structured<{ paneId: string; window: { id: string } }>(
          await call("create_window", { name: "extra", session: created.session.id }),
        );
        const split = structured<{ pane: { id: string } }>(
          await call("split_window", { direction: "right", paneId: created.paneId }),
        );

        await call("list_windows", { session: created.session.id });
        await call("list_panes", { session: created.session.id });
        const serverInfo = await call("get_server_info");
        expect(JSON.stringify(serverInfo.content)).toContain("program-owned:");
        expect(JSON.stringify(serverInfo.content)).toContain("tmux://capabilities");
        await call("get_session_info", { session: created.session.id });
        await call("get_window_info", { windowId: created.windowId });
        await call("capture_pane", { paneId: created.paneId });
        await call("snapshot_pane", { paneId: created.paneId });
        await call("find_pane_by_position", {
          corner: "top-left",
          windowId: created.windowId,
        });
        await call("get_tmux_variables", {
          names: ["session_name", "pane_id"],
          paneId: created.paneId,
        });
        await call("show_option", { name: "history-limit" });
        await call("show_environment", { session: created.session.id });
        await call("show_hooks", { session: created.session.id });

        await call("rename_window", { name: "renamed-extra", windowId: extraWindow.window.id });
        await call("select_pane", { paneId: split.pane.id });
        await call("select_layout", { layout: "even-horizontal", windowId: created.windowId });
        // The MCP tool passes a caller's layout straight to
        // `Window.selectLayout`, so it inherits the `--` guard against tmux
        // reading a bare `-o` as its own undo flag. Without the guard this call
        // would silently succeed and revert the window's layout.
        const beforeUndoAttempt = (await serverFor(fixture).snapshot()).windows.one({
          id: created.windowId,
        }).format.window_layout;
        const undoAttempt = await client.callTool({
          arguments: { layout: "-o", windowId: created.windowId },
          name: "select_layout",
        });
        expect(undoAttempt.isError).toBe(true);
        const afterUndoAttempt = (await serverFor(fixture).snapshot()).windows.one({
          id: created.windowId,
        }).format.window_layout;
        expect(afterUndoAttempt).toBe(beforeUndoAttempt);
        await call("resize_pane", { amount: 1, direction: "right", paneId: created.paneId });
        await call("resize_window", { height: 32, width: 104, windowId: created.windowId });
        await call("swap_pane", { otherPaneId: split.pane.id, paneId: created.paneId });
        await call("set_pane_title", { paneId: created.paneId, title: "contract-pane" });
        await call("move_window", { index: 7, windowId: extraWindow.window.id });
        await call("select_window", { windowId: extraWindow.window.id });
        await call("set_mouse_enabled", { enabled: true });
        await call("set_history_limit", { lines: 4_000 });

        const channelWait = call("wait_for_channel", {
          channel: "mcp-contract-ready",
          timeoutMs: 2_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await call("signal_channel", { channel: "mcp-contract-ready" });
        await channelWait;

        // Both tools pass the channel straight to tmux's own `wait-for`, so a
        // name starting with `-` proves the same `--` guard `select_layout`
        // gets above. `-e` is not one of `wait-for`'s own flags (`-L`, `-S`,
        // `-U`): without the guard tmux's parser would refuse it outright as
        // an unknown option before any wait was even registered, and either
        // call below would reject instead of resolving.
        const dashChannelWait = call("wait_for_channel", { channel: "-e", timeoutMs: 2_000 });
        await new Promise((resolve) => setTimeout(resolve, 50));
        await call("signal_channel", { channel: "-e" });
        await dashChannelWait;

        await call("set_synchronize_panes", { enabled: true, windowId: created.windowId });
        const synchronizedAnswer = await call("send_keys", {
          enter: false,
          keys: "C-l",
          paneId: created.paneId,
        });
        const synchronized = structured<{ resolvedPaneIds: readonly string[] }>(synchronizedAnswer);
        expect(new Set(synchronized.resolvedPaneIds)).toEqual(
          new Set([created.paneId, split.pane.id]),
        );
        const synchronizedText = (
          synchronizedAnswer as { content: readonly { text?: string; type: string }[] }
        ).content[0];
        expect(synchronizedText?.type === "text" ? synchronizedText.text : "").toContain(
          "configured input cohort",
        );
        await call("send_keys_batch", {
          operations: [
            { enter: false, keys: "C-l", paneId: created.paneId },
            { enter: false, keys: "C-l", paneId: split.pane.id },
          ],
        });
        await call("set_synchronize_panes", { enabled: false, windowId: created.windowId });
        await call("paste_text", { enter: true, paneId: created.paneId, text: "true" });
        await call("respawn_pane", {
          force: true,
          killFirst: true,
          paneId: extraWindow.paneId,
        });

        await call("clear_pane_scrollback", { paneId: created.paneId });
        await call("kill_pane", { force: true, paneId: split.pane.id });
        await call("kill_window", { force: true, windowId: extraWindow.window.id });

        const removed = structured<{ killed: string }>(
          await client.callTool({
            arguments: { force: true, session: created.session.id },
            name: "kill_session",
          }),
        );
        expect(removed.killed).toBe(created.session.id);
        expect((await client.callTool({ arguments: {}, name: "kill_server" })).isError).toBe(true);
      });
    });
  },
  60_000,
);

test.concurrent("preserves hashes in MCP window names and inherited split directories", async () => {
  await withServer(async (fixture) => {
    const directory = await mkdtemp(join(tmpdir(), "ltx-mcp-##-"));
    try {
      await withClient(
        fixture,
        async (client) => {
          const created = structured<{ session: { id: string } }>(
            await client.callTool({ arguments: { name: "notes" }, name: "create_session" }),
          );
          const answer = await client.callTool({
            arguments: {
              name: "C## notes",
              session: created.session.id,
              startDirectory: directory,
            },
            name: "create_window",
          });
          const window = structured<{ paneId: string; window: { name: string } }>(answer);
          const split = structured<{ pane: { cwd: string } }>(
            await client.callTool({ arguments: { paneId: window.paneId }, name: "split_window" }),
          );

          expect({
            name: window.window.name,
            reportedFallback: JSON.stringify(answer.content).includes("was not used"),
            splitDirectory: split.pane.cwd,
          }).toEqual({
            name: "C## notes",
            reportedFallback: false,
            splitDirectory: directory,
          });
        },
        { LIBTMUX_MCP_LIVE: "0" },
      );
    } finally {
      await rm(directory, { recursive: true });
    }
  });
}, 40_000);

// `tile`/`even-h` are unique preset prefixes tmux's own `select-layout`
// applies (`layout_set_lookup`), so `select_layout`'s "ignored" heuristic
// must recognise a prefix form rather than only the full preset names.
test.concurrent("select_layout applies a unique preset prefix without reporting it ignored", async () => {
  await withServer(async (fixture) => {
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string; windowId: string }>(
        await client.callTool({ arguments: { name: "prefix-layout" }, name: "create_session" }),
      );
      await client.callTool({
        arguments: { direction: "right", paneId: created.paneId },
        name: "split_window",
      });

      const answer = await client.callTool({
        arguments: { layout: "tile", windowId: created.windowId },
        name: "select_layout",
      });
      expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      const text = (answer as { content: readonly { text?: string; type: string }[] }).content[0];
      expect(text?.type === "text" ? text.text : "").not.toContain("was not applied");

      const result = structured<{ window: { layout: string | null } }>(answer);
      expect(result.window.layout).not.toBeNull();
    });
  });
}, 40_000);

testControl(
  "wait_for_text matches a repeated word during setup and ignores it on the next wait",
  async () => {
    await withServer(async (fixture) => {
      const admin = serverFor(fixture);
      const session = await admin.newSession({
        name: "reader",
        shellCommand: "stty -echo; printf 'old reply\\n'; read line; printf 'new reply'; exec cat",
      });
      const pane = session.windows.one().panes.one();
      await pane.waitForText("old reply", { timeoutMs: 3_000 });
      await withClient(fixture, async (client) => {
        const wait = () =>
          client.callTool({
            arguments: { paneId: pane.id, patterns: ["reply"], timeoutMs: 500 },
            name: "wait_for_text",
          });
        // Hold the daemon identity reply after the control client attaches.
        await admin.setHook(
          "after-display-message",
          "if-shell -F '#{session_attached}' { wait-for -S reading ; wait-for resume }",
        );
        const pending = wait();
        try {
          await admin.cmd("wait-for", ["reading"], { timeoutMs: 3_000 });
          await admin.unsetHook("after-display-message");
          await pane.sendKeys("go", { literal: true, enter: true });
          await pane.waitForText("new reply", { timeoutMs: 3_000 });
        } finally {
          await admin.cmd("wait-for", ["-S", "resume"]);
        }
        expect((await pending).structuredContent).toMatchObject({
          matched: "reply",
          missedBytes: 0,
          outcome: "matched",
          output: "new reply",
        });
        expect((await wait()).structuredContent).toMatchObject({
          alreadyOnScreen: true,
          matched: null,
          outcome: "timed_out",
          output: "",
        });
      });
    });
  },
  20_000,
);

// Release queued keystrokes only once the wait can observe the echo.
test.concurrent("wait_for_text does not match its own unsubmitted type-ahead", async () => {
  await withServer(async (fixture) => {
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({
          arguments: { height: 24, name: "echo-trap", width: 80 },
          name: "create_session",
        }),
      );
      const start = await client.callTool({
        arguments: {
          paneId: created.paneId,
          keys: [
            "stty raw -echo",
            `tmux -S ${shellQuote(fixture.socketPath)} wait-for -S echo-ready \\; wait-for echo-release`,
            "exec cat",
          ].join("; "),
          enter: true,
          literal: true,
        },
        name: "send_keys",
      });
      expect(start.isError, JSON.stringify(start)).not.toBe(true);
      const ready = await client.callTool({
        arguments: { channel: "echo-ready", timeoutMs: 5_000 },
        name: "wait_for_channel",
      });
      expect(ready.isError, JSON.stringify(ready)).not.toBe(true);
      const marker = "queued-input";

      const sent = await client.callTool({
        arguments: { enter: false, keys: marker, literal: true, paneId: created.paneId },
        name: "send_keys",
      });
      expect(sent.isError, JSON.stringify(sent)).not.toBe(true);

      const admin = serverFor(fixture);
      if (controlSupported) {
        await admin.setHook(
          "after-display-message",
          "if-shell -F '#{session_attached}' 'wait-for -S echo-release'",
        );
      } else {
        await admin.setHook("after-capture-pane", "wait-for -S echo-release");
      }
      const waited = structured<{ alreadyOnScreen: boolean; outcome: string; output: string }>(
        await client.callTool({
          arguments: { paneId: created.paneId, patterns: [marker], timeoutMs: 1_200 },
          name: "wait_for_text",
        }),
      );
      expect(waited.output).toContain(marker);
      expect(waited.outcome).toBe("timed_out");
      expect(waited.alreadyOnScreen).toBe(true);
    });
  });
}, 20_000);

testControl(
  "wait_for_text requires new output even when a regex matches an empty string",
  async () => {
    await withServer(async (fixture) => {
      const paneId = (await serverFor(fixture).panes()).one().id;
      await withClient(fixture, async (client) => {
        const result = await client.callTool({
          arguments: { paneId, patterns: ["^$"], regex: true, timeoutMs: 150 },
          name: "wait_for_text",
        });
        expect(result.structuredContent).toMatchObject({
          matched: null,
          outcome: "timed_out",
          output: "",
        });
      });
    });
  },
  10_000,
);

testControl(
  "wait_for_text matches new output on a cursor continued from a timed-out wait",
  async () => {
    await withServer(async (fixture) => {
      await fixture.executeText(["set-option", "-g", "default-command", "sh"]);
      await withClient(fixture, async (client) => {
        const created = structured<{ paneId: string }>(
          await client.callTool({
            arguments: { height: 24, name: "cursor-continue", width: 80 },
            name: "create_session",
          }),
        );
        const marker = `QACONT-${String(Date.now())}`;

        const first = structured<{ cursor: string | null; outcome: string }>(
          await client.callTool({
            arguments: { paneId: created.paneId, patterns: [marker], timeoutMs: 300 },
            name: "wait_for_text",
          }),
        );
        expect(first.outcome).toBe("timed_out");
        expect(first.cursor).toBeString();

        await fixture.executeText([
          "send-keys",
          "-t",
          created.paneId,
          `printf '${marker}\\n'`,
          "Enter",
        ]);
        await new Promise((resolve) => setTimeout(resolve, 200));

        const second = structured<{ matched: string | null; outcome: string }>(
          await client.callTool({
            arguments: {
              cursor: first.cursor,
              paneId: created.paneId,
              patterns: [marker],
              timeoutMs: 1_000,
            },
            name: "wait_for_text",
          }),
        );
        expect(second.outcome).toBe("matched");
        expect(second.matched).toBe(marker);
      });
    });
  },
  20_000,
);

// `attachedClients` is an accurate raw tmux count, but it includes this
// server's own control-mode observers - a `wait_for_text` in flight opens
// one. `humanAttachedClients` excludes them.
testControl(
  "capture_since shares one control client across panes in a session",
  async () => {
    await withServer(async (fixture) => {
      await withClient(fixture, async (client) => {
        const attached = structured<{ paneId: string; session: { id: string } }>(
          await client.callTool({ arguments: { name: "shared-tail" }, name: "create_session" }),
        );
        const split = structured<{ pane: { id: string } }>(
          await client.callTool({
            arguments: { direction: "right", paneId: attached.paneId },
            name: "split_window",
          }),
        );
        const panes = [attached.paneId, split.pane.id];
        const replies = await Promise.all(
          panes.map((paneId) => client.callTool({ arguments: { paneId }, name: "capture_since" })),
        );
        expect(replies.map(({ isError }) => isError === true)).toEqual([false, false]);
        const captures = replies.map(
          structured<{ cursor: string; paneId: string; streaming: boolean }>,
        );
        expect(captures.map(({ paneId }) => paneId)).toEqual(panes);
        expect(captures.every(({ streaming }) => streaming)).toBe(true);
        expect(captures[0]?.cursor).not.toBe(captures[1]?.cursor);
        const listed = structured<{
          sessions: readonly { attachedClients: number; id: string }[];
        }>(await client.callTool({ arguments: {}, name: "list_sessions" }));
        const session = listed.sessions.find(({ id }) => id === attached.session.id);
        expect(session?.attachedClients).toBe(1);
      });
    });
  },
  20_000,
);

testControl(
  "list_sessions separates a raw attached count from a human-only one",
  async () => {
    await withServer(async (fixture) => {
      await fixture.executeText(["set-option", "-g", "default-command", "sh"]);
      await withClient(fixture, async (client) => {
        const created = structured<{ paneId: string; session: { id: string } }>(
          await client.callTool({ arguments: { name: "attach-count" }, name: "create_session" }),
        );

        const before = structured<{
          sessions: readonly {
            attachedClients: number;
            humanAttachedClients: number;
            id: string;
          }[];
        }>(await client.callTool({ arguments: {}, name: "list_sessions" }));
        const beforeSession = before.sessions.find((session) => session.id === created.session.id);
        expect(beforeSession).toMatchObject({ attachedClients: 0, humanAttachedClients: 0 });

        const controller = new AbortController();
        const waiting = client.callTool(
          {
            arguments: { paneId: created.paneId, patterns: ["NEVER-MATCHES-D2"], timeoutMs: 8_000 },
            name: "wait_for_text",
          },
          undefined,
          { signal: controller.signal },
        );
        try {
          const deadline = performance.now() + 5_000;
          let attached = "";
          while (performance.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop -- poll tmux directly for control attachment.
            const clients = await fixture.executeText([
              "list-clients",
              "-t",
              created.session.id,
              "-F",
              "#{client_name}",
            ]);
            attached = clients.stdout.join("").trim();
            if (attached !== "") break;
            // eslint-disable-next-line no-await-in-loop -- pace attachment checks.
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect(attached).not.toBe("");

          const during = structured<{
            sessions: readonly {
              attachedClients: number;
              humanAttachedClients: number;
              id: string;
            }[];
          }>(await client.callTool({ arguments: {}, name: "list_sessions" }));
          const duringSession = during.sessions.find(
            (session) => session.id === created.session.id,
          );
          expect(duringSession).toMatchObject({ attachedClients: 1, humanAttachedClients: 0 });
        } finally {
          controller.abort();
          await waiting.catch(() => undefined);
        }
      });
    });
  },
  20_000,
);

// tmux before 3.4 receives inline input and never creates the staged file.
const stagesScripts = tmuxAtLeast("3.4");
const testStagedCommand = stagesScripts ? test.concurrent : test.skip;

testStagedCommand(
  "a staged command finishes cleanup before the next run",
  async () => {
    await withServer(async (fixture) => {
      const scratch = await mkdtemp(join(tmpdir(), "ltxscratch-"));
      try {
        const shim = join(scratch, "rm");
        await writeFile(
          shim,
          `#!/bin/sh\n: > ${shellQuote(join(scratch, "called"))}\nsleep 0.5\nexit 7\n`,
          {
            mode: 0o700,
          },
        );
        await withClient(
          fixture,
          async (client) => {
            const { paneId } = structured<{ paneId: string }>(
              await client.callTool({ name: "create_session", arguments: { name: "cleanup" } }),
            );
            await client.callTool({
              name: "send_keys",
              arguments: {
                paneId,
                literal: true,
                keys: `PATH=${shellQuote(scratch)}:$PATH; set -ae`,
              },
            });
            const run = (command: string) =>
              client.callTool({ name: "run_shell_command", arguments: { command, paneId } });
            const first = await run(
              `test "$(command -v rm)" = ${shellQuote(shim)}; ` +
                "printf first; false; printf unreachable",
            );
            expect(first.structuredContent).toMatchObject({
              exitStatus: 1,
              outcome: "completed",
              output: "first",
            });
            expect(await readdir(scratch)).toEqual(["rm"]);
            const next = await run("printf second");
            expect(next.structuredContent, JSON.stringify(next.content)).toMatchObject({
              exitStatus: 0,
              outcome: "completed",
              output: "second",
            });
            expect(await readdir(scratch)).toEqual(["rm"]);
          },
          { TMPDIR: scratch },
        );
      } finally {
        await rm(scratch, { force: true, recursive: true });
      }
    });
  },
  20_000,
);

testStagedCommand(
  "a run past its timeout no longer needs its private directory",
  async () => {
    await withServer(async (fixture) => {
      const scratchTmp = await mkdtemp(join(tmpdir(), "ltxscratch-"));
      try {
        await withClient(
          fixture,
          async (client) => {
            const created = structured<{ paneId: string }>(
              await client.callTool({
                arguments: { height: 24, name: "outlives", width: 80 },
                name: "create_session",
              }),
            );
            const reply = await client.callTool({
              arguments: {
                command: "echo run-started; sleep 3",
                paneId: created.paneId,
                timeoutMs: 1_000,
              },
              name: "run_shell_command",
            });
            expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
            const result = structured<{ outcome: string; output: string }>(reply);
            expect(result.outcome).toBe("timed_out");
            expect(result.output).toMatch(/^run-started$/mu);
            const leftover = await readdir(scratchTmp);
            expect(leftover.filter((name) => name.startsWith("ltx-"))).toEqual([]);
          },
          { TMPDIR: scratchTmp },
        );
      } finally {
        await rm(scratchTmp, { force: true, recursive: true });
      }
    });
  },
  20_000,
);

test("an unread command cleans up any staged script when its pane exits", async () => {
  await withServer(async (fixture) => {
    await fixture.executeText(["set-option", "-g", "default-command", "sh"]);
    const scratchTmp = await mkdtemp(join(tmpdir(), "ltxscratch-"));
    const scripts = async (): Promise<string[]> =>
      (await readdir(scratchTmp)).filter((name) => name.startsWith("ltx-"));
    try {
      await withClient(
        fixture,
        async (client) => {
          const created = structured<{ paneId: string }>(
            await client.callTool({
              arguments: { height: 24, name: "unread", width: 80 },
              name: "create_session",
            }),
          );
          // A shell busy with builtins still reads as a shell, so the command is typed and
          // waits unread: it may yet run, and its script must stay while the pane does.
          await fixture.executeText([
            "send-keys",
            "-t",
            created.paneId,
            "printf '%s\\n' ready-for-timeout; while :; do :; done",
            "Enter",
          ]);
          await waitForScreen(client, created.paneId, /^ready-for-timeout$/mu);
          const result = structured<{ outcome: string; stillRunning: boolean }>(
            await client.callTool({
              arguments: { command: "true", paneId: created.paneId, timeoutMs: 1_000 },
              name: "run_shell_command",
            }),
          );
          expect(result).toMatchObject({ outcome: "timed_out", stillRunning: true });
          expect(await scripts()).toHaveLength(stagesScripts ? 1 : 0);

          await fixture.executeText(["kill-pane", "-t", created.paneId]);
          const deadline = performance.now() + 8_000;
          // eslint-disable-next-line no-await-in-loop -- each poll follows the previous observation.
          while ((await scripts()).length > 0 && performance.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop -- the monitor samples liveness over time.
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          expect(await scripts()).toEqual([]);
        },
        { TMPDIR: scratchTmp },
      );
    } finally {
      await rm(scratchTmp, { force: true, recursive: true });
    }
  });
}, 20_000);

test.concurrent("a killed pane reports its command outcome and cleans up", async () => {
  await withServer(async (fixture) => {
    const scratchTmp = await mkdtemp(join(tmpdir(), "ltxscratch-"));
    try {
      await withClient(
        fixture,
        async (client) => {
          const created = structured<{ paneId: string }>(
            await client.callTool({
              arguments: { height: 24, name: "kill-mid-run", width: 80 },
              name: "create_session",
            }),
          );
          const cursor = controlSupported
            ? structured<{ cursor: string }>(
                await client.callTool({
                  arguments: { paneId: created.paneId },
                  name: "capture_since",
                }),
              ).cursor
            : undefined;
          const running = client.callTool({
            arguments: {
              command: "echo one; echo two; sleep 30",
              paneId: created.paneId,
              timeoutMs: 15_000,
            },
            name: "run_shell_command",
          });
          // The fixture removes the pane from outside the MCP client. Wait for
          // both output lines to appear on its screen before doing so.
          if (cursor === undefined) {
            await waitForScreen(client, created.paneId, /^one\ntwo$/mu);
          } else {
            const observed = await client.callTool({
              arguments: { cursor, paneId: created.paneId, patterns: ["two"], timeoutMs: 8_000 },
              name: "wait_for_text",
            });
            expect(structured<{ outcome: string }>(observed).outcome).toBe("matched");
          }
          await fixture.executeText(["kill-pane", "-t", created.paneId]);
          const killed = performance.now();

          const reply = await running;
          expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
          const result = structured<{ outcome: string; output: string; outputComplete: boolean }>(
            reply,
          );
          expect(result.outcome).toBe("pane_died");
          if (controlSupported) {
            expect(result.output).toBe("one\ntwo\n");
          } else {
            // A removed pane has no grid from which to recover unsampled rows.
            expect(result.outputComplete).toBe(false);
          }
          // Answered once the pane is seen gone, not at the timeout.
          expect(performance.now() - killed).toBeLessThan(5_000);
        },
        { TMPDIR: scratchTmp },
      );

      const leftover = await readdir(scratchTmp);
      expect(leftover.filter((name) => name.startsWith("ltx-"))).toEqual([]);
    } finally {
      await rm(scratchTmp, { force: true, recursive: true });
    }
  });
}, 20_000);
for (const form of ["prefix", "mirrored", "uppercase-saved", "pruned-saved"] as const) {
  test.concurrent(`select_layout reports native readback for ${form} input`, async () => {
    await withServer(async (fixture) => {
      await withClient(fixture, async (client) => {
        const call = async (name: string, arguments_: Readonly<Record<string, unknown>> = {}) => {
          const result = await client.callTool({ arguments: arguments_, name });
          expect(result.isError, JSON.stringify(result)).not.toBe(true);
          return result;
        };
        const server = structured<{
          minimumVersion: string;
          pid: string;
          version: string;
          libraryFeatures: { id: string; supported: boolean; since: string }[];
          libraryWorkarounds: { id: string; active: boolean }[];
        }>(await call("get_server_info"));
        expect(server.pid).toMatch(/^\d+$/u);
        expect(server.minimumVersion).toBe("3.3a");
        expect(server.libraryFeatures.find(({ id }) => id === "program-owned")?.since).toBe("3.8");
        expect(server.libraryFeatures.find(({ id }) => id === "buffer-rename")).toBeDefined();
        expect(
          server.libraryWorkarounds.find(({ id }) => id === "name-separators-rejected"),
        ).toBeDefined();
        const hasMirroredLayouts = await serverFor(fixture).versionAtLeast("3.5");
        const created = structured<{ paneId: string; windowId: string }>(
          await call("create_session", {
            height: 30,
            name: "layout-forms",
            width: 100,
          }),
        );
        await call("split_window", { direction: "right", paneId: created.paneId });
        await call("select_layout", { layout: "even-vertical", windowId: created.windowId });
        const before = structured<{ window: { layout: string; metadataComplete: boolean } }>(
          await call("get_window_info", { windowId: created.windowId }),
        ).window;
        expect(before.metadataComplete).toBe(true);
        let layout = "even-h";
        if (form === "mirrored") {
          layout = hasMirroredLayouts ? "main-horizontal-mirrored" : "main-horizontal";
        } else if (form === "uppercase-saved") {
          layout = before.layout.slice(0, 4).toUpperCase() + before.layout.slice(4);
        } else if (form === "pruned-saved") {
          const extra = structured<{ pane: { id: string } }>(
            await call("split_window", { direction: "below", paneId: created.paneId }),
          );
          layout = structured<{ window: { layout: string } }>(
            await call("get_window_info", { windowId: created.windowId }),
          ).window.layout;
          await call("kill_pane", { force: true, paneId: extra.pane.id });
        }
        const result = await call("select_layout", { layout, windowId: created.windowId });
        const actual = structured<{ window: { layout: string; metadataComplete: boolean } }>(
          result,
        ).window;
        const reread = structured<{ window: { layout: string } }>(
          await call("get_window_info", { windowId: created.windowId }),
        ).window;
        expect(actual.metadataComplete).toBe(true);
        expect(actual.layout).toBe(reread.layout);
        if (form === "prefix") expect(actual.layout).not.toBe(before.layout);
        if (form === "pruned-saved") expect(actual.layout).not.toBe(layout);
        expect(JSON.stringify(result.content)).not.toContain("not applied");
        expect(structured<{ pid: string }>(await call("get_server_info")).pid).toBe(server.pid);

        const invalidName = hasMirroredLayouts ? "main-h" : "main-horizontal-mirrored";
        await Promise.all(
          ["not-a-layout", "ffff,80x24,0,0,0", invalidName].map(async (invalid) => {
            const rejected = await client.callTool({
              arguments: { layout: invalid, windowId: created.windowId },
              name: "select_layout",
            });
            expect(rejected.isError).toBe(true);
            expect(rejected.structuredContent).toBeUndefined();
            expect(JSON.stringify(rejected.content)).toContain(invalid);
            expect(
              structured<{ window: { layout: string } }>(
                await call("get_window_info", { windowId: created.windowId }),
              ).window.layout,
            ).toBe(actual.layout);
          }),
        );
        expect(structured<{ pid: string }>(await call("get_server_info")).pid).toBe(server.pid);
      });
    });
  }, 20_000);
}

/**
 * Run the server as a program, the way a client launches it, and report what a
 * failed launch wrote. `bun` rather than the emitted build: the failure is in
 * the entry guard, which the source and the build share.
 */
async function launchFailing(environment: Record<string, string>): Promise<{
  readonly code: number | null;
  readonly stderr: string;
}> {
  const entry = fileURLToPath(new URL("../src/server.ts", import.meta.url));
  const child = Bun.spawn([process.execPath, entry], {
    env: { ...process.env, ...environment },
    stderr: "pipe",
    stdin: "pipe",
    stdout: "pipe",
  });
  const stderr = await new Response(child.stderr).text();
  return { code: await child.exited, stderr };
}

test("a launch that cannot reach tmux names the executable instead of a stack", async () => {
  const { code, stderr } = await launchFailing({ LIBTMUX_TMUX_BIN: "/nonexistent/tmux" });

  expect(code).not.toBe(0);
  expect(stderr).toContain("cannot execute /nonexistent/tmux");
  expect(stderr).toContain("install tmux, or set LIBTMUX_TMUX_BIN");
  // The whole point is that a person reads one line: no frames, no `throw` dump.
  expect(stderr).not.toContain("    at ");
  expect(stderr.trimEnd().split("\n")).toHaveLength(1);
}, 30_000);

test("a retired variable refuses with its own message and no stack", async () => {
  const { code, stderr } = await launchFailing({ LIBTMUX_SAFETY: "readonly" });

  expect(code).not.toBe(0);
  expect(stderr).toContain("LIBTMUX_SAFETY");
  expect(stderr).not.toContain("    at ");
  expect(stderr.trimEnd().split("\n")).toHaveLength(1);
}, 30_000);

/**
 * Joining a daemon somebody else started is the one startup fact an operator
 * meets later: the agent is sharing a tmux with whoever else is on that socket.
 * The line says so, and names the socket tmux picked when none was chosen.
 */
test("the startup line says whether a server was already there, and which", () => {
  const facts = (
    server: object,
    environment: Record<string, string>,
    serverState: "absent" | "existing" = "absent",
  ): Parameters<typeof describeStartup>[0] =>
    ({
      caller: {},
      environment,
      policy: { excludeTools: new Set(), tools: new Set(), toolsets: new Set(["inspect"]) },
      server,
      serverState,
      version: "0.0.0",
    }) as unknown as Parameters<typeof describeStartup>[0];

  const absent = describeStartup(facts({ socketName: "agent" }, {}));
  const existing = describeStartup(facts({ socketName: "agent" }, {}, "existing"));

  expect(absent).toContain("serving agent,");
  expect(existing).toContain("serving existing agent,");
  expect(absent).not.toEqual(existing);
  expect(
    describeStartup({ ...facts({ socketName: "agent" }, {}), startedSession: "work" }),
  ).toContain(", 0 exclusions, started session work");

  // With no socket chosen the line names the one tmux picks.
  expect(describeStartup(facts({}, {}))).toContain("serving default,");
  expect(describeStartup(facts({}, { TMUX: "/tmp/tmux-1000/work,123,0" }))).toContain(
    "serving /tmp/tmux-1000/work,",
  );
  expect(
    describeStartup(facts({ socketName: "agent" }, { TMUX: "/tmp/tmux-1000/work,123,0" })),
  ).toContain("serving agent,");
});

test("the startup line names the server of the pane it was launched from", () => {
  const facts = {
    caller: {
      paneId: "%0",
      socketPath: "/tmp/tmux-1000/work",
    },
    environment: {},
    policy: { excludeTools: new Set(), tools: new Set(), toolsets: new Set(["inspect"]) },
    server: { socketName: "agent" },
    serverState: "existing",
    version: "0.0.0",
  } as unknown as Parameters<typeof describeStartup>[0];

  expect(describeStartup(facts)).toMatch(/, from pane %0 on \/tmp\/tmux-1000\/work$/u);
  expect(describeStartup({ ...facts, caller: {} } as typeof facts)).not.toContain("from pane");
});

test("the server instructions name the server of the pane they were launched from", () => {
  const policy = { liveEnabled: true, tools: new Set() } as never;
  const attached = buildInstructions(policy, {
    paneId: "%0",
    socketPath: "/tmp/tmux-1000/work",
  } as never);

  expect(attached).toContain("launched from tmux pane %0 on the server at /tmp/tmux-1000/work;");
  expect(buildInstructions(policy, {} as never)).not.toContain("launched from");
});

test("describeStartupFailure falls back to the message for an unrecognized failure", () => {
  expect(describeStartupFailure(new TypeError("LIBTMUX_SOCKET_PATH must be absolute"), {})).toBe(
    "LIBTMUX_SOCKET_PATH must be absolute",
  );
  expect(describeStartupFailure("not an error", {})).toBe("not an error");
});

test.concurrent("resize_pane sets zoom state and list_panes reports corresponding geometry", async () => {
  await withServer(async (fixture) => {
    await withClient(fixture, async (client) => {
      const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return structured<T>(result);
      };
      const { paneId, windowId } = await call<{ paneId: string; windowId: string }>(
        "create_session",
        { name: "mcp-zoom", width: 80, height: 24 },
      );
      const right = await call<{ pane: { id: string } }>("split_window", {
        paneId,
        direction: "right",
      });
      const lower = await call<{ pane: { id: string } }>("split_window", {
        paneId: right.pane.id,
        direction: "below",
      });

      type Geometry = { id: string; left: number; top: number; width: number; height: number };
      const geometry = async (): Promise<Geometry[]> => {
        const reply = await client.callTool({
          name: "list_panes",
          arguments: { window: windowId },
        });
        const { panes } = structured<{ panes: Geometry[] }>(reply);
        expect(reply.isError).not.toBe(true);
        const text = JSON.stringify(reply.content);
        for (const pane of panes) {
          expect(text).toContain(`${pane.width}x${pane.height} at (${pane.left},${pane.top})`);
        }
        const native = await fixture.executeText([
          "list-panes",
          "-t",
          windowId,
          "-F",
          "#{pane_id} #{pane_left} #{pane_top} #{pane_width} #{pane_height}",
        ]);
        const views = panes.map(({ id, left, top, width, height }) => ({
          id,
          left,
          top,
          width,
          height,
        }));
        expect(
          views
            .map(({ id, left, top, width, height }) => [id, left, top, width, height].join(" "))
            .sort(),
        ).toEqual([...native.stdout].sort());
        return views;
      };

      const zoomed = async (): Promise<boolean> =>
        structured<{ window: { zoomed: boolean } }>(
          await client.callTool({
            arguments: { windowId },
            name: "get_window_info",
          }),
        ).window.zoomed;

      const setZoom = async (zoom: boolean): Promise<void> => {
        const answer = await client.callTool({
          arguments: { paneId: lower.pane.id, zoom },
          name: "resize_pane",
        });
        expect(answer.isError, JSON.stringify(answer)).not.toBe(true);
      };

      expect(await zoomed()).toBe(false);
      const tiled = await geometry();
      const lowerTiled = { id: lower.pane.id, left: 41, top: 13, width: 39, height: 11 };
      expect(tiled).toContainEqual(lowerTiled);
      const { pane } = await call<{ pane: Geometry }>("get_pane_info", { paneId: lower.pane.id });
      expect(pane).toMatchObject(lowerTiled);
      const { values } = await call<{ values: Record<string, string> }>("get_tmux_variables", {
        paneId: lower.pane.id,
        names: ["pane_left", "pane_top"],
      });
      expect(values).toEqual({ pane_left: "41", pane_top: "13" });

      await setZoom(true);
      expect(await zoomed()).toBe(true);
      const visible = await geometry();
      expect(visible).toContainEqual({ id: lower.pane.id, left: 0, top: 0, width: 80, height: 24 });
      expect(visible.filter(({ id }) => id !== lower.pane.id)).toEqual(
        tiled.filter(({ id }) => id !== lower.pane.id),
      );
      // A toggle would undo the first call; a state does not.
      await setZoom(true);
      expect(await zoomed()).toBe(true);

      await setZoom(false);
      expect(await zoomed()).toBe(false);
      expect(await geometry()).toEqual(tiled);
      await setZoom(false);
      expect(await zoomed()).toBe(false);

      // tmux unzooms before applying a size, so the two cannot both hold.
      const both = await client.callTool({
        arguments: { height: 5, paneId: lower.pane.id, zoom: true },
        name: "resize_pane",
      });
      expect(both.isError).toBe(true);
      expect(JSON.stringify(both)).toContain("zoom cannot be combined with a size");
    });
  });
}, 60_000);
