import { expect, test } from "bun:test";
import { symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { deadlineMs, type TestServer } from "../../libtmux/src/_internal/test/testkit.js";
import { testControl } from "../../libtmux/tests/support/tmux_release.js";
import { serverFor, structured, withClient, withServer } from "./support/server_harness.js";

/** The release of the tmux the fixture runs, as numbers. */
function release(version: string): readonly [number, number] {
  const match = /^(?:next-)?(\d+)\.(\d+)/u.exec(version);
  return [Number(match?.[1]), Number(match?.[2])];
}

const atLeast = (version: string, major: number, minor: number): boolean => {
  const [have, has] = release(version);
  return have > major || (have === major && has >= minor);
};

test("run_shell_command stages its script in a buffer only where one can be deleted by name", async () => {
  await withServer(async (fixture) => {
    const version = (await fixture.executeText(["display-message", "-p", "#{version}"])).stdout
      .join("")
      .trim();
    // load-buffer's after-hook marks that a script was staged.
    await fixture.executeText(["set-hook", "-g", "after-load-buffer", "set -g @staged yes"]);
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({ arguments: { name: "older-tmux" }, name: "create_session" }),
      );
      const run = structured<{ outcome: string; output: string }>(
        await client.callTool({
          arguments: { command: "printf 'ltx-older\\n'", paneId: created.paneId },
          name: "run_shell_command",
        }),
      );
      expect(run).toMatchObject({ outcome: "completed", output: "ltx-older" });
    });
    const staged = (await fixture.executeText(["show-options", "-gqv", "@staged"])).stdout
      .join("")
      .trim();
    expect(staged).toBe(atLeast(version, 3, 4) ? "yes" : "");
  });
}, 60_000);

test("wait_for_text polls the pane where the daemon cannot be watched", async () => {
  await withServer(async (fixture) => {
    const version = (await fixture.executeText(["display-message", "-p", "#{version}"])).stdout
      .join("")
      .trim();
    const live = atLeast(version, 3, 7) && process.env["LIBTMUX_MCP_LIVE"] !== "0";
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({ arguments: { name: "older-wait" }, name: "create_session" }),
      );
      await armWaitObserver(fixture, live);
      const waiting = client.callTool({
        arguments: { paneId: created.paneId, patterns: ["ltx-polled-ok"], timeoutMs: 5000 },
        name: "wait_for_text",
      });
      try {
        await waitUntilObserving(fixture, live);
        await fixture.executeText([
          "send-keys",
          "-t",
          created.paneId,
          "printf 'ltx-polled-%s\\n' ok",
          "Enter",
        ]);
        const waited = await waiting;
        expect(waited.isError).not.toBe(true);
        expect(JSON.stringify(waited.content)).toContain("ltx-polled-ok");
      } finally {
        await waiting.catch(() => undefined);
      }
    });
    // Below 3.7 nothing attached to watch it.
    if (!atLeast(version, 3, 7)) {
      const clients = (await fixture.executeText(["list-clients"])).stdout.join("");
      expect(clients).toBe("");
    }
  });
}, 60_000);

interface PolledWait {
  readonly cursor: string | null;
  readonly matched: string | null;
  readonly outcome: string;
  readonly output: string;
}

async function withPollingShell(body: (client: Client, paneId: string) => Promise<void>) {
  await withServer(async (fixture) => {
    await fixture.executeText(["set-option", "-g", "default-command", "exec /bin/sh"]);
    await withClient(
      fixture,
      async (client) => {
        const created = structured<{ paneId: string }>(
          await client.callTool({
            arguments: { height: 24, name: "poll-echo", width: 80 },
            name: "create_session",
          }),
        );
        await body(client, created.paneId);
      },
      { LIBTMUX_MCP_LIVE: "0" },
    );
  });
}

async function sendLiteral(client: Client, paneId: string, keys: string): Promise<void> {
  const sent = await client.callTool({
    arguments: { enter: true, keys, literal: true, paneId },
    name: "send_keys",
  });
  expect(structured<{ sent: boolean }>(sent).sent).toBe(true);
}

