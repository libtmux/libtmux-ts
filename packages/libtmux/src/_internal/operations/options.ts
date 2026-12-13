import type { CommandOptions } from "../../common.js";
import { OPTION_SCOPE_FLAG_MAP, type OptionScope } from "../../constants.js";
import type { SetOptionOptions } from "../../types.js";
import { FormatProtocolError } from "../codec/guard_codec.js";
import type { GraphCapture } from "../graph/model.js";
import type { RuntimeContext } from "../runtime/context.js";
import { releaseAtLeast } from "../runtime/tmux_version.js";
import { literalFormat, runCommand, runCommands } from "./command.js";

function scopeArguments(scope: OptionScope): readonly string[] {
  const flag = OPTION_SCOPE_FLAG_MAP[scope];
  return flag === "" ? [] : [flag];
}

/** What `vis(3)` writes for a byte that cannot be printed, and its byte. */
const CONTROL_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["0", "\0"],
  ["a", "\u0007"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["s", " "],
  ["t", "\t"],
  ["v", "\v"],
]);

/**
 * Undo the `vis(3)` escaping inside a quoted or bare value.
 *
 * A backslash introduces a three-digit octal byte, one of the C-style letters
 * above, or a character standing for itself — which is how `\\`, `\"`, `\$`
 * and `\~` all arrive back as what they were.
 */
function unescapeValue(text: string): string {
  if (!text.includes("\\")) return text;
  let result = "";
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] !== "\\") {
      result += text[index];
      continue;
    }
    const next = text[index + 1];
    if (next === undefined) {
      result += "\\";
      break;
    }
    const octal = /^[0-7]{3}/u.exec(text.slice(index + 1, index + 4));
    if (octal !== null) {
      result += String.fromCharCode(Number.parseInt(octal[0], 8));
      index += 3;
      continue;
    }
    result += CONTROL_ESCAPES.get(next) ?? next;
    index += 1;
  }
  return result;
}

/**
 * Read the value tmux printed for an option or a hook back into what was set.
 *
 * `args_escape` wraps a value in double quotes when it holds any of `` #';${}%``,
 * in single quotes when it holds a `"` or a space and none of those, and writes
 * an empty value as `''`. Inside either, and bare, `vis(3)` escaping renders a
 * backslash — and within double quotes a `"` or a `$` — with a leading one.
 *
 * Reversed shallowly, a `status-left` or a hook comes back still carrying its
 * own escaping, and an empty option reads as two characters rather than none.
 * A value tmux did not need to quote passes through untouched.
 */
export function decodeOptionValue(raw: string): string {
  if (raw === "''") return "";
  const wrapped =
    raw.length >= 2 &&
    ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")));
  return unescapeValue(wrapped ? raw.slice(1, -1) : raw);
}

