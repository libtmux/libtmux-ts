import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { format } from "oxfmt";
import { formatValueType } from "../src/_generated/field_types.js";
import { GENERATED_FORMAT_FIELDS } from "../src/_generated/format_fields.js";
import {
  EXEMPT,
  readApiSurface,
  readRootApiSurface,
  readRootExports,
  type ApiClass,
  type ApiDeclaration,
  type Member,
  type RootExport,
} from "./api_surface/api_surface.js";
import { decodedTypeNames, type HandleField } from "./generate-formats/generate-formats.js";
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
  // A parameter default is valid only on a method that has a body.
  const end = inClass && signature.includes(" = ") ? " {}" : ";";
  const container = end === ";" ? "declare class" : "class";
  const source = inClass ? `${container} Signature {\n${signature}${end}\n}\n` : signature;
  const { code, errors } = await format("api-signature.ts", source, {
    printWidth: SIGNATURE_WIDTH + (inClass ? CLASS_INDENT + end.length - 1 : 0),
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
    .slice(0, -end.length);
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

type ResolveLinks = (prose: string, className?: string) => string;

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

const since = new Map<string, string>(
  GENERATED_FORMAT_FIELDS.map(({ token, since }) => [token, since]),
);

function renderField(member: Member, { nullable, token }: HandleField): string {
  const version = since.get(token);
  if (version === undefined || member.example === undefined) {
    throw new Error(`Missing format or example for ${member.name}`);
  }
  const type = formatValueType(token);
  const name = type === undefined ? "string" : decodedTypeNames[type];
  const suffix = nullable ? " or `null`" : "";
  const example = member.example.replace(/;$/u, "");
  return `| \`${example}\` | \`#{${token}}\` | \`${name}\`${suffix} | ${version} |`;
}

function renderClass(
  entry: ApiClass,
  resolveLinks: ResolveLinks,
  signatures: ReadonlyMap<string, string>,
): string {
  const lines: string[] = [`## ${entry.name}`, ""];
  if (entry.prose !== "") lines.push(resolveLinks(entry.prose, entry.name), "");

  const fields: string[] = [];
  const other: Member[] = [];
  for (const member of entry.members) {
    const field = member.formatField;
    if (field === undefined) other.push(member);
    else fields.push(renderField(member, field));
  }
  const members = groupMembers(other);
  const properties = members.filter(({ members: [member] }) => member?.kind !== "method");
  const methods = members.filter(({ members: [member] }) => member?.kind === "method");
  if (fields.length > 0) {
    lines.push(`[Snapshot fields](#${slugify(entry.name + " fields")})`, "");
  }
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
  if (fields.length > 0) {
    lines.push(
      `### ${entry.name} fields`,
      "",
      "These values come from the same snapshot. The last column gives the",
      "first supported tmux version with the field.",
      "",
      "| Read | tmux format | Value | From |",
      "| --- | --- | --- | --- |",
      ...fields.toSorted(),
      "",
    );
  }
  return lines.join("\n");
}

function renderDeclarations(
  title: string,
  declarations: readonly ApiDeclaration[],
  resolveLinks: ResolveLinks,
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

/**
 * Every root export that has no entry of its own, in one table.
 *
 * Derived from the root module: a name added there appears here, with the
 * first sentence of its doc comment, and a name with no doc comment fails the
 * run. Classes and `Selection` have their own sections.
 */
function renderOtherExports(entries: readonly RootExport[], resolveLinks: ResolveLinks): string {
  const cells = entries.map((entry) => [
    `\`${entry.name}\``,
    entry.kind,
    resolveLinks(entry.summary).replaceAll("|", "\\|"),
    `\`${entry.file}\``,
  ]);
  // Padded the way the repository's formatter pads a table, so formatting the
  // generated page changes nothing and `docs:api:check` agrees with `format:check`.
  const header = ["Name", "Kind", "Summary", "Declared in"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((row) => (row[column] ?? "").length)),
  );
  const line = (row: readonly string[]): string =>
    `| ${row.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join(" | ")} |`;
  const rows = [
    line(header),
    `| ${widths.map((width) => "-".repeat(width)).join(" | ")} |`,
    ...cells.map(line),
  ];
  return [
    "## Other exports",
    "",
    "Everything else the package root exports: options and event types, the",
    "error classes, the direction and scope constants, and the deprecated",
    "aliases, which stay exported in 0.1.x with no removal scheduled. Each is",
    "described by its doc comment in the file named here.",
    "",
    ...rows,
    "",
  ].join("\n");
}

/** Render the reference using the public export names for headings and links. */
export function renderApiReference(
  surface: readonly ApiClass[],
  root: readonly ApiDeclaration[],
  rootExports: readonly RootExport[],
  wrapped?: {
    readonly member?: ReadonlyMap<string, string>;
    readonly root?: ReadonlyMap<string, string>;
  },
): string {
  const memberSignatures = wrapped?.member ?? new Map<string, string>();
  const rootSignatures = wrapped?.root ?? new Map<string, string>();
  const anchors = new Map<string, string>();
  const exported = new Set(rootExports.map(({ name }) => name));
  const unresolved = new Set<string>();
  for (const entry of root) {
    anchors.set(entry.name, slugify(entry.kind === "type" ? `${entry.name} type` : entry.name));
  }
  for (const entry of surface) {
    anchors.set(entry.name, slugify(entry.name));
    for (const member of entry.members) {
      anchors.set(
        `${entry.name}.${member.name}`,
        member.formatField === undefined
          ? anchorFor(entry.name, member.name)
          : slugify(entry.name + " fields"),
      );
    }
  }
  // Entries in the last table have no heading, but are still valid link targets.
  const resolveLinks: ResolveLinks = (prose, className) =>
    prose.replace(
      /\{@link\s+([^}|\s]+)(?:\s*\|\s*([^}]*?))?\s*\}/gu,
      (_match, target: string, label: string | undefined) => {
        const qualified =
          className === undefined || target.includes(".") ? target : `${className}.${target}`;
        const shown = label === undefined || label === "" ? `\`${target}\`` : label;
        const anchor = anchors.get(qualified) ?? anchors.get(target);
        if (anchor !== undefined) return `[${shown}](#${anchor})`;
        const segments = target.split(".");
        if (!exported.has(segments[0] ?? "") && !EXEMPT.has(segments.at(-1) ?? "")) {
          unresolved.add(target);
        }
        return shown;
      },
    );

  const otherExports = rootExports.filter(({ name }) => !anchors.has(name));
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
    "It covers every name the `libtmux` root exports: the classes, functions and",
    "constants below have entries of their own, and the rest are in the last",
    "table. The list is read from the root module, so a new export cannot be",
    "left out. The package publishes further subpaths that this page does not",
    "list — `libtmux/testing` for the record-and-replay doubles, `libtmux/engine`",
    "for supplying a transport, and `libtmux/selection` for query documents —",
    "each introduced in the README where it is used. A name missing from this",
    "page is on one of those.",
    "",
    renderDeclarations(
      "Functions",
      root.filter(({ kind }) => kind === "function"),
      resolveLinks,
      rootSignatures,
    ),
    renderDeclarations(
      "Constants",
      root.filter(({ kind }) => kind === "const"),
      resolveLinks,
      rootSignatures,
    ),
    renderDeclarations(
      "Type aliases",
      root.filter(({ kind }) => kind === "type"),
      resolveLinks,
      rootSignatures,
    ),
    surface.map((entry) => renderClass(entry, resolveLinks, memberSignatures)).join("\n"),
    renderOtherExports(otherExports, resolveLinks),
  ]
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trimEnd();

  if (unresolved.size > 0) {
    throw new Error(
      `A doc comment links to a name the package does not export: ${[...unresolved].join(", ")}`,
    );
  }
  return `${rendered}\n`;
}

if (import.meta.main) {
  const [surface, root, rootExports] = await Promise.all([
    readApiSurface(),
    readRootApiSurface(),
    readRootExports(),
  ]);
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
  const target = join(packageRoot, OUTPUT);
  const wanted = renderApiReference(surface, root, rootExports, {
    member: memberSignatures,
    root: rootSignatures,
  });
  const count = `${String(root.length)} root declarations, ${String(surface.length)} classes, ${String(
    surface.reduce((total, entry) => total + entry.members.length, 0),
  )} members`;
  if (process.argv.includes("--check")) {
    const current = await readFile(target, "utf8").catch(() => undefined);
    if (current !== wanted) {
      process.stderr.write(
        `${OUTPUT} is out of date with the source. Run \`bun run docs:api\` and commit the result.\n`,
      );
      process.exit(1);
    }
    process.stdout.write(`${OUTPUT} matches the source: ${count}\n`);
  } else {
    await writeFile(target, wanted);
    process.stdout.write(`wrote ${OUTPUT}: ${count}\n`);
  }
}
