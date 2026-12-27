# 0003 — DSH main-session guard and managed entry

> Workspace-binding follow-up: see [0004](0004-dsh-workspace-binding.md). The
> main-session rules here remain in force and the workspace check is additional.

Proposed for D2 review after a live DSH Desktop `0.3.0-rc.5` check on the PR #3
branch after merging `origin/dev@571a5772e8ea95711c5acac537a6c2034bf7caee` and
resolving `mcp/stdio.ts` to the integrated dev entry.

DSH gives all agents in a profile the same Host-global MCP server and adapter
process. A subagent inherits the parent's composition and `subagent_fork` inherits it
too, so static `actor_id` / `instance` / `producer` env cannot prove a main session.
The Host does know the real lineage in the live Agent session header.

The DSH adapter therefore has two cooperating parts:

1. The merged `mcp/stdio.ts` accepts optional host-bound session fields from startup
   env (`LETHEMNESIS_SESSION_ROLE`, `LETHEMNESIS_MAIN_SESSION_VERIFIED`,
   `LETHEMNESIS_IS_BACKGROUND`, `LETHEMNESIS_ALLOW_GLOBAL_FALLBACK`) and enforces
   the Bridge-worker marker. They are never MCP schema inputs. Invalid values fail
   startup; absent means unverified; explicit false stays distinct from absent. The
   DSH host guard does not replace these core/entry gates.
2. `integrations/dsh/host-guard` (`ctx.tools.guard`) reads
   `exec.agent.session.header`. Only a valid plain main session may call write tools
   on its guarded prefixes; all sessions may read. The Agent must have a present
   `agent.id` equal to a valid `header.id` (`agent.id === header.id`), and the header
   must have a valid version, no `origin` /
   `parentSession`, not `isSeeded`, and runtime `subagentDepth` must not deepen it.
   Desktop root sessions record `delegationDepth:0`; headless root sessions omit
   that optional field and DSH's `delegationDepthOf` treats a valid root header as
   top-level depth zero. A missing header/id/version is never turned into main.
   When configured with `server`, the plugin also owns the MCP entry through
   `ctx.mcpManager.register(...)`; the registration lifetime is the plugin's
   lifetime, so removing/disabling the guard withdraws the entry with it.

The final entry keeps the PR #5 `mcp/stdio.ts` byte-for-byte: strict env parsing,
session-role gates, Bridge-worker denial, read-core E2E and fixed-workspace checks
are the integrated implementation; this branch adds only the DSH host guard and its
registration lifecycle plus the host-facing documentation/tests. The decision record
was renumbered from 0002 to 0003 after the merge added
`0002-owner-action-precondition-hash.md`.

Verified in a fresh isolated `DSH_HOME` headless profile (synthetic data, no daily
profile or real memory touched). H01: main `working_plan` recorded (R1), alias
serverName recorded (R2), real `subagent` and `subagent_fork` children saw and read
R1/R2 but their main/alias writes were denied by the Host guard with
`MAIN_SESSION_REQUIRED`; unverified, `session_role=worker`, `is_background=1` and
Bridge-worker contrast entries returned `unavailable`; mismatched project pin returned
`unbound`; worker reads were restricted to the bound project; the final partition
held only R1/R2/R3 and exactly three successful operation receipts. H02 in a restricted
per-agent tools mask (no file/shell/skill/web/generic-resource tools in the delivered
header, only the four memory tools plus `todo_write` as startup primer): handoff,
scope_summary, filter pagination + post-write `stale_cursor`, eight-round batch
`remaining_refs`, `single_only_refs` follow-up, 7,394-byte single records and a
7,715-byte legal large page; none of the legal responses spilled. A separate
core-accepted oversized single record (91,121 raw bytes) was spilled by DSH to 49,931
visible code points with a 41,401-byte middle omission; with read disabled, filter
returned `item_too_large`, batch returned `single_only_refs`, and repeated single get
spilled again, so the omitted middle was not recoverable through MCP. Details and
exact tables are in `integrations/dsh.md` (Final DSH guard entry — PR #5 integration).

Cost and open risks: the desktop/headless profiles used here have no real DSH worker
session, Agent-less tool caller or PTC-root fixture, so those branches are covered by
the core role gates and host-guard unit tests rather than a live DSH call; the
headless MCP fleet connects asynchronously and needed two `todo_write` primer steps
before the four tools appeared; an HMR race under concurrent calls during plugin
reload was not stress-tested; the no-read omitted-middle recovery failed as described
above and is not claimed to work. The DSH host guard is not a self-approval or a D2
pass; independent review remains required.