async function waitByPolling(
  client: Client,
  paneId: string,
  patterns: readonly string[],
  timeoutMs: number,
  regex = false,
): Promise<PolledWait> {
  const result = await client.callTool({
    arguments: { paneId, patterns, regex, timeoutMs },
    name: "wait_for_text",
  });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return structured<PolledWait>(result);
}

test("polling reports a failed first capture instead of matching old output", async () => {
  await withServer(async (fixture) => {
    const admin = serverFor(fixture);
    const session = await admin.newSession({
      name: "poll",
      shellCommand: "printf ready; exec cat",
    });
    const pane = session.windows.one().panes.one();
    await pane.waitForText("ready", { timeoutMs: 3_000 });
    await admin.setHook(
      "after-capture-pane",
      "set-hook -gu after-capture-pane ; show-options -g @missing",
    );
    await withClient(
      fixture,
      async (client) => {
        const first = await client.callTool({
          arguments: { paneId: pane.id, patterns: ["ready"], timeoutMs: 300 },
          name: "wait_for_text",
        });
        expect(first.isError, JSON.stringify(first)).toBe(true);
        expect(first.structuredContent).toBeUndefined();
        expect(await waitByPolling(client, pane.id, ["ready"], 300)).toMatchObject({
          matched: null,
          outcome: "timed_out",
        });
      },
      { LIBTMUX_MCP_LIVE: "0" },
    );
  });
}, 10_000);

for (const waitFirst of [true, false]) {
  test(`polling matches output when the wait starts ${waitFirst ? "before" : "after"} sending the command`, async () => {
    await withPollingShell(async (client, paneId) => {
      const marker = "LTX_POLL_OUTPUT";
      const wait = () => waitByPolling(client, paneId, [marker], 4_000);
      const send = () => sendLiteral(client, paneId, `sleep 1; echo ${marker}`);
      let waiting: Promise<PolledWait>;
      if (waitFirst) {
        waiting = wait();
        await send();
      } else {
        await send();
        waiting = wait();
      }
      const result = await waiting;
      expect(result).toMatchObject({ cursor: null, matched: marker, outcome: "matched" });
      expect(result.output.split("\n")).toContain(marker);
    });
  }, 15_000);
}

test("a polling timeout tells the caller to omit the cursor on retry", async () => {
  await withPollingShell(async (client, paneId) => {
    const marker = "LTX_RETRY";
    const timeout = await client.callTool({
      arguments: { paneId, patterns: [marker], timeoutMs: 150 },
      name: "wait_for_text",
    });
    expect(structured<PolledWait>(timeout)).toMatchObject({ cursor: null, outcome: "timed_out" });
    expect(JSON.stringify(timeout.content)).toContain("omit cursor");
    expect(JSON.stringify(timeout.content)).not.toContain("cursor=null");

    const retry = waitByPolling(client, paneId, [marker], 4000);
    await sendLiteral(client, paneId, "sleep 1; printf 'LTX_%s\\n' RETRY");
    expect(await retry).toMatchObject({ cursor: null, matched: marker, outcome: "matched" });
  });
}, 15_000);

test("polling times out when a submitted command echoes a marker but prints nothing", async () => {
  await withPollingShell(async (client, paneId) => {
    const marker = "LTX_POLL_SILENT";
    const waiting = waitByPolling(client, paneId, [marker], 1_500);
    await sendLiteral(client, paneId, `sleep 3; : ${marker}`);
    const result = await waiting;
    expect(result).toMatchObject({ cursor: null, matched: null, outcome: "timed_out" });
    expect(result.output).toContain(`sleep 3; : ${marker}`);
  });
}, 15_000);

