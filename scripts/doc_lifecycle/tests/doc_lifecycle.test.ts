import { describe, expect, test } from "bun:test";
import { shellPrerequisiteFailures } from "../doc_lifecycle.js";

describe("doc_lifecycle", () => {
  test.each([
    ["mktemp", "socket=$(mktemp -d)/s"],
    ["trap cleanup", "trap 'tmux kill-server' EXIT"],
    ["unset TMUX", "unset TMUX"],
    ["tmux new-session", "tmux new-session -d -s work"],
    ["tmux -L new-session", "tmux -L priv start-server"],
    ["tmux kill-server", "$ tmux -S /tmp/sock kill-server"],
    ["multiline continuation", "$ tmux -L priv \\\n  new-session -d"],
  ] as const)("rejects %s in shell blocks", (_label, snippet) => {
    const failures = shellPrerequisiteFailures(
      "README.md",
      `## Run\n\n\`\`\`console\n${snippet}\n\`\`\`\n`,
    );
    expect(failures.length).toBeGreaterThan(0);
  });

  test("ignores normal package, example, and TypeScript blocks", () => {
    const markdown = [
      "# Example",
      "",
      "```console",
      "$ bun install libtmux",
      "$ bun examples/quickstart/navigate.ts",
      "$ node packages/workspace-cli/dist/main.js --help",
      "$ tmux-workspace completion fish | source",
      "```",
      "",
      "```ts",
      'const cmd = "tmux kill-server";',
      "```",
      "",
    ].join("\n");
    expect(shellPrerequisiteFailures("examples/quickstart/README.md", markdown)).toEqual([]);
  });
});
