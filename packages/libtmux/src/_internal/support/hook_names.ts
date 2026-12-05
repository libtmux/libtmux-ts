import { NATIVE_HOOKS } from "../../_generated/hook_names.js";
import type { HookScope, NativeHookName, TmuxVersion } from "../../types.js";
import { parseTmuxVersion, tmuxVersionAtLeast } from "../runtime/tmux_version.js";

type Names = keyof typeof NATIVE_HOOKS;
type Table = Exclude<HookScope, "server">;
export function isNativeHook(name: string): name is Names {
  return Object.hasOwn(NATIVE_HOOKS, name);
}

/** The native option table a given release uses for this hook. */
export function nativeHookTable(name: Names, version: TmuxVersion): Table | null {
  let active: Table | null = null;
  for (const [release, scope] of Object.entries(NATIVE_HOOKS[name])) {
    if (!tmuxVersionAtLeast(version, parseTmuxVersion(release))) break;
    active = scope as Table | null;
  }
  return active;
}

export function hookFitsScope(scope: HookScope, table: Table): boolean {
  return scope === "server" || scope === table || (scope === "window" && table === "pane");
}

export function nativeHookNames<Scope extends HookScope>(
  scope: Scope,
  version: TmuxVersion | string,
): readonly NativeHookName<Scope>[] {
  const release = typeof version === "string" ? parseTmuxVersion(version) : version;
  return Object.freeze(
    Object.keys(NATIVE_HOOKS).filter((name): name is NativeHookName<Scope> => {
      if (!isNativeHook(name)) return false;
      const table = nativeHookTable(name, release);
      return table !== null && hookFitsScope(scope, table);
    }),
  );
}
