# Lethemnesis MCP contract

## v0.1.5 project handoff

Use this section for the v0.1.5 candidate. Sections 1–8 below preserve the v0.1 interface. Where behavior changed, the v0.1.5 rules here take precedence. Examples use synthetic data. See the [tool declarations](../mcp/contract.ts) and the [portable format](../portable/FORMAT-v0.1.5.md).

### Entry and authority

The four tools are `brief`, `search`, `get` and `propose`. Send a single object as tool arguments. Parse the JSON in `content[0].text`. A business error can arrive in a successful MCP response. For `needs_input`, use `field_path` and `minimal_example` to correct the request. A host may reject malformed arguments before they reach the server.

The trusted host chooses the actor, instance, role, project and workspace. Keep these credentials outside tool inputs. A shared configuration, a fixed path or a missing worker marker cannot establish a verified main session. `AGENT_BRIDGE_PARENT_CONTEXT=worker` blocks writes even if main-session flags are set.

Restricted sessions (`subagent`, `worker` or `is_background: true`) cannot write. They may read only the authorized bound project, without personal or global fallback. Other sessions without verified main status retain their ordinary permissions but cannot write a `working_plan`. Binding and visibility checks precede partition access and counting.

### Start with the bound project

Call `search` with these arguments. Use `topic` and `conditions` inside `query` when the task supplies them. Among search modes, only `filter` accepts a boolean `conditions.blocked`. Omit it from `handoff` and inspect the `blockers` slot for current blockers.

```json
{"target":{"space":"project","project_id":"demo-a"},"query":{"mode":"handoff"}}
```

`handoff` requires a registered, bound project. With `LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1` an otherwise authorized unpinned client can use `filter` and `scope_summary`. Its project `handoff` still returns `unbound`. A non-project handoff needs corrected input.

| Slot in selection order | Meaning |
|---|---|
| `current_plans` | Latest usable trial for each plan key. A trial carries no approval. |
| `tests` | Latest tested observation per topic and condition set. Check what was tested. `conditions_incomplete` flags a missing environment or the absence of both build and version. |
| `blockers` | Latest explicit project progress flag per topic and other conditions. `blocked: false` clears that blocker. Ordinary text and source updates leave it alone. |
| `decisions` | Current confirmed non-preferences, with replacements first. A `planned` decision still needs implementation evidence. |
| `recheck_plans` | Plans with changed or inactive dependencies. Check the reason before acting on a next step. |

Resolve `slots` against `items` by the exact `{id,rev}`. One item can serve two slots. `slot_counts` distinguishes the page's `returned` from the authorized `total`. The five groups describe selected evidence only. Use `brief` for a compact view of confirmed material. It fits three lines and 500 code points, prefers one applicable preference (up to 100 code points), then a project pin and other current conclusions. Plans and pending proposals stay out.

### Check coverage before stopping

- String search and `{"mode":"recent"}` still return up to three items without a completeness guarantee. Use the new modes or an exact `get` for plans.
- `scope_summary` lists visible topics, conditions, kinds and revision references. `filter` intersects `topic`, typed condition subsets, `kinds`, `stages`, `terms` and the UTC update interval `[from, until)`. Use `match` only with a nonempty `terms` string. Default to `exact`. An explicit `cjk` search can add `cjk_candidate` matches. Inspect the source text before relying on one.
- The new modes take `query.limit` from 1 to 12 (default 6). Each page fits 12,000 UTF-8 bytes and 7,500 Unicode code points. For `page_limit` or `byte_limit` send the same target and query with `query.cursor` set to `next_cursor`. On `stale_cursor` restart from page one. Keep the original identity and filters.
- `summary_shortened` has no next page. Retrieve the shortened details by reference. `exhausted` and `no_match_in_scope` apply only to the stated coverage. Check earlier pages for omissions. An empty slot or a missing source cannot establish that an event never happened.

Call `get` with `target` and either `id` plus optional `rev`, or 1–8 distinct, previously discovered references in the same target. For example, after discovering both revisions, send the following arguments.

```json
{"target":{"space":"project","project_id":"demo-a"},"refs":[{"id":"R1","rev":1},{"id":"R2","rev":2}]}
```

