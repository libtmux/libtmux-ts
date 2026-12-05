import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Server, TmuxCommandError, TmuxTransportError, type DaemonIdentity } from "libtmux";

const generationKey = "@ltx-qualify-generation";
const leaseKey = "@ltx-qualify-session";
const run = promisify(execFile);
const entry = fileURLToPath(import.meta.url);
const freshToken = () => randomUUID().replaceAll("-", "");

interface Receipt {
  readonly daemon: DaemonIdentity;
  readonly generation: string;
  readonly id: string;
  readonly token: string;
}

function privateServer(directory: string): Server {
  assert.match(basename(directory), /^ltx-lease-[a-zA-Z0-9]+$/u);
  return new Server({
    configFile: "/dev/null",
    environment: { ...process.env, SHELL: "/bin/sh" },
    socketPath: join(directory, "s"),
    timeoutMs: 2000,
  });
}

function matches(receipt: Receipt, token = receipt.token, deferred = false): string {
  const hash = deferred ? "##" : "#";
  const format = (field: string) => `${hash}{${field}}`;
  const equals = (field: string, value: string) => format(`==:${format(field)},${value}`);
  return [
    equals("pid", receipt.daemon.pid),
    equals("start_time", receipt.daemon.startTime),
    equals("session_id", receipt.id),
    equals(generationKey, receipt.generation),
    equals(leaseKey, token),
  ].reduce((left, right) => format(`&&:${left},${right}`));
}

function timer(receipt: Receipt, seconds: number): string[] {
  return [
    "-b",
    "-d",
    String(seconds),
    "-C",
    `if-shell -F -t '${receipt.id}' "${matches(receipt, receipt.token, true)}" "kill-session -t '${receipt.id}'"`,
  ];
}

async function arm(
  server: Server,
  receipt: Receipt,
  seconds: number,
  { previous = "", wait = false } = {},
): Promise<void> {
  const quote = (argument: string) => `'${argument.replaceAll("'", "'\\''")}'`;
  const commands = [
    ["run-shell", ...timer(receipt, seconds)],
    ["set-option", "-t", receipt.id, leaseKey, receipt.token],
    ["display-message", "-p", "armed"],
    ...(wait ? [["wait-for", "ltx-lease-withheld-ack"]] : []),
  ]
    .map((command) => command.map(quote).join(" "))
    .join(" ; ");
  const reply = await server.cmd(
    "if-shell",
    ["-F", "-t", receipt.id, matches(receipt, previous), commands],
    wait ? { timeoutMs: 250 } : undefined,
  );
  assert.deepEqual(reply, ["armed"], "lease was refused");
}

async function action(server: Server, receipt: Receipt, command: string): Promise<void> {
  await server.cmd("if-shell", ["-F", "-t", receipt.id, matches(receipt), command]);
}

async function acquire(server: Server, generation: string, name: string): Promise<Receipt> {
  const session = await server.newSession({ name });
  return { daemon: await server.daemonIdentity(), generation, id: session.id, token: freshToken() };
}

async function present(server: Server, id: string): Promise<boolean> {
  return (await server.snapshot()).sessions.filter(({ id: current }) => id === current).length > 0;
}

async function waitFor(check: () => Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    // eslint-disable-next-line no-await-in-loop -- Check the same fixture until it changes.
    if (await check()) return;
    // eslint-disable-next-line no-await-in-loop -- Bound polling of the fixture.
    await delay(25);
  }
  assert.fail(label);
}

function expires(server: Server, id: string): Promise<void> {
  return waitFor(async () => !(await present(server, id)), `session ${id} survived expiry`);
}

async function stop(server: Server): Promise<void> {
  await server.kill();
  await waitFor(async () => {
    try {
      return !(await server.isAlive());
    } catch (error) {
      if (
        error instanceof TmuxTransportError &&
        error.message.includes("server exited unexpectedly")
      )
        return false;
      throw error;
    }
  }, "the old daemon did not stop");
}

async function worker(role: string, directory: string, name: string): Promise<void> {
  const server = privateServer(directory);
  const generation = await readFile(join(directory, "generation"), "utf8");
  assert.match(generation, /^[0-9a-f]{32}$/u);
  assert.deepEqual(await server.cmd("show-options", ["-sv", generationKey]), [generation]);
  try {
    const receipt = await acquire(server, generation, name);
    if (role !== "allocate") await arm(server, receipt, 0.8);
    console.log(JSON.stringify(receipt));
    if (role !== "race") await delay(10_000);
  } catch (error) {
    if (
      role !== "race" ||
      !(error instanceof TmuxCommandError) ||
      !/duplicate session/u.test(error.message)
    )
      throw error;
    console.log("duplicate");
  }
}

async function interruptOwner(
  directory: string,
  name: string,
  role: "owner" | "allocate",
  signal: "SIGKILL" | "SIGSTOP",
  observe: (receipt: Receipt) => Promise<void>,
): Promise<void> {
  const child = spawn(process.execPath, [entry, role, directory, name], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 6000,
  });
  const completed = once(child, "exit");
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      completed.then(() => assert.fail("owner exited before publishing its receipt")),
    ]);
    assert.ok(child.kill(signal));
    await observe(JSON.parse(String(line)) as Receipt);
  } finally {
    child.kill("SIGKILL");
    await completed;
    lines.close();
  }
}

