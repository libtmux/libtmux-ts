import { MINIMUM_TMUX } from "libtmux";
import type { CallerEnvironment } from "./caller.js";
import type { Policy } from "./policy.js";

const MAX_BYTES = 3072;

const SHARED = `libtmux MCP server. tmux hierarchy: Server > Session > Window > Pane.
Target panes by id (%1); ids survive renames and layout changes.

Only tools advertised by tools/list are callable. Toolsets are unordered capability
groups, not authorization levels. MCP annotations are conservative consent metadata,
not enforcement. tmux://capabilities reports the frozen effective surface, direct
process reach, tmux effects, output classes, input literalization, and selected socket.

Needs a tmux ${MINIMUM_TMUX} daemon or newer. An older one is refused before any command
runs, and the failure names the fix, which is for whoever runs this server.`;

export function buildInstructions(
  policy: Policy,
  caller?: CallerEnvironment,
  effectiveTools: ReadonlySet<string> = policy.tools,
): string {
  const count = effectiveTools.size;
  const selection =
    count === 1
      ? "1 structured tool is enabled."
      : `${count === 0 ? "No" : String(count)} structured tools are enabled.`;
  const observation = ["capture_since", "wait_for_text"].filter((name) => effectiveTools.has(name));
  const live =
    observation.length === 0
      ? ""
      : policy.liveEnabled
        ? ` Live observation with ${observation.join(" and ")} needs tmux 3.7 or newer. Check the returned cursor before resuming.`
        : " LIBTMUX_MCP_LIVE=0 selects screen captures. There is no cursor to resume.";
  const own =
    caller?.paneId === undefined
      ? ""
      : ` This process was launched from tmux pane ${caller.paneId}${caller.socketPath === undefined ? "" : ` on the server at ${caller.socketPath}`}; direct write and teardown tools retain their self-target guard.`;
  const text = `${SHARED}\n\n${selection}${live}${own}`;
  return Buffer.byteLength(text, "utf8") <= MAX_BYTES ? text : SHARED;
}

export function instructionsBudget(): { readonly limit: number; readonly used: number } {
  return { limit: MAX_BYTES, used: Buffer.byteLength(SHARED, "utf8") };
}
