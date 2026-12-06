import { posix } from "node:path";
import { anchorsOf } from "../../packages/libtmux/scripts/markdown_anchors.js";
import type { NpmPackedArtifact } from "./npm_pack.js";

function relativeLinks(markdown: string): ReadonlySet<string> {
  const links = new Set<string>();
  const collect = (target: string) => {
    if (target !== "" && !/^(?:[a-z][a-z\d+.-]*:|\/|#!)/iu.test(target)) links.add(target);
    return null;
  };
  Bun.markdown.render(markdown, {
    image: (_text, { src }) => collect(src),
    link: (_text, { href }) => collect(href),
  });
  return links;
}

/** Resolve README links from the installed package root, using the npm archive. */
export async function assertPackedReadmeLinks(artifact: NpmPackedArtifact): Promise<void> {
  const archive = new Bun.Archive(await Bun.file(artifact.tarballPath).bytes());
  const documents = await archive.files("package/**/*.md");
  const readme = documents.get("package/README.md");
  if (readme === undefined) throw new Error(`${artifact.name} has no packed README.md`);

  const markdown = await readme.text();
  const entries = new Set(artifact.entries);
  const anchors = new Map([["README.md", anchorsOf(markdown)]]);
  const failures: string[] = [];

  for (const raw of relativeLinks(markdown)) {
    const [url = "", anchor] = raw.split("#", 2);
    const path = url.split("?", 1)[0] ?? "";
    const target = path === "" ? "README.md" : posix.normalize(decodeURIComponent(path));
    if (
      target !== "." &&
      target !== "./" &&
      !entries.has(target) &&
      !artifact.entries.some((entry) => entry.startsWith(`${target.replace(/\/$/u, "")}/`))
    ) {
      failures.push(`README.md links to ${raw}, which is absent from the tarball`);
      continue;
    }
    if (anchor === undefined || !target.endsWith(".md")) continue;
    let targetAnchors = anchors.get(target);
    if (targetAnchors === undefined) {
      const file = documents.get(`package/${target}`);
      if (file === undefined) {
        failures.push(`README.md links to ${raw}, which is absent from the tarball`);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- Read each linked Markdown target once.
      targetAnchors = anchorsOf(await file.text());
      anchors.set(target, targetAnchors);
    }
    if (!targetAnchors.has(anchor)) failures.push(`README.md links to a missing heading in ${raw}`);
  }

  if (failures.length > 0) throw new Error([artifact.name, ...failures].join("\n"));
}
