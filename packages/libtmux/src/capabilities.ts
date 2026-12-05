import { capabilityManifest as internalManifest } from "./_internal/support/capabilities.js";
import { catalogueForVersion } from "./_internal/support/tmux_catalogue.js";
import type { OptionScope } from "./constants.js";
import type { CapabilityRecord, WorkaroundRecord } from "./types.js";

/** The library's feature gates and workarounds, without a live daemon query. */
export interface CapabilityManifest {
  readonly schema: "libtmux-capabilities/1";
  readonly port: "ts";
  readonly floor: { readonly minimum: string };
  readonly capabilities: readonly CapabilityRecord[];
  readonly workarounds: readonly Omit<WorkaroundRecord, "fixedIn">[];
}

/** A built-in option name found at this scope in a supported tmux release. */
export type TmuxBuiltinOptionName<Scope extends OptionScope = OptionScope> =
  BuiltinOptionsByScope[Scope];

/** Built-in option names, array elements and caller-defined user options. */
export type TmuxOptionName<Scope extends OptionScope = OptionScope> =
  | TmuxBuiltinOptionName<Scope>
  | `${IndexedOptionsByScope[Scope]}[${string}]`
  | `@${string}`;

/** Accepts dynamic names and gives editors completion for names in the catalogue. */
export type TmuxOptionInput<Scope extends OptionScope = OptionScope> =
  | TmuxOptionName<Scope>
  | (string & Record<never, never>);

/** Option names and the values tmux reported as text. */
export type TmuxOptionMap<Scope extends OptionScope = OptionScope> = ReadonlyMap<
  TmuxOptionInput<Scope>,
  string
>;

/** The value representation declared by tmux. */
export type TmuxOptionKind = "string" | "number" | "key" | "colour" | "flag" | "choice" | "command";

/** The first supported release in which this name was available. */
export interface TmuxCatalogueEntry {
  readonly since: string;
}

/** A native hook and the tables that accept it. */
export interface TmuxHookEntry extends TmuxCatalogueEntry {
  readonly scopes: readonly OptionScope[];
}

/** A native option and the value forms its tables accept. */
export interface TmuxOptionEntry extends TmuxCatalogueEntry {
  readonly scopes: readonly OptionScope[];
  readonly type: TmuxOptionKind;
  readonly array: boolean;
  readonly choices?: readonly string[];
}

/** The canonical native names in one qualified tmux release. */
export interface TmuxCatalogue {
  readonly release: string;
  readonly commands: Readonly<Record<string, TmuxCatalogueEntry | undefined>>;
  readonly options: Readonly<Partial<Record<TmuxBuiltinOptionName, TmuxOptionEntry>>>;
  readonly hooks: Readonly<Record<string, TmuxHookEntry | undefined>>;
}

/**
 * Read the library's feature requirements without connecting to tmux.
 *
 * ```ts
 * import { capabilityManifest } from "libtmux";
 *
 * const floor = capabilityManifest().floor.minimum;
 * ```
 */
export function capabilityManifest(): CapabilityManifest {
  return internalManifest();
}

/**
 * Look up native commands, options and hooks for a tmux version.
 *
 * For a version between supported releases or beyond the catalogue, the
 * report names the most recent supported release it can describe. Names
 * already present at the support floor use the floor as their `since`.
 *
 * @throws `RangeError` if no supported release can describe the version.
 *
 * ```ts
 * import { tmuxCatalogue } from "libtmux";
 *
 * const option = tmuxCatalogue("3.8").options["tiled-layout-max-columns"];
 * option?.since; // "3.6"
 * ```
 */
export function tmuxCatalogue(version: string): TmuxCatalogue {
  return catalogueForVersion(version);
}

