import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", check], {
      encoding: "utf8",
      env: process.env,
    });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      client: false,
      pane: false,
      session: false,
      window: false,
    });
  });

  test.skipIf(typeof Bun === "undefined")(
    "root import of a pure helper tree-shakes below 1 KB",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "ltx-shake-"));
      try {
        const entry = join(dir, "entry.ts");
        await writeFile(
          entry,
          `import { isSafeInteger } from "${packageRoot}/dist/index.js";\nconsole.log(isSafeInteger(1));\n`,
        );
        // Run `bun build` in a subprocess to avoid an in-process Bun 1.3.14 resolver race.
        const out = spawnSync(process.execPath, ["build", entry, "--minify", "--target=node"], {
          encoding: "utf8",
          env: process.env,
        });
        expect(out.status).toBe(0);
        expect(out.stdout.length).toBeLessThan(1024);
        expect(out.stdout).not.toContain("installLiveHandlePrototype");
      } finally {
        await rm(dir, { force: true, recursive: true });
      }
    },
  );
});
