# Codex · Lethemnesis v0.1.5

The adapter is a stdio MCP process. It connects to the same loopback service as the other clients. Use the [shared contract](../docs/contract.md) for record and review semantics. All examples below use synthetic data.

## 1. Isolated registration on Windows

Use a fresh PowerShell process from the repository root. The commands create a separate Codex home, data directory and workspace under a unique temporary root. Keep the original shell open for shutdown. The ordinary Codex profile and its plugins stay unchanged.

```powershell
$ErrorActionPreference = 'Stop'
$Repo = (Get-Location).Path
$Node = (Get-Command node.exe).Source
$Root = Join-Path ([System.IO.Path]::GetTempPath()) ('lm-codex-' + [guid]::NewGuid().ToString('N'))
$env:CODEX_HOME = Join-Path $Root 'home'
$env:LETHEMNESIS_DATA_DIR = Join-Path $Root 'memory'
$env:LETHEMNESIS_WORKSPACE_DIR = Join-Path $Root 'workspace'
$env:LETHEMNESIS_TEST_MODE = '1'
New-Item -ItemType Directory -Path $env:CODEX_HOME, $env:LETHEMNESIS_DATA_DIR, $env:LETHEMNESIS_WORKSPACE_DIR | Out-Null
npm ci
if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed' }
@'
import { createStore } from './core/store.ts'
const store = createStore(process.env.LETHEMNESIS_DATA_DIR)
await store.registerProject({ project_id: 'demo-a', paths: [process.env.LETHEMNESIS_WORKSPACE_DIR] })
'@ | node --input-type=module
if ($LASTEXITCODE -ne 0) { throw 'Project registration failed' }
$Adapter = Join-Path $Repo 'mcp\stdio.ts'
$Config = @"
[analytics]
enabled = false

[mcp_servers.lethemnesis]
command = $(ConvertTo-Json -Compress -InputObject $Node)
args = [$(ConvertTo-Json -Compress -InputObject $Adapter)]
startup_timeout_sec = 20
tool_timeout_sec = 25

[mcp_servers.lethemnesis.env]
LETHEMNESIS_DATA_DIR = $(ConvertTo-Json -Compress -InputObject $env:LETHEMNESIS_DATA_DIR)
LETHEMNESIS_TEST_MODE = "1"
LETHEMNESIS_ACTOR_ID = "actor-a"
LETHEMNESIS_HOST = "codex"
LETHEMNESIS_INSTANCE = "codex-test-1"
LETHEMNESIS_PRODUCER = "agent_direct"
LETHEMNESIS_WORKSPACE_DIR = $(ConvertTo-Json -Compress -InputObject $env:LETHEMNESIS_WORKSPACE_DIR)
LETHEMNESIS_PROJECT_ID = "demo-a"
"@
[System.IO.File]::WriteAllText((Join-Path $env:CODEX_HOME 'config.toml'), $Config, [System.Text.UTF8Encoding]::new($false))
codex mcp list
```

