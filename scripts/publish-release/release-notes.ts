import { requireReleaseNotes } from "../release_policy/changelog_policy.js";
import { isPrerelease } from "../release_policy/release_policy.js";

/** Create the tag's release, or update its notes when the workflow is retried. */
export async function syncReleaseNotes(
  tag: string,
  changelog: string,
  releasesUrl: string,
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
): Promise<void> {
  if (!tag.startsWith("v")) throw new Error(`expected a version tag, got ${tag}`);
  const version = tag.slice(1);
  const prerelease = isPrerelease(version);
  const body = requireReleaseNotes(changelog, version);
  const current = await request(`${releasesUrl}/tags/${encodeURIComponent(tag)}`, { headers });
  let method = "POST";
  let url = releasesUrl;
  if (current.ok) {
    const release: unknown = await current.json();
    if (
      typeof release !== "object" ||
      release === null ||
      !("id" in release) ||
      typeof release.id !== "number" ||
      !Number.isSafeInteger(release.id) ||
      release.id <= 0
    ) {
      throw new Error(`release lookup for ${tag} returned an invalid id`);
    }
    method = "PATCH";
    url += `/${String(release.id)}`;
  } else if (current.status !== 404) {
    throw new Error(`release lookup for ${tag} returned HTTP ${String(current.status)}`);
  }
  const payload = method === "PATCH" ? { body } : { tag_name: tag, name: tag, prerelease, body };
  const result = await request(url, {
    body: JSON.stringify(payload),
    headers,
    method,
  });
  if (!result.ok)
    throw new Error(`writing notes for ${tag} returned HTTP ${String(result.status)}`);
}

if (import.meta.main) {
  const { GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN } =
    process.env;
  if (
    GITHUB_REF_TYPE !== "tag" ||
    !GITHUB_REF_NAME ||
    !GITHUB_API_URL ||
    !GITHUB_REPOSITORY ||
    !GH_TOKEN
  ) {
    throw new Error("release notes need a tag, repository, GitHub API URL and GH_TOKEN");
  }
  const notes = await Bun.file(
    new URL("../../packages/libtmux/CHANGELOG.md", import.meta.url),
  ).text();
  await syncReleaseNotes(
    GITHUB_REF_NAME,
    notes,
    `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases`,
    {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${GH_TOKEN}`,
      "Content-Type": "application/json",
    },
  );
}