for (const regex of [false, true]) {
  test(`polling matches a second identical line only after it is printed (${regex ? "regex" : "literal"})`, async () => {
    await withPollingShell(async (client, paneId) => {
      const line = "LTX_POLL_REPEATED";
      const pattern = regex ? "LTX_POLL_REPEATE[D]" : line;
      const waiting = waitByPolling(client, paneId, [pattern], 4_000, regex);
      await sendLiteral(
        client,
        paneId,
        "printf 'LTX_POLL_%s\\n' REPEATED; sleep 2; printf 'LTX_POLL_%s\\n' REPEATED",
      );
      const first = await waiting;
      expect(first).toMatchObject({ cursor: null, matched: pattern, outcome: "matched" });
      expect(first.output.split("\n").filter((row) => row === line)).toHaveLength(1);

      const second = await waitByPolling(client, paneId, [pattern], 4_000, regex);
      expect(second).toMatchObject({ cursor: null, matched: pattern, outcome: "matched" });
      expect(second.output.split("\n").filter((row) => row === line)).toHaveLength(2);
    });
  }, 15_000);
}

interface PollingScreen {
  readonly client: Client;
  readonly paneId: string;
  readonly draw: (text: string) => Promise<void>;
  readonly sampled: () => Promise<void>;
}

async function waitForCapture(fixture: TestServer, reset = true): Promise<void> {
  if (reset) await fixture.executeText(["set-option", "-g", "@poll-sampled", "pending"]);
  const deadline = performance.now() + deadlineMs(5_000);
  do {
    // eslint-disable-next-line no-await-in-loop -- each check follows the last capture.
    const observed = await fixture.executeText(["show-option", "-gqv", "@poll-sampled"]);
    if (observed.stdout[0] === "observed") return;
    // eslint-disable-next-line no-await-in-loop -- pace checks of the native hook.
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("the polling wait did not capture the pane");
}

async function armWaitObserver(fixture: TestServer, live: boolean): Promise<void> {
  if (live) {
    await fixture.executeText(["set-option", "-gu", "@wait-ready"]).catch(() => undefined);
    await fixture.executeText([
      "set-hook",
      "-g",
      "after-display-message",
      "if-shell -F '#{session_attached}' 'set-option -g @wait-ready yes'",
    ]);
    return;
  }
  await fixture.executeText([
    "set-hook",
    "-g",
    "after-capture-pane",
    "set-option -g @poll-sampled observed",
  ]);
  await fixture.executeText(["set-option", "-g", "@poll-sampled", "pending"]);
}

async function waitUntilObserving(fixture: TestServer, live: boolean): Promise<void> {
  if (!live) {
    await waitForCapture(fixture, false);
    return;
  }
  const deadline = performance.now() + 5_000;
  do {
    // eslint-disable-next-line no-await-in-loop -- each poll checks attach and identity read.
    const clients = (await fixture.executeText(["list-clients", "-F", "#{client_name}"])).stdout
      .join("")
      .trim();
    // eslint-disable-next-line no-await-in-loop -- check hook flag set by readServerAuthority.
    const ready = (await fixture.executeText(["show-option", "-gqv", "@wait-ready"])).stdout
      .join("")
      .trim();
    if (clients !== "" && ready === "yes") return;
    // eslint-disable-next-line no-await-in-loop -- pace checks of the native attach.
    await delay(10);
  } while (performance.now() < deadline);
  throw new Error("the live wait did not attach and read server authority");
}

function isLiveMode(version: string): boolean {
  return atLeast(version, 3, 7) && process.env["LIBTMUX_MCP_LIVE"] !== "0";
}

async function withPollingScreen(
  limit: number,
  body: (screen: PollingScreen) => Promise<void>,
): Promise<void> {
  await withServer(async (fixture) => {
    await fixture.executeText(["set-option", "-g", "default-command", "exec sleep 25"]);
    await fixture.executeText([
      "set-hook",
      "-g",
      "after-capture-pane",
      "set-option -g @poll-sampled observed",
    ]);
    await withClient(
      fixture,
      async (client) => {
        const { paneId } = structured<{ paneId: string }>(
          await client.callTool({
            arguments: { height: 4, name: "poll-screen", width: 140 },
            name: "create_session",
          }),
        );
        const tty = (
          await fixture.executeText(["display-message", "-p", "-t", paneId, "#{pane_tty}"])
        ).stdout[0];
        if (tty === undefined || !tty.startsWith("/dev/pts/"))
          throw new Error("missing fixture PTY");
        // An external producer can write its own PTY without creating an MCP input record.
        await body({
          client,
          paneId,
          draw: (text) => writeFile(tty, text),
          sampled: () => waitForCapture(fixture),
        });
      },
      { LIBTMUX_MCP_LIVE: "0", LIBTMUX_MCP_MAX_RESULT_LINES: String(limit) },
    );
  });
}

for (const copies of [1, 2]) {
  test(`polling removes ${String(copies)} submitted echoes and matches the next identical output row`, async () => {
    await withPollingScreen(copies + 1, async ({ client, paneId, draw, sampled }) => {
      const marker = "LTX_ECHO_REPLY";
      const firstRow = String(4 - copies);
      await draw(`\x1b[${firstRow};1H${"before\n".repeat(copies)}_\x1b[${firstRow};1H`);
      let settled = false;
      const waiting = waitByPolling(client, paneId, [marker], 5_000).then((result) => {
        settled = true;
        return result;
      });
      await sampled();
      await sampled();
      for (let sent = 0; sent < copies; sent += 1) {
        // eslint-disable-next-line no-await-in-loop -- each echo must be observed before the next send.
        await draw("\x1b[2K");
        // eslint-disable-next-line no-await-in-loop -- observe the real terminal echo of each send.
        await sendLiteral(client, paneId, marker);
        // eslint-disable-next-line no-await-in-loop -- let one capture normalize the new echo.
        await sampled();
        // eslint-disable-next-line no-await-in-loop -- the next poll confirms the prior one settled.
        await sampled();
        expect(settled).toBe(false);
      }
      await draw(marker);
      const reply = await waiting;
      expect(reply).toMatchObject({ cursor: null, matched: marker, outcome: "matched" });
      expect(reply.output.split("\n")).toEqual(Array<string>(copies + 1).fill(marker));
    });
  }, 15_000);
}

test("polling without patterns observes the second copy of a long output line", async () => {
  await withPollingScreen(2, async ({ client, paneId, draw, sampled }) => {
    const line = `LTX-STATUS${"abcdefghij".repeat(8)}`;
    await draw(`\x1b[3;1H${line}`);
    const waiting = client.callTool({
      arguments: { paneId, timeoutMs: 2_000 },
      name: "wait_for_text",
    });
    await sampled();
    await sampled();
    await draw(`\n${line}`);
    expect(structured<PolledWait>(await waiting)).toMatchObject({
      cursor: null,
      matched: line.slice(-80),
      outcome: "matched",
      output: `${line}\n${line}`,
    });
  });
}, 15_000);

test("polling without patterns returns a whole character on an emoji redraw", async () => {
  await withPollingScreen(2, async ({ client, paneId, draw, sampled }) => {
    await draw("\x1b[4;1H😀");
    const waiting = client.callTool({
      arguments: { paneId, timeoutMs: 2_000 },
      name: "wait_for_text",
    });
    await sampled();
    await sampled();
    await draw("\x1b[4;1H😃");
    expect(structured<PolledWait>(await waiting)).toMatchObject({
      matched: "😃",
      outcome: "matched",
    });
  });
}, 15_000);

test("polling ignores an old row that scrolls into a regex anchor", async () => {
  await withPollingScreen(2, async ({ client, paneId, draw, sampled }) => {
    await draw("\x1b[3;1Habove\nSTICKY");
    const waiting = waitByPolling(client, paneId, ["^STICKY"], 2_000, true);
    await sampled();
    await sampled();
    await draw("\nprogress");
    expect(await waiting).toMatchObject({
      cursor: null,
      matched: null,
      outcome: "timed_out",
      output: "STICKY\nprogress",
    });
  });
}, 15_000);

test(
  "polling matches a regex alternative after discounting an echo on the same row",
  async () => {
    await withPollingScreen(2, async ({ client, paneId, draw, sampled }) => {
      await draw("\x1b[4;1H");
      // The first pattern wins if the poller leaves the echoed input in the text it searches.
      const waiting = waitByPolling(
        client,
        paneId,
        ["DRAFT ACK", "DRAFT ACK|ACK"],
        deadlineMs(8_000),
        true,
      );
      await sampled();
      await sampled();
      const sent = await client.callTool({
        arguments: { enter: false, keys: "DRAFT", literal: true, paneId },
        name: "send_keys",
      });
      expect(structured<{ sent: boolean }>(sent).sent).toBe(true);
      await sampled();
      await sampled();
      await draw(" ACK");
      expect(await waiting).toMatchObject({
        cursor: null,
        matched: "DRAFT ACK|ACK",
        outcome: "matched",
        output: "\nDRAFT ACK",
      });
    });
  },
  deadlineMs(15_000),
);

test("wait_for_text joins wrapped rows when it polls, as the control path does", async () => {
  await withServer(async (fixture) => {
    const version = (await fixture.executeText(["display-message", "-p", "#{version}"])).stdout
      .join("")
      .trim();
    const live = isLiveMode(version);
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({ arguments: { name: "older-wrap" }, name: "create_session" }),
      );
      await fixture.executeText(["resize-window", "-t", created.paneId, "-x", "80"]);
      const width = (
        await fixture.executeText(["display-message", "-p", "-t", created.paneId, "#{pane_width}"])
      ).stdout
        .join("")
        .trim();
      expect(width).toBe("80");
      // The whole token is wider than the pane, so no single row holds it.
      const token = `ltx-wrap-${"0".repeat(70)}END`;
      await armWaitObserver(fixture, live);
      const waiting = client.callTool({
        arguments: { paneId: created.paneId, patterns: [token], timeoutMs: 8000 },
        name: "wait_for_text",
      });
      try {
        await waitUntilObserving(fixture, live);
        await fixture.executeText([
          "send-keys",
          "-t",
          created.paneId,
          "printf 'ltx-wrap-%s%s\\n' \"$(printf '%070d' 0)\" END",
          "Enter",
        ]);
        const waited = await waiting;
        expect(structured<{ outcome: string }>(waited).outcome).toBe("matched");
      } finally {
        await waiting.catch(() => undefined);
      }
    });
  });
}, 60_000);

