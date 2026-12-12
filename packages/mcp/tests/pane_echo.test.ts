/**
 * Fast, tmux-free coverage of `pane_echo.ts`'s key model, word-boundary
 * removal, TTL/cap bounds, and server-identity keying. The real-tmux
 * scenarios (S1-S6 from the echo contract) live in `echo_contract.test.ts`;
 * this is the inner loop for the logic those scenarios exercise end to end.
 */
import { expect, spyOn, test } from "bun:test";
import type { Pane } from "libtmux";
import {
  liveEcho,
  noteKeyDispatch,
  noteLiteralWrite,
  pruneDeadPanes,
  withoutEcho,
  withoutEchoes,
  type PaneServerIdentity,
} from "../src/pane_echo.js";
import { dispatchPaneKeys } from "../src/pane_input.js";
import { PollingScreen } from "../src/poll_screen.js";

const identity: PaneServerIdentity = {
  pid: "4242",
  socketPath: "/tmp/pane-echo-test.sock",
  startTime: "1000",
};

let paneCounter = 0;
function freshPane(): string {
  paneCounter += 1;
  return `%pane-echo-test-${String(paneCounter)}`;
}

test("withoutEcho removes only whole-word occurrences", () => {
  expect(withoutEcho("$ ready", "y")).toBe("$ ready");
  expect(withoutEcho("$ y", "y")).toBe("$ ");
  expect(withoutEcho("uid=1000", "id")).toBe("uid=1000");
  expect(withoutEcho("$ id", "id")).toBe("$ ");
});

test("withoutEchoes removes every distinct echo, each as a whole unit", () => {
  expect(withoutEchoes("echo MARKER\nMARKER\n", ["echo MARKER"])).toBe("\nMARKER\n");
});

test("polling keeps a quiet submission masked after its record ages out", () => {
  const screen = new PollingScreen();
  const rows = ["DRAFT", "_"];
  const submission = { atMs: 1, text: "DRAFT\n" };

  screen.observe(rows, { pending: "DRAFT", recent: [] });
  screen.observe(rows, { pending: "", recent: [submission] });
  screen.observe(rows, { pending: "", recent: [] });

  const changed = screen.observe(["DRAFT", "ACK"], { pending: "", recent: [] });
  expect(changed.output).toBe("DRAFT\nACK");
  expect(changed.text).toBe("\nACK");
  expect(changed.excerpt()).toBe("ACK");
});

test("noteKeyDispatch tracks literal fallback text and clears on submit", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "echo MARKER", false);
  expect(liveEcho(pane, identity).pending).toBe("echo MARKER");
  noteKeyDispatch(pane, identity, "Enter", false);
  const after = liveEcho(pane, identity);
  expect(after.pending).toBe("");
  expect(after.recent).toEqual(["echo MARKER"]);
});

test("submitted lines stop masking output after ten elapsed seconds", () => {
  const pane = freshPane();
  const elapsed = spyOn(performance, "now").mockReturnValue(0);
  try {
    noteKeyDispatch(pane, identity, "echo one", true);
    noteLiteralWrite(pane, identity, "echo two", true);
    expect(liveEcho(pane, identity).recent).toEqual(["echo one", "echo two\n"]);

    elapsed.mockReturnValue(10_001);
    expect(liveEcho(pane, identity).recent).toEqual([]);
  } finally {
    elapsed.mockRestore();
  }
});

test("BSpace erases exactly, including overflow into an earlier call's text", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "xMARKER", false);
  for (let i = 0; i < 7; i += 1) noteKeyDispatch(pane, identity, "BSpace", false);
  const midway = liveEcho(pane, identity);
  expect(midway.pending).toBe("");
  // The fully-erased span is still captured: a shell that redraws by `\r`
  // leaves it sitting in the tail as its own line, unaffected by the erase.
  expect(midway.recent).toContain("xMARKER");
  // One more BSpace than there is text to erase is a no-op, not an underflow.
  noteKeyDispatch(pane, identity, "BSpace", false);
  expect(liveEcho(pane, identity).pending).toBe("");
});