const QUOTED_OPTION_VALUE = / (?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/u;

/**
 * tmux prints user option names verbatim. The trailing value is either a quoted
 * token or contains no spaces, so its start also marks the end of the name.
 */
export function parseNameValueLine(line: string): readonly [string, string] | undefined {
  if (line === "") return undefined;
  const separator = line.startsWith("@")
    ? (QUOTED_OPTION_VALUE.exec(line)?.index ?? line.lastIndexOf(" "))
    : line.indexOf(" ");
  if (separator === -1) return [line, ""];
  return [line.slice(0, separator), decodeOptionValue(line.slice(separator + 1))];
}

/**
 * Read the options tmux reports for one scope.
 *
 * This is the scope's own view, not a resolved one. Window and pane scopes list
 * only what was set on them, so a freshly created pane reports nothing at all
 * rather than the values it would inherit. `global` reads the defaults every
 * session or window inherits, which is where most of tmux's options live and
 * where a per-object read finds nothing. Resolving inheritance needs tmux's
 * `-A`, which is a separate reader because it changes what a caller is asking.
 */
export async function showOptions(
  runtime: RuntimeContext,
  scope: OptionScope,
  target?: string | null,
  flags: CommandOptions & { readonly global?: boolean } = {},
): Promise<ReadonlyMap<string, string>> {
  const lines = await runCommand(
    runtime,
    [
      "show-options",
      ...scopeArguments(scope),
      ...(flags.global === true ? ["-g"] : []),
      ...(target == null ? [] : ["-t", target]),
    ],
    flags,
  );

  const options = new Map<string, string>();
  for (const line of lines) {
    const parsed = parseNameValueLine(line);
    if (parsed !== undefined) options.set(parsed[0], parsed[1]);
  }
  return options;
}

/**
 * Read a user option on each pane that has its own value.
 *
 * A missing option prints no row. On tmux 3.8 and later, `show-options -F`
 * identifies the pane and `q/a` quotes even a multiline value on one line.
 * Longer names need separate reads to stay within tmux's argument limits.
 */
export async function showPaneUserOption(
  runtime: RuntimeContext,
  paneIds: readonly string[],
  name: string,
  capture: Pick<GraphCapture, "daemon" | "tmuxVersion">,
  options: CommandOptions = {},
): Promise<ReadonlyMap<string, string>> {
  const option = literalFormat(name);
  const grouped =
    capture.tmuxVersion !== undefined &&
    releaseAtLeast(capture.tmuxVersion, "3.8") &&
    Buffer.byteLength(option) <= 128;
  const size = grouped ? 64 : 1;
  const values = new Map<string, string>();
  async function readGroup(start: number): Promise<void> {
    if (start >= paneIds.length) return;
    const ids = paneIds.slice(start, start + size);
    const commands = ids.map((id) =>
      ids.length === 1
        ? ["show-options", "-p", "-q", "-v", "-t", id, option]
        : ["show-options", "-p", "-q", "-t", id, "-F", "#{pane_id} #{q/a:option_value}", option],
    );
    const lines = await runCommands(
      runtime,
      commands,
      { ...options, daemon: capture.daemon },
      "no-start",
    );
    if (ids.length === 1) {
      if (lines.length > 0) values.set(ids[0]!, lines.join("\n"));
    } else {
      for (const line of lines) {
        const parsed = parseNameValueLine(line);
        if (
          parsed === undefined ||
          !line.includes(" ") ||
          line.endsWith(" ") ||
          !ids.includes(parsed[0]) ||
          values.has(parsed[0])
        ) {
          throw new FormatProtocolError("invalid pane option row");
        }
        values.set(parsed[0], parsed[1]);
      }
    }
    return readGroup(start + size);
  }

  await readGroup(0);
  return values;
}

/**
 * Read the option values that actually govern one object.
 *
 * `showOptions` answers what was set here, which for a fresh window or pane is
 * nothing at all — the values it runs under live in the tables it inherits.
 * This resolves the two, so `history-limit` and `default-shell` have an answer
 * on any object rather than only on whichever scope happens to hold them.
 *
 * Bulk `show-options -A` resolves built-ins and lists only local user options.
 * Read user options from their parent tables in the same tmux command list.
 */
export async function showResolvedOptions(
  runtime: RuntimeContext,
  scope: OptionScope,
  target?: string | null,
  commandOptions: CommandOptions = {},
): Promise<ReadonlyMap<string, string>> {
  const targetArgs = target == null ? [] : ["-t", target];
  // A bare dash cannot be an option record, which starts with a name.
  const boundary = "-";
  const commands: (readonly string[])[] = [];
  if (scope !== "server") {
    commands.push(["show-options", "-g", ...scopeArguments(scope === "pane" ? "window" : scope)]);
    if (scope === "pane") commands.push(["show-options", "-w", ...targetArgs]);
    commands.push(["display-message", "-p", "--", boundary]);
  }
  commands.push(["show-options", "-A", ...scopeArguments(scope), ...targetArgs]);
  const lines = await runCommands(runtime, commands, commandOptions);

  const options = new Map<string, string>();
  let parentTable = scope !== "server";
  for (const line of lines) {
    if (line === boundary) {
      parentTable = false;
      continue;
    }
    const userOption = line.startsWith("@");
    if (parentTable && !userOption) continue;
    const parsed = parseNameValueLine(line);
    if (parsed === undefined) continue;
    const [name, value] = parsed;
    options.set(!userOption && name.endsWith("*") ? name.slice(0, -1) : name, value);
  }
  return options;
}

/** Set one option at a scope. `append` uses tmux's `-a` to extend a value. */
export async function setOption(
  runtime: RuntimeContext,
  scope: OptionScope,
  target: string | null | undefined,
  name: string,
  value: string,
  options: SetOptionOptions & { readonly global?: boolean } = {},
): Promise<void> {
  await runCommand(
    runtime,
    [
      "set-option",
      ...scopeArguments(scope),
      ...(options.global === true ? ["-g"] : []),
      ...(options.append === true ? ["-a"] : []),
      ...(target == null ? [] : ["-t", target]),
      // `--` keeps a name or value starting with `-` from being read as one
      // of set-option's own flags.
      "--",
      literalFormat(name),
      value,
    ],
    options,
  );
}

/** Remove one option at a scope so it falls back to what it inherits. */
export async function unsetOption(
  runtime: RuntimeContext,
  scope: OptionScope,
  target: string | null | undefined,
  name: string,
  options: CommandOptions & { readonly global?: boolean } = {},
): Promise<void> {
  await runCommand(
    runtime,
    [
      "set-option",
      ...scopeArguments(scope),
      ...(options.global === true ? ["-g"] : []),
      "-u",
      ...(target == null ? [] : ["-t", target]),
      // `--` keeps a name starting with `-` from being read as a flag.
      "--",
      literalFormat(name),
    ],
    options,
  );
}
