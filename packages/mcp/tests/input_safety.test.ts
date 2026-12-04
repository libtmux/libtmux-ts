import { describe, expect, test } from "bun:test";
import { TmuxTransportError, type ServerSnapshot } from "libtmux";
import { z } from "zod";
import type { CallerIdentity } from "../src/caller.js";
import { isPaneInputConflict, reserveFramedCommand } from "../src/command.js";
import type { InputAuthority, ToolContext } from "../src/context.js";
import { planPaneInput } from "../src/pane_input.js";
import { resolvePolicy } from "../src/policy.js";
import type { ToolRegistrar, ToolRegistry } from "../src/register.js";
import {
  isFailure,
  requirePaneInputTarget,
  resolvedPaneInputTargetIds,
} from "../src/target_resolution.js";
import { registerInput } from "../src/tools/input.js";
import { registerLifecycle } from "../src/tools/lifecycle.js";
import { registerTargetTools } from "../src/tools/target.js";

const identity: CallerIdentity = {
  attendedPaneIds: [],
  callerPaneId: undefined,
  callerPaneIsOnThisServer: false,
  clients: [],
  serverPid: "42",
};

const authority: InputAuthority = {
  endpointDevice: "2096",
  endpointInode: "9408963",
  pid: "42",
  routeSelector: "path:/tmp/libtmux-input-safety",
  socketPath: "/tmp/libtmux-input-safety",
  startTime: "700",
};

function observation(observed: ServerSnapshot, caller = identity) {
  return { authority, identity: caller, snapshot: observed };
}

type InputHandler = (
  args: Readonly<Record<string, unknown>>,
  extra: { readonly signal?: AbortSignal },
) => Promise<unknown>;