test("losing the tmux executable during a wait does not mean the pane died", async () => {
  await withServer(async (fixture) => {
    const binary = join(dirname(fixture.socketPath), "wait-tmux");
    await symlink(fixture.tmuxExecutable, binary);
    await fixture.executeText([
      "set-hook",
      "-g",
      "after-capture-pane",
      "set-option -g @poll-sampled observed",
    ]);
    await withClient(
      fixture,
      async (client) => {
        const { paneId } = structured<{ paneId: string }>(
          await client.callTool({ arguments: { name: "still-alive" }, name: "create_session" }),
        );
        const waiting = client.callTool({
          arguments: { paneId, patterns: ["ltx-never-printed"], timeoutMs: 12_000 },
          name: "wait_for_text",
        });
        await waitForCapture(fixture);
        await waitForCapture(fixture);
        await unlink(binary);
        const result = await waiting;
        expect(
          (await fixture.executeText(["list-panes", "-a", "-F", "#{pane_id}"])).stdout,
        ).toContain(paneId);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(JSON.stringify(result.content)).toContain(binary);
      },
      { LIBTMUX_MCP_LIVE: "0", LIBTMUX_TMUX_BIN: binary },
    );
  });
}, 60_000);

test("wait_for_text reports a pane killed mid-wait as pane_died, whichever path waits", async () => {
  await withServer(async (fixture) => {
    const version = (await fixture.executeText(["display-message", "-p", "#{version}"])).stdout
      .join("")
      .trim();
    const live = isLiveMode(version);
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({ arguments: { name: "older-died" }, name: "create_session" }),
      );
      // A second pane keeps the session, as the one that dies is not the last.
      await fixture.executeText(["split-window", "-d", "-t", created.paneId]);
      await armWaitObserver(fixture, live);
      const waiting = client.callTool({
        arguments: { paneId: created.paneId, patterns: ["ltx-never-printed"], timeoutMs: 12000 },
        name: "wait_for_text",
      });
      try {
        await waitUntilObserving(fixture, live);
        await fixture.executeText(["kill-pane", "-t", created.paneId]);
        const waited = await waiting;
        expect(waited.isError).not.toBe(true);
        expect(structured<{ outcome: string }>(waited).outcome).toBe("pane_died");
      } finally {
        await waiting.catch(() => undefined);
      }
    });
  });
}, 60_000);

