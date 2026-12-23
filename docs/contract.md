# Lethemnesis v0.1 Contract

Status: v0.1 Locked Interface Contract (G0 Bootstrap).  
All examples and identifiers in this document are synthetic.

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