async function qualify(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "ltx-lease-"));
  let server = privateServer(directory);
  const generation = freshToken();
  try {
    const borrowed = await server.newSession({ name: "borrowed" });
    await server.setOption(generationKey, generation);
    await writeFile(join(directory, "generation"), generation, { mode: 0o600 });
    await assert.rejects(() => acquire(server, generation, "borrowed"), /duplicate session/u);
    assert.equal((await borrowed.showOptions()).has(leaseKey), false);

    const lease = await acquire(server, generation, "renew");
    await arm(server, lease, 0.2);
    await arm(server, { ...lease, token: freshToken() }, 1.0, { previous: lease.token });
    await assert.rejects(
      () => arm(server, { ...lease, token: freshToken() }, 1.0, { previous: lease.token }),
      /lease was refused/u,
    );
    await delay(520);
    assert.ok(await present(server, lease.id));
    await expires(server, lease.id);
    console.log("stale timer preserved a renewal and the new timer expired it");

    const preserve = await acquire(server, generation, "preserve");
    await arm(server, preserve, 0.2);
    await action(server, preserve, `set-option -u -t '${preserve.id}' '${leaseKey}'`);
    await delay(450);
    assert.ok(await present(server, preserve.id));
    console.log("preserve disarmed expiry");

    const release = await acquire(server, generation, "release");
    await arm(server, release, 2);
    await action(server, release, `kill-session -t '${release.id}'`);
    assert.equal(await present(server, release.id), false);
    console.log("release removed the matching owned session");

    const split = await acquire(server, generation, "split-commands");
    await server.cmd("run-shell", timer(split, 0.15));
    await delay(350);
    await server.cmd("set-option", ["-t", split.id, leaseKey, split.token]);
    await delay(200);
    assert.ok(await present(server, split.id));
    console.log("separate arm and stamp stranded a session after a delayed stamp");

    const competing = await Promise.all(
      [1, 2].map(() =>
        run(process.execPath, [entry, "race", directory, "same-name"], { timeout: 4000 }),
      ),
    );
    const replies = competing.map(({ stdout }) => stdout.trim());
    assert.equal(replies.filter((reply) => reply === "duplicate").length, 1);
    const winner = JSON.parse(replies.find((reply) => reply !== "duplicate")!) as Receipt;
    await expires(server, winner.id);
    console.log("one process created the session and the duplicate writer was refused");

    await interruptOwner(directory, "killed", "owner", "SIGKILL", ({ id }) => expires(server, id));
    await interruptOwner(directory, "paused", "owner", "SIGSTOP", ({ id }) => expires(server, id));
    console.log("tmux expired leases after owner death and owner suspension");

    await interruptOwner(directory, "unarmed", "allocate", "SIGKILL", async ({ id }) => {
      await delay(900);
      assert.ok(await present(server, id));
    });
    console.log("a creator that died before arming left an unarmed session");

    const unacknowledged = await acquire(server, generation, "lost-ack");
    await assert.rejects(() => arm(server, unacknowledged, 0.75, { wait: true }), /timed out/u);
    await expires(server, unacknowledged.id);
    console.log("tmux expired an armed session after the client's acknowledgement timed out");

    const changed = await acquire(server, generation, "changed-option");
    await arm(server, changed, 0.25);
    await server.cmd("set-option", ["-t", changed.id, leaseKey, freshToken()]);
    await delay(500);
    assert.ok(await present(server, changed.id));
    assert.ok(await present(server, borrowed.id));
    console.log("a foreign option write and a borrowed session survived");

    const sleeping = await acquire(server, generation, "suspended-daemon");
    await arm(server, sleeping, 0.25);
    const daemonPid = Number(sleeping.daemon.pid);
    process.kill(daemonPid, "SIGSTOP");
    try {
      await delay(500);
    } finally {
      process.kill(daemonPid, "SIGCONT");
    }
    await expires(server, sleeping.id);
    console.log("the suspended daemon processed expiry after resuming");

    await stop(server);
    server = privateServer(directory);
    const oldGeneration = freshToken();
    await server.newSession({ name: "old-keeper" });
    await server.setOption(generationKey, oldGeneration);
    const old = await acquire(server, oldGeneration, "old");
    await arm(server, old, 1);
    await stop(server);
    server = privateServer(directory);
    await server.newSession({ name: "new-keeper" });
    const replacement = await server.newSession({ name: "borrowed" });
    const replacementDaemon = await server.daemonIdentity();
    assert.equal(replacement.id, old.id);
    assert.notDeepEqual(replacementDaemon, old.daemon);
    await server.setOption(generationKey, freshToken());
    await replacement.setOption(leaseKey, old.token);
    // Simulate a reused numeric daemon identity while retaining the old generation.
    const stale = { ...old, daemon: replacementDaemon };
    await action(server, stale, `kill-session -t '${stale.id}'`);
    assert.ok(await present(server, replacement.id), "a stale release killed the replacement");
    await assert.rejects(
      () => arm(server, { ...stale, token: freshToken() }, 0.25, { previous: stale.token }),
      /lease was refused/u,
    );
    await delay(1100);
    assert.ok(await present(server, replacement.id));
    assert.equal((await replacement.showOptions()).get(leaseKey), old.token);
    console.log("the generation fenced a replacement with matching numeric identity and token");
  } finally {
    try {
      if (await server.isAlive()) await server.kill();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

const [role, directory, name] = process.argv.slice(2);
if (role === undefined) await qualify();
else {
  assert.ok(directory && name);
  assert.ok(role === "owner" || role === "race" || role === "allocate");
  await worker(role, directory, name);
}
