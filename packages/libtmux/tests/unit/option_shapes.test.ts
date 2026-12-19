import { describe, expect, test } from "bun:test";
import { readApiSurface, readRootApiSurface } from "../../scripts/api_surface/api_surface.js";
import {
  checkCaptureBounds,
  checkOptions,
  type OptionShape,
} from "../../src/_internal/option_shapes.js";
import * as api from "../../src/index.js";
import { runFramedShellCommand } from "../../src/shell_command.js";

const shape: OptionShape = {
  name: ["string"],
  size: ["number", "string"],
  timeoutMs: ["null", "number"],
};

describe("checkOptions", () => {
  test("accepts a missing bag, an empty one, and every declared kind", () => {
    checkOptions("call", undefined, shape);
    checkOptions("call", {}, shape);
    checkOptions("call", { name: "a", size: 3, timeoutMs: null }, shape);
    checkOptions("call", { size: "50%", timeoutMs: 10 }, shape);
  });

  test("treats an undefined option as absent", () => {
    checkOptions("call", { name: undefined }, shape);
  });

  test("names an unknown option and the declared names nearest to it", () => {
    expect(() => checkOptions("Pane.split", { nmae: "a" }, shape)).toThrow(
      new TypeError('Pane.split: unknown option "nmae"; did you mean "name"?'),
    );
    expect(() => checkOptions("Pane.split", { colour: "red" }, shape)).toThrow(
      new TypeError('Pane.split: unknown option "colour"'),
    );
  });

  test("does not take an inherited member for a declared option", () => {
    expect(() => checkOptions("call", { constructor: 1 }, shape)).toThrow(
      new TypeError('call: unknown option "constructor"'),
    );
  });

  test("names the kinds an option takes beside the one it received", () => {
    expect(() => checkOptions("call", { name: 42 }, shape)).toThrow(
      new TypeError('call: option "name" must be string, not number'),
    );
    expect(() => checkOptions("call", { size: null }, shape)).toThrow(
      new TypeError('call: option "size" must be number or string, not null'),
    );
    expect(() => checkOptions("call", { timeoutMs: "5" }, shape)).toThrow(
      new TypeError('call: option "timeoutMs" must be null or number, not string'),
    );
  });

  test("refuses a bag that is not a plain object", () => {
    for (const [bag, kind] of [
      [null, "null"],
      [[], "array"],
      ["name", "string"],
      [3, "number"],
    ] as const) {
      expect(() => checkOptions("call", bag, shape)).toThrow(
        new TypeError(`call: options must be an object, not ${kind}`),
      );
    }
  });
});

/** A bag in every position, so the options parameter receives it wherever it sits. */
const stray = { zzNotAnOption: true };
const everywhere = [stray, stray, stray, stray];
const takesOptions = /\boptions\??\s*[:=]/u;

async function refusalOf(call: () => unknown): Promise<unknown> {
  try {
    return await call();
  } catch (error) {
    return error;
  }
}

type Callable = (...args: unknown[]) => unknown;

