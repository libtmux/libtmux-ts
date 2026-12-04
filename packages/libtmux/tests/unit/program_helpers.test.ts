import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { constants } from "node:os";
import { fileURLToPath } from "node:url";
import { eventFields } from "../../src/_internal/operations/events.js";
import { signalName } from "../../src/_internal/operations/program.js";
import { MarkFilter, markSequences } from "../../src/_internal/operations/program_stream.js";

const PROGRAM = fileURLToPath(
  new URL("../../src/_internal/operations/program.ts", import.meta.url),
);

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

/** The check spawns a Bun child, which the Node lane cannot; the timer behaves alike on both. */
const testOnBun = typeof Bun === "undefined" ? test.skip : test;

describe("program sleeps", () => {
  // An armed timer keeps a script alive after wait() has returned.
  testOnBun(
    "leave no timer behind once woken",
    async () => {
      const started = performance.now();
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { sleep } from ${JSON.stringify(PROGRAM)}; const wake = new AbortController(); queueMicrotask(() => wake.abort()); await sleep(60_000, wake.signal);`,
        ],
        { stderr: "inherit", stdout: "ignore" },
      );
      expect(await child.exited).toBe(0);
      expect(performance.now() - started).toBeLessThan(30_000);
    },
    40_000,
  );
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
