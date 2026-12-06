import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  killIfRunning,
  processExists,
  waitForProcessExit,
} from "../../../packages/libtmux/tests/support/converge.js";
import { selectDistTag } from "../../release_policy/release_policy.js";
import {
  POSTCONDITION_BACKOFF_MS,
  RELEASE_MANIFEST_FILENAME,
  RegistryPackageNotFound,
  coordinateRelease,
  createNpmCommandRunner,
  createReleaseIO,
  packReleaseArtifacts,
  postconditionDelayMs,
  type NpmCommandRunner,
  type PackedArtifact,
  type RegistryFetch,
  type RegistryPackageState,
  type RegistryVersionState,
  type ReleaseIO,
} from "../publish-release.js";

const packages = [
  ["libtmux", "libtmux"],
  ["mcp", "@libtmux/mcp"],
  ["workspace", "@libtmux/workspace"],
  ["workspace-cli", "@libtmux/workspace-cli"],
] as const;

interface RegistryFixture {
  readonly distTags: Record<string, string>;
  readonly versions: Map<string, string>;
}

interface RecordedPublish {
  readonly dryRun: boolean;
  readonly name: string;
  readonly tag: string;
  readonly tarballPath: string;
}

function localIntegrity(name: string): string {
  return `sha512-${Buffer.from(name).toString("base64")}`;
}

async function makeReleaseFixture(version: string): Promise<{
  readonly artifacts: string;
  readonly root: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "ltx-release-"));
  const workspaces: Record<string, unknown> = {};
  await Promise.all(
    packages.map(async ([directory, name]) => {
      const packageRoot = join(root, "packages", directory);
      await mkdir(packageRoot, { recursive: true });
      const internalVersions =
        directory === "mcp" || directory === "workspace-cli"
          ? { dependencies: { libtmux: version } }
          : directory === "workspace"
            ? {
                devDependencies: { libtmux: version },
                peerDependencies: { libtmux: version },
              }
            : {};
      const manifest = { name, version, ...internalVersions };
      workspaces[`packages/${directory}`] = manifest;
      await writeFile(join(packageRoot, "package.json"), `${JSON.stringify(manifest)}\n`);
    }),
  );
  await writeFile(join(root, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces }));
  await writeFile(
    join(root, "CHANGELOG.md"),
    `# Changelog\n\n## Unreleased\n\n## ${version} (2026-01-01)\n`,
  );
  await writeFile(
    join(root, "packages/libtmux/CHANGELOG.md"),
    `## ${version} (2026-01-01)\n\nPublished changes.\n`,
  );
  const artifacts = join(root, "artifacts");
  await mkdir(artifacts);
  return { artifacts, root };
}

function makeRegistry(version = "0.9.0-alpha.1"): Map<string, RegistryFixture> {
  return new Map(
    packages.map(([, name]) => [
      name,
      { distTags: { latest: version }, versions: new Map<string, string>() },
    ]),
  );
}

