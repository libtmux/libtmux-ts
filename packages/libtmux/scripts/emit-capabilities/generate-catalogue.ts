import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TmuxHookEntry, TmuxOptionEntry } from "../../src/capabilities.js";
import type { OptionScope } from "../../src/constants.js";
import { packageRoot } from "../package_root.js";

/**
 * Regenerate the catalogue from a local tmux checkout with the supported tags.
 * Use `bun run capabilities:catalogue /path/to/tmux` from this package.
 */
const source = process.argv[2];
if (source === undefined || process.argv.length !== 3) {
  throw new Error("usage: bun run capabilities:catalogue /path/to/tmux");
}
const checkout = resolve(source);

function git(...args: readonly string[]): string {
  return execFileSync("git", ["-C", checkout, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_NO_LAZY_FETCH: "1" },
  });
}

const SCOPES = ["server", "session", "window", "pane"] as const;
const TYPES = ["string", "number", "key", "colour", "flag", "choice", "command"] as const;
const HOOK_SCOPES = {
  HOOK: ["session"],
  AFTER_HOOK: ["session"],
  WINDOW_HOOK: ["window"],
  PANE_HOOK: ["window", "pane"],
} as const satisfies Readonly<Record<string, readonly OptionScope[]>>;

function commandNames(source: string): readonly string[] {
  const table = /const struct cmd_entry \*cmd_table\[\] = \{([^]*?)^\};/mu.exec(source)?.[1];
  if (table === undefined) throw new Error("tmux command table not found");
  return [...table.matchAll(/&cmd_([a-z0-9_]+)_entry/gu)].map((row) =>
    row[1]!.replaceAll("_", "-"),
  );
}

function optionTables(source: string): {
  readonly options: ReadonlyMap<string, Omit<TmuxOptionEntry, "since">>;
  readonly hooks: ReadonlyMap<string, Omit<TmuxHookEntry, "since">>;
} {
  const table = /const struct options_table_entry options_table\[\] = \{([^]*?)^\};/mu.exec(
    source,
  )?.[1];
  if (table === undefined) throw new Error("tmux options table not found");

  const choices = new Map(
    [...source.matchAll(/static const char \*(\w+)\[\] = \{([^]*?)\};/gu)].map((row) => [
      row[1]!,
      [...row[2]!.matchAll(/"([^"]*)"/gu)].map((choice) => choice[1]!),
    ]),
  );
  const options = new Map<string, Omit<TmuxOptionEntry, "since">>();
  for (const [, name, body] of table.matchAll(/^\t\{ \.name = "([^"]+)",([^]*?)^\t\},/gmu)) {
    const type = TYPES.find((kind) =>
      body!.includes(`.type = OPTIONS_TABLE_${kind.toUpperCase()}`),
    );
    const scope = /\.scope = ([A-Z_|]+)/u.exec(body!)?.[1];
    const scopes = SCOPES.filter((value) =>
      scope?.includes(`OPTIONS_TABLE_${value.toUpperCase()}`),
    );
    if (type === undefined || scopes.length === 0) throw new Error(`metadata missing for ${name}`);
    const array = body!.includes("OPTIONS_TABLE_IS_ARRAY");
    const words = choices.get(/\.choices = (\w+)/u.exec(body!)?.[1] ?? "");
    if (type === "choice" && words === undefined) throw new Error(`choices missing for ${name}`);
    options.set(name!, { type, scopes, array, ...(words === undefined ? {} : { choices: words }) });
  }

  const hooks = new Map<string, Omit<TmuxHookEntry, "since">>();
  for (const [, macro, name] of table.matchAll(/^\tOPTIONS_TABLE_([A-Z_]*HOOK)\("([^"]+)"/gmu)) {
    const scopes = HOOK_SCOPES[macro as keyof typeof HOOK_SCOPES];
    if (scopes === undefined) throw new Error(`unknown hook macro ${macro}`);
    hooks.set(macro === "AFTER_HOOK" ? `after-${name}` : name!, { scopes });
  }
  if (options.size === 0 || hooks.size === 0) throw new Error("empty tmux option or hook table");
  return { options, hooks };
}

