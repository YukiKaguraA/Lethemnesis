# Lethemnesis DSH host guard

A DSH Host bundle that supplies the **trusted main-session qualification** required by
`working_plan` writes (D2 §2.2 / H01). It is deliberately not an MCP tool argument or an
MCP schema option: the model never sees or supplies it.

DSH gives every agent in a profile the same Host-global MCP server and adapter process.
Subagents inherit the parent preset, and `subagent_fork` also inherits it. Static
`actor_id` / `instance` / `producer` env therefore cannot prove a main session.

The guard is a Host plugin (`ctx.tools.guard`) that runs after policy/approval and
**before** tool dispatch. It derives the session from DSH's live
`exec.agent.session.header`:

- trusted main: a valid Session header (`id`, numeric `version`) **and a present
  `agent.id` equal to `header.id`**, no `origin`, no `parentSession`, not `isSeeded`,
  and effective delegation depth 0. A missing or mismatched Agent id is unknown.
  Desktop root sessions write `delegationDepth:0`; headless roots omit that optional
  field and DSH's own `delegationDepthOf` treats a valid root header as top-level.
  Runtime `agent.options.subagentDepth` can only deepen, never lower, the depth.
- everything else (subagent, side, rewind, missing header/id/version, runtime
  `subagentDepth` > 0, unknown caller) is not trusted main: any write tool such as
  `propose` is denied with `MAIN_SESSION_REQUIRED`. An absent header is never turned
  into depth 0.