function makeReleaseIO(
  registry: Map<string, RegistryFixture>,
  options: {
    readonly npmVersion?: string;
    readonly packWithoutChangelog?: string;
    readonly publishUpdatesRegistry?: boolean;
    readonly registryLagReads?: number;
    readonly publishSkipsDistTag?: boolean;
    readonly queryVersionError?: Error;
    readonly queryVersionErrorPackage?: string;
  } = {},
): {
  readonly calls: string[];
  readonly io: ReleaseIO;
  readonly packed: string[];
  readonly publishes: RecordedPublish[];
} {
  const calls: string[] = [];
  const packed: string[] = [];
  const publishes: RecordedPublish[] = [];
  const artifactsByPath = new Map<
    string,
    { readonly integrity: string; readonly name: string; readonly version: string }
  >();
  const initialVersionQueries = new Set<string>();
  // SPIKE: npm accepts a publish and reveals it to readers later. Writes land
  // here first and move into `registry` only after `registryLagReads` reads.
  const pending: { apply: () => void }[] = [];
  let readsUntilVisible = options.registryLagReads ?? 0;
  const settleReads = (): void => {
    if (pending.length === 0) return;
    if (readsUntilVisible > 0) {
      readsUntilVisible -= 1;
      return;
    }
    for (const write of pending.splice(0)) write.apply();
  };

  const io: ReleaseIO = {
    npmVersion: async () => options.npmVersion ?? "11.5.1",
    pack: async (packageRoot, destination) => {
      const manifest = (await Bun.file(join(packageRoot, "package.json")).json()) as {
        name: string;
        version: string;
      };
      const tarballPath = join(destination, `${basename(packageRoot)}.tgz`);
      const artifact = {
        entries:
          manifest.name === options.packWithoutChangelog
            ? ["dist/index.js", "package.json"]
            : ["CHANGELOG.md", "dist/index.js", "package.json"],
        filename: basename(tarballPath),
        integrity: localIntegrity(manifest.name),
        name: manifest.name,
        tarballPath,
        version: manifest.version,
      };
      artifactsByPath.set(tarballPath, artifact);
      packed.push(manifest.name);
      calls.push(`pack:${manifest.name}`);
      return artifact;
    },
    queryPackage: async (name): Promise<RegistryPackageState> => {
      calls.push(`package:${name}`);
      settleReads();
      const found = registry.get(name);
      if (found === undefined) throw new RegistryPackageNotFound(name);
      return { distTags: { ...found.distTags } };
    },
    queryVersion: async (name, target): Promise<RegistryVersionState | undefined> => {
      calls.push(`version:${name}`);
      settleReads();
      initialVersionQueries.add(name);
      if (options.queryVersionError !== undefined && options.queryVersionErrorPackage === name) {
        throw options.queryVersionError;
      }
      const integrity = registry.get(name)?.versions.get(target);
      return integrity === undefined ? undefined : { integrity };
    },
    wait: async () => {},
    publish: async (tarballPath, tag, dryRun) => {
      if (initialVersionQueries.size !== packages.length) {
        throw new Error("registry mutation began before every version query completed");
      }
      const artifact = artifactsByPath.get(tarballPath);
      if (artifact === undefined) throw new Error(`unknown artifact ${tarballPath}`);
      publishes.push({ dryRun, name: artifact.name, tag, tarballPath });
      calls.push(`publish:${artifact.name}`);
      if (dryRun || options.publishUpdatesRegistry === false) return;
      const target = registry.get(artifact.name) ?? {
        distTags: {},
        versions: new Map<string, string>(),
      };
      const apply = (): void => {
        registry.set(artifact.name, target);
        target.versions.set(artifact.version, artifact.integrity);
        if (options.publishSkipsDistTag !== true) target.distTags[tag] = artifact.version;
      };
      if ((options.registryLagReads ?? 0) === 0) apply();
      else pending.push({ apply });
    },
  };
  return { calls, io, packed, publishes };
}

