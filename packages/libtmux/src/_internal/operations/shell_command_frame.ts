import { randomUUID } from "node:crypto";
import type { ShellDialect } from "../../shell_command.js";
import { fishQuote, shellQuote } from "./shell_quote.js";

const INHERITED_TRAP_LIMIT = 64 * 1024;
const INHERITED_FISH_STATE_CHAR_LIMIT = 16 * 1024;

function captureInheritedTraps(scope: string, traps: string, status: string): string {
  const stem = `_t${scope.slice(-10)}`;
  const kind = `${stem}k`;
  const directory = `${stem}d`;
  const owned = `${stem}o`;
  const bytes = `${stem}b`;
  return (
    `${traps}=;${status}=0;${kind}=;` +
    `case "\${BASH_VERSION-}:\${ZSH_VERSION-}" in ?*:*)${kind}=b;; :?*)${kind}=z;;esac;` +
    `if [ -n "\${${kind}}" ];then ${status}=125;${directory}='/tmp/${scope}-traps';${owned}=0;` +
    `if /bin/mkdir -m 700 "\${${directory}}" 2>/dev/null;then ${owned}=1;fi;` +
    `case "\${${kind}}" in ` +
    `b)[ "\${${owned}}" -eq 1 ]&&trap -p ERR DEBUG >"\${${directory}}/d"&&${status}=0;` +
    `set +T||${status}=125;trap - DEBUG RETURN ERR||${status}=125;;` +
    `z)if trap - $signals[1,-3];then ` +
    `[ "\${${owned}}" -eq 1 ]&&trap >"\${${directory}}/d"&&${status}=0;fi;` +
    `trap - ERR DEBUG||${status}=125;;esac;` +
    `if [ "\${${status}}" -eq 0 ];then ` +
    `if ${traps}=$(LC_ALL=C /usr/bin/head -c ${INHERITED_TRAP_LIMIT} "\${${directory}}/d")&&` +
    `${bytes}=$(LC_ALL=C /usr/bin/wc -c <"\${${directory}}/d")&&` +
    `[ "\${${bytes}}" -le ${INHERITED_TRAP_LIMIT} ];then :;else ${traps}=;${status}=125;fi;fi;` +
    `if [ "\${${owned}}" -eq 1 ]&&` +
    `! { /bin/rm -f "\${${directory}}/d"&&/bin/rmdir "\${${directory}}"; };then ` +
    `${traps}=;${status}=125;fi;unset ${directory} ${owned} ${bytes};fi;unset ${kind};`
  );
}

function octalBytes(value: string): string {
  return [...Buffer.from(value, "utf8")]
    .map((byte) => `\\0${byte.toString(8).padStart(3, "0")}`)
    .join("");
}