test("wait_for_text reports pane_died with the output so far when the server is killed mid-wait", async () => {
  await withServer(async (fixture) => {
    const version = (await fixture.executeText(["display-message", "-p", "#{version}"])).stdout
      .join("")
      .trim();
    const live = isLiveMode(version);
    await withClient(fixture, async (client) => {
      const created = structured<{ paneId: string }>(
        await client.callTool({ arguments: { name: "server-gone" }, name: "create_session" }),
      );
      await armWaitObserver(fixture, live);
      const waiting = client.callTool({
        arguments: { paneId: created.paneId, patterns: ["ltx-never-printed"], timeoutMs: 12000 },
        name: "wait_for_text",
      });
      try {
        await waitUntilObserving(fixture, live);
        await fixture.executeText([
          "send-keys",
          "-t",
          created.paneId,
          "printf 'ltx-before-kill\\n'",
          "Enter",
        ]);
        const deadline = performance.now() + 5_000;
        let seen = false;
        while (performance.now() < deadline) {
          // eslint-disable-next-line no-await-in-loop -- poll until the pane prints the marker.
          const cap = await fixture.executeText(["capture-pane", "-p", "-t", created.paneId]);
          if (cap.stdout.join("\n").includes("ltx-before-kill")) {
            seen = true;
            break;
          }
          // eslint-disable-next-line no-await-in-loop -- pace checks of the pane screen.
          await delay(10);
        }
        expect(seen).toBe(true);
        if (!live) await waitForCapture(fixture);
        await fixture.executeText(["kill-server"]).catch(() => undefined);
        const waited = await waiting;
        expect(waited.isError).not.toBe(true);
        expect(structured<{ outcome: string }>(waited).outcome).toBe("pane_died");
        expect(JSON.stringify(waited.content)).toContain("ltx-before-kill");
      } finally {
        await waiting.catch(() => undefined);
      }
    });
  });
}, 60_000);

