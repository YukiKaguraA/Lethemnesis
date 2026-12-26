# Lethemnesis (漓铭)

Local-first, model-agnostic long-term memory core for one or more AI agents.

Lethemnesis separates **shared engineering facts** (single source of truth with provenance, revisions, and human review for high-risk changes) from **independent per-actor experiences** (`global` / `project` / `personal` spaces). It runs locally over UTF-8 JSON originals with direct record search, thin stdio MCP adapters, and a loopback-only review page. The core requires no external model calls in v0.1.

Chat frontends, task dispatchers, swarms, and cross-device orchestration are out of scope and belong in separate higher-level projects consuming this core.

Experimental MIT software, provided as-is with no support commitment. See [contributing](CONTRIBUTING.md) for the development workflow. Please keep private data out of public reports.

## Data Isolation

Real memory data **must live outside this source repository** (configured via `LETHEMNESIS_DATA_DIR`, e.g., an external local directory). Automated tests must always point `LETHEMNESIS_DATA_DIR` to a fresh isolated temporary directory and fail closed if the variable is empty, points to a real user data directory, or points inside the repository.

## Development & Verification

Baseline verified on Node.js `v26.4.0` (native erasable TypeScript execution + `node:test`). Minimum supported Node.js version will be confirmed during compatibility testing.

```powershell
$env:LETHEMNESIS_TEST_MODE = '1'
$env:LETHEMNESIS_DATA_DIR = (New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())) -ErrorAction Stop).FullName
npm ci --ignore-scripts --no-audit --no-fund
npm run typecheck
npm test
```

The [v0.1.0 acceptance summary](docs/acceptance.md) documents the seven synthetic checks on implementation commit `404ce08`. The release tag adds documentation and synthetic evidence only.

## v0.1 Layout

- `docs/contract.md` — Locked MCP tool contract, data model, risk routing, and error semantics.
- `examples/handoff.json` — Synthetic multi-agent handoff fixture.
- `core/` — Pure types, risk policy, revision reducer, single-writer JSON store, transfer, search, and L0 brief builder.
- `server/` & `mcp/` — On-demand single-instance local loopback HTTP core and thin stdio MCP adapter.
- `web/` — Zero-build native HTML/CSS/JS local review and transfer page.
- `integrations/` — Per-host configuration guides and binding instructions.
- `tests/` — Automated unit, integration, and acceptance tests.

## License

MIT — Copyright (c) 2026 YukiKaguraA. See [LICENSE](LICENSE).