describe("coordinated release", () => {
  test.each([
    ["1.0.0", ["0.9.0", "0.9.0", "0.9.0"], "latest"],
    ["1.1.0-alpha.1", ["1.0.0", "1.0.0", "1.0.0"], "alpha"],
    ["1.0.0-alpha.2", ["1.0.0-alpha.1", "1.0.0-alpha.1", "1.0.0-alpha.1"], "latest"],
    ["1.0.0-alpha.1", [undefined, undefined, undefined], "latest"],
    ["1.0.0-alpha.1", [undefined, "0.9.0-alpha.4", undefined], "latest"],
  ] as const)("selects the dist-tag for %s", (version, latestVersions, expected) => {
    expect(selectDistTag(version, latestVersions)).toBe(expected);
  });

  test.each(["1.0.0-alpha.01", "1.0.0-01"])("rejects the noncanonical prerelease %s", (version) => {
    expect(() => selectDistTag(version, [undefined, undefined, undefined])).toThrow(
      "not a semantic version",
    );
  });

  test("rejects a partial stable latest state", () => {
    expect(() => selectDistTag("1.1.0-alpha.1", ["1.0.0", undefined, undefined])).toThrow(
      "registry latest tags disagree",
    );
  });

  test.each(["1.1.0-latest.1", "1.1.0-Alpha.1", "1.1.0--alpha.1", "1.1.0-v1.1", "1.1.0-x.1"])(
    "rejects the unsafe prerelease channel %s after stable",
    (version) => {
      expect(() => selectDistTag(version, ["1.0.0", "1.0.0", "1.0.0"])).toThrow(
        "safe npm dist-tag",
      );
    },
  );

  test("includes the workspace CLI in every preflight and coordinated publication", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry();
    const { calls, io, publishes } = makeReleaseIO(registry);
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report).toEqual({
        distTag: "latest",
        dryRun: false,
        published: packages.map(([, name]) => name),
        skipped: [],
        version: "1.0.0",
        warnings: [],
      });
      expect(publishes).toEqual(
        packages.map(([directory, name]) => ({
          dryRun: false,
          name,
          tag: "latest",
          tarballPath: join(fixture.artifacts, `${directory}.tgz`),
        })),
      );
      const firstPublish = calls.findIndex((call) => call.startsWith("publish:"));
      expect(
        calls.slice(0, firstPublish).filter((call) => call.startsWith("package:")),
      ).toHaveLength(packages.length);
      expect(
        calls.slice(0, firstPublish).filter((call) => call.startsWith("version:")),
      ).toHaveLength(packages.length);
      expect(calls.filter((call) => call.startsWith("package:"))).toHaveLength(packages.length * 2);
      expect(calls.filter((call) => call.startsWith("version:"))).toHaveLength(packages.length * 2);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("resumes only matching artifacts already carrying the intended tag", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry("1.0.0");
    for (const [, name] of packages) {
      registry.get(name)?.versions.set("1.0.0", localIntegrity(name));
    }
    const { io, publishes } = makeReleaseIO(registry);
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report.published).toEqual([]);
      expect(report.skipped).toEqual(packages.map(([, name]) => name));
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("resumes a partially published first final release", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry();
    const publishedPrefix = registry.get("libtmux");
    if (publishedPrefix === undefined) throw new Error("missing libtmux registry fixture");
    publishedPrefix.distTags.latest = "1.0.0";
    publishedPrefix.versions.set("1.0.0", localIntegrity("libtmux"));
    const { io, publishes } = makeReleaseIO(registry);
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report).toEqual({
        distTag: "latest",
        dryRun: false,
        published: ["@libtmux/mcp", "@libtmux/workspace", "@libtmux/workspace-cli"],
        skipped: ["libtmux"],
        version: "1.0.0",
        warnings: [],
      });
      expect(publishes.map(({ name }) => name)).toEqual([
        "@libtmux/mcp",
        "@libtmux/workspace",
        "@libtmux/workspace-cli",
      ]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects an existing artifact with different bytes before publishing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry("1.0.0");
    registry.get("libtmux")?.versions.set("1.0.0", localIntegrity("libtmux"));
    registry.get("@libtmux/mcp")?.versions.set("1.0.0", "sha512-different");
    const { io, publishes } = makeReleaseIO(registry);
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("@libtmux/mcp@1.0.0 already exists with different integrity");
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each([
    ["0.9.0", "latest", "1.0.0", undefined],
    ["1.0.0-alpha.1", "latest", "1.0.0-alpha.2", undefined],
    ["1.1.0-alpha.1", "alpha", "1.0.0", "1.1.0-alpha.2"],
    ["1.1.0-alpha.2", "alpha", "1.0.0", "1.1.0-alpha.10"],
  ] as const)(
    "rejects %s before moving %s backward",
    async (version, distTag, latest, taggedVersion) => {
      const fixture = await makeReleaseFixture(version);
      const registry = makeRegistry(latest);
      if (taggedVersion !== undefined) {
        for (const state of registry.values()) state.distTags[distTag] = taggedVersion;
      }
      const { io, publishes } = makeReleaseIO(registry);
      try {
        await expect(
          coordinateRelease(
            {
              artifactDirectory: fixture.artifacts,
              dryRun: false,
              eventName: "push",
              refName: `v${version}`,
              repositoryRoot: fixture.root,
            },
            io,
          ),
        ).rejects.toThrow(`would move ${distTag} backward from ${taggedVersion ?? latest}`);
        expect(publishes).toEqual([]);
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    },
  );

  test("rejects a different build at equal tag precedence", async () => {
    const fixture = await makeReleaseFixture("1.0.0+next");
    const registry = makeRegistry("1.0.0+current");
    const { io, publishes } = makeReleaseIO(registry);
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0+next",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("would replace latest 1.0.0+current at equal precedence");
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects a matching artifact with the wrong tag before publishing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry("0.9.0-alpha.1");
    for (const [, name] of packages) {
      registry.get(name)?.versions.set("1.0.0", localIntegrity(name));
    }
    const { io, publishes } = makeReleaseIO(registry);
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("repair the latest dist-tag with an authenticated npm session");
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("forces workflow dispatch to dry-run the exact tarballs", async () => {
    const fixture = await makeReleaseFixture("1.0.0-alpha.2");
    const registry = makeRegistry();
    const { io, publishes } = makeReleaseIO(registry);
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: true,
          eventName: "workflow_dispatch",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report.dryRun).toBe(true);
      expect(publishes).toEqual(
        packages.map(([directory, name]) => ({
          dryRun: true,
          name,
          tag: "latest",
          tarballPath: join(fixture.artifacts, `${directory}.tgz`),
        })),
      );
      expect(registry.get("libtmux")?.versions.has("1.0.0-alpha.2")).toBe(false);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects a live workflow dispatch before packing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, packed, publishes } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "workflow_dispatch",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("workflow_dispatch is dry-run only");
      expect(packed).toEqual([]);
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects npm below the trusted-publishing floor before packing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, packed } = makeReleaseIO(makeRegistry(), { npmVersion: "11.5.0" });
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("npm 11.5.1 or newer is required");
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects a prerelease of the minimum npm version", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, packed } = makeReleaseIO(makeRegistry(), { npmVersion: "11.5.1-beta.1" });
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("npm 11.5.1 or newer is required");
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects manifest version disagreement before packing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    await writeFile(
      join(fixture.root, "packages/workspace/package.json"),
      `${JSON.stringify({ name: "@libtmux/workspace", version: "1.0.1" })}\n`,
    );
    const { io, packed } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("release package versions are not lockstep");
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each([
    ["libtmux", "version"],
    ["mcp", "dependencies"],
    ["workspace", "peerDependencies"],
    ["workspace", "devDependencies"],
    ["workspace-cli", "dependencies"],
    ["workspace-cli", "peerDependencies"],
    ["libtmux", "optionalDependencies"],
  ] as const)("refuses a stale bun.lock %s %s before packing", async (directory, field) => {
    const fixture = await makeReleaseFixture("1.0.0");
    try {
      const path = join(fixture.root, "bun.lock");
      const lock = (await Bun.file(path).json()) as {
        workspaces: Record<string, Record<string, unknown>>;
      };
      const key = `packages/${directory}`;
      lock.workspaces[key]![field] = field === "version" ? "0.9.0" : { libtmux: "0.9.0" };
      await writeFile(path, JSON.stringify(lock));
      const { io, packed } = makeReleaseIO(makeRegistry());
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: true,
            eventName: "workflow_dispatch",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow(`bun.lock workspaces[${key}]`);
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each([
    ["mcp", "dependencies"],
    ["workspace", "peerDependencies"],
    ["workspace", "devDependencies"],
    ["workspace-cli", "dependencies"],
  ] as const)("rejects a stale %s %s libtmux edge before packing", async (directory, field) => {
    const fixture = await makeReleaseFixture("1.0.0");
    const manifestPath = join(fixture.root, "packages", directory, "package.json");
    const manifest = (await Bun.file(manifestPath).json()) as Record<string, unknown>;
    manifest[field] = { libtmux: "0.9.0" };
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);
    const { io, packed } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow(`${field}.libtmux must be 1.0.0, not "0.9.0"`);
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each(packages.map(([, name]) => name))(
    "rejects a %s tarball with no CHANGELOG.md before publishing",
    async (name) => {
      const fixture = await makeReleaseFixture("1.0.0");
      const { io, publishes } = makeReleaseIO(makeRegistry(), { packWithoutChangelog: name });
      try {
        await expect(
          coordinateRelease(
            {
              artifactDirectory: fixture.artifacts,
              dryRun: false,
              eventName: "push",
              refName: "v1.0.0",
              repositoryRoot: fixture.root,
            },
            io,
          ),
        ).rejects.toThrow(`${name}@1.0.0 tarball has no CHANGELOG.md`);
        expect(publishes).toEqual([]);
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    },
  );

  test.each([
    "## Unreleased",
    "## 1.0.0 (2026-01-01)\n\n## 0.9.0 (2025-12-01)\nOlder changes.",
    "## 1.0.0 (2026-01-01)\n\n<!-- Add notes here. -->",
    "<!--\n## 1.0.0 (2026-01-01)\nDraft notes.\n-->",
  ])("requires the tagged package notes before packing", async (contents) => {
    const fixture = await makeReleaseFixture("1.0.0");
    await writeFile(join(fixture.root, "packages/libtmux/CHANGELOG.md"), contents);
    const { io, packed, publishes } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("no release notes for 1.0.0");
      expect(packed).toEqual([]);
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each([
    ["no heading", "# Changelog\n\n## Unreleased\n"],
    ["a commented heading", "# Changelog\n\n<!--\n## 1.0.0 (2026-01-01)\n-->"],
  ])("rejects a release whose root CHANGELOG.md has %s before packing", async (_case, contents) => {
    const fixture = await makeReleaseFixture("1.0.0");
    await writeFile(join(fixture.root, "CHANGELOG.md"), contents);
    const { io, packed, publishes } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow('CHANGELOG.md: has no "## 1.0.0 (YYYY-MM-DD)" heading for this release');
      expect(packed).toEqual([]);
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects a release with no root CHANGELOG.md before packing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    await rm(join(fixture.root, "CHANGELOG.md"));
    const { io, packed } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("no root changelog");
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("never packs the root CHANGELOG.md as a tarball", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, packed } = makeReleaseIO(makeRegistry());
    try {
      await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: true,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );
      expect(packed.toSorted()).toEqual(packages.map(([, name]) => name).toSorted());
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects tag disagreement before packing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, packed } = makeReleaseIO(makeRegistry());
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.1",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("expected v1.0.0");
      expect(packed).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each(["libtmux", "@libtmux/mcp", "@libtmux/workspace", "@libtmux/workspace-cli"])(
    "rejects package-level 404 for %s before publishing",
    async (name) => {
      const fixture = await makeReleaseFixture("1.0.0");
      const registry = makeRegistry();
      registry.delete(name);
      const { io, publishes } = makeReleaseIO(registry);
      try {
        await expect(
          coordinateRelease(
            {
              artifactDirectory: fixture.artifacts,
              dryRun: false,
              eventName: "push",
              refName: "v1.0.0",
              repositoryRoot: fixture.root,
            },
            io,
          ),
        ).rejects.toThrow(`established package ${name} is missing from the registry`);
        expect(publishes).toEqual([]);
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    },
  );

  test.each([
    ["1.0.0-alpha.2", "0.9.0-alpha.1", "1.0.0-alpha.3"],
    ["1.0.0", "0.9.0-alpha.1", "1.0.1"],
  ] as const)(
    "publishes the declared first CLI publication %s on a tag push",
    async (version, latest, nextVersion) => {
      const fixture = await makeReleaseFixture(version);
      const registry = makeRegistry(latest);
      registry.delete("@libtmux/workspace-cli");
      const { io, publishes } = makeReleaseIO(registry, { registryLagReads: 12 });
      const waits: number[] = [];
      io.wait = async (milliseconds) => {
        waits.push(milliseconds);
      };
      const options = {
        artifactDirectory: fixture.artifacts,
        dryRun: false,
        eventName: "push",
        firstPublication: "@libtmux/workspace-cli",
        refName: `v${version}`,
        repositoryRoot: fixture.root,
      };
      try {
        const report = await coordinateRelease(options, io);
        expect(report.distTag).toBe("latest");
        expect(report.published).toEqual(packages.map(([, name]) => name));
        expect(waits.length).toBeGreaterThan(0);
        expect(registry.get("@libtmux/workspace-cli")?.distTags.latest).toBe(version);
        const resumed = await coordinateRelease(options, io);
        expect(resumed.published).toEqual([]);
        expect(resumed.skipped).toEqual(packages.map(([, name]) => name));
        expect(publishes).toHaveLength(packages.length);
        const nextFixture = await makeReleaseFixture(nextVersion);
        try {
          const next = await coordinateRelease(
            {
              artifactDirectory: nextFixture.artifacts,
              dryRun: false,
              eventName: "push",
              refName: `v${nextVersion}`,
              repositoryRoot: nextFixture.root,
            },
            io,
          );
          expect(next.distTag).toBe("latest");
          expect(next.published).toEqual(packages.map(([, name]) => name));
          expect(publishes).toHaveLength(packages.length * 2);
        } finally {
          await rm(nextFixture.root, { force: true, recursive: true });
        }
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    },
  );

  test("rejects a first CLI publication into alpha after stable before publishing", async () => {
    const fixture = await makeReleaseFixture("1.1.0-alpha.1");
    const registry = makeRegistry("1.0.0");
    registry.delete("@libtmux/workspace-cli");
    const { io, publishes } = makeReleaseIO(registry);
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            firstPublication: "@libtmux/workspace-cli",
            refName: "v1.1.0-alpha.1",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("first CLI publication must use the coordinated latest channel");
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("first publication preserves established-package and registry failures", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry();
    registry.delete("@libtmux/mcp");
    registry.delete("@libtmux/workspace-cli");
    const { io, publishes } = makeReleaseIO(registry);
    const options = {
      artifactDirectory: fixture.artifacts,
      dryRun: false,
      eventName: "push",
      firstPublication: "@libtmux/workspace-cli",
      refName: "v1.0.0",
      repositoryRoot: fixture.root,
    };
    try {
      await expect(coordinateRelease(options, io)).rejects.toThrow(
        "established package @libtmux/mcp is missing",
      );
      registry.set("@libtmux/mcp", { distTags: { latest: "0.9.0-alpha.1" }, versions: new Map() });
      const original = io.queryPackage.bind(io);
      io.queryPackage = async (name) => {
        if (name === "@libtmux/workspace-cli") throw new Error("registry authentication failed");
        return await original(name);
      };
      await expect(coordinateRelease(options, io)).rejects.toThrow(
        "registry authentication failed",
      );
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test.each([
    ["sha512-different", "1.1.0-alpha.1", "different integrity"],
    [localIntegrity("@libtmux/workspace-cli"), "1.1.0-alpha.0", "alpha points to"],
  ])(
    "first-publication retry rejects conflicting CLI state %s / %s",
    async (integrity, tag, diagnostic) => {
      const fixture = await makeReleaseFixture("1.1.0-alpha.1");
      const registry = makeRegistry("1.0.0");
      registry.set("@libtmux/workspace-cli", {
        distTags: { alpha: tag, latest: "1.0.0" },
        versions: new Map([["1.1.0-alpha.1", integrity]]),
      });
      const { io, publishes } = makeReleaseIO(registry);
      try {
        await expect(
          coordinateRelease(
            {
              artifactDirectory: fixture.artifacts,
              dryRun: false,
              eventName: "push",
              refName: "v1.1.0-alpha.1",
              repositoryRoot: fixture.root,
            },
            io,
          ),
        ).rejects.toThrow(diagnostic);
        expect(publishes).toEqual([]);
      } finally {
        await rm(fixture.root, { force: true, recursive: true });
      }
    },
  );

  test("bounds a first publication whose CLI package never becomes visible", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry("1.0.0");
    for (const [name, state] of registry) state.versions.set("1.0.0", localIntegrity(name));
    registry.delete("@libtmux/workspace-cli");
    const { io, publishes } = makeReleaseIO(registry, { publishUpdatesRegistry: false });
    const waits: number[] = [];
    io.wait = async (milliseconds) => {
      waits.push(milliseconds);
    };
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            firstPublication: "@libtmux/workspace-cli",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("@libtmux/workspace-cli: release state was not read");
      expect(publishes.map((entry) => entry.name)).toEqual(["@libtmux/workspace-cli"]);
      expect(waits).toEqual([
        ...POSTCONDITION_BACKOFF_MS.slice(0, -1),
        ...Array.from(
          { length: 58 },
          () => POSTCONDITION_BACKOFF_MS[POSTCONDITION_BACKOFF_MS.length - 1]!,
        ),
      ]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("dry-runs the first CLI publication without creating the registry package", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const registry = makeRegistry();
    registry.delete("@libtmux/workspace-cli");
    const { io, publishes } = makeReleaseIO(registry);
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: true,
          eventName: "workflow_dispatch",
          firstPublication: "@libtmux/workspace-cli",
          repositoryRoot: fixture.root,
        },
        io,
      );
      expect(report.published).toEqual(packages.map(([, name]) => name));
      expect(publishes.every((entry) => entry.dryRun)).toBe(true);
      expect(registry.has("@libtmux/workspace-cli")).toBe(false);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("rejects registry errors before publishing", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, publishes } = makeReleaseIO(makeRegistry(), {
      queryVersionError: new Error("registry unavailable"),
      queryVersionErrorPackage: "@libtmux/mcp",
    });
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("registry unavailable");
      expect(publishes).toEqual([]);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("fails when the final coordinated postcondition is incomplete", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, publishes } = makeReleaseIO(makeRegistry(), {
      publishUpdatesRegistry: false,
    });
    try {
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: false,
            eventName: "push",
            refName: "v1.0.0",
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("release postcondition failed");
      expect(publishes).toHaveLength(packages.length);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("waits for bounded registry convergence before accepting the postcondition", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io } = makeReleaseIO(makeRegistry());
    const originalQueryVersion = io.queryVersion.bind(io);
    const queries = new Map<string, number>();
    const waits: number[] = [];
    io.queryVersion = async (name, version) => {
      const count = (queries.get(name) ?? 0) + 1;
      queries.set(name, count);
      const result = await originalQueryVersion(name, version);
      return count === 2 ? undefined : result;
    };
    io.wait = async (milliseconds) => {
      waits.push(milliseconds);
    };
    try {
      await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(waits).toEqual([postconditionDelayMs(1)]);
      expect([...queries.values()]).toEqual(packages.map(() => 3));
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("treats only an HTTP 404 version response as unpublished and bypasses caches", async () => {
    const requests: { readonly headers: Headers; readonly url: string }[] = [];
    const fetchMock: RegistryFetch = async (input, init) => {
      requests.push({ headers: new Headers(init?.headers), url: String(input) });
      return new Response(null, { status: 404 });
    };
    const io = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: fetchMock,
    });

    expect(await io.queryVersion("@libtmux/mcp", "9.9.9")).toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://registry.npmjs.org/%40libtmux%2Fmcp/9.9.9");
    expect(requests[0]?.headers.get("Cache-Control")).toBe("no-cache");
    expect(requests[0]?.headers.get("Pragma")).toBe("no-cache");
  });

  test("fails closed on a non-404 registry status even when its body mentions E404", async () => {
    const fetchMock: RegistryFetch = async () =>
      new Response("gateway failed after an E404 response", { status: 502 });
    const io = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: fetchMock,
    });

    await expect(io.queryVersion("libtmux", "9.9.9")).rejects.toThrow(
      "HTTP 502: gateway failed after an E404 response",
    );
  });

  test("maps a package-level HTTP 404 to RegistryPackageNotFound and parses dist-tags", async () => {
    const missingIo = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: async () => new Response(null, { status: 404 }),
    });
    await expect(missingIo.queryPackage("libtmux")).rejects.toBeInstanceOf(RegistryPackageNotFound);

    const presentIo = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: async () =>
        new Response(JSON.stringify({ "dist-tags": { alpha: "0.1.5-alpha.1", latest: "0.1.4" } }), {
          status: 200,
        }),
    });
    expect(await presentIo.queryPackage("@libtmux/mcp")).toEqual({
      distTags: { alpha: "0.1.5-alpha.1", latest: "0.1.4" },
    });
  });

  test("passes the packed tarball and explicit tag to npm publish", async () => {
    const calls: readonly string[][] = [];
    const mutableCalls = calls as string[][];
    const runner: NpmCommandRunner = async (arguments_) => {
      mutableCalls.push([...arguments_]);
      return { exitCode: 0, stderr: "", stdout: "" };
    };
    const io = createReleaseIO(runner);

    await io.publish("/tmp/release/libtmux.tgz", "alpha", false);
    await io.publish("/tmp/release/libtmux.tgz", "alpha", true);

    expect(calls).toEqual([
      ["publish", "/tmp/release/libtmux.tgz", "--tag", "alpha"],
      ["publish", "/tmp/release/libtmux.tgz", "--tag", "alpha", "--dry-run"],
    ]);
  });

  test("rejects non-version dist-tag values and invalid JSON from the registry", async () => {
    const invalidTagIo = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: async () =>
        new Response(JSON.stringify({ "dist-tags": { latest: "not-a-version" } }), {
          status: 200,
        }),
    });
    await expect(invalidTagIo.queryPackage("libtmux")).rejects.toThrow(
      "registry returned an invalid latest dist-tag",
    );

    const badJsonIo = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: async () => new Response("{not-json", { status: 200 }),
    });
    await expect(badJsonIo.queryPackage("libtmux")).rejects.toThrow(
      "registry returned invalid JSON",
    );
  });

  test("rejects malformed registry integrity", async () => {
    const io = createReleaseIO(async () => ({ exitCode: 0, stderr: "", stdout: "" }), {
      fetch: async () =>
        new Response(JSON.stringify({ dist: { integrity: "sha1-not-the-published-sha512" } }), {
          status: 200,
        }),
    });

    await expect(io.queryVersion("libtmux", "1.0.0")).rejects.toThrow(
      "registry returned invalid integrity",
    );
  });

  test("reuses prebuilt verified tarballs without re-packing and rejects tampered tarballs", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const prebuiltDir = join(fixture.root, "prebuilt");
    await mkdir(prebuiltDir, { recursive: true });
    const registry = makeRegistry("0.9.0");
    const publishes: RecordedPublish[] = [];
    try {
      const fakePack: ReleaseIO["pack"] = async (
        packageRoot,
        destination,
      ): Promise<PackedArtifact> => {
        const manifest = (await Bun.file(join(packageRoot, "package.json")).json()) as {
          name: string;
          version: string;
        };
        const filename = `${basename(packageRoot)}.tgz`;
        const tarballPath = join(destination, filename);
        const contents = Buffer.from(`tarball:${manifest.name}:${manifest.version}`);
        await writeFile(tarballPath, contents);
        return {
          entries: ["CHANGELOG.md", "dist/index.js", "package.json"],
          filename,
          integrity: `sha512-${createHash("sha512").update(contents).digest("base64")}`,
          name: manifest.name,
          tarballPath,
          version: manifest.version,
        };
      };
      const packed = await packReleaseArtifacts(
        { artifactDirectory: prebuiltDir, repositoryRoot: fixture.root },
        fakePack,
      );
      expect(packed).toHaveLength(packages.length);
      const savedManifest = JSON.parse(
        await readFile(join(prebuiltDir, RELEASE_MANIFEST_FILENAME), "utf8"),
      ) as {
        readonly version: string;
        readonly artifacts: readonly { readonly integrity: string }[];
      };
      expect(savedManifest.version).toBe("1.0.0");
      expect(savedManifest.artifacts).toHaveLength(packages.length);

      let packCalls = 0;
      const io: ReleaseIO = {
        npmVersion: async () => "11.5.1",
        pack: async () => {
          packCalls += 1;
          throw new Error("should not re-pack when prebuiltArtifactDirectory is supplied");
        },
        publish: async (tarballPath, tag, dryRun) => {
          const filename = basename(tarballPath);
          const match = packed.find((item) => item.filename === filename);
          if (match === undefined) throw new Error(`unexpected tarball ${tarballPath}`);
          publishes.push({ dryRun, name: match.name, tag, tarballPath });
          const target = registry.get(match.name)!;
          target.distTags[tag] = match.version;
          target.versions.set(match.version, match.integrity);
        },
        queryPackage: async (name) => ({ distTags: { ...registry.get(name)!.distTags } }),
        queryVersion: async (name, version) => {
          const integrity = registry.get(name)?.versions.get(version);
          return integrity === undefined ? undefined : { integrity };
        },
        wait: async () => {},
      };

      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          prebuiltArtifactDirectory: prebuiltDir,
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );
      expect(packCalls).toBe(0);
      expect(report.published).toEqual(packages.map(([, name]) => name));
      expect(publishes).toHaveLength(packages.length);

      // Tampering with a prebuilt tarball on disk must fail before publishing anything.
      await writeFile(join(prebuiltDir, packed[0]!.filename), "tampered");
      await expect(
        coordinateRelease(
          {
            artifactDirectory: fixture.artifacts,
            dryRun: true,
            eventName: "workflow_dispatch",
            prebuiltArtifactDirectory: prebuiltDir,
            repositoryRoot: fixture.root,
          },
          io,
        ),
      ).rejects.toThrow("integrity mismatch");
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });

  test("terminates an npm command that exceeds its deadline", async () => {
    const runner = createNpmCommandRunner([process.execPath, "-e", "await Bun.sleep(60_000)"], 20);

    const result = await runner([]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toBe("npm command exceeded 20ms\n");
  });

  test("terminates an npm command that exceeds its output limit", async () => {
    const runner = createNpmCommandRunner(
      [process.execPath, "-e", 'process.stdout.write("x".repeat(65)); await Bun.sleep(60_000);'],
      1_000,
      64,
    );

    const result = await runner([]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stdout.length).toBeLessThanOrEqual(64);
    expect(result.stderr).toContain("npm command exceeded 64 output bytes");
  });

  test.skipIf(process.platform === "win32")(
    "bounds a descendant that inherits npm command output",
    async () => {
      const descendantScript = 'process.on("SIGTERM", () => {}); await Bun.sleep(2_000);';
      const parentScript = `
        const descendant = Bun.spawn(${JSON.stringify([
          process.execPath,
          "-e",
          descendantScript,
        ])}, { stderr: "inherit", stdout: "inherit" });
        console.log(descendant.pid);
        await Bun.sleep(60_000);
      `;
      const runner = createNpmCommandRunner([process.execPath, "-e", parentScript], 250);
      const startedAt = performance.now();
      const result = await runner([]);
      const descendantPid = Number(result.stdout.trim());

      try {
        expect(Number.isSafeInteger(descendantPid)).toBe(true);
        await waitForProcessExit(descendantPid);
        expect(performance.now() - startedAt).toBeLessThan(1_000);
        expect(processExists(descendantPid)).toBe(false);
        expect(result.stderr).toContain("npm command exceeded 250ms");
      } finally {
        if (Number.isSafeInteger(descendantPid) && descendantPid > 0) {
          killIfRunning(descendantPid);
        }
      }
    },
  );
});

// SPIKE: reproduce the v0.1.0-alpha.8 failure — the publishes all succeeded and
// the job still failed, because the registry revealed them after the budget.
describe("registry read lag after publishing", () => {
  test("succeeds once the registry reveals a publish it accepted", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io, publishes } = makeReleaseIO(makeRegistry(), { registryLagReads: 40 });
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report.published).toEqual(packages.map(([, name]) => name));
      expect(publishes).toHaveLength(packages.length);
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });
});

describe("a dist-tag the registry has not caught up on", () => {
  test("reports the lag and still succeeds", async () => {
    const fixture = await makeReleaseFixture("1.0.0");
    const { io } = makeReleaseIO(makeRegistry(), { publishSkipsDistTag: true });
    io.wait = async () => {};
    try {
      const report = await coordinateRelease(
        {
          artifactDirectory: fixture.artifacts,
          dryRun: false,
          eventName: "push",
          refName: "v1.0.0",
          repositoryRoot: fixture.root,
        },
        io,
      );

      expect(report.published).toEqual(packages.map(([, name]) => name));
      expect(report.warnings).toEqual(packages.map(([, name]) => `${name}@latest: expected 1.0.0`));
    } finally {
      await rm(fixture.root, { force: true, recursive: true });
    }
  });
});
