import { formatValueType } from "../../_generated/field_types.js";
import type { FormatFieldName, FormatScope } from "../../_generated/format_field_names.js";
import {
  GENERATED_FORMAT_FIELDS,
  type GeneratedFormatField,
} from "../../_generated/format_fields.js";
import type { FormatValueType } from "../../field_types.js";
import {
  compareTmuxVersions,
  parseTmuxVersion,
  type TmuxVersion,
} from "../runtime/tmux_version.js";
import type { ListCommand } from "./format_types.js";

type SnapshotDestination =
  | "client"
  | "pane"
  | "raw-row"
  | "server"
  | "session"
  | "window"
  | "winlink";

export type CriteriaModel = "client" | "pane" | "session" | "window";

export interface FormatFieldRecord {
  readonly criteriaWireNames: Readonly<Partial<Record<CriteriaModel, string>>>;
  readonly ownScopeOnly?: true;
  readonly rawRepresentation: "string";
  readonly scalarFilterDomain: "string" | null;
  readonly scope: FormatScope;
  readonly since: TmuxVersion;
  readonly snapshotDestination: SnapshotDestination;
  readonly token: FormatFieldName;
}

export interface WhereSchemaVersion {
  readonly aliases: Readonly<Record<CriteriaModel, Readonly<Record<string, string>>>>;
  readonly fields: Readonly<Record<CriteriaModel, readonly string[]>>;
  readonly version: number;
}

const criteriaModels = ["session", "window", "pane", "client"] as const;

export interface CriteriaRelation {
  readonly cardinality: "many" | "one";
  readonly name: string;
  readonly targetModel: CriteriaModel;
}

/**
 * The relations each model can be filtered through.
 *
 * The generator reserves these names when it assigns handle properties.
 * For example, `sessionWindows` is a count and `windows` is a relation.
 */
export const CRITERIA_RELATIONS_V1: Readonly<Record<CriteriaModel, readonly CriteriaRelation[]>> =
  Object.freeze({
    client: Object.freeze([
      Object.freeze({
        cardinality: "one" as const,
        name: "session",
        targetModel: "session" as const,
      }),
      Object.freeze({
        cardinality: "one" as const,
        name: "window",
        targetModel: "window" as const,
      }),
      Object.freeze({ cardinality: "one" as const, name: "pane", targetModel: "pane" as const }),
    ]),
    pane: Object.freeze([
      Object.freeze({
        cardinality: "one" as const,
        name: "window",
        targetModel: "window" as const,
      }),
      Object.freeze({
        cardinality: "one" as const,
        name: "session",
        targetModel: "session" as const,
      }),
    ]),
    session: Object.freeze([
      Object.freeze({
        cardinality: "many" as const,
        name: "windows",
        targetModel: "window" as const,
      }),
      Object.freeze({ cardinality: "many" as const, name: "panes", targetModel: "pane" as const }),
      Object.freeze({
        cardinality: "one" as const,
        name: "activeWindow",
        targetModel: "window" as const,
      }),
      Object.freeze({
        cardinality: "one" as const,
        name: "activePane",
        targetModel: "pane" as const,
      }),
    ]),
    window: Object.freeze([
      Object.freeze({
        cardinality: "one" as const,
        name: "session",
        targetModel: "session" as const,
      }),
      Object.freeze({
        cardinality: "many" as const,
        name: "linkedSessions",
        targetModel: "session" as const,
      }),
      Object.freeze({ cardinality: "many" as const, name: "panes", targetModel: "pane" as const }),
      Object.freeze({
        cardinality: "one" as const,
        name: "activePane",
        targetModel: "pane" as const,
      }),
    ]),
  });
const winlinkTokens: ReadonlySet<string> = new Set([
  "window_active",
  "window_activity_flag",
  "window_bell_flag",
  "window_end_flag",
  "window_flags",
  "window_index",
  "window_last_flag",
  "window_marked_flag",
  "window_raw_flags",
  "window_silence_flag",
  "window_stack_index",
  "window_start_flag",
]);
const rawRowWindowTokens: ReadonlySet<string> = new Set([
  "window_bigger",
  "window_format",
  "window_offset_x",
  "window_offset_y",
]);
const rawRowScopes: ReadonlySet<FormatScope> = new Set(["buffer", "context", "event"]);
const ordinaryListScopes: readonly FormatScope[] = Object.freeze([
  "universal",
  "session",
  "window",
  "pane",
]);
const clientListScopes: readonly FormatScope[] = Object.freeze([...ordinaryListScopes, "client"]);

