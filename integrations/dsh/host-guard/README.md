# Lethemnesis DSH host guard

A DSH Host bundle that supplies the **trusted main-session qualification** required by
`working_plan` writes (D2 §2.2 / H01). It is deliberately not an MCP tool argument or an
MCP schema option: the model never sees or supplies it.

DSH gives every agent in a profile the same Host-global MCP server and adapter process.
Subagents inherit the parent preset, and `subagent_fork` also inherits it. Static
`actor_id` / `instance` / `producer` env therefore cannot prove a main session.

The guard is a Host plugin (`ctx.tools.guard`) that runs after policy/approval and
**before** tool dispatch. It derives the session from DSH's live
`exec.agent.session.header`:

- trusted main: a valid Session header (`id`, numeric `version`) **and a present
  `agent.id` equal to `header.id`**, no `origin`, no `parentSession`, not `isSeeded`,
  and effective delegation depth 0. A missing or mismatched Agent id is unknown.
  Desktop root sessions write `delegationDepth:0`; headless roots omit that optional
  field and DSH's own `delegationDepthOf` treats a valid root header as top-level.
  Runtime `agent.options.subagentDepth` can only deepen, never lower, the depth.
- everything else (subagent, side, rewind, missing header/id/version, runtime
  `subagentDepth` > 0, unknown caller) is not trusted main: `brief` / `search` /
  `get` remain allowed, any write tool such as `propose` is denied with
  `MAIN_SESSION_REQUIRED`. An absent header is never turned into depth 0.

When `server` is configured the plugin also registers the MCP entry with
`ctx.mcpManager.register(...)`. The registration belongs to this plugin's lifetime:
removing or disabling the guard removes the main-verified entry too, so a guard-less
main entry is not left running. The plugin's frozen env adds
`LETHEMNESIS_SESSION_ROLE=main` and `LETHEMNESIS_MAIN_SESSION_VERIFIED=1`, which the
MCP adapter only reads from startup env. The merged MCP entry also keeps its
`AGENT_BRIDGE_PARENT_CONTEXT=worker` write-denial precedence and strict boolean
parsing; this guard does not bypass those core gates.

## Install

Copy the checkout to a trusted local location (do not install from a shared repo path
you do not control), then install this directory as a DSH local bundle with
**Plugins → Add plugin** or the DSH `plugin_manager` `install_bundle` action.

The bundle's default patch is guard-only for the `mcp__lethemnesis__` prefix. For the
main-only managed entry, override the row config in the profile's
`cordis.patch.yml` with your local paths (the values below are placeholders):

```yaml
- id: lethemnesis-host-guard
  config:
    server:
      serverName: lethemnesis
      command: 'C:\Program Files\nodejs\node.exe'
      args:
        - '<lethemnesis-checkout>\mcp\stdio.ts'
      cwd: '<lethemnesis-checkout>'
      env:
        LETHEMNESIS_DATA_DIR: '<data dir, never inside the checkout>'
        LETHEMNESIS_ACTOR_ID: '<stable DSH actor id>'
        LETHEMNESIS_INSTANCE: '<runtime instance>'
        LETHEMNESIS_WORKSPACE_DIR: '<registered project workspace>'
```

The plugin forces `LETHEMNESIS_HOST=dsh`, `LETHEMNESIS_PRODUCER=agent_direct`,
`LETHEMNESIS_SESSION_ROLE=main`, and `LETHEMNESIS_MAIN_SESSION_VERIFIED=1`; do not add
those to a general shared MCP row. A non-empty `LETHEMNESIS_WORKSPACE_DIR` or
`LETHEMNESIS_PROJECT_ID` pin is required. Do not put credentials or private data in
this patch example or in public evidence.

The guard prefix is derived from `server.serverName` (`mcp__<serverName>__`), so an
aliased server name is guarded automatically. The optional `toolPrefixes` list appends
extra prefixes when a site has more than one alias; only configure prefixes whose
entries are also under your control.

## Verification outline (H01)

Test with a fresh temp data directory and synthetic project only:

1. main session: `propose` a `working_plan` in the pinned project → `recorded`;
2. `subagent`, `subagent_fork`, and a child via an aliased `serverName` → write denied
   with `MAIN_SESSION_REQUIRED`, reads still work; no new record/review receipt;
3. an unverified entry without the host-forced fields → `unavailable` for
   `working_plan`; a `session_role=worker` / `is_background=1` contrast entry →
   `unavailable` for all writes whereas reads may still succeed;
4. target project registered at a different workspace than the entry pin → `unbound`;
5. remove/disable the bundle → the managed main entry disappears with the guard.

## Limits

- A real DSH worker-role session is not available in this desktop profile; worker and
  background rejection is verified through the core's accepted role bindings on
  controlled contrast entries plus unit tests.
- The current desktop profile has no PTC root tool. The shared pipeline guard is
  expected to cover nested calls (the evaluation is independent of `exec.parent`), but
  live PTC nesting was not exercised.
- No-read recovery after a spill is a model-side judgment (see
  `integrations/dsh.md` H02 notes); this bundle does not grant filesystem access.
- Removing the bundle withdraws the managed entry; an HMR race under concurrent tool
  calls during reload has not been stress-tested.
