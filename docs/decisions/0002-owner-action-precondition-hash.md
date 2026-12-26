# 0002 — Bind `expected_partition_rev` into owner action payload hashes and record pre-release v0.1.5 dev-archive boundary

Accepted for `v0.1.5` integration (`work/v0.1.5/agy/b12-fixes`, PR #4).

## Context

In the initial `v0.1.5` development snapshot (`dev@65d82cc`), `hashOwnerActionPayload` in `core/reduce.ts` omitted `expected_partition_rev` from the canonical owner request digest. Independent review (PR #2, `98c85ac`) showed that reusing an existing `owner_operation_id` after a partition advanced—while changing `expected_partition_rev` from the original precondition (e.g., `16`) to the new revision (`17`)—replayed the original success receipt instead of returning `operation_payload_mismatch`.

## Decision

1. **Include `expected_partition_rev` in the canonical digest for every owner action** (`approve`, `reject`, `batch`, `reopen`, `correct`, `withdraw`, `pin`, `unpin`, implemented in `f79c458`). Exact retries that repeat the original `expected_partition_rev` still replay idempotently after `partition_rev` advances; reusing the same `owner_operation_id` with a modified `expected_partition_rev` or target fails closed with `operation_payload_mismatch` and zero state mutation.
2. **Do not fall back to precondition-less digest matching on mismatch.** Silently retrying a hash mismatch without `expected_partition_rev` would defeat the exact precondition-binding guarantee required by D2 §5.3.

## Compatibility boundary for unreleased `dev@65d82cc` development archives

- **Official `schema_version: "0.1"` archives**: Completely unaffected. Legacy `0.1` archives contain no `owner_actions` ledger and upgrade cleanly under the existing `0.1 -> 0.1.5` migration path.
- **Unreleased `v0.1.5` development archives generated before PR #4 (e.g., at `dev@65d82cc`)**:
  - Still pass archive preflight (`portable/read-v0.1.5.mjs`, `readAndValidatePortableArchive`) and restore (`restorePortableArchive`) without mutating persisted data.
  - Because historical `owner_actions[*].payload_hash` values in those pre-PR-#4 development archives were computed without `expected_partition_rev`, replaying one of those pre-PR-#4 `owner_operation_id` keys against post-PR-#4 reducers returns `operation_payload_mismatch` (leaving partition state untouched) rather than replaying the historical receipt.
- **Handling policy**:
  - Regenerate unreleased `v0.1.5` development fixtures/archives from `f79c458` (or after PR #4 merges to `dev`) when testing cross-restore owner-action replay.
  - If any pre-PR-#4 development archive ever must be retained with replay continuity across that boundary, introduce an explicit, provenance-tagged migration rather than relaxing live `payload_hash` checks.