function fishFrame(command: string, id: string, suppressHistory: boolean): string {
  const prefix = suppressHistory ? " " : "";
  const scope = `__ltx_${randomId()}`;
  const normalized = command.replace(/\r\n?/gu, "\n");
  if (normalized.includes("\0")) throw new TypeError("command must not contain NUL bytes");
  const encoded = octalBytes(normalized);
  const encodedMarker = octalBytes(id);
  // Interactive fish aborts any trailing line statements when SIGINT arrives, so
  // a non-interactive outer fish with `--on-signal INT` keeps the wrapper alive
  // without switching `pane_current_command` away from `fish`.
  // Inner `${scope}_*` locals clear `$argv` before `eval` runs user commands.
  const innerRunner = fishQuote(
    `set -l ${scope}_s $argv[1]; set -l ${scope}_c $argv[2]; set argv; eval $${scope}_s; set -e ${scope}_s; eval $${scope}_c`,
  );
  const outerRunner = fishQuote(
    "function __ltx_i --on-signal INT; end; " +
      'command printf "%s\\n" "$argv[2]_S"; ' +
      `command $argv[1] --no-config -c ${innerRunner} "$argv[3]" "$argv[4]"; ` +
      "set -l __ltx_r $status; " +
      'command printf "%s %s %s\\n" "$argv[2]_E" $__ltx_r "$argv[2]_D"',
  );
  const appendEntry =
    `set -l __ltx_el (string length -- $__ltx_e); ` +
    `set -l __ltx_nl (builtin math $__ltx_sl + $__ltx_el); ` +
    `if test $__ltx_nl -le ${INHERITED_FISH_STATE_CHAR_LIMIT}; ` +
    `set __ltx_st "$__ltx_st$__ltx_e"; set __ltx_sl $__ltx_nl; ` +
    `end; `;
  return (
    `${prefix}begin; ` +
    `set -l ${scope}_s ''; ` +
    `set -l __ltx_b (builtin status fish-path); ` +
    `set -l __ltx_p (begin; set -l IFS; command printf '%bX' '${encoded}' | string collect; end); ` +
    `set -l __ltx_p (begin; set -l IFS; string sub -e -1 -- $__ltx_p; end); ` +
    `set -l __ltx_m (command printf '%b' '${encodedMarker}'); ` +
    `set -l __ltx_st ""; ` +
    `set -l __ltx_sl 0; ` +
    `for __ltx_v in (set -g --names); ` +
    `if not set -qx -- $__ltx_v; ` +
    `switch $__ltx_v; ` +
    `case argv history pipestatus status CMD_DURATION COLUMNS LINES EUID IFS _ "fish_*" "__*" "___*" version umask hostname; ` +
    `case "*"; ` +
    `set -l __ltx_sh (begin; set -lx LC_ALL C; set --show -- $__ltx_v | string collect; end); ` +
    `if not string match -q "*read-only*" -- $__ltx_sh; ` +
    `set -l __ltx_e ""; ` +
    `if test (count $$__ltx_v) -gt 0; ` +
    `set -l __ltx_vl (string escape -- $$__ltx_v | string join " "); ` +
    `set __ltx_e "set -g $__ltx_v $__ltx_vl"\\n; ` +
    `else; ` +
    `set __ltx_e "set -g $__ltx_v"\\n; ` +
    `end; ` +
    appendEntry +
    `end; ` +
    `end; ` +
    `end; ` +
    `end; ` +
    `for __ltx_f in (builtin functions -n); ` +
    `switch $__ltx_f; ` +
    `case "__ltx_*"; ` +
    `case "*"; ` +
    `set -l __ltx_sr (builtin functions -D -- $__ltx_f); ` +
    `if test "$__ltx_sr" = "stdin" -o "$__ltx_sr" = "-"; or begin; test -n "$__fish_config_dir"; and string match -q -- "$__fish_config_dir/*" "$__ltx_sr"; end; ` +
    `set -l __ltx_fd (begin; set -l IFS; builtin functions -- $__ltx_f | string collect; end); ` +
    `set -l __ltx_e "$__ltx_fd"\\n; ` +
    appendEntry +
    `end; ` +
    `end; ` +
    `end; ` +
    `set __ltx_st "$__ltx_st"true; ` +
    `command $__ltx_b --no-config -c ${outerRunner} $__ltx_b $__ltx_m $__ltx_st $__ltx_p; ` +
    `end`
  );
}

/**
 * Build one shell input line whose optional leading space suppresses history.
 * The wrapper keeps its marker out of the command's inherited environment.
 */
export function frame(
  command: string,
  id: string,
  suppressHistory: boolean,
  dialect: ShellDialect = "posix",
): string {
  if (!/^ltx[0-9a-f]{10}$/u.test(id)) throw new TypeError("invalid command frame id");
  if (dialect === "fish") return fishFrame(command, id, suppressHistory);
  const prefix = suppressHistory ? " " : "";
  const scope = `__ltx_${randomId()}`;
  const marker = `${scope}_marker`;
  const options = `${scope}_options`;
  const payload = `${scope}_payload`;
  const traps = `${scope}_traps`;
  const trapStatus = `${scope}_trap_status`;
  const normalized = command.replace(/\r\n?/gu, "\n");
  if (normalized.includes("\0")) throw new TypeError("command must not contain NUL bytes");
  const encoded = octalBytes(normalized);
  const encodedMarker = octalBytes(id);
  return (
    `${prefix}( ${options}=$-; set +x; set +e; ` +
    captureInheritedTraps(scope, traps, trapStatus) +
    // The outer subshell must survive SIGINT to report the payload's status.
    `trap ':' INT; ` +
    `${payload}=$(command printf '%bX' '${encoded}'); ${payload}=\${${payload}%X}; ` +
    `${marker}=$(command printf '%b' '${encodedMarker}'); ` +
    `${scope}() { command printf '%s\\n' "\${${marker}}_S"; ` +
    `( unset ${marker}; set --; ` +
    `if [ "\${${trapStatus}}" -ne 0 ]; then ` +
    `unset ${traps} ${trapStatus} ${options} ${payload}; exit 125; fi; ` +
    `eval "\${${traps}}"; unset ${traps} ${trapStatus}; ` +
    `case "\${BASH_VERSION-}:\${${options}}" in ?*:*T*) set -T;; esac; ` +
    `case "\${${options}}" in *e*) set -e;; esac; ` +
    `case "\${${options}}" in *x*) set -x;; esac; ` +
    `unset ${options}; eval "\${${payload}}" ); ` +
    `command printf '%s %s %s\\n' "\${${marker}}_E" "$?" "\${${marker}}_D"; }; ${scope} )`
  );
}

