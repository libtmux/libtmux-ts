import { describe, expect, test } from "bun:test";
import { parseControlLine, unescapeOutput } from "../../src/_internal/control/events.js";
import { parsePaneId, parseSessionId, parseWindowId } from "../../src/_internal/runtime/ids.js";
import type { TmuxEvent } from "../../src/types.js";

const encoder = new TextEncoder();

function parse(line: string): ReturnType<typeof parseControlLine> {
  return parseControlLine(encoder.encode(line));
}

function event(line: string): TmuxEvent {
  const parsed = parse(line);
  if (parsed === undefined || parsed.kind === "block-begin" || parsed.kind === "block-end") {
    throw new Error(`expected a notification, parsed ${JSON.stringify(parsed)}`);
  }
  return parsed;
}

describe("control-mode line parsing", () => {
  /**
   * The three shapes tmux emits, from control.c 872, 954 and 1034: a session
   * subscription carries dashes where a window and pane would be, a window one
   * carries the window and its index, and a pane one carries all three.
   */
  test("reads a subscription report at each scope", () => {
    expect(event("%subscription-changed clock $0 - - - : 12:30")).toEqual({
      kind: "subscription-changed",
      name: "clock",
      sessionId: parseSessionId("$0"),
      value: "12:30",
    });
    expect(event("%subscription-changed title $0 @3 1 - : editor")).toEqual({
      kind: "subscription-changed",
      name: "title",
      sessionId: parseSessionId("$0"),
      value: "editor",
      windowId: parseWindowId("@3"),
      windowIndex: 1,
    });
    expect(event("%subscription-changed cmd $0 @3 1 %7 : bash")).toEqual({
      kind: "subscription-changed",
      name: "cmd",
      paneId: parsePaneId("%7"),
      sessionId: parseSessionId("$0"),
      value: "bash",
      windowId: parseWindowId("@3"),
      windowIndex: 1,
    });
  });

  test("takes a subscription value from the first separator and keeps the rest", () => {
    // The fields before the lone `:` are reserved, and the value is raw, so it
    // may hold the separator itself. Counting fields instead of finding the
    // separator truncates any format expanding to a path or a timestamp.
    expect(event("%subscription-changed t $0 - - - : 12 : 30 : 00")).toMatchObject({
      value: "12 : 30 : 00",
    });
    expect(event("%subscription-changed t $0 - - - : ")).toMatchObject({ value: "" });
  });

  test("keeps an unparseable subscription report as an unknown line", () => {
    // Forward compatibility: a report with no separator is a shape this
    // release does not know, not a reason to drop the line.
    expect(event("%subscription-changed t $0 - - -")).toMatchObject({ kind: "unknown" });
    expect(event("%subscription-changed t @3 - - - : v")).toMatchObject({ kind: "unknown" });
  });

  test("ignores lines that are not notifications", () => {
    expect(parse("")).toBeUndefined();
    expect(parse("plain command output")).toBeUndefined();
    expect(parse("0: [80x24]")).toBeUndefined();
  });

  test("reports the framing tmux wraps around a command response", () => {
    // The command number is carried because it is what says which command a
    // guard belongs to, and a printed guard cannot know it.
    const guard = { number: "1", time: "1700000000" };
    expect(parse("%begin 1700000000 1 1")).toEqual({
      fromClient: true,
      guard,
      kind: "block-begin",
    });
    expect(parse("%end 1700000000 1 1")).toEqual({
      failed: false,
      fromClient: true,
      guard,
      kind: "block-end",
    });
    expect(parse("%error 1700000000 1 1")).toEqual({
      failed: true,
      fromClient: true,
      guard,
      kind: "block-end",
    });
  });

  test("marks a block tmux raised for itself, which attaching emits", () => {
    // Binding one of these to a pending command answers the caller's first
    // request with the attach's empty reply.
    const guard = { number: "347", time: "1700000000" };
    expect(parse("%begin 1700000000 347 0")).toEqual({
      fromClient: false,
      guard,
      kind: "block-begin",
    });
    expect(parse("%end 1700000000 347 0")).toEqual({
      failed: false,
      fromClient: false,
      guard,
      kind: "block-end",
    });
  });

  test("reads no boundary from a line too short to carry a guard", () => {
    // A command whose output prints a bare `%end` has closed nothing: without
    // the time and command number there is nothing to pair it against.
    for (const line of ["%end", "%end 1700000000", "%begin 1700000000 1"]) {
      const parsed = parse(line);
      expect(parsed === undefined || parsed.kind === "unknown").toBe(true);
    }
  });

  test("parses each notification into its own shape", () => {
    expect(event("%window-add @3")).toEqual({
      kind: "window-add",
      windowId: parseWindowId("@3"),
    });
    expect(event("%window-close @3")).toEqual({
      kind: "window-close",
      windowId: parseWindowId("@3"),
    });
    expect(event("%unlinked-window-add @4")).toEqual({
      kind: "unlinked-window-add",
      windowId: parseWindowId("@4"),
    });
    expect(event("%window-renamed @3 my window")).toEqual({
      kind: "window-renamed",
      name: "my window",
      windowId: parseWindowId("@3"),
    });
    expect(event("%window-pane-changed @3 %7")).toEqual({
      kind: "window-pane-changed",
      paneId: parsePaneId("%7"),
      windowId: parseWindowId("@3"),
    });
    expect(event("%session-changed $0 work")).toEqual({
      kind: "session-changed",
      name: "work",
      sessionId: parseSessionId("$0"),
    });
    expect(event("%sessions-changed")).toEqual({ kind: "sessions-changed" });
    expect(event("%session-window-changed $0 @2")).toEqual({
      kind: "session-window-changed",
      sessionId: parseSessionId("$0"),
      windowId: parseWindowId("@2"),
    });
    expect(event("%client-session-changed /dev/pts/3 $1 other")).toEqual({
      client: "/dev/pts/3",
      kind: "client-session-changed",
      name: "other",
      sessionId: parseSessionId("$1"),
    });
    expect(event("%client-detached /dev/pts/3")).toEqual({
      client: "/dev/pts/3",
      kind: "client-detached",
    });
    expect(event("%pane-mode-changed %2")).toEqual({
      kind: "pane-mode-changed",
      paneId: parsePaneId("%2"),
    });
    expect(event("%paste-buffer-changed buffer0")).toEqual({
      buffer: "buffer0",
      kind: "paste-buffer-changed",
    });
    expect(event("%pause %1")).toEqual({ kind: "pause", paneId: parsePaneId("%1") });
    expect(event("%continue %1")).toEqual({
      kind: "continue",
      paneId: parsePaneId("%1"),
    });
    expect(event("%config-error /etc/tmux.conf:3: bad")).toEqual({
      kind: "config-error",
      message: "/etc/tmux.conf:3: bad",
    });
  });

  test("keeps a window name that contains spaces intact", () => {
    expect(event("%window-renamed @1 two  spaces and more")).toMatchObject({
      name: "two  spaces and more",
    });
    expect(event("%session-renamed $1 a b c")).toMatchObject({ name: "a b c" });
  });

  test("parses layout-change with its four fields", () => {
    expect(event("%layout-change @1 bb62,80x24,0,0,1 cc63,80x24,0,0,1 *Z")).toEqual({
      flags: "*Z",
      kind: "layout-change",
      layout: "bb62,80x24,0,0,1",
      visibleLayout: "cc63,80x24,0,0,1",
      windowId: parseWindowId("@1"),
    });
  });

  test("reports an exit reason only when tmux gives one", () => {
    expect(event("%exit")).toEqual({ kind: "exit", reason: undefined });
    expect(event("%exit server exited")).toEqual({ kind: "exit", reason: "server exited" });
  });

  test("surfaces an unmodelled notification rather than dropping it", () => {
    expect(event("%future-notification @1 alpha beta")).toEqual({
      args: ["@1", "alpha", "beta"],
      kind: "unknown",
      name: "future-notification",
    });
  });

  test("does not authenticate malformed notification identities", () => {
    const malformed = [
      "%output @1 text",
      "%extended-output $1 1 : text",
      "%window-add $1",
      "%window-renamed %1 name",
      "%window-pane-changed @1 @2",
      "%layout-change %1 layout visible *",
      "%session-changed @1 name",
      "%session-window-changed $1 $2",
      "%client-session-changed /dev/pts/3 @1 name",
      "%pane-mode-changed @1",
      "%pause $1",
      "%continue @1",
    ];

    for (const line of malformed) {
      expect(event(line).kind, line).toBe("unknown");
    }
  });

  test("parses output, preserving spaces in the payload", () => {
    expect(event("%output %1 hello world")).toEqual({
      data: "hello world",
      kind: "output",
      paneId: parsePaneId("%1"),
    });
  });

  test("parses extended-output past its age and colon marker, as output", () => {
    // One kind whichever way tmux wrote it: pauseAfterSeconds switches tmux to
    // %extended-output for every pane, and a consumer filtering on "output"
    // would otherwise stop seeing anything the moment it fell behind.
    expect(event("%extended-output %1 512 : late data")).toEqual({
      age: 512,
      data: "late data",
      kind: "output",
      paneId: parsePaneId("%1"),
    });
  });

  test("does not publish malformed extended-output ages as numbers", () => {
    for (const age of ["NaN", "Infinity", "-1", "+1", "1.5", "1e3", "9007199254740992"]) {
      const parsed = event(`%extended-output %1 ${age} : late data`);
      expect(parsed, age).toEqual({
        args: ["%1", age, ":", "late", "data"],
        kind: "unknown",
        name: "extended-output",
      });
    }
  });
});

