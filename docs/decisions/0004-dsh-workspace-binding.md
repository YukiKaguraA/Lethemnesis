# 0004 — DSH workspace binding recheck and startup preflight

Accepted for review after independent reproduction of a reverse-directory
mismatch on `origin/dev@31016fe41139fbb95558b341648b297af3b582d2`; extends
[0003](0003-dsh-main-session-guard.md) without relaxing its main-session rules.

## Context

DSH gives all Agents in a profile one Host-global MCP entry. The guarded entry is
pinned to one workspace/project, but the actual user session has its own
`session.header.cwd`; the MCP adapter process cwd is usually the Lethemnesis
checkout and is not session evidence. On `31016fe`, the Host guard checked only
Agent/Session lineage. A valid main session started from a directory registered
to project B could call an entry fixed to project A and target A: the Host
identity check passed, the fixed binding and target agreed on A, and the write
was recorded. A main session from B targeting B produced `unbound`, but that was
too late and did not cover B→A. The guard needed a trusted workspace comparison.

## Decision

1. **Call-time Gate.** For a managed entry, every guarded call (reads and writes)
   passes a Host-side workspace preflight before `ctx.tools.guard` allows it to
   reach MCP.
   - The actual user-session directory is `exec.agent.session.header.cwd`,
     canonicalized with the host real path. It is mapped through the trusted
     `LETHEMNESIS_DATA_DIR/registry.json` from registered project paths only.
     Prefix/ancestor matching, lookalike siblings and ambiguous mappings are
     rejected.
   - The fixed binding is `LETHEMNESIS_WORKSPACE_DIR` and/or
     `LETHEMNESIS_PROJECT_ID` from the managed server's frozen env. A fixed
     workspace path must resolve to the bound project and agree with an explicit
     project id; a project-id-only entry requires the actual cwd to map to that
     project. Multiple registered paths for the same project are aliases of that
     project; an unregistered subdirectory is not.
   - Actual project must equal the fixed project (and an explicitly expected
     project when supplied). Missing/relative/nonexistent cwd, unreadable/corrupt
     registry, unresolved/ambiguous mapping or a changed cwd fails closed with
     `WORKSPACE_BINDING_MISMATCH`, without calling MCP.
   - Main identity remains enforced first for writes: non-main write tools still
     get `MAIN_SESSION_REQUIRED`; `subagent` / `subagent_fork` can read only when
     the workspace check passes. The check reads the registry at call time, so an
     alias change is observed without a stale cache.
2. **Startup preflight.** `integrations/dsh/host-guard/preflight.mjs` is run by
   the observer **before** creating the session or sending the opening. It takes
   the actual session cwd explicitly and compares it with the fixed binding and
   optional expected project through the same registry rules. Exit 1 means do not
   mount the main entry or send the opening. The CLI is an early check only; the
    Host call-time gate is still required and is tested separately.
3. **Unchanged paths.** `mcp/stdio.ts` env gates, the Bridge-worker precedence and
   the DSH main-identity guard remain unchanged. Guard-only prefix mode has no
   managed server/trusted binding and remains identity-only; it is not sufficient
   for an H01 workspace claim. No model-visible identity or workspace field is
   added.

## Verification

- The independent guard + real SDK/stdio reproducer (previously the
  last assertion failed with a recorded B→A R2) now passes: A→A records R1,
  child A→A is `MAIN_SESSION_REQUIRED`, B→B-fixed-A and B→A are
  `WORKSPACE_BINDING_MISMATCH` before MCP and leave both partitions unchanged.
- Native DSH headless in a fresh isolated `DSH_HOME`/profile with the same named
  preset: main from A wrote R1/R2 via direct and alias entries and read both back;
  real `subagent` and `subagent_fork` children read both and were denied writes;
  preflight passed for A and failed for registered B and an unregistered dir.
  With preflight deliberately bypassed, B-cwd and unregistered-cwd main sessions
  got `WORKSPACE_BINDING_MISMATCH` for direct and alias entries targeting A or B;
  A stayed rev 3 with 2 records/2 receipts byte-identical to its post-main
  snapshot and B had no partition. Detailed evidence lives in the local
  handoff/report, not in this repo.
- Host-guard tests cover missing cwd, changed cwd between calls, a project-id-only
  entry, one project with multiple registered paths, prefix-like/unregistered
  paths, corrupt/missing registry and direct/alias denial. DSH has no native way
  to omit or change a live session cwd; those are component/preflight tests.
  Native worker/unknown identities remain a separate non-constructible boundary
  (see 0003). H02 was not rerun.

## Consequences

A session whose actual cwd is not the trusted bound project loses all guarded
tools before MCP, including reads, and the operator should not start it at all
after a failed preflight. Startup wrappers should align the DSH session cwd with
the binding returned by `observer/stdio.json` / `registry.json`; changing the
profile or starting a B session with an A-pinned entry is now rejected rather
than producing `unbound` or a cross-project write. Guard-only users lose no
behaviour from 0003 but need the managed `server` entry for workspace protection.