// The stream ending is not the pane ending: the caller is told to start again,
// which is right while the pane is still there to be read.
testControl(
  "wait_for_text reports a dropped stream as stream_lost while its pane survives",
  async () => {
    await withServer(async (fixture) => {
      await withClient(fixture, async (client) => {
        const created = structured<{ paneId: string }>(
          await client.callTool({ arguments: { name: "stream-drop" }, name: "create_session" }),
        );
        const waiting = client.callTool({
          arguments: { paneId: created.paneId, patterns: ["ltx-never-printed"], timeoutMs: 12000 },
          name: "wait_for_text",
        });
        try {
          // The wait holds the only control client; detaching it drops the stream.
          let clients = "";
          for (let tries = 0; clients === "" && tries < 50; tries += 1) {
            // eslint-disable-next-line no-await-in-loop -- each look follows the last.
            await new Promise((resolve) => setTimeout(resolve, 100));
            // eslint-disable-next-line no-await-in-loop -- each look follows the last.
            clients = (await fixture.executeText(["list-clients", "-F", "#{client_name}"])).stdout
              .join("")
              .trim();
          }
          expect(clients).not.toBe("");
          await fixture.executeText(["detach-client", "-t", clients.split("\n")[0] as string]);
          const waited = await waiting;
          expect(waited.isError).not.toBe(true);
          expect(structured<{ outcome: string }>(waited).outcome).toBe("stream_lost");
          const alive = (
            await fixture.executeText(["display-message", "-p", "-t", created.paneId, "#{pane_id}"])
          ).stdout
            .join("")
            .trim();
          expect(alive).toBe(created.paneId);
        } finally {
          await waiting.catch(() => undefined);
        }
      });
    });
  },
  60_000,
);
