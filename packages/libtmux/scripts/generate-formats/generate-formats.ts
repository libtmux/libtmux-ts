import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  GENERATED_FORMAT_FIELDS,
  type GeneratedFormatField,
} from "../../src/_generated/format_fields.js";
import {
  CRITERIA_RELATIONS_V1,
  criteriaFieldsForModel,
  renderGeneratedFormatSources,
  type FormatTypeLookup,
} from "../../src/_internal/codec/format_registry.js";
import { parseTmuxVersion, tmuxVersionAtLeast } from "../../src/_internal/runtime/tmux_version.js";
import { MINIMUM_TMUX } from "../../src/_internal/support/versions.js";
import type { FormatFieldName, FormatValueType } from "../../src/field_types.js";

export interface GenerateFormatsOptions {
  readonly mode: "check" | "write";
  readonly sourceDirectory: string;
  readonly includeHandles?: boolean;
  readonly includeSelection?: boolean;
}

const usage = "usage: generate-formats.ts (--check|--write)";
const taskRoot = fileURLToPath(new URL("../..", import.meta.url));
const valueTypePath = join(taskRoot, "tests/fixtures/tmux-format-value-types.json");
const fieldPath = join(taskRoot, "tests/fixtures/tmux-format-fields.json");
const generatedWhereRegionStart = "// <libtmux-generated-where-types>";
const generatedWhereRegionEnd = "// </libtmux-generated-where-types>";
const criteriaModels = ["session", "window", "pane", "client"] as const;
const criteriaInterfaceNames = {
  client: "ClientWhere",
  pane: "PaneWhere",
  session: "SessionWhere",
  window: "WindowWhere",
} as const;
const allowedScopes = new Set([
  "buffer",
  "client",
  "context",
  "event",
  "pane",
  "session",
  "universal",
  "window",
]);

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  return JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...expected].sort());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function occurrenceCount(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

/** The criteria type a field's domain calls for. */
const criteriaTypeForDomain: Readonly<Record<FormatValueType | "string", string>> = {
  boolean: "ScalarCriteria<boolean, RawFlag>",
  number: "ScalarCriteria<number, RawNumber>",
  "pane-id": "ScalarCriteria<PaneIdInput, never>",
  "session-id": "ScalarCriteria<SessionIdInput, never>",
  string: "ScalarCriteria",
  time: "ScalarCriteria<Date, RawNumber>",
  uint64: "ScalarCriteria<bigint, RawUnsignedInteger>",
  "window-id": "ScalarCriteria<WindowIdInput, never>",
};

function generatedWhereFieldEntries(
  fields: readonly GeneratedFormatField[],
  model: (typeof criteriaModels)[number],
  valueTypeFor?: FormatTypeLookup,
): readonly (readonly [name: string, criteriaType: string])[] {
  return criteriaFieldsForModel(aliasesForModel(fields, model), model, valueTypeFor)
    .map(({ criteriaName, domain }) => [criteriaName, criteriaTypeForDomain[domain]] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

function renderGeneratedWhereRelationsSource(): string {
  const lines = [
    "export interface WhereRelation {",
    '  readonly cardinality: "many" | "one";',
    "  readonly name: string;",
    "  readonly targetModel: WhereModel;",
    "}",
    "",
    "export const WHERE_RELATIONS_V1: Readonly<{",
  ];
  for (const model of ["client", "pane", "session", "window"] as const) {
    lines.push(`  readonly ${model}: readonly [`);
    for (const relation of CRITERIA_RELATIONS_V1[model]) {
      lines.push(
        "    {",
        `      readonly cardinality: ${JSON.stringify(relation.cardinality)};`,
        `      readonly name: ${JSON.stringify(relation.name)};`,
        `      readonly targetModel: ${JSON.stringify(relation.targetModel)};`,
        "    },",
      );
    }
    lines.push("  ];");
  }
  lines.push("}> = Object.freeze({");
  for (const model of ["client", "pane", "session", "window"] as const) {
    lines.push(`  ${model}: Object.freeze([`);
    for (const relation of CRITERIA_RELATIONS_V1[model]) {
      lines.push(
        `    Object.freeze({ cardinality: ${JSON.stringify(relation.cardinality)}, name: ${JSON.stringify(relation.name)}, targetModel: ${JSON.stringify(relation.targetModel)} }),`,
      );
    }
    lines.push("  ] as const),");
  }
  lines.push("} as const);", "");
  return lines.join("\n");
}

function renderGeneratedWhereFieldsSource(source: string): string {
  return `${source}\n${renderGeneratedWhereRelationsSource()}`;
}

export function renderGeneratedWhereTypeRegion(
  fields: readonly GeneratedFormatField[] = GENERATED_FORMAT_FIELDS,
  valueTypeFor?: FormatTypeLookup,
): string {
  const lines = [generatedWhereRegionStart];
  for (const model of criteriaModels) {
    const interfaceName = criteriaInterfaceNames[model];
    // The generated interfaces reached the reference with no summary, because
    // nothing here emitted one. Every field below is self-describing; what a
    // reader needs from the type itself is how the parts combine.
    lines.push("/**");
    lines.push(` * Criteria matching a ${model}, evaluated against one snapshot.`);
    lines.push(" *");
    lines.push(" * Fields given together must all hold. `AND`, `OR` and `NOT` take whole");
    lines.push(" * criteria rather than field names, so they nest, and a relation such as");
    lines.push(" * `some` or `every` is satisfied against the objects the snapshot holds —");
    lines.push(" * not against tmux as it stands now.");
    lines.push(" */");
    lines.push(`export interface ${interfaceName} {`);
    lines.push(`  readonly AND?: readonly ${interfaceName}[];`);
    lines.push(`  readonly OR?: readonly ${interfaceName}[];`);
    lines.push(`  readonly NOT?: readonly ${interfaceName}[];`);
    for (const [field, criteriaType] of generatedWhereFieldEntries(fields, model, valueTypeFor)) {
      lines.push(`  readonly ${field}?: ${criteriaType};`);
    }
    for (const relation of CRITERIA_RELATIONS_V1[model]) {
      const relationType = relation.cardinality === "many" ? "ManyRelation" : "OneRelation";
      lines.push(
        `  readonly ${relation.name}?: ${relationType}<${criteriaInterfaceNames[relation.targetModel]}>;`,
      );
    }
    lines.push("}", "");
  }
  lines.push(generatedWhereRegionEnd);
  return lines.join("\n");
}

export function renderSelectionWithGeneratedWhereTypes(
  source: string,
  fields: readonly GeneratedFormatField[] = GENERATED_FORMAT_FIELDS,
  valueTypeFor?: FormatTypeLookup,
): string {
  return replaceRegion(
    source,
    generatedWhereRegionStart,
    generatedWhereRegionEnd,
    renderGeneratedWhereTypeRegion(fields, valueTypeFor),
    "selection.ts",
  );
}

function replaceRegion(
  source: string,
  start: string,
  end: string,
  replacement: string,
  file: string,
): string {
  if (occurrenceCount(source, start) !== 1 || occurrenceCount(source, end) !== 1) {
    throw new Error(`${file} must contain exactly one ${start} marker pair`);
  }
  const first = source.indexOf(start);
  const last = source.indexOf(end);
  if (last < first) throw new Error(`${file} has misordered ${start} markers`);
  return source.slice(0, first) + replacement + source.slice(last + end.length);
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export const ALIAS_MODELS = ["session", "window", "pane", "client"] as const;
type AliasModel = (typeof ALIAS_MODELS)[number];

function camelCase(value: string): string {
  return value.replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase());
}

/**
 * The property name a model exposes for a tmux format token.
 *
 * A model drops its own prefix, so a session reads `session_name` as `name`
 * while a pane keeps `sessionName` for the same token. tmux's own spelling
 * stays reachable through the raw row.
 */
function aliasFor(token: string, model: AliasModel): string {
  const stripped = token.startsWith(`${model}_`) ? token.slice(model.length + 1) : token;
  return camelCase(stripped);
}

/**
 * Member names the handle classes already own.
 *
 * A de-stuttered scalar must never shadow a relation or operation: tmux's
 * `client_session` shortens to `session`, which is the client's session
 * relation, so that token keeps its longer name instead.
 */
const RESERVED_MEMBERS: ReadonlySet<string> = new Set([
  "breakOut",
  "capture",
  "chooseBuffer",
  "chooseTree",
  "clearHistory",
  "clients",
  "customizeMode",
  "detach",
  "displayMenu",
  "displayMessage",
  "displayPopup",
  "enterCopyMode",
  "equals",
  "exitCopyMode",
  "findWindow",
  "format",
  "joinTo",
  "kill",
  "link",
  "linkedSessions",
  "move",
  "newSession",
  "newWindow",
  "pane",
  "panes",
  "refresh",
  "rename",
  "resize",
  "respawn",
  "select",
  "selectLayout",
  "selectWindow",
  "sendKeys",
  "sendPrefix",
  "server",
  "session",
  "sessions",
  "setHook",
  "setOption",
  "showHooks",
  "showOptions",
  "snapshot",
  "split",
  "swapWith",
  "switchTo",
  "unlink",
  "unsetHook",
  "unsetOption",
  "window",
  "windows",
]);

/** `line` is the row's place in its listing: universal in scope, yet the row's own value. */
const ROW_TOKENS: ReadonlySet<string> = new Set(["line"]);

/**
 * A token's property name before any shortening.
 *
 * A value tmux reports for the server on every row carries `server`, so
 * `pane.serverPid` cannot be read as the pane's.
 */
function fullAlias({ scope, token }: GeneratedFormatField): string {
  const name = camelCase(token);
  if (scope !== "universal" || ROW_TOKENS.has(token)) return name;
  return `server${name.charAt(0).toUpperCase()}${name.slice(1)}`;
}

/**
 * Assign each token a property name, dropping the model's prefix where it is
 * unambiguous.
 *
 * Dropping is refused when the shortened name is some other token's spelling
 * in tmux: tmux exposes both `pid` and `pane_pid`, so a pane has `panePid` and
 * `serverPid` and no `pid`, which would read as either.
 */
export function aliasesForModel(
  fields: readonly GeneratedFormatField[],
  model: AliasModel,
): ReadonlyMap<string, GeneratedFormatField> {
  const visible = fields.filter(({ scope }) => scope === model || scope === "universal");
  const reserved = new Set(visible.map(({ token }) => camelCase(token)));
  for (const { name } of CRITERIA_RELATIONS_V1[model]) reserved.add(name);
  const aliases = new Map<string, GeneratedFormatField>();
  for (const field of visible) {
    const { token } = field;
    const full = fullAlias(field);
    const stripped = aliasFor(token, model);
    const shortened =
      stripped !== full &&
      !reserved.has(stripped) &&
      !RESERVED_MEMBERS.has(stripped) &&
      !aliases.has(stripped);
    const alias = shortened ? stripped : full;
    const clash = aliases.get(alias);
    if (clash !== undefined) {
      throw new Error(
        `alias collision for ${model}: ${clash.token} and ${token} both map to ${alias}`,
      );
    }
    aliases.set(alias, field);
  }
  return aliases;
}

const handleIdentities: Record<AliasModel, readonly [FormatFieldName, ...FormatFieldName[]]> = {
  client: ["client_name"],
  pane: ["pane_id", "session_id", "window_id", "window_index"],
  session: ["session_id"],
  window: ["session_id", "window_id", "window_index"],
};

export interface HandleField {
  readonly alias: string;
  readonly example: string;
  readonly summary: string;
  readonly nullable: boolean;
  readonly token: FormatFieldName;
}

export function fieldsForHandle(
  model: AliasModel,
  fields: readonly GeneratedFormatField[],
): readonly HandleField[] {
  const required = handleIdentities[model];
  return [...aliasesForModel(fields, model)].map(([alias, { token }]) => ({
    alias,
    example: `${model}.${alias}`,
    summary: `\`${model}.${alias}\` reads \`#{${token}}\`.`,
    nullable: !required.includes(token),
    token,
  }));
}

function renderHandle(
  source: string,
  model: AliasModel,
  fields: readonly GeneratedFormatField[],
): string {
  const start = "  // <libtmux-generated-fields>";
  const end = "  // </libtmux-generated-fields>";
  const required = handleIdentities[model];
  const row = required.map((token) => JSON.stringify(token)).join(" | ");
  const declaration = `  declare readonly format: RowWithIdentities<${row}>;`;
  const lines = [
    start,
    "  /**",
    "   * Raw tmux values from this snapshot, keyed by format name.",
    "   *",
    "   * ```ts",
    `   * ${model}.format.${required[0]};`,
    "   * ```",
    "   */",
    declaration.length <= 100
      ? declaration
      : `  declare readonly format: RowWithIdentities<\n    ${row}\n  >;`,
  ];
  for (const { alias, nullable, summary, token } of fieldsForHandle(model, fields)) {
    const suffix = nullable ? " | null" : "";
    lines.push(
      `  /** ${summary} */`,
      `  declare readonly ${alias}: DecodedFormatValue<"${token}">${suffix};`,
    );
  }
  lines.push(end);
  return replaceRegion(source, start, end, lines.join("\n"), `${model}.ts`);
}

const GENERATED_BANNER =
  "// Generated by scripts/generate-formats/generate-formats.ts. Do not edit.";

function renderFieldAliasesSource(fields: readonly GeneratedFormatField[]): string {
  const typeNames = ALIAS_MODELS.map(
    (model) => `${model[0]!.toUpperCase()}${model.slice(1)}AliasMap`,
  );
  const lines = [
    GENERATED_BANNER,
    "",
    "import type {",
    ...typeNames.map((typeName) => `  ${typeName},`),
    '} from "../field_types.js";',
    "",
    "export type {",
    ...typeNames.map((typeName) => `  ${typeName},`),
    '} from "../field_types.js";',
    "",
  ];
  for (const model of ALIAS_MODELS) {
    const seen = aliasesForModel(fields, model);
    const constant = `${model.toUpperCase()}_ALIASES`;
    const typeName = `${model[0]!.toUpperCase()}${model.slice(1)}AliasMap`;
    lines.push(
      `export const ${constant}: ${typeName} = Object.freeze({`,
      ...[...seen].map(([alias, { token }]) => `  ${alias}: "${token}",`),
      "});",
      "",
    );
  }
  return lines.join("\n");
}

function renderAliasMapTypes(fields: readonly GeneratedFormatField[]): string[] {
  const lines: string[] = [];
  for (const model of ALIAS_MODELS) {
    const typeName = `${model[0]!.toUpperCase()}${model.slice(1)}AliasMap`;
    lines.push("/**");
    lines.push(` * The readable name this library gives each ${model} format field.`);
    lines.push(" *");
    lines.push(" * A handle exposes both spellings: the alias, and tmux's own token through");
    lines.push(" * `format`. The alias is this library's, so a field with no entry here is");
    lines.push(" * reachable only by its tmux name.");
    lines.push(" */");
    lines.push(`export type ${typeName} = {`);
    for (const [alias, { token }] of aliasesForModel(fields, model)) {
      lines.push(`  readonly ${alias}: "${token}";`);
    }
    lines.push("};", "");
  }
  return lines;
}

/** Read the fixture, publishing at least the library's support floor. */
async function readFields(): Promise<readonly GeneratedFormatField[]> {
  const parsed = JSON.parse(await readFile(fieldPath, "utf8")) as unknown;
  if (
    !isRecord(parsed) ||
    !exactKeys(parsed, ["fields", "note"]) ||
    !Array.isArray(parsed.fields)
  ) {
    throw new Error("tmux format fixture must contain exactly fields and note");
  }
  const tokens = new Set<string>();
  const minimum = parseTmuxVersion(MINIMUM_TMUX);
  return Object.freeze(
    parsed.fields.map((value, index) => {
      const keys = ["scope", "since", "token"];
      if (
        !isRecord(value) ||
        (!exactKeys(value, keys) &&
          !(value.ownScopeOnly === true && exactKeys(value, [...keys, "ownScopeOnly"])))
      ) {
        throw new Error(
          "tmux format field must contain scope, since, token and optional ownScopeOnly",
        );
      }
      const { ownScopeOnly, scope, since, token } = value;
      if (typeof scope !== "string" || typeof since !== "string" || typeof token !== "string") {
        throw new Error("tmux format field scope, since and token must be strings");
      }
      if (
        !allowedScopes.has(scope) ||
        token.length === 0 ||
        (ownScopeOnly === true && !criteriaModels.some((model) => scope === model))
      ) {
        throw new Error(`tmux format field ${index} has invalid values`);
      }
      if (tokens.has(token)) throw new Error(`tmux format field ${token} is listed twice`);
      tokens.add(token);
      const version = parseTmuxVersion(since);
      return Object.freeze({
        ...(ownScopeOnly === true ? { ownScopeOnly } : {}),
        scope,
        since: tmuxVersionAtLeast(version, minimum) ? since : MINIMUM_TMUX,
        token,
      }) as unknown as GeneratedFormatField;
    }),
  );
}

/** The declared shape of every field tmux does not answer with a string. */
async function readValueTypes(
  tokens: ReadonlySet<string>,
): Promise<ReadonlyMap<string, FormatValueType>> {
  const parsed = JSON.parse(await readFile(valueTypePath, "utf8")) as unknown;
  if (!isRecord(parsed) || !exactKeys(parsed, ["note", "types"]) || !isRecord(parsed.types)) {
    throw new Error("format value-type fixture must contain exactly note and types");
  }
  const types = new Map<string, FormatValueType>();
  for (const [token, type] of Object.entries(parsed.types)) {
    if (
      type !== "boolean" &&
      type !== "number" &&
      type !== "pane-id" &&
      type !== "session-id" &&
      type !== "time" &&
      type !== "uint64" &&
      type !== "window-id"
    ) {
      throw new Error(
        `format value-type fixture declares ${token} as unknown type ${String(type)}`,
      );
    }
    if (!tokens.has(token)) {
      throw new Error(`format value-type fixture declares ${token}, which is not a format field`);
    }
    types.set(token, type);
  }
  return types;
}

const rawIdentityTypes: ReadonlyMap<FormatValueType, string> = new Map([
  ["pane-id", "PaneId"],
  ["session-id", "SessionId"],
  ["window-id", "WindowId"],
]);

export const decodedTypeNames = {
  boolean: "boolean",
  number: "SafeInteger",
  "pane-id": "PaneId",
  "session-id": "SessionId",
  time: "Date",
  uint64: "bigint",
  "window-id": "WindowId",
} as const satisfies Record<FormatValueType, string>;

/** The generated field vocabulary and decoded value types exposed to consumers. */
function renderPublicFieldTypesSource(
  fieldNamesSource: string,
  types: ReadonlyMap<string, FormatValueType>,
  fields: readonly GeneratedFormatField[],
): string {
  const entries = [...types].sort(([left], [right]) => (left < right ? -1 : 1));
  return `${[
    GENERATED_BANNER,
    "",
    'import type { PaneId, SafeInteger, SessionId, WindowId } from "./common.js";',
    "",
    // The two vocabulary types arrive from the format-field fixture, which
    // carries names and no prose. Documenting them here is what puts a
    // summary on their reference pages.
    fieldNamesSource
      .trimEnd()
      .replace(
        "export type FormatScope =",
        [
          "/**",
          " * Which kind of object a format field describes.",
          " *",
          " * A field's scope names the object it describes. A row can also carry",
          " * fields from objects in the listing's tmux context.",
          " */",
          "export type FormatScope =",
        ].join("\n"),
      )
      .replace(
        "export type FormatFieldName =",
        [
          "/**",
          " * Every format field this tmux vocabulary knows, by tmux's own token.",
          " *",
          " * Read from tmux's `format.c` rather than written by hand, so a field a",
          " * newer tmux added is here as soon as the vocabulary is regenerated.",
          " */",
          "export type FormatFieldName =",
        ].join("\n"),
      ),
    "",
    "/** The decoded shapes for formats with a declared type. */",
    "export type FormatValueType =",
    '  | "boolean"',
    '  | "number"',
    '  | "pane-id"',
    '  | "session-id"',
    '  | "time"',
    '  | "uint64"',
    '  | "window-id";',
    "/**",
    " * The three shapes that name a tmux object rather than describe one.",
    " *",
    " * A populated value carries an ID a handle can be rebuilt from.",
    " * References such as a window's modal pane can be empty.",
    " */",
    'export type FormatIdentityType = "pane-id" | "session-id" | "window-id";',
    "",
    "/**",
    " * Which fields carry which shape.",
    " *",
    " * Derived from tmux's own format.c and held to a live server by",
    " * tests/integration/format_types.test.ts on every version CI runs.",
    " *",
    " * Local: `DecodedFormatValue` is what a caller needs.",
    " */",
    "export type FormatValueTypes = {",
    ...entries.map(([token, type]) => `  readonly ${token}: "${type}";`),
    "};",
    "",
    "type RawFormatIdentities = {",
    ...entries.flatMap(([token, type]) => {
      const identity = rawIdentityTypes.get(type);
      return identity === undefined ? [] : [`  readonly ${token}: ${identity} | "";`];
    }),
    "};",
    "",
    "/** The raw text tmux writes, authenticated where it carries an identity. */",
    "export type RawFormatValue<Token extends FormatFieldName> = Token extends keyof RawFormatIdentities",
    "  ? RawFormatIdentities[Token]",
    "  : string;",
    "",
    "type DecodedFormatTypes = {",
    ...Object.entries(decodedTypeNames).map(
      ([key, value]) => `  readonly ${key.includes("-") ? JSON.stringify(key) : key}: ${value};`,
    ),
    "};",
    "",
    "/** What a caller reads for one field, once the text has been decoded. */",
    "export type DecodedFormatValue<Token extends FormatFieldName> = Token extends keyof FormatValueTypes",
    "  ? DecodedFormatTypes[FormatValueTypes[Token]]",
    "  : string;",
    "",
    "/** Idiomatic property names layered over a row, carrying decoded values. */",
    "export type AliasedFields<Row, Aliases extends Readonly<Record<string, keyof Row>>> = {",
    "  readonly [Key in keyof Aliases]: Aliases[Key] extends FormatFieldName",
    "    ? null extends Row[Aliases[Key]]",
    "      ? DecodedFormatValue<Aliases[Key]> | null",
    "      : DecodedFormatValue<Aliases[Key]>",
    "    : Row[Aliases[Key]];",
    "};",
    "",
    "/** A raw format row whose listed identity fields are present. */",
    "export type RowWithIdentities<Identities extends FormatFieldName> = {",
    "  readonly [Key in FormatFieldName]: Key extends Identities",
    '    ? Exclude<RawFormatValue<Key>, "">',
    "    : RawFormatValue<Key> | null;",
    "};",
    "",
    ...renderAliasMapTypes(fields),
  ].join("\n")}`;
}

/** The runtime lookup tables backed by the public generated type authority. */
function renderFieldTypesSource(types: ReadonlyMap<string, FormatValueType>): string {
  const entries = [...types].sort(([left], [right]) => (left < right ? -1 : 1));
  const identityEntries = entries.filter(([, type]) => rawIdentityTypes.has(type));
  return `${[
    GENERATED_BANNER,
    "",
    "import type {",
    "  FormatFieldName,",
    "  FormatIdentityType,",
    "  FormatValueType,",
    "  FormatValueTypes,",
    '} from "../field_types.js";',
    "",
    "export const FORMAT_VALUE_TYPES: Readonly<FormatValueTypes> = Object.freeze({",
    ...entries.map(([token, type]) => `  ${token}: "${type}",`),
    "});",
    "",
    "/** Look up a typed field without widening the generated key set. */",
    "export function formatValueType(token: string): FormatValueType | undefined {",
    "  return FORMAT_VALUE_TYPES[token as keyof typeof FORMAT_VALUE_TYPES];",
    "}",
    "",
    "export const FORMAT_IDENTITY_FIELDS: readonly Readonly<{",
    "  token: FormatFieldName;",
    "  type: FormatIdentityType;",
    "}>[] = Object.freeze([",
    ...identityEntries.map(
      ([token, type]) => `  Object.freeze({ token: "${token}", type: "${type}" }),`,
    ),
    "]);",
    "",
  ].join("\n")}`;
}

function renderPrivateFieldNamesSource(): string {
  return `${GENERATED_BANNER}\n\nexport type { FormatFieldName, FormatScope } from "../field_types.js";\n`;
}

export async function generateFormats(options: GenerateFormatsOptions): Promise<void> {
  const vocabulary = Object.freeze(
    (await readFields()).toSorted((left, right) =>
      left.token < right.token ? -1 : left.token > right.token ? 1 : 0,
    ),
  );
  const valueTypes = await readValueTypes(new Set(vocabulary.map(({ token }) => token)));
  const valueTypeFor = (token: string) => valueTypes.get(token);
  const generated = renderGeneratedFormatSources(aliasesForModel, vocabulary, valueTypeFor);
  const privateDirectory = join(options.sourceDirectory, "_generated");
  const expected = new Map<string, string>([
    [join(privateDirectory, "format_field_names.ts"), renderPrivateFieldNamesSource()],
    [
      join(privateDirectory, "format_fields.ts"),
      `${GENERATED_BANNER}\n\n${generated["format_fields.ts"] ?? ""}`,
    ],
    [
      join(options.sourceDirectory, "field_types.ts"),
      renderPublicFieldTypesSource(
        generated["format_field_names.ts"] ?? "",
        valueTypes,
        vocabulary,
      ),
    ],
    [join(privateDirectory, "field_types.ts"), renderFieldTypesSource(valueTypes)],
    [join(privateDirectory, "field_aliases.ts"), renderFieldAliasesSource(vocabulary)],
    [
      join(privateDirectory, "where_fields.ts"),
      `${GENERATED_BANNER}\n\n${renderGeneratedWhereFieldsSource(generated["where_fields.ts"])}`,
    ],
  ]);
  if (options.includeSelection) {
    const selectionSourcePath = join(options.sourceDirectory, "selection.ts");
    const currentSelection = await readFile(selectionSourcePath, "utf8");
    expected.set(
      selectionSourcePath,
      renderSelectionWithGeneratedWhereTypes(currentSelection, vocabulary, valueTypeFor),
    );
  }
  if (options.includeHandles) {
    const handles = await Promise.all(
      ALIAS_MODELS.map(async (model) => {
        const path = join(options.sourceDirectory, `${model}.ts`);
        return [path, renderHandle(await readFile(path, "utf8"), model, vocabulary)] as const;
      }),
    );
    for (const [path, contents] of handles) expected.set(path, contents);
  }
  const expectedEntries = [...expected];
  const actual = await Promise.all(expectedEntries.map(([path]) => readIfPresent(path)));
  const stale = expectedEntries.filter(([, contents], index) => actual[index] !== contents);
  if (options.mode === "check") {
    if (stale.length > 0) throw new Error("generated format outputs are out of date");
    return;
  }
  await Promise.all(stale.map(([path]) => mkdir(dirname(path), { recursive: true })));
  await Promise.all(stale.map(([path, contents]) => writeFile(path, contents)));
}

if (import.meta.main) {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length !== 1 || (arguments_[0] !== "--check" && arguments_[0] !== "--write")) {
    console.error(usage);
    process.exitCode = 2;
  } else {
    try {
      await generateFormats({
        includeHandles: true,
        includeSelection: true,
        mode: arguments_[0] === "--check" ? "check" : "write",
        sourceDirectory: join(taskRoot, "src"),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
