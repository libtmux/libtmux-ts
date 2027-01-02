import { randomUUID } from "node:crypto";
import type { DaemonGuard } from "../../engine.js";
import {
  LibTmuxError,
  ObjectNotFoundError,
  TmuxCommandError,
  TmuxTransportError,
  VersionTooLowError,
} from "../../errors.js";
import type {
  AbortLike,
  ArmedEventWait,
  CapabilityId,
  EventFireOptions,
  EventWaitOptions,
  HookEvent,
  UserEventName,
} from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { isPaneId, isSessionId, isWindowId } from "../runtime/ids.js";
import { capabilitySince, hasCapability } from "../support/capabilities.js";
import { serverUpgradeRemedy } from "../support/versions.js";
import { quoteCommand } from "../transport/lexer.js";
import { uniqueUnknownCommand } from "../transport/refusal.js";
import { literalFormat, runCommand, runCommands, runCommandsResult } from "./command.js";

const ARM_TIMEOUT_MS = 10_000;

function requireEventName(name: string): void {
  if (name === "" || /[\r\n\0]/u.test(name))
    throw new TypeError("expected a one-line tmux event name");
}

export async function requireEventCapability(
  runtime: RuntimeContext,
  id: CapabilityId,
  name: string,
  signal?: AbortLike,
): Promise<DaemonGuard> {
  const { daemon, tmuxVersion } = await runtime.capabilities.bind(signal);
  if (hasCapability(id, tmuxVersion)) return daemon;
  const since = capabilitySince(id).raw;
  throw new VersionTooLowError({
    criteriaName: name,
    delivery: "not_started",
    remedy: serverUpgradeRemedy(since),
    serverVersion: tmuxVersion.raw,
    since,
  });
}

export function eventFields(
  name: string,
  lines: readonly string[],
): ReadonlyMap<string, string> | undefined {
  let block = new Map<string, string>();
  let previous = "";
  let unframed = false;
  for (const line of lines) {
    const equals = line.indexOf("=");
    const key = line.slice(0, equals);
    if (equals < 1 || !/^[A-Za-z0-9_-]+$/u.test(key)) {
      unframed = true;
      continue;
    }
    if (key <= previous) {
      block = new Map();
      unframed = false;
    }
    block.set(key, line.slice(equals + 1));
    previous = key;
  }
  return !unframed && block.get("event") === name ? block : undefined;
}

interface NativeEventWait {
  /** The channel the wait keeps locked until its event, if it checks for a shutdown. */
  readonly lock: string | undefined;
  readonly lines: Promise<readonly string[]>;
  readonly close: () => Promise<void>;
}

function endedBeforeMatch(name: string, cause?: TmuxCommandError): LibTmuxError {
  return new LibTmuxError(`tmux ended the wait for ${name} before a matching event arrived`, {
    subcommand: "wait-for",
    cause,
  });
}

/**
 * A second signal can remove a pending wake. Hold the channel while
 * signalling so the unlock removes it with or without a previous wake.
 */
function channelLock(channel: string) {
  return {
    lock: [
      ["wait-for", "-L", channel],
      ["wait-for", "-S", channel],
    ],
    unlock: ["wait-for", "-U", channel],
  } as const;
}

/** Whether tmux refused to unlock `channel` because nothing held it. */
export function isUnlocked(stderr: readonly string[], channel: string): boolean {
  return stderr.includes(`channel ${channel} not locked`);
}

/** Once both clients stop, discard any pending signal on their private channel. */
export async function clearWaitChannel(
  runtime: RuntimeContext,
  channel: string,
  daemon?: DaemonGuard,
): Promise<void> {
  const { lock, unlock } = channelLock(channel);
  await runCommands(runtime, [...lock, unlock], { daemon, timeoutMs: 1_000 }).catch(
    () => undefined,
  );
}

/**
 * A command list signals the latch and installs its waiter in the same native queue turn.
 * Once the event came, tmux runs `after` before it handles another.
 */
