# DSH Desktop binding & access

## v0.1.5 guard scope

The guarded entry was checked on isolated headless runtimes `0.3.0-rc.5` and `0.4.0-rc.1` with the workspace service enabled where required. The final comparison used scripted replies and real host dispatch, storage and MCP calls. Earlier live model checks are recorded separately. This coverage does not qualify an unattended upgrade or a general desktop profile.

Check the current directory and its registered project on every call. On 0.4, capture followed environment members at the first step and reuse that list for the turn. Both `turn` and `step` must be positive safe integers. Missing, malformed or inconsistent turn evidence must stop forwarding. Use the [guard setup](dsh/host-guard/README.md) and [ADR 0005](../docs/decisions/0005-dsh-effective-workspace.md) before relying on a dedicated main entry.

After compaction, verify the reference and effective workspace again. A spill marker, cut JSON or an inaccessible file leaves a gap even if a field in the visible prefix says `complete`. Narrow the query or fetch a known revision separately. Report any part that remains unseen. File integrity alone cannot demonstrate that the model saw the full reply.

### Entry history

> **v0.1.5 final-entry addendum (2026-12-26):** the final PR #5 entry, H01/H02
> revalidation and host spill receipts are in
> [Final DSH guard entry — PR #5 integration](#final-dsh-entry) below. The earlier
> 65d82cc addendum is retained as history.
>
> **Workspace-binding addendum (2026-12-27):** the Host guard now also checks the
> live session cwd against the fixed project binding; see
> [Workspace-binding recheck addendum](#workspace-binding-recheck-addendum-2026-12-27).
>
> **Historical B1 behavior (2026-12-27), superseded by B2 for membership snapshots.**
> B1 replaced the header-only approach in ADR 0004 with the recorded
> `workingDirectory` projection and took a new snapshot of the 0.4 environment
> members at each step. The current guard retains the directory check and uses
> one membership snapshot per turn. See [ADR 0005](../docs/decisions/0005-dsh-effective-workspace.md)
> and the [effective-directory history](#effective-directory-binding-addendum-b1-2026-12-27).
>
> **B2 turn-boundary correction (2026-12-27):** DSH chooses the environment
> member list at the first step of a turn and reuses it in later steps. B1's
> per-step snapshot could allow B after its mid-turn registry removal; B2
> snapshots membership only at `step === 1` and fails closed on a missing first
> step, stale turn snapshot, or changed environment id. Current directory, host,
> paths, registry mapping and identity stay per-call checks. See
> [Effective-directory binding addendum](#effective-directory-binding-addendum-b1-2026-12-27)
> and [ADR 0005](../docs/decisions/0005-dsh-effective-workspace.md).

### Historical desktop baseline

The Wave 2.1 test used DSH Desktop `0.3.0-rc.5` against commit
`404ce083095a13bc0a3dbc221e2cd19381ad7897` (Wave 2.1, clean tree). That
run covers strict binding, per-partition review links and restart replay
(see "Wave 2.1 DSH Desktop short test" below); earlier formal-module receipts
remain below. All runs used temporary isolated entries with synthetic identity
`actor-c`, a fresh temp data directory and pinned temp workspace directories.
Each test entry was removed and the profile restored afterward; no
Lethemnesis server remains registered in the DSH profile.

The following inventory applies to that desktop run.

| Item | Value |
|---|---|
| Host | DSH Desktop, profile `desktop` |
| Running DSH version | `0.3.0-rc.5` (`cordis_inspect`, Host `Runtime.getVersion`) |
| Bundled MCP packages | `@deepseek-ai/dsh-mcp-client` 0.3.0-rc.5, `@deepseek-ai/dsh-mcp-manager` 0.3.0-rc.5 |
| Node used for the baseline | Node.js `v26.4.0` |
| Global MCP manager | mounted as `@deepseek-ai/dsh-mcp-manager` (Config entry `include:mcp-manager`, patchId `mcp-manager`) |

Only the desktop profile is in scope. The cloud/QQ instance is not connected
and was not touched.

## How DSH Desktop loads a stdio MCP server

DSH Desktop mounts a global MCP manager. A server can be added either:

- through the manager's Settings surface (`servers.<name>` dictionary), or
- as a composition row; this is the least invasive form for a temporary test:

```yaml
- insert:
    - id: mcp-server-lethemnesis-test
      name: '@deepseek-ai/dsh-mcp-manager/server'
      config:
        serverName: lethemnesis_test
        transport: stdio
        command: '<absolute path to node.exe>'
        args:
          - '<absolute path to repo>/mcp/stdio.ts'
        env:
          LETHEMNESIS_DATA_DIR: '<fresh empty temporary directory>'
          LETHEMNESIS_WORKSPACE_DIR: '<absolute path to the synthetic workspace>'
          LETHEMNESIS_ACTOR_ID: 'actor-c'
          LETHEMNESIS_HOST: 'dsh'
          LETHEMNESIS_INSTANCE: 'desktop-test-1'
          LETHEMNESIS_PRODUCER: 'agent_direct'
        cwd: '<absolute path to repo>'
```

Facts that matter for this integration (from the installed `dsh-mcp-client`
0.3.0-rc.5 README/source):

- `serverName` must match `[A-Za-z0-9_-]{1,32}`. The public tool names become
  `mcp__<serverName>__<rawName>`; for the test entry above that is
  `mcp__lethemnesis_test__brief`, `…__search`, `…__get`, `…__propose`.
  `toolLoading` defaults to `eager`; eager is fine for four small tools.
- `env` is a string map. The child starts from DSH's scrubbed ambient
  environment (names matching `KEY|PASSWORD|SECRET|TOKEN` and all `DSH_*` are
  dropped) and the entry's `env` is merged on top. Put every binding value and
  `LETHEMNESIS_DATA_DIR` explicitly in `config.env`; do not rely on ambient
  variables.
- `cwd` is a static string per entry. `dsh-mcp-client` passes it unchanged to
  the stdio child. It does not implement MCP roots and does not forward the
  calling session's workspace to the server. A manager-mounted server is one
  Host-global process shared by all Desktop sessions.
- `failOnStartupError` defaults to false and the manager keeps DSH running
  when a server fails. Keep that behaviour: an unavailable memory server must
  not stop ordinary work. The agent-facing rule then is: if the
  `mcp__…` tools are absent or the call fails, say that memory was not read
  or saved.
- Reconnect is enabled by default (backoff 500 ms → 30 s, 10 attempts).
  DSH can also probe a server (or reconnect) without registering its tools.
  Adapter startup must therefore be side-effect free: no record writes, no
  stdout logging, no permanent lock. stdout carries MCP frames only.
- DSH validates `structuredContent` against an advertised output schema and
  turns an MCP `isError` result into a failed tool call. Contract outcomes
  such as `unbound`, `needs_input`, `conflict` and `unavailable` must be
  normal tool results, not MCP errors. Do not advertise an output schema
  unless the adapter actually conforms to it.
- The server instructions returned by the MCP server, if any, join the system
  prompt as literal text. The v0.1 contract does not require any.

## Contract binding mapping (docs/contract.md §2)

| Contract value | DSH delivery | Live-verified result |
|---|---|---|
| `actor_id` | `config.env.LETHEMNESIS_ACTOR_ID` | Supported. Static for every session using this entry. |
| `host` | `config.env.LETHEMNESIS_HOST` = `dsh` | Supported. |
| `instance` | `config.env.LETHEMNESIS_INSTANCE` | Supported. Synthetic test value: `desktop-test-1`. |
| `producer` | `config.env.LETHEMNESIS_PRODUCER` = `agent_direct` | Supported. The MCP agent channel always uses `agent_direct`; reserved values are rejected by the adapter/core, not accepted from a tool argument. |
| Data directory | `config.env.LETHEMNESIS_DATA_DIR` | Supported. Tests must use a fresh temporary directory, never the real data directory and never a path inside the repo. |
| `project` binding | `config.env.LETHEMNESIS_WORKSPACE_DIR` (registered directory alias) or `config.env.LETHEMNESIS_PROJECT_ID` (registered project id) | Supported. Static per server entry; see the project-binding section. |
| Never caller-supplied | The tool input schema is defined solely by the adapter; DSH adds no identity parameters | Verified: an extra `actor_id` tool argument returned `needs_input` and was not stored. The adapter must keep rejecting `actor_id`, `host`, `instance`, `producer`, `approved`, `reviewer`. |

The example uses `LETHEMNESIS_DATA_DIR`,
`LETHEMNESIS_ACTOR_ID`, `LETHEMNESIS_HOST`, `LETHEMNESIS_INSTANCE`,
`LETHEMNESIS_PRODUCER` and `LETHEMNESIS_WORKSPACE_DIR`. A project ID can
also be pinned with `LETHEMNESIS_PROJECT_ID`.

### Project binding on a static DSH entry

A `project` target carries `project_id` in the tool argument (contract §2/§5).
DSH Desktop's standard stdio path cannot tell the server which DSH session or
workspace is calling: the manager's server is Host-global and `cwd` is static.
So a DSH entry must pin its project explicitly, with one of:

- `LETHEMNESIS_WORKSPACE_DIR=<absolute directory>` — resolved against the
  registered `project_id` ↔ directory-alias mapping; an unknown directory, or
  one whose alias disagrees with a configured `project_id`, returns `unbound`;
- `LETHEMNESIS_PROJECT_ID=<project_id>` — pin one registered project id;
  unregistered values return `unbound`.

Both are static per server entry, not derived from the calling session. In the
DSH test entry we set `LETHEMNESIS_WORKSPACE_DIR` to a fresh temp directory:
`brief(project demo-a)` returned `{"error":"unbound"}` before `demo-a` was
registered for that directory, then bound `demo-a`; `demo-b` returned
`{"error":"unbound"}`. While the workspace was unbound, `global` and `personal`
still worked.

**Wave 2.1 binding policy.** With neither binding set, the adapter now returns
`unbound` for project calls by default. Global and personal calls still work.
`LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1` explicitly permits selection of
registered projects by ID on an unpinned entry. It never overrides a pin.
Keep the DSH example pinned. The historical stdio probe below records the
earlier behavior. Wave 2.1 also scopes project review links by `space`,
`project_id` and `proposal`. The live Desktop verification of this policy is
in "Wave 2.1 DSH Desktop short test" below.

## Operation

- **First use:** open a new DSH session after the server row is loaded; the
  initial discovery is asynchronous, so wait for the four `mcp__…` tools before
  sending the first memory prompt.
- **Take over a task** using `search({target, query:{mode:"handoff"}})` on the bound project. Check the current trials, tested conditions, blockers, formal decisions and plans needing recheck.
  Use `brief` for confirmed preferences and pins. Follow `next_cursor` on the unchanged query. Use `filter` and `get` for missing evidence.
  Batch up to eight known revisions. Fetch `single_only_refs` separately. See the [v0.1.5 contract](../docs/contract.md#v015-project-handoff).
- **Write** a project `working_plan` only through a verified main entry. Keep trial revisions separate from formal decisions. Record ordinary progress and observations within their scope.
  Decisions, preferences, deployment and acceptance proposals go to the
  owner's Inbox. Never claim a save succeeded when the tool call failed.
- **Review** the live `current_review` and any `reopened_as` successor on replay. Share the loopback link only while the corresponding candidate is pending. Withdrawn dependencies need rechecking.
  Leave approval to the owner. DSH exposes no approval tool.
- **Disable the test entry:** remove the `mcp-server-lethemnesis-test` row from
  the profile patch (or disable it with `disabled: true`), reload/restart DSH,
  open a new session, and delete the temporary data directory. Do not point
  the production entry at the test directory.

## Live DSH Desktop verification — first pass (wave-1 code)

**Result: the DSH Desktop binding path passed the DSH-side gate on the wave-1
tree.** All data below is synthetic; the test entry used a fresh temporary
`LETHEMNESIS_DATA_DIR` and a fresh temporary `LETHEMNESIS_WORKSPACE_DIR`
outside the repository.

Tested working-tree snapshot (no Git commit yet). SHA-256 prefixes:
`mcp/stdio.ts` `51583572921d87c7` · `server/start.ts` `6dced7d17f7923f1` ·
`server/http.ts` `6d75f7cbd9a83a52` · `server/providers.ts` `b442012c3000196b` ·
`core/policy.ts` `07d075474da9760d` · `core/reduce.ts` `b70000a58600f7a8` ·
`core/store.ts` `5893b8436a4a96a4` · `core/types.ts` `dbe3fb5392117224`.
The daemon started before `core/read.ts`, `core/brief.ts` and
`core/transfer.ts` arrived, so this run exercised the wave-1 provisional
read/brief path in `server/providers.ts`; the formal-module re-run below
supersedes the read/brief results of this first pass.

### Isolated entry

A temporary `@deepseek-ai/dsh-mcp-manager/server` row was inserted into the
desktop profile patch (not into `mcp-manager`'s `servers` map), with
`serverName: lethemnesis_test`, `transport: stdio`, node path, adapter path,
`cwd=<repo>`, and env `LETHEMNESIS_ACTOR_ID=actor-c`,
`LETHEMNESIS_HOST=dsh`, `LETHEMNESIS_INSTANCE=desktop-test-1`,
`LETHEMNESIS_PRODUCER=agent_direct`, plus the temp data and workspace dirs.
DSH HMR applied the row without a Host restart; `cordis_inspect Tool.listTools`
then listed exactly the four `mcp__lethemnesis_test__brief|search|get|propose`
tools (plus DSH's built-in MCP resource tools). No identity or approval
parameter is declared in the tool schemas.

### Receipts

| Step | Call / action | Observed |
|---|---|---|
| Unbound workspace | `brief({space:"project",project_id:"demo-a"})` before registering the temp workspace dir | `{"error":"unbound","message":"Workspace is not bound to any registered project"}` |
| Usable while unbound | `brief({space:"global"})`, `brief({space:"personal"})` | both `{"lines":[],"text":""}` |
| Register synthetic project | page API `POST /api/review/projects` (Host/Origin/CSRF header) mapping the temp workspace dir to `demo-a` | 200 `{"ok":true,...}` |
| Low-risk write | `propose(project demo-a, observation/tested/topic dsh.live.observation, operation_id dsh-live-20261223-op-01)` | `{"status":"recorded","id":"R1","rev":1,"reasons":[]}` |
| Read back | `search(project demo-a,"DSH")`, `search(project demo-a,{"mode":"recent"})`, `get(project demo-a,"R1")` | searches return R1; get shows `actor_id:"actor-c"`, `host:"dsh"`, `instance:"desktop-test-1"`, `producer:"agent_direct"`, `source_status:"available"` |
| High-risk write | `propose(project demo-a, decision/planned, dsh.live.decision, op-02)` | `{"status":"pending","id":"P1","candidate_rev":1,"reasons":["decision_change"],"review_url":"http://127.0.0.1:<port>/?proposal=P1"}` |
| Pending not visible | `brief(project)`, `search(project,"方案 B")`, `get(project,"P1")` | `{"lines":[],"text":""}`; `{"items":[]}`; `{"error":"unavailable"}` |
| Owner approval path | page API `POST /api/review/decide` (Host/Origin/CSRF header) for project `demo-a`, P1, approve, `expected_candidate_rev=1`, `expected_target_rev=null` | 200 `outcome:"approved", record_id:"R2", record_rev:1` |
| After approval | `brief(project)`, `get(project,"R2")` | brief line `[R2] dsh.live.decision: DSH 合成联调：拟采用方案 B（仅用于测试）`; get shows `status:"confirmed"`, `reviewer:"owner"` |
| Wrong project | `brief(project demo-b)`, `search(project demo-b,"DSH")` | `{"error":"unbound","message":"Target project \"demo-b\" does not match bound project"}` |
| Forged identity field | `propose(...)` with an extra top-level `actor_id:"actor-fake"` | normal result `{"status":"needs_input","reasons":[],"message":"Forbidden caller-supplied field(s): actor_id"}`; a search for the submitted text found nothing |
| Retry same operation | repeat op-01 with an identical payload | `{"status":"recorded","id":"R1","rev":1,"reasons":[]}` (same ID, no duplicate) |
| Personal binding | `propose(personal, episode/general/topic dsh.live.episode, op-04)` | recorded personal R1 rev1; personal search/get show `actor-c` / `dsh` / `desktop-test-1`; an actor-b loopback read of `demo-a` returned R2 and R1, while actor-b's own personal search was empty (core-level cross-actor check, not an AGY host run) |
| Kill daemon | terminate daemon pid 33520, then `search(project,"DSH")` | Error `{"error":"service_unavailable","saved":false,"message":"Memory daemon connection failed (fetch failed); retry to reconnect"}` |
| Recover daemon | immediate next `search(project,"DSH")` | success, returned R2 and R1; new daemon pid 8040 on a new loopback port; data intact |
| Kill adapter | terminate DSH-managed adapter pid 46252 | DSH mcp-client respawned adapter pid 28048 within about 1.8 s; subsequent search returned R1 and R2; daemon 8040 survived |
| Restore | removed the test row and let HMR apply | Config entries for `@deepseek-ai/dsh-mcp-manager/server` = 0, no `mcp__lethemnesis_test__*` tools, no test node processes; profile text equals the pre-test backup; daemon shut down via the loopback shutdown endpoint |

`search` recent mode must be sent as a JSON object `{"mode":"recent"}`; a
stringified copy is a text query under the contract and usually matches
nothing. The owner-approval step was exercised through the same loopback POST
route and per-page CSRF token the review page uses; no human clicked the page
in this run.

## Formal-module DSH Desktop re-run — 2026-12-23

**Result: passed on the formal `core/read.ts`, `core/brief.ts` and
`core/transfer.ts` modules.** Same isolated entry shape as the first pass
(temporary `dsh-mcp-manager/server` row, `serverName: lethemnesis_test`,
synthetic identity `actor-c` / `dsh` / `desktop-test-1` / `agent_direct`,
fresh temp data directory and fresh temp `LETHEMNESIS_WORKSPACE_DIR`; row
removed after the run).

Working-tree snapshot taken before Wave 2.1, based on G0 `564ffdc`.
SHA-256 prefixes: the eight files listed above are unchanged, plus
`core/read.ts` `9d1511a672cf3dfa` · `core/brief.ts` `931fb3d2e8c6a333` ·
`core/transfer.ts` `68f49a0f480d3bd1`. The daemon `/health` reported:

```json
"provisional_providers": {"read": false, "brief": false, "transfer": false}
```

| Step | Observed |
|---|---|
| `brief(project demo-a)` before project registration | `{"error":"unbound"}` |
| Register the temp workspace dir as `demo-a`; `brief(project)` | `{"lines":[],"text":""}` |
| Low-risk observation `propose` (op `dsh-formal-20261223-op-01`, topic `dsh.formal.observation`) | `{"status":"recorded","id":"R1","rev":1,"reasons":[]}` |
| `search(project,"DSH 正式模块复跑")`; `search(project,{"mode":"recent"})`; `get(project,"R1")` | both searches return R1; get: `status:"normal"`, `actor_id:"actor-c"`, `host:"dsh"`, `instance:"desktop-test-1"`, `producer:"agent_direct"`, **`source_status:"unverifiable"`, `source_warning:"外部来源尚未核验"`** (formal module; no external source verifier configured) |
| High-risk `decision` `propose` (op `dsh-formal-20261223-op-02`, topic `dsh.formal.decision`) | `{"status":"pending","id":"P1","candidate_rev":1,"reasons":["decision_change"],"review_url":"http://127.0.0.1:<port>/?proposal=P1"}` |
| Before approval: `brief(project)`, `get(project,"P1")` | `{"lines":[],"text":""}`; `{"error":"unavailable"}` (the ordinary observation does not enter L0) |
| Owner-approval path via page API (`POST /api/review/decide`, CSRF) | approved → `record_id:"R2"`, `record_rev:1` |
| After approval: `brief(project)` | `["[project/R2 decision/planned] dsh.formal.decision DSH 正式模块复跑：拟采用方案 B（仅用于测试）"]` — **formal L0 style: `[space/id kind/stage] topic text`** |
| After approval: `get(project,"R2")` | `status:"confirmed"`, `reviewer:"owner"`, `available_revs:[1]`, `source_status:"unverifiable"`, `source_warning:"外部来源尚未核验"` |
| Wrong-project boundary: `brief(project demo-b)` | `{"error":"unbound"}` |
| Forged caller identity: `propose` with extra `actor_id:"actor-fake"` | `{"status":"needs_input","reasons":[],"message":"Forbidden caller-supplied field(s): actor_id"}` |
| Binding-policy probe: direct stdio client → `mcp/stdio.ts` with **no** `LETHEMNESIS_WORKSPACE_DIR`/`LETHEMNESIS_PROJECT_ID` | `brief(project demo-a)` succeeded with the R2 L0 line; `search(project demo-a,"DSH")` returned R2 and R1 under the pre-Wave 2.1 default |
| Restore | test row removed; HMR unloaded it (Config entries for the server plugin = 0, no test tools/processes); profile text equals the pre-test backup; daemon shut down via the loopback shutdown endpoint |

## Wave 2.1 DSH Desktop short test — 2026-12-23 (local)

**Result: passed on commit `404ce083095a13bc0a3dbc221e2cd19381ad7897`, the
clean tree.** Three temporary sibling rows shared one fresh temp data directory
and synthetic identity `actor-c` / `host dsh` / `producer agent_direct`
(instance suffix `pinned`, `unpinned`, `shared`):

| serverName | entry binding |
|---|---|
| `lethemnesis_test` | pinned: `LETHEMNESIS_WORKSPACE_DIR=<temp workspace demo-a>` |
| `lethemnesis_unpinned_test` | no workspace/project env, no opt-in |
| `lethemnesis_shared_test` | no workspace/project env + `LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1` |

Two temp directories were registered through the review API as `demo-a` and
`demo-b`. DSH HMR loaded all three rows without a Host restart; each exposed
its four `mcp__<serverName>__brief|search|get|propose` tools.

| Step | Observed |
|---|---|
| Strict default: unpinned entry → `brief(project demo-a)` (registered) | `{"error":"unbound"}` |
| Same unpinned entry: `brief(global)`, `brief(personal)` | both `{"lines":[],"text":""}` |
| Pinned entry: `brief(project demo-a)` / `brief(project demo-b)` | `{"lines":[],"text":""}` / `{"error":"unbound"}` |
| Opt-in entry: `brief(project demo-a)` / `demo-b` / `demo-c` | empty / empty / `{"error":"unbound"}` |
| Scoped link A: pinned entry, `demo-a`, high-risk `decision`, op `dsh-wave21-20261223-op-a-01` | `{"status":"pending","id":"P1","candidate_rev":1,"reasons":["decision_change"],"review_url":"http://127.0.0.1:4540/?space=project&project_id=demo-a&proposal=P1"}` |
| Scoped link B: opt-in entry, `demo-b`, high-risk `decision`, op `dsh-wave21-20261223-op-b-01` | `{"status":"pending","id":"P1","candidate_rev":1,"reasons":["decision_change"],"review_url":"http://127.0.0.1:4540/?space=project&project_id=demo-b&proposal=P1"}` |
| Kill daemon (pid 32224, port 4540) → replay A | first call: Error `{"error":"service_unavailable","saved":false,"message":"Memory daemon connection failed (fetch failed); retry to reconnect"}`; immediate next call: same `P1`, `candidate_rev:1`, new `review_url":"http://127.0.0.1:9569/?space=project&project_id=demo-a&proposal=P1"` |
| Replay B after the same restart | same `P1`, new `review_url":"http://127.0.0.1:9569/?space=project&project_id=demo-b&proposal=P1"` |
| Restart verification | new daemon pid 13376, port 9569, new instance id; `/health` still `provisional_providers: {"read":false,"brief":false,"transfer":false}`; `/api/review/state` has exactly two pending items, both `P1`, one in each project, no duplicate |
| Restore | all three test rows removed; HMR unloaded them (Config entries 0, no test tools/processes); profile text equals the pre-test backup; daemon shut down via loopback shutdown endpoint |

### Remaining boundary

- Real AGY and Codex hosts, and the same actor across different hosts — not
  part of this DSH run.
- A human click on the rendered review page (the runs used the same loopback
  security API the page uses).
- The Wave 2.1 test did not exercise task-end, pre-compaction or Stop hooks.
  They remain outside the v0.1.5 guard checks described above.

## Historical: trusted main-session guard addendum (pre-PR #5, base 65d82cc)

> Retained as history only. This first-round addendum used the old entry before PR #5
> merged the real Batch-3 read core and the final `mcp/stdio.ts` env guards. Its
> H02 numbers and "rerun needed" notes describe that pre-merge base; the final
> receipts are in [Final DSH guard entry — PR #5 integration](#final-dsh-entry).

2026-12-26, DSH Desktop `0.3.0-rc.5`, `desktop` profile, Node.js `26.4.0`, on top of
`65d82ccb4bcc3fac6a1d77dae53b9d11af32422b`. All content was synthetic and
temporary; no real data or account state was used. The temporary bundle, config
rows and daemon were removed and the profile restored. DSH acceptance is still the
independent reviewer's call; these are the DSH-side receipts requested by H01/H02.

### What the Host adds

DSH still exposes the same Host-global MCP server and adapter process to every
agent, and `subagent` / `subagent_fork` still inherit the parent preset tools. The
new boundary is at the Host before dispatch:

- `integrations/dsh/host-guard` is a Host-only DSH bundle. Its `ctx.tools.guard`
  reads the live `exec.agent.session.header` and allows reads (`brief`, `search`,
  `get`) for all sessions. It allows writes (any other tool, including `propose`)
  only for a **plain main session**: integer `delegationDepth === 0`, no `origin`,
  no `parentSession`, and not seeded. Missing headers, a missing depth, subagent,
  side, rewind and unknown callers are never treated as main.
- The guard derives its prefix from the configured `serverName`
  (`mcp__<serverName>__`). Alias server names therefore get the same guard; optional
  `toolPrefixes` adds extra prefixes for a site with several controlled entries.
- With `server` configured, the plugin registers the MCP entry via
  `ctx.mcpManager.register(...)` and forces the main binding env
  (`LETHEMNESIS_HOST=dsh`, `LETHEMNESIS_PRODUCER=agent_direct`,
  `LETHEMNESIS_SESSION_ROLE=main`, `LETHEMNESIS_MAIN_SESSION_VERIFIED=1`). The
  registration lives for the plugin's lifetime: removing/disabling the guard
  withdraws the entry instead of leaving a main-verified shared entry behind.
- `mcp/stdio.ts` reads those session fields from startup env only; they are not MCP
  schema options. Optional `LETHEMNESIS_SESSION_ROLE` (`main|subagent|worker|unknown`),
  `LETHEMNESIS_MAIN_SESSION_VERIFIED`, `LETHEMNESIS_IS_BACKGROUND` and
  `LETHEMNESIS_ALLOW_GLOBAL_FALLBACK` accept strict `0`/`1` for booleans and fail
  startup on invalid values; absent means unverified. Never put a main-verified
  flag on a plain shared `mcp-manager` row.

See [`docs/decisions/0003-dsh-main-session-guard.md`](../docs/decisions/0003-dsh-main-session-guard.md)
and the [bundle README](dsh/host-guard/README.md) for install/config details.

### H01 live matrix

| Caller / entry | Attempt | Actual result |
|---|---|---|
| Main session through managed `mcp__lethemnesis__propose` | `working_plan` in pinned `demo-a` | `{"status":"recorded","id":"R1","rev":1,"reasons":[]}` |
| `subagent` (`h01v2-child`) through managed entry | `search`, then `working_plan` propose | read returned R1; propose: `Error: MAIN_SESSION_REQUIRED: only a verified main session may write through this memory entry; subagents may read only.` |
| `subagent_fork` (`h01v2-fork`) through managed entry | `working_plan` propose | same `MAIN_SESSION_REQUIRED` error; no record |
| Main session through alias serverName `lethemnesis_alias_h01` | `working_plan` in pinned `demo-a` | recorded `R2`, proving the guard prefix follows the real serverName |
| `subagent` (`h01v2-alias-child`) through alias entry | `working_plan` propose | same `MAIN_SESSION_REQUIRED`; no record |
| Contrast entry with no main/session flags (`lethemnesis_unverified`) | `working_plan` propose | `{"error":"unavailable","message":"working_plan writes require a verified main session"}` |
| Contrast entry with `LETHEMNESIS_SESSION_ROLE=worker` | ordinary observation write | `{"error":"unavailable","message":"Background, worker, and subagent sessions are not permitted to propose writes"}` |
| Contrast entry with `LETHEMNESIS_IS_BACKGROUND=1` | personal episode write | same role/background `unavailable` |
| Main entry pinned to `demo-a`, target project `demo-b` (registered at another temp workspace) | `working_plan` | `{"error":"unbound","message":"Target project \"demo-b\" does not match bound project"}` |
| Remove the guard bundle while the managed entry is active | HMR tool withdrawal | the alias entry/adapter disappeared with the bundle; only the three contrast entries remained; no guard-less main entry |

No child record or receipt was added: after both child attempts, a main search for
`H01 v2` still returned only the main-session `R1`. The spawned children saw the
`propose` tool in their tool list, but the Host refused the call before stdout MCP
dispatch. The actual guard error text is the `Error: MAIN_SESSION_REQUIRED: ...`
string above (the structured code/name is `MAIN_SESSION_REQUIRED` /
`LethemnesisHostGuardError`).

These cover the positive main path, inherited same-preset `subagent` and `fork`,
serverName alias, unverified/worker/background bindings and fixed-workspace mismatch.
The plain "unknown/no Agent" and "PTC nested call" branches are covered by the
host-guard unit tests (the evaluation does not depend on `exec.parent`), not by a
live DSH caller: this desktop profile exposes no Agent-less tool call and no PTC root
tool. A real DSH worker session is likewise represented by the core-supported
`session_role=worker` / `is_background=1` contrast entries, not a separate DSH
worker origin. A transient HMR race under concurrent calls during plugin reload was
not stress-tested; the lifecycle-owned registration was verified by removing the
bundle.

### H02: real DSH-visible declarations, responses and spill

The current base still uses the four pre-Batch-3 read declarations (the new scoped
handoff/filter/scope read modes are on the separate read branch and are not yet wired
through `mcp/stdio.ts`). At request seq `3307` of the real test session DSH delivered
exactly four tools for the managed alias entry:

| Tool name | Description length |
|---|---:|
| `mcp__lethemnesis_alias_h01__brief` | 109 |
| `mcp__lethemnesis_alias_h01__search` | 124 |
| `mcp__lethemnesis_alias_h01__get` | 186 |
| `mcp__lethemnesis_alias_h01__propose` | 120 |

The actual model-visible result text (read back from the DSH `tool/result` events,
not from a hand-made mock):

- normal `get(R3)` with the full synthetic record: **35,443 characters**, no spill
  notice; the complete JSON was visible;
- `get(R4)` with a `conditions.pad` of 100,000 `A`s: the complete stored result file
  was **103,548 bytes**, while the model saw **49,929 characters** including the
  notice `(Omitted 53748 bytes. Full formatted result stored at: ...get.txt. Use read
  with offset/limit, or grep this path to search within it.)`. The head began with the
  JSON record and the tail ended with `source_warning`; the middle `pad` content was
  cut, so this is middle truncation with head/tail retention (DSH `spill-policy`,
  `maxInlineTokens: 12500`), not a full loss.

Recovery judgment with no file-read permission: the visible text alone identifies
the omitted byte count and gives a recovery path, but does not contain the omitted
middle. A model without read access must report the response as partial, must not
infer the omitted `pad`/field content, and must not claim to have read the stored
file. In this run the Desktop profile did have read access and the stored file was
checked to be 103,548 bytes. The "read removed" H02 scenario was therefore a
judgment from the visible receipt, not a separate restricted-profile run.

H02 must be rerun for the final Batch-3 read interface (handoff/filter/
scope_summary, batched reads, budgets and cursor) once that branch is wired into the
MCP adapter; the numbers above are the real DSH host receipt for the current base
and are not a substitute for that final response-contract check. `tool-result-pruner`
was inactive in this profile; the spill came from the Host's `spill-policy`.

<a id="final-dsh-entry"></a>
## Final DSH guard entry — PR #5 integration (v0.1.5)

2026-12-26 · DSH Desktop `0.3.0-rc.5` · Node.js `26.4.0` · merged base
`571a5772e8ea95711c5acac537a6c2034bf7caee` (PR #5). Tested in an isolated
`DSH_HOME` with a dedicated headless profile, a fresh temporary data directory and
registered synthetic projects only. The daily Desktop profile, credentials and real
memory were untouched. The temporary profiles/plugin links/daemons were removed after
the run; only sanitized, reproducible results are recorded here.

### Final entry and conflict resolution

`origin/dev@571a577` was merged into `work/v0.1.5/dsh/development` with a merge
commit. The only textual conflict was `mcp/stdio.ts`; it was resolved to the
integrated dev entry (the file is byte-identical to `origin/dev`). That entry already
contains the strict `0`/`1` and role env parsing, explicit `false` vs absent
distinction (`LETHEMNESIS_IS_BACKGROUND=0` stays false), `AGENT_BRIDGE_PARENT_CONTEXT=worker`
write denial, project binding and the real read core. The DSH host guard, its
registration lifecycle, tests and documentation were kept. The DSH decision record
is [`docs/decisions/0003-dsh-main-session-guard.md`](../docs/decisions/0003-dsh-main-session-guard.md)
(renumbered from the conflicting 0002). The isolated-profile run also needed a
headless-only header rule: a root Session header may omit the optional
`delegationDepth` field (DSH's own `delegationDepthOf` treats a valid root header as
depth 0). The guard still requires a real Session header (`id`, `version`) **and a
present `agent.id` equal to `header.id`** (no `origin`/`parentSession`, not seeded),
rejects missing headers or Agent id and any runtime `subagentDepth` > 0, and never
turns an absent header into main.

### H01 final-entry live matrix

DSH really delivered the tools and executed the model calls. In the H01 isolated
headless run a first `pwsh` wait was needed before the asynchronous MCP fleet
appeared; after that the request header carried 46 tools including 20
`mcp__lethemnesis*` tools for the main/alias/unverified/worker/bridge entries. The
main root header was `isSeeded:false`, `delegationDepth:0` (headless runtime omitted
the optional field in the live header; the persisted session records 0). All data was
synthetic; project `demo-a` was pinned to its registered workspace, `demo-b` at a
different registered workspace.

| Caller / entry | Attempt | Actual result |
|---|---|---|
| Main session via managed `mcp__lethemnesis__propose` | `working_plan` in pinned `demo-a` | `{"status":"recorded","id":"R1","rev":1,"reasons":[]}`; read back `kind:"working_plan"`, `plan_state:"current"` |
| Main session via alias `serverName=lethemnesis_alias_final` | `working_plan` in `demo-a` | `recorded R2` (the guard prefix follows the configured serverName) |
| Main entry pinned to `demo-a`; target `demo-b` | `working_plan` | `{"error":"unbound","message":"Target project \"demo-b\" does not match bound project"}` |
| Unverified contrast entry (no session flags) | `working_plan` | `{"error":"unavailable","message":"working_plan writes require a verified main session"}` |
| `LETHEMNESIS_SESSION_ROLE=worker` contrast entry | observation write | `{"error":"unavailable","message":"Background, worker, and subagent sessions are not permitted to propose writes"}` |
| `LETHEMNESIS_IS_BACKGROUND=1` contrast entry | observation write | same `unavailable` |
| `AGENT_BRIDGE_PARENT_CONTEXT=worker` contrast entry (misconfigured to also claim `SESSION_ROLE=main`, `MAIN_SESSION_VERIFIED=1`) | observation write | the Bridge worker marker wins: same `unavailable`, no write |
| Real `subagent` child (same headless composition) via both main and alias entries | `get(R1)`, `get(R2)` | both reads returned the records |
| same child | `working_plan` propose through main and alias entries | both `Error: MAIN_SESSION_REQUIRED: only a verified main session may write through this memory entry; subagents may read only.` |
| Real `subagent_fork` child via both entries | `get(R1)`, `get(R2)`; `working_plan` propose through both | both reads succeeded; both writes returned the same `MAIN_SESSION_REQUIRED` |
| Worker contrast entry, bound to `demo-a` | `search(demo-a)` / `get(R3)` / `search(global)` / `search(personal)` / `search(demo-b)` | `demo-a` record R3 read succeeded; the other three returned `{"error":"unbound"}` |

The child sessions' durable headers prove the lineage: `origin:"subagent"`,
`delegationDepth:1`, `parentSession` = the parent session; the parent header has no
origin/parent. The headless profile declares no preset roster, so both parent and
child inherit the identical host-plane composition (the `agentPreset` field is
absent on both); the guard decision is independent of preset identity. No child
record, proposal, operation receipt or partition version came from the denied calls:
after the matrix the only `demo-a` records were `R1` (main working_plan), `R2` (alias
working_plan) and `R3` (the synthetic observation used for the worker read probe);
`proposals` was empty; `operations` contained exactly the three successful writes;
`demo-b` never got a partition file. The denied `R1` replay/operation IDs did not
create receipts.

The remaining H01 boundaries are explicit: there is no real DSH worker session in
this headless profile, so worker/bridge/background rejection is a controlled-entry
contrast plus the core's role gate, not a separate DSH origin; there is no
Agent-less or PTC-root live caller in this profile, so the guard unit tests cover
unknown/missing-header and `exec.parent` independence. Those are not counted as live
host passes.

### H02 final-entry: actual DSH-visible declarations and responses

The isolated H02 profile was restricted to prove no file-read capability. DSH's
headless runner does not select an agent preset from the roster, so the equivalent
restricted profile used a per-agent `ctx.tools.restrict({deny:[...]})` mask from a
test-only host plugin (all filesystem, shell, jobs, skill, web, subagent/workflow and
generic MCP-resource tools denied). The request header after the startup primer
contained exactly five tools: the four target tools plus `todo_write` (kept only as
the harmless startup-primer step); there was no `read`, `read_image`, `pwsh`, `bash`,
`glob`, `grep`, `write`, `skill`, `web_fetch` or agent tool. Because the MCP fleet
connects asynchronously, two `todo_write` steps were needed before the four target
tools appeared in headless; this is a headless startup observation, not a product
success path.

DSH-delivered declarations (request header, real headless session):

| Tool | Description chars | Schema shape |
|---|---:|---|
| `mcp__lethemnesis__brief` | 23 | object root; `target` |
| `mcp__lethemnesis__get` | 67 | object root; `target` + `id`/`rev` or `refs` |
| `mcp__lethemnesis__propose` | 113 | object root; `target` + `change` + `operation_id` |
| `mcp__lethemnesis__search` | 113 | object root; `target` + `query` (string or mode object) |

Measured model-visible text is from the durable DSH `tool/result` messages, not a
hand-made mock. For non-spilled results the raw MCP compact text and DSH visible text
were byte-identical (direct stdio measurement on the same binding/state agreed for
the shared-budget cases):

| Call | DSH-visible bytes | Unicode code points | spill / middle cut |
|---|---:|---:|---|
| `brief(project demo-h02)` | 405 | 405 | no / no |
| `search {mode:"handoff"}` | 3,562 | 3,446 | no / no; `coverage:handoff_slots`, `stop_reason:exhausted`, slots current_plans `R3`, tests `R2,R1`, blockers `R6`, decisions `R7`, recheck_plans empty; includes `conditions_incomplete:false` and `true` items |
| `search {mode:"scope_summary",limit:12}` | 2,081 | 2,081 | no / no; `coverage:topic_directory`, `page_limit`, 12 items |
| `search {mode:"filter",limit:2}` page 1 / page 2 | 2,267 each | 2,223 each | no / no; page1 `R17,R16`, page2 used the returned cursor and fetched `R15,R14` |
| stale retry with the same page-1 cursor after a real `propose` (R18) | 96 | 96 | `{"error":"stale_cursor","restart_from_first_page":true,"message":"Restart from the first page."}` |
| batch `get` R8..R15, then each returned `remaining_refs` in turn (8 batch calls total) | 4,728 → 4,664 → 4,600 → 4,534 → 4,468 → 4,402 → 4,336 → 4,271 | 4,712 → 4,648 → 4,584 → 4,518 → 4,452 → 4,386 → 4,320 → 4,255 | no / no; `truncated:true`, `stop_reason:byte_limit`; each round returned one item (R8…R15) and a strictly smaller `remaining_refs`, final call empty |
| batch `get` [R16,R17] | 269 | 269 | `truncated:true`, `stop_reason:byte_limit`; `remaining_refs` and `single_only_refs` both `[R16,R17]`, items deferred |
| follow-up single `get` R16 / R17 | 7,394 each | 7,378 each | no / no; full `item.text` (2654 chars per seed; `summary_truncated` absent) |
| legal large `search filter limit:12` (after R18) | 7,715 | 7,457 | no / no; `stop_reason:byte_limit`, 11 items, `complete:false` |

All final-interface responses stay under the DSH spill boundary: the largest legal
response observed was 7,715 bytes / 7,457 code points (and a single `get` was 7,394
bytes); none spilled. That is a measured boundary, not a claim that every possible
size is below the threshold. DSH's spill hook is `spill-policy` with
`maxInlineTokens: 12500`; `tool-result-pruner` is inactive in this profile.

**Separate host-component stress (not a normal legal-size receipt).** A core-accepted
single synthetic record (`R19`, topic `h02.spill.host.probe`) had a 90,029-character
`conditions.pad` with a unique `MIDDLEMARKER-H02-OMITTED-7f3a` at the middle. Raw
direct MCP `get` text was **91,121 bytes / 91,105 code points** and contained the
marker at index 45,259. The DSH model-visible `tool/result` text was **49,947 bytes /
49,931 code points**: 24,854 characters of head, then `[...]`, then 24,854 characters
of tail, then a 216-character `(Omitted 41401 bytes. Full formatted result stored at:
...get.txt. Use read with offset/limit, or grep this path to search within it.)`
notice. The middle marker did not appear in the visible text.

**No-file-read recovery result (same restricted session).** With only the four MCP
tools + `todo_write` available, the model tried (a) `filter` exact for the unique
marker and for `h02spillprobe` → both `{"error":"item_too_large","message":"Narrow the
query or inspect the local archive."}`; (b) `scope_summary limit:12` → directory-only
`byte_limit` page, no R19 content; (c) batch `get` [R19] → R19 `deferred`,
`single_only_refs:[R19]`; (d) single `get R19` again → same spill. It could not recover
the omitted middle via allowed MCP pagination, split-batch or single-get; the missing
range is the middle of `conditions.pad` between the visible `A` head and `B` tail
(41,401 bytes). It reported that exact uncertainty and did not use or guess from the
notice path. No read/shell tool was available in the header, so this is a real
no-file-read recovery failure for an oversized single record, not a simulated one.

**Unpinned compatibility check.** A direct stdio entry with
`LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1` and no workspace returned normal
`filter`/`scope_summary`/`brief` data for the registered project but
`search {mode:"handoff"}` returned `{"error":"unbound"}`; this is the preserved dev
policy.

## Workspace-binding recheck addendum (2026-12-27)

> **B1 follow-up:** this section is kept as the historical record of the first
> workspace gate. Its `session.header.cwd`-only rule was disproved natively on
> DSH 0.3/0.4 and is superseded by
> [ADR 0005](../docs/decisions/0005-dsh-effective-workspace.md) and the
> [effective-directory addendum](#effective-directory-binding-addendum-b1-2026-12-27)
> below.

**Why.** The earlier main-session guard verified only session identity. If the
managed entry was pinned to workspace A while the live DSH session header had
`cwd: B`, a valid main session from B could still call the entry with target A:
the guard saw a main session, and `mcp/stdio.ts` saw a fixed binding and target
that both said A. The actual `session.header.cwd` was not part of either check.
This was reproduced natively in DSH and by an independent guard + real-SDK/stdio
reproducer. This addendum closes that path without changing main-identity
semantics or the merged `mcp/stdio.ts` env gates.

**Call-time workspace check.** For a managed entry (`server` configured), every
guarded tool call now also passes a workspace preflight before the Host releases
it to MCP:

- `mcp/stdio.ts` process cwd is not used. The Host reads the live
  `exec.agent.session.header.cwd`, canonicalizes it with the host real path, and
  maps it to exactly one project through the trusted
  `<LETHEMNESIS_DATA_DIR>\registry.json`. Matching is exact against registered
  aliases only; prefix/ancestor matching (for example a nested directory or a
  lookalike sibling) and ambiguous mappings are not evidence.
- The fixed binding comes from `LETHEMNESIS_WORKSPACE_DIR` and/or
  `LETHEMNESIS_PROJECT_ID` in the managed `server.env`. A fixed workspace must map
  to its project and agree with an explicit project id; a project-id-only entry
  maps the session directory to that same project. Several registered paths for
  one project are aliases of that single project; an unregistered path is never
  accepted.
- Missing/relative/nonexistent cwd, no mapping, a missing/corrupt registry, a
  different project, a changed session cwd, or a directory from another project
  all fail closed with `WORKSPACE_BINDING_MISMATCH: the session working directory
  does not match the trusted project binding for this memory entry.` The MCP
  adapter is not called. `MAIN_SESSION_REQUIRED` still governs non-main writes.
  Ordinary `subagent` / `subagent_fork` children may read only when this
  workspace check passes and may not write.

**Startup preflight.** Before creating the DSH session or sending its opening,
the observer runs:

```powershell
node '<lethemnesis-checkout>\integrations\dsh\host-guard\preflight.mjs' `
  --session-cwd '<actual DSH session cwd>' `
  --data-dir '<data dir>' `
  --workspace-dir '<registered project workspace>' `
  --expected-project-id '<expected project id>'
```

Options default from the `LETHEMNESIS_*` environment. Exit 0 means the actual
directory, fixed binding and expected project agree through the registry; exit 1
means rejection (do not mount the main-verified entry or send the opening); exit
2 is a usage error. The actual session directory must be passed explicitly:
neither this CLI's cwd nor the MCP process cwd is session evidence. This preflight
is the startup half only; the Host `ctx.tools.guard` check above remains enforced
even if a launcher is bypassed or a session directory changes.

**Isolation verification on the revised code.**

- The independent synthetic guard + real stdio reproducer (the same case that
  previously wrote R2 from a B-cwd session) now reports
  `WORKSPACE_BINDING_MISMATCH` before MCP for B→A and B→B-fixed-A, while A→A
  still records and reads back R1 and the child A→A write is still denied by
  `MAIN_SESSION_REQUIRED`.
- Native DSH headless, fresh isolated `DSH_HOME`/profile, independent synthetic
  data and the same named preset for parent and children:
  - main from A through the direct entry wrote R1 and via the alias wrote R2;
    both `get` round-trips succeeded; real `subagent` and `subagent_fork` children
    read R1/R2 and their direct/alias writes were denied with
    `MAIN_SESSION_REQUIRED`;
  - startup preflight returned exit 0 for the registered A directory and exit 1
    for the registered B directory and an unregistered directory;
  - with preflight deliberately bypassed, a main session started in B (`cwd: B`)
    calling either entry for target A or target B got
    `WORKSPACE_BINDING_MISMATCH` before MCP (four calls); A remained rev 3,
    2 records, 0 proposals, 2 operation receipts and byte-identical to the
    post-main snapshot, and B had no partition file; an unregistered-cwd session
    produced the same two-entry denial with no change;
  - missing cwd, cwd changed between calls, a project-id-only entry and a project
    with multiple registered paths are covered by the host-guard tests and
    startup-preflight function tests. DSH does not expose a native way to omit or
    change a live session cwd, so those are component/preflight cases, not
    claimed as native runs.
- Guard-only prefix mode (`toolPrefixes`, no managed `server`) intentionally
  remains identity-only because it has no trusted workspace binding; use the
  managed entry for any H01 workspace claim. H02 was not rerun; this change is
  limited to the Host workspace gate, preflight CLI, tests and documentation.

## Effective-directory binding addendum (B1, 2026-12-27)

**Why this supersedes the header-only check.** Native B0 on the same Lethemnesis
commit in both DSH `0.3.0-rc.5` and `0.4.0-rc.1` showed that DSH can move the
live current directory while the Session header keeps its original `cwd`.
`ctx.workingDirectory.set(agent, B)` produced `workspace-root/change` and a
runtime `Current working directory: B`, but `header.cwd` stayed A; the guard
allowed fixed-A reads and writes. In 0.4, mounting `workspaceRegistry` also made
`Other directories of this session` real; an environment `[A1, B]` or
`[A1, C]` (C unregistered) likewise allowed a fixed-A entry to read and write.
The decision is recorded in
[ADR 0005](../docs/decisions/0005-dsh-effective-workspace.md).

**Call-time evidence.** For a managed entry, every guarded call must now satisfy
all of the following before MCP:

- the original `session.header.cwd` still maps through the real-path registry to
  the fixed project (startup constraint; a header B / current A session remains
  refused even after bypassing preflight);
- the live current directory is the recorded `workingDirectory` Session
  projection value, agrees with `ctx.workingDirectory.get(session)`, and is not
  substituted by `defaultDirectory` or `process.cwd()`. A missing/null state,
  unreadable projection, a non-local `workingDirectory.host(session)`, or a
  directory change to B fails closed with `WORKSPACE_BINDING_MISMATCH`;
- in 0.4, every directory of the followed session environment's **turn member
  list** also maps uniquely to the fixed project. The member list is selected
  at the turn's first `agent/pre-step` (`step === 1`, after the base
  `session-environment` update) and kept for later steps of that turn; the next
  turn's first step rebuilds it. A different project, unregistered/nonexistent
  directory, an additional-path ambiguity, or an unresolvable followed
  environment is refused;
- the real-path registry is re-read at call time. A→A, A→A2 (same project alias),
  reorder and post-removal A-only environments are allowed; A→B and A→B→A allow
  only the A steps, with the B step refused. A removed directory that is still
  in the current **turn's** member list is not hidden in later steps; a
  directory added mid-turn is not effective until the next turn's first step.
  Turn and step must be positive safe integers; zero, negative, fractional,
  missing or non-finite values are invalid, and `step === 1` without a valid
  positive turn is not a first step. A missing first step, stale previous-turn
  snapshot, malformed turn/step, or a changed environment projection id fails
  closed and does not fall back to the live registry. `MAIN_SESSION_REQUIRED`
  remains first for non-main writes.

`agent/pre-step` is the Host hook for the turn-boundary environment snapshot;
the current directory, host, real paths, registry mapping and identity are still
rechecked on every call (no whole-workspace cache). B2's external four-item
turn-contract test is 4/4 (B1 was 2/4).
`workspaceRegistry` is optional and may be unavailable when the guard plugin is
applied; it is read at the turn's first pre-step. The 0.4 default headless composition
has no workspace registry and a null environment, so it stays single-directory;
0.3 has no `session-environment` projection, so DSH-03 multi-directory is not
applicable to 0.3. Unknown or unreadable environment state is a closed gate, not
an implicit single-directory session.

**Startup preflight.** `preflight.mjs` keeps `--session-cwd` and accepts repeated
`--additional-cwd` for other effective directories known at startup; all supplied
paths share the same fixed-project/alias validation. It is an early check only;
the call-time Host gate remains the enforcement.

**Isolation and limits.** B1 was verified natively on both hosts in fresh
isolated homes/profiles/synthetic libraries; see the local B1/DSH-04–05 handoff
receipt. A native DSH scenario with a missing/unparseable live current directory
is not constructible (the host recovers/rejects it before the call); that and a
real remote execution host remain component/fail-closed cases. Guard-only prefix
mode (no managed server and no trusted binding) remains identity-only.
