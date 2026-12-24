import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { createStore } from '../core/store.ts'
import { probeDaemon, stopDaemon } from '../server/start.ts'

const STDIO_SCRIPT = fileURLToPath(new URL('../mcp/stdio.ts', import.meta.url))

interface ConnectedMcpClient {
  readonly client: Client
  readonly transport: StdioClientTransport
  close(): Promise<void>
}

async function makeTempDataDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), prefix))
}

function makeSafeClientEnv(overrides: Record<string, string>): Record<string, string> {
  const base: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP']) {
    const val = process.env[key]
    if (typeof val === 'string') {
      base[key] = val
    }
  }
  return {
    ...base,
    LETHEMNESIS_TEST_MODE: '1',
    ...overrides,
  }
}

async function connectStdioClient(envOverrides: Record<string, string>): Promise<ConnectedMcpClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [STDIO_SCRIPT],
    env: makeSafeClientEnv(envOverrides),
    stderr: 'pipe',
  })
  const client = new Client({
    name: `test-client-${envOverrides['LETHEMNESIS_ACTOR_ID'] ?? 'anon'}`,
    version: '0.1.0',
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

function parseToolJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content
  assert.ok(Array.isArray(content) && content.length > 0, 'Expected non-empty MCP content array')
  const first = content[0]
  assert.equal(first?.type, 'text')
  assert.equal(typeof first?.text, 'string')
  return JSON.parse(first.text!) as Record<string, unknown>
}

async function waitForPidDead(pid: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? (err as { code?: string }).code
          : undefined
      if (code === 'ESRCH') return
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`PID ${pid} did not exit within ${timeoutMs}ms`)
}

