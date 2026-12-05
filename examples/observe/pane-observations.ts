import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Server } from "libtmux";
import { VersionTooLowError, WaitTimeoutError } from "libtmux/exc";

const shell = "env PS1='observe$ ' PROMPT_COMMAND= bash --noprofile --norc -i";
const markedShell =
  "env PS1='observe$ ' " +
  `PROMPT_COMMAND='s=$?; [ -n "$r" ] && ` +
  `printf "\\033]133;D;%s\\007" "$s"; r=1' ` +
  "bash --noprofile --norc -i";
const deadline = 5_000;

/** Observe owned panes and remove the private server after the last sample. */
export async function qualifyPaneObservations(
  tmuxBin = process.env.LIBTMUX_TEST_TMUX ?? "tmux",
) {
  const directory = await mkdtemp(join(tmpdir(), "ltx-pane-observe-"));
  const server = new Server({
    socketPath: join(directory, "tmux"),
    tmuxBin,
    configFile: "/dev/null",
  });
  try {
    const session = await server.newSession({ shellCommand: markedShell });
    const pane = session.activePane;
    const window = session.activeWindow;
    if (!pane || !window) throw new Error("the fixture needs its first pane");
    const before = await server.snapshot();
    const version = (await server.version()).raw;
    const host = {
      runtime: process.versions.bun
        ? `Bun ${process.versions.bun}`
        : `Node ${process.version}`,
      platform: process.platform,
      arch: process.arch,
      locale: process.env.LC_ALL ?? process.env.LANG,
      encoding: "UTF-8",
      transport: "local tmux",
      tmux: version,
      daemon: before.daemonIdentity,
      inputPolicy:
        "Bash prompt, literal input for the echo check; " +
        "Enter submits a command",
      evidence: {
        screen: "capture-pane",
        output: "decoded control mode",
        completion: "OSC 133 D",
      },
      shell: "bash --noprofile --norc -i",
      timeoutMs: deadline,
    };
    if (!(await server.versionAtLeast("3.8"))) {
      try {
        await pane.waitForCommand({ send: "true", timeoutMs: deadline });
      } catch (error) {
        if (error instanceof VersionTooLowError)
          return { ...host, refusal: error.name };
        throw error;
      }
      throw new Error(
        "this daemon unexpectedly accepted a command-completion wait",
      );
    }

    await pane.waitForText("observe$", { timeoutMs: deadline });
    const stream = server.watch({ target: session.id, bufferSize: 64 });
    let received = "";
    const start = Date.now();
    const drain = (async () => {
      for await (const event of stream) {
        if (event.kind === "output" && event.paneId === pane.id)
          received = (received + event.data).slice(-16_384);
      }
    })();
    try {
      await stream.ready();
      await pane.sendKeys("printf EchoBeforeEnter", {
        enter: false,
        literal: true,
      });
      const echoed = await pane.waitForText("printf EchoBeforeEnter", {
        timeoutMs: deadline,
      });
      await pane.sendKeys("C-u", { enter: false });
      await pane.sendKeys(
        "printf '\\033[2J\\033[HOBS-%s\\r\\033[K%s\\n' ERASED after-clear",
      );
      await pane.waitForText(/^after-clear$/u, { timeoutMs: deadline });
      const afterErase = await pane.capture();
      const markedExitCode = await pane.waitForCommand({
        send: "(exit 7)",
        timeoutMs: deadline,
      });

      await window.setOption("window-size", "manual");
      await window.resize({ height: 14, width: 32 });
      await pane.sendKeys("printf '\\033[2J\\033[H%050d\\n' 7");
      await pane.waitForText(/0{15}7$/u, { timeoutMs: deadline });
      const narrow = await pane.capture();
      await window.resize({ height: 14, width: 72 });
      await pane.waitForText(/^0{49}7$/u, { timeoutMs: deadline });

      const unmarked = (
        await session.newWindow({ name: "plain", shellCommand: shell })
      ).activePane;
      if (!unmarked) throw new Error("missing plain shell");
      await unmarked.waitForText("observe$", { timeoutMs: deadline });
      let unmarkedTimedOut = false;
      try {
        await unmarked.waitForCommand({
          send: "printf 'plain-%s\\n' output",
          timeoutMs: 500,
        });
      } catch (error) {
        if (!(error instanceof WaitTimeoutError)) throw error;
        unmarkedTimedOut = true;
      }
      await unmarked.waitForText(/^plain-output$/u, { timeoutMs: deadline });

      const screen = (
        await session.newWindow({
          name: "redraw",
          shellCommand:
            "printf '\\033[?1049h\\033[Hframe-one'; IFS= read -r key; " +
            "printf '\\033[2J\\033[Hframe-two'; IFS= read -r key",
        })
      ).activePane;
      if (!screen) throw new Error("missing full-screen fixture");
      await screen.waitForText("frame-one", { timeoutMs: deadline });
      await screen.sendKeys("Enter", { enter: false });
      await screen.waitForText("frame-two", { timeoutMs: deadline });
      const final = await screen.capture();
      const observed = await pane.refreshed();
      return {
        ...host,
        refusal: undefined,
        pane: pane.id,
        width: observed.width,
        height: observed.height,
        foreground: {
          nativeFormat: "pane_current_command",
          value: observed.currentCommand ?? null,
        },
        startMs: start,
        endMs: Date.now(),
        dropped: stream.dropped,
        cases: {
          echoBeforeEnter: echoed.includes("printf EchoBeforeEnter"),
          erasedOnScreen: !afterErase.some((line) =>
            line.includes("OBS-ERASED"),
          ),
          erasedInStream: received.includes("OBS-ERASED"),
          markedExitCode,
          unmarkedTimedOut,
          redraw:
            final.some((line) => line.includes("frame-two")) &&
            !final.some((line) => line.includes("frame-one")),
          reflow: !narrow.some((line) => /^0{49}7$/u.test(line)),
        },
      };
    } finally {
      await stream.close();
      await drain;
    }
  } finally {
    try {
      if (await server.isAlive()) await server.kill();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(JSON.stringify(await qualifyPaneObservations(), null, 2));
}
