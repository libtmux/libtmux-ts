import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { format } from "oxfmt";
import {
  EXEMPT,
  readApiSurface,
  readRootApiSurface,
  type ApiClass,
  type ApiDeclaration,
  type Member,
} from "./api_surface/api_surface.js";
import { slugify } from "./markdown_anchors.js";
import { packageRoot } from "./package_root.js";

/**
 * Write the API reference from the source that implements it.
 *
 * Generated here rather than by typedoc, which carries its own TypeScript and
 * cannot parse this one's. The reference is not a second description to keep in
 * step: it is the doc comments and their examples, which are already required
 * to exist and already compiled, arranged for reading.
 *
 * `--check` fails when the committed file no longer matches the source, so a
 * signature cannot change without the reference changing with it.
 */

const OUTPUT = "docs/api.md";
const SIGNATURE_WIDTH = 80;
const CLASS_INDENT = 2;

type SignatureScope = "member" | "root";

async function wrapSignature(signature: string, scope: SignatureScope): Promise<string> {
  const inClass = scope === "member";
  const source = inClass ? `declare class Signature {\n${signature};\n}\n` : signature;
  const { code, errors } = await format("api-signature.ts", source, {
    printWidth: SIGNATURE_WIDTH + (inClass ? CLASS_INDENT : 0),
    tabWidth: CLASS_INDENT,
  });
  if (errors.length > 0) {
    throw new Error(`Cannot format API signature: ${signature}\n${JSON.stringify(errors)}`);
  }
  if (!inClass) return code.trimEnd();
  return code
    .trimEnd()
    .split("\n")
    .slice(1, -1)
    .map((line) => line.slice(CLASS_INDENT))
    .join("\n")
    .replace(/;$/u, "");
}

async function wrapSignatures(
  signatures: readonly string[],
  scope: SignatureScope,
): Promise<ReadonlyMap<string, string>> {
  return new Map(
    await Promise.all(
      [...new Set(signatures)].map(
        async (signature) => [signature, await wrapSignature(signature, scope)] as const,
      ),
    ),
  );
}

/**
 * Turn a TSDoc `{@link}` into a link a reader can follow.
 *
 * The reference is doc comments arranged for reading, and a comment written
 * for an editor carries editor syntax. Passed through, it reaches the page as
 * literal `{@link Server.batch}` markup — thirteen of them, including four
 * bare member names that only mean something inside their class.
 *
 * A target this page documents becomes a link. One the package has but this
 * page does not — `TmuxCommandError` is thrown rather than documented here,
 * and `equals` is exempt — becomes code. A target that is neither is a typo,
 * and fails the run.
 */
const anchors = new Map<string, string>();
const unresolved: string[] = [];

function resolveLinks(prose: string, className?: string): string {
  // TSDoc also spells this `{@link target | text}`; the text replaces the
  // target in the rendering, and the target is still what has to resolve.
  return prose.replace(
    /\{@link\s+([^}|\s]+)(?:\s*\|\s*([^}]*?))?\s*\}/gu,
    (_match, target: string, label: string | undefined) => {
      const qualified =
        className === undefined || target.includes(".") ? target : `${className}.${target}`;
      const shown = label === undefined || label === "" ? `\`${target}\`` : label;
      const anchor = anchors.get(qualified) ?? anchors.get(target);
      if (anchor !== undefined) return `[${shown}](#${anchor})`;
      const segments = target.split(".");
      const known = exported.has(segments[0] ?? "") || EXEMPT.has(segments.at(-1) ?? "");
      if (!known) unresolved.push(target);
      return shown;
    },
  );
}

function anchorFor(className: string, member: string): string {
  // Slugified the way the heading itself will be, not approximated. A member
  // whose name carries punctuation — `[Symbol.iterator]` — is why the two have
  // to be the same function rather than two rules that happen to agree.
  return slugify(`${className}.${member}`);
}

interface MemberGroup {
  readonly members: readonly Member[];
  readonly name: string;
}

/** Keep overloads together so one documented member owns one stable anchor. */
function groupMembers(members: readonly Member[]): readonly MemberGroup[] {
  const grouped = new Map<string, Member[]>();
  for (const member of members) {
    const overloads = grouped.get(member.name);
    if (overloads === undefined) grouped.set(member.name, [member]);
    else overloads.push(member);
  }
  return [...grouped].map(([name, overloads]) => ({ members: overloads, name }));
}

function renderClass(entry: ApiClass, signatures: ReadonlyMap<string, string>): string {
  const lines: string[] = [`## ${entry.name}`, ""];
  if (entry.prose !== "") lines.push(resolveLinks(entry.prose, entry.name), "");

  const members = groupMembers(entry.members);
  const properties = members.filter(({ members: [member] }) => member?.kind !== "method");
  const methods = members.filter(({ members: [member] }) => member?.kind === "method");
  if (members.length > 0) {
    lines.push(
      members.map(({ name }) => `[\`${name}\`](#${anchorFor(entry.name, name)})`).join(" · "),
      "",
    );
  }

  for (const [heading, group] of [
    ["Properties", properties],
    ["Methods", methods],
  ] as const) {
    if (group.length === 0) continue;
    lines.push(`### ${heading}`, "");
    for (const memberGroup of group) {
      lines.push(`#### \`${entry.name}.${memberGroup.name}\``, "");
      for (const member of memberGroup.members) {
        lines.push("```ts", signatures.get(member.signature) ?? member.signature, "```", "");
        if (member.prose !== "") lines.push(resolveLinks(member.prose, entry.name), "");
        if (member.example !== undefined) {
          lines.push("```ts", member.example, "```", "");
        }
      }
    }
  }
  return lines.join("\n");
}

