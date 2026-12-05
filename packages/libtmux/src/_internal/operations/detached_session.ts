import { LibTmuxError } from "../../errors.js";
import { isServerGone } from "./command.js";

// tmux skips its exit-unattached check while exit-empty is off.
export const EXIT_UNATTACHED_FORMAT = "#{&&:#{exit-empty},#{exit-unattached}}";
export const DETACHED_SESSION_FORMAT: string = [
  "#{session_id}",
  "#{destroy-unattached}",
  "#{session_group_size}",
  EXIT_UNATTACHED_FORMAT,
].join("\t");

export function detachedServerError(exitUnattached: string, cause: unknown): unknown {
  return exitUnattached === "1" && isServerGone(cause)
    ? new LibTmuxError("the tmux server exited with exit-unattached enabled", { cause })
    : cause;
}

export function detachedSessionError(creation: string, cause?: unknown): LibTmuxError | undefined {
  const [identity = "", destroyUnattached = "", groupSize = ""] = creation.split("\t");
  const destroys =
    destroyUnattached === "1" ||
    destroyUnattached === "on" ||
    (destroyUnattached === "keep-group" && groupSize !== "1") ||
    (destroyUnattached === "keep-last" && Number(groupSize) > 1);
  if (!destroys) return undefined;
  const value = destroyUnattached === "1" ? "on" : destroyUnattached;
  return new LibTmuxError(
    `session ${identity} disappeared with destroy-unattached set to ${value}`,
    { cause, subcommand: "new-session" },
  );
}
