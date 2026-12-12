import { appendFileSync, existsSync, linkSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { execProgram } from "../../support/bun_program.js";

export interface ProxyRule {
  /** A regular expression tested against the arguments joined by spaces. */
  readonly when: string;
  /** Record only matching invocations, before the delay. */
  readonly log?: string;
  readonly stderr?: string;
  readonly exit?: number;
  /** Apply this rule only after the test creates the file. */
  readonly whenFileExists?: string;
  /** Keep a link to a private -S socket the caller might remove. */
  readonly linkSocketTo?: string;
  /** Run the real tmux first, and fail afterwards. */
  readonly runFirst?: boolean;
  readonly sleepSeconds?: number;
  /** After the delay, run the real tmux as if no rule had matched. */
  readonly passThrough?: boolean;
}

export interface ProxyConfig {
  readonly tmux: string;
  /** Receives the arguments of every call, one line each. */
  readonly log?: string;
  readonly rules?: readonly ProxyRule[];
}

/** The real tmux behind a logger and a list of calls that fail or stall instead. */
export default async function proxy(config: ProxyConfig, argv: readonly string[]): Promise<number> {
  const line = argv.join(" ");
  if (config.log !== undefined) appendFileSync(config.log, `${line}\n`);
  const rule = config.rules?.find(
    (candidate) =>
      (candidate.whenFileExists === undefined || existsSync(candidate.whenFileExists)) &&
      new RegExp(candidate.when, "u").test(line),
  );
  if (rule !== undefined) {
    if (rule.log !== undefined) appendFileSync(rule.log, `${line}\n`);
    if (rule.linkSocketTo !== undefined) {
      const index = argv.findIndex((argument) => argument.startsWith("-S"));
      const flag = argv[index];
      const socket = flag === "-S" ? argv[index + 1] : flag?.slice(2);
      const root = `${dirname(resolve(rule.linkSocketTo))}${sep}`;
      if (socket === undefined || !resolve(socket).startsWith(root)) {
        throw new Error("the proxy can retain only a socket in its private test directory");
      }
      linkSync(socket, rule.linkSocketTo);
    }
    if (rule.runFirst === true) {
      await Bun.spawn([config.tmux, ...argv], { stdio: ["inherit", "inherit", "inherit"] }).exited;
    }
    if (rule.sleepSeconds !== undefined) await Bun.sleep(rule.sleepSeconds * 1000);
    if (rule.passThrough !== true) {
      if (rule.stderr !== undefined) process.stderr.write(`${rule.stderr}\n`);
      return rule.exit ?? 0;
    }
  }
  return execProgram(config.tmux, argv);
}
