import { stripVTControlCharacters } from "node:util";
import { LibTmuxError, TmuxObjectNotFoundError, TmuxServerRestartedError } from "../../errors.js";
import type { Pane } from "../../pane.js";
import {
  runFramedShellCommand,
  shellCommandSupport,
  type CommandTranscript,
  type ShellCommandOptions,
  type ShellCommandResult,
} from "../../shell-command.js";
import type { AbortLike } from "../../types.js";
import { runtimeForHandle } from "../runtime/live_handle.js";
import { isServerGone } from "./command.js";

const TRANSCRIPT_BYTES = 256 * 1024;
// eslint-disable-next-line no-control-regex -- OSC is bounded by terminal control bytes.
const OSC_133_END = /\u001b\]133;D(?:;\d+)?(?:\u0007|\u001b\\)/u;

async function openTranscript(pane: Pane, signal: AbortLike) {
  const target = pane.format.session_id;
  if (target === null) return undefined;
  const events = pane.server.watch({ signal, target });
  try {
    await events.ready();
  } catch {
    await events[Symbol.asyncDispose]();
    return undefined;
  }

  const parts: Buffer[] = [];
  let bytes = 0;
  let missedBytes = 0;
  let ended = false;
  let changed: (() => void) | undefined;
  const consuming = (async () => {
    try {
      for await (const event of events) {
        if (event.kind !== "output" || event.paneId !== pane.id) continue;
        const data = Buffer.from(event.data, "utf8");
        parts.push(data);
        bytes += data.length;
        while (bytes > TRANSCRIPT_BYTES) {
          const first = parts[0];
          if (first === undefined) break;
          let cut = bytes - TRANSCRIPT_BYTES;
          while (cut < first.length && ((first[cut] ?? 0) & 0xc0) === 0x80) cut++;
          const removed = Math.min(cut, first.length);
          bytes -= removed;
          missedBytes += removed;
          if (removed === first.length) parts.shift();
          else parts[0] = first.subarray(removed);
        }
        changed?.();
      }
    } catch {
      // The live connection can close while the pane still has its rendered history.
    } finally {
      ended = true;
      changed?.();
    }
  })();
  const transcript: CommandTranscript = {
    changed: (timeoutMs, stop) => {
      if (ended || stop?.aborted === true) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const wake = (): void => {
          changed = undefined;
          clearTimeout(timer);
          stop?.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, timeoutMs);
        changed = wake;
        stop?.addEventListener("abort", wake, { once: true });
      });
    },
    ended: () => ended || events.dropped !== 0,
    read: () => {
      const raw = Buffer.concat(parts, bytes).toString("utf8");
      return {
        incomplete: events.dropped !== 0,
        missedBytes,
        osc133CompletionSeen: OSC_133_END.test(raw),
        text: stripVTControlCharacters(raw),
      };
    },
  };
  return {
    transcript,
    close: async (): Promise<void> => {
      await events[Symbol.asyncDispose]();
      await consuming;
    },
  };
}

async function paneStatus(pane: Pane, signal: AbortLike) {
  const [line = ""] = await pane.cmd(
    "display-message",
    [
      "-p",
      [
        "#{pane_id}",
        "#{pane_dead}",
        "#{pane_in_mode}",
        "#{pane_input_off}",
        "#{synchronize-panes}",
        "#{pane_current_command}",
      ].join("\t"),
    ],
    { signal },
  );
  const [id, dead, mode, inputOff, synchronize, command] = line.split("\t");
  return {
    command,
    gone: id !== pane.id || dead === "1",
    acceptsInput: mode === "0" && inputOff === "0",
    synchronize: synchronize === "1",
  };
}

/** Run a framed command with Core's pane guards and owned observation. */
export async function runPaneShell(
  pane: Pane,
  command: string,
  options: ShellCommandOptions = {},
): Promise<ShellCommandResult> {
  const runtime = runtimeForHandle(pane);
  const local = runtime.engine === undefined;
  let observed: Awaited<ReturnType<typeof openTranscript>>;
  try {
    const {
      pending: _pending,
      settled: _settled,
      ...result
    } = await runFramedShellCommand(pane, command, options, {
      beforeDispatch: async (signal) => {
        const status = await paneStatus(pane, signal);
        if (status.gone) {
          throw new TmuxObjectNotFoundError({ obj_id: pane.id, obj_key: "pane_id" });
        }
        if (!status.acceptsInput) {
          throw new LibTmuxError(`${pane.id} is not accepting shell input.`);
        }
        const shell = shellCommandSupport(status.command);
        if (shell.kind !== "supported") {
          throw new LibTmuxError(
            `${pane.id} is running ${shell.name || "an unknown program"}. Run the command in a supported POSIX shell pane.`,
          );
        }
        if (status.synchronize) {
          throw new LibTmuxError(
            `${pane.id} has synchronize-panes enabled. Disable it before running a framed command.`,
          );
        }
        return pane;
      },
      checkPane: async (signal) => {
        try {
          return (await paneStatus(pane, signal)).gone ? "gone" : "alive";
        } catch (error) {
          return isServerGone(error) || error instanceof TmuxServerRestartedError
            ? "gone"
            : "unknown";
        }
      },
      dispatch: async (target, line, request) => {
        await target.cmd("send-keys", ["-l", "--", `${line}\n`], request);
      },
      openTranscript: async (signal) => {
        if (local) observed = await openTranscript(pane, signal);
        return observed?.transcript;
      },
    });
    return result;
  } finally {
    await observed?.close();
  }
}
