import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runBoundedCommand,
  type BoundedCommandTermination,
} from "../bounded_process/bounded_process.js";
import { npmPack } from "../npm_pack/npm_pack.js";
import {
  readRootChangelog,
  releaseHeadingFailure,
  requireReleaseNotes,
} from "../release_policy/changelog_policy.js";
import {
  assertMinimumNpm,
  assertSemanticVersion,
  compareSemanticVersions,
  RELEASE_PACKAGES,
  selectDistTag,
  type ReleaseManifest,
  validateReleaseManifests,
} from "../release_policy/release_policy.js";

export interface RegistryPackageState {
  readonly distTags: Readonly<Record<string, string>>;
}

export interface RegistryVersionState {
  readonly integrity: string;
}

export interface PackedArtifact {
  readonly entries: readonly string[];
  readonly filename: string;
  readonly integrity: string;
  readonly name: string;
  readonly tarballPath: string;
  readonly version: string;
}

export type RegistryFetch = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface ReleaseIOOptions {
  readonly fetch?: RegistryFetch;
  readonly registryOrigin?: string;
  readonly timeoutMilliseconds?: number;
}

export interface ReleaseIO {
  npmVersion(): Promise<string>;
  pack(packageRoot: string, destination: string): Promise<PackedArtifact>;
  publish(tarballPath: string, tag: string, dryRun: boolean): Promise<void>;
  queryPackage(name: string): Promise<RegistryPackageState>;
  queryVersion(name: string, version: string): Promise<RegistryVersionState | undefined>;
  wait(milliseconds: number): Promise<void>;
}

export interface CoordinateReleaseOptions {
  readonly artifactDirectory: string;
  readonly dryRun: boolean;
  readonly eventName: string;
  /**
   * The package whose package-level 404 this release admits. Defaults to the
   * release policy's `firstPublication` package, if one is declared.
   */
  readonly firstPublication?: string;
  readonly prebuiltArtifactDirectory?: string;
  readonly refName?: string;
  readonly repositoryRoot: string;
}

export interface ReleaseReport {
  readonly warnings: readonly string[];
  readonly distTag: string;
  readonly dryRun: boolean;
  readonly published: readonly string[];
  readonly skipped: readonly string[];
  readonly version: string;
}

interface NpmCommandOutput {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
}

export type NpmCommandResult =
  | (NpmCommandOutput & { readonly signalCode?: undefined; readonly termination?: undefined })
  | (NpmCommandOutput & {
      readonly signalCode?: string;
      readonly termination: Exclude<BoundedCommandTermination, "exited">;
    });

export type NpmCommandRunner = (arguments_: readonly string[]) => Promise<NpmCommandResult>;

const DEFAULT_NPM_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function createNpmCommandRunner(
  command: readonly string[] = ["npm"],
  timeoutMilliseconds = 60_000,
  maxOutputBytes = DEFAULT_NPM_MAX_OUTPUT_BYTES,
): NpmCommandRunner {
  if (command.length === 0) throw new Error("npm command cannot be empty");
  if (!Number.isSafeInteger(timeoutMilliseconds) || timeoutMilliseconds < 1) {
    throw new Error("npm command timeout must be a positive integer");
  }
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
    throw new Error("npm command output limit must be a positive integer");
  }
  return async (arguments_) => {
    const result = await runBoundedCommand([...command, ...arguments_], {
      env: { ...process.env, NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false" },
      maxOutputBytes,
      timeoutMilliseconds,
    });
    const diagnostic =
      result.termination === "timed_out"
        ? `npm command exceeded ${String(timeoutMilliseconds)}ms\n`
        : result.termination === "output_limit_exceeded"
          ? `npm command exceeded ${String(maxOutputBytes)} output bytes\n`
          : result.termination === "signaled"
            ? `npm command terminated by ${result.signalCode ?? "an unknown signal"}\n`
            : "";
    const output: NpmCommandOutput = {
      exitCode: result.termination !== "exited" && result.exitCode === 0 ? 1 : result.exitCode,
      stderr:
        diagnostic === ""
          ? result.stderr
          : `${result.stderr}${result.stderr.endsWith("\n") || result.stderr === "" ? "" : "\n"}${diagnostic}`,
      stdout: result.stdout,
    };
    if (result.termination === "exited") return output;
    return {
      ...output,
      ...(result.signalCode === null ? {} : { signalCode: result.signalCode }),
      termination: result.termination,
    };
  };
}