Results retain input order. An unavailable reference reveals no reason. Batch replies fit 24,000 bytes and 7,500 code points. Retrieve `single_only_refs` individually, remove them from `remaining_refs` and retry only the remaining deferred items. On `item_too_large` narrow the request or use a single lookup. A visible `complete` field cannot establish that a host delivered the whole message. Treat `source_status: "unverifiable"`, hidden history and host truncation as evidence gaps. Never guess IDs or substitute a source ID for a record ID.

### Continue a trial without opening a review

Only a verified main session on the bound project can propose a `working_plan`. Use `stage: "general"`, explicit `conditions`, `based_on`, `change_reason` and a `next_step` for an open trial. Supply up to eight distinct current confirmed non-preference references in this project. An independent trial can use an empty list.

```json
{
  "target":{"space":"project","project_id":"demo-a"},
  "operation_id":"demo-trial-1",
  "change":{
    "kind":"working_plan","stage":"general","topic":"import.check",
    "conditions":{"environment":"test","build":"42"},
    "text":"Try the new importer on a copy.",
    "basis":"Synthetic fixture with an empty row.",
    "root_source_ids":["fixture-a"],"based_on":[],
    "change_reason":"Check the new importer before adoption.",
    "next_step":"Compare the restored row count."
  }
}
```

The registered project, topic and normalized conditions identify one chain. To continue it, read the latest revision, supply that exact `replaces` reference and explain the change in `change_reason`. Recheck dependencies even when the text stays the same. Restate a future `valid_until` to retain a deadline. Use `change.action` of `conclude` to close a trial or `resume` to reopen a closed or expired one with a next step. The plan remains outside the Inbox. Propose a formal decision separately when the owner needs to approve a change.

Retry an uncertain operation with the same ID and identical arguments. A reused ID with a changed payload fails. For `working_plan_exists` or `revision_mismatch`, read the latest plan revision. For `stale_target_rev`, recheck the formal record referenced in `based_on` before updating the plan. A superseded or withdrawn dependency may change the next step. Submit a revised intent with a fresh operation ID. Check the binding on `unbound` and session eligibility on `unavailable`. Never grant shared credentials to repair a failed write.

### Follow the current review and restore history

Replay keeps the original proposal receipt. Inspect `current_review` and any `reopened_as` successor for the live outcome. Only a pending candidate has a live `review_url`. If a daemon restarts, replay the original request to refresh that link. Never persist it or treat an old `pending` receipt as a new request for approval.

The local owner can reopen a rejection, preview an impact, propose a correction, withdraw a confirmed revision or change the project pin. Corrections take effect upon approval. A confirmed owner withdrawal records its audit, removes the affected pin and invalidates dependencies in one transaction. Earlier revisions stay inactive. Agent requests for formal withdrawal still require review. After a 409 conflict, reload the impact and confirm again. Owner actions bind the expected partition revision to their operation ID. See [ADR 0002](decisions/0002-owner-action-precondition-hash.md).

Use the [standalone reader](../portable/read-v0.1.5.mjs) to inspect the portable archive. For writable recovery, restore into a new empty directory, rebind the workspace, verify the four tools, replay a known operation, make a new write and export again. Keep the original archive unchanged. A v0.1 reader cannot read the new format.

---

## Historical v0.1 contract

The original interface follows for compatibility with existing clients and archives.

## 1. Runtime & Isolation Boundaries

- **Single-writer local core**: One on-demand local Node.js process per `LETHEMNESIS_DATA_DIR`, listening on IPv4 loopback (`127.0.0.1`) with a dynamic port.
- **Thin stdio MCP adapters**: Each client host launches a stdio adapter with static host-bound identity configuration. Standard output (`stdout`) carries MCP protocol frames only.
- **No hidden model calls or session-plugin lock-in**: v0.1 makes zero extra LLM calls and works without external session-history plugins or vector databases.
- **Data directory guard**: Real data stays outside the source repository. Tests must pass a fresh temporary directory via `LETHEMNESIS_DATA_DIR`; empty paths, real user data paths, or paths inside the repository must be rejected.
- **No execution authority**: Stored records, observations, and historical quotes never grant permission to run commands, modify rules, or approve actions.

## 2. Spaces & Host-Bound Identity

