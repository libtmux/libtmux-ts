import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createSourceFile,
  isClassDeclaration,
  isFunctionDeclaration,
  isPropertyDeclaration,
  isVariableStatement,
  ScriptTarget,
  type SourceFile,
  type Statement,
} from "typescript-floor";
import { GENERATED_FORMAT_FIELDS } from "../../src/_generated/format_fields.js";
import {
  ALIAS_MODELS,
  fieldsForHandle,
  type HandleField,
} from "../generate-formats/generate-formats.js";
import { packageRoot } from "../package_root.js";

/**
 * Read the public surface of the handle classes out of their source.
 *
 * Read from the source rather than from a documentation generator: typedoc
 * carries its own TypeScript, and the version it bundles cannot parse this
 * one's. Everything the reference needs — the signature, the prose, the example
 * — is already in the file, and taking it from there keeps the reference and the
 * example check reading exactly the same thing.
 */

/** The handle classes a consumer actually holds. */
export const SOURCES = [
  "src/server.ts",
  "src/session.ts",
  "src/window.ts",
  "src/pane.ts",
  "src/pane_set.ts",
  "src/pane_tail.ts",
  "src/program.ts",
  "src/activity_journal.ts",
  "src/client.ts",
  "src/selection.ts",
];

/**
 * Symbols that carry no example of their own, with the reason.
 *
 * Kept short and specific. A general exemption would let the rule decay into a
 * suggestion, which is the failure mode the example check exists to prevent.
 */
export const EXEMPT = new Set(["constructor", "equals", "toString"]);

/**
 * Interfaces that are API rather than an options bag.
 *
 * `Selection` is the type most of this library hands back, so its methods are
 * documented like a class's. An options bag is described as a whole instead —
 * asking for an example on each field documents nothing.
 */
const BEHAVIOURAL = new Set(["Selection"]);

const fieldsByName = new Map<string, HandleField>(
  ALIAS_MODELS.flatMap((model) =>
    fieldsForHandle(model, GENERATED_FORMAT_FIELDS).map(
      (field) => [`${model}.${field.alias}`, field] as const,
    ),
  ),
);

export interface Member {
  readonly formatField?: HandleField;
  /** TypeScript from a fenced example or a generated snapshot field read. */
  readonly example: string | undefined;
  readonly file: string;
  readonly kind: "getter" | "method" | "property";
  readonly line: number;
  readonly name: string;
  /** The doc comment's prose, with the example and the comment leader removed. */
  readonly prose: string;
  /** The declaration as written, minus its body. */
  readonly signature: string;
}

export interface PublicMember extends Member {
  readonly owner: string;
}

export type DocumentedPublicMember = PublicMember & { readonly example: string };

/** Refuse a public surface that would let either symbol gate skip an example. */
export function requireSymbolExamples(
  members: readonly PublicMember[],
): readonly DocumentedPublicMember[] {
  const missing = members.filter(
    (member) => member.example === undefined || member.example.trim() === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `${String(missing.length)} of ${String(members.length)} public symbols have no example:\n` +
        missing
          .map(
            (member) => `  ${member.file}:${String(member.line)}  ${member.owner}.${member.name}`,
          )
          .join("\n"),
    );
  }
  return members as readonly DocumentedPublicMember[];
}

export interface ApiClass {
  readonly file: string;
  readonly members: readonly Member[];
  readonly name: string;
  readonly prose: string;
}

export interface ApiDeclaration {
  readonly example: string | undefined;
  readonly file: string;
  readonly kind: "const" | "function" | "type";
  readonly line: number;
  readonly name: string;
  readonly prose: string;
  readonly signatures: readonly string[];
}

export type DocumentedApiDeclaration = ApiDeclaration & { readonly example: string };

export function requireRootExamples(
  declarations: readonly ApiDeclaration[],
): readonly DocumentedApiDeclaration[] {
  const missing = declarations.filter(
    (entry) => entry.example === undefined || entry.example.trim() === "",
  );
  if (missing.length > 0) {
    throw new Error(
      `root API declarations have no example:\n${missing
        .map((entry) => `  ${entry.file}:${String(entry.line)}  ${entry.name}`)
        .join("\n")}`,
    );
  }
  return declarations as readonly DocumentedApiDeclaration[];
}

