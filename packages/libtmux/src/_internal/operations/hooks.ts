import { HOOK_SCOPE_FLAG_MAP } from "../../constants.js";
import type { DaemonGuard } from "../../engine.js";
import { LibTmuxError } from "../../errors.js";
import type { HookBindingName, HookName, HookScope, SetHookOptions } from "../../types.js";
import type { RuntimeContext } from "../runtime/context.js";
import { hookFitsScope, isNativeHook, nativeHookTable } from "../support/hook_names.js";
import { literalFormat, runCommand } from "./command.js";
import { parseNameValueLine } from "./options.js";

export function hookScopeArguments(
  scope: HookScope,
  target: string | null | undefined,
): readonly string[] {
  const flag = HOOK_SCOPE_FLAG_MAP[scope];
  return [...(flag === "" ? [] : [flag]), ...(target == null ? [] : ["-t", target])];
}

/** `after-new-window[1]`, which is how tmux names one element of a hook. */
const INDEXED_HOOK = /^(?<name>.+)\[(?<index>\d+)\]$/u;

/**
 * Every hook tmux reports at one scope, keyed by the name a caller sets.
 *
 * tmux stores each hook as an array and prints one line per element, naming it
 * `after-new-window[0]`. Keyed by that, nothing composes: `setHook` and
 * `unsetHook` both take the bare name, so a hook that was just set could not be
 * read back under the name it was set with.
 *
 * The commands come back in tmux's index order, and a hook carrying none is
 * absent rather than present and empty.
 */
export async function showHooks<Scope extends HookScope>(
  runtime: RuntimeContext,
  scope: Scope,
  target?: string | null,
): Promise<ReadonlyMap<HookName<Scope>, readonly string[]>> {
  const daemon = scope === "server" ? (await runtime.capabilities.bind()).daemon : undefined;
  const ordinary = runCommand(runtime, ["show-hooks", ...hookScopeArguments(scope, target)], {
    daemon,
  });
  // The unqualified -g listing reads only global session hooks. The global
  // window table can also have user options whose names collide with those.
  const windowHooks =
    scope === "server" ? runCommand(runtime, ["show-hooks", "-g", "-w"], { daemon }) : [];
  const [local, globalWindow] = await Promise.all([ordinary, windowHooks]);
  const lines = [...local, ...globalWindow.filter((line) => !line.startsWith("@"))];
  const indexed = new Map<HookName<Scope>, Array<readonly [number, string]>>();
  for (const line of lines) {
    const parsed = parseNameValueLine(line);
    if (parsed === undefined) continue;
    const match = INDEXED_HOOK.exec(parsed[0]);
    const bareName = match?.groups?.["name"] ?? parsed[0];
    if (!bareName.startsWith("@")) {
      if (!isNativeHook(bareName) || (match === null && parsed[1] === "")) continue;
    }
    const name = bareName as HookName<Scope>;
    const index = Number(match?.groups?.["index"] ?? 0);
    const bucket = indexed.get(name);
    if (bucket === undefined) indexed.set(name, [[index, parsed[1]]]);
    else bucket.push([index, parsed[1]]);
  }
  const hooks = new Map<HookName<Scope>, readonly string[]>();
  for (const [name, elements] of indexed) {
    hooks.set(
      name,
      Object.freeze(
        [...elements].sort(([left], [right]) => left - right).map(([, command]) => command),
      ),
    );
  }
  return hooks;
}

async function hookDaemon(
  runtime: RuntimeContext,
  scope: HookScope,
  name: HookBindingName,
  options: SetHookOptions,
): Promise<DaemonGuard | undefined> {
  const bareName = INDEXED_HOOK.exec(name)?.groups?.["name"] ?? name;
  if (!isNativeHook(bareName)) return undefined;
  const { daemon, tmuxVersion } = await runtime.capabilities.bind(options.signal);
  const table = nativeHookTable(bareName, tmuxVersion);
  if (table !== null && !hookFitsScope(scope, table)) {
    throw new LibTmuxError(
      `${bareName} cannot be set at ${scope} scope on tmux ${tmuxVersion.raw}`,
      { subcommand: "set-hook" },
    );
  }
  return daemon;
}

/**
 * Bind a tmux command to a hook name at one scope.
 *
 * `append` adds to the commands the hook already holds rather than replacing
 * them, which is the only way to build the several a hook can run — and so the
 * only way to produce what {@link showHooks} reports.
 */
export async function setHook(
  runtime: RuntimeContext,
  scope: HookScope,
  target: string | null | undefined,
  name: HookBindingName,
  command: string,
  options: SetHookOptions = {},
): Promise<void> {
  const daemon = await hookDaemon(runtime, scope, name, options);
  await runCommand(
    runtime,
    [
      "set-hook",
      ...(options.append === true ? ["-a"] : []),
      ...hookScopeArguments(scope, target),
      // `--` keeps a name or command starting with `-` from being read as
      // one of set-hook's own flags.
      "--",
      literalFormat(name),
      command,
    ],
    { ...options, daemon },
  );
}

/** Remove every command bound to a hook name at one scope. */
export async function unsetHook(
  runtime: RuntimeContext,
  scope: HookScope,
  target: string | null | undefined,
  name: HookBindingName,
): Promise<void> {
  const daemon = await hookDaemon(runtime, scope, name, {});
  // `--` keeps a name starting with `-` from being read as a flag.
  await runCommand(runtime, [
    "set-hook",
    "-u",
    ...hookScopeArguments(scope, target),
    "--",
    literalFormat(name),
  ]);
  await runCommand(
    runtime,
    ["set-hook", "-u", ...hookScopeArguments(scope, target), "--", literalFormat(name)],
    { daemon },
  );
}