test('mcp/stdio.ts startup produces zero non-MCP stdout output and advertises strictly 4 tools with no outputSchema', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-mcp-stdout-')
  try {
    // 1. Raw startup silence check: spawning mcp/stdio.ts without sending requests must emit 0 bytes on stdout.
    const rawChild = spawn(process.execPath, [STDIO_SCRIPT], {
      env: makeSafeClientEnv({
        LETHEMNESIS_DATA_DIR: dataDir,
        LETHEMNESIS_ACTOR_ID: 'actor-a',
        LETHEMNESIS_HOST: 'codex',
        LETHEMNESIS_INSTANCE: 'stdout-check-1',
        LETHEMNESIS_PRODUCER: 'agent_direct',
      }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdoutBytes = ''
    rawChild.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.toString('utf8')
    })
    await new Promise((r) => setTimeout(r, 350))
    rawChild.kill()
    await new Promise((r) => rawChild.once('exit', r))
    assert.equal(stdoutBytes, '', 'mcp/stdio.ts must never emit non-MCP output on stdout')
    // Startup must be side-effect free: daemon should NOT have been spawned lazily yet!
    assert.equal(await probeDaemon(dataDir), null)

    // 2. Real MCP client tools/list check: strictly 4 tools, no approve tool, no outputSchema.
    const conn = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'list-check-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    })
    try {
      const listed = await conn.client.listTools()
      const names = listed.tools.map((t) => t.name).sort()
      assert.deepEqual(names, ['brief', 'get', 'propose', 'search'])
      for (const tool of listed.tools) {
        assert.equal(tool.outputSchema, undefined, `Tool ${tool.name} must not advertise outputSchema`)
      }
    } finally {
      await conn.close()
    }
  } finally {
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('3 stdio MCP clients share 1 daemon instance, reject forbidden fields, and round-trip propose/brief/search/get/unbound', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-mcp-shared-')
  const clients: ConnectedMcpClient[] = []
  try {
    const store = createStore({ dataDir })
    const workspaceDir = path.join(dataDir, 'demo-a-repo')
    await store.registerProject({
      project_id: 'demo-a',
      paths: [workspaceDir],
      now: '2026-12-23T00:00:00Z',
    })

    const clientA = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'codex-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: workspaceDir,
    })
    const clientB = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-b',
      LETHEMNESIS_HOST: 'agy',
      LETHEMNESIS_INSTANCE: 'agy-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_PROJECT_ID: 'demo-a',
    })
    const clientC = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-c',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'desktop-test-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: workspaceDir,
    })
    clients.push(clientA, clientB, clientC)

    // 1. Concurrent initial calls across all 3 stdio clients converge onto 1 daemon.
    const [bA, bB, bC] = await Promise.all([
      clientA.client.callTool({ name: 'brief', arguments: { target: { space: 'project', project_id: 'demo-a' } } }),
      clientB.client.callTool({ name: 'brief', arguments: { target: { space: 'project', project_id: 'demo-a' } } }),
      clientC.client.callTool({ name: 'brief', arguments: { target: { space: 'project', project_id: 'demo-a' } } }),
    ])
    for (const r of [bA, bB, bC]) {
      assert.notEqual(r.isError, true)
      const parsed = parseToolJson(r)
      assert.deepEqual(parsed['lines'], [])
      assert.equal(parsed['text'], '')
    }

    const daemonAfterBoot = await probeDaemon(dataDir)
    assert.ok(daemonAfterBoot, 'Expected single shared daemon to be running')

    // 2. Unbound project returns normal MCP tool result (NOT isError).
    const unboundRes = await clientC.client.callTool({
      name: 'brief',
      arguments: { target: { space: 'project', project_id: 'unregistered-proj' } },
    })
    assert.notEqual(unboundRes.isError, true)
    assert.equal(parseToolJson(unboundRes)['error'], 'unbound')

    // 3. Injected forbidden caller fields rejected as normal needs_input result.
    const forbiddenCases: Array<Record<string, unknown>> = [
      {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'forbid-1',
        actor_id: 'spoofed',
        change: {
          kind: 'progress',
          stage: 'planned',
          topic: 'sec.test',
          text: 'Attempt spoof',
          basis: 'test',
          root_source_ids: ['s1'],
        },
      },
      {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'forbid-2',
        change: {
          kind: 'decision',
          stage: 'planned',
          topic: 'sec.test',
          text: 'Attempt self-approve',
          basis: 'test',
          root_source_ids: ['s2'],
          approved: true,
          reviewer: 'self',
        },
      },
      {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'forbid-3',
        change: {
          kind: 'progress',
          stage: 'planned',
          topic: 'sec.test',
          text: 'Attempt seed/cursor',
          basis: 'test',
          root_source_ids: ['s3'],
          source_cursor: 'cur-1',
          seed: { id: 'D9' },
        },
      },
    ]
    for (const args of forbiddenCases) {
      const res = await clientA.client.callTool({ name: 'propose', arguments: args })
      assert.notEqual(res.isError, true)
      assert.equal(parseToolJson(res)['status'], 'needs_input')
    }
    const readForbid = await clientB.client.callTool({
      name: 'search',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        query: { mode: 'recent' },
        producer: 'human',
      },
    })
    assert.notEqual(readForbid.isError, true)
    assert.equal(parseToolJson(readForbid)['error'], 'needs_input')

    // 4. Low-risk recorded observation by actor-b, high-risk pending decision by actor-a.
    const obsRes = await clientB.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-3',
        change: {
          kind: 'observation',
          stage: 'tested',
          topic: 'import.test',
          conditions: { environment: 'test', build: '42' },
          next_step: 'Verify production status',
          text: 'B passed on test machine build 42',
          basis: 'Report R-42, test machine build 42',
          root_source_ids: ['R-42'],
        },
      },
    })
    assert.notEqual(obsRes.isError, true)
    const obsJson = parseToolJson(obsRes)
    assert.equal(obsJson['status'], 'recorded')
    assert.equal(obsJson['id'], 'R1')

    const decRes = await clientA.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-2',
        change: {
          kind: 'decision',
          stage: 'planned',
          topic: 'import.default',
          text: 'Switch default to B',
          basis: 'Requirement req-17',
          root_source_ids: ['req-17'],
        },
      },
    })
    assert.notEqual(decRes.isError, true)
    const decJson = parseToolJson(decRes)
    assert.equal(decJson['status'], 'pending')
    assert.equal(decJson['id'], 'P1')
    assert.deepEqual(decJson['reasons'], ['decision_change'])
    const reviewUrl = decJson['review_url']
    assert.equal(typeof reviewUrl, 'string')
    const parsedReviewUrl = new URL(reviewUrl as string)
    assert.equal(parsedReviewUrl.origin, daemonAfterBoot.baseUrl)
    assert.equal(parsedReviewUrl.searchParams.get('space'), 'project')
    assert.equal(parsedReviewUrl.searchParams.get('project_id'), 'demo-a')
    assert.equal(parsedReviewUrl.searchParams.get('proposal'), 'P1')
    assert.equal((reviewUrl as string).includes(daemonAfterBoot.api_token), false)

    // 5. actor-c reads search(recent) & get(R1) & get(P1 -> unavailable), all hitting SAME daemon.
    const recentRes = await clientC.client.callTool({
      name: 'search',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        query: { mode: 'recent' },
      },
    })
    assert.notEqual(recentRes.isError, true)
    const recentItems = parseToolJson(recentRes)['items'] as Array<Record<string, unknown>>
    assert.equal(recentItems.length, 1)
    assert.equal(recentItems[0]?.['id'], 'R1')
    assert.equal(recentItems[0]?.['actor_id'], 'actor-b')

    const getR1 = await clientC.client.callTool({
      name: 'get',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        id: 'R1',
      },
    })
    assert.notEqual(getR1.isError, true)
    const itemR1 = parseToolJson(getR1)['item'] as Record<string, unknown>
    assert.equal(itemR1['id'], 'R1')
    assert.equal(itemR1['host'], 'agy')
    assert.deepEqual(itemR1['root_source_ids'], ['R-42'])

    const getPending = await clientC.client.callTool({
      name: 'get',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        id: 'P1',
      },
    })
    assert.notEqual(getPending.isError, true)
    assert.equal(parseToolJson(getPending)['error'], 'unavailable')

    // Confirm still strictly the SAME single daemon instance.
    const daemonStillSame = await probeDaemon(dataDir)
    assert.ok(daemonStillSame)
    assert.equal(daemonStillSame.instance_id, daemonAfterBoot.instance_id)
    assert.equal(daemonStillSame.pid, daemonAfterBoot.pid)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('daemon killed mid-session reports saved:false error cleanly and reconnects on retry without duplicate writes', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-mcp-kill-')
  let conn: ConnectedMcpClient | undefined
  try {
    const store = createStore({ dataDir })
    const workspaceDir = path.join(dataDir, 'proj-kill')
    await store.registerProject({
      project_id: 'demo-a',
      paths: [workspaceDir],
      now: '2026-12-23T00:00:00Z',
    })

    conn = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-c',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'kill-test-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: workspaceDir,
    })

    // First write establishes daemon connection.
    const firstWriteArgs = {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-before-kill',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'kill.test',
        text: 'Persisted before daemon crash',
        basis: 'commit synthetic-1',
        root_source_ids: ['c-1'],
      },
    }
    const r1 = await conn.client.callTool({ name: 'propose', arguments: firstWriteArgs })
    assert.notEqual(r1.isError, true)
    assert.equal(parseToolJson(r1)['status'], 'recorded')
    assert.equal(parseToolJson(r1)['id'], 'R1')

    const daemon1 = await probeDaemon(dataDir)
    assert.ok(daemon1)

    // Kill daemon mid-session.
    process.kill(daemon1.pid, 'SIGKILL')
    await waitForPidDead(daemon1.pid)

    // Next write during outage MUST report isError: true with saved: false.
    const secondWriteArgs = {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-after-kill',
      change: {
        kind: 'progress',
        stage: 'tested',
        topic: 'kill.recovery',
        text: 'Written after reconnect',
        basis: 'test run synthetic-2',
        root_source_ids: ['c-2'],
      },
    }
    const duringOutage = await conn.client.callTool({ name: 'propose', arguments: secondWriteArgs })
    assert.equal(duringOutage.isError, true)
    const outageJson = parseToolJson(duringOutage)
    assert.equal(outageJson['error'], 'service_unavailable')
    assert.equal(outageJson['saved'], false)

    // Retry on the SAME MCP session reconnects cleanly to a fresh daemon and persists once.
    const retryRes = await conn.client.callTool({ name: 'propose', arguments: secondWriteArgs })
    assert.notEqual(retryRes.isError, true)
    const retryJson = parseToolJson(retryRes)
    assert.equal(retryJson['status'], 'recorded')
    assert.equal(retryJson['id'], 'R2')

    const daemon2 = await probeDaemon(dataDir)
    assert.ok(daemon2)
    assert.notEqual(daemon2.instance_id, daemon1.instance_id)
    assert.notEqual(daemon2.pid, daemon1.pid)

    // Replaying both operation_ids returns original IDs with ZERO duplicate writes.
    const replay1 = await conn.client.callTool({ name: 'propose', arguments: firstWriteArgs })
    assert.notEqual(replay1.isError, true)
    assert.equal(parseToolJson(replay1)['id'], 'R1')

    const replay2 = await conn.client.callTool({ name: 'propose', arguments: secondWriteArgs })
    assert.notEqual(replay2.isError, true)
    assert.equal(parseToolJson(replay2)['id'], 'R2')

    const partition = await store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.equal(partition.records.length, 2)
  } finally {
    await conn?.close()
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('mcp/stdio.ts rejects invalid startup env cleanly with zero stdout output and returns normal needs_input on contract violations', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-mcp-invalid-')
  let conn: ConnectedMcpClient | undefined
  try {
    const invalidEnvCases: Array<Record<string, string>> = [
      // Missing actor_id
      {
        LETHEMNESIS_DATA_DIR: dataDir,
        LETHEMNESIS_HOST: 'agy',
        LETHEMNESIS_INSTANCE: 'bad-1',
      },
      // Reserved producer
      {
        LETHEMNESIS_DATA_DIR: dataDir,
        LETHEMNESIS_ACTOR_ID: 'actor-a',
        LETHEMNESIS_HOST: 'agy',
        LETHEMNESIS_INSTANCE: 'bad-2',
        LETHEMNESIS_PRODUCER: 'human',
      },
      // Protected real data dir in test mode
      {
        LETHEMNESIS_DATA_DIR: 'D:\\LethemnesisData',
        LETHEMNESIS_ACTOR_ID: 'actor-a',
        LETHEMNESIS_HOST: 'agy',
        LETHEMNESIS_INSTANCE: 'bad-3',
        LETHEMNESIS_PRODUCER: 'agent_direct',
      },
    ]

    for (const envCase of invalidEnvCases) {
      const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [STDIO_SCRIPT], {
            env: makeSafeClientEnv(envCase),
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          let stdout = ''
          let stderr = ''
          child.stdout.on('data', (c: Buffer) => {
            stdout += c.toString('utf8')
          })
          child.stderr.on('data', (c: Buffer) => {
            stderr += c.toString('utf8')
          })
          child.once('error', reject)
          child.once('exit', (code) => resolve({ code, stdout, stderr }))
        },
      )
      assert.notEqual(outcome.code, 0)
      assert.equal(outcome.stdout, '', 'Invalid startup must emit zero bytes to stdout')
      assert.ok(outcome.stderr.length > 0, 'Invalid startup must log diagnostic to stderr')
    }

    // Contract-level invalid inputs (reserved kind, non-prod deployment, missing root_source_ids)
    // must return normal MCP tool results (NOT isError).
    const store = createStore({ dataDir })
    const workspaceDir = path.join(dataDir, 'proj-inv')
    await store.registerProject({
      project_id: 'demo-a',
      paths: [workspaceDir],
      now: '2026-12-23T00:00:00Z',
    })
    conn = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-b',
      LETHEMNESIS_HOST: 'agy',
      LETHEMNESIS_INSTANCE: 'inv-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: workspaceDir,
    })

    const diaryRes = await conn.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'personal' },
        operation_id: 'inv-diary',
        change: {
          kind: 'diary',
          stage: 'general',
          topic: 't',
          text: 'Reserved kind',
          basis: 'b',
          root_source_ids: ['s1'],
        },
      },
    })
    assert.notEqual(diaryRes.isError, true)
    assert.equal(parseToolJson(diaryRes)['status'], 'needs_input')

    const nonProdDeploy = await conn.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'inv-deploy',
        change: {
          kind: 'deployment',
          stage: 'deployed',
          topic: 'prod.rollout',
          conditions: { environment: 'test' },
          text: 'Test env masquerading as deployment',
          basis: 'test report',
          root_source_ids: ['r1'],
        },
      },
    })
    assert.notEqual(nonProdDeploy.isError, true)
    assert.equal(parseToolJson(nonProdDeploy)['status'], 'needs_input')
  } finally {
    await conn?.close()
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('Wave 2.1: unpinned MCP entries default to strict unbound for project targets while allowing global/personal, unless LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-mcp-unpinned-')
  const clients: ConnectedMcpClient[] = []
  try {
    const store = createStore({ dataDir })
    const dirA = path.join(dataDir, 'work-a')
    const dirB = path.join(dataDir, 'work-b')
    await store.registerProject({
      project_id: 'demo-a',
      paths: [dirA],
      now: '2026-12-23T00:00:00Z',
    })
    await store.registerProject({
      project_id: 'demo-b',
      paths: [dirB],
      now: '2026-12-23T00:00:00Z',
    })

    // Seed one record in demo-a via a pinned client first
    const pinnedA = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-a',
      LETHEMNESIS_HOST: 'codex',
      LETHEMNESIS_INSTANCE: 'pin-a',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_WORKSPACE_DIR: dirA,
    })
    clients.push(pinnedA)

    const seedRes = await pinnedA.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'seed-a-1',
        change: {
          kind: 'progress',
          stage: 'implemented',
          topic: 'strict.check',
          text: 'Pinned demo-a observation',
          basis: 'unit test',
          root_source_ids: ['src-a1'],
        },
      },
    })
    assert.notEqual(seedRes.isError, true)
    assert.equal(parseToolJson(seedRes)['status'], 'recorded')

    // 1. Default unpinned client (neither workspace_dir nor project_id): project -> unbound; global/personal work!
    const strictUnpinned = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-unpinned',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'unpinned-default',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    })
    clients.push(strictUnpinned)

    for (const call of [
      { name: 'brief', arguments: { target: { space: 'project', project_id: 'demo-a' } } },
      { name: 'search', arguments: { target: { space: 'project', project_id: 'demo-a' }, query: { mode: 'recent' } } },
      { name: 'get', arguments: { target: { space: 'project', project_id: 'demo-a' }, id: 'R1' } },
      {
        name: 'propose',
        arguments: {
          target: { space: 'project', project_id: 'demo-a' },
          operation_id: 'unpinned-denied-1',
          change: {
            kind: 'progress',
            stage: 'planned',
            topic: 'denied',
            text: 'Should be unbound',
            basis: 'test',
            root_source_ids: ['s-denied'],
          },
        },
      },
    ]) {
      const res = await strictUnpinned.client.callTool(call)
      assert.notEqual(res.isError, true)
      assert.equal(parseToolJson(res)['error'], 'unbound', `Expected unbound for ${call.name}`)
    }

    // Global and personal spaces remain accessible without project pinning
    const globalBrief = await strictUnpinned.client.callTool({
      name: 'brief',
      arguments: { target: { space: 'global' } },
    })
    assert.notEqual(globalBrief.isError, true)
    assert.deepEqual(parseToolJson(globalBrief)['lines'], [])

    const personalWrite = await strictUnpinned.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'personal' },
        operation_id: 'unpinned-pers-1',
        change: {
          kind: 'episode',
          stage: 'general',
          topic: 'personal.note',
          text: 'Private note from unpinned session',
          basis: 'diary synthetic',
          root_source_ids: ['pers-1'],
        },
      },
    })
    assert.notEqual(personalWrite.isError, true)
    assert.equal(parseToolJson(personalWrite)['status'], 'recorded')

    // Non-'1' values for LETHEMNESIS_ALLOW_UNPINNED_PROJECTS stay strict
    const strictFalseOpt = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-strict-false',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'unpinned-false',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_ALLOW_UNPINNED_PROJECTS: 'true',
    })
    clients.push(strictFalseOpt)
    const deniedNonOne = await strictFalseOpt.client.callTool({
      name: 'search',
      arguments: { target: { space: 'project', project_id: 'demo-a' }, query: { mode: 'recent' } },
    })
    assert.notEqual(deniedNonOne.isError, true)
    assert.equal(parseToolJson(deniedNonOne)['error'], 'unbound')

    // 2. Explicit opt-in LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1 allows registered projects, rejects unregistered
    const optedIn = await connectStdioClient({
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-cross',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'unpinned-optin',
      LETHEMNESIS_PRODUCER: 'agent_direct',
      LETHEMNESIS_ALLOW_UNPINNED_PROJECTS: '1',
    })
    clients.push(optedIn)

    const searchA = await optedIn.client.callTool({
      name: 'search',
      arguments: { target: { space: 'project', project_id: 'demo-a' }, query: { mode: 'recent' } },
    })
    assert.notEqual(searchA.isError, true)
    assert.equal((parseToolJson(searchA)['items'] as unknown[]).length, 1)

    const writeB = await optedIn.client.callTool({
      name: 'propose',
      arguments: {
        target: { space: 'project', project_id: 'demo-b' },
        operation_id: 'cross-b-1',
        change: {
          kind: 'progress',
          stage: 'implemented',
          topic: 'cross.b',
          text: 'Allowed in registered demo-b',
          basis: 'cross-project test',
          root_source_ids: ['src-b1'],
        },
      },
    })
    assert.notEqual(writeB.isError, true)
    assert.equal(parseToolJson(writeB)['status'], 'recorded')

    const unregistered = await optedIn.client.callTool({
      name: 'brief',
      arguments: { target: { space: 'project', project_id: 'demo-unregistered' } },
    })
    assert.notEqual(unregistered.isError, true)
    assert.equal(parseToolJson(unregistered)['error'], 'unbound')
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})
