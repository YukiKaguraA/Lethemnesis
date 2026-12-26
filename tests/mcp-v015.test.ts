import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { createStore } from '../core/store.ts'
import {
  ALLOW_GLOBAL_FALLBACK_ENV_VAR,
  IS_BACKGROUND_ENV_VAR,
  MAIN_SESSION_VERIFIED_ENV_VAR,
  PUBLISHED_MCP_TOOLS,
  SESSION_ROLE_ENV_VAR,
  validateMcpToolArgs,
} from '../mcp/stdio.ts'
import { probeDaemon, stopDaemon } from '../server/start.ts'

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