/** A framing marker: `<id>_S` or `<id>_E`, as the shell prints it. */
const MARKER = /\b(ltx[0-9a-f]+)_([SE])\b/u;
/** A staged dispatch echoes the path to its private script. */
const FRAMING_ECHO = /(?:^|\s)(?:\.|-r|source) '[^']*\/ltx[0-9a-f]+\.(?:sh|fish)'/u;

/** An inline dispatch echoes its independent shell scope before the payload. */
const INLINE_ECHO =
  /(?:^|\s)(?:\( (__ltx_[0-9a-f]{10})_options=\$-; set \+x; set \+e; |begin; set -l (__ltx_[0-9a-f]{10})_s ''; )/u;

export function inlineFrameScope(line: string): string | undefined {
  const match = INLINE_ECHO.exec(line);
  return match?.[1] ?? match?.[2];
}

/**
 * The line that sources the script, and says so when it cannot.
 *
 * `save-buffer` writes on the tmux server's host. A pane whose shell is
 * somewhere else — inside `ssh`, a container, or another user's `su` — cannot
 * open that path, and nothing it prints then resembles a framing marker, so
 * the run would spend its whole budget waiting for output that cannot arrive.
 * Testing for the file first turns that into an immediate answer.
 *
 * The readability test is what makes this work on every shell rather than
 * most. `.` is a POSIX special builtin, and dash answers a missing operand by
 * abandoning the whole command line, so `. path || fallback` runs the
 * fallback under bash and zsh and silently does nothing under dash — measured
 * on all three. `[ -r … ]` is an ordinary builtin, so the `else` branch is
 * reached wherever the file cannot be read.
 *
 * The token is assembled by `printf` rather than written out, because the pane
 * echoes whatever is typed into it: a literal `<id>_N` in the dispatch would
 * appear in the stream the moment the line was typed and read as a failure on
 * every successful run.
 */
export function sourcingDispatch(
  path: string,
  id: string,
  dialect: ShellDialect = "posix",
): string {
  if (!/^ltx[0-9a-f]{10}$/u.test(id)) throw new TypeError("invalid command frame id");
  if (dialect === "fish") {
    const quoted = fishQuote(path);
    return `if test -r ${quoted}; source ${quoted}; else; command printf '%s_N\\n' '${id}'; end`;
  }
  const quoted = shellQuote(path);
  return `if [ -r ${quoted} ]; then . ${quoted}; else command printf '%s_N\\n' '${id}'; fi`;
}

/** Whether the shell answered that it could not read the script file. */
export function sawSourcingFailure(stream: string, id: string): boolean {
  return stream.split(/\r?\n/u).some((line) => line.trim() === `${id}_N`);
}

/**
 * Remove another caller's framing, and its output, from this caller's body.
 *
 * Ids are unique, so no run ever matches another's markers — but the body
 * between one run's markers is everything the pane printed meanwhile, which on
 * a shared pane includes a second caller's echoed command and its output. That
 * is not noise: a command carries whatever the other agent put in it, so the
 * result of one call disclosed the input of another. Every agent CLI on a
 * machine can point at one server, which makes two callers on one pane the
 * ordinary case rather than a contrived one.
 *
 * A pane is single-writer and nothing here can lock it across processes, so
 * this cleans the report rather than preventing the overlap — and it cannot
 * clean all of it. A foreign run that started before this one and printed
 * during it leaves output with no marker anywhere in this body, textually
 * indistinguishable from this command's own; a foreign run still going when
 * this one ends leaves output that cannot be bracketed. Dropping to the end of
 * the body on an unterminated marker would take this caller's real output with
 * it, so the choice is between silently returning someone else's output and
 * silently returning a hole. It reports instead: `foreignOutputSuspected` says
 * another writer was seen in this body. False is not proof of cleanliness —
 * only that no foreign marker appeared here.
 */
export function withoutForeignFraming(
  body: string,
  id: string,
  ownInlineScope?: string,
): { readonly foreignOutputSuspected: boolean; readonly text: string } {
  const lines = body.split("\n");
  const foreign = (value: string): boolean => value !== id;

  // A foreign run whose start and end are both here brackets that run's own
  // output, which belongs to its caller. An unterminated one is left alone:
  // dropping to the end of the body would take this caller's output with it.
  const drop = new Set<number>();
  for (const [index, line] of lines.entries()) {
    const start = MARKER.exec(line);
    if (start?.[2] !== "S" || !foreign(start[1] ?? "")) continue;
    const closes = lines.findIndex(
      (later, at) => at > index && later.includes(`${start[1] ?? ""}_E`),
    );
    if (closes < 0) continue;
    for (let at = index; at <= closes; at += 1) drop.add(at);
  }

  let seen = drop.size > 0;
  const kept = lines.filter((line, index) => {
    if (drop.has(index)) return false;
    const echo = FRAMING_ECHO.exec(line);
    const inlineScope = inlineFrameScope(line);
    if (echo !== null || (inlineScope !== undefined && inlineScope !== ownInlineScope)) {
      seen = true;
      return false;
    }
    const marker = MARKER.exec(line);
    if (marker !== null && foreign(marker[1] ?? "")) {
      seen = true;
      return false;
    }
    return true;
  });

  return { foreignOutputSuspected: seen, text: kept.join("\n") };
}

export interface ParsedFramedOutput {
  readonly exitStatus: number;
  readonly foreignOutputSuspected: boolean;
  readonly output: string;
  readonly outputComplete: boolean;
}

/**
 * Pull the command's own output out of the framed stream.
 *
 * The end marker carries the status; its matching done marker proves the
 * status arrived whole. The random value is unavailable through the command's
 * inherited shell state; this is framing, not a sandbox against code that can
 * inspect the tmux server itself.
 * The start marker is only needed to locate where the body begins — and it is
 * printed first, so it is the first thing lost, whether to the tail's byte
 * limit or to a fallback capture that samples the last few hundred lines.
 * Requiring it meant a command that outran either bound ran to its deadline and
 * was reported as still running after it had already finished, which is worse
 * than reporting it finished with output that starts partway through.
 */
export function parseFramedOutput(
  stream: string,
  id: string,
  ownInlineScope?: string,
): ParsedFramedOutput | undefined {
  const startAt = stream.indexOf(`${id}_S`);
  const endPrefix = `${id}_E `;
  const endSuffix = ` ${id}_D`;
  let endAt = stream.indexOf(endPrefix, startAt < 0 ? 0 : startAt);
  let exitStatus: number | undefined;
  while (endAt >= 0) {
    const suffixAt = stream.indexOf(endSuffix, endAt + endPrefix.length);
    if (suffixAt < 0) return undefined;
    const rawStatus = stream.slice(endAt + endPrefix.length, suffixAt);
    const parsed = Number(rawStatus);
    const afterSuffix = stream.slice(suffixAt + endSuffix.length);
    const completeSuffix = /^[\t ]*(?:\r?\n|$)/u.test(afterSuffix);
    if (/^(?:0|[1-9][0-9]{0,2})$/u.test(rawStatus) && parsed <= 255 && completeSuffix) {
      exitStatus = parsed;
      break;
    }
    endAt = stream.indexOf(endPrefix, endAt + endPrefix.length);
  }
  if (endAt < 0 || exitStatus === undefined) return undefined;

  // With the start marker gone, the retained buffer opens partway through the
  // command's own output, so that is where the body begins.
  const afterStart = startAt < 0 ? 0 : stream.indexOf("\n", startAt) + 1;
  const body =
    startAt >= 0 && (afterStart === 0 || afterStart > endAt) ? "" : stream.slice(afterStart, endAt);

  // Remove one line break before the marker and normalize the pty's CRLF.
  const cleaned = withoutForeignFraming(
    body.replace(/\r?\n?$/, "").replaceAll("\r\n", "\n"),
    id,
    ownInlineScope,
  );

  return {
    exitStatus,
    foreignOutputSuspected: cleaned.foreignOutputSuspected,
    output: cleaned.text,
    outputComplete: startAt >= 0,
  };
}

/** An alphanumeric marker line that every supported shell reads without interpretation. */
export function randomId(): string {
  return randomUUID().replaceAll("-", "").slice(0, 10);
}
