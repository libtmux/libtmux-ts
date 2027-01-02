import { TmuxTransportError } from "libtmux";
import type {
  DeliveryStatus,
  Pane,
  Program,
  ProgramResult,
  Server,
} from "libtmux";

/**
 * Run a program and keep only what it printed.
 *
 * `argv` reaches the program unexpanded. A run that times out returns with
 * `timedOut` set: the program is ended and what it printed so far comes back.
 */
export async function listFiles(
  server: Server,
  directory: string,
): Promise<readonly string[]> {
  const result = await server.run(["ls", "-1A", directory], {
    timeoutMs: 10_000,
  });
  if (result.timedOut) throw new Error(`ls ${directory} did not finish`);
  if (!result.success)
    throw new Error(`ls exited ${String(result.exitCode)}: ${result.output}`);
  return result.output === "" ? [] : result.output.split("\n");
}

/**
 * Drive a full-screen program with keys, then wait for it to quit.
 *
 * `spawn` returns once vim has started, which may be before it has set up its
 * terminal, and a program can discard what was typed before then; vim sets it
 * up before it draws, so the keys wait for its first screen. `await using`
 * removes its pane however the function leaves.
 */
export async function prependLine(
  server: Server,
  file: string,
  line: string,
): Promise<number | null> {
  await using vim = await server.spawn([
    "vim",
    "-Nu",
    "NONE",
    "-i",
    "NONE",
    "-n",
    file,
  ]);
  await vim.pane.waitForText(/\S/u, { timeoutMs: 10_000 });
  await vim.pane.sendKeys(`ggO${line}`, { enter: false });
  await vim.pane.sendKeys("Escape", { enter: false });
  await vim.pane.sendKeys(":wq");
  const { exitCode } = await vim.wait({ timeoutMs: 10_000 });
  return exitCode;
}

/**
 * Follow a program's output as it is written, its last write included.
 *
 * The stream ends when the program exits and its last write has arrived. Its
 * text is the terminal's: `\r\n` line ends, escape sequences left in. The copy
 * stops at a mebibyte, and the stream then throws after what it kept.
 */
export async function followOutput(
  server: Server,
  argv: readonly string[],
  onChunk: (chunk: string) => void,
): Promise<number | null> {
  await using program = await server.spawn(argv, {
    maxStreamBytes: 1_048_576,
    stream: true,
  });
  for await (const chunk of program.stream()) onChunk(chunk);
  return (await program.wait()).exitCode;
}

/**
 * Read what a spawned program printed, once it has ended.
 *
 * Check both ends of the capture before returning its text. The pane
 * stays available until `await using` removes it.
 */
export async function readAfterExit(
  server: Server,
  argv: readonly string[],
): Promise<string> {
  await using program = await server.spawn(argv);
  await program.wait({ timeoutMs: 10_000 });
  const screen = await program.output();
  if (screen.lostStart || screen.lostEnd) {
    throw new Error("The program's screen may be incomplete");
  }
  return screen.text;
}

/**
 * Give a program a stdin.
 *
 * The input is written to a private file the program reads, so it passes
 * through no shell quoting, and the terminal stays the program's output.
 */
export async function sortLines(
  server: Server,
  input: string,
): Promise<readonly string[]> {
  const result = await server.run(["sort"], { input });
  if (!result.success)
    throw new Error(`sort exited ${String(result.exitCode)}: ${result.output}`);
  return result.output === "" ? [] : result.output.split("\n");
}

/**
 * Run a program whose stdout is data, and keep what it says on stderr apart.
 *
 * stderr goes to a private file rather than the terminal, so `output` holds
 * stdout alone, ready to parse. `output` is the terminal's rendering, with
 * wrapped lines joined, so JSON that fits the scrollback reads back whole.
 */
export async function readJson(
  server: Server,
  argv: readonly string[],
): Promise<unknown> {
  const result = await server.run(argv, { separateStderr: true });
  if (!result.success)
    throw new Error(`exit ${String(result.exitCode)}: ${result.stderr ?? ""}`);
  return JSON.parse(result.output);
}

/**
 * Run a program and report how far it got if `signal` aborts.
 *
 * The abort ends the program and removes its pane. `delivery` is `not_started`
 * when nothing ran and `written` when the program had started, so its work may
 * be half done.
 */
export async function runUnlessCancelled(
  server: Server,
  argv: readonly string[],
  signal: AbortSignal,
): Promise<ProgramResult | { readonly cancelled: DeliveryStatus }> {
  const outcome = await server.run(argv, { signal }).catch((error: unknown) => {
    if (!(error instanceof TmuxTransportError) || error.kind !== "cancelled")
      throw error;
    return { cancelled: error.delivery };
  });
  return outcome;
}

/**
 * Run a program beside a person's pane and leave its output there for them.
 *
 * The split leaves focus where it was, and `keep` leaves the pane once the
 * program has ended, for the person to read and close.
 */
export async function runBeside(
  server: Server,
  pane: Pane,
  argv: readonly string[],
): Promise<boolean> {
  const result = await server.run(argv, {
    from: pane,
    keep: true,
    placement: "split",
  });
  return result.success;
}

/**
 * Start a leased service and wait for its ready line.
 *
 * This process renews a lease on it. Should it exit or die without killing
 * the service, tmux ends it and removes its pane within ten seconds. The copy
 * the stream reads stops at a mebibyte, while the service runs on.
 */
export async function startService(
  server: Server,
  argv: readonly string[],
  ready: string,
): Promise<Program> {
  const service = await server.spawn(argv, {
    maxStreamBytes: 1_048_576,
    orphanAfterMs: 10_000,
    stream: true,
  });
  try {
    // Only the tail is kept: enough for `ready` to straddle two chunks.
    let tail = "";
    for await (const chunk of service.stream()) {
      tail = (tail + chunk).slice(-(ready.length + chunk.length));
      if (tail.includes(ready)) return service;
    }
  } catch (error) {
    // Keep the stream error if stopping fails. The lease ends the service.
    await service.kill().catch(() => undefined);
    throw error;
  }
  await service.kill();
  throw new Error(`${argv.join(" ")} exited before printing ${ready}`);
}

/**
 * Check the shared capability IDs before running a non-instant program.
 *
 * Returns `null` when the connected tmux server lacks `program-owned`,
 * `program-argv` or `pane-exit-event`.
 */
export async function runIfSupported(
  server: Server,
  argv: readonly string[],
): Promise<ProgramResult | null> {
  const { features } = await server.capabilities();
  if (
    !features["program-owned"].supported ||
    !features["program-argv"].supported ||
    !features["pane-exit-event"].supported
  ) {
    return null;
  }
  const result = await server.run(argv, { timeoutMs: 10_000 });
  if (result.lostStart || result.lostEnd) {
    throw new Error("The program output may be incomplete");
  }
  return result;
}
