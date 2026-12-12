import manifest from "../package.json" with { type: "json" };
import type { CLIContext } from "./app.ts";
import { CliError } from "./output.ts";
import { processRun } from "./process.ts";

/** Check the optional Python bridge before a shell or extension can change a workspace. */
export async function requireSupportedTmuxp(
  context: Pick<CLIContext, "cwd" | "env" | "signal">,
  extraChecks = "",
): Promise<string> {
  const python = context.env.TMUX_WORKSPACE_PYTHON || "python3";
  const timeout = AbortSignal.timeout(10_000);
  const probe = `
from importlib.metadata import version
installed = version("tmuxp")
if installed != "${manifest.config.tmuxp}":
    raise SystemExit(f"found tmuxp {installed}")
${extraChecks}
print("ok")
`;
  try {
    const result = await processRun([python, "-c", probe], {
      cwd: context.cwd,
      env: context.env,
      signal: context.signal ? AbortSignal.any([context.signal, timeout]) : timeout,
    });
    if (result.code !== 0 || result.stdout.trim() !== "ok")
      throw new Error(result.stderr.trim() || "the interpreter did not finish the check");
  } catch (error) {
    context.signal?.throwIfAborted();
    throw new CliError(
      "script_failed",
      `The Python bridge requires tmuxp ${manifest.config.tmuxp}. Set TMUX_WORKSPACE_PYTHON to its interpreter. ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return python;
}
