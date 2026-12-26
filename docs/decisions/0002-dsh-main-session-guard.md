# 0002 — DSH main-session guard and managed entry

Proposed for D2 review after a live DSH Desktop `0.3.0-rc.5` check on base
`65d82ccb4bcc3fac6a1d77dae53b9d11af32422b`.

DSH gives all agents in a profile the same Host-global MCP server and adapter
process. A subagent inherits the parent preset and `subagent_fork` inherits it too,
so static `actor_id` / `instance` / `producer` env cannot prove a main session. The
Host does know the real lineage in the live Agent session header.

The DSH adapter therefore has two cooperating parts:

1. The MCP adapter accepts optional host-bound session fields from startup env
   (`LETHEMNESIS_SESSION_ROLE`, `LETHEMNESIS_MAIN_SESSION_VERIFIED`,
   `LETHEMNESIS_IS_BACKGROUND`, `LETHEMNESIS_ALLOW_GLOBAL_FALLBACK`). They are never
   MCP schema inputs. Invalid values fail startup; default is unverified.
2. `integrations/dsh/host-guard` (`ctx.tools.guard`) reads
   `exec.agent.session.header`. Only a plain main session (`delegationDepth === 0`,
   no `origin`/`parentSession`, not seeded) may call write tools on its guarded
   prefixes; all sessions may read; unknown/missing headers are never treated as main.
   When configured with `server`, the plugin also owns the MCP entry through
   `ctx.mcpManager.register(...)` and forces the main-verified binding env. Removing
   or replacing the guard removes the registered entry with it.

This is a host-side allow/deny guard, not a model claim. It deliberately blocks all
`propose` writes from non-main sessions on the main entry instead of only checking a
`change.kind` string. The existing core role gates remain the second line of defence
for unverified, worker and background contrast entries.

Verified in the temp H01 run: main `working_plan` recorded; subagent, fork and an
aliased-entry child received `MAIN_SESSION_REQUIRED`; unverified, worker and
background entries returned `unavailable`; mismatched project pin returned `unbound`;
removing the bundle withdrew the managed entry. H02 observations (four delivered DSH
tool declarations, real result sizes, one 103,548-byte result spilled to a
49,929-character head/tail text with a 53,748-byte omission notice) are recorded in
`integrations/dsh.md`.

Cost and open risks: DSH's desktop profile has no live PTC-root or worker-session
fixture, so those cases are covered by unit/core paths rather than live DSH calls;
an HMR/restart race under concurrent writes and no-read spill recovery still need an
explicit acceptance decision. Keep the plugin's local env out of public files.
