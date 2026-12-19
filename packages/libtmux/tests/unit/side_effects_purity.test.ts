import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packageRoot } from "../../scripts/package_root.js";

describe("sideEffects purity", () => {
  test("importing handle classes performs no top-level prototype mutation", () => {
    const check = [
      `import { Session } from "${packageRoot}/dist/session.js";`,
      `import { Window } from "${packageRoot}/dist/window.js";`,
      `import { Pane } from "${packageRoot}/dist/pane.js";`,
      `import { Client } from "${packageRoot}/dist/client.js";`,
      "const descriptors = {",
      '  session: Object.getOwnPropertyDescriptor(Session.prototype, "name") !== undefined,',
      '  window: Object.getOwnPropertyDescriptor(Window.prototype, "name") !== undefined,',
      '  pane: Object.getOwnPropertyDescriptor(Pane.prototype, "id") !== undefined,',
      '  client: Object.getOwnPropertyDescriptor(Client.prototype, "name") !== undefined,',
      "};",
      "console.log(JSON.stringify(descriptors));",
    ].join("\n");
    const result = Bun.spawnSync([process.execPath, "-e", check], {
      env: process.env,
      stderr: "pipe",
      stdout: "pipe",
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(new TextDecoder().decode(result.stdout))).toEqual({
      client: false,
      pane: false,
      session: false,
      window: false,
    });
  });

  test("root import of a pure helper tree-shakes below 1 KB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ltx-shake-"));
    try {
      const entry = join(dir, "entry.ts");
      await writeFile(
        entry,
        `import { isSafeInteger } from "${packageRoot}/dist/index.js";\nconsole.log(isSafeInteger(1));\n`,
      );
      // Run `bun build` in a subprocess to avoid an in-process Bun 1.3.14 resolver race.
      const out = Bun.spawnSync([process.execPath, "build", entry, "--minify", "--target=node"], {
        env: process.env,
        stderr: "pipe",
        stdout: "pipe",
      });
      expect(out.exitCode).toBe(0);
      const text = new TextDecoder().decode(out.stdout);
      expect(text.length).toBeLessThan(1024);
      expect(text).not.toContain("installLiveHandlePrototype");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});
