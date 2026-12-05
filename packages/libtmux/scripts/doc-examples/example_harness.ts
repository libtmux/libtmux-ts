import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import manifest from "../../package.json" with { type: "json" };
import { packageRoot } from "../package_root.js";

/**
 * Compile documentation examples against the package's own API.
 *
 * Shared by the README check and the doc-comment check because a snippet that
 * does not compile is worse than no snippet wherever it appears: it is a
 * documented lie about the signature. Both need the same bargain — a reader is
 * assumed to already hold a `server` and a `session`, and their `"libtmux"` is
 * this working tree rather than a published release.
 */

const typeScriptExecutable = fileURLToPath(new URL("../../node_modules/.bin/tsc", import.meta.url));

// Examples can run before dist exists, so resolve the published names through
// the source exports. The generated modules sit two levels below the package.
const packageSourcePaths = Object.fromEntries(
  Object.entries(manifest.exports).map(([subpath, target]) => {
    const specifier = subpath === "." ? manifest.name : `${manifest.name}/${subpath.slice(2)}`;
    const source = typeof target === "string" ? target : target.bun;
    return [specifier, [`../../${source.slice(2)}`]] as const;
  }),
);

function sourceImport(line: string): string {
  return line.replace(/(["'])(libtmux(?:\/[^"']*)?)\1/u, (_match, _quote, specifier: string) => {
    const source = packageSourcePaths[specifier]?.[0];
    if (source === undefined) throw new Error(`Unknown libtmux entrypoint: ${specifier}`);
    return JSON.stringify(source.replace(/\.ts$/u, ".js"));
  });
}

/**
 * Names an example may use without introducing them.
 *
 * One list, two readers: the typecheck path declares them so a fragment
 * compiles, and the execution path binds them so the same fragment runs. A name
 * that exists for only one of those is a fragment that compiles and cannot run.
 */
const BINDINGS: readonly string[] = Object.freeze([
  "server",
  "session",
  "window",
  "editor",
  "pane",
  "client",
  "snapshot",
  "selection",
  "live",
  "other",
  "otherPane",
  "command",
  "marker",
  "file",
  "line",
  "input",
  "argv",
  "signal",
]);

/**
 * Whether a block introduces `name` itself.
 *
 * A self-contained example declares its own `server`. TypeScript lets that
 * shadow an ambient declaration; a runtime binding in the same scope is a
 * redeclaration, so the execution path has to leave those alone.
 *
 * SPIKE finding: the plain form missed `const [editor, logs] = await
 * server.batch([...])` — a destructured `editor` never matches
 * `const\s+editor`, so the execution path bound an ambient `editor` in the
 * same scope the example redeclares, which only reads as a real "already
 * declared" error once a block is actually run rather than typechecked
 * (TypeScript happily lets a function body shadow a module-level `declare
 * const`). Two symbol examples hit this. The array and object forms below are
 * not a full destructuring parser — a name nested inside a further pattern
 * would still be missed — but they cover what this repository's examples use.
 */
function declaresOwn(body: string, name: string): boolean {
  if (new RegExp(`\\b(?:const|let|var|using|function|class)\\s+${name}\\b`, "u").test(body)) {
    return true;
  }
  if (
    new RegExp(`\\b(?:const|let|var)\\s*\\[[^\\]]*\\b${name}\\b[^\\]]*\\]\\s*=`, "u").test(body)
  ) {
    return true;
  }
  return new RegExp(`\\b(?:const|let|var)\\s*\\{[^}]*\\b${name}\\b[^}]*\\}\\s*=`, "u").test(body);
}

/** The bindings a block refers to and does not introduce itself. */
export function bindingsFor(body: string): readonly string[] {
  return BINDINGS.filter(
    (name) => new RegExp(`\\b${name}\\b`, "u").test(body) && !declaresOwn(body, name),
  );
}

/** Names an example may use without introducing them, and what they are. */
const PREAMBLE = `
import { Server, Session } from "../../src/index.js";
import type {
  Client as ClientHandle,
  ConnectedServer as ConnectedServerHandle,
  Pane as PaneHandle,
  Selection as SelectionOf,
  Server as ServerHandle,
  ServerSnapshot as SnapshotOf,
  Session as SessionHandle,
  Window as WindowHandle,
} from "../../src/index.js";

declare const server: ServerHandle;
declare const session: SessionHandle;
declare const window: WindowHandle;
declare const editor: WindowHandle;
declare const pane: PaneHandle;
declare const client: ClientHandle;
declare const snapshot: SnapshotOf;
declare const selection: SelectionOf<SessionHandle>;
declare const live: ConnectedServerHandle;
declare const other: WindowHandle;
declare const otherPane: PaneHandle;
// The parameters the runnable examples take. A recipe marked
// \`<!-- runs: examples/x.ts -->\` has to match that file line for line, so it
// cannot invent literals where the example named an argument.
declare const command: string;
declare const marker: string;
declare const file: string;
declare const line: string;
declare const input: string;
declare const argv: readonly string[];
declare const signal: AbortSignal;
declare const onChunk: (chunk: string) => void;
`;

/**
 * How a block is covered, when it is not run here.
 *
 * Two markers, both already the repository's: `<!-- runs: examples/x.ts -->`
 * ties the block to a file the integration suite executes, and every line the
 * block shows must appear there; `<!-- static: why -->` says the block's effect
 * cannot be observed at all. Running a block proves it does not throw, which is
 * worth having and is all it proves, so a block that cannot be run says which
 * of the two it is rather than sitting silently uncovered.
 */
type Coverage =
  | { readonly kind: "runs"; readonly source: string }
  | { readonly kind: "static"; readonly reason: string };

export interface Example {
  readonly code: string;
  readonly coverage?: Coverage;
  /** Where a reader would go to edit it, as `file:line`. */
  readonly origin: string;
}

export function readGuideDocuments(): Promise<
  readonly { readonly path: string; readonly markdown: string }[]
> {
  const documents = ["README.md", "docs/lifecycle.md"];
  return Promise.all(
    documents.map(async (path) => ({
      path,
      markdown: await readFile(join(packageRoot, path), "utf8"),
    })),
  );
}

export async function readGuideExamples(): Promise<readonly Example[]> {
  return (await readGuideDocuments()).flatMap(({ path, markdown }) => {
    const examples = fencedBlocks(markdown, (line) => `${path}:${String(line)}`);
    if (examples.length === 0) throw new Error(`No TypeScript examples in ${path}`);
    return examples;
  });
}

export function fencedBlocks(text: string, origin: (line: number) => string): readonly Example[] {
  const blocks: Example[] = [];
  const lines = text.split("\n");
  let open: { code: string[]; coverage?: Coverage; line: number } | undefined;
  let pending: Coverage | undefined;
  // A fence that is not `ts` is somebody else's: shell transcripts, YAML, and a
  // block showing what a coverage marker looks like. Its contents are prose, so
  // nothing inside is read as a marker or as the start of an example.
  let skipping = false;
  for (const [index, line] of lines.entries()) {
    if (skipping) {
      if (line.trim() === "```") skipping = false;
      continue;
    }
    if (open === undefined) {
      // Nothing is open, so a fence here opens one. Anything but `ts` belongs
      // to somebody else — a shell transcript, YAML, or a block showing what a
      // coverage marker looks like, whose contents are prose.
      if (line.trim().startsWith("```") && line.trim() !== "```ts") {
        skipping = true;
        continue;
      }
      const marked = /^<!--\s*(?<kind>runs|static):\s*(?<value>.+?)\s*-->$/u.exec(line.trim());
      if (marked !== null) {
        const value = marked.groups?.["value"] ?? "";
        pending =
          marked.groups?.["kind"] === "runs"
            ? { kind: "runs", source: value }
            : { kind: "static", reason: value };
        continue;
      }
      if (line.trim() === "```ts") {
        open = {
          code: [],
          line: index + 2,
          ...(pending === undefined ? {} : { coverage: pending }),
        };
        pending = undefined;
        continue;
      }
      // A marker binds to the fence below it, so anything else in between is a
      // marker on nothing — which would silently excuse a block it never named.
      if (pending !== undefined && line.trim() !== "") {
        throw new Error(`a coverage marker at line ${String(index)} is not above a \`\`\`ts block`);
      }
      continue;
    }
    if (line.trim() === "```") {
      blocks.push({
        code: open.code.join("\n"),
        origin: origin(open.line),
        ...(open.coverage === undefined ? {} : { coverage: open.coverage }),
      });
      open = undefined;
      continue;
    }
    open.code.push(line);
  }
  if (open !== undefined) throw new Error("an example block was never closed");
  return blocks;
}

/**
 * Separate an example's imports from its body, pointing them at this tree.
 *
 * Shared by every executor — README blocks and TSDoc symbol examples alike —
 * because both make the same bargain: a reader's `"libtmux"` is this working
 * tree, so a block runs against the source rather than against whatever
 * release happens to be installed. `taken` carries import specifiers seen
 * across earlier blocks in the same generated module, so two examples naming
 * the same import do not collide as a duplicate declaration.
 */
export function splitForExecution(
  code: string,
  taken: Map<string, string>,
): { body: string; imports: string } {
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of code.split("\n")) {
    if (!/^import\s/u.test(line)) {
      body.push(line);
      continue;
    }
    const rewritten = sourceImport(line);
    const named = /^import \{([^}]*)\} from (.*)$/u.exec(rewritten);
    if (named === null) {
      imports.push(rewritten);
      continue;
    }
    const from = named[2] ?? "";
    const kept = (named[1] ?? "")
      .split(",")
      .map((specifier) => specifier.trim())
      .filter((specifier) => specifier !== "" && taken.get(specifier) !== from);
    for (const specifier of kept) taken.set(specifier, from);
    if (kept.length > 0) imports.push(`import { ${kept.join(", ")} } from ${from}`);
  }
  return { body: body.join("\n"), imports: imports.join("\n") };
}