function docAbove(
  lines: readonly string[],
  index: number,
): { end: number; start: number } | undefined {
  let end = index - 1;
  while (/^\s*\/\/\s*eslint-disable-next-line\b/u.test(lines[end] ?? "")) end -= 1;
  while (end >= 0 && (lines[end] ?? "").trim() === "") end -= 1;
  if (end < 0 || !(lines[end] ?? "").trimEnd().endsWith("*/")) return undefined;
  let start = end;
  while (start >= 0 && !(lines[start] ?? "").trim().startsWith("/**")) start -= 1;
  return start < 0 ? undefined : { end, start };
}

/** Preserve class examples for rendering and the executable documentation gates. */
function docBody(block: readonly string[]): string[] {
  return block.slice(1, -1).map((line) => line.replace(/^\s*\*\s?/u, "").trimEnd());
}

/** Split a member's doc comment into its prose and its example. */
function readDoc(block: readonly string[]): { example: string | undefined; prose: string } {
  const body = docBody(block);
  const open = body.findIndex((line) => line.trim() === "```ts");
  if (open < 0) return { example: undefined, prose: body.join("\n").trim() };
  const close = body.findIndex((line, at) => at > open && line.trim() === "```");
  return {
    example: body.slice(open + 1, close < 0 ? undefined : close).join("\n"),
    prose: [...body.slice(0, open), ...(close < 0 ? [] : body.slice(close + 1))].join("\n").trim(),
  };
}

function fieldSignature(signature: string): string {
  // A field's type can itself contain an equals sign in a generic default.
  const source = createSourceFile(
    "api-property.ts",
    `class Signature {\n${signature}\n}`,
    ScriptTarget.Latest,
  );
  const [entry] = source.statements;
  if (entry === undefined || !isClassDeclaration(entry)) return signature;
  const [field] = entry.members;
  if (field === undefined || !isPropertyDeclaration(field) || field.type === undefined)
    return signature;

  return source.text.slice(field.getStart(source), field.type.end);
}

