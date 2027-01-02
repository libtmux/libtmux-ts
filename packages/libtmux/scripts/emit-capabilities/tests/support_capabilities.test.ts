import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { CATALOGUE_UPDATES } from "../../../src/_generated/tmux_catalogue.js";
import { PROGRAM_CLAIMS } from "../../../src/_internal/operations/program_start.js";
import { parseTmuxVersion } from "../../../src/_internal/runtime/tmux_version.js";
import {
  CAPABILITIES,
  WORKAROUNDS,
  capabilityManifest,
  hasCapability,
  renderCapabilityManifest,
  workaroundApplies,
} from "../../../src/_internal/support/capabilities.js";
import { MINIMUM_TMUX } from "../../../src/_internal/support/versions.js";
import * as errors from "../../../src/errors.js";
import { readApiSurface } from "../../api_surface/api_surface.js";
import { MANIFEST_PATH } from "../emit-capabilities.js";

const version = parseTmuxVersion;

describe("support.capabilities", () => {
  test("the quickstart version table agrees with the capability catalog", async () => {
    const readme = await readFile(new URL("../../../../../README.md", import.meta.url), "utf8");
    const section = /^## Choose a tmux version\n([\s\S]*?)(?=^## )/mu.exec(readme)?.[1] ?? "";
    const versions = Array.from(
      section.matchAll(/^\|\s*\[[^\]]+\]\(([^)]+)\)\s*\|\s*([\d.]+[a-z]?)\s*\|$/gmu),
      (row) => [row[1], row[2]],
    );
    const manifest = capabilityManifest();
    const floors = new Map(manifest.capabilities.map(({ id, since }) => [id, since]));
    const control = floors.get("control-mode");
    const program = floors.get("program-owned");
    expect(control).toBeDefined();
    expect(program).toBeDefined();
    expect(versions).toEqual([
      ["#quickstart", manifest.floor.minimum],
      ["#watch-tmux-change", control],
      ["examples/program/README.md", program],
    ]);
  });

  test("the committed manifest is the registry", async () => {
    expect(await readFile(MANIFEST_PATH, "utf8")).toBe(renderCapabilityManifest());
  });

  test("expands a string array only when the formatter would", () => {
    const expanded = renderCapabilityManifest().matchAll(
      /^( *"[^"]+": )\[\n((?: +"[^"\n]*",?\n)+) *\](,?)$/gmu,
    );
    for (const [, lead = "", items = "", trail = ""] of expanded) {
      const inline = `${lead}[${items
        .trim()
        .split(/,\n\s*/u)
        .join(", ")}]${trail}`;
      expect(inline.length).toBeGreaterThan(100);
    }
  });

  test("names the floor the package enforces", () => {
    expect(capabilityManifest().floor.minimum).toBe(MINIMUM_TMUX);
  });

  test("covers the supported release matrix with pinned sources", async () => {
    const matrix = await readFile(
      new URL("../../../../../.github/ci-matrix.txt", import.meta.url),
      "utf8",
    );
    const supported = [...matrix.matchAll(/^supported (\S+)$/gmu)].map((row) => row[1]!);
    expect(CATALOGUE_UPDATES.map(({ release }) => release)).toEqual(supported);
    for (const update of CATALOGUE_UPDATES) expect(update.revision).toMatch(/^[a-f0-9]{40}$/u);
  });

  test("keeps ids unique and kebab-case", () => {
    const ids = [...CAPABILITIES, ...WORKAROUNDS].map((record) => record.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id).toMatch(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u);
  });

  test("a refusing capability names its error", () => {
    for (const record of CAPABILITIES) {
      if (record.handling === "refuse") expect(record.error).toBeDefined();
    }
  });

  test("every API name resolves to a public symbol", async () => {
    const surface = await readApiSurface();
    const resolves = (name: string): boolean => {
      const [module, owner, member] = name.split(".");
      if (module === "errors") return owner !== undefined && owner in errors;
      return surface.some(
        (declared) =>
          declared.file === `src/${module}.ts` &&
          declared.name.toLowerCase() === owner?.toLowerCase() &&
          declared.members.some((entry) => entry.name === member),
      );
    };
    const named = [...CAPABILITIES, ...WORKAROUNDS].flatMap((record) =>
      "error" in record && record.error !== undefined
        ? record.apis.concat(record.error)
        : record.apis,
    );
    expect(named.filter((name) => !resolves(name))).toEqual([]);
  });

  test("the program refusal reads every claim that lists spawn and run", () => {
    // An entry the refusal does not read could state a release that nothing enforces.
    const listed = CAPABILITIES.filter(
      (record) => record.handling === "refuse" && record.apis.includes("server.Server.spawn"),
    ).map((record) => record.id);
    expect(listed).toContain("program-argv");
    expect(PROGRAM_CLAIMS.toSorted()).toEqual(listed.toSorted());
  });

  test("the program and pane exit claims name the APIs their refusals guard", () => {
    const claims = new Map(capabilityManifest().capabilities.map((record) => [record.id, record]));
    const programs = ["server.Server.spawn", "server.Server.run"];
    // Only spawn and run take an argv, so a claim below their release would read as supported
    // where each of its APIs refuses.
    expect(claims.get("program-argv")).toMatchObject({ apis: programs, since: "3.8" });
    expect(claims.get("program-owned")).toMatchObject({ apis: programs, since: "3.8" });
    expect(claims.get("pane-exit-event")).toMatchObject({
      apis: ["pane.Pane.waitForExit"],
      since: "3.8",
    });
    // A shell command's end is not a pane's exit.
    expect(claims.get("native-events")?.apis).toContain("pane.Pane.waitForCommand");
    for (const id of [
      "program-argv",
      "program-owned",
      "pane-exit-event",
      "native-events",
    ] as const) {
      expect(hasCapability(id, version("3.7c"))).toBe(false);
      expect(hasCapability(id, version("3.8"))).toBe(true);
    }
  });

  test("reads capability and workaround releases from the table", () => {
    expect(hasCapability("buffer-rename", version("3.3a"))).toBe(false);
    expect(hasCapability("buffer-rename", version("3.4"))).toBe(true);
    expect(hasCapability("layout-json", version("3.7c"))).toBe(false);
    expect(hasCapability("layout-json", version("3.8"))).toBe(true);
    expect(workaroundApplies("break-pane-misnames-windows", version("3.7"))).toBe(true);
    expect(workaroundApplies("break-pane-misnames-windows", version("3.7a"))).toBe(false);
    expect(workaroundApplies("split-window-percent-size", version("3.4"))).toBe(true);
    expect(workaroundApplies("split-window-percent-size", version("3.5"))).toBe(false);
  });

  test("run-shell output is refused below the release that fixes it", () => {
    for (const raw of ["3.3a", "3.4", "next-3.5"]) {
      expect(workaroundApplies("run-shell-output-in-copy-mode", version(raw))).toBe(true);
    }
    for (const raw of ["3.5", "3.7", "3.8"]) {
      expect(workaroundApplies("run-shell-output-in-copy-mode", version(raw))).toBe(false);
    }
  });
});
