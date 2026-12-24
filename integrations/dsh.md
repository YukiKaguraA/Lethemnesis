# DSH Desktop binding & access

**Status:** live-verified on DSH Desktop `0.3.0-rc.5` before Wave 2.1, latest run
with the formal `core/read.ts`, `core/brief.ts` and `core/transfer.ts` modules
(see "Formal-module DSH Desktop re-run" below). All runs used a temporary
isolated entry with synthetic identity `actor-c`, a fresh temp data directory
and a pinned temp workspace directory. Each test entry was removed and the
profile restored afterward; no Lethemnesis server remains registered in the
DSH profile.

Verified against the running host, not against another DSH version:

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
`project_id` and `proposal`.

## Operation

- **First use:** open a new DSH session after the server row is loaded; the
  initial discovery is asynchronous, so wait for the four `mcp__…` tools before
  sending the first memory prompt.
- **Take over a task:** call `brief` for the registered project once, then
  `search` with `{ "mode": "recent" }` for changes; use `get` to inspect
  evidence and history.
- **Write:** propose only progress / tested observations / hypotheses as
  normal records; decisions, preferences, deployment, acceptance go to the
  owner's Inbox. Never claim a save succeeded when the tool call failed.
- **Review:** the local review page URL is returned by `propose` on `pending`;
  it must be opened by the owner. DSH exposes no approval tool.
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

### Remaining boundary

- Real AGY and Codex hosts, and the same actor across different hosts — G2
  (Codex and AGY integration owners), not part of this DSH run.
- A manual owner click on the rendered review page (this run used the same
  security API the page uses).
- Task-end, pre-compaction and Stop hook triggers — not in the v0.1 contract;
  deferred to v0.1.5 and untested.
- The Wave 2.1 default binding policy and scoped links have separate adapter
  tests. Recheck them in DSH Desktop when verifying this host on Wave 2.1.