function changes<Row extends object>(
  previous: Map<string, Row & { readonly since: string }>,
  current: ReadonlyMap<string, Row>,
  release: string,
): Record<string, (Row & { readonly since: string }) | null> {
  const updated: Record<string, (Row & { readonly since: string }) | null> = {};
  const names = new Set([...previous.keys(), ...current.keys()]);
  for (const name of [...names].sort()) {
    const before = previous.get(name);
    const row = current.get(name);
    const after = row === undefined ? null : { ...row, since: before?.since ?? release };
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    updated[name] = after;
    if (after === null) previous.delete(name);
    else previous.set(name, after);
  }
  return updated;
}

function tablesByScope(
  scopes: ReadonlyMap<OptionScope, ReadonlySet<string>>,
  name: string,
): string {
  const rows = [...scopes].map(
    ([scope, names]) =>
      `  readonly ${scope}: ${
        [...names]
          .sort()
          .map((value) => JSON.stringify(value))
          .join(" | ") || "never"
      };`,
  );
  return `interface ${name} {\n${rows.join("\n")}\n}\n`;
}

const matrix = await readFile(join(packageRoot, "../../.github/ci-matrix.txt"), "utf8");
const releases = [...matrix.matchAll(/^supported (\S+)$/gmu)].map((row) => row[1]!);
if (releases.length === 0) throw new Error("no supported tmux releases");

const commands = new Map<string, { readonly since: string }>();
const options = new Map<string, TmuxOptionEntry>();
const hooks = new Map<string, TmuxHookEntry>();
const optionNames = new Map(SCOPES.map((scope) => [scope, new Set<string>()]));
const indexedNames = new Map(SCOPES.map((scope) => [scope, new Set<string>()]));
const updates = [];
for (const release of releases) {
  const revision = git("rev-parse", `${release}^{commit}`).trim();
  const native = optionTables(git("show", `${revision}:options-table.c`));
  for (const [name, option] of native.options) {
    for (const scope of option.scopes) {
      optionNames.get(scope)!.add(name);
      if (option.array) indexedNames.get(scope)!.add(name);
    }
  }
  updates.push({
    release,
    revision,
    commands: changes(
      commands,
      new Map(commandNames(git("show", `${revision}:cmd.c`)).map((name) => [name, {}])),
      release,
    ),
    options: changes(options, native.options, release),
    hooks: changes(hooks, native.hooks, release),
  });
}

async function write(path: string, content: string): Promise<void> {
  const formatted = execFileSync("oxfmt", ["--stdin-filepath", path], {
    encoding: "utf8",
    input: content,
  });
  await writeFile(join(packageRoot, path), formatted);
}

await write(
  "src/_generated/tmux_catalogue.ts",
  "// Generated by scripts/emit-capabilities/generate-catalogue.ts.\n" +
    `import type { CatalogueUpdate } from "../_internal/support/tmux_catalogue.js";\n\n` +
    `export const CATALOGUE_UPDATES: readonly CatalogueUpdate[] = ${JSON.stringify(updates)};\n`,
);
const publicPath = "src/capabilities.ts";
const definitions = await readFile(join(packageRoot, publicPath), "utf8");
const startMarker = "// BEGIN generated option names\n";
const start = definitions.indexOf(startMarker);
const end = definitions.indexOf("// END generated option names");
if (start < 0 || end < start) throw new Error("option name markers not found");
const generatedNames =
  tablesByScope(optionNames, "BuiltinOptionsByScope") +
  "\n" +
  tablesByScope(indexedNames, "IndexedOptionsByScope");
await write(
  publicPath,
  definitions.slice(0, start + startMarker.length) + generatedNames + definitions.slice(end),
);
