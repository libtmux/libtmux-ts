/**
 * GitHub's heading slug, in one place.
 *
 * Two scripts need it and they must agree: the API reference generates links
 * to its own headings, and the link checker resolves them. When the generator
 * approximated the rule instead of using it, a heading containing a computed
 * member name — `Selection.[Symbol.iterator]` — produced a link to
 * `#selection[symbol.iterator]` while the heading it pointed at slugified to
 * `#selectionsymboliterator`, and the reference shipped a link to nowhere.
 *
 * It lives beside the generator rather than beside the checker because the
 * package's tooling typecheck cannot reach outside the package, while the
 * repository's can reach in.
 *
 * Lowercase, drop everything that is not a word character, hyphen or space,
 * then hyphenate. Backticks and dots go, which is why `` `Server.colors` `` is
 * reachable as `#servercolors`.
 */
export function slugify(heading: string): string {
  return heading
    .trim()
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]*)\]\[[^\]]*\]/gu, "$1")
    .toLowerCase()
    .replaceAll("`", "")
    .replace(/[^\w\- ]/gu, "")
    .replaceAll(" ", "-");
}

/**
 * Blank out fenced blocks so a link inside a code sample is not treated as one.
 *
 * Inline code spans are stripped only for the reference sweep. Doing it for
 * headings too would erase the very text the anchor is made of, and every
 * `#### `Server.colors`` in the generated reference would look anchorless.
 */
export function withoutCodeFences(markdown: string, stripInlineCode: boolean): readonly string[] {
  let fenced = false;
  return markdown.split("\n").map((line) => {
    if (/^\s*```/u.test(line)) {
      fenced = !fenced;
      return "";
    }
    if (fenced) return "";
    return stripInlineCode ? line.replace(/`[^`]*`/gu, "") : line;
  });
}

/**
 * Every anchor GitHub would mint for a file: one per heading, plus the `-1`,
 * `-2` suffixes it appends when two headings slug identically, plus any
 * explicit HTML anchor.
 */
export function anchorsOf(markdown: string): ReadonlySet<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of withoutCodeFences(markdown, false)) {
    const heading = /^#{1,6}\s+(.*)$/u.exec(line);
    if (heading?.[1] !== undefined) {
      const base = slugify(heading[1]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${String(count)}`);
    }
    for (const match of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/gu)) {
      if (match[1] !== undefined) anchors.add(match[1].toLowerCase());
    }
  }
  return anchors;
}
