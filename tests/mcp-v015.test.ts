import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { createStore } from '../core/store.ts'
import {
  ALLOW_GLOBAL_FALLBACK_ENV_VAR,
  ALLOW_UNPINNED_PROJECTS_ENV_VAR,
  BRIDGE_PARENT_CONTEXT_ENV_VAR,
  IS_BACKGROUND_ENV_VAR,
  MAIN_SESSION_VERIFIED_ENV_VAR,
  PUBLISHED_MCP_TOOLS,
  SESSION_ROLE_ENV_VAR,
  parseBindingConfigFromEnv,
  resolveEffectiveBinding,
  validateMcpToolArgs,
} from '../mcp/stdio.ts'
import { probeDaemon, stopDaemon } from '../server/start.ts'

const execFileAsync = promisify(execFile)
const STDIO_SCRIPT = fileURLToPath(new URL('../mcp/stdio.ts', import.meta.url))

interface ConnectedClient {
  readonly client: Client
  readonly transport: StdioClientTransport
  close(): Promise<void>
}

function makeEnv(overrides: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP']) {
    const val = process.env[key]
    if (typeof val === 'string') base[key] = val
  }
  return {
    ...base,
    LETHEMNESIS_TEST_MODE: '1',
    ...overrides,
  }
}

async function connectClient(overrides: Record<string, string>): Promise<ConnectedClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [STDIO_SCRIPT],
    env: makeEnv(overrides),
    stderr: 'pipe',
  })
  const client = new Client({
    name: `v015-mcp-test-${overrides['LETHEMNESIS_INSTANCE'] ?? 'c'}`,
    version: '0.1.5',
  })
  await client.connect(transport)
  return {
    client,
    transport,
    async close() {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    },
  }
}

function parseResultJson(res: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content
  assert.ok(Array.isArray(content) && content.length === 1)
  assert.equal(content[0]?.type, 'text')
  return JSON.parse(content[0]!.text!) as Record<string, unknown>
}

