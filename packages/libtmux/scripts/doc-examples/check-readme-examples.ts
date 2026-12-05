import { readGuideExamples, typecheckExamples } from "./example_harness.js";

/**
 * Typecheck every TypeScript block in the README against the package's own API.
 *
 * A README is the first thing anyone runs, and a snippet that does not compile
 * is worse than no snippet: it is a documented lie about the signature. Nothing
 * compiled these, and one of them had passed `setBuffer` its arguments in the
 * wrong order for as long as it had existed.
 */

const blocks = await readGuideExamples();

await typecheckExamples(blocks, "readme");

process.stdout.write(
  `Guide examples typecheck: ${String(blocks.length)} blocks, ${String(
    blocks.reduce((total, block) => total + block.code.split("\n").length, 0),
  )} lines\n`,
);
