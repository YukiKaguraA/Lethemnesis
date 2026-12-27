# 0005 — DSH effective working directory and multi-directory binding

Follow-up decision to [0004](0004-dsh-workspace-binding.md), after native B0
reproduction on DSH 0.3.0-rc.5 and 0.4.0-rc.1 at the same Lethemnesis commit.
It changes how the Host derives workspace evidence; it does not relax 0004's
fixed-binding, alias, identity or startup rules.

## Context

ADR 0004 treated `exec.agent.session.header.cwd` as the actual session
directory. Native B0 showed that this is only the original/startup directory:
`ctx.workingDirectory.set(agent, B)` leaves `session.header.cwd` at A and records
`workspace-root/change`; the runtime prompt reports B. A fixed-A managed entry
allowed `brief` and `propose` from a main session whose header was A while its
live current directory was B. Both 0.3 and 0.4 reproduced this.

DSH 0.4 also has a per-session followed workspace environment. With
`workspaceRegistry` mounted, an environment can contain several directories and
the runtime context lists the others. B0 checked none of them: an environment
`[A1, B]` or `[A1, C]` (C unregistered) still allowed reads and writes through a
fixed-A entry. The default 0.4 headless composition has the environment projection
but no workspace registry, so this multi-directory state is absent there; the
registry service can also be absent at plugin apply time and appear later.

**B2 correction (turn boundary).** DSH's `dsh-session-environment` selects the
usable environment member list at the first step of a turn and reuses that same
list in later steps while re-inspecting its paths. B1 instead rebuilt its
environment snapshot at every `agent/pre-step`. Removing B from the registry
after turn 1 step 1 therefore made B1 allow step 2 while the Host still had B
listed; adding B likewise made B1 reject the same turn too early. B2 snapshots
environment membership only at the turn's `step === 1` pre-step, keeps it for
later steps of that turn, and rebuilds at the next turn's first step. Missing
first steps, stale turn snapshots, malformed turn/step metadata, and a changed
environment projection id fail closed. Current directory, host, path existence,
unique project mapping, registry changes and identity remain per-call checks.

`workingDirectory.get(session)` is not sufficient evidence by itself: it returns
the projection state or `defaultDirectory` (config, otherwise `process.cwd()`).
The projection state is the recorded value; a missing/null state means there is
no directory evidence, even if the fallback happens to equal the trusted A path.

## Decision

1. **Header is a constraint, not the live directory.** Every managed call still
   requires `session.header.cwd` (the original/startup directory) to map to the
   fixed project. It is never replaced by the current directory. A header B /
   live A session remains denied, including when startup preflight was bypassed.
2. **Read the live directory from recorded Host state.** The current directory
   is the `workingDirectory` Session projection value, read from
   `session.readonlyView().getState('workingDirectory')`. It must be a non-empty
   string and must agree with `ctx.workingDirectory.get(session)`. A missing,
   null or unreadable projection fails closed; `defaultDirectory`/`process.cwd()`
   is never used as authorization. A non-null `ctx.workingDirectory.host(session)`
   is an unverifiable execution host and also fails closed.
3. **All effective directories must map to the fixed project.** On every guarded
   call, after the existing identity check and before MCP, validate through the
   real-path registry:
   - the original header directory;
   - the live current directory;
   - every directory in the followed 0.4 environment, from the turn-start member
     list (see item 4).

   Each path must resolve uniquely to the fixed project (and to an explicitly
   expected project when supplied). A different project, unregistered/nonexistent
   directory, prefix-only match, ambiguous mapping or unavailable registry fails
   closed with `WORKSPACE_BINDING_MISMATCH`. The path set is not ordered and a
   directory is never accepted by "first match". `MAIN_SESSION_REQUIRED` remains
   first for non-main writes.
4. **Per-turn environment membership snapshot.** `dsh-session-environment` selects
   the turn's member list at `agent/pre-step` with `step === 1` and reuses it in
   later steps. The Host guard (registered after the base plugin's listener)
   snapshots the environment's resources only on that first step. Later
   `agent/pre-step` events of the same turn keep that snapshot; the next turn's
   `step === 1` rebuilds it. Removing B after the first step does not hide B for
   the current turn; adding B after it does not make B effective until the next
   turn. Turn and step must be positive safe integers; zero, negative,
   fractional, missing or non-finite values are not valid event metadata, and
   `step === 1` without a valid positive turn is not a first step. Missing first
   step, stale previous-turn snapshot, malformed turn/step, or a changed
   environment projection id fails closed rather than rebuilding from the live
   registry. Current directory, path existence, registry mapping and identity
   remain per-call checks (no whole-workspace cache). The
   environment id is read from the `environment` projection; if an id is recorded
   but `workspaceRegistry` or the environment record is unreadable, the call fails
   closed. DSH 0.3 has no `session-environment` projection and therefore no
   additional environment directories. The 0.4 default headless composition
   yields a null environment and no extra directories.
5. **Startup preflight remains an early check.** `preflight.mjs` accepts repeated
   `--additional-cwd` for effective directories known before launch, in addition
   to `--session-cwd`; it shares the same all-paths-to-fixed-project validation.
   It does not replace the call-time gate.

## Verification

- Host-guard tests cover header A/current B (all four guarded operations, direct
  and alias), header B/current A, A→B→A, missing projection with a fallback equal
  to A, unregistered/nested current paths, non-local host, non-main write
  precedence, same-project aliases/reorder, cross-project and unregistered
  environment paths, only-additional ambiguity, turn 1 step 1/step 2/next-turn
  removal and addition, missing first step, stale snapshot, rebuilt Agent,
  changed environment id, missing environment registry, and 0.3/absent
  environment. The external four-item turn-contract test is 4/4 on B2 (2/4 on
  B1).
- Native DSH 0.3/0.4 B1 reruns and DSH-04/05 evidence live in the local handoff
  receipt; they are not committed with their raw logs. The candidate is local
  only and not released.
- Not covered here: a live DSH native missing/unparseable current-directory
  scenario (the host recovers or rejects before the call) and a real remote
  execution-host composition; both are modeled at the guard boundary and fail
  closed.

## Consequences

A session that moves to B while retaining header A loses guarded reads and writes
until it returns to A and the recorded current is revalidated. A 0.4 multi-dir
session can use its fixed project only while every effective directory belongs
to that project; mixed-project or unregistered extra directories are refused. A
0.3/0.4 headless composition without a workspace registry remains single-directory.
Operators who mount a workspace registry must keep the environment records and
directories available; an unresolvable followed environment is a closed gate,
not an implicit single-directory session.