function renderDeclarations(
  title: string,
  declarations: readonly ApiDeclaration[],
  signatures: ReadonlyMap<string, string>,
): string {
  const heading = (entry: ApiDeclaration): string =>
    entry.kind === "type" ? `${entry.name} type` : entry.name;
  const lines = [
    `## ${title}`,
    "",
    declarations
      .map((entry) => "[`" + entry.name + "`](#" + slugify(heading(entry)) + ")")
      .join(" · "),
    "",
  ];
  for (const declaration of declarations) {
    lines.push("### `" + declaration.name + "`" + (declaration.kind === "type" ? " type" : ""), "");
    for (const signature of declaration.signatures) {
      lines.push("```ts", signatures.get(signature) ?? signature, "```", "");
    }
    if (declaration.prose !== "") lines.push(resolveLinks(declaration.prose), "");
    if (declaration.example !== undefined) {
      lines.push("```ts", declaration.example, "```", "");
    }
  }
  return lines.join("\n");
}

const surface = await readApiSurface();
const root = await readRootApiSurface();
const functions = root.filter((entry) => entry.kind === "function");
const types = root.filter((entry) => entry.kind === "type");

const exported = new Set(
  [
    ...(await readFile(join(packageRoot, "src/index.ts"), "utf8")).matchAll(
      /^export(?:\s+type)?\s*\{([^}]*)\}/gmu,
    ),
  ]
    .flatMap(([, names]) => (names ?? "").split(","))
    .map((name) => name.replace(/\btype\b/u, "").trim())
    .filter((name) => /^[A-Za-z_]\w*$/u.test(name)),
);
for (const entry of root) {
  anchors.set(entry.name, slugify(entry.kind === "type" ? `${entry.name} type` : entry.name));
}
for (const entry of surface) {
  anchors.set(entry.name, slugify(entry.name));
  for (const member of entry.members) {
    anchors.set(`${entry.name}.${member.name}`, anchorFor(entry.name, member.name));
  }
}
const memberSignatures = await wrapSignatures(
  surface.flatMap(({ members }) =>
    members.map(({ signature }) => signature).filter((line) => line.length > SIGNATURE_WIDTH),
  ),
  "member",
);
const rootSignatures = await wrapSignatures(
  root
    .flatMap(({ signatures }) => signatures)
    .filter((signature) => signature.split("\n").some((line) => line.length > SIGNATURE_WIDTH)),
  "root",
);
const rendered = [
  "# API reference",
  "",
  "Every entry is generated from the source that implements it, and every",
  "example here is compiled against the package on each run — `bun run",
  "typecheck:symbols` is what keeps that true.",
  "",
  "Start with the [README](../README.md) for a reading order and recipes; this",
  "page is for looking one thing up.",
  "",
  "It covers what `libtmux` itself exports. The package publishes further",
  "subpaths that this page does not list — `libtmux/testing` for the",
  "record-and-replay doubles, `libtmux/engine` for supplying a transport, and",
  "`libtmux/selection` for query documents — each introduced in the README",
  "where it is used. Not finding a name here means it lives on one of those,",
  "not that it is unpublished.",
  "",
  renderDeclarations("Functions", functions, rootSignatures),
  renderDeclarations("Type aliases", types, rootSignatures),
  surface.map((entry) => renderClass(entry, memberSignatures)).join("\n"),
]
  .join("\n")
  .replace(/\n{3,}/gu, "\n\n")
  .trimEnd();

if (unresolved.length > 0) {
  process.stderr.write(
    `A doc comment links to a name the package does not export: ${[...new Set(unresolved)].join(", ")}\n`,
  );
  process.exit(1);
}

const target = join(packageRoot, OUTPUT);
const wanted = `${rendered}\n`;

if (process.argv.includes("--check")) {
  const current = await readFile(target, "utf8").catch(() => undefined);
  if (current !== wanted) {
    process.stderr.write(
      `${OUTPUT} is out of date with the source. Run \`bun run docs:api\` and commit the result.\n`,
    );
    process.exit(1);
  }
  process.stdout.write(
    `${OUTPUT} matches the source: ${String(root.length)} root declarations, ${String(
      surface.length,
    )} classes, ${String(
      surface.reduce((total, entry) => total + entry.members.length, 0),
    )} members\n`,
  );
} else {
  await writeFile(target, wanted);
  process.stdout.write(
    `wrote ${OUTPUT}: ${String(root.length)} root declarations, ${String(
      surface.length,
    )} classes, ${String(
      surface.reduce((total, entry) => total + entry.members.length, 0),
    )} members\n`,
  );
}
