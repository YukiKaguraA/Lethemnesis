# 0001 — Preserve development history on separate branches

Accepted for project development.

Three local clients can change overlapping files. Sharing one checkout risks mixing the index and losing the origin of a change. Version-only snapshots also lose failed experiments and the evidence behind design choices.

Use one worktree per task, named remote checkpoints, PRs into dev and owner-accepted releases into main. Keep merge commits for first-parent history. The initial rescue snapshot preserves mixed work without attributing individual edits to a particular client.

The cost is extra checkouts, installations and integration runs. A shared account cannot supply independent approvals. Record the reviewing role and tested commit. Revisit approval rules when independent accounts are available.

Public Git history is for source and synthetic evidence only. Store private operational backups separately. Keep key decisions in Git because cloning does not recover PR discussions or hosted logs.