test('I01: tools/list publishes exact 4 flat object-root D2 schemas with zero outputSchema or root combinators', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-mcp-v015-list-'))
  let conn: ConnectedClient | undefined
  try {
    conn = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'v015-list-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    })

    const listed = await conn.client.listTools()
    assert.equal(listed.tools.length, 4)
    assert.deepEqual(
      listed.tools.map((t) => t.name),
      ['brief', 'search', 'get', 'propose'],
    )
    for (let i = 0; i < listed.tools.length; i++) {
      const actual = listed.tools[i]!
      const expected = PUBLISHED_MCP_TOOLS[i]!
      assert.equal(actual.name, expected.name)
      assert.equal(actual.description, expected.description)
      assert.equal(actual.outputSchema, undefined)
      assert.deepEqual(actual.inputSchema, expected.inputSchema)
      const schema = actual.inputSchema as Record<string, unknown>
      assert.equal(schema['type'], 'object')
      assert.equal(schema['additionalProperties'], false)
      assert.equal('oneOf' in schema, false)
      assert.equal('anyOf' in schema, false)
      assert.equal('allOf' in schema, false)
      assert.equal('$ref' in schema, false)
    }

    // Listing tools must remain strictly side-effect free (no daemon started).
    assert.equal(await probeDaemon(dataDir), null)
  } finally {
    await conn?.close()
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('I01: Layer-2 strict raw validation rejects invalid args with field_path + synthetic minimal_example without waking daemon', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-mcp-v015-invalid-'))
  let conn: ConnectedClient | undefined
  try {
    conn = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'agy',
      LETHEMNESIS_INSTANCE: 'v015-inv-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    })

    const secretMarker = 'synthetic-secret-do-not-echo-9988'

    const invalidReadCases: Array<{
      readonly label: string
      readonly name: 'brief' | 'search' | 'get'
      readonly args: Record<string, unknown>
      readonly expectedFieldPath: string
    }> = [
      {
        label: 'search root mode misplaced',
        name: 'search',
        args: { target: { space: 'project', project_id: 'demo' }, mode: 'handoff', query: 'x' },
        expectedFieldPath: 'query.mode',
      },
      {
        label: 'search handoff on global target',
        name: 'search',
        args: { target: { space: 'global' }, query: { mode: 'handoff' } },
        expectedFieldPath: 'target.space',
      },
      {
        label: 'search handoff with blocked condition',
        name: 'search',
        args: {
          target: { space: 'project', project_id: 'demo' },
          query: { mode: 'handoff', conditions: { blocked: true } },
        },
        expectedFieldPath: 'query.conditions.blocked',
      },
      {
        label: 'search filter match without terms',
        name: 'search',
        args: {
          target: { space: 'project', project_id: 'demo' },
          query: { mode: 'filter', match: 'cjk' },
        },
        expectedFieldPath: 'query.terms',
      },
      {
        label: 'search filter impossible calendar UTC date',
        name: 'search',
        args: {
          target: { space: 'project', project_id: 'demo' },
          query: { mode: 'filter', from: '2026-02-29T00:00:00Z' },
        },
        expectedFieldPath: 'query.from',
      },
      {
        label: 'search filter from >= until',
        name: 'search',
        args: {
          target: { space: 'project', project_id: 'demo' },
          query: {
            mode: 'filter',
            from: '2026-12-26T10:00:00Z',
            until: '2026-12-26T10:00:00Z',
          },
        },
        expectedFieldPath: 'query.until',
      },
      {
        label: 'search recent with extra limit field',
        name: 'search',
        args: {
          target: { space: 'project', project_id: 'demo' },
          query: { mode: 'recent', limit: 3 },
        },
        expectedFieldPath: 'query.limit',
      },
      {
        label: 'get with both id and refs',
        name: 'get',
        args: {
          target: { space: 'project', project_id: 'demo' },
          id: 'R1',
          refs: [{ id: 'R1', rev: 1 }],
        },
        expectedFieldPath: 'refs',
      },
      {
        label: 'get with neither id nor refs',
        name: 'get',
        args: {
          target: { space: 'project', project_id: 'demo' },
        },
        expectedFieldPath: 'id',
      },
      {
        label: 'get with duplicate refs',
        name: 'get',
        args: {
          target: { space: 'project', project_id: 'demo' },
          refs: [
            { id: 'R1', rev: 1 },
            { id: 'R1', rev: 1 },
          ],
        },
        expectedFieldPath: 'refs[1]',
      },
      {
        label: 'get with string rev (no type coercion)',
        name: 'get',
        args: {
          target: { space: 'project', project_id: 'demo' },
          id: 'R1',
          rev: '1',
        },
        expectedFieldPath: 'rev',
      },
      {
        label: 'brief with extra root key',
        name: 'brief',
        args: {
          target: { space: 'global' },
          extra_flag: true,
        },
        expectedFieldPath: 'extra_flag',
      },
    ]

    for (const c of invalidReadCases) {
      const res = await conn.client.callTool({ name: c.name, arguments: c.args })
      assert.notEqual(res.isError, true, `${c.label}: must be normal MCP result, not isError`)
      const json = parseResultJson(res)
      assert.equal(json['error'], 'needs_input', c.label)
      assert.equal(json['field_path'], c.expectedFieldPath, c.label)
      assert.ok(typeof json['message'] === 'string' && (json['message'] as string).length > 0, c.label)
      assert.ok(typeof json['minimal_example'] === 'object' && json['minimal_example'] !== null, c.label)
    }

    // Invalid propose shapes (including credential key secret non-echo)
    const invalidWriteCases: Array<{
      readonly label: string
      readonly args: Record<string, unknown>
      readonly expectedFieldPath: string
    }> = [
      {
        label: 'missing change',
        args: { target: { space: 'project', project_id: 'demo' }, operation_id: 'op-1' },
        expectedFieldPath: 'change',
      },
      {
        label: 'credential key in conditions never echoed',
        args: {
          target: { space: 'project', project_id: 'demo' },
          operation_id: 'op-cred',
          change: {
            kind: 'progress',
            stage: 'general',
            topic: 'sec.test',
            text: 'Check secret handling',
            basis: 'B-1',
            root_source_ids: ['B-1'],
            conditions: { api_key: secretMarker },
          },
        },
        expectedFieldPath: 'change.conditions.api_key',
      },
      {
        label: 'working_plan with blocked condition',
        args: {
          target: { space: 'project', project_id: 'demo' },
          operation_id: 'op-wp-blocked',
          change: {
            kind: 'working_plan',
            stage: 'general',
            topic: 'plan.x',
            conditions: { blocked: true },
            text: 'Plan',
            next_step: 'Step',
            basis: 'B-1',
            root_source_ids: ['B-1'],
            based_on: [],
            change_reason: 'init',
          },
        },
        expectedFieldPath: 'change.conditions.blocked',
      },
      {
        label: 'working_plan conclude carrying valid_until',
        args: {
          target: { space: 'project', project_id: 'demo' },
          operation_id: 'op-wp-close-vu',
          change: {
            kind: 'working_plan',
            stage: 'general',
            topic: 'plan.x',
            conditions: {},
            text: 'Done',
            basis: 'B-2',
            root_source_ids: ['B-2'],
            based_on: [],
            change_reason: 'done',
            action: 'conclude',
            replaces: { id: 'R1', rev: 1 },
            valid_until: '2027-01-01T00:00:00Z',
          },
        },
        expectedFieldPath: 'change.valid_until',
      },
    ]

    for (const c of invalidWriteCases) {
      const res = await conn.client.callTool({ name: 'propose', arguments: c.args })
      assert.notEqual(res.isError, true, `${c.label}: must be normal MCP result`)
      const json = parseResultJson(res)
      assert.equal(json['status'], 'needs_input', c.label)
      assert.deepEqual(json['reasons'], [], c.label)
      assert.equal(json['field_path'], c.expectedFieldPath, c.label)
      assert.ok(typeof json['minimal_example'] === 'object' && json['minimal_example'] !== null, c.label)
      assert.equal(JSON.stringify(json).includes(secretMarker), false, 'Raw secret must never be echoed')
    }

    // Prototype key direct validator check (JSON.parse preserves own __proto__)
    const protoPayload = JSON.parse(
      '{"target":{"space":"global"},"operation_id":"op-proto","change":{"kind":"progress","stage":"general","topic":"t","text":"x","basis":"b","root_source_ids":["s1"],"conditions":{"__proto__":"bad"}}}',
    ) as unknown
    const protoCheck = validateMcpToolArgs('propose', protoPayload)
    assert.equal(protoCheck.ok, false)
    assert.equal((protoCheck.response as { field_path?: string }).field_path, 'change.conditions.__proto__')

    // Invalid shapes MUST NOT have woken up the daemon or touched storage!
    assert.equal(await probeDaemon(dataDir), null)
  } finally {
    await conn?.close()
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('H01 & batch get: verified main session writes working_plan, unverified/subagent/worker/background fail closed, and daemon re-validates raw HTTP', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-mcp-v015-h01-'))
  const wsDir = path.join(dataDir, 'proj-demo')
  const clients: ConnectedClient[] = []
  try {
    const store = createStore({ dataDir })
    await store.registerProject({
      project_id: 'demo-a',
      paths: [wsDir],
      now: '2026-12-26T00:00:00Z',
    })

    const basePlanChange = {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Trial format B on test machine',
      next_step: 'Verify round-trip restore',
      basis: 'Synthetic design note S-1',
      root_source_ids: ['S-1'],
      based_on: [],
      change_reason: 'Start trial plan',
    }

    // 1. Default agent_direct (unverified) -> working_plan MUST return unavailable with zero mutation
    const unverifiedClient = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'unverified-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
    })
    clients.push(unverifiedClient)

    const unverifiedPlan = await unverifiedClient.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-unverified-plan',
        change: basePlanChange,
      },
    })
    assert.notEqual(unverifiedPlan.isError, true)
    assert.equal(parseResultJson(unverifiedPlan)['error'], 'unavailable')
    assert.equal((await store.loadPartition({ space: 'project', project_id: 'demo-a' })).records.length, 0)

    // 2. Verified main session -> working_plan succeeds!
    const verifiedMain = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'main-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
    })
    clients.push(verifiedMain)

    const mainPlan = await verifiedMain.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-main-plan-1',
        change: basePlanChange,
      },
    })
    assert.notEqual(mainPlan.isError, true)
    const mainPlanJson = parseResultJson(mainPlan)
    assert.equal(mainPlanJson['status'], 'recorded')
    assert.equal(mainPlanJson['id'], 'R1')

    // 3. Subagent / worker / background (even if MAIN_SESSION_VERIFIED=1 is erroneously set!) MUST fail closed on ALL writes
    const blockedConfigs: Array<{ readonly label: string; readonly extraEnv: Record<string, string> }> = [
      {
        label: 'subagent',
        extraEnv: {
          [SESSION_ROLE_ENV_VAR]: 'subagent',
          [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
        },
      },
      {
        label: 'worker',
        extraEnv: {
          [SESSION_ROLE_ENV_VAR]: 'worker',
          [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
          [ALLOW_GLOBAL_FALLBACK_ENV_VAR]: '0',
        },
      },
      {
        label: 'background',
        extraEnv: {
          [SESSION_ROLE_ENV_VAR]: 'main',
          [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
          [IS_BACKGROUND_ENV_VAR]: '1',
        },
      },
    ]

    for (const cfg of blockedConfigs) {
      const blocked = await connectClient({
        LETHEMNESIS_DATA_DIR: dataDir,
        LETHEMNESIS_ACTOR_ID: `actor-${cfg.label}`,
        LETHEMNESIS_HOST: 'agy',
        LETHEMNESIS_INSTANCE: `inst-${cfg.label}`,
        LETHEMNESIS_PRODUCER: 'agent_direct',
        LETHEMNESIS_WORKSPACE_DIR: wsDir,
        ...cfg.extraEnv,
      })
      clients.push(blocked)

      const writeRes = await blocked.client.callTool({
        name: 'propose',
        arguments: {
          target: { space: 'project', project_id: 'demo-a' },
          operation_id: `op-blocked-${cfg.label}`,
          change: {
            kind: 'progress',
            stage: 'implemented',
            topic: 'blocked.write',
            text: 'Must not persist',
            basis: 'B-1',
            root_source_ids: ['B-1'],
          },
        },
      })
      assert.notEqual(writeRes.isError, true, cfg.label)
      assert.equal(parseResultJson(writeRes)['error'], 'unavailable', cfg.label)

      // Bound project read still works for isolated reader!
      const readRes = await blocked.client.callTool({
        name: 'get',
        arguments: {
          target: { space: 'project', project_id: 'demo-a' },
          id: 'R1',
        },
      })
      assert.notEqual(readRes.isError, true, cfg.label)
      assert.equal((parseResultJson(readRes)['item'] as Record<string, unknown>)['id'], 'R1', cfg.label)
    }

    // Confirm zero extra records or operation receipts were created by blocked sessions!
    const partAfterBlocked = await store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.equal(partAfterBlocked.records.length, 1)
    assert.equal(Object.keys(partAfterBlocked.operations).length, 1)

    // 4. Batch get({ target, refs }) over stdio MCP preserves exact order and unavailable placeholders
    const batchRes = await verifiedMain.client.callTool({
      name: 'get',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        refs: [
          { id: 'R99', rev: 1 },
          { id: 'R1', rev: 1 },
        ],
      },
    })
    assert.notEqual(batchRes.isError, true)
    const batchJson = parseResultJson(batchRes)
    assert.equal(batchJson['truncated'], false)
    assert.equal(batchJson['stop_reason'], 'exhausted')
    const items = batchJson['items'] as Array<Record<string, unknown>>
    assert.equal(items.length, 2)
    assert.deepEqual(items[0], { ref: { id: 'R99', rev: 1 }, error: 'unavailable' })
    assert.deepEqual(items[1]?.['ref'], { id: 'R1', rev: 1 })
    assert.equal((items[1]?.['item'] as Record<string, unknown>)['id'], 'R1')

    // 5. Daemon-side strict re-validation directly over HTTP (bypassing mcp/stdio.ts)
    const daemon = await probeDaemon(dataDir)
    assert.ok(daemon)
    const directInvalid = await fetch(`${daemon.baseUrl}/api/v1/mcp/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${daemon.api_token}`,
      },
      body: JSON.stringify({
        binding: {
          actor_id: 'actor-a',
          host: 'codex',
          instance: 'direct-http-1',
          producer: 'agent_direct',
          bound_project_id: 'demo-a',
        },
        target: { space: 'project', project_id: 'demo-a' },
        mode: 'handoff',
        query: 'x',
      }),
    })
    assert.equal(directInvalid.status, 200)
    const directJson = (await directInvalid.json()) as Record<string, unknown>
    assert.equal(directJson['error'], 'needs_input')
    assert.equal(directJson['field_path'], 'query.mode')
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('H01 env parsing & Bridge worker guard: strict 0/1 booleans, explicit false, invalid rejection, and AGENT_BRIDGE_PARENT_CONTEXT=worker denial', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-mcp-v015-envguard-'))
  const wsDir = path.join(dataDir, 'proj-guard')
  const clients: ConnectedClient[] = []
  try {
    const store = createStore({ dataDir })
    await store.registerProject({
      project_id: 'demo-guard',
      paths: [wsDir],
      now: '2026-12-26T00:00:00Z',
    })

    const baseEnv: NodeJS.ProcessEnv = {
      LETHEMNESIS_TEST_MODE: '1',
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-guard',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'guard-inst-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    }

    // 1. Explicit "0" values preserve false; unset defaults remain undefined (absence of worker env never proves main)
    const explicit = parseBindingConfigFromEnv({
      ...baseEnv,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
      [ALLOW_GLOBAL_FALLBACK_ENV_VAR]: '0',
    })
    assert.equal(explicit.session_role, 'main')
    assert.equal(explicit.main_session_verified, true)
    assert.equal(explicit.is_background, false)
    assert.equal(explicit.allow_global_fallback, false)

    const effectiveExplicit = await resolveEffectiveBinding(explicit, store)
    assert.equal(effectiveExplicit.session_role, 'main')
    assert.equal(effectiveExplicit.main_session_verified, true)
    assert.equal(effectiveExplicit.is_background, false)
    assert.equal(effectiveExplicit.allow_global_fallback, false)

    const explicitUnverified = parseBindingConfigFromEnv({
      ...baseEnv,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '0',
    })
    assert.equal(explicitUnverified.main_session_verified, false)
    assert.equal((await resolveEffectiveBinding(explicitUnverified, store)).main_session_verified, false)

    const defaults = parseBindingConfigFromEnv(baseEnv)
    assert.equal(defaults.session_role, undefined)
    assert.equal(defaults.main_session_verified, undefined)
    assert.equal(defaults.is_background, undefined)
    assert.equal(defaults.allow_global_fallback, undefined)

    // 2. Non-0/1 boolean strings and invalid/empty session roles throw cleanly
    for (const badPatch of [
      { [IS_BACKGROUND_ENV_VAR]: 'yes' },
      { [IS_BACKGROUND_ENV_VAR]: 'false' },
      { [IS_BACKGROUND_ENV_VAR]: '' },
      { [MAIN_SESSION_VERIFIED_ENV_VAR]: 'true' },
      { [ALLOW_GLOBAL_FALLBACK_ENV_VAR]: 'yes' },
      { [SESSION_ROLE_ENV_VAR]: 'root' },
      { [SESSION_ROLE_ENV_VAR]: '' },
    ]) {
      assert.throws(() => parseBindingConfigFromEnv({ ...baseEnv, ...badPatch }), JSON.stringify(badPatch))
    }

    // 3. Real stdio child process refuses startup with invalid background boolean and emits zero stdout
    let childFailed = false
    try {
      await execFileAsync(process.execPath, [STDIO_SCRIPT], {
        env: makeEnv({
          LETHEMNESIS_DATA_DIR: dataDir,
          LETHEMNESIS_ACTOR_ID: 'actor-guard',
          LETHEMNESIS_HOST: 'dsh',
          LETHEMNESIS_INSTANCE: 'bad-bg-1',
          [IS_BACKGROUND_ENV_VAR]: 'yes',
        }),
        timeout: 10_000,
      })
    } catch (err) {
      childFailed = true
      const e = err as { code?: number; stdout?: string; stderr?: string }
      assert.notEqual(e.code, 0)
      assert.equal(e.stdout ?? '', '')
      assert.match(e.stderr ?? '', /LETHEMNESIS_IS_BACKGROUND/)
    }
    assert.equal(childFailed, true)
    assert.equal(await probeDaemon(dataDir), null)

    // 4. AGENT_BRIDGE_PARENT_CONTEXT=worker overrides main-session flags into background write-denial
    const workerCfg = parseBindingConfigFromEnv({
      ...baseEnv,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
      [BRIDGE_PARENT_CONTEXT_ENV_VAR]: 'worker',
    })
    assert.equal(workerCfg.is_background, true)
    assert.equal(workerCfg.main_session_verified, false)

    // Seed one readable record from verified main so worker can verify read-only isolation
    const mainClient = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-main',
      LETHEMNESIS_HOST: 'agy',
      LETHEMNESIS_INSTANCE: 'guard-main-1',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
    })
    clients.push(mainClient)

    const seedRes = parseResultJson(
      await mainClient.client.callTool({
        name: 'propose',
        arguments: {
          target: { space: 'project', project_id: 'demo-guard' },
          operation_id: 'op-seed-main',
          change: {
            kind: 'working_plan',
            stage: 'general',
            topic: 'guard.topic',
            conditions: { environment: 'test', build: '10' },
            text: 'Main session trial plan',
            next_step: 'Verify bridge worker isolation',
            basis: 'Spec H01',
            root_source_ids: ['H01'],
            based_on: [],
            change_reason: 'Initial plan',
          },
        },
      }),
    )
    assert.equal(seedRes['status'], 'recorded')

    const bridgeWorkerClient = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-bridge',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'bridge-worker-1',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
      [BRIDGE_PARENT_CONTEXT_ENV_VAR]: 'worker',
    })
    clients.push(bridgeWorkerClient)

    // Bridge worker must fail closed on both working_plan and ordinary writes with zero mutation
    for (const [opId, change] of [
      [
        'op-bridge-plan',
        {
          kind: 'working_plan',
          stage: 'general',
          topic: 'guard.blocked',
          conditions: {},
          text: 'Must be denied',
          next_step: 'Never written',
          basis: 'B-1',
          root_source_ids: ['B-1'],
          based_on: [],
          change_reason: 'Attempt from bridge worker',
        },
      ],
      [
        'op-bridge-progress',
        {
          kind: 'progress',
          stage: 'implemented',
          topic: 'guard.blocked',
          text: 'Must also be denied',
          basis: 'B-2',
          root_source_ids: ['B-2'],
        },
      ],
    ] as const) {
      const denied = await bridgeWorkerClient.client.callTool({
        name: 'propose',
        arguments: {
          target: { space: 'project', project_id: 'demo-guard' },
          operation_id: opId,
          change,
        },
      })
      assert.notEqual(denied.isError, true, opId)
      assert.equal(parseResultJson(denied)['error'], 'unavailable', opId)
    }

    // Bridge worker cannot read global or personal, but can read its bound project
    assert.equal(
      parseResultJson(
        await bridgeWorkerClient.client.callTool({
          name: 'search',
          arguments: { target: { space: 'global' }, query: { mode: 'filter' } },
        }),
      )['error'],
      'unbound',
    )
    assert.equal(
      parseResultJson(
        await bridgeWorkerClient.client.callTool({
          name: 'search',
          arguments: { target: { space: 'personal' }, query: { mode: 'filter' } },
        }),
      )['error'],
      'unbound',
    )
    const workerProjectRead = parseResultJson(
      await bridgeWorkerClient.client.callTool({
        name: 'search',
        arguments: {
          target: { space: 'project', project_id: 'demo-guard' },
          query: { mode: 'filter', kinds: ['working_plan'] },
        },
      }),
    )
    assert.equal((workerProjectRead['items'] as unknown[]).length, 1)

    const part = await store.loadPartition({ space: 'project', project_id: 'demo-guard' })
    assert.equal(part.records.length, 1)
    assert.equal(Object.keys(part.operations).length, 1)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('I01-I06, W03, W06 & L01 real stdio MCP E2E against merged read-core: handoff, scope_summary, filter/CJK/cursor, batch get, brief, and unpinned handoff restriction', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-mcp-v015-read-e2e-'))
  const wsDir = path.join(dataDir, 'proj-e2e')
  const clients: ConnectedClient[] = []
  try {
    const store = createStore({ dataDir })
    await store.registerProject({
      project_id: 'demo-e2e',
      paths: [wsDir],
      now: '2026-12-26T00:00:00Z',
    })

    const target = { space: 'project', project_id: 'demo-e2e' } as const

    const mainA = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'agy',
      LETHEMNESIS_INSTANCE: 'e2e-main-a',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
    })
    clients.push(mainA)

    const callOk = async (conn: ConnectedClient, name: 'brief' | 'search' | 'get' | 'propose', args: Record<string, unknown>) => {
      const res = await conn.client.callTool({ name, arguments: args })
      assert.notEqual(res.isError, true, `${name} returned isError: ${JSON.stringify(res)}`)
      return parseResultJson(res)
    }

    // 1. Write complete & incomplete tested observations, working plans, explicit blockers, and CJK test records
    const obsComplete = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-obs-complete',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'storage.format',
        conditions: { environment: 'test', build: '42' },
        text: '构建42的导入功能完全兼容，未来测试通过',
        basis: 'CI run 42',
        root_source_ids: ['CI-42'],
      },
    })
    assert.equal(obsComplete['status'], 'recorded')

    const obsIncomplete = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-obs-incomplete',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'storage.format',
        conditions: { environment: 'staging' },
        text: 'Staging check without build number',
        basis: 'CI run staging',
        root_source_ids: ['CI-STG'],
      },
    })
    assert.equal(obsIncomplete['status'], 'recorded')

    const planCurrent = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-plan-current',
      change: {
        kind: 'working_plan',
        stage: 'general',
        topic: 'storage.format',
        conditions: { environment: 'staging', build: '43' },
        text: 'Evaluate format C on staging build 43',
        next_step: 'Run cross-client restore matrix',
        basis: 'Spec S-2',
        root_source_ids: ['S-2'],
        based_on: [],
        change_reason: 'Start staging trial',
        valid_until: '2027-06-01T00:00:00Z',
      },
    })
    assert.equal(planCurrent['status'], 'recorded')

    // Explicit blocker toggle: true -> false -> new op true (W06)
    await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-blk-1',
      change: {
        kind: 'progress',
        stage: 'general',
        topic: 'storage.format',
        conditions: { environment: 'staging', blocked: true },
        text: 'Initial blocker',
        basis: 'BLK-1',
        root_source_ids: ['BLK-1'],
      },
    })
    await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-blk-2',
      change: {
        kind: 'progress',
        stage: 'general',
        topic: 'storage.format',
        conditions: { environment: 'staging', blocked: false },
        text: 'Blocker cleared',
        basis: 'BLK-2',
        root_source_ids: ['BLK-2'],
      },
    })
    const blkFinal = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-blk-3',
      change: {
        kind: 'progress',
        stage: 'general',
        topic: 'storage.format',
        conditions: { environment: 'staging', blocked: true },
        text: 'Re-blocked on staging fixture',
        basis: 'BLK-3',
        root_source_ids: ['BLK-3'],
      },
    })
    assert.equal(blkFinal['status'], 'recorded')

    // Confirm real read-core & brief-core are loaded (not provisional)
    const daemon = await probeDaemon(dataDir)
    assert.ok(daemon)
    const health = (await (await fetch(`${daemon.baseUrl}/health`)).json()) as {
      provisional_providers: { read: boolean; brief: boolean; transfer: boolean }
    }
    assert.deepEqual(health.provisional_providers, { read: false, brief: false, transfer: false })

    // Propose & approve a global preference + two project decisions, then pin the older one via review HTTP API
    const globalPrefProp = await callOk(mainA, 'propose', {
      target: { space: 'global' },
      operation_id: 'op-global-pref',
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'style.concise',
        text: 'Keep responses concise and evidence-backed',
        basis: 'Owner rule',
        root_source_ids: ['RULE-1'],
      },
    })
    assert.equal(globalPrefProp['status'], 'pending')

    const dec1Prop = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-dec-1',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'storage.format',
        conditions: { environment: 'test', build: '42' },
        text: 'Use pinned format baseline D1',
        basis: 'ADR-1',
        root_source_ids: ['ADR-1'],
      },
    })
    assert.equal(dec1Prop['status'], 'pending')

    // Approve both via loopback review API with CSRF token
    const html = await (await fetch(`${daemon.baseUrl}/`)).text()
    const csrfMatch = /name="lethemnesis-csrf"\s+content="([^"]+)"/.exec(html)
    assert.ok(csrfMatch?.[1])
    const csrfToken = csrfMatch[1]
    const postReview = async (route: string, body: Record<string, unknown>) => {
      const resp = await fetch(`${daemon.baseUrl}${route}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: daemon.baseUrl,
          'X-Lethemnesis-Token': csrfToken,
        },
        body: JSON.stringify(body),
      })
      assert.equal(resp.status, 200, `${route} status=${resp.status}`)
      return (await resp.json()) as Record<string, unknown>
    }

    await postReview('/api/review/decide', {
      partition_key: { space: 'global' },
      proposal_id: globalPrefProp['id'],
      action: 'approve',
      expected_candidate_rev: 1,
      reviewer: 'local-owner',
      owner_operation_id: 'own-app-pref',
    })
    const dec1Approved = await postReview('/api/review/decide', {
      partition_key: target,
      proposal_id: dec1Prop['id'],
      action: 'approve',
      expected_candidate_rev: 1,
      reviewer: 'local-owner',
      owner_operation_id: 'own-app-dec1',
    })
    const dec1Id = (dec1Approved['result'] as { record_id: string }).record_id
    assert.ok(typeof dec1Id === 'string' && dec1Id.length > 0)
    const revState = (await (await fetch(`${daemon.baseUrl}/api/review/state`)).json()) as {
      partition_revs: Record<string, number>
    }
    await postReview('/api/review/pin', {
      partition_key: target,
      owner_operation_id: 'own-pin-dec1',
      expected_partition_rev: revState.partition_revs['project:demo-e2e'],
      expected_pinned: null,
      action: 'pin',
      id: dec1Id,
      rev: 1,
    })

    // 2. Real MCP handoff: five slots, explicit conditions_incomplete false & true, latest blocker R6
    const handoff = await callOk(mainA, 'search', { target, query: { mode: 'handoff' } })
    assert.equal(handoff['coverage'], 'handoff_slots')
    const slots = handoff['slots'] as Record<string, Array<{ id: string; rev: number }>>
    assert.equal(slots['current_plans']?.[0]?.id, planCurrent['id'])
    assert.equal(slots['blockers']?.[0]?.id, blkFinal['id'])
    assert.equal(slots['decisions']?.[0]?.id, dec1Id)
    const handoffItems = handoff['items'] as Array<Record<string, unknown>>
    const hComplete = handoffItems.find((i) => i['id'] === obsComplete['id'])
    const hIncomplete = handoffItems.find((i) => i['id'] === obsIncomplete['id'])
    assert.strictEqual(hComplete?.['conditions_incomplete'], false)
    assert.strictEqual(hIncomplete?.['conditions_incomplete'], true)

    // 3. Real MCP scope_summary
    const dir = await callOk(mainA, 'search', { target, query: { mode: 'scope_summary', limit: 12 } })
    assert.equal(dir['coverage'], 'topic_directory')
    assert.ok((dir['items'] as unknown[]).length >= 5)

    // 4. Real MCP filter: CJK mixed identifier recall + negation guard + cursor pagination + cross-actor denial + post-write stale_cursor
    const cjkMixed = await callOk(mainA, 'search', {
      target,
      query: { mode: 'filter', terms: '构建42导入兼容', match: 'cjk' },
    })
    assert.deepEqual(
      (cjkMixed['items'] as Array<{ id: string; match_kind: string }>).map((i) => [i.id, i.match_kind]),
      [[obsComplete['id'], 'cjk_candidate']],
    )
    const cjkNegGuard = await callOk(mainA, 'search', {
      target,
      query: { mode: 'filter', terms: '未通过', match: 'cjk' },
    })
    assert.equal((cjkNegGuard['items'] as unknown[]).length, 0)
    assert.equal(cjkNegGuard['stop_reason'], 'no_match_in_scope')

    // Invalid limit=13 & 9 refs rejected with needs_input
    const badLimit = await callOk(mainA, 'search', { target, query: { mode: 'filter', limit: 13 } })
    assert.equal(badLimit['error'], 'needs_input')
    assert.equal(badLimit['field_path'], 'query.limit')
    const nineRefs = await callOk(mainA, 'get', {
      target,
      refs: Array.from({ length: 9 }, (_, i) => ({ id: `R${i + 1}`, rev: 1 })),
    })
    assert.equal(nineRefs['error'], 'needs_input')
    assert.equal(nineRefs['field_path'], 'refs')

    // Pagination + cross-actor cursor denial + post-write stale_cursor
    const page1 = await callOk(mainA, 'search', { target, query: { mode: 'filter', limit: 2 } })
    assert.ok(typeof page1['next_cursor'] === 'string' && (page1['next_cursor'] as string).length > 0)
    const cursor1 = page1['next_cursor'] as string

    const mainB = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-b',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'e2e-main-b',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
    })
    clients.push(mainB)
    const crossActorCursor = await callOk(mainB, 'search', {
      target,
      query: { mode: 'filter', limit: 2, cursor: cursor1 },
    })
    assert.equal(crossActorCursor['error'], 'needs_input')
    assert.equal(crossActorCursor['field_path'], 'query.cursor')

    const page2 = await callOk(mainA, 'search', {
      target,
      query: { mode: 'filter', limit: 2, cursor: cursor1 },
    })
    assert.ok(Array.isArray(page2['items']) && (page2['items'] as unknown[]).length > 0)

    // Write two policy-valid near-budget records (also bumps partition_rev to test stale_cursor!)
    const big1 = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-big-1',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'batch.budget.1',
        conditions: { environment: 'test', build: 'b1' },
        text: 'T'.repeat(2654),
        basis: 'B'.repeat(1700),
        next_step: 'N'.repeat(500),
        root_source_ids: ['BIG-1'],
      },
    })
    const big2 = await callOk(mainA, 'propose', {
      target,
      operation_id: 'op-big-2',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'batch.budget.2',
        conditions: { environment: 'test', build: 'b2' },
        text: 'T'.repeat(2654),
        basis: 'B'.repeat(1700),
        next_step: 'N'.repeat(500),
        root_source_ids: ['BIG-2'],
      },
    })
    assert.equal(big1['status'], 'recorded')
    assert.equal(big2['status'], 'recorded')

    const afterWriteCursor = await callOk(mainA, 'search', {
      target,
      query: { mode: 'filter', limit: 2, cursor: cursor1 },
    })
    assert.equal(afterWriteCursor['error'], 'stale_cursor')
    assert.equal(afterWriteCursor['restart_from_first_page'], true)

    // 5. Real MCP batch get: boundary pair converges via single_only_refs and single get reads full text
    const batchPair = await callOk(mainA, 'get', {
      target,
      refs: [
        { id: big1['id'] as string, rev: 1 },
        { id: big2['id'] as string, rev: 1 },
      ],
    })
    assert.equal(batchPair['truncated'], true)
    assert.equal(batchPair['stop_reason'], 'byte_limit')
    assert.deepEqual(batchPair['single_only_refs'], [
      { id: big1['id'] as string, rev: 1 },
      { id: big2['id'] as string, rev: 1 },
    ])
    for (const ref of batchPair['single_only_refs'] as Array<{ id: string; rev: number }>) {
      const single = await callOk(mainA, 'get', { target, id: ref.id, rev: ref.rev })
      const item = single['item'] as Record<string, unknown>
      assert.equal((item['text'] as string).length, 2654)
      assert.equal('summary_truncated' in item, false)
    }

    // 6. Real MCP brief (L01): main gets global preference + pinned decision; allow_global_fallback=0 omits global preference
    const mainBrief = await callOk(mainA, 'brief', { target })
    assert.match(mainBrief['text'] as string, /Keep responses concise/)
    assert.match(mainBrief['text'] as string, /Use pinned format baseline D1/)

    const noGlobalClient = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-local',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'e2e-no-global',
      LETHEMNESIS_WORKSPACE_DIR: wsDir,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
      [ALLOW_GLOBAL_FALLBACK_ENV_VAR]: '0',
    })
    clients.push(noGlobalClient)
    const noGlobalBrief = await callOk(noGlobalClient, 'brief', { target })
    assert.doesNotMatch(noGlobalBrief['text'] as string, /Keep responses concise/)
    assert.match(noGlobalBrief['text'] as string, /Use pinned format baseline D1/)

    // 7. Unpinned-allowed entry (LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1): filter/scope_summary/get/brief succeed, handoff MUST return unbound
    const unpinnedClient = await connectClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-unpinned',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'e2e-unpinned',
      [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: '1',
    })
    clients.push(unpinnedClient)

    const unpFilter = await callOk(unpinnedClient, 'search', { target, query: { mode: 'filter', limit: 2 } })
    assert.ok(Array.isArray(unpFilter['items']) && (unpFilter['items'] as unknown[]).length === 2)
    const unpDir = await callOk(unpinnedClient, 'search', { target, query: { mode: 'scope_summary', limit: 2 } })
    assert.ok(Array.isArray(unpDir['items']) && (unpDir['items'] as unknown[]).length === 2)
    const unpHandoff = await callOk(unpinnedClient, 'search', { target, query: { mode: 'handoff' } })
    assert.deepEqual(unpHandoff, { error: 'unbound' })
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})
