import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  enterSandbox,
  prepareRunRoot,
  reapOwnedRunRoot,
  sweepStaleRunRoots,
  runWithCleanup,
  makeTestDirectory,
} from "../../src/_internal/test/testkit.js";
import {
  readApiSurface,
  readRootApiSurface,
  requireRootExamples,
  requireSymbolExamples,
} from "../api_surface/api_surface.js";
import { packageRoot } from "../package_root.js";
import { bindingsFor, fencedBlocks, splitForExecution, type Example } from "./example_harness.js";
import { buildWorld, disposeWorld, readsTmuxEnvironment, type World } from "./readme_world.js";
import { sweepStrayTmux } from "./tmux_sweep.js";

const SOURCE_LABEL = "TSDoc symbol examples";

/**
 * Examples this shared world cannot run as written, and why. TSDoc has no
 * equivalent of README.md's `<!-- static: why -->` marker, so the reason is
 * recorded here instead.
 */
const EXCUSED = new Map<string, string>([
  // Keyed by symbol rather than by `file:line`. A line number moves with any
  // edit above it, and an excuse that stops matching its example either fails
  // the gate for nothing or excuses a different example than it names.
  [
    "Pane.waitForCommand",
    "needs a shell that marks each command's end with OSC 133, which the shared world's shell does not; examples/agent runs one",
  ],
  [
    "Pane.displayPopup",
    "blocks waiting for a keypress once a client is attached, unlike chooseTree and chooseBuffer's documented no-op",
  ],
  [
    "Pane.displayMenu",
    "blocks waiting for a keypress once a client is attached, unlike chooseTree and chooseBuffer's documented no-op",
  ],
]);