/** Names the preamble already brings in, which a block may not import again. */
const PROVIDED = new Set(["Server", "Session"]);

/**
 * Separate a block's imports from its body, dropping the ones already in scope.
 *
 * `taken` carries the names emitted so far, across every block: the generated
 * module holds one copy of each import above bodies that are separate
 * functions, so two blocks showing a reader the same import would otherwise
 * collide as a duplicate identifier — a complaint about the harness rather
 * than about either example.
 */
function split(
  code: string,
  taken: Map<string, string>,
): { readonly body: string; readonly imports: string } {
  const imports: string[] = [];
  const body: string[] = [];
  for (const line of code.split("\n")) {
    if (/^import\s/u.test(line)) {
      const rewritten = sourceImport(line);
      // One line per import. A wrapped one leaves its specifiers in the body,
      // and the errors that produces name the prose around the block rather
      // than the import that caused them.
      if (rewritten.includes("{") && !rewritten.includes("}")) {
        throw new Error(`an example import must fit on one line: ${line}`);
      }
      const named = /^import \{([^}]*)\} from (.*)$/u.exec(rewritten);
      if (named === null) {
        imports.push(rewritten);
        continue;
      }
      const from = named[2] ?? "";
      const kept = (named[1] ?? "")
        .split(",")
        .map((specifier) => specifier.trim())
        .filter((specifier) => specifier !== "" && !PROVIDED.has(specifier))
        // Kept when the same name arrives from somewhere else, so the
        // collision is reported rather than resolved to whichever came first.
        .filter((specifier) => taken.get(specifier) !== from);
      for (const specifier of kept) taken.set(specifier, from);
      if (kept.length > 0) imports.push(`import { ${kept.join(", ")} } from ${from}`);
      continue;
    }
    body.push(line);
  }
  return { body: body.join("\n"), imports: imports.join("\n") };
}

