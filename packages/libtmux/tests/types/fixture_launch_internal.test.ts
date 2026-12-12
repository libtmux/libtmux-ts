import {
  beginFixtureLaunch,
  promoteFixtureLaunch,
  rollbackFixtureLaunchNotStarted,
  type FixtureRecord,
  type LaunchAttemptCapability,
  type LaunchGeneration,
  type ReservationCapability,
  type SocketIdentity,
  type ControllerIdentity,
  type DaemonIdentity,
  type ProcessIdentity,
  type TestServerOptions,
  type TestServerRequestSnapshot,
} from "../../src/_internal/test/testkit.js";

declare const capability: ReservationCapability;
declare const attempt: LaunchAttemptCapability;
declare const controller: ControllerIdentity;
declare const daemon: DaemonIdentity;
declare const generation: LaunchGeneration;
declare const owner: ProcessIdentity;
declare const socketIdentity: SocketIdentity;
declare const launchingRecord: Extract<FixtureRecord, { readonly phase: "launching" }>;
declare const requestSnapshot: TestServerRequestSnapshot;

const base = {
  controller,
  logicalSocketName: "t-test-00000000-000",
  owner,
  protocol: "libtmux-test-fixture-v3" as const,
  runId: "00000000-0000-4000-8000-000000000000",
  socketPath: "/tmp/run/t-test-00000000-000/s",
};
const bootstrapArgv = ["/usr/bin/tmux", "-f", "/dev/null"] as const;

const _options = {
  launchExecutable: "/tmp/tmux-launch-wrapper",
  requestObserver: (_request: TestServerRequestSnapshot) => undefined,
  runRoot: "/tmp/run",
  tmuxExecutable: "/usr/bin/tmux",
} satisfies TestServerOptions;

declare function acceptRecord(record: FixtureRecord): void;

acceptRecord({ ...base, phase: "reserved" });
acceptRecord({ ...base, bootstrapArgv, generation, phase: "launching" });
acceptRecord({
  ...base,
  bootstrapArgv,
  daemon,
  generation,
  phase: "running",
  socketIdentity,
});

// @ts-expect-error reserved records cannot carry launch generation authority.
acceptRecord({ ...base, generation, phase: "reserved" });

// @ts-expect-error reserved records cannot carry bootstrap argv authority.
acceptRecord({ ...base, bootstrapArgv, phase: "reserved" });

// @ts-expect-error reserved records cannot carry socket unlink authority.
acceptRecord({ ...base, phase: "reserved", socketIdentity });

// @ts-expect-error reserved records cannot carry daemon authority.
acceptRecord({ ...base, daemon, phase: "reserved" });

// @ts-expect-error launching records require the immutable generation.
acceptRecord({ ...base, bootstrapArgv, phase: "launching" });

// @ts-expect-error launching records require the immutable bootstrap argv.
acceptRecord({ ...base, generation, phase: "launching" });

// @ts-expect-error launching records cannot carry daemon authority.
acceptRecord({ ...base, bootstrapArgv, daemon, generation, phase: "launching" });

acceptRecord({
  ...base,
  bootstrapArgv,
  generation,
  phase: "launching",
  // @ts-expect-error launching records cannot carry socket unlink authority.
  socketIdentity,
});

// @ts-expect-error running records require daemon identity.
acceptRecord({ ...base, bootstrapArgv, generation, phase: "running", socketIdentity });

// @ts-expect-error running records require socket identity.
acceptRecord({ ...base, bootstrapArgv, daemon, generation, phase: "running" });

// @ts-expect-error running records require the immutable launch generation.
acceptRecord({ ...base, bootstrapArgv, daemon, phase: "running", socketIdentity });

// @ts-expect-error running records require the immutable bootstrap argv.
acceptRecord({ ...base, daemon, generation, phase: "running", socketIdentity });

void beginFixtureLaunch(capability, { bootstrapArgv, generation });
void rollbackFixtureLaunchNotStarted(attempt);
void promoteFixtureLaunch(attempt, daemon.pid);

// @ts-expect-error launch generations are immutable after entry snapshot.
launchingRecord.generation.value = "22222222-2222-4222-8222-222222222222";

// @ts-expect-error complete bootstrap argv is immutable after entry snapshot.
launchingRecord.bootstrapArgv.push("changed");

// @ts-expect-error observed request argv is an immutable execution snapshot.
requestSnapshot.args.push("changed");

// @ts-expect-error observed request environment is immutable after entry snapshot.
requestSnapshot.environment.PATH = "changed";

const forgedReservation = {
  recordPath: "/tmp/run/t-test-00000000-000/fixture.json",
  reservationPath: "/tmp/run/t-test-00000000-000",
  runId: "00000000-0000-4000-8000-000000000000",
  runRoot: "/tmp/run",
};

// @ts-expect-error a structurally complete reservation is not an opaque capability.
void beginFixtureLaunch(forgedReservation, { bootstrapArgv, generation });

const forgedAttempt = {
  attemptId: "33333333-3333-4333-8333-333333333333",
  recordPath: forgedReservation.recordPath,
  reservationPath: forgedReservation.reservationPath,
  runId: forgedReservation.runId,
  runRoot: forgedReservation.runRoot,
};

// @ts-expect-error a structurally complete launch attempt is not an opaque capability.
void rollbackFixtureLaunchNotStarted(forgedAttempt);

// @ts-expect-error launch transitions obtain controller authority from the reservation.
void beginFixtureLaunch(capability, { bootstrapArgv, controller, generation });

// @ts-expect-error launch transitions do not accept an executable override.
void beginFixtureLaunch(capability, { bootstrapArgv, generation, tmuxExecutable: "tmux" });

// @ts-expect-error fixture v3 records do not persist the legacy executable field.
acceptRecord({ ...base, phase: "reserved", tmuxExecutable: "tmux" });

// @ts-expect-error rollback requires the exact opaque launch-attempt capability.
void rollbackFixtureLaunchNotStarted(capability);

// @ts-expect-error promotion requires the exact opaque launch-attempt capability.
void promoteFixtureLaunch(capability, daemon.pid);

// @ts-expect-error promotion cannot replace the launch attempt's generation snapshot.
void promoteFixtureLaunch(attempt, daemon.pid, { generation });