export class RegistryPackageNotFound extends Error {
  readonly packageName: string;

  constructor(packageName: string) {
    super(`registry package ${packageName} was not found`);
    this.name = "RegistryPackageNotFound";
    this.packageName = packageName;
  }
}

const FIRST_PUBLICATION_NAME = RELEASE_PACKAGES.find(
  ({ firstPublication }) => firstPublication === true,
)?.name;

async function queryPackages(
  manifests: readonly ReleaseManifest[],
  io: ReleaseIO,
  firstPublication: string | undefined,
): Promise<readonly (RegistryPackageState | undefined)[]> {
  return await Promise.all(
    manifests.map(async ({ name }) => {
      try {
        return await io.queryPackage(name);
      } catch (error) {
        if (error instanceof RegistryPackageNotFound) {
          if (name === firstPublication && error.packageName === name) return undefined;
          throw new Error(`established package ${error.packageName} is missing from the registry`, {
            cause: error,
          });
        }
        throw error;
      }
    }),
  );
}

async function readReleaseManifests(repositoryRoot: string): Promise<readonly ReleaseManifest[]> {
  const sources = await Promise.all(
    RELEASE_PACKAGES.map(async (releasePackage) => {
      const path = `${repositoryRoot}/packages/${releasePackage.directory}/package.json`;
      return { document: await Bun.file(path).json(), path, releasePackage };
    }),
  );
  const lockfile: unknown = Bun.JSONC.parse(
    await Bun.file(join(repositoryRoot, "bun.lock")).text(),
  );
  return validateReleaseManifests(sources, lockfile);
}

function existingArtifactFailure(
  artifact: PackedArtifact,
  state: RegistryVersionState,
  packageState: RegistryPackageState,
  distTag: string,
): string | undefined {
  if (state.integrity !== artifact.integrity) {
    return `${artifact.name}@${artifact.version} already exists with different integrity`;
  }
  if (packageState.distTags[distTag] !== artifact.version) {
    return `${artifact.name}@${artifact.version} matches the local tarball, but ${distTag} points to ${packageState.distTags[distTag] ?? "nothing"}; trusted publishing cannot change dist-tags, so repair the ${distTag} dist-tag with an authenticated npm session`;
  }
  return undefined;
}

/**
 * npm accepts a publish and reveals it to readers later, and the delay is not
 * bounded by anything npm documents. zod's release workflow records versions
 * that sat unreadable for 16 and 25 minutes, so the wait is minutes-scale.
 * Probe rapidly at first (3s, 5s, 10s, 20s) before settling on 30s intervals
 * while preserving an ~30m upper bound across 63 attempts (62 waits).
 */
export const DEFAULT_REGISTRY_ORIGIN = "https://registry.npmjs.org";
export const RELEASE_MANIFEST_FILENAME = "manifest.json";
export const POSTCONDITION_BACKOFF_MS = [3_000, 5_000, 10_000, 20_000, 30_000] as const;
const POSTCONDITION_ATTEMPTS = 63;

export function postconditionDelayMs(attempt: number): number {
  return POSTCONDITION_BACKOFF_MS[attempt - 1] ?? 30_000;
}

interface PostconditionFindings {
  /** The release did not land: a version is absent or is not our tarball. */
  readonly absent: readonly string[];
  /** The release landed; only the dist-tag has not caught up yet. */
  readonly lagging: readonly string[];
}

async function verifyPostcondition(
  manifests: readonly ReleaseManifest[],
  artifacts: readonly PackedArtifact[],
  distTag: string,
  io: ReleaseIO,
  firstPublication: string | undefined,
): Promise<PostconditionFindings> {
  const [packageStates, versionStates] = await Promise.all([
    queryPackages(manifests, io, firstPublication),
    Promise.all(manifests.map(async ({ name, version }) => await io.queryVersion(name, version))),
  ]);
  const absent: string[] = [];
  const lagging: string[] = [];
  for (const [index, manifest] of manifests.entries()) {
    const packageState = packageStates[index];
    const versionState = versionStates[index];
    const artifact = artifacts[index];
    if (packageState === undefined || artifact === undefined) {
      absent.push(`${manifest.name}: release state was not read`);
      continue;
    }
    if (versionState === undefined) {
      absent.push(`${manifest.name}@${manifest.version}: version is missing`);
    } else if (versionState.integrity !== artifact.integrity) {
      absent.push(`${manifest.name}@${manifest.version}: integrity differs from the tarball`);
    }
    if (packageState.distTags[distTag] !== manifest.version) {
      lagging.push(`${manifest.name}@${distTag}: expected ${manifest.version}`);
    }
  }
  return { absent, lagging };
}