describe("control-mode output unescaping", () => {
  test("preserves U+FEFF at the start of ordinary and extended output", () => {
    for (const prefix of ["%output %1 ", "%extended-output %1 4 : "]) {
      expect(event(prefix + "\\357\\273\\277B")).toMatchObject({
        data: "\ufeffB",
        kind: "output",
      });
    }
  });

  test("keeps opted-in raw bytes before decoding ordinary and aged output", () => {
    for (const prefix of ["%output %1 ", "%extended-output %1 4 : "]) {
      const line = new Uint8Array([
        ...encoder.encode(prefix),
        0xff,
        ...encoder.encode("\\000\\376\\134"),
        0xc3,
      ]);
      const parsed = parseControlLine(line, () => "carried text", true);
      expect(parsed).toMatchObject({
        bytes: new Uint8Array([0xff, 0, 0xfe, 0x5c, 0xc3]),
        data: "carried text",
        kind: "output",
      });
      line.fill(0);
      if (parsed?.kind !== "output") throw new Error("expected output");
      expect(parsed.bytes).toEqual(new Uint8Array([0xff, 0, 0xfe, 0x5c, 0xc3]));
    }
  });

  test("decodes the octal escapes tmux writes for control bytes", () => {
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("a\\015\\012b")))).toBe("a\r\nb");
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("\\033[0m")))).toBe("\u001b[0m");
  });

  test("decodes an escaped backslash without consuming what follows", () => {
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("a\\134b")))).toBe("a\\b");
  });

  test("leaves a backslash that does not begin an octal escape alone", () => {
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("a\\b")))).toBe("a\\b");
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("a\\99")))).toBe("a\\99");
    expect(new TextDecoder().decode(unescapeOutput(encoder.encode("trailing\\")))).toBe(
      "trailing\\",
    );
  });

  test("passes high bytes through so multi-byte characters survive", () => {
    // tmux escapes only bytes below 0x20 and the backslash, so UTF-8 arrives raw
    // and must be unescaped as bytes before it is decoded.
    const payload = encoder.encode("héllo → 🌍\\012");
    expect(new TextDecoder().decode(unescapeOutput(payload))).toBe("héllo → 🌍\n");
  });

  test("returns the input untouched when there is nothing to unescape", () => {
    const payload = encoder.encode("no escapes here");
    expect(unescapeOutput(payload)).toBe(payload);
  });
});

describe("control-mode event narrowing", () => {
  test("discriminates on kind without a cast", () => {
    const parsed = event("%output %2 text");
    if (parsed.kind !== "output") throw new Error("expected output");
    // Reaching .paneId and .data here is the assertion: the union narrowed.
    expect(`${parsed.paneId}:${parsed.data}`).toBe("%2:text");
  });
});