const FORMAT_SCOPES_BY_LIST_COMMAND: Readonly<Record<ListCommand, readonly FormatScope[]>> =
  Object.freeze({
    "list-clients": clientListScopes,
    "list-panes": ordinaryListScopes,
    "list-sessions": ordinaryListScopes,
    "list-windows": ordinaryListScopes,
  });

const MODEL_BY_LIST_COMMAND: Readonly<Record<ListCommand, CriteriaModel>> = {
  "list-clients": "client",
  "list-panes": "pane",
  "list-sessions": "session",
  "list-windows": "window",
};

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The stable serialized name for a field, or undefined when the model cannot
 * be filtered by it.
 *
 * Universal-scope fields carry the same value on every row of a server —
 * `version`, `pid`, `socket_path` and friends — so filtering by one matches
 * all rows or none. They stay readable through the snapshot; they are not
 * criteria.
 */
function criteriaWireName(field: GeneratedFormatField, model: CriteriaModel): string | undefined {
  if (field.scope !== model) return undefined;
  if (model === "session" && field.token === "session_name") return "name";
  if (model === "window" && field.token === "window_name") return "name";
  return field.token;
}

function snapshotDestination(field: GeneratedFormatField): SnapshotDestination {
  if (winlinkTokens.has(field.token)) return "winlink";
  if (
    rawRowWindowTokens.has(field.token) ||
    field.token === "line" ||
    rawRowScopes.has(field.scope)
  ) {
    return "raw-row";
  }
  if (field.scope === "universal") return "server";
  if (
    field.scope === "client" ||
    field.scope === "pane" ||
    field.scope === "session" ||
    field.scope === "window"
  ) {
    return field.scope;
  }
  return "raw-row";
}

function createFormatRegistry(
  fields: readonly GeneratedFormatField[],
): readonly FormatFieldRecord[] {
  const records = fields.map((field): FormatFieldRecord => {
    const criteriaEntries = criteriaModels.flatMap((model) => {
      const wireName = criteriaWireName(field, model);
      return wireName === undefined ? [] : ([[model, wireName]] as const);
    });
    const criteriaWireNames = Object.freeze(Object.fromEntries(criteriaEntries)) as Readonly<
      Partial<Record<CriteriaModel, string>>
    >;
    return Object.freeze({
      criteriaWireNames,
      ...(field.ownScopeOnly === true ? { ownScopeOnly: true } : {}),
      rawRepresentation: "string",
      scalarFilterDomain: criteriaEntries.length === 0 ? null : "string",
      scope: field.scope,
      since: parseTmuxVersion(field.since),
      snapshotDestination: snapshotDestination(field),
      token: field.token,
    });
  });
  return Object.freeze(records);
}

export const FORMAT_REGISTRY: readonly FormatFieldRecord[] =
  createFormatRegistry(GENERATED_FORMAT_FIELDS);

const formatFieldsByToken: ReadonlyMap<string, FormatFieldRecord> = new Map(
  FORMAT_REGISTRY.map((field) => [field.token, field]),
);

export function lookupFormatField(token: string): FormatFieldRecord | undefined {
  return formatFieldsByToken.get(token);
}

export function formatFieldsForListCommand(
  listCommand: ListCommand,
  rawVersion: string,
): readonly FormatFieldRecord[] {
  const version = parseTmuxVersion(rawVersion);
  const scopes: ReadonlySet<FormatScope> = new Set(FORMAT_SCOPES_BY_LIST_COMMAND[listCommand]);
  return Object.freeze(
    FORMAT_REGISTRY.filter(
      (field) =>
        scopes.has(field.scope) &&
        (field.ownScopeOnly !== true || field.scope === MODEL_BY_LIST_COMMAND[listCommand]) &&
        compareTmuxVersions(version, field.since) >= 0,
    ),
  );
}