function npmFailure(arguments_: readonly string[], result: NpmCommandResult): Error {
  const detail = result.stderr.trim() || result.stdout.trim() || "no diagnostic";
  return new Error(
    `npm ${arguments_[0] ?? "command"} exited ${String(result.exitCode)}: ${detail}`,
  );
}

function registryHeaders(accept: string): Record<string, string> {
  return {
    Accept: accept,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
}

async function fetchRegistryJson(
  fetchImpl: RegistryFetch,
  url: string,
  accept: string,
  description: string,
  timeoutMilliseconds: number,
  treat404AsUndefined: boolean,
): Promise<unknown> {
  const response = await fetchImpl(url, {
    headers: registryHeaders(accept),
    signal: AbortSignal.timeout(timeoutMilliseconds),
  });
  if (response.status === 404 && treat404AsUndefined) return undefined;
  if (!response.ok) {
    const body = (await response.text().catch(() => "")).trim().slice(0, 512);
    throw new Error(
      `registry GET ${description} returned HTTP ${String(response.status)}${body === "" ? "" : `: ${body}`}`,
    );
  }
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`registry returned invalid JSON for ${description}: ${text.slice(0, 512)}`);
  }
}

export function createReleaseIO(
  runner: NpmCommandRunner,
  options: ReleaseIOOptions = {},
): ReleaseIO {
  const fetchImpl = options.fetch ?? fetch;
  const origin = (options.registryOrigin ?? DEFAULT_REGISTRY_ORIGIN).replace(/\/+$/u, "");
  const timeoutMilliseconds = options.timeoutMilliseconds ?? 30_000;

  return {
    npmVersion: async () => {
      const arguments_ = ["--version"];
      const result = await runner(arguments_);
      if (result.exitCode !== 0) throw npmFailure(arguments_, result);
      const version = result.stdout.trim();
      if (version === "") throw new Error("npm --version returned no version");
      return version;
    },
    pack: npmPack,
    publish: async (tarballPath, tag, dryRun) => {
      const arguments_ = ["publish", tarballPath, "--tag", tag];
      if (dryRun) arguments_.push("--dry-run");
      const result = await runner(arguments_);
      if (result.exitCode !== 0) throw npmFailure(arguments_, result);
    },
    queryPackage: async (name) => {
      const url = `${origin}/${encodeURIComponent(name)}`;
      const document = await fetchRegistryJson(
        fetchImpl,
        url,
        "application/vnd.npm.install-v1+json",
        name,
        timeoutMilliseconds,
        true,
      );
      if (document === undefined) throw new RegistryPackageNotFound(name);
      const rawDistTags =
        typeof document === "object" && document !== null && !Array.isArray(document)
          ? (document as { readonly "dist-tags"?: unknown })["dist-tags"]
          : undefined;
      if (typeof rawDistTags !== "object" || rawDistTags === null || Array.isArray(rawDistTags)) {
        throw new Error(`registry returned invalid dist-tags for ${name}`);
      }
      const distTags: Record<string, string> = {};
      for (const [tag, version] of Object.entries(rawDistTags)) {
        if (typeof version !== "string") {
          throw new Error(`registry returned an invalid ${tag} dist-tag for ${name}`);
        }
        try {
          assertSemanticVersion(version);
        } catch {
          throw new Error(`registry returned an invalid ${tag} dist-tag for ${name}`);
        }
        distTags[tag] = version;
      }
      return { distTags };
    },
    queryVersion: async (name, version) => {
      const specifier = `${name}@${version}`;
      const url = `${origin}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
      const document = await fetchRegistryJson(
        fetchImpl,
        url,
        "application/json",
        specifier,
        timeoutMilliseconds,
        true,
      );
      if (document === undefined) return undefined;
      const integrity =
        typeof document === "object" && document !== null && !Array.isArray(document)
          ? (document as { readonly dist?: { readonly integrity?: unknown } }).dist?.integrity
          : undefined;
      if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(integrity)) {
        throw new Error(`registry returned invalid integrity for ${specifier}`);
      }
      return { integrity };
    },
    wait: async (milliseconds) => await Bun.sleep(milliseconds),
  };
}

interface StoredArtifactRecord {
  readonly entries: readonly string[];
  readonly filename: string;
  readonly integrity: string;
  readonly name: string;
  readonly version: string;
}

interface StoredReleaseManifest {
  readonly artifacts: readonly StoredArtifactRecord[];
  readonly version: string;
}

function validatePackedArtifact(artifact: PackedArtifact, manifest: ReleaseManifest): void {
  if (artifact.name !== manifest.name || artifact.version !== manifest.version) {
    throw new Error(
      `${artifact.filename} is ${artifact.name}@${artifact.version}; expected ${manifest.name}@${manifest.version}`,
    );
  }
  if (!artifact.entries.some((entry) => entry.startsWith("dist/"))) {
    throw new Error(`${artifact.name}@${artifact.version} tarball has no dist output`);
  }
  if (!artifact.entries.includes("CHANGELOG.md")) {
    throw new Error(`${artifact.name}@${artifact.version} tarball has no CHANGELOG.md`);
  }
}

export async function packReleaseArtifacts(
  options: { readonly artifactDirectory: string; readonly repositoryRoot: string },
  pack: ReleaseIO["pack"] = npmPack,
): Promise<readonly PackedArtifact[]> {
  const manifests = await readReleaseManifests(options.repositoryRoot);
  const version = manifests[0]?.version;
  if (version === undefined) throw new Error("no release packages are configured");
  const headingFailure = releaseHeadingFailure(
    await readRootChangelog(options.repositoryRoot),
    version,
  );
  if (headingFailure !== undefined) throw new Error(headingFailure);

  const artifacts = await Promise.all(
    manifests.map(
      async ({ directory }) =>
        await pack(`${options.repositoryRoot}/packages/${directory}`, options.artifactDirectory),
    ),
  );
  for (const [index, artifact] of artifacts.entries()) {
    const manifest = manifests[index];
    if (manifest === undefined) throw new Error("packed an unknown release package");
    validatePackedArtifact(artifact, manifest);
  }
  const stored: StoredReleaseManifest = {
    artifacts: artifacts.map(
      ({ entries, filename, integrity, name, version: artifactVersion }) => ({
        entries,
        filename,
        integrity,
        name,
        version: artifactVersion,
      }),
    ),
    version,
  };
  await writeFile(
    join(options.artifactDirectory, RELEASE_MANIFEST_FILENAME),
    `${JSON.stringify(stored, null, 2)}\n`,
  );
  return artifacts;
}

async function loadPrebuiltReleaseArtifacts(
  prebuiltDirectory: string,
  manifests: readonly ReleaseManifest[],
): Promise<readonly PackedArtifact[]> {
  const version = manifests[0]?.version;
  if (version === undefined) throw new Error("no release packages are configured");
  const manifestPath = join(prebuiltDirectory, RELEASE_MANIFEST_FILENAME);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`prebuilt release manifest at ${manifestPath} could not be read`, {
      cause: error,
    });
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    typeof (raw as { version?: unknown }).version !== "string" ||
    !Array.isArray((raw as { artifacts?: unknown }).artifacts)
  ) {
    throw new Error(`prebuilt release manifest at ${manifestPath} is malformed`);
  }
  const stored = raw as StoredReleaseManifest;
  if (stored.version !== version) {
    throw new Error(
      `prebuilt release manifest version ${stored.version} does not match expected ${version}`,
    );
  }
  if (stored.artifacts.length !== manifests.length) {
    throw new Error(
      `prebuilt release manifest has ${String(stored.artifacts.length)} artifacts; expected ${String(manifests.length)}`,
    );
  }
  const byName = new Map<string, StoredArtifactRecord>();
  for (const entry of stored.artifacts) {
    if (
      typeof entry.name !== "string" ||
      typeof entry.version !== "string" ||
      typeof entry.filename !== "string" ||
      typeof entry.integrity !== "string" ||
      !Array.isArray(entry.entries) ||
      !entry.entries.every((item) => typeof item === "string")
    ) {
      throw new Error(`prebuilt release manifest at ${manifestPath} has an invalid artifact entry`);
    }
    byName.set(entry.name, entry);
  }

  return await Promise.all(
    manifests.map(async (manifest) => {
      const entry = byName.get(manifest.name);
      if (entry === undefined) {
        throw new Error(`prebuilt release manifest is missing ${manifest.name}`);
      }
      if (
        entry.filename === "" ||
        entry.filename === "." ||
        entry.filename === ".." ||
        entry.filename.includes("/") ||
        entry.filename.includes("\\") ||
        basename(entry.filename) !== entry.filename
      ) {
        throw new Error(
          `prebuilt artifact filename ${entry.filename} must be a single path segment`,
        );
      }
      const tarballPath = join(prebuiltDirectory, entry.filename);
      const tarballBytes = await readFile(tarballPath);
      const actualIntegrity = `sha512-${createHash("sha512").update(tarballBytes).digest("base64")}`;
      if (actualIntegrity !== entry.integrity) {
        throw new Error(
          `prebuilt tarball ${entry.filename} integrity mismatch: expected ${entry.integrity}, got ${actualIntegrity}`,
        );
      }
      const artifact: PackedArtifact = {
        entries: entry.entries,
        filename: entry.filename,
        integrity: actualIntegrity,
        name: entry.name,
        tarballPath,
        version: entry.version,
      };
      validatePackedArtifact(artifact, manifest);
      return artifact;
    }),
  );
}

export async function coordinateRelease(
  options: CoordinateReleaseOptions,
  io: ReleaseIO,
): Promise<ReleaseReport> {
  if (options.eventName === "workflow_dispatch" && !options.dryRun) {
    throw new Error("workflow_dispatch is dry-run only");
  }
  if (options.eventName !== "push" && options.eventName !== "workflow_dispatch") {
    throw new Error(`unsupported release event ${options.eventName}`);
  }

  assertMinimumNpm(await io.npmVersion());
  const manifests = await readReleaseManifests(options.repositoryRoot);
  const version = manifests[0]?.version;
  if (version === undefined) throw new Error("no release packages are configured");
  if (options.eventName === "push" && options.refName !== `v${version}`) {
    throw new Error(`release tag ${options.refName ?? "is missing"}; expected v${version}`);
  }
  // The root changelog is not a package file and no tarball carries it, but a
  // release without its notes there is not one the repository can describe.
  const headingFailure = releaseHeadingFailure(
    await readRootChangelog(options.repositoryRoot),
    version,
  );
  if (headingFailure !== undefined) throw new Error(headingFailure);
  requireReleaseNotes(
    await Bun.file(join(options.repositoryRoot, "packages/libtmux/CHANGELOG.md")).text(),
    version,
  );
  const artifacts =
    options.prebuiltArtifactDirectory !== undefined
      ? await loadPrebuiltReleaseArtifacts(options.prebuiltArtifactDirectory, manifests)
      : await Promise.all(
          manifests.map(
            async ({ directory }) =>
              await io.pack(
                `${options.repositoryRoot}/packages/${directory}`,
                options.artifactDirectory,
              ),
          ),
        );
  if (options.prebuiltArtifactDirectory === undefined) {
    for (const [index, artifact] of artifacts.entries()) {
      const manifest = manifests[index];
      if (manifest === undefined) throw new Error("packed an unknown release package");
      validatePackedArtifact(artifact, manifest);
    }
  }

  const firstPublication = options.firstPublication ?? FIRST_PUBLICATION_NAME;
  const [packageStates, versionStates] = await Promise.all([
    queryPackages(manifests, io, firstPublication),
    Promise.all(manifests.map(async ({ name }) => await io.queryVersion(name, version))),
  ]);
  const distTag = selectDistTag(
    version,
    packageStates.flatMap((state) => (state === undefined ? [] : [state.distTags.latest])),
  );
  if (distTag !== "latest" && packageStates.some((state) => state === undefined)) {
    throw new Error("first CLI publication must use the coordinated latest channel");
  }
  const skipped: string[] = [];
  const pending: PackedArtifact[] = [];
  const failures: string[] = [];
  for (const [index, artifact] of artifacts.entries()) {
    const versionState = versionStates[index];
    const packageState =
      packageStates[index] ?? (artifact.name === firstPublication ? { distTags: {} } : undefined);
    if (packageState === undefined) {
      failures.push(`${artifact.name}: package state was not read`);
    } else if (versionState === undefined) {
      const taggedVersion = packageState.distTags[distTag];
      const tagComparison =
        taggedVersion === undefined
          ? undefined
          : compareSemanticVersions(artifact.version, taggedVersion);
      if (tagComparison !== undefined && tagComparison < 0) {
        failures.push(
          `${artifact.name}@${artifact.version} would move ${distTag} backward from ${taggedVersion}`,
        );
      } else if (
        tagComparison === 0 &&
        taggedVersion !== undefined &&
        artifact.version !== taggedVersion
      ) {
        failures.push(
          `${artifact.name}@${artifact.version} would replace ${distTag} ${taggedVersion} at equal precedence`,
        );
      } else {
        pending.push(artifact);
      }
    } else {
      const failure = existingArtifactFailure(artifact, versionState, packageState, distTag);
      if (failure === undefined) skipped.push(artifact.name);
      else failures.push(failure);
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));

  const published: string[] = [];
  for (const artifact of pending) {
    // eslint-disable-next-line no-await-in-loop -- leave one recoverable published prefix.
    await io.publish(artifact.tarballPath, distTag, options.dryRun);
    published.push(artifact.name);
  }
  const warnings: string[] = [];
  if (!options.dryRun) {
    let findings: PostconditionFindings = { absent: [], lagging: [] };
    for (let attempt = 1; attempt <= POSTCONDITION_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop -- each read follows the prior delay.
      findings = await verifyPostcondition(manifests, artifacts, distTag, io, firstPublication);
      if (findings.absent.length === 0 && findings.lagging.length === 0) break;
      // eslint-disable-next-line no-await-in-loop -- bound registry convergence between reads.
      if (attempt < POSTCONDITION_ATTEMPTS) await io.wait(postconditionDelayMs(attempt));
    }
    if (findings.absent.length > 0) {
      throw new Error(
        `release postcondition failed:\n${[...findings.absent, ...findings.lagging].map((failure) => `  ${failure}`).join("\n")}`,
      );
    }
    warnings.push(...findings.lagging);
  }
  return { distTag, dryRun: options.dryRun, published, skipped, version, warnings };
}

async function main(): Promise<void> {
  const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
  const cliArgs = Bun.argv.slice(2);
  if (cliArgs[0] === "--pack-only") {
    const outputDirectory = cliArgs[1];
    if (cliArgs.length !== 2 || outputDirectory === undefined || outputDirectory.trim() === "") {
      throw new Error("usage: publish-release.ts --pack-only <directory>");
    }
    const packed = await packReleaseArtifacts({
      artifactDirectory: outputDirectory,
      repositoryRoot,
    });
    const version = packed[0]?.version ?? "unknown";
    process.stdout.write(
      `packed ${String(packed.length)} tarballs (${version}) into ${outputDirectory}\n`,
    );
    return;
  }
  if (cliArgs.length > 0) {
    throw new Error(`unexpected arguments: ${cliArgs.join(" ")}`);
  }

  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const refName = process.env.GITHUB_REF_NAME;
  const prebuiltEnv = process.env.LIBTMUX_RELEASE_ARTIFACT_DIR?.trim();
  const prebuiltArtifactDirectory =
    prebuiltEnv !== undefined && prebuiltEnv !== "" ? prebuiltEnv : undefined;
  const artifactDirectory = await mkdtemp(join(tmpdir(), "ltx-release-"));
  try {
    const report = await coordinateRelease(
      {
        artifactDirectory,
        dryRun: eventName === "workflow_dispatch",
        eventName,
        repositoryRoot,
        ...(prebuiltArtifactDirectory === undefined ? {} : { prebuiltArtifactDirectory }),
        ...(refName === undefined ? {} : { refName }),
      },
      createReleaseIO(createNpmCommandRunner()),
    );
    // A dist-tag the registry has not caught up on is reported, not fatal: the
    // packages are published by here and failing the job cannot unpublish them.
    for (const warning of report.warnings) {
      process.stdout.write(`::warning::${warning}; the release itself succeeded\n`);
    }
    process.stdout.write(
      `${report.dryRun ? "dry-run" : "release"} ${report.version} under ${report.distTag}: ${String(report.published.length)} tarballs, ${String(report.skipped.length)} already published\n`,
    );
  } finally {
    await rm(artifactDirectory, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(
      `::error::${error instanceof Error ? error.message : "release coordination failed"}\n`,
    );
    process.exitCode = 1;
  }
}