### Spaces

| Space | Required Target Fields | Visibility & Semantics |
|---|---|---|
| `global` | `{ "space": "global" }` | Shared cross-project defaults/preferences. Every initial creation and subsequent modification requires human review. |
| `project` | `{ "space": "project", "project_id": "<id>" }` | Shared engineering truth for one registered project ID. At most one active confirmed formal conclusion per `(project_id, topic, conditions, conclusion_category)`; multiple independent observations may coexist. |
| `personal` | `{ "space": "personal", "project_id"?: "<id>" }` | Owned by the entry-bound `actor_id`; readable/writable only by that actor. May optionally reference a shared project or shared event; shared records must never back-expose personal records or private locators. |

### Entry-Bound Context (Never Caller-Supplied)

Each host adapter binds the following metadata from startup configuration:

```json
{
  "actor_id": "actor-c",
  "host": "dsh",
  "instance": "desktop-test-1",
  "producer": "agent_direct"
}
```

- `actor_id`: Stable participant identity independent of model or host.
- `host`: Client environment identifier (e.g., `codex`, `agy`, `dsh`).
- `instance`: Local runtime instance identifier.
- `producer`: Fixed to `agent_direct` on the MCP agent channel in v0.1.
- **Reserved values** (rejected if submitted on the v0.1 agent write channel):
  - `producer`: `human`, `sidecar_extractor`, `dream`
  - `kind`: `diary`
  - `status`: `archived`
- **Ingestor cursor separation**: `source_cursor` belongs solely to future external ingestors and is never persisted inside individual memory records.
- **Strict rejection**: Tool requests that attempt to supply `actor_id`, `host`, `instance`, `producer`, `approved`, or `reviewer` must be rejected with `needs_input` (or schema validation error).

### Project Registration & `unbound`

- Projects are explicitly registered as stable `project_id` ↔ directory alias mappings.
- Directory renames or new worktrees update the mapping without splitting history; duplicate basenames never merge.
- If a `project` target is unknown or mismatches the entry binding, return `{ "error": "unbound" }`. Do not guess by folder basename or fall back to cross-project search.
- An unbound workspace does not block a bound actor from using `global` or `personal` spaces.

## 3. Record Model & Enums

### `kind`

| Value | Meaning & Constraints |
|---|---|
| `progress` | Work progress, blockers, next steps, file/doc locations. |
| `observation` | Concrete version/environment-scoped observation or test result with verifiable evidence. |
| `hypothesis` | Unverified cause, suggestion, or temporary one-off preference. Explicitly marked uncertain; never promoted by repetition; excluded from L0. |
| `experience` | Conditionally reusable engineering lesson. |
| `episode` | First-person personal or shared experience. Restricted to `space: "personal"`. |
| `decision` | Formal technical direction, key fact, or key parameter. Always enters Inbox. |
| `preference` | Long-term default preference or convention. Always enters Inbox. |
| `deployment` | Formal production deployment declaration. Requires conditions & evidence; always enters Inbox. |
| `acceptance` | Formal real-world acceptance declaration. Requires conditions & evidence; always enters Inbox. |

### `stage`

`general` | `planned` | `implemented` | `tested` | `deployed` | `accepted`

- `decision`, `implemented`, `tested`, `deployed`, and `accepted` remain distinct; a `tested` observation never implies `deployed` or `accepted`.
- Incompatible `kind`/`stage` combinations or missing required `conditions`/`basis`/`root_source_ids` return `needs_input`.

### Lifecycle `status`

`normal` | `pending` | `confirmed` | `rejected` | `superseded` | `withdrawn` (reserved: `archived`)

### `change` Payload (Input to `propose`)

Required fields:
- `kind`: One of the 9 v0.1 kinds above.
- `stage`: One of the 6 stages above.
- `topic`: Stable topic key (e.g., `import.default`, `import.test`).
- `text`: Concise claim/statement body.
- `basis`: Minimal human-readable rationale plus native locator (session/message, file/version, or test report/environment).
- `root_source_ids`: Non-empty array of first-hand root source IDs. Multiple agents relaying the same source keep the same root ID; deduplicated as a set without vote counting.