describe("every public call that takes an options bag", () => {
  test("refuses an option it does not declare, before it does anything else", async () => {
    const calls = new Map<string, () => unknown>();
    for (const { members, name: owner } of await readApiSurface()) {
      const withOptions = members.filter(
        ({ kind, signature }) => kind === "method" && takesOptions.test(signature),
      );
      if (withOptions.length === 0) continue;
      const constructor = (api as Record<string, unknown>)[owner] as
        | (Record<string, unknown> & { readonly prototype: Record<string, unknown> })
        | undefined;
      expect(constructor, `${owner} is not a root export`).toBeDefined();
      for (const { name } of withOptions) {
        const method = constructor?.prototype[name] ?? constructor?.[name];
        // No receiver: the check has to come before the first read of `this`.
        calls.set(`${owner}.${name}`, () => Reflect.apply(method as Callable, {}, everywhere));
      }
    }
    for (const { kind, name, signatures } of await readRootApiSurface()) {
      if (kind !== "function" || !signatures.some((signature) => takesOptions.test(signature))) {
        continue;
      }
      const callable = (api as Record<string, unknown>)[name] as Callable;
      calls.set(name, () => callable(...everywhere));
    }
    // The surface reader lists neither constructors, subpath exports nor plan builders.
    calls.set("new Server", () => new api.Server(stray as never));
    calls.set("new PaneSet", () => new api.PaneSet(stray as never, stray as never));
    calls.set("new ActivityJournal", () => new api.ActivityJournal(stray as never));
    calls.set("runFramedShellCommand", () => (runFramedShellCommand as Callable)(...everywhere));
    for (const [label, owner, builder] of [
      ["session.plan.newWindow", api.Session, "newWindow"],
      ["window.plan.split", api.Window, "split"],
      ["pane.plan.split", api.Pane, "split"],
    ] as const) {
      const prototype: object = owner.prototype;
      const plans = Reflect.get(prototype, "plan", {}) as Record<string, Callable>;
      calls.set(label, () => plans[builder]?.(stray));
    }

    for (const known of ["Pane.capture", "Server.newSession", "Server.withPrivate", "ownSession"]) {
      expect(calls.has(known), `the sweep lost ${known}`).toBe(true);
    }
    const refusals = await Promise.all(
      [...calls].map(async ([label, call]) => [label, await refusalOf(call)] as const),
    );
    const unchecked = refusals
      .filter(
        ([label, refusal]) =>
          !(refusal instanceof TypeError) ||
          refusal.message !== `${label}: unknown option "zzNotAnOption"`,
      )
      .map(([label]) => label);
    expect(unchecked).toEqual([]);
  });
});