For a managed entry (`server` configured), **every** guarded call checks all
effective workspace directories against the entry's trusted binding and the project
registry **before the MCP adapter is called**. `session.header.cwd` is the
original/startup directory and remains a required constraint, but it is **not** the
live current directory: DSH can change the current directory without rewriting the
session header. The current directory is read from the Host
`workingDirectory` Session projection (the recorded state) and must agree with
`workingDirectory.get(session)`. A missing projection is not replaced by
`defaultDirectory`/`process.cwd()`. A non-null `workingDirectory.host(session)`
(an execution host this Host cannot verify) fails closed. In DSH 0.4, when the
session follows a workspace environment, every directory in that environment is
also an effective directory. DSH's `session-environment` selects the turn's
member list at the first step of a turn and reuses it in later steps; the guard
snapshots that list only at the corresponding `agent/pre-step` (`step === 1`,
after the base plugin's update). Later steps of the same turn keep the turn
snapshot; the next turn's first step rebuilds it. A directory removed from the
registry after the first step remains effective for the current turn and is not
hidden; a directory added mid-turn is not effective until the next turn's first
step. Turn and step must be positive safe integers; zero, negative, fractional,
missing or non-finite values are invalid, and `step === 1` without a valid
positive turn is not a first step. Missing first step, stale previous-turn
snapshot, malformed turn/step, or a changed environment projection id fails
closed (no live-registry fallback).
`workspaceRegistry` is optional and may be unavailable at plugin apply time; it
is read at the turn's first pre-step. DSH 0.3 has no `session-environment`
projection, so it has no extra environment directories.

Every one of the header, current and effective-environment directories must map
through the real-path registry to exactly one project; all must equal the fixed
binding (and an explicitly supplied expected project when present). The fixed
binding comes from `LETHEMNESIS_WORKSPACE_DIR` and/or
`LETHEMNESIS_PROJECT_ID` in `server.env`; the registry is read at call time from
`<LETHEMNESIS_DATA_DIR>\registry.json`. Missing/relative/nonexistent cwd, missing or
corrupt registry, unregistered paths, prefix-only matches (for example a
subdirectory or sibling), ambiguous path mappings, an unresolvable environment,
or a non-local execution host all fail closed with `WORKSPACE_BINDING_MISMATCH`,
without calling MCP. `MAIN_SESSION_REQUIRED` still applies first to non-main
writes. Non-main sessions (including `subagent` and `subagent_fork`) can read only
when this workspace check passes; read still requires host-verifiable workspace
information.

Workspace binding rules:

- a fixed `LETHEMNESIS_WORKSPACE_DIR` must resolve through the trusted registry to
  one project, and its optional `LETHEMNESIS_PROJECT_ID` must agree with that
  project;
- an entry with only `LETHEMNESIS_PROJECT_ID` accepts a session directory only if the
  registry maps that exact path to that project;
- a project with several registered paths treats them as aliases of that same
  project (a registered alias is accepted; unregistered subdirectories and
  lookalike paths are not);
- the header, current and environment directories are each canonicalized with the
  host's real path and compared exactly against registered paths. A directory from
  another project, an unregistered path, a removed directory or an additional path
  claimed by two projects is not accepted. The MCP adapter process cwd (which may be
  the checkout) and `workingDirectory.get()`'s default fallback are never used as
  the user-session cwd.
- environment membership is cached only at the turn boundary; current directory,
  host, path existence, unique project mapping, registry changes and identity
  remain per-call checks.

When `server` is configured the plugin also registers the MCP entry with
`ctx.mcpManager.register(...)`. The registration belongs to this plugin's lifetime:
removing or disabling the guard removes the main-verified entry too, so a guard-less
main entry is not left running. The plugin's frozen env adds
`LETHEMNESIS_SESSION_ROLE=main` and `LETHEMNESIS_MAIN_SESSION_VERIFIED=1`, which the
MCP adapter only reads from startup env. The merged MCP entry also keeps its
`AGENT_BRIDGE_PARENT_CONTEXT=worker` write-denial precedence and strict boolean
parsing; this guard does not bypass those core gates.

## Install

Copy the checkout to a trusted local location (do not install from a shared repo path
you do not control), then install this directory as a DSH local bundle with
**Plugins → Add plugin** or the DSH `plugin_manager` `install_bundle` action.

The bundle's default patch is guard-only for the `mcp__lethemnesis__` prefix. For the
main-only managed entry, override the row config in the profile's
`cordis.patch.yml` with your local paths (the values below are placeholders):

```yaml
- id: lethemnesis-host-guard
  config:
    server:
      serverName: lethemnesis
      command: 'C:\Program Files\nodejs\node.exe'
      args:
        - '<lethemnesis-checkout>\mcp\stdio.ts'
      cwd: '<lethemnesis-checkout>'
      env:
        LETHEMNESIS_DATA_DIR: '<data dir, never inside the checkout>'
        LETHEMNESIS_ACTOR_ID: '<stable DSH actor id>'
        LETHEMNESIS_INSTANCE: '<runtime instance>'
        LETHEMNESIS_WORKSPACE_DIR: '<registered project workspace>'
```

The plugin forces `LETHEMNESIS_HOST=dsh`, `LETHEMNESIS_PRODUCER=agent_direct`,
`LETHEMNESIS_SESSION_ROLE=main`, and `LETHEMNESIS_MAIN_SESSION_VERIFIED=1`; do not add
those to a general shared MCP row. A non-empty `LETHEMNESIS_WORKSPACE_DIR` or
`LETHEMNESIS_PROJECT_ID` pin is required. Do not put credentials or private data in
this patch example or in public evidence.

### Startup preflight (before creating the session / sending the opening)

Run the preflight with the **actual user-session directory** explicitly; do not
omit `--session-cwd` or substitute this CLI's cwd:

```powershell
node '<lethemnesis-checkout>\integrations\dsh\host-guard\preflight.mjs' `
  --session-cwd '<actual session cwd>' `
  [--additional-cwd '<another effective session directory>']... `
  --data-dir '<data dir>' `
  --workspace-dir '<registered project workspace>' `
  --expected-project-id '<expected project id>'
```

`--additional-cwd` is repeatable for multi-directory environments known at startup.
The options default from `LETHEMNESIS_DATA_DIR`, `LETHEMNESIS_WORKSPACE_DIR` and
`LETHEMNESIS_PROJECT_ID` when not passed. Exit 0 means the actual cwd, fixed
binding and expected project agree through the registry; exit 1 means rejection
(the caller must not start the main-verified entry or send the opening). Exit 2
means usage error. This preflight is only half of the gate: the call-time check in
the Host guard above is the enforcement that also covers a bypassed launcher or a
changed session directory. A pure wrapper without the Host guard is not sufficient
for H01.

The guard prefix is derived from `server.serverName` (`mcp__<serverName>__`), so an
aliased server name is guarded automatically. The optional `toolPrefixes` list appends
extra prefixes when a site has more than one alias; only configure prefixes whose
entries are also under your control.

## Verification outline (H01)

Test with a fresh temp data directory and synthetic project only:

1. main session: `propose` a `working_plan` in the pinned project → `recorded`;
2. `subagent`, `subagent_fork`, and a child via an aliased `serverName` → write denied
   with `MAIN_SESSION_REQUIRED`, reads still work; no new record/review receipt;
3. an unverified entry without the host-forced fields → `unavailable` for
   `working_plan`; a `session_role=worker` / `is_background=1` contrast entry →
   `unavailable` for all writes whereas reads may still succeed;
4. target project registered at a different workspace than the entry pin → `unbound`;
5. from a registered B directory, with the entry fixed to A and target A (or B):
   `WORKSPACE_BINDING_MISMATCH` before MCP and no new record/receipt in A or B;
   unregistered/missing cwd and a changed session directory likewise deny;
6. run `preflight.mjs --session-cwd` from A → exit 0; from B, an unregistered
   directory, a missing cwd, or a wrong expected project → exit 1;
7. remove/disable the bundle → the managed main entry disappears with the guard.

## Limits

- A real DSH worker-role session is not available in this desktop profile; worker and
  background rejection is verified through the core's accepted role bindings on
  controlled contrast entries plus unit tests.
- The current desktop profile has no PTC root tool. The shared pipeline guard is
  expected to cover nested calls (the evaluation is independent of `exec.parent`), but
  live PTC nesting was not exercised.
- No-read recovery after a spill is a model-side judgment (see
  `integrations/dsh.md` H02 notes); this bundle does not grant filesystem access.
- Removing the bundle withdraws the managed entry; an HMR race under concurrent tool
  calls during reload has not been stress-tested.
- Guard-only prefix mode (`toolPrefixes`, no `server`) retains the identity-only
  check because it has no trusted workspace binding. It is not sufficient for the
  H01 workspace gate; configure the managed `server` entry for project access.
- The guard uses the Host's canonical real path and the trusted registry; it does
  not infer project membership from prefixes or from an MCP process directory.
