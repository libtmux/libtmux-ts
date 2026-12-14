const SHELL_LANGUAGES = new Set(["bash", "console", "sh", "shell"]);

interface PrerequisiteRule {
  readonly pattern: RegExp;
  readonly reason: string;
}

const PREREQUISITE_RULES: readonly PrerequisiteRule[] = [
  {
    pattern: /(?:^|[;&|(\s])mktemp\b/u,
    reason: "uses `mktemp` as a shell prerequisite; own the socket with `Server.withPrivate`",
  },
  {
    pattern: /(?:^|[;&|\s])trap\s+.*\b(?:EXIT|INT|TERM)\b/u,
    reason: "uses shell `trap` cleanup; clean up inside the TypeScript lifecycle scope",
  },
  {
    pattern: /(?:^|[;&|\s])unset\s+TMUX\b/u,
    reason: "uses `unset TMUX` as a shell prerequisite; isolate the endpoint natively",
  },
  {
    pattern: /(?:^|[;&|]\s*)tmux(?=\s).*\b(?:new-session|start-server|kill-server)\b/u,
    reason: "drives tmux server lifecycle in a shell prerequisite instead of native APIs",
  },
];

/**
 * Reject shell setup and teardown prerequisites inside shell/console blocks
 * of public README files.
 */
export function shellPrerequisiteFailures(file: string, markdown: string): readonly string[] {
  const failures: string[] = [];
  const lines = markdown.split("\n");
  let active = false;
  let pending = "";
  let pendingLine = 0;

  const inspect = (command: string, line: number): void => {
    const trimmed = command.replace(/^\$\s+/u, "").trim();
    if (trimmed === "" || trimmed.startsWith("#")) return;
    for (const rule of PREREQUISITE_RULES) {
      if (rule.pattern.test(trimmed)) {
        failures.push(`${file}:${String(line)}: ${rule.reason} (${trimmed})`);
      }
    }
  };

  for (const [index, raw] of lines.entries()) {
    const fence = /^\s*```(\w*)/u.exec(raw);
    if (fence !== null) {
      if (!active) {
        active = SHELL_LANGUAGES.has((fence[1] ?? "").toLowerCase());
      } else {
        if (pending !== "") inspect(pending, pendingLine);
        active = false;
        pending = "";
        pendingLine = 0;
      }
      continue;
    }
    if (!active) continue;

    const line = raw.trimEnd();
    if (pending !== "") {
      pending = `${pending} ${line.replace(/\\$/u, "").trim()}`;
      if (!line.endsWith("\\")) {
        inspect(pending, pendingLine);
        pending = "";
        pendingLine = 0;
      }
      continue;
    }

    if (line.endsWith("\\")) {
      pending = line.replace(/\\$/u, "").trim();
      pendingLine = index + 1;
    } else {
      inspect(line, index + 1);
    }
  }

  return failures;
}
