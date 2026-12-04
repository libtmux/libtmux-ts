import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";

const matrix = new URL("../../../../.github/ci-matrix.txt", import.meta.url);
const publicTypes = new URL("../../src/types.ts", import.meta.url);
const destination = new URL("../../src/_generated/hook_names.ts", import.meta.url);
const scopeByMacro = {
  AFTER_HOOK: "session",
  HOOK: "session",
  PANE_HOOK: "pane",
  WINDOW_HOOK: "window",
} as const;

async function generate(nativeSource: string, mode: string): Promise<void> {
  const releases = [...(await readFile(matrix, "utf8")).matchAll(/^supported (\S+)$/gmu)].map(
    ([, release]) => release!,
  );
  const changes = new Map<string, Record<string, string | null>>();
  let previous = new Map<string, string>();
  for (const release of releases) {
    const source = execFileSync("git", ["-C", nativeSource, "show", `${release}:options-table.c`], {
      encoding: "utf8",
    });
    const current = new Map<string, string>();
    for (const [, macro, entry] of source.matchAll(
      /^\s+OPTIONS_TABLE_(AFTER_HOOK|HOOK|PANE_HOOK|WINDOW_HOOK)\("([\w-]+)"\s*[,)]/gmu,
    )) {
      const name = macro === "AFTER_HOOK" ? `after-${entry}` : entry!;
      current.set(name, scopeByMacro[macro as keyof typeof scopeByMacro]);
    }
    if (current.size === 0) throw new Error(`tmux ${release} has no hook definitions`);
    for (const name of new Set([...previous.keys(), ...current.keys()])) {
      if (previous.get(name) === current.get(name)) continue;
      const history = changes.get(name) ?? {};
      history[release] = current.get(name) ?? null;
      changes.set(name, history);
    }
    previous = current;
  }
  const header =
    "// Generated from the supported tmux tags' options-table.c by generate-hook-names.ts.";
  const entries = [...changes]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([name, history]) =>
        `  "${name}": { ${Object.entries(history)
          .map(([release, table]) => `"${release}": ${JSON.stringify(table)}`)
          .join(", ")} },`,
    );
  const scopeTypes = [
    "interface ScopeHookNames {",
    '  readonly server: ScopeHookNames["session"] | ScopeHookNames["window"];',
  ];
  for (const scope of ["session", "window", "pane"]) {
    const names = [...changes]
      .sort(([left], [right]) => left.localeCompare(right))
      .filter(([, history]) =>
        Object.values(history).some(
          (table) => scope === table || (scope === "window" && table === "pane"),
        ),
      );
    scopeTypes.push(
      `  readonly ${scope}:`,
      ...names.map(([name], index) => `    | "${name}"${index === names.length - 1 ? ";" : ""}`),
    );
  }
  const output = [header, "export const NATIVE_HOOKS = {", ...entries, "} as const;", ""].join(
    "\n",
  );
  const typesSource = await readFile(publicTypes, "utf8");
  const begin = "// <libtmux-generated-hook-names>";
  const end = "// </libtmux-generated-hook-names>";
  const region = new RegExp(`${begin}[\\s\\S]*?${end}`, "u");
  if (!region.test(typesSource)) throw new Error("public hook type markers are missing");
  const rendered = typesSource.replace(region, [begin, ...scopeTypes, "}", end].join("\n"));
  if (mode === "--write") {
    await writeFile(destination, output);
    await writeFile(publicTypes, rendered);
  } else if ((await readFile(destination, "utf8")) !== output || rendered !== typesSource) {
    throw new Error("native hook names differ");
  }
}

if (import.meta.main) {
  const [, , mode, source, ...rest] = Bun.argv;
  if ((mode !== "--write" && mode !== "--check") || source === undefined || rest.length !== 0) {
    throw new Error("usage: generate-hook-names.ts (--write|--check) TMUX_SOURCE");
  }
  await generate(source, mode);
}
