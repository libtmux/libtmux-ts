# Qualify a session expiry timer

On a private server, tmux can expire an armed session after its owner dies or
pauses. A caller can still die after creating a session and before arming it,
so guaranteed cleanup needs an acquisition protocol that closes that gap.

```console
$ bun packages/libtmux/docs/research/session-lease.mts
```

The probe uses Linux process signals and a private socket. It needs the
repository's locked dependencies and tmux on `PATH`. In a project with
`libtmux` installed, the copied program also runs on Node.js 22.18 or newer.

## Conditions for the timer

- Use one endpoint and give each daemon generation its own random token.
  Bind the receipt to the daemon's PID, start time, generation token and
  the session ID returned by a successful create. A duplicate session name
  confers no ownership or cleanup authority.
- Test the receipt and its current lease token inside tmux's command
  queue. Arm the next timer and write its token through the same guarded
  invocation. A renewal must supply the previous token. Splitting the
  commands allows the timer to fire before the next token is written.
- Read the fence at expiry. An older timer leaves a renewed session alone.
  Removing the current token preserves the session. The same fence permits
  an explicit release to destroy the session before the deadline.
- A caller that loses the response has an unknown result. The timer may
  already be armed and the session may expire. An unconfirmed create grants
  no authority to clean up by name.

## Boundaries from the probe

Two processes can race a create for the same name. tmux grants one create and
refuses the other. The winning process can die between the confirmed create
and the first arm. A process paused after arming still loses its lease on time
while tmux runs. Pausing tmux itself delays processing until it resumes.

A replacement daemon can reuse the session ID. The old timer dies with the
old daemon. A stale caller's release and renewal are refused by the new
daemon's generation fence, even when the probe deliberately matches the PID,
start time and session token.

An external client able to write the reserved options can disarm a lease.
The probe changes the session token and sees the old timer leave the session
alive. Reserve the two option names among cooperating clients on a server
you control.

The evidence supports a research-only expiry contract for confirmed, armed
sessions on a private Linux server. Whole-machine suspension, changes to the
host clock, non-Linux signals and hostile option writers remain outside the
tested contract. The existing [program lease](../../src/_internal/operations/program_lease.ts)
has a separate acquisition and cleanup path for programs.
