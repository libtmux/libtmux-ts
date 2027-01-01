import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { constants } from "node:os";
import { eventFields } from "../../src/_internal/operations/events.js";
import { signalName } from "../../src/_internal/operations/program.js";
import { startRenewal } from "../../src/_internal/operations/program_lease.js";
import { MarkFilter, markSequences } from "../../src/_internal/operations/program_stream.js";
import { TmuxConnection } from "../../src/_internal/runtime/connection.js";
import { createRuntimeContext } from "../../src/_internal/runtime/context.js";
import type { ConnectionAlias, DaemonEpoch } from "../../src/common.js";
import { TmuxServerRestartedError } from "../../src/errors.js";
import { builtModuleUrl, runModule } from "../support/runtime_build.js";

describe("program signal names", () => {
  // tmux writes sys_signame (`term`) where the platform has it, as BSD and macOS
  // do, and the bare number (`15`) where it does not, as glibc does.
  test("reads both the name and the number tmux may report", () => {
    expect(signalName("term")).toBe("SIGTERM");
    expect(signalName("TERM")).toBe("SIGTERM");
    expect(signalName(String(constants.signals.SIGKILL))).toBe("SIGKILL");
    expect(signalName("")).toBeNull();
  });

  test("keeps a number this platform has no name for", () => {
    expect(signalName("250")).toBe("250");
  });
});

describe("program sleeps", () => {
  test("leave no timer behind once woken", () => {
    // A timer left armed after the wake would keep the child alive past runModule's timeout.
    const result = runModule(`
      import { sleep } from ${JSON.stringify(builtModuleUrl("_internal/operations/program"))};
      const wake = new AbortController();
      const pending = sleep(60_000, wake.signal);
      wake.abort();
      await pending;
      process.stdout.write("awake");
    `);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toBe("awake");
  }, 10_000);
});

describe("event payloads", () => {
  // tmux prints each event's keys in sorted order, so `event` is not always first:
  // a command's `command_status` sorts before it.
  test("splits on the key order, whichever key sorts first", () => {
    const exits = [
      "event=pane-exited",
      "exit_status=3",
      "pane=%1",
      "event=pane-exited",
      "exit_status=7",
      "pane=%2",
    ];
    expect(Object.fromEntries(eventFields("pane-exited", exits) ?? [])).toEqual({
      event: "pane-exited",
      exit_status: "7",
      pane: "%2",
    });
    const commands = [
      "command_status=0",
      "event=pane-command-finished",
      "pane=%3",
      "command_status=4",
      "event=pane-command-finished",
      "pane=%1",
    ];
    expect(eventFields("pane-command-finished", commands)?.get("command_status")).toBe("4");
  });
  test("retains new keys and empty values in a line-framed record", () => {
    const rows = ["event=@probe", "last=", "unfamiliar=same=value", "value=next"];
    expect(Object.fromEntries(eventFields("@probe", rows) ?? [])).toEqual({
      event: "@probe",
      last: "",
      unfamiliar: "same=value",
      value: "next",
    });
    expect(eventFields("@probe", ["event=@probe", "last=hello", "between lines"])).toBeUndefined();
  });
});

describe("end marks", () => {
  const marks = markSequences("libtmux-ran-x");

  test("drop each mark wherever the pieces split it", () => {
    for (const mark of marks) {
      const written = Buffer.from([0xef, 0xbb, 0xbf, 0xe9, 0x0d, 0x0a]);
      const whole = Buffer.concat([written, mark]);
      for (let at = 0; at <= whole.length; at += 1) {
        const filter = new MarkFilter(marks);
        const bytes = Buffer.concat([
          filter.push(whole.subarray(0, at)),
          filter.push(whole.subarray(at)),
          filter.end(),
        ]);
        expect(bytes).toEqual(written);
        expect(filter.seen).toBe(true);
      }
    }
  });

  test("end what is passed on, so a child that writes on adds nothing", () => {
    for (const mark of marks) {
      const filter = new MarkFilter(marks);
      const whole = Buffer.concat([Buffer.from("last\r\n"), mark, Buffer.from("from a child")]);
      expect(filter.push(whole).toString()).toBe("last\r\n");
      expect(filter.push(Buffer.from("more"))).toHaveLength(0);
      expect(filter.end()).toHaveLength(0);
    }
  });

  test("hold back only what could start a mark", () => {
    const filter = new MarkFilter(marks);
    expect(filter.push(Buffer.from("Password: ")).toString()).toBe("Password: ");
    const readBuffer = Buffer.from("\x1b");
    expect(filter.push(readBuffer)).toHaveLength(0);
    readBuffer[0] = 0;
    expect(filter.push(Buffer.from("[0m")).toString()).toBe("\x1b[0m");
    expect(filter.seen).toBe(false);
  });
});

describe("program lease renewal", () => {
  test("stops renewing and aborts the watcher when readPane reports a daemon restart", async () => {
    let calls = 0;
    const runtime = createRuntimeContext({
      connection: new TmuxConnection({ executable: "tmux", socketName: "lease-restart" }),
      connectionAlias: "lease-restart" as ConnectionAlias,
      daemonEpoch: 0 as DaemonEpoch,
      transport: {
        execute() {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve({
              cmd: ["tmux"],
              exitCode: 1,
              signal: null,
              stderr: new TextEncoder().encode("can't find pane: %1\n"),
              stdout: new Uint8Array(),
            });
          }
          return Promise.reject(
            new TmuxServerRestartedError("restarted", { delivery: "not_started" }),
          );
        },
      },
    });
    const watcher = new AbortController();
    const lease = { ms: 30, token: 0, renewing: false, timer: undefined };
    startRenewal(
      {
        daemon: { pid: "42", startTime: "1700000000" },
        directory: undefined,
        keep: false,
        mark: "libtmux-ran-x",
        paneId: "%1",
        runtime,
        watcher,
      },
      lease,
    );
    try {
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(resolve, 100);
        watcher.signal.addEventListener("abort", () => {
          clearTimeout(deadline);
          resolve();
        });
      });
      expect(watcher.signal.aborted).toBe(true);
      expect(calls).toBe(2);
    } finally {
      clearInterval(lease.timer);
    }
  });
});