// BEGIN generated option names
interface BuiltinOptionsByScope {
  readonly server:
    | "backspace"
    | "buffer-limit"
    | "clear-on-attach"
    | "codepoint-widths"
    | "command-alias"
    | "copy-command"
    | "dark-theme-black"
    | "dark-theme-blue"
    | "dark-theme-cyan"
    | "dark-theme-dark-grey"
    | "dark-theme-green"
    | "dark-theme-light-grey"
    | "dark-theme-magenta"
    | "dark-theme-red"
    | "dark-theme-white"
    | "dark-theme-yellow"
    | "default-client-command"
    | "default-terminal"
    | "editor"
    | "escape-time"
    | "exit-empty"
    | "exit-unattached"
    | "extended-keys"
    | "extended-keys-format"
    | "focus-events"
    | "get-clipboard"
    | "history-file"
    | "input-buffer-size"
    | "light-theme-black"
    | "light-theme-blue"
    | "light-theme-cyan"
    | "light-theme-dark-grey"
    | "light-theme-green"
    | "light-theme-light-grey"
    | "light-theme-magenta"
    | "light-theme-red"
    | "light-theme-white"
    | "light-theme-yellow"
    | "message-limit"
    | "prefix-timeout"
    | "prompt-history-limit"
    | "set-clipboard"
    | "terminal-features"
    | "terminal-overrides"
    | "theme"
    | "user-keys"
    | "variation-selector-always-wide";
  readonly session:
    | "activity-action"
    | "assume-paste-time"
    | "base-index"
    | "bell-action"
    | "default-command"
    | "default-shell"
    | "default-size"
    | "destroy-unattached"
    | "detach-on-destroy"
    | "display-panes-active-colour"
    | "display-panes-colour"
    | "display-panes-time"
    | "display-time"
    | "focus-follows-mouse"
    | "history-limit"
    | "initial-repeat-time"
    | "key-table"
    | "lock-after-time"
    | "lock-command"
    | "message-command-style"
    | "message-format"
    | "message-line"
    | "message-style"
    | "mouse"
    | "prefix"
    | "prefix2"
    | "prompt-command-cursor-colour"
    | "prompt-command-cursor-style"
    | "prompt-cursor-colour"
    | "prompt-cursor-style"
    | "renumber-windows"
    | "repeat-time"
    | "set-titles"
    | "set-titles-string"
    | "silence-action"
    | "status"
    | "status-bg"
    | "status-fg"
    | "status-format"
    | "status-interval"
    | "status-justify"
    | "status-keys"
    | "status-left"
    | "status-left-length"
    | "status-left-style"
    | "status-position"
    | "status-right"
    | "status-right-length"
    | "status-right-style"
    | "status-style"
    | "update-environment"
    | "visual-activity"
    | "visual-bell"
    | "visual-silence"
    | "word-separators";
  readonly window:
    | "aggressive-resize"
    | "allow-passthrough"
    | "allow-rename"
    | "allow-set-title"
    | "alternate-screen"
    | "automatic-rename"
    | "automatic-rename-format"
    | "clock-mode-colour"
    | "clock-mode-style"
    | "copy-mode-current-line-number-style"
    | "copy-mode-current-line-style"
    | "copy-mode-current-match-style"
    | "copy-mode-line-number-style"
    | "copy-mode-line-numbers"
    | "copy-mode-mark-style"
    | "copy-mode-match-style"
    | "copy-mode-position-format"
    | "copy-mode-position-style"
    | "copy-mode-selection-style"
    | "cursor-colour"
    | "cursor-style"
    | "display-panes-active-colour"
    | "display-panes-border-style"
    | "display-panes-colour"
    | "display-panes-format"
    | "display-panes-time"
    | "fill-character"
    | "main-pane-height"
    | "main-pane-width"
    | "menu-border-lines"
    | "menu-border-style"
    | "menu-selected-style"
    | "menu-style"
    | "mode-keys"
    | "mode-style"
    | "monitor-activity"
    | "monitor-bell"
    | "monitor-silence"
    | "other-pane-height"
    | "other-pane-width"
    | "pane-active-border-style"
    | "pane-base-index"
    | "pane-border-format"
    | "pane-border-indicators"
    | "pane-border-lines"
    | "pane-border-status"
    | "pane-border-style"
    | "pane-colours"
    | "pane-scrollbars"
    | "pane-scrollbars-position"
    | "pane-scrollbars-style"
    | "pane-scrollbars-timeout"
    | "pane-status-current-style"
    | "pane-status-style"
    | "popup-border-lines"
    | "popup-border-style"
    | "popup-style"
    | "remain-on-exit"
    | "remain-on-exit-format"
    | "scroll-on-clear"
    | "session-status-current-style"
    | "session-status-style"
    | "switch-mode-match-style"
    | "synchronize-panes"
    | "tiled-layout-max-columns"
    | "tree-mode-border-style"
    | "tree-mode-preview-format"
    | "tree-mode-preview-style"
    | "tree-mode-selection-style"
    | "window-active-style"
    | "window-pane-current-status-format"
    | "window-pane-status-format"
    | "window-size"
    | "window-status-activity-style"
    | "window-status-bell-style"
    | "window-status-current-format"
    | "window-status-current-style"
    | "window-status-format"
    | "window-status-last-style"
    | "window-status-separator"
    | "window-status-style"
    | "window-style"
    | "wrap-search"
    | "xterm-keys";
  readonly pane:
    | "allow-passthrough"
    | "allow-rename"
    | "allow-set-title"
    | "alternate-screen"
    | "copy-mode-position-format"
    | "cursor-colour"
    | "cursor-style"
    | "pane-active-border-style"
    | "pane-border-format"
    | "pane-border-lines"
    | "pane-border-status"
    | "pane-border-style"
    | "pane-colours"
    | "pane-scrollbars-style"
    | "remain-on-exit"
    | "remain-on-exit-format"
    | "scroll-on-clear"
    | "switch-mode-match-style"
    | "synchronize-panes"
    | "tree-mode-preview-format"
    | "window-active-style"
    | "window-style";
}

interface IndexedOptionsByScope {
  readonly server:
    | "codepoint-widths"
    | "command-alias"
    | "terminal-features"
    | "terminal-overrides"
    | "user-keys";
  readonly session: "status-format" | "update-environment";
  readonly window: "pane-colours";
  readonly pane: "pane-colours";
}
// END generated option names
