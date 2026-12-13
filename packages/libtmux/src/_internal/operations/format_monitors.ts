import { randomUUID } from "node:crypto";
import type { CommandOptions } from "../../common.js";
import type { DaemonGuard } from "../../engine.js";
import {
  isServerGone,
  LibTmuxError,
  ObjectNotFoundError,
  TmuxServerRestartedError,
} from "../../errors.js";
import type {
  ArmedMonitorWait,
  CreateFormatMonitorOptions,
  FormatMonitor,
  FormatMonitorChange,
  FormatMonitorDefinition,
  FormatMonitorInfo,
  FormatMonitorScope,
  FormatMonitorTarget,
  UserEventName,
} from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { parsePaneId, parseSessionId, parseWindowId } from "../runtime/ids.js";
import { quoteCommand } from "../transport/lexer.js";
import { runCommand, runCommands } from "./command.js";
import {
  armNativeEvent,
  eventFields,
  eventTargetCondition,
  requireEventCapability,
} from "./events.js";
import { hookScopeArguments } from "./hooks.js";

const ENCODE = "s|~|~7E|;s|\n|~0A|;s|\t|~09|";
const CHANGE_FORMAT = `#{E;${ENCODE}:`;
const TRUE_FORMAT = `#{${ENCODE};E:`;
const LIST_FORMAT = [
  "option_name",
  "hook_monitor_target",
  "hook_monitor_format",
  "hook_fire_count",
].map((field) => `#{${ENCODE}:${field}}`);
LIST_FORMAT.push(`#{E;${ENCODE}:##{#{s|[^@a-z0-9-]||:option_name}-format#}}`);
const GLOBAL = Object.freeze({ scope: "server" } as const);