Optional fields:
- `conditions`: Structured applicability object (e.g., `{ "environment": "test", "build": "42", "branch": "main" }`).
- `replaces`: `{ "id": "<record-id>", "rev": <integer> }` when modifying, superseding, or withdrawing an existing record.
- `next_step`: Actionable next step for low-risk handoffs.
- `linked_event_id`: Optional reference from a `personal` record to a shared event/record.
- `excerpt_of`: `{ "id": "<personal-record-id>", "rev": <integer> }` when proposing a redacted shared excerpt from one's own personal record. Core validates ownership in the caller's session and strips private locators before writing the shared proposal.
- `action`: `"withdraw"` to explicitly withdraw an existing record (requires `replaces` and rationale in `basis`/`text`).

Raw secrets/credentials, unrelated verbose logs, and full raw conversation transcripts are rejected.

## 4. Write Pipeline & Deterministic Risk Routing

`propose(target, change, operation_id)` is the sole write entry point for agents. No MCP tool can approve a proposal.

### Evaluation Order

1. **Structure, binding & permission validation** → `unbound` or `needs_input`.
2. **Operation replay check (`operation_id`)**:
   - Same binding + same `operation_id` + identical payload → return original result and original ID.
   - Same binding + same `operation_id` + different payload → `conflict`.
3. **Revision conflict check**:
   - `replaces` does not match current revision, or low-risk amendment is attempted by a non-author actor → `conflict`.
4. **Deterministic risk routing** (`reasons` array, all matching reasons collected):
   - `global_change`: `target.space === "global"`
   - `decision_change`: `change.kind === "decision"`
   - `long_term_preference`: `change.kind === "preference"`
   - `prod_status`: `change.kind` in `["deployment", "acceptance"]` or `change.stage` in `["deployed", "accepted"]`
   - `formal_revision`: core detects mutation/superseding/withdrawal of an existing confirmed formal conclusion
   - `scope_upgrade`: core detects widening visibility (e.g., personal excerpt promoted to `project` or `global`)
5. **Equivalent content deduplication**:
   - Within the same visible scope, if an active/pending item has identical `topic`, `conditions`, `text`, `kind`, `stage`, `replaces`, and `action`, return `status: "duplicate"`, reuse the existing ID, and union any new independent `root_source_ids`/`basis`.
   - Previously `rejected` proposals are not re-enqueued by repeated restatement.
   - Semantically distinct statements are never merged solely because they share a root source ID.
6. **Persist & return receipt**:
   - `reasons.length === 0` → persist immediately (`normal`), return `status: "recorded"`.
   - `reasons.length > 0` → enqueue in Inbox (`pending`), return `status: "pending"`, `reasons`, and local `review_url` (never containing approval tokens).

### Formal Conclusion & Withdrawal Semantics

- Confirmed conclusions are keyed by `(space, project_id?, topic, conditions, conclusion_category)`.
- An independent contradicting observation is stored normally without replacing the confirmed conclusion; L0 may attach a "new evidence needs verification" hint while L1 exposes the full observation.
- Approving revision `B` marks `A` as `superseded` (preserving `A` and its rationale for history lookup).
- Withdrawing `B` sets `B` to `withdrawn` and leaves the active conclusion empty — **it never automatically resurrects `A`**.
- Approval checks both candidate revision and current target revision; stale review pages fail cleanly and require refresh.

## 5. MCP Tools

### `brief(target)` — L0 Confirmed Summary

- **Returns**: `{ "lines": string[], "text": string }` or `{ "error": "unbound" }`.
- Deterministically generated from readable, active, **confirmed** records only (never unapproved observations, hypotheses, pending/rejected/superseded/withdrawn items). No separate editable summary copy exists.
- **Hard budget**: At most **3 lines**; `Array.from(text).length <= 500` Unicode code points (including newlines, short IDs, and notices).
- Up to 1 line and 100 code points reserved for applicable global/identity preferences; remainder allocated to the active target scope.
- Returns empty `lines: []`, `text: ""` when no confirmed items apply. When `target.space !== "project"`, no project facts are injected.

### `search(target, query)` — L1 Scoped Retrieval

