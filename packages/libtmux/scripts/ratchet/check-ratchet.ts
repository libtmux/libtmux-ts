import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { judge, measure, tighten, type Baseline } from "./ratchet.js";

/**
 * Hold the library's counted debts to the ceilings in `baseline.json`.
 *
 *   bun scripts/ratchet/check-ratchet.ts           compare, and fail on any difference
 *   bun scripts/ratchet/check-ratchet.ts --write   record every count that fell
 *
 * `--baseline=<path>` reads and writes another file, which is how the tests
 * run the command without touching the recorded one.
 */

const flag = "--baseline=";
const baselinePath =
  process.argv.find((argument) => argument.startsWith(flag))?.slice(flag.length) ??
  fileURLToPath(new URL("baseline.json", import.meta.url));
const baseline = JSON.parse(await readFile(baselinePath, "utf8")) as Baseline;
const measured = await measure();

if (process.argv.includes("--write")) {
  await writeFile(baselinePath, `${JSON.stringify(tighten(baseline, measured), null, 2)}\n`);
  process.stdout.write("ratchet: ceilings lowered to the measured counts\n");
} else {
  const failures = judge(baseline, measured);
  for (const failure of failures) process.stderr.write(`ratchet: ${failure}\n`);
  if (failures.length > 0) process.exit(1);
  process.stdout.write(`ratchet: ${String(Object.keys(measured).length)} ceilings hold\n`);
}