function collectInputHandlers(context: ToolContext): ReadonlyMap<string, InputHandler> {
  const handlers = new Map<string, InputHandler>();
  const registrar = {
    registerTool(name: string, _config: unknown, handler: InputHandler): object {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as ToolRegistrar;
  registerInput(registrar, context);
  return handlers;
}

function collectTargetHandlers(context: ToolContext): ReadonlyMap<string, InputHandler> {
  const handlers = new Map<string, InputHandler>();
  const registry = {
    nativeInputSchema(): z.ZodObject {
      return z.strictObject({});
    },
    registerTool(name: string, _config: unknown, handler: InputHandler): object {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as ToolRegistry;
  registerTargetTools(registry, context);
  return handlers;
}

function collectLifecycleHandlers(context: ToolContext): ReadonlyMap<string, InputHandler> {
  const handlers = new Map<string, InputHandler>();
  const registrar = {
    registerTool(name: string, _config: unknown, handler: InputHandler): object {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as ToolRegistrar;
  registerLifecycle(registrar, context);
  return handlers;
}

function snapshot(fields: Readonly<Record<string, unknown>>): ServerSnapshot {
  const window = { id: "@1", index: 0 };
  const pane = {
    currentCommand: "sh",
    dead: false,
    format: { session_id: "$1", window_id: "@1", window_index: "0" },
    id: "%1",
    inMode: 0,
    inputOff: false,
    synchronized: false,
    window,
    ...fields,
  };
  return { panes: { toArray: () => [pane] } } as unknown as ServerSnapshot;
}

function linkedSnapshot(
  second: Readonly<Record<string, unknown>> = {},
  reverse = false,
): ServerSnapshot {
  const firstWindow = {
    active: true,
    id: "@1",
    index: 0,
    panes: { toArray: () => [firstPane] },
  };
  const secondWindow = {
    active: false,
    id: "@1",
    index: 4,
    panes: { toArray: () => [secondPane] },
    ...second,
  };
  const state = {
    currentCommand: "sh",
    dead: false,
    id: "%1",
    inMode: 0,
    inputOff: false,
    synchronized: false,
  };
  const firstPane: unknown = {
    ...state,
    format: { session_id: "$1", window_id: "@1", window_index: "0" },
    window: firstWindow,
  };
  const secondPane: unknown = {
    ...state,
    ...second,
    format: {
      session_id: "$2",
      window_id: "@1",
      window_index: String(secondWindow.index),
      ...(typeof second.format === "object" ? second.format : {}),
    },
    window: secondWindow,
  };
  const panes = reverse ? [secondPane, firstPane] : [firstPane, secondPane];
  return { panes: { toArray: () => panes } } as unknown as ServerSnapshot;
}

function refusal(fields: Readonly<Record<string, unknown>>, force = false): string {
  const result = requirePaneInputTarget(snapshot(fields), identity, "%1", force, "type into");
  expect(isFailure(result)).toBe(true);
  if (!isFailure(result)) throw new Error("pane input was not refused");
  const content = result.content[0];
  return content?.type === "text" ? content.text : "";
}

function lifecycleSnapshot(events: string[]): ServerSnapshot {
  const pane = {
    format: { session_id: "$1", window_id: "@1", window_index: "0" },
    id: "%1",
    inMode: 0,
    kill: async () => {
      events.push("kill-pane");
    },
    respawn: async () => {
      events.push("respawn-pane");
    },
    window: { id: "@1", index: 0 },
  };
  const window = {
    format: { session_id: "$1", window_index: "0" },
    id: "@1",
    index: 0,
    kill: async () => {
      events.push("kill-window");
    },
  };
  const session = {
    id: "$1",
    kill: async () => {
      events.push("kill-session");
    },
    name: "one",
  };
  return {
    panes: { toArray: () => [pane] },
    sessions: {
      oneOrUndefined: ({ id, name }: { id?: string; name?: string }) =>
        id === session.id || name === session.name ? session : undefined,
      toArray: () => [session],
    },
    windows: { toArray: () => [window] },
  } as unknown as ServerSnapshot;
}

test.each([
  ["respawn_pane", { paneId: "%1" }, "respawn-pane"],
  ["kill_pane", { paneId: "%1" }, "kill-pane"],
  ["kill_window", { windowId: "@1" }, "kill-window"],
  ["kill_session", { session: "$1" }, "kill-session"],
] as const)("%s authenticates pane ownership before mutation", async (name, args, mutation) => {
  const events: string[] = [];
  const observed = lifecycleSnapshot(events);
  const context = {
    identity: async () => {
      events.push("identity");
      throw new Error("separate identity read");
    },
    observeInput: async () => {
      events.push("observe");
      return observation(observed);
    },
    snapshot: async () => {
      events.push("snapshot");
      throw new Error("post-mutation snapshot");
    },
    tmux: { versionAtLeast: async () => true },
  } as unknown as ToolContext;
  const handler = collectLifecycleHandlers(context).get(name);
  if (handler === undefined) throw new Error(`${name} was not registered`);

  if (name === "respawn_pane") {
    await expect(handler(args, {})).rejects.toThrow("post-mutation snapshot");
    expect(events).toEqual(["observe", "observe", mutation, "snapshot"]);
  } else {
    await handler(args, {});
    expect(events).toEqual(["observe", mutation]);
  }
});

describe("pane input state", () => {
  test("accepts only an exact zero pane-mode count", () => {
    expect(isFailure(requirePaneInputTarget(snapshot({ inMode: 0 }), identity, "%1", false))).toBe(
      false,
    );
    for (const inMode of [1, 2]) {
      const reason = refusal({ inMode }, true);
      expect(reason).toContain("human-owned mode");
      expect(reason).toContain("capture_pane");
      expect(reason).toContain("snapshot_pane");
    }
  });

  test("fails closed when mode or liveness is unavailable", () => {
    for (const fields of [
      { inMode: undefined },
      { inMode: null },
      { inMode: "0" },
      { dead: undefined },
      { dead: null },
      { dead: 0 },
      { inputOff: undefined },
      { inputOff: null },
      { inputOff: 0 },
      { inputOff: "0" },
    ]) {
      expect(refusal(fields, true)).toContain("state");
    }
  });

  test("never lets force write to a dead pane", () => {
    expect(refusal({ dead: true }, true)).toContain("dead");
  });

  test("never lets force write when pane input is disabled", () => {
    expect(refusal({ inputOff: true }, true)).toContain("input");
    expect(refusal({ inputOff: true }, true)).toContain("disabled");
  });

  test("force applies only to an exact caller and never to attention", () => {
    const caller = {
      ...identity,
      callerPaneId: "%1",
      callerPaneIsOnThisServer: true,
    };
    expect(isFailure(requirePaneInputTarget(snapshot({}), caller, "%1", false))).toBe(true);
    expect(isFailure(requirePaneInputTarget(snapshot({}), caller, "%1", true))).toBe(false);

    const attended = { ...caller, attendedPaneIds: ["%1"] };
    const result = requirePaneInputTarget(snapshot({}), attended, "%1", true, "type into");
    expect(isFailure(result)).toBe(true);
  });

  test("rejects a synchronized cohort that omits its dispatch pane", () => {
    const pane = snapshot({
      synchronized: true,
      window: { id: "@1", panes: { toArray: () => [] } },
    }).panes.toArray()[0] as Parameters<typeof resolvedPaneInputTargetIds>[0];

    expect(isFailure(resolvedPaneInputTargetIds(pane))).toBe(true);
  });

  test("rejects conflicting state across linked pane placements", () => {
    const planned = planPaneInput(
      observation(linkedSnapshot({ inputOff: true })),
      "%1",
      false,
      "type into",
    );

    expect(isFailure(planned)).toBe(true);
  });

  test("rejects duplicate linked pane placements", () => {
    const planned = planPaneInput(
      observation(linkedSnapshot({ format: { session_id: "$1" }, index: 0 })),
      "%1",
      false,
      "type into",
    );

    expect(isFailure(planned)).toBe(true);
  });

  test("signs every linked window placement in stable order", () => {
    const initial = planPaneInput(observation(linkedSnapshot()), "%1", false, "type into");
    const reordered = planPaneInput(
      observation(linkedSnapshot({}, true)),
      "%1",
      false,
      "type into",
    );
    const changed = planPaneInput(
      observation(linkedSnapshot({ active: true, index: 5 })),
      "%1",
      false,
      "type into",
    );
    if (isFailure(initial) || isFailure(reordered) || isFailure(changed)) {
      throw new Error("linked input plan was refused");
    }

    expect(reordered.signature).toBe(initial.signature);
    expect(changed.signature).not.toBe(initial.signature);
  });
});

test("send_keys applies attention policy to every configured member", async () => {
  const sent: string[] = [];
  let panes: unknown[] = [];
  const window = { id: "@1", index: 0, panes: { toArray: () => panes } };
  const source = {
    currentCommand: "sh",
    dead: false,
    format: { session_id: "$1", window_id: "@1", window_index: "0" },
    id: "%1",
    inMode: 0,
    inputOff: false,
    cmd: async (_command: string, args: readonly string[]) => {
      sent.push(args.at(-1) ?? "");
    },
    synchronized: true,
    window,
  };
  const peer = { ...source, id: "%2", sendKeys: undefined };
  panes = [source, peer];
  const context = {
    hub: {},
    observeInput: async () =>
      observation({ panes: { toArray: () => panes } } as unknown as ServerSnapshot, {
        ...identity,
        attendedPaneIds: ["%2"],
      }),
    policy: resolvePolicy({}),
    snapshot: async () => ({ panes: { toArray: () => panes } }),
    tmux: { versionAtLeast: async () => true },
  } as unknown as ToolContext;
  const handler = collectInputHandlers(context).get("send_keys");
  if (handler === undefined) throw new Error("send_keys was not registered");

  const result = (await handler({ force: true, keys: "x", paneId: "%1" }, {})) as {
    readonly content: readonly { readonly text?: string }[];
    readonly isError?: boolean;
  };
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toContain("%2");
  expect(result.content[0]?.text).toContain("watching");
  expect(sent).toEqual([]);
});

test.each(["send_keys", "paste_text", "respawn_pane"] as const)(
  "%s never lets force override an active run lease",
  async (name) => {
    const events: string[] = [];
    const observed = snapshot({});
    const pane = observed.panes.toArray()[0] as unknown as {
      cmd(command: string, args: readonly string[]): Promise<void>;
      pasteBuffer(name: string): Promise<void>;
      respawn(): Promise<void>;
    };
    pane.cmd = async () => {
      events.push("send");
    };
    pane.pasteBuffer = async () => {
      events.push("paste");
    };
    pane.respawn = async () => {
      events.push("respawn");
    };
    const context = {
      hub: {},
      identity: async () => identity,
      observeInput: async () => observation(observed),
      policy: {},
      snapshot: async () => observed,
      tmux: {
        versionAtLeast: async () => true,
        deleteBuffer: async () => {
          events.push("delete");
        },
        loadBuffer: async () => {
          events.push("load");
        },
      },
    } as unknown as ToolContext;
    const reservation = reserveFramedCommand(authority, "%1", "sleep 30");
    if (isPaneInputConflict(reservation)) throw new Error("run reservation conflicted");
    const handler =
      name === "respawn_pane"
        ? collectLifecycleHandlers(context).get(name)
        : collectInputHandlers(context).get(name);
    if (handler === undefined) throw new Error(`${name} was not registered`);

    const request = {
      paste_text: { force: true, paneId: "%1", text: "x" },
      respawn_pane: { force: true, killFirst: true, paneId: "%1" },
      send_keys: { enter: false, force: true, keys: "C-c", paneId: "%1" },
    }[name];

    try {
      const result = (await handler(request, {})) as {
        readonly content: readonly { readonly text?: string }[];
        readonly isError?: boolean;
      };
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("still active");
      expect(events).toEqual([]);
    } finally {
      reservation.release();
    }
  },
);

test("send_keys_batch never lets force override an active run lease", async () => {
  const sent: string[] = [];
  const observed = snapshot({});
  const pane = observed.panes.toArray()[0] as unknown as {
    cmd(command: string, args: readonly string[]): Promise<void>;
  };
  pane.cmd = async (_command, args) => {
    sent.push(args.at(-1) ?? "");
  };
  const context = {
    hub: {},
    identity: async () => identity,
    observeInput: async () => observation(observed),
    policy: resolvePolicy({}),
    snapshot: async () => observed,
    tmux: { versionAtLeast: async () => true },
  } as unknown as ToolContext;
  const reservation = reserveFramedCommand(authority, "%1", "sleep 30");
  if (isPaneInputConflict(reservation)) throw new Error("run reservation conflicted");
  const handler = collectTargetHandlers(context).get("send_keys_batch");
  if (handler === undefined) throw new Error("send_keys_batch was not registered");

  const result = (await handler(
    { operations: [{ force: true, keys: "x", paneId: "%1" }] },
    {},
  )) as {
    readonly structuredContent?: {
      readonly completed: number;
      readonly failures: readonly { readonly reason: string }[];
    };
  };
  reservation.release();

  expect(result.structuredContent?.completed).toBe(0);
  expect(result.structuredContent?.failures[0]?.reason).toContain("still active");
  expect(sent).toEqual([]);
});

test.each(["send_keys", "respawn_pane"] as const)(
  "%s refuses recovery if a person attaches during setup",
  async (name) => {
    const observed = snapshot({
      cmd: async () => {
        throw new Error("key reached an attended pane");
      },
      format: { pane_pid: "8523", session_id: "$1", window_id: "@1", window_index: "0" },
      respawn: async () => {
        throw new Error("an attended pane was respawned");
      },
    });
    let observations = 0;
    const context = {
      observeInput: async () =>
        observation(observed, {
          ...identity,
          attendedPaneIds: ++observations === 1 ? [] : ["%1"],
        }),
      snapshot: async () => observed,
    } as unknown as ToolContext;
    const run = reserveFramedCommand(authority, "%1", "cat");
    if (isPaneInputConflict(run)) throw new Error("run reservation conflicted");
    const completion = Promise.withResolvers<void>();
    run.settleWith(completion.promise, { interruptiblePid: "8523", stop: completion.resolve });
    const recovery = {
      respawn_pane: {
        args: { force: true, killFirst: true, paneId: "%1" },
        handler: collectLifecycleHandlers(context).get(name),
      },
      send_keys: {
        args: { enter: false, force: true, keys: "C-d", paneId: "%1" },
        handler: collectInputHandlers(context).get(name),
      },
    }[name];
    if (recovery.handler === undefined) throw new Error(`${name} was not registered`);

    try {
      const result = (await recovery.handler(recovery.args, {})) as {
        readonly isError?: boolean;
      };
      expect(result.isError).toBe(true);
      expect(observations).toBe(2);
    } finally {
      run.release();
      completion.resolve();
    }
  },
);

test("completion during recovery keeps the pane reserved and refuses the pending EOF", async () => {
  const observed = snapshot({
    cmd: async () => {
      throw new Error("EOF reached the shell after the command ended");
    },
    format: { pane_pid: "8523", session_id: "$1", window_id: "@1", window_index: "0" },
  });
  const completion = Promise.withResolvers<void>();
  let observations = 0;
  let blocked: boolean | undefined;
  const context = {
    observeInput: async () => {
      observations += 1;
      if (observations === 2) {
        completion.resolve();
        await completion.promise;
        const next = reserveFramedCommand(authority, "%1", "successor");
        blocked = isPaneInputConflict(next);
        if (!isPaneInputConflict(next)) next.release();
      }
      return observation(observed);
    },
  } as unknown as ToolContext;
  const run = reserveFramedCommand(authority, "%1", "cat");
  if (isPaneInputConflict(run)) throw new Error("run reservation conflicted");
  run.settleWith(completion.promise, { interruptiblePid: "8523", stop: completion.resolve });
  const send = collectInputHandlers(context).get("send_keys");
  if (send === undefined) throw new Error("send_keys was not registered");

  try {
    const result = (await send({ enter: false, keys: "C-d", paneId: "%1" }, {})) as {
      readonly isError?: boolean;
    };
    expect(result.isError).toBe(true);
    expect(blocked).toBe(true);
  } finally {
    run.release();
    completion.resolve();
  }
});

test.each(["paste_text", "send_keys_batch"] as const)(
  "%s holds a transient reservation through its final preflight",
  async (name) => {
    const checked = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const observed = snapshot({});
    const pane = observed.panes.toArray()[0] as unknown as {
      cmd(command: string, args: readonly string[]): Promise<void>;
      pasteBuffer(name: string): Promise<void>;
      respawn(): Promise<void>;
    };
    pane.cmd = async () => {};
    pane.pasteBuffer = async () => {};
    pane.respawn = async () => {
      throw new Error("another input still owns the pane");
    };
    let observations = 0;
    const context = {
      hub: {},
      observeInput: async () => {
        observations += 1;
        if (observations === 2) {
          checked.resolve();
          await proceed.promise;
        }
        return observation(observed);
      },
      policy: resolvePolicy({}),
      tmux: { cmd: async () => {}, versionAtLeast: async () => true },
    } as unknown as ToolContext;
    const handler =
      name === "paste_text"
        ? collectInputHandlers(context).get(name)
        : collectTargetHandlers(context).get(name);
    if (handler === undefined) throw new Error(`${name} was not registered`);

    const operation = handler(
      name === "paste_text"
        ? { paneId: "%1", text: "x" }
        : { operations: [{ keys: "x", paneId: "%1" }] },
      {},
    );
    await checked.promise;
    try {
      const competing = reserveFramedCommand(authority, "%1", "should not start");
      const conflicted = isPaneInputConflict(competing);
      if (!conflicted) competing.release();
      expect(conflicted).toBe(true);
      const respawn = collectLifecycleHandlers(context).get("respawn_pane");
      if (respawn === undefined) throw new Error("respawn_pane was not registered");
      const result = (await respawn({ killFirst: true, paneId: "%1" }, {})) as {
        readonly isError?: boolean;
      };
      expect(result.isError).toBe(true);
    } finally {
      proceed.resolve();
      await operation;
    }
  },
);

test("paste_text rechecks state after buffer setup and always cleans up", async () => {
  const events: string[] = [];
  const snapshots = [snapshot({}), snapshot({ inMode: 1 })];
  let snapshotIndex = 0;
  const context = {
    hub: {},
    identity: async () => identity,
    observeInput: async () => observation(snapshots[snapshotIndex++] as ServerSnapshot),
    policy: resolvePolicy({}),
    snapshot: async () =>
      snapshots[Math.min(snapshotIndex, snapshots.length - 1)] as ServerSnapshot,
    tmux: {
      versionAtLeast: async () => true,
      cmd: async (command: string) => {
        events.push(command === "load-buffer" ? "load" : "delete");
      },
    },
  } as unknown as ToolContext;
  const panes = snapshots.map((entry) => entry.panes.toArray()[0]) as unknown as {
    pasteBuffer(name: string): Promise<void>;
  }[];
  for (const pane of panes) {
    pane.pasteBuffer = async () => {
      events.push("paste");
    };
  }

  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");
  const result = (await handler({ paneId: "%1", text: "payload" }, {})) as {
    isError?: boolean;
  };

  expect(result.isError).toBe(true);
  expect(snapshotIndex).toBe(2);
  expect(events).toEqual(["load", "delete"]);
});

test("paste_text attempts cleanup when buffer setup fails", async () => {
  const events: string[] = [];
  const context = {
    hub: {},
    identity: async () => identity,
    observeInput: async () => observation(snapshot({})),
    policy: resolvePolicy({}),
    snapshot: async () => snapshot({}),
    tmux: {
      versionAtLeast: async () => true,
      cmd: async (command: string) => {
        events.push(command === "load-buffer" ? "load" : "delete");
        if (command === "load-buffer") throw new Error("load failed");
      },
    },
  } as unknown as ToolContext;

  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");
  await expect(handler({ paneId: "%1", text: "payload" }, {})).rejects.toThrow("load failed");
  expect(events).toEqual(["load", "delete"]);
});

test("paste_text reports cleanup failure after an indeterminate load", async () => {
  const loadFailure = new TmuxTransportError("load reply was lost", {
    delivery: "indeterminate",
    kind: "pipe",
  });
  const cleanupFailure = new Error("delete failed");
  const context = {
    hub: {},
    observeInput: async () => observation(snapshot({})),
    policy: resolvePolicy({}),
    tmux: {
      versionAtLeast: async () => true,
      cmd: async (command: string) => {
        if (command === "load-buffer") throw loadFailure;
        throw cleanupFailure;
      },
    },
  } as unknown as ToolContext;
  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");

  let failure: unknown;
  try {
    await handler({ paneId: "%1", text: "payload" }, {});
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([loadFailure, cleanupFailure]);
});

test("paste_text preserves a transition refusal when cleanup also fails", async () => {
  const snapshots = [snapshot({}), snapshot({ inMode: 1 })];
  const cleanupFailure = new Error("delete failed");
  let snapshotIndex = 0;
  const context = {
    observeInput: async () => observation(snapshots[snapshotIndex++] as ServerSnapshot),
    policy: resolvePolicy({}),
    tmux: {
      versionAtLeast: async () => true,
      cmd: async (command: string) => {
        if (command === "delete-buffer") throw cleanupFailure;
      },
    },
  } as unknown as ToolContext;
  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");

  let failure: unknown;
  try {
    await handler({ paneId: "%1", text: "payload" }, {});
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(AggregateError);
  const errors = (failure as AggregateError).errors;
  expect(errors[0]).toBeInstanceOf(Error);
  expect((errors[0] as Error).message).toContain("changed during paste_text setup");
  expect((errors[0] as Error).cause).toMatchObject({ isError: true });
  expect(errors[1]).toBe(cleanupFailure);
});

test("paste_text bounds private buffer commands independently", async () => {
  const events: Array<{
    readonly args: readonly string[];
    readonly command: string;
    readonly options: Readonly<Record<string, unknown>>;
  }> = [];
  const observed = snapshot({});
  const pane = observed.panes.toArray()[0] as unknown as {
    pasteBuffer(name: string): Promise<void>;
  };
  pane.pasteBuffer = async () => {};
  const context = {
    hub: {},
    observeInput: async () => observation(observed),
    policy: resolvePolicy({ LIBTMUX_MCP_COMMAND_TIMEOUT_MS: "1234" }),
    tmux: {
      versionAtLeast: async () => true,
      cmd: async (
        command: string,
        args: readonly string[],
        options: Readonly<Record<string, unknown>>,
      ) => {
        events.push({ args, command, options });
      },
    },
  } as unknown as ToolContext;
  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");

  await handler({ enter: true, paneId: "%1", text: "payload" }, {});

  expect(events.map(({ command }) => command)).toEqual(["load-buffer", "delete-buffer"]);
  expect(events[0]?.args.at(-1)).toBe("-");
  for (const event of events) {
    expect(event.options).toMatchObject({ target: null, timeoutMs: 1234 });
    expect(event.options.signal).toBeUndefined();
  }
});

test("an empty paste without Enter stays guarded and buffer-free", async () => {
  let observations = 0;
  let commands = 0;
  const context = {
    observeInput: async () => {
      observations += 1;
      return observation(snapshot({}));
    },
    policy: resolvePolicy({}),
    tmux: {
      versionAtLeast: async () => true,
      cmd: async () => {
        commands += 1;
      },
    },
  } as unknown as ToolContext;
  const handler = collectInputHandlers(context).get("paste_text");
  if (handler === undefined) throw new Error("paste_text was not registered");

  const result = (await handler({ enter: false, paneId: "%1", text: "" }, {})) as {
    readonly isError?: boolean;
  };
  expect(result.isError).toBeUndefined();
  expect({ commands, observations }).toEqual({ commands: 0, observations: 1 });
});