export function validateWhereSchemaHistory(history: readonly WhereSchemaVersion[]): void {
  const previouslyShipped: Record<CriteriaModel, Set<string>> = {
    client: new Set(),
    pane: new Set(),
    session: new Set(),
    window: new Set(),
  };

  for (const schema of history) {
    for (const model of criteriaModels) {
      const aliases = schema.aliases[model];
      if (schema.version === 1 && Object.keys(aliases).length > 0) {
        throw new Error("schema version 1 cannot contain aliases");
      }
      for (const [alias, canonical] of Object.entries(aliases)) {
        if (!previouslyShipped[model].has(alias)) {
          throw new Error("alias must name a field from an earlier schema");
        }
        if (!schema.fields[model].includes(canonical)) {
          throw new Error("alias target must name a field in the current schema");
        }
      }
    }
    for (const model of criteriaModels) {
      for (const field of schema.fields[model]) previouslyShipped[model].add(field);
    }
  }
}

/**
 * The format vocabulary is emitted without values so the modules that only
 * need the token names never import the field table, and so nothing has to
 * import back into the registry to name a scope.
 */
function renderFormatFieldNamesSource(fields: readonly GeneratedFormatField[]): string {
  const union = fields.map(({ token }) => `  | ${JSON.stringify(token)}`);
  return [
    "export type FormatScope =",
    '  | "buffer"',
    '  | "client"',
    '  | "context"',
    '  | "event"',
    '  | "pane"',
    '  | "session"',
    '  | "universal"',
    '  | "window";',
    "",
    "export type FormatFieldName =",
    ...union.map((line, index) => (index === union.length - 1 ? `${line};` : line)),
    "",
  ].join("\n");
}

function renderFormatFieldsSource(fields: readonly GeneratedFormatField[]): string {
  const records = fields.map(({ ownScopeOnly, scope, since, token }) => {
    const properties = [
      ...(ownScopeOnly === true ? ["ownScopeOnly: true"] : []),
      `scope: ${JSON.stringify(scope)}`,
      `since: ${JSON.stringify(since)}`,
      `token: ${JSON.stringify(token)}`,
    ];
    const line = `  { ${properties.join(", ")} },`;
    return line.length <= 100
      ? line
      : `  {\n${properties.map((property) => `    ${property},`).join("\n")}\n  },`;
  });
  return [
    'import type { FormatFieldName, FormatScope } from "./format_field_names.js";',
    "",
    "export interface GeneratedFormatField {",
    "  readonly ownScopeOnly?: true;",
    "  readonly scope: FormatScope;",
    "  readonly since: string;",
    "  readonly token: FormatFieldName;",
    "}",
    "",
    "const generatedFormatFields: readonly GeneratedFormatField[] = [",
    ...records,
    "];",
    "for (const field of generatedFormatFields) Object.freeze(field);",
    "",
    "export const GENERATED_FORMAT_FIELDS: readonly GeneratedFormatField[] =",
    "  Object.freeze(generatedFormatFields);",
    "",
    "export const FORMAT_FIELD_TOKENS: readonly FormatFieldName[] = Object.freeze(",
    "  generatedFormatFields.map(({ token }) => token),",
    ");",
    "",
  ].join("\n");
}

export type FormatTypeLookup = (token: string) => FormatValueType | undefined;

export interface GeneratedWhereField {
  readonly criteriaName: string;
  /** What a caller may write beside the text, from the same table as the accessors. */
  readonly domain: FormatValueType | "string";
  /** The first tmux that has this field, so a query can say so rather than match nothing. */
  readonly since: string;
  readonly token: FormatFieldName;
  readonly wireName: string;
}