test("C-u and C-c discard the line but still protect what they discarded", () => {
  for (const killKey of ["C-u", "C-c"]) {
    const pane = freshPane();
    noteKeyDispatch(pane, identity, "oops", false);
    noteKeyDispatch(pane, identity, killKey, false);
    const after = liveEcho(pane, identity);
    expect(after.pending).toBe("");
    expect(after.recent).toContain("oops");
  }
});

test("DC is a no-op", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "MARKER", false);
  noteKeyDispatch(pane, identity, "DC", false);
  expect(liveEcho(pane, identity).pending).toBe("MARKER");
});

test("an unmodelled key clears the line rather than keeping it stale (S6)", () => {
  for (const unknownKey of ["Left", "Right", "Home", "End", "Tab", "C-a", "F5"]) {
    const pane = freshPane();
    noteKeyDispatch(pane, identity, "xMARKER", false);
    noteKeyDispatch(pane, identity, unknownKey, false);
    const after = liveEcho(pane, identity);
    expect(after.pending).toBe("");
    // Fails open, unlike libtmux-go's reference model: nothing is carried
    // into `recent` either, so a wait stops discounting this line instead of
    // masking output with a capture that may no longer describe it.
    expect(after.recent).toEqual([]);
  }
});

test("a submitted line remains discounted after enter clears pending", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "echo MARKER", true);
  const after = liveEcho(pane, identity);
  expect(after.pending).toBe("");
  expect(after.recent).toEqual(["echo MARKER"]);
});

test("a literal multi-line write submits every embedded line as one unit", () => {
  const pane = freshPane();
  noteLiteralWrite(pane, identity, "echo one\necho two", true);
  const after = liveEcho(pane, identity);
  expect(after.pending).toBe("");
  expect(after.recent).toEqual(["echo one\necho two\n"]);
});

test("a record is keyed by server identity, not pane id alone", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "secret", false);
  expect(liveEcho(pane, identity).pending).toBe("secret");

  const restarted: PaneServerIdentity = { ...identity, startTime: "999999" };
  expect(liveEcho(pane, restarted)).toEqual({ pending: "", recent: [] });

  // A write under the new identity does not inherit the old generation's text.
  noteKeyDispatch(pane, restarted, "y", false);
  expect(liveEcho(pane, restarted).pending).toBe("y");
});

test("pruneDeadPanes bounds memory once a pane is gone", () => {
  const pane = freshPane();
  noteKeyDispatch(pane, identity, "secret", false);
  expect(liveEcho(pane, identity).pending).toBe("secret");
  pruneDeadPanes(new Set());
  expect(liveEcho(pane, identity)).toEqual({ pending: "", recent: [] });
});

/**
 * `dispatchPaneKeys` (`pane_input.ts`) bypasses the library's own guarded
 * `Pane.sendKeys`, building its own send-keys argv, so it carries the `--`
 * guard on its own. These pin that argv, and that the echo it records here
 * is still noted before the command dispatches — not after — since that
 * ordering is what keeps a `wait_for_text` already watching from seeing the
 * echo before the record that discounts it exists.
 */
test("dispatchPaneKeys guards non-literal keys and records the echo before dispatch", async () => {
  const pane = freshPane();
  let recordedBeforeDispatch = false;
  const fake = {
    cmd: (command: string, args: readonly string[]) => {
      // Read at the instant `cmd` is called, before anything it returns
      // resolves: the record has to already be there by then.
      recordedBeforeDispatch = liveEcho(pane, identity).recent.includes("-R");
      expect(command).toBe("send-keys");
      expect(args).toEqual(["--", "-R", "Enter"]);
      return Promise.resolve([]);
    },
    id: pane,
  } as unknown as Pane;

  await dispatchPaneKeys(fake, "-R", { identity });

  expect(recordedBeforeDispatch).toBe(true);
  expect(liveEcho(pane, identity).recent).toEqual(["-R"]);
});

test("dispatchPaneKeys guards literal keys, keeping -l as tmux's own flag", async () => {
  const pane = freshPane();
  const fake = {
    cmd: (command: string, args: readonly string[]) => {
      expect(command).toBe("send-keys");
      expect(args).toEqual(["-l", "--", "-R"]);
      return Promise.resolve([]);
    },
    id: pane,
  } as unknown as Pane;

  await dispatchPaneKeys(fake, "-R", { enter: false, identity, literal: true });
});