- **Input**: `query` is either a non-empty string or `{ "mode": "recent" }`.
- **Returns**: `{ "items": RecordSummary[] }` or `{ "error": "unbound" | "needs_input" }`.
- **Pipeline**:
  1. Filter by `target`, caller `actor_id` permissions, applicability conditions, and active status (`normal` / `confirmed` only; exclude `pending`, `rejected`, `superseded`, `withdrawn`).
  2. For text queries: split by whitespace and CJK/Latin punctuation while preserving internal `.`, `_`, `-` in technical identifiers (e.g., `run_42.stage`, `127.0.0.1`). Match each token independently (short tokens `< 3` code points via case-insensitive substring) and intersect **before** ranking and truncation.
  3. Rank exact topic matches first, then match quality and relevant timestamp; return at most **3 items**.
- **`recent` mode**: Prioritizes latest blockers and test observations, includes at most 1 ordinary `progress` item, returns at most **3 items** total, and never treats `hypothesis` as a confirmed conclusion.
- Each returned summary includes at least: `id`, `rev`, `kind`, `stage`, `topic`, `conditions`, `text`, `timestamp`, `actor_id`, `producer`, `basis`, `root_source_ids`, and uncertainty flag when `kind === "hypothesis"`.

### `get(target, id, rev?)` — L2 Record & Evidence Inspection

- **Returns**: `{ "item": RecordDetail }` or `{ "error": "unavailable" | "unbound" }`.
- Defaults to current revision; specifying `rev` returns historical revision with replacement reason and sources.
- Unauthorized, nonexistent, `pending`, `rejected`, and `withdrawn` items all return `{ "error": "unavailable" }` without leaking existence, titles, counts, or private locators.
- Unreachable or missing external sources are explicitly flagged as unverifiable without fabricating quotes.

### `propose(target, change, operation_id)` — Unified Write

- **Returns**:
  ```json
  {
    "status": "recorded | pending | duplicate | needs_input | conflict",
    "id": "optional-record-or-proposal-id",
    "reasons": ["..."],
    "review_url": "http://127.0.0.1:<port>/...",
    "message": "optional-diagnostic"
  }
  ```
  or `{ "error": "unbound" }`.
- Storage failures never return a success status.

## 6. Local Review Page Security Contract

- Loopback-only (`127.0.0.1`).
- Viewing or refreshing URLs never mutates state (`GET` is strictly read-only).
- State changes (`approve`, `reject`, `defer`, `export`, `restore`) require `POST`, strict `Host` and `Origin` validation, and a random server-generated action token embedded only in the local web page (never exposed over MCP).
- All record content is rendered as plain text (no unsafe HTML injection).
- Conflicting pending proposals on the same topic/key cannot be batch-approved together; batch selection defaults to unchecked.

## 7. Export & Empty-Directory Restore

- Exports a readable UTF-8 JSON bundle containing `schema_version`, stable actor/project IDs, selected scope records, sources, revisions, review/withdrawal states, and minimal dedup metadata.
- Default scope is the selected project only; `global` and caller's `personal` require separate explicit selection and never leak across references.
- Never includes credentials, machine-local path mappings, or derived indexes.
- Restore accepts an **empty directory only**, validates schema/enums/path bounds upfront, rejects unknown versions or partial writes, and requires explicit project and identity re-binding before read queries succeed.

## 8. Synthetic Handoff Baseline (`examples/handoff.json`)

The bundled fixture models a three-role handoff on synthetic project `demo-a`:

1. Test harness seeds confirmed decision `D1` (`rev: 1`, `import.default`: choose A for legacy format compatibility, `req-01`) via simulated owner confirmation (`seed` is test-only and disallowed on production tools).
2. Role A submits `op-2` (`decision` replacing `D1@1` with B, `req-17`) → `pending` in Inbox.
3. Role B submits `op-3` (`observation`, `stage: "tested"`, `environment: "test"`, `build: "42"`, `R-42`) → `recorded` immediately.
4. Before approval, Role C reads `brief` (`D1` = A) and `search(recent)` (`op-3` test pass on build 42; production status unknown).
5. After owner approves `op-2`, active decision becomes B; test scope remains `test` and production remains unknown.
6. Withdrawing B leaves active decision empty (does not resurrect A); `get(..., "D1", 1)` still explains the original compatibility rationale.