/**
 * Typecheck every example, reporting failures against the file a reader edits.
 *
 * Each becomes the body of its own function, so a `const` in one cannot satisfy
 * a reference in another and every example has to stand up alone the way a
 * reader meets it.
 */
export async function typecheckExamples(
  examples: readonly Example[],
  label: string,
  standalone = false,
): Promise<void> {
  const imports: string[] = [];
  const bodies: string[] = [];
  const taken = new Map<string, string>();
  for (const [index, example] of (standalone ? [] : examples).entries()) {
    const { body, imports: exampleImports } = split(example.code, taken);
    if (exampleImports !== "") imports.push(exampleImports);
    bodies.push(
      `// ${example.origin}\nexport async function example${String(index)}(): Promise<void> {\n${body}\n}\n`,
    );
  }

  const generated = `${PREAMBLE}\n${imports.join("\n")}\n\n${bodies.join("\n")}`;
  // Generated inside the repository so `../../src` resolves and the examples
  // are judged against this working tree rather than a published release.
  const directory = join(packageRoot, "node_modules", `.examples-${label}`);
  await mkdir(directory, { recursive: true });
  const modulePath = join(directory, "examples.ts");
  try {
    const files = standalone
      ? examples.map((_, index) => join(directory, `example-${String(index)}.ts`))
      : [modulePath];
    if (standalone) {
      await Promise.all(
        examples.map(async (example, index) => writeFile(files[index]!, example.code)),
      );
    } else {
      await writeFile(modulePath, generated);
    }
    await writeFile(
      join(directory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          // A reader's project is not this one, so an example is judged under
          // the settings the docs tell them to use rather than the
          // repository's, with the globals their runtime provides in scope.
          lib: ["ESNext", "ESNext.Disposable", "DOM"],
          module: "esnext",
          moduleResolution: "bundler",
          noEmit: true,
          skipLibCheck: true,
          strict: true,
          target: "esnext",
          types: ["bun"],
          ...(standalone ? { paths: packageSourcePaths } : {}),
        },
        files,
      }),
    );

    const result = Bun.spawnSync(
      [typeScriptExecutable, "-p", join(directory, "tsconfig.json"), "--pretty", "false"],
      { cwd: packageRoot, stderr: "pipe", stdout: "pipe" },
    );
    const output = `${result.stdout.toString()}${result.stderr.toString()}`.trim();
    if (result.exitCode !== 0 || output !== "") {
      // Map a generated line back to the line a reader would edit.
      const located = standalone
        ? output.replaceAll(
            /example-(\d+)\.ts/gu,
            (whole, rawIndex: string) => examples[Number(rawIndex)]?.origin ?? whole,
          )
        : output;
      const mapped = located.replaceAll(
        /examples\.ts\((\d+),(\d+)\)/gu,
        (whole, rawLine: string) => {
          const target = Number.parseInt(rawLine, 10);
          const preceding = generated
            .split("\n")
            .slice(0, target)
            .reverse()
            .find((line) => line.startsWith("// ") && line.includes(":"));
          return preceding === undefined ? whole : `${preceding.slice(3)} (via ${whole})`;
        },
      );
      process.stderr.write(`${label} examples do not typecheck:\n${mapped}\n`);
      process.exit(1);
    }
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}