describe("capture bounds and positional argument checks", () => {
  test("refuses invalid capture bounds and wrong argument types with 0 tmux calls", async () => {
    let calls = 0;
    const server = new api.Server({
      engine: {
        execute() {
          calls += 1;
          throw new Error("should not reach tmux");
        },
      },
    });
    const pane = Object.create(api.Pane.prototype) as api.Pane;
    const session = Object.create(api.Session.prototype) as api.Session;
    const win = Object.create(api.Window.prototype) as api.Window;

    await expect(pane.capture({ start: "bogus" as never })).rejects.toThrow(
      new TypeError('Pane.capture: option "start" must be an integer or "-", not string'),
    );
    await expect(pane.capture({ end: "" as never })).rejects.toThrow(
      new TypeError('Pane.capture: option "end" must be an integer or "-", not string'),
    );
    await expect(pane.capture({ start: Number.NaN })).rejects.toThrow(
      new TypeError('Pane.capture: option "start" must be an integer or "-", not number'),
    );
    await expect(pane.capture({ start: {} as never })).rejects.toThrow(
      new TypeError('Pane.capture: option "start" must be number or string, not object'),
    );
    await expect(pane.captureRows({ start: "bogus" as never })).rejects.toThrow(
      new TypeError('Pane.captureRows: option "start" must be an integer or "-", not string'),
    );

    await expect(pane.respawn({ kill: true } as never)).rejects.toThrow(
      new TypeError("Pane.respawn: command must be string, not object"),
    );
    await expect(pane.sendKeys(42 as never)).rejects.toThrow(
      new TypeError("Pane.sendKeys: keys must be string, not number"),
    );
    await expect(session.newWindow({ name: 42 } as never)).rejects.toThrow(
      new TypeError('Session.newWindow: option "name" must be string, not number'),
    );
    await expect(
      (session as unknown as { rename(v: unknown): Promise<void> }).rename(undefined),
    ).rejects.toThrow(new TypeError("Session.rename: name must be string, not undefined"));
    await expect(pane.setOption("remain-on-exit", {} as never)).rejects.toThrow(
      new TypeError("Pane.setOption: value must be string, not object"),
    );
    await expect(pane.resize({ width: "80" } as never)).rejects.toThrow(
      new TypeError('Pane.resize: option "width" must be number, not string'),
    );
    await expect(win.rename(undefined as never)).rejects.toThrow(
      new TypeError("Window.rename: name must be string, not undefined"),
    );
    await expect(pane.setTitle(42 as never)).rejects.toThrow(
      new TypeError("Pane.setTitle: title must be string, not number"),
    );
    await expect(server.setOption("status" as never, {} as never)).rejects.toThrow(
      new TypeError("Server.setOption: value must be string, not object"),
    );
    await expect(server.cmd(42 as never)).rejects.toThrow(
      new TypeError("Server.cmd: command must be string, not number"),
    );
    await expect(server.cmd("list-sessions", [42] as never)).rejects.toThrow(
      new TypeError("Server.cmd: args[0] must be string, not number"),
    );

    const emptySet = new api.PaneSet([]);
    await expect(emptySet.capture({ start: "bogus" as never })).rejects.toThrow(
      new TypeError('PaneSet.capture: option "start" must be an integer or "-", not string'),
    );
    await expect(emptySet.capture({ start: Number.NaN })).rejects.toThrow(
      new TypeError('PaneSet.capture: option "start" must be an integer or "-", not number'),
    );
    await expect(emptySet.sendKeys(42 as never)).rejects.toThrow(
      new TypeError("PaneSet.sendKeys: keys must be string, not number"),
    );
    await expect(server.connect(null as never)).rejects.toThrow(
      new TypeError("Server.connect: options must be an object, not null"),
    );
    await expect(server.connect("bogus" as never)).rejects.toThrow(
      new TypeError("Server.connect: options must be an object, not string"),
    );
    await expect(server.spawn(["cat"], null as never)).rejects.toThrow(
      new TypeError("Server.spawn: options must be an object, not null"),
    );
    await expect(server.spawn(["cat"], "bogus" as never)).rejects.toThrow(
      new TypeError("Server.spawn: options must be an object, not string"),
    );
    await expect(server.showGlobalOptions("pane" as never)).rejects.toThrow(
      new TypeError('Server.showGlobalOptions: scope must be "session" or "window", not string'),
    );
    await expect(server.showGlobalOptions([] as never)).rejects.toThrow(
      new TypeError('Server.showGlobalOptions: scope must be "session" or "window", not array'),
    );
    await expect(server.setGlobalOption([] as never, "k" as never, "v")).rejects.toThrow(
      new TypeError('Server.setGlobalOption: scope must be "session" or "window", not array'),
    );
    await expect(server.runShell(42 as never)).rejects.toThrow(
      new TypeError("Server.runShell: command must be string, not number"),
    );
    await expect(server.ifShell(42 as never, "x")).rejects.toThrow(
      new TypeError("Server.ifShell: condition must be string, not number"),
    );
    await expect(server.ifShell("x", 42 as never)).rejects.toThrow(
      new TypeError("Server.ifShell: command must be string, not number"),
    );
    await expect(
      pane.waitForCapture({ present: "x" }, { capture: { start: "bogus" as never } }),
    ).rejects.toThrow(
      new TypeError(
        'Pane.waitForCapture.capture: option "start" must be an integer or "-", not string',
      ),
    );
    await expect(pane.capture({ start: -2_147_483_649 })).rejects.toThrow(
      new RangeError('Pane.capture: option "start" must be between -2147483648 and 32767'),
    );
    await expect(pane.capture({ end: 32_768 })).rejects.toThrow(
      new RangeError('Pane.capture: option "end" must be between -2147483648 and 32767'),
    );
    await expect(emptySet.capture({ start: -2_147_483_649 })).rejects.toThrow(
      new RangeError('PaneSet.capture: option "start" must be between -2147483648 and 32767'),
    );
    await expect(
      pane.waitForCapture({ present: "x" }, { capture: { end: 32_768 } }),
    ).rejects.toThrow(
      new RangeError(
        'Pane.waitForCapture.capture: option "end" must be between -2147483648 and 32767',
      ),
    );

    expect(calls).toBe(0);
  });

  test("accepts tmux capture row bounds at INT_MIN and SHRT_MAX", () => {
    expect(() =>
      checkCaptureBounds("Pane.capture", { start: -2_147_483_648, end: 32_767 }),
    ).not.toThrow();
    expect(() => checkCaptureBounds("Pane.capture", { start: "-", end: "-" })).not.toThrow();
  });
});
