import { expect, test } from "bun:test";
import { syncReleaseNotes } from "../release-notes.js";

const changelog = [
  "## Unreleased",
  "Something later.",
  "## 1.1.0-rc.1 (2026-11-20)",
  "Candidate notes.",
  "## 1.0.0+release-one (2026-11-10)",
  "Published details.",
  "````md",
  "## Nested heading",
  "```",
  "## Still nested",
  "````",
  "Final paragraph.",
  "## 0.9.0 (2026-09-01)",
  "Old notes.",
].join("\n");

function endpoint(responses: readonly Response[]) {
  const calls: { method: string; url: string; body: unknown }[] = [];
  async function request(url: string, init: RequestInit) {
    calls.push({
      method: init.method ?? "GET",
      url,
      body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const reply = responses[calls.length - 1];
    if (!reply) throw new Error("unexpected request");
    return reply;
  }
  return { calls, request };
}

test("an unpublished stable tag creates the release with its exact changelog section", async () => {
  const api = endpoint([new Response(null, { status: 404 }), new Response(null, { status: 201 })]);
  await syncReleaseNotes(
    "v1.0.0+release-one",
    changelog,
    "https://release.invalid",
    {},
    api.request,
  );
  expect(api.calls.map(({ method }) => method)).toEqual(["GET", "POST"]);
  expect(api.calls[0]?.url).toEndWith("/tags/v1.0.0%2Brelease-one");
  expect(api.calls[1]?.body).toEqual({
    tag_name: "v1.0.0+release-one",
    name: "v1.0.0+release-one",
    prerelease: false,
    body: "Published details.\n````md\n## Nested heading\n```\n## Still nested\n````\nFinal paragraph.",
  });
});

test("a new prerelease is marked before it is published", async () => {
  const api = endpoint([new Response(null, { status: 404 }), new Response(null, { status: 201 })]);
  await syncReleaseNotes("v1.1.0-rc.1", changelog, "https://release.invalid", {}, api.request);
  expect(api.calls[1]?.body).toEqual({
    tag_name: "v1.1.0-rc.1",
    name: "v1.1.0-rc.1",
    prerelease: true,
    body: "Candidate notes.",
  });
});

test("a retry edits only the notes of the existing release by id", async () => {
  const api = endpoint([
    Response.json({ id: 57, name: "Maintainer's release title" }),
    new Response(),
  ]);
  await syncReleaseNotes("v1.1.0-rc.1", changelog, "https://release.invalid", {}, api.request);
  expect(api.calls[1]).toEqual({
    method: "PATCH",
    url: "https://release.invalid/57",
    body: { body: "Candidate notes." },
  });
});

test.each([
  ["missing", changelog],
  ["empty", "## 2.0.0 (2026-12-01)\n\n## Older"],
  ["comment-only", "## 2.0.0 (2026-12-01)\n\n<!-- Add notes here. -->"],
  ["commented-out", "<!--\n## 2.0.0 (2026-12-01)\nDraft notes.\n-->"],
])("a %s entry stops before contacting the release endpoint", async (_case, input) => {
  const api = endpoint([new Response(null, { status: 404 }), new Response(null, { status: 201 })]);
  await expect(syncReleaseNotes("v2.0.0", input, "", {}, api.request)).rejects.toThrow(
    "release notes",
  );
  expect(api.calls).toEqual([]);
});

test("uses the visible section and preserves the original Markdown example", async () => {
  const body = "<!-- For editors. -->\n\n~~~md\n<!-- This line is visible as source code.\n~~~";
  const input = [
    "<!-- Leave this draft unpublished.",
    "## 2.0.0 (2026-12-01)",
    "Unpublished notes.",
    "````",
    "-->",
    "## 2.0.0 (2026-12-01)",
    body,
    "## 1.0.0 (2026-11-15)",
    "Older notes.",
  ].join("\n");
  const api = endpoint([new Response(null, { status: 404 }), new Response(null, { status: 201 })]);
  await syncReleaseNotes("v2.0.0", input, "https://release.invalid", {}, api.request);
  expect(api.calls[1]?.body).toMatchObject({ body });
});

test.each(["`<!-- Literal example. -->`", "![Release diagram](diagram.png)"])(
  "keeps a release section containing %s",
  async (body) => {
    const api = endpoint([
      new Response(null, { status: 404 }),
      new Response(null, { status: 201 }),
    ]);
    await syncReleaseNotes("v2.0.0", `## 2.0.0 (2026-12-01)\n${body}`, "", {}, api.request);
    expect(api.calls[1]?.body).toMatchObject({ body });
  },
);

test.each([
  [[new Response(null, { status: 403 })], 1],
  [[Response.json({ id: null })], 1],
  [[new Response(null, { status: 404 }), new Response(null, { status: 422 })], 2],
] as const)(
  "a lookup failure, malformed id or failed write stops the job",
  async (responses, count) => {
    const api = endpoint(responses);
    await expect(syncReleaseNotes("v1.1.0-rc.1", changelog, "", {}, api.request)).rejects.toThrow();
    expect(api.calls).toHaveLength(count);
  },
);
