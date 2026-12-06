import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The repository keeps a root `CHANGELOG.md` and every published package keeps
 * its own.
 *
 * The root file carries the release-level notes, which version each package
 * shipped at and what the release brought, and the changes that span packages:
 * documentation, CI, tests and release tooling. A package's file carries that
 * package's details. One file once held all four packages' history, and
 * nothing noticed a package without one: its tarball simply carried none. Each
 * claim below is answerable from the package directory:
 *
 * - the file exists;
 * - it opens with the name of the package it sits in, so a copy of another
 *   package's changelog fails where it was pasted;
 * - it has an `Unreleased` section for the next release to land under; and
 * - the manifest's `files` ships it.
 */
export interface PackageChangelog {
  /** The file's text, or `undefined` when the package has none. */
  readonly changelog: string | undefined;
  /** The package's directory under `packages/`. */
  readonly directory: string;
  /** The manifest's `files` field, verbatim. */
  readonly files: unknown;
  /** The package's npm name. */
  readonly name: string;
}

/** The name the root changelog opens with: "Notable changes to `libtmux-ts`." */
export const ROOT_CHANGELOG_NAME = "libtmux-ts";

const OPENING = /^Notable changes to `([^`]+)`\.$/mu;

/** Level-two headings outside fenced examples and HTML comments, in document order. */
function* headings(lines: readonly string[]): Generator<{ text: string; index: number }> {
  let fence = "";
  let comment = false;
  for (const [index, text] of lines.entries()) {
    if (!fence && (comment || /^ {0,3}<!--/u.test(text))) {
      comment = !text.includes("-->");
      continue;
    }
    const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(text);
    if (delimiter?.[1]) {
      const marker = delimiter[1];
      if (!fence) fence = marker;
      else if (marker.startsWith(fence) && !delimiter[2]?.trim()) fence = "";
    } else if (!fence && text.startsWith("## ")) yield { text, index };
  }
}

function hasHeading(markdown: string, heading: string): boolean {
  for (const { text } of headings(markdown.split(/\r?\n/u))) {
    if (text === heading) return true;
  }
  return false;
}

/** The body of one dated version section. An empty section returns an empty string. */
export function releaseSection(markdown: string, version: string): string | undefined {
  const lines = markdown.split(/\r?\n/u);
  const prefix = `## ${version} `;
  let start: number | undefined;
  for (const { text, index } of headings(lines)) {
    if (start !== undefined) return lines.slice(start, index).join("\n").trim();
    if (text.startsWith(prefix) && /^\(\d{4}-\d{2}-\d{2}\)$/u.test(text.slice(prefix.length)))
      start = index + 1;
  }
  return start === undefined ? undefined : lines.slice(start).join("\n").trim();
}

/** Tagged announcements and prepublication checks use the same package notes. */
export function requireReleaseNotes(markdown: string, version: string): string {
  const body = releaseSection(markdown, version);
  if (!body || !body.replace(/<!--.*?(?:-->|$)/gsu, "").trim()) {
    throw new Error(`packages/libtmux/CHANGELOG.md has no release notes for ${version}`);
  }
  return body;
}

/** Every way the packages' changelogs fall short of the policy above. */
export function changelogFailures(packages: readonly PackageChangelog[]): readonly string[] {
  const failures: string[] = [];
  for (const { changelog, directory, files, name } of packages) {
    const path = `packages/${directory}/CHANGELOG.md`;
    if (!Array.isArray(files) || !files.includes("CHANGELOG.md")) {
      failures.push(`packages/${directory}/package.json: \`files\` does not ship CHANGELOG.md`);
    }
    if (changelog === undefined) {
      failures.push(`${path}: ${name} is published and has no changelog`);
      continue;
    }
    const opening = OPENING.exec(changelog)?.[1];
    if (opening === undefined) {
      failures.push(`${path}: does not open with "Notable changes to \`${name}\`."`);
    } else if (opening !== name) {
      failures.push(`${path}: is the changelog of ${opening}, not ${name}`);
    }
    if (!hasHeading(changelog, "## Unreleased")) {
      failures.push(`${path}: has no "## Unreleased" section`);
    }
  }
  return failures;
}

/**
 * Every way the root `CHANGELOG.md` falls short: it exists, opens with the name
 * of the repository, has an `Unreleased` section and links each package's
 * changelog. It is not a package file, so no manifest ships it.
 */
export function rootChangelogFailures(
  changelog: string | undefined,
  packages: readonly Pick<PackageChangelog, "directory">[],
): readonly string[] {
  if (changelog === undefined) {
    return ["CHANGELOG.md: the repository has no root changelog"];
  }
  const failures: string[] = [];
  const opening = OPENING.exec(changelog)?.[1];
  if (opening !== ROOT_CHANGELOG_NAME) {
    failures.push(
      `CHANGELOG.md: does not open with "Notable changes to \`${ROOT_CHANGELOG_NAME}\`."`,
    );
  }
  if (!hasHeading(changelog, "## Unreleased")) {
    failures.push('CHANGELOG.md: has no "## Unreleased" section');
  }
  for (const { directory } of packages) {
    if (!changelog.includes(`(packages/${directory}/CHANGELOG.md)`)) {
      failures.push(`CHANGELOG.md: does not link packages/${directory}/CHANGELOG.md`);
    }
  }
  return failures;
}

/**
 * The reason the root changelog has no heading for `version`, or `undefined`
 * when it has one. A release heading reads `## 0.1.2 (2026-10-31)`.
 */
export function releaseHeadingFailure(
  changelog: string | undefined,
  version: string,
): string | undefined {
  if (changelog === undefined) {
    return `CHANGELOG.md: the repository has no root changelog, so no heading for ${version}`;
  }
  if (releaseSection(changelog, version) !== undefined) return undefined;
  return `CHANGELOG.md: has no "## ${version} (YYYY-MM-DD)" heading for this release`;
}

/** The root `CHANGELOG.md`'s text, or `undefined` when the repository has none. */
export async function readRootChangelog(repositoryRoot: string): Promise<string | undefined> {
  return await readFile(join(repositoryRoot, "CHANGELOG.md"), "utf8").catch(() => undefined);
}

/** The changelog state of every non-private package under `packages/`, in directory order. */
export async function readPackageChangelogs(
  repositoryRoot: string,
): Promise<readonly PackageChangelog[]> {
  const directories = (await readdir(join(repositoryRoot, "packages"), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));
  const packages: PackageChangelog[] = [];
  for (const directory of directories) {
    const root = join(repositoryRoot, "packages", directory);
    // eslint-disable-next-line no-await-in-loop -- a handful of packages, read in order.
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
      readonly files?: unknown;
      readonly name?: unknown;
      readonly private?: unknown;
    };
    if (typeof manifest.name !== "string" || manifest.private === true) continue;
    // eslint-disable-next-line no-await-in-loop -- as above.
    const changelog = await readFile(join(root, "CHANGELOG.md"), "utf8").catch(() => undefined);
    packages.push({ changelog, directory, files: manifest.files, name: manifest.name });
  }
  return packages;
}