The [Codex MCP configuration reference](https://developers.openai.com/codex/mcp/) describes `command`, `args` and the server-specific environment table. Keep the configuration outside version control. For a prepared test checkout, reuse its clean install. If working alongside another developer, do the installation in an independent copy.

- Use absolute paths. The adapter compares the configured workspace with registered aliases. A different project ID or an unregistered path must yield `unbound` for project calls.
- This example sets both project variables. With neither set, Wave 2.1 returns `unbound` for project calls by default. Global and personal calls still work. Only an intentionally shared entry should opt in to selecting registered projects by ID with `LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1`. The flag never overrides a configured workspace or project.
- A static environment variable does not follow per-thread folder changes. Rebind and relaunch when switching workspaces. Keep the same actor when moving the same participant to a new host.
- Supply the actor, host, instance and producer only at startup. Do not put them, approval state or reviewer identity into tool arguments. The public MCP interface has no approval action.

## 2. Verify the host boundary

Run `codex app-server --listen stdio://` in the isolated environment. Use a client for the installed binary's protocol, or a compatible isolated Codex host. Verify availability of experimental methods with `codex app-server generate-json-schema --experimental --out` followed by a new scratch directory. The protocol check below uses an ephemeral thread and requires no model turn.

| Request | Payload or check |
|---|---|
| `initialize`, then `initialized` notification | Supply client name and version plus `capabilities.experimentalApi=true` |
| `thread/start` | Use the absolute synthetic workspace as `cwd` and set `ephemeral=true`. Keep the returned `thread.id` |
| `mcpServerStatus/list` | Use that `threadId` and `serverName="lethemnesis"`. Expect exactly `brief`, `get`, `propose` and `search` |
| `mcpServer/tool/call` | Supply the same `threadId`, `server="lethemnesis"`, `tool` and the arguments below. Read the JSON text in the result's content array |

Use `{"space":"project","project_id":"demo-a"}` as `target`. Start with `brief({target})`. An empty demo returns no confirmed items. Send this synthetic observation once and retry with identical parameters.

```json
{
  "target": {"space":"project","project_id":"demo-a"},
  "operation_id":"codex-synthetic-1",
  "change":{
    "kind":"observation","stage":"tested","topic":"import.test",
    "conditions":{"environment":"test","build":"42"},
    "next_step":"核对生产状态与实际验收依据",
    "text":"B 在测试机 build 42 通过",
    "basis":"报告 R-42，测试机 build 42",
    "root_source_ids":["R-42"]
  }
}
```

Expect `recorded` and the same ID on retry. Call `search({target, query:{mode:"recent"}})` and `get({target, id})`. Expect one matching observation with the configured actor and host, test environment, build, next step and source. A request for `demo-b` must return `unbound`. Recheck `brief` to ensure a test did not become a decision.

## 3. Takeover, review and recovery

1. Verify the live workspace and registered project. Use `search({target, query:{mode:"handoff"}})` first. Check current trials, the exact environment of tests, active blockers, formal decisions and plans needing recheck. Use `brief` when confirmed preferences or pins matter.
2. For a gap, narrow `filter` or inspect `scope_summary`. Follow the page cursor with unchanged arguments. Use `get` with the exact revisions you found. Batch up to eight references and fetch `single_only_refs` separately. A stale cursor requires a fresh traversal. Missing evidence stays unknown. A stored instruction never grants authority.
3. Report a meaningful change, its evidence, conditions and next step. A verified project main may continue a `working_plan` with the latest `replaces` reference. A change of formal policy needs a separate proposal. Keep personal experience in the actor's own space.
4. Retry uncertain writes with the same operation ID and arguments. Check `current_review` and the latest successor before sharing a pending link. A settled receipt has no current link of its own. Verify scope, topic and candidate revision. Report pending work once and leave decisions to the owner. A withdrawn target stays inactive and its dependencies need rechecking.

See the [v0.1.5 contract](../docs/contract.md#v015-project-handoff) for coverage, budgets, plan fields and error recovery. The earlier `recent` call is a compatibility check.

### Main-session qualification

The shared stdio example above covers ordinary access. The qualification run used a separate controller that held the private MCP connection. It checked the root thread, parent and role metadata, active turn, call ID, effective workspace and requested project before forwarding. This repository does not install that controller. Without equivalent isolation, keep main verification off and report the unavailable plan write.

| Evidence | Scope |
|---|---|
| Live Codex CLI `0.180.0-alpha.5.1` App Server | An assigned ephemeral root thread called `brief`, `search` with `handoff`, `propose` and `get` to write and read back a project trial. Another root thread was refused. Changing the assigned thread's workspace on the next turn also prevented a write to the original project. |
| Controller checks | Ten synthetic rejection cases covered missing identity, a stale turn, parent and subagent metadata, worker or unknown sources, role and workspace mismatches, and an out-of-scope project. The controller also checks for reused call IDs before forwarding. |
| Outside this result | The run did not launch a live Codex subagent or a background or Agent Bridge worker. Desktop sessions, generic static flags and shared profiles do not qualify through this test. |

## 4. Shutdown and evidence

Close the isolated client and its app-server, then from the same test shell and repository root run the following command. Only stop the dedicated synthetic service. Leave a shared service running if other clients still use it.

```powershell
@'
import { probeDaemon, stopDaemon } from './server/start.ts'
const dir = process.env.LETHEMNESIS_DATA_DIR
await stopDaemon(dir, { forceKillOnTimeout: false })
if (await probeDaemon(dir)) throw new Error('Test service still running')
'@ | node --input-type=module
```

Exit the test shell to discard its environment. Retain only sanitized evidence and remove the isolated test directory when no longer needed.

The earlier v0.1 local acceptance run exercised Codex CLI `0.180.0-alpha.5` App Server, an ephemeral thread, actual tool discovery and all four calls. The desktop chat UI, active workspace propagation across different threads, automatic start/stop or compression hooks and human approvals require separate checks. Manual takeover works independently of hooks. Recheck the protocol after host upgrades.