/** Keep handle property names in criteria and stable wire names in saved queries. */
export function criteriaFieldsForModel(
  aliases: ReadonlyMap<string, GeneratedFormatField>,
  model: CriteriaModel,
  valueTypeFor: FormatTypeLookup = formatValueType,
): readonly GeneratedWhereField[] {
  const criteria: GeneratedWhereField[] = [];
  for (const [criteriaName, field] of aliases) {
    const wireName = criteriaWireName(field, model);
    if (wireName === undefined) continue;
    criteria.push({
      criteriaName,
      domain: valueTypeFor(field.token) ?? "string",
      since: field.since,
      token: field.token,
      wireName,
    });
  }
  return criteria.sort(
    (left, right) =>
      compareStrings(left.wireName, right.wireName) || compareStrings(left.token, right.token),
  );
}

function renderWhereFieldsSource(
  criteriaFor: (model: CriteriaModel) => readonly GeneratedWhereField[],
): string {
  const lines = [
    'import type { FormatValueType } from "../field_types.js";',
    'import type { FormatFieldName } from "./format_field_names.js";',
    "",
    'export type WhereModel = "client" | "pane" | "session" | "window";',
    "",
    "export interface WhereField {",
    "  /** The camelCase key a caller writes in criteria. */",
    "  readonly criteriaName: string;",
    '  readonly domain: FormatValueType | "string";',
    "  /**",
    "   * The first tmux release that has this field.",
    "   *",
    "   * A server older than this does not answer for it at all, so a query naming",
    '   * it is refused rather than matched against nothing — which reads as "no',
    '   * object has this" and is a different statement.',
    "   */",
    "  readonly since: string;",
    "  readonly token: FormatFieldName;",
    "  /** The stable serialized name, unchanged across releases. */",
    "  readonly wireName: string;",
    "}",
    "",
  ];
  for (const model of criteriaModels) {
    lines.push(`const ${model}Fields: readonly WhereField[] = Object.freeze([`);
    for (const field of criteriaFor(model)) {
      const oneLine = `  Object.freeze({ criteriaName: ${JSON.stringify(field.criteriaName)}, domain: ${JSON.stringify(field.domain)}, since: ${JSON.stringify(field.since)}, token: ${JSON.stringify(field.token)}, wireName: ${JSON.stringify(field.wireName)} }),`;
      if (oneLine.length <= 100) lines.push(oneLine);
      else {
        lines.push(
          "  Object.freeze({",
          `    criteriaName: ${JSON.stringify(field.criteriaName)},`,
          `    domain: ${JSON.stringify(field.domain)},`,
          `    since: ${JSON.stringify(field.since)},`,
          `    token: ${JSON.stringify(field.token)},`,
          `    wireName: ${JSON.stringify(field.wireName)},`,
          "  }),",
        );
      }
    }
    lines.push("]);", "");
  }
  lines.push(
    "const emptyAliases: Readonly<Record<string, string>> = Object.freeze({});",
    "",
    "export const WHERE_FIELDS_V1: Readonly<Record<WhereModel, readonly WhereField[]>> = Object.freeze({",
    "  session: sessionFields,",
    "  window: windowFields,",
    "  pane: paneFields,",
    "  client: clientFields,",
    "});",
    "",
    "export const WHERE_ALIASES_V1: Readonly<Record<WhereModel, Readonly<Record<string, string>>>> =",
    "  Object.freeze({",
    "    session: emptyAliases,",
    "    window: emptyAliases,",
    "    pane: emptyAliases,",
    "    client: emptyAliases,",
    "  });",
    "",
  );
  return lines.join("\n");
}

export function renderGeneratedFormatSources(
  aliasesForModel: (
    fields: readonly GeneratedFormatField[],
    model: CriteriaModel,
  ) => ReadonlyMap<string, GeneratedFormatField>,
  fields: readonly GeneratedFormatField[] = GENERATED_FORMAT_FIELDS,
  valueTypeFor: FormatTypeLookup = formatValueType,
): Readonly<Record<"format_field_names.ts" | "format_fields.ts" | "where_fields.ts", string>> {
  return Object.freeze({
    "format_field_names.ts": renderFormatFieldNamesSource(fields),
    "format_fields.ts": renderFormatFieldsSource(fields),
    "where_fields.ts": renderWhereFieldsSource((model) =>
      criteriaFieldsForModel(aliasesForModel(fields, model), model, valueTypeFor),
    ),
  });
}