/** The declaration as written, gathered across lines and stripped of its body. */
function signatureAt(lines: readonly string[], index: number, property: boolean): string {
  const collected: string[] = [];
  for (let at = index; at < lines.length && at < index + 12; at += 1) {
    const line = lines[at] ?? "";
    collected.push(line.trim());
    // A return type can contain its own braces and member terminators.
    if (/^ {2}\S.*(?:;|[^:<]\s+\{)\s*$/u.test(line)) break;
  }
  const signature = collected.join("\n");
  return (property && signature.includes("=") ? fieldSignature(signature) : signature)
    .replace(/\s*\{\s*$/u, "")
    .replace(/;$/u, "")
    .replace(/\s+/gu, " ")
    .trim();
}

interface ParsedDeclaration {
  readonly hasBody: boolean;
  readonly signature: string;
}

/** Read through the type, stopping before a function body or a constant's value. */
function declarationOf(statement: Statement, source: SourceFile): ParsedDeclaration {
  const body = isFunctionDeclaration(statement) ? statement.body : undefined;
  const value = isVariableStatement(statement)
    ? statement.declarationList.declarations[0]
    : undefined;
  const end = body?.getStart(source) ?? value?.type?.end ?? value?.name.end ?? statement.end;
  const text = source.text
    .slice(statement.getStart(source), end)
    .replace(/^export /u, "")
    .trimEnd();
  return { hasBody: body !== undefined, signature: text.endsWith(";") ? text : `${text};` };
}

const rootDeclaration =
  /^export (?:declare )?(?:abstract )?(?:async )?(function|class|interface|type|const|enum) ([\w$]+)/u;
const localAlias = /^export \{ [\w$]+ as ([\w$]+) \};?$/u;

function declarationsOf(
  source: string,
  file: string,
  wanted: ReadonlyMap<string, ApiDeclaration["kind"]>,
): readonly ApiDeclaration[] {
  const lines = source.split("\n");
  const declarations = new Map<string, ApiDeclaration>();

  const parsed = createSourceFile(file, source, ScriptTarget.Latest);
  for (const statement of parsed.statements) {
    const { line: index } = parsed.getLineAndCharacterOfPosition(statement.getStart(parsed));
    const declared = rootDeclaration.exec(lines[index] ?? "");
    if (declared === null) continue;
    const kind = declared[1];
    if (kind !== "function" && kind !== "const" && kind !== "type") continue;
    const name = declared[2] ?? "";
    if (wanted.get(name) !== kind) continue;

    const doc = docAbove(lines, index);
    const read =
      doc === undefined
        ? { example: undefined, prose: "" }
        : readDoc(lines.slice(doc.start, doc.end + 1));
    const key = `${kind}:${name}`;
    const existing = declarations.get(key);
    const declaration = declarationOf(statement, parsed);
    if (existing === undefined) {
      declarations.set(key, {
        example: read.example,
        file,
        kind,
        line: index + 1,
        name,
        prose: read.prose,
        signatures: [declaration.signature],
      });
    } else {
      if (declaration.hasBody) continue;
      declarations.set(key, {
        ...existing,
        example: existing.example ?? read.example,
        prose: existing.prose === "" ? read.prose : existing.prose,
        signatures: [...existing.signatures, declaration.signature],
      });
    }
  }
  return [...declarations.values()];
}

// A generic may contain a `>` — `batch<const T extends Planned<X>[]>` — so the
// parameter list ends at the `(` after it. The name alternation carries
// `[Symbol.iterator]`, which a plain-identifier group drops from the reference.
const MEMBER =
  /^ {2}(?:public )?(?:declare )?(?:static )?(?:readonly )?(?:async )?(?:(get|set) )?([a-zA-Z][a-zA-Z0-9_]*|\[[^\]]+\])(<[^(]*>)?\s*([(:])/u;

/** Every documented public member of every exported class in `source`. */
export function classesOf(source: string, file: string): readonly ApiClass[] {
  const lines = source.split("\n");
  const classes: { members: Member[]; name: string; prose: string }[] = [];
  let current: { members: Member[]; name: string; prose: string } | undefined;

  for (const [index, line] of lines.entries()) {
    const opened = /^export (?:abstract )?class (\w+)/u.exec(line);
    if (opened !== null) {
      const doc = docAbove(lines, index);
      current = {
        members: [],
        name: opened[1] ?? "",
        prose:
          doc === undefined
            ? ""
            : docBody(lines.slice(doc.start, doc.end + 1))
                .join("\n")
                .trim(),
      };
      classes.push(current);
      continue;
    }
    const declared = /^export interface (\w+)/u.exec(line);
    if (declared !== null) {
      // An interface can be either an options bag or a behavioural type. The
      // fields of a bag are described by the bag; the methods of a type like
      // `Selection` are the API, and are collected below.
      const doc = docAbove(lines, index);
      current = {
        members: [],
        name: declared[1] ?? "",
        prose:
          doc === undefined
            ? ""
            : docBody(lines.slice(doc.start, doc.end + 1))
                .join("\n")
                .trim(),
      };
      if (BEHAVIOURAL.has(current.name)) classes.push(current);
      else current = undefined;
      continue;
    }
    if (line === "}" || line.startsWith("export type ")) current = undefined;
    if (current === undefined) continue;

    const match = MEMBER.exec(line);
    if (match === null) continue;
    const name = match[2] ?? "";
    if (name === "" || match[1] === "set" || EXEMPT.has(name)) continue;
    if (/^ {2}(private|declare private)/u.test(line)) continue;
    const isCall = match[3] !== undefined || match[4] === "(";
    const isGetter = match[1] === "get";
    // A readonly field is surface a reader navigates — `pane.server` is how a
    // handle gets back to its server — so it is documented like a getter. A
    // writable field belongs to an options bag, which is described as a whole
    // rather than field by field. The prefixes match MEMBER's own: a predicate
    // narrower than the pattern feeding it is how a member goes quietly exempt.
    const isReadonlyField =
      !isCall && !isGetter && /^ {2}(?:public )?(?:declare )?(?:static )?readonly /u.test(line);
    if (!isCall && !isGetter && !isReadonlyField) continue;

    const doc = docAbove(lines, index);
    const field = isReadonlyField
      ? fieldsByName.get(`${current.name.toLowerCase()}.${name}`)
      : undefined;
    const block = doc === undefined ? [] : lines.slice(doc.start, doc.end + 1);
    const read =
      field !== undefined && block.length === 1 && block[0]?.trim() === `/** ${field.summary} */`
        ? { example: `${field.example};`, prose: field.summary }
        : readDoc(block);
    current.members.push({
      ...(field === undefined ? {} : { formatField: field }),
      example: read.example,
      file,
      kind: isGetter ? "getter" : isCall ? "method" : "property",
      line: index + 1,
      name,
      prose: read.prose,
      signature: signatureAt(lines, index, isReadonlyField),
    });
  }
  return classes.map((entry) => Object.assign({}, entry, { file }));
}

/** The whole documented surface, in the order a reader meets it. */
export async function readApiSurface(): Promise<readonly ApiClass[]> {
  const sources = await Promise.all(
    SOURCES.map(async (file) => ({
      file,
      source: await readFile(join(packageRoot, file), "utf8"),
    })),
  );
  return sources.flatMap(({ file, source }) => classesOf(source, file));
}

/** The root functions and scalar aliases whose validation semantics need prose. */
export type RootExportKind = "alias" | "class" | "const" | "function" | "interface" | "type";

/** One name the package root exports, found in the module that declares it. */
export interface RootExport {
  readonly declaredName: string;
  readonly deprecated: boolean;
  readonly example: string | undefined;
  readonly file: string;
  readonly kind: RootExportKind;
  readonly line: number;
  readonly name: string;
  /** The first sentence of the doc comment. */
  readonly summary: string;
}

const namedReexport = /export\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"([^"]+)"\s*;?/gu;

interface RootSpecifier {
  readonly declaredName: string;
  readonly from: string;
  readonly name: string;
}

/**
 * Every name `src/index.ts` re-exports, with the module it comes from.
 *
 * Only `export { a, type B as C } from "./m.js"` can be followed to a
 * declaration. Any other export form (`export * from`, `export * as ns from`,
 * a bare `export { x }`, `export const`, `export default`, ...) names things
 * this reader cannot trace, and skipping one would drop it from the reference
 * without a sound, so it throws.
 *
 * @throws Error naming the first export statement it cannot follow.
 */
export function rootExportNames(index: string): readonly RootSpecifier[] {
  const code = index.replace(/\/\*[^]*?\*\//gu, "").replace(/^\s*\/\/.*$/gmu, "");
  const names: RootSpecifier[] = [];
  for (const match of code.matchAll(namedReexport)) {
    for (const part of (match[1] ?? "").split(",")) {
      const [sourceName = "", alias] = part.trim().split(/\s+as\s+/u);
      const declaredName = sourceName.replace(/^type\s+/u, "");
      if (declaredName !== "") {
        names.push({ declaredName, from: match[2] ?? "", name: alias ?? declaredName });
      }
    }
  }
  const untraceable = /^\s*export\b[^\n]*/mu.exec(code.replace(namedReexport, ""));
  if (untraceable !== null) {
    throw new Error(
      `src/index.ts has an export the API reference cannot trace: ${untraceable[0].trim()}. Re-export names one by one with \`export { name } from "./module.js"\`.`,
    );
  }
  return names;
}

function moduleFile(from: string): string {
  return join("src", from.replace(/^\.\//u, "").replace(/\.js$/u, ".ts"));
}

function firstSentence(prose: string): string {
  const paragraph = prose.split(/\n\s*\n/u)[0] ?? "";
  const flat = paragraph.replace(/\s+/gu, " ").trim();
  const end = /[.!?](?=\s|$)/u.exec(flat);
  return (end === null ? flat : flat.slice(0, end.index + 1)).trim();
}

/**
 * Every root export, derived from `src/index.ts` rather than listed by hand.
 *
 * A name added to the root shows up here with no change to this file, and one
 * whose declaration cannot be found, or that has no doc comment, fails the
 * run: the reference cannot fall behind the root without somebody noticing.
 */
export async function readRootExports(root: string = packageRoot): Promise<readonly RootExport[]> {
  const names = rootExportNames(await readFile(join(root, "src/index.ts"), "utf8"));
  const files = [...new Set(names.map(({ from }) => moduleFile(from)))];
  const sources = new Map<string, readonly string[]>(
    await Promise.all(
      files.map(
        async (file) => [file, (await readFile(join(root, file), "utf8")).split("\n")] as const,
      ),
    ),
  );
  const problems: string[] = [];
  const found: RootExport[] = [];
  for (const { declaredName, from, name } of names) {
    const file = moduleFile(from);
    const lines = sources.get(file) ?? [];
    let best: RootExport | undefined;
    for (const [index, line] of lines.entries()) {
      const match = rootDeclaration.exec(line);
      if ((match?.[2] ?? localAlias.exec(line)?.[1]) !== declaredName) continue;
      const doc = docAbove(lines, index);
      const block = doc === undefined ? [] : lines.slice(doc.start, doc.end + 1);
      // A one-line `/** … */` has no leader lines for `readDoc` to strip.
      const read =
        doc === undefined
          ? { example: undefined, prose: "" }
          : doc.start === doc.end
            ? readDoc([
                "/**",
                ` * ${(block[0] ?? "").replace(/^\s*\/\*\*\s*|\s*\*\/\s*$/gu, "")}`,
                " */",
              ])
            : readDoc(block);
      const kind = match?.[1] === "enum" ? "const" : ((match?.[1] ?? "alias") as RootExportKind);
      const candidate: RootExport = {
        declaredName,
        deprecated: read.prose.includes("@deprecated"),
        example: read.example,
        file,
        kind,
        line: index + 1,
        name,
        summary: read.prose.startsWith("@deprecated")
          ? `Deprecated: ${firstSentence(read.prose.replace(/^@deprecated\s*/u, ""))}`
          : firstSentence(read.prose),
      };
      // A name declared twice, as a value and as a type, is documented by
      // whichever declaration carries the comment.
      if (best === undefined || (best.summary === "" && candidate.summary !== "")) best = candidate;
    }
    if (best === undefined) problems.push(`${name}: no declaration in ${file}`);
    else if (best.summary === "")
      problems.push(`${name}: no doc comment at ${file}:${String(best.line)}`);
    else found.push(best);
  }
  if (problems.length > 0) {
    throw new Error(`root exports the reference cannot document:\n  ${problems.join("\n  ")}`);
  }
  return found;
}

function usePublicName(declaration: ApiDeclaration, name: string): ApiDeclaration {
  if (declaration.name === name) return declaration;
  return {
    ...declaration,
    name,
    signatures: declaration.signatures.map((signature) =>
      signature.replace(
        /^((?:(?:declare|async) )*(?:function|const|type) )[\w$]+/u,
        (_match, prefix: string) => prefix + name,
      ),
    ),
  };
}

/** The root declarations that get a full entry, with their example. */
export async function readRootApiSurface(
  root: string = packageRoot,
): Promise<readonly ApiDeclaration[]> {
  const exports = await readRootExports(root);
  type PublicNames = { readonly kind: ApiDeclaration["kind"]; readonly names: string[] };
  const byFile = new Map<string, Map<string, PublicNames>>();
  for (const { declaredName, example, file, kind, name } of exports) {
    if (kind !== "function" && !((kind === "const" || kind === "type") && example !== undefined)) {
      continue;
    }
    const wanted = byFile.get(file) ?? new Map<string, PublicNames>();
    const entry = wanted.get(declaredName);
    if (entry === undefined) wanted.set(declaredName, { kind, names: [name] });
    else entry.names.push(name);
    byFile.set(file, wanted);
  }
  const read = await Promise.all(
    [...byFile].map(async ([file, declarations]) => {
      const wanted = new Map([...declarations].map(([name, { kind }]) => [name, kind]));
      const found = declarationsOf(await readFile(join(root, file), "utf8"), file, wanted);
      const missing = [...wanted.keys()].filter(
        (name) => !found.some((entry) => entry.name === name && entry.kind === wanted.get(name)),
      );
      const publicExports = found.flatMap((entry) =>
        (declarations.get(entry.name)?.names ?? []).map((name) => usePublicName(entry, name)),
      );
      return { found: publicExports, missing };
    }),
  );
  const missing = read.flatMap((entry) => entry.missing);
  if (missing.length > 0) throw new Error(`root API declarations not found: ${missing.join(", ")}`);
  const declarations = read.flatMap((entry) => entry.found);
  return declarations;
}