function unescapeSample(value: string): string {
  return value.replace(/~(7E|0A|09)/gu, (_whole, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );
}

function scopeTarget(at: FormatMonitorScope): string | undefined {
  switch (at.scope) {
    case "pane":
      return parsePaneId(at.target);
    case "window":
      return parseWindowId(at.target);
    case "session":
      return parseSessionId(at.target);
    case "server":
      return undefined;
  }
}

function targetSpec(target: FormatMonitorTarget): string {
  if (target === "session") return "";
  if (target === "panes") return "%*";
  if (target === "windows") return "@*";
  return "pane" in target ? parsePaneId(target.pane) : parseWindowId(target.window);
}

function readTarget(spec: string): FormatMonitorTarget {
  if (spec === "") return "session";
  if (spec === "%*") return "panes";
  if (spec === "@*") return "windows";
  if (spec.startsWith("%")) return Object.freeze({ pane: parsePaneId(spec) });
  return Object.freeze({ window: parseWindowId(spec) });
}

function markerFor(name: UserEventName): string {
  return `# ${name}`;
}

function nativeMonitorFormat(formatKey: string, when: FormatMonitorDefinition["when"]): string {
  return `${when === "true" ? TRUE_FORMAT : CHANGE_FORMAT}${formatKey}}`;
}

function sequence(commands: readonly (readonly string[])[]): string {
  return commands.map(quoteCommand).join(" ; ");
}

async function registerMonitor(
  runtime: RuntimeContext,
  daemon: DaemonGuard,
  at: FormatMonitorScope,
  name: UserEventName,
  definition: FormatMonitorDefinition,
  initial: boolean,
  options: CommandOptions,
): Promise<void> {
  const target = scopeTarget(at);
  const formatKey = `${name}-format`;
  // tmux expands the format from a global option so even arbitrary literal braces
  // are kept. Its output is encoded before it reaches wait-for's line protocol.
  const format = nativeMonitorFormat(formatKey, definition.when);
  const register = [
    ["set-option", "-s", "--", formatKey, definition.format],
    [
      "set-hook",
      ...hookScopeArguments(at.scope, target),
      "-B",
      `${name}:${targetSpec(definition.target)}:${format}`,
      ...(definition.when === "true" ? ["-T"] : []),
      ...(initial ? ["--", markerFor(name)] : []),
    ],
  ];
  if (target === undefined) {
    await runCommands(runtime, register, { ...options, daemon });
    return;
  }
  const missing = `libtmux-monitor-target-${randomUUID()}`;
  const [answer] = await runCommand(
    runtime,
    [
      "if-shell",
      "-F",
      "-t",
      target,
      eventTargetCondition(target),
      sequence(register),
      quoteCommand(["display-message", "-p", missing]),
    ],
    { ...options, daemon },
  );
  if (answer === missing)
    throw new ObjectNotFoundError({ message: `monitor scope target ${target} was not found` });
}

async function removeMonitor(
  runtime: RuntimeContext,
  daemon: DaemonGuard,
  at: FormatMonitorScope,
  name: UserEventName,
): Promise<void> {
  const target = scopeTarget(at);
  const args = hookScopeArguments(at.scope, target);
  const removeOption = ["set-option", "-s", "-u", "--", `${name}-format`];
  const remove = [
    ["set-hook", ...args, "-u", "-B", name],
    [
      "if-shell",
      "-F",
      ...(target === undefined ? [] : ["-t", target]),
      `#{==:#{${name}},#{l:## ${name}}}`,
      quoteCommand(["set-hook", ...args, "-u", "--", name]),
    ],
    removeOption,
  ];
  try {
    if (target === undefined) {
      await runCommands(runtime, remove, { daemon });
    } else {
      await runCommand(
        runtime,
        [
          "if-shell",
          "-F",
          "-t",
          target,
          eventTargetCondition(target),
          sequence(remove),
          quoteCommand(removeOption),
        ],
        { daemon },
      );
    }
  } catch (error) {
    if (!isServerGone(error) && !(error instanceof TmuxServerRestartedError)) throw error;
  }
}

function decodeChange(name: UserEventName, lines: readonly string[]): FormatMonitorChange {
  const fields = eventFields(name, lines);
  const last = fields?.get("last");
  const value = fields?.get("value");
  if (fields === undefined || last === undefined || value === undefined) {
    throw new LibTmuxError(`invalid sampled change for ${name}`, { subcommand: "wait-for" });
  }
  const pane = fields.get("pane");
  const session = fields.get("session");
  const window = fields.get("window");
  const windowIndex = fields.get("window_index");
  return Object.freeze<FormatMonitorChange>({
    last: unescapeSample(last),
    value: unescapeSample(value),
    ...(pane === undefined ? {} : { pane: parsePaneId(pane) }),
    ...(session === undefined ? {} : { session: parseSessionId(session) }),
    ...(window === undefined ? {} : { window: parseWindowId(window) }),
    ...(windowIndex === undefined ? {} : { windowIndex: Number(windowIndex) }),
  });
}

export async function createFormatMonitor(
  runtime: RuntimeContext,
  options: CreateFormatMonitorOptions,
): Promise<FormatMonitor> {
  const { at = GLOBAL, format, target, when, ...commandOptions } = options;
  const definition = { format, target, ...(when === undefined ? {} : { when }) };
  const ownScope = Object.freeze({ ...at });
  const daemon = await requireEventCapability(
    runtime,
    "format-monitor",
    "format monitors",
    options.signal,
  );
  const name = `@libtmux-monitor-${randomUUID()}` as const;
  try {
    await registerMonitor(runtime, daemon, ownScope, name, definition, true, commandOptions);
  } catch (error) {
    await removeMonitor(runtime, daemon, ownScope, name).catch(() => undefined);
    throw error;
  }

  const lifetime = new AbortController();
  const waits = new Set<Promise<ArmedMonitorWait>>();
  let mutations: Promise<void> = Promise.resolve();
  let closing: Promise<void> | undefined;
  const requireOpen = (): void => {
    if (lifetime.signal.aborted) throw new LibTmuxError(`format monitor ${name} is closed`);
  };
  const arm = async ({
    signal,
    timeoutMs,
  }: Pick<CommandOptions, "signal" | "timeoutMs"> = {}): Promise<ArmedMonitorWait> => {
    requireOpen();
    const stop = new AbortController();
    const closeWait = (): void => stop.abort();
    const cancel = (): void => stop.abort(signal?.reason);
    lifetime.signal.addEventListener("abort", closeWait, { once: true });
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted === true) cancel();
    const unlink = (): void => {
      lifetime.signal.removeEventListener("abort", closeWait);
      signal?.removeEventListener("abort", cancel);
    };
    const pending = armNativeEvent(runtime, daemon, name, {
      filter: "#{!=:#{value},#{last}}",
      signal: stop.signal,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }).then(
      (native): ArmedMonitorWait => {
        const result = native.lines.then((lines) => decodeChange(name, lines)).finally(unlink);
        void result.catch(() => undefined);
        return Object.freeze({ result, close: native.close, [Symbol.asyncDispose]: native.close });
      },
      (error: unknown) => {
        unlink();
        throw error;
      },
    );
    waits.add(pending);
    void pending
      .then(({ result }) => result)
      .catch(() => undefined)
      .finally(() => waits.delete(pending));
    return pending;
  };
  const replace = async (definition: FormatMonitorDefinition): Promise<void> => {
    requireOpen();
    const mutation = mutations.then(() =>
      registerMonitor(runtime, daemon, ownScope, name, definition, false, {}),
    );
    mutations = mutation.catch(() => undefined);
    return mutation;
  };
  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    lifetime.abort();
    closing = Promise.allSettled([
      mutations,
      ...[...waits].map(async (pending) => (await pending).close()),
    ]).then(() => removeMonitor(runtime, daemon, ownScope, name));
    void closing.catch(() => {
      closing = undefined;
    });
    return closing;
  };
  return Object.freeze({ name, arm, replace, close, [Symbol.asyncDispose]: close });
}

export async function showFormatMonitors(
  runtime: RuntimeContext,
  at: FormatMonitorScope = GLOBAL,
): Promise<readonly FormatMonitorInfo[]> {
  const target = scopeTarget(at);
  const daemon = await requireEventCapability(runtime, "format-monitor", "format monitors");
  const lines = await runCommand(
    runtime,
    ["show-hooks", ...hookScopeArguments(at.scope, target), "-B", "-F", LIST_FORMAT.join("\t")],
    { daemon },
  );
  return Object.freeze(
    lines.map((line): FormatMonitorInfo => {
      const [name, spec, native, count, original] = line.split("\t").map(unescapeSample);
      if (
        name === undefined ||
        !name.startsWith("@") ||
        spec === undefined ||
        native === undefined ||
        count === undefined ||
        original === undefined
      ) {
        throw new LibTmuxError("tmux returned an invalid format monitor", {
          subcommand: "show-hooks",
        });
      }
      const monitorName = name as UserEventName;
      const key = `${name}-format`;
      const when =
        native === nativeMonitorFormat(key, "change")
          ? "change"
          : native === nativeMonitorFormat(key, "true")
            ? "true"
            : undefined;
      const format = when === undefined ? native : original;
      return Object.freeze<FormatMonitorInfo>({
        name: monitorName,
        target: readTarget(spec),
        format,
        fireCount: Number(count),
        ...(when === undefined ? {} : { when }),
      });
    }),
  );
}
