# Lethemnesis development rules

- Read CONTRIBUTING.md before editing. Confirm the checkout, branch, base SHA and assigned files. Each task has one writer and its own linked worktree, dependencies, temporary data and ports.
- Use work/<version>/<codex|agy|dsh>/<task> from current origin/dev. Never edit in the main or dev checkout, switch another agent's branch, or clean another checkout. Coordinate schema, storage and lockfile changes first.
- This repository is public. Only synthetic test data is allowed. Never publish real memory, bindings, machine identifiers, user paths, tokens, raw logs or private conversations, including in PRs or CI output. Never run tests against production data.
- Push reviewed checkpoints to the named task branch. Use a draft PR to dev for unfinished work. State the writer, reviewer, base, tested SHA, results and open risks. Do not approve your own work on behalf of another agent.
- The designated integrator merges one passing PR at a time, with a merge commit. No direct or force pushes to dev or main. Only an explicitly accepted release may move from dev to main. Never create a release or tag without owner approval.