export async function armNativeEvent(
  runtime: RuntimeContext,
  daemon: DaemonGuard,
  name: string,
  options: EventWaitOptions,
  checkShutdown = false,
  after?: readonly string[],
): Promise<NativeEventWait> {
  const channel = `libtmux-event-${randomUUID()}`;
  const { filter, timeoutMs } = options;
  const lifetime = checkShutdown && filter !== undefined ? `${channel}-lifetime` : undefined;
  // A native flush clears ordinary channels as well as event waiters.
  const guard = lifetime === undefined ? undefined : channelLock(lifetime);
  const unlock = guard?.unlock;
  const receipt = lifetime === undefined ? undefined : uniqueUnknownCommand("event-delivered");
  const received = (stderr: readonly string[]): boolean =>
    receipt !== undefined && stderr.includes(`unknown command: ${receipt}`);
  const flushed = (stderr: readonly string[]): boolean =>
    lifetime !== undefined && isUnlocked(stderr, lifetime);
  const stop = new AbortController();
  const stopArming = new AbortController();
  const cancel = (): void => {
    stop.abort(options.signal?.reason);
    stopArming.abort(options.signal?.reason);
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  if (options.signal?.aborted === true) cancel();
  let failure: unknown;
  const lines = runCommandsResult(
    runtime,
    [
      ...(guard?.lock ?? []),
      ["wait-for", "-S", channel],
      ["wait-for", "-E", "-v", ...(filter === undefined ? [] : ["-F", filter]), "--", name],
      ...(unlock === undefined ? [] : [unlock]),
      ...(after === undefined ? [] : [after]),
      ...(receipt === undefined ? [] : [["run-shell", "-C", receipt]]),
    ],
    { daemon, signal: stop.signal, timeoutMs: timeoutMs ?? null },
    "external-wait",
  )
    .then(({ stdout, stderr }) => {
      // Require the parser receipt after unlock so a stopped daemon is noticed without error hooks.
      if (receipt !== undefined && !received(stderr)) throw endedBeforeMatch(name);
      return stdout;
    })
    .catch(async (error: unknown) => {
      if (error instanceof TmuxCommandError && received(error.stderr)) return error.stdout;
      const lostLock = error instanceof TmuxCommandError && flushed(error.stderr);
      failure = lostLock ? endedBeforeMatch(name, error) : error;
      stopArming.abort();
      if (
        unlock !== undefined &&
        !lostLock &&
        error instanceof TmuxTransportError &&
        error.delivery !== "not_started"
      ) {
        await runCommand(runtime, unlock, { daemon, timeoutMs: 1000 }).catch(() => undefined);
      }
      throw failure;
    })
    .finally(() => options.signal?.removeEventListener("abort", cancel));
  void lines.catch(() => undefined);
  const close = async (): Promise<void> => {
    stop.abort();
    await lines.catch(() => undefined);
  };
  try {
    await runCommand(runtime, ["wait-for", channel], {
      daemon,
      signal: stopArming.signal,
      timeoutMs: ARM_TIMEOUT_MS,
    });
  } catch (error) {
    const firstError = failure ?? error;
    await close();
    await clearWaitChannel(runtime, channel, daemon);
    throw firstError;
  }
  return { close, lines, lock: lifetime };
}

export async function armEvent(
  runtime: RuntimeContext,
  name: string,
  options: EventWaitOptions = {},
): Promise<ArmedEventWait> {
  requireEventName(name);
  const daemon = await requireEventCapability(
    runtime,
    "native-events",
    "native event waits",
    options.signal,
  );
  // tmux validates a name when listing its waiters. Validate before the latch can be signalled.
  await runCommand(runtime, ["wait-for", "-E", "-l", "--", name], {
    daemon,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    timeoutMs: ARM_TIMEOUT_MS,
  });
  const native = await armNativeEvent(runtime, daemon, name, options, true);
  const result = native.lines.then((lines): HookEvent => {
    if (!lines.includes(`event=${name}`)) {
      throw new LibTmuxError(`tmux ended the wait for ${name} before an event arrived`, {
        subcommand: "wait-for",
      });
    }
    return Object.freeze({
      name,
      lines,
      fields: options.payload === "fields" ? eventFields(name, lines) : undefined,
    });
  });
  void result.catch(() => undefined);
  return Object.freeze({ result, close: native.close, [Symbol.asyncDispose]: native.close });
}

/** Match an exact ID even when tmux's command allows an absent target. */
export function eventTargetCondition(target: string): string {
  const field = isPaneId(target)
    ? "pane_id"
    : isWindowId(target)
      ? "window_id"
      : isSessionId(target)
        ? "session_id"
        : undefined;
  if (field === undefined)
    throw new TypeError("event target must be a tmux pane, window or session ID");
  return `#{==:#{${field}},${target}}`;
}

export async function fireEvent(
  runtime: RuntimeContext,
  name: UserEventName,
  options: EventFireOptions = {},
): Promise<void> {
  requireEventName(name);
  if (!name.startsWith("@")) throw new TypeError("user event names must begin with @");
  const { target, ...commandOptions } = options;
  const daemon = await requireEventCapability(
    runtime,
    "native-events",
    "native event firing",
    options.signal,
  );
  if (target === undefined) {
    await runCommand(runtime, ["set-hook", "-E", "--", literalFormat(name)], {
      ...commandOptions,
      daemon,
    });
    return;
  }
  const missing = `libtmux-event-target-${randomUUID()}`;
  const [answer] = await runCommand(
    runtime,
    [
      "if-shell",
      "-F",
      "-t",
      target,
      eventTargetCondition(target),
      quoteCommand(["set-hook", "-E", "-t", target, "--", literalFormat(name)]),
      quoteCommand(["display-message", "-p", missing]),
    ],
    { ...commandOptions, daemon },
  );
  if (answer === missing)
    throw new ObjectNotFoundError({ message: `tmux event target ${target} was not found` });
}
