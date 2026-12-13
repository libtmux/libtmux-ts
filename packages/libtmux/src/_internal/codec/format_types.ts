import type { FormatFieldName } from "../../_generated/format_field_names.js";

/**
 * The tmux format vocabulary shared by the codec, the graph, and the handles.
 *
 * These types are internal. The public surface speaks in handles, selections,
 * and criteria; a consumer never names a list subcommand or a format scope.
 */
export type ListCommand = "list-clients" | "list-panes" | "list-sessions" | "list-windows";

export type OutputFormatField = Readonly<{ token: FormatFieldName }>;
