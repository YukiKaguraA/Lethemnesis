# v0.1.5 storage and write-path review

Reviewed production snapshot `65d82ccb4bcc3fac6a1d77dae53b9d11af32422b` with Node.js 26.4.0 on 2026-12-26. The review branch adds synthetic tests only. The original suite passed 99/99. With the six new checks, type checking passed and the suite reported 102 passes and 3 failures. Do not merge this checkpoint while it reproduces the failures.

## Reproduce

Use a clean worktree and the isolated test environment in [CONTRIBUTING.md](../CONTRIBUTING.md). Run `npm run typecheck`, then `node --test tests/owner-receipts-v015.test.ts tests/working-plan-race-v015.test.ts` and `npm test`.

- The race has two writers start at the same plan revision. One succeeds and the other gets a revision conflict. After a fresh read, the second writer advances the same chain. An exact replay at expiry returns the saved response, a subagent cannot replay it, and a normal edit cannot renew an expired plan. This is a storage and reducer test with synthetic callers. Native host authentication needs separate evidence.
- A clean pin, restore and retry agree. A stale payload checksum is rejected before any destination write.
- D03 fails for two internally inconsistent archives with valid byte counts and digests. The pin result names a different confirmed record, or the result of an approval says rejected. Both the standalone reader and native preflight accept them. Native restore writes the partition and registry. In a follow-up pin retry the state still named D1 while the replay returned D2. Validate each stored result against the corresponding action, target, proposal and event at the time of the action. Preserve valid historical outcomes when a later action changes the current state.
- The owner retry check fails when only the explicit partition precondition changes under the same operation ID. Retrying the identical body after a revision change must succeed. A different body under that ID must report `operation_payload_mismatch` before evaluating current preconditions. Changing the target already gives this conflict. Review compatibility with existing receipt digests before changing the canonical input.

## D05 isolated replay

The separate synthetic scale run checked each original source digest before and after the run, all upgraded records in order, cold versus warm query bodies, transactional append, retry, deduplication, working plan, pin, loopback review state, portable export, standalone read and a second native restore. For all tiers the exported payload digest and restored logical digest matched the earlier run. Final partition revision was 5. The external scale harness and corpora are not part of the unit test command.

| Records | Cold query and full upgrade comparison (ms) | Warm query (ms) | Sampled process RSS (MiB) |
| ---: | ---: | ---: | ---: |
| 1,000 | 99.155 | 13.504 | 252.719 |
| 10,000 | 826.993 | 38.516 | 642.707 |
| 100,000 | 7016.793 | 317.610 | 2637.211 |

These numbers come from one run. Cold timing includes a full comparison with the legacy partition, and RSS includes the harness. This run exercised the existing read APIs and the local review state endpoint. It does not establish latency guarantees, new read-mode coverage, browser acceptance or native cross-host handoff.