// A killed server or detached client can break the next example's handles.
const DESTRUCTIVE = /\b(?:kill|detach)\s*\(/u;

/** Generous, and short-lived: most examples finish in well under this. */
const DEADLINE_MS = 5_000;

/**
 * An example and the symbol it documents.
 *
 * The symbol is what an excuse is keyed on: a line number moves whenever
 * anything above it is edited, and an excuse that stops matching its example
 * either fails the gate for no reason or quietly excuses a different one.
 */
interface SymbolExample extends Example {
  readonly symbol?: string;
}

interface Outcome {
  readonly detail?: string;
  readonly origin: string;
  readonly state: "excused" | "failed" | "ran";
}

interface FingerprintHandle {
  readonly format: Readonly<Record<string, string | null>>;
}

interface FingerprintSnapshot {
  readonly clients: { toArray: () => readonly FingerprintHandle[] };
  readonly panes: { toArray: () => readonly FingerprintHandle[] };
  readonly sessions: { toArray: () => readonly FingerprintHandle[] };
  readonly windows: { toArray: () => readonly FingerprintHandle[] };
}

const FINGERPRINT_FIELDS = Object.freeze([
  {
    fields: ["client_name", "session_id", "window_id", "pane_id"],
    selection: "clients",
  },
  {
    fields: ["session_id", "window_id", "window_index", "pane_id", "pane_index"],
    selection: "panes",
  },
  {
    fields: ["session_id", "session_name"],
    selection: "sessions",
  },
  {
    fields: ["session_id", "window_id", "window_index", "window_name"],
    selection: "windows",
  },
] as const);

function snapshotRows(
  handles: readonly FingerprintHandle[],
  fields: readonly string[],
): readonly string[] {
  return handles
    .map((handle) => JSON.stringify(fields.map((field) => handle.format[field] ?? null)))
    .toSorted();
}

function worldFingerprint(snapshot: FingerprintSnapshot): string {
  return JSON.stringify(
    Object.fromEntries(
      FINGERPRINT_FIELDS.map(({ fields, selection }) => [
        selection,
        snapshotRows(snapshot[selection].toArray(), fields),
      ]),
    ),
  );
}

function generate(examples: readonly Example[]): string {
  // A TSDoc one-liner is a fragment: the compile-only gate declares `Server`
  // and `Session` in a preamble, so a generated module has to import them.
  const imports: string[] = ['import { Server, Session } from "../../src/index.js";'];
  const bodies: string[] = [];
  const taken = new Map<string, string>([
    ["Server", '"../../src/index.js"'],
    ["Session", '"../../src/index.js"'],
  ]);
  for (const [index, example] of examples.entries()) {
    const { body, imports: exampleImports } = splitForExecution(example.code, taken);
    if (exampleImports !== "") imports.push(exampleImports);
    const needed = bindingsFor(body);
    const bind = needed.length === 0 ? "" : `  const { ${needed.join(", ")} } = world;\n`;
    bodies.push(
      `// ${example.origin}\n` +
        `export async function example${String(index)}(world: Record<string, unknown>): Promise<void> {\n` +
        `  void world;\n${bind}${body}\n}\n`,
    );
  }
  return `${imports.join("\n")}\n\n${bodies.join("\n")}`;
}

const surface = await readApiSurface();
const members = requireSymbolExamples(
  surface.flatMap((entry) =>
    entry.members.map((member) => ({
      ...member,
      owner: entry.name,
    })),
  ),
);
const examples: SymbolExample[] = members.map((member) => ({
  code: member.example,
  origin: `${member.file}:${String(member.line)}`,
  symbol: `${member.owner}.${member.name}`,
}));
for (const entry of surface) {
  examples.push(...fencedBlocks(entry.prose, (line) => `${entry.file}:${String(line)}`));
}
const root = requireRootExamples(await readRootApiSurface());
examples.push(
  ...root.map((entry) => ({
    code: entry.example,
    origin: `${entry.file}:${String(entry.line)}`,
    symbol: entry.name,
  })),
);
if (examples.length === 0) throw new Error("no symbol examples were found to run");

// Cleanup is a finally, and SIGKILL skips it. A run killed that way left its
// tmux daemon behind under a name no later run revisits; this is where one
// still can. Once per suite process, before anything creates a root of its own.
await sweepStaleRunRoots();

// An example's `new Server()` follows an inherited TMUX before TMUX_TMPDIR; the sandbox
// clears it and gives the example a default socket of this run's own.
const sandbox = await enterSandbox();
const isolated = sandbox.root;

const directory = join(packageRoot, "node_modules", ".examples-symbol-runs");
await mkdir(directory, { recursive: true });
const modulePath = join(directory, "examples.ts");

const parent = await makeTestDirectory("ltx-symbols-");
const roots: string[] = [];
const scratch = join(parent, "blocks");
await mkdir(scratch, { recursive: true });

const outcomes: Outcome[] = [];
let leaks: readonly string[] = [];
let strayServers: readonly string[] = [];
let rebuildCount = 0;
let reuseCount = 0;
const started = performance.now();

try {
  await writeFile(modulePath, generate(examples));
  const module_ = (await import(modulePath)) as Record<
    string,
    ((world: Record<string, unknown>) => Promise<void>) | undefined
  >;

  // Reuse a private tmux server while its topology and process environment stay intact.
  let world: World | undefined;
  let expectedWorldFingerprint = "";
  let reusable = true;
  const rebuild = async (code: string): Promise<World> => {
    if (world !== undefined) await disposeWorld(world).catch(() => undefined);
    // A run root per world. Reaping a fixture walks the root it lives in, so a
    // shared root races the reap of the world before it.
    const worldRoot = join(parent, `run-${String(rebuildCount)}`);
    await prepareRunRoot(worldRoot);
    roots.push(worldRoot);
    const fresh = await buildWorld({
      code,
      sharedShell: true,
      index: rebuildCount,
      runRoot: worldRoot,
      scratch,
    });
    const server = fresh.bindings["server"] as { snapshot: () => Promise<unknown> };
    expectedWorldFingerprint = worldFingerprint((await server.snapshot()) as FingerprintSnapshot);
    rebuildCount += 1;
    return fresh;
  };

  /** Whether the fixture topology still matches the world each example starts with. */
  const worldIsIntact = async (candidate: World): Promise<boolean> => {
    const server = candidate.bindings["server"] as { snapshot: () => Promise<unknown> };
    let fresh: unknown;
    try {
      fresh = await server.snapshot();
    } catch {
      return false;
    }
    if (worldFingerprint(fresh as FingerprintSnapshot) !== expectedWorldFingerprint) {
      return false;
    }

    // The connection, too. `session.detach()` ends this world's control
    // connection without touching an id, so every id above still resolves while
    // the next example reading through `live` meets a connection that is gone.
    const live = candidate.bindings["live"] as { snapshot: () => Promise<unknown> } | undefined;
    if (live === undefined) return true;
    try {
      await live.snapshot();
    } catch {
      return false;
    }
    return true;
  };

  for (const [index, example] of examples.entries()) {
    const origin = example.origin;
    const excuse = example.symbol === undefined ? undefined : EXCUSED.get(example.symbol);
    if (excuse !== undefined) {
      outcomes.push({ detail: excuse, origin, state: "excused" });
      continue;
    }

    // An attached example changes TMUX and TMUX_PANE until its world is disposed.
    const needsOwnWorld = DESTRUCTIVE.test(example.code) || readsTmuxEnvironment(example.code);
    // eslint-disable-next-line no-await-in-loop -- check the previous example's fixture before sharing it.
    if (!needsOwnWorld && reusable && world !== undefined && (await worldIsIntact(world))) {
      reuseCount += 1;
    } else {
      // eslint-disable-next-line no-await-in-loop -- create the fixture before running this example.
      world = await rebuild(example.code);
    }
    reusable = !needsOwnWorld;

    const run = module_[`example${String(index)}`];
    if (run === undefined) {
      outcomes.push({
        detail: "no function was generated for this example",
        origin,
        state: "failed",
      });
      continue;
    }

    const { bindings } = world;
    const attempt = async (): Promise<Error | undefined> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          run(bindings).then(
            () => undefined,
            (error: unknown) => error as Error,
          ),
          new Promise<Error>((resolve) => {
            timer = setTimeout(
              () => resolve(new Error(`still running after ${String(DEADLINE_MS)}ms`)),
              DEADLINE_MS,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    // eslint-disable-next-line no-await-in-loop -- one example at a time against the one shared world.
    const outcome = await attempt();

    if (outcome === undefined) {
      outcomes.push({ origin, state: "ran" });
    } else {
      outcomes.push({
        detail: `${outcome.constructor.name}: ${outcome.message.split("\n")[0] ?? ""}`,
        origin,
        state: "failed",
      });
    }
  }

  if (world !== undefined) await disposeWorld(world);
} finally {
  await runWithCleanup(
    async () => {
      const reports = await Promise.all(roots.map(async (root) => reapOwnedRunRoot(root)));
      leaks = reports.flatMap((report) => report.leaks);
    },
    async () => {
      strayServers = await sweepStrayTmux(isolated);
      await rm(parent, { force: true, recursive: true });
      await rm(directory, { force: true, recursive: true });
      await sandbox.release();
    },
  );
}

const elapsedMs = performance.now() - started;
const ran = outcomes.filter((outcome) => outcome.state === "ran");
const failed = outcomes.filter((outcome) => outcome.state === "failed");
const excused = outcomes.filter((outcome) => outcome.state === "excused");

for (const outcome of failed) {
  process.stderr.write(`${outcome.origin} ${outcome.detail ?? ""}\n`);
}
if (leaks.length > 0) {
  process.stderr.write(`${leaks.join("\n")}\n`);
  process.stderr.write(`\n${SOURCE_LABEL} left tmux servers behind.\n`);
  process.exit(1);
}
if (strayServers.length > 0) {
  process.stderr.write(`${strayServers.join("\n")}\n`);
  process.stderr.write(
    `\n${SOURCE_LABEL} left tmux servers behind that this package's own fixtures do not track.\n`,
  );
  process.exit(1);
}
if (failed.length > 0) {
  process.stderr.write(
    `\n${SOURCE_LABEL} that do not run. Fix the example, or add it to EXCUSED with why.\n`,
  );
  process.exit(1);
}

process.stdout.write(
  `${SOURCE_LABEL}: ${String(ran.length)} executed, ${String(excused.length)} excused, ` +
    `${String(examples.length)} total in ${elapsedMs.toFixed(0)}ms ` +
    `(${(elapsedMs / examples.length).toFixed(1)}ms/example)\n` +
    `  world rebuilds: ${String(rebuildCount)}, world reuses: ${String(reuseCount)}\n`,
);
for (const outcome of excused) {
  process.stdout.write(`  excused ${outcome.origin}: ${outcome.detail ?? ""}\n`);
}
