# Development and recovery

This is an experimental MIT project provided as-is. There is no support or compatibility commitment. Keep real user data and host configuration out of code, PRs, screenshots and logs.

## Start from the current integration branch

One writer per worktree. Agree on files, dependencies, acceptance criteria and a second reader first. Use a fresh task name for each change. Run this example in a clean PowerShell process with Node.js 26.4.0.

```powershell
git fetch origin
git worktree add --no-track -b work/vX.Y.Z/codex/example ../lethemnesis-example origin/dev
Set-Location ../lethemnesis-example
$env:LETHEMNESIS_TEST_MODE = '1'
$env:LETHEMNESIS_DATA_DIR = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())) -ErrorAction Stop).FullName
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm test
```

Use a new external temporary directory for every run and separate ports for concurrent tests. Keep only synthetic, reproducible examples. Review the staged diff and untracked paths before every commit. Push meaningful checkpoints with `git push -u origin HEAD`. Unpushed work has no remote recovery copy.

## Integrate and release

1. Open a draft PR to dev for incomplete work. Record failures, decisions and the tested commit. For changes with lasting trade-offs, add a decision record under docs/decisions/. Keep sanitized regression tests in tests/ and reproducible evidence in evidence/.
2. Merge current origin/dev into the task branch when it advances. Rerun checks and resolve feedback. A different agent records the review against the actual SHA. Roles sharing one login are not independent GitHub approvals.
3. The designated integrator checks the PR base and head SHA, then uses a merge commit after verify passes. Check the dev push run before proceeding. Preserve valuable failed experiments on named branches with a written conclusion.
4. Freeze integration for a release. Open a dev to main PR, retest and obtain explicit owner acceptance. Tag the accepted main commit only with permission. Sync main back through a PR before resuming work.

A fresh clone recovers pushed refs, not real memory, private bindings, drafts, PR discussions or CI logs. Verify refs and run `git fsck --full` in a separate checkout before using a recovery copy.
