import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

import { FORBIDDEN_CALLER_FIELDS, RESERVED_PRODUCERS } from '../core/types.ts'
import type {
  BriefResult,
  ErrorResult,
  GetResult,
  ProposeResult,
  SearchResult,
} from '../core/types.ts'
import {
  DATA_DIR_ENV_VAR,
  FORBIDDEN_REAL_DATA_DIR_DEFAULT,
  TEST_MODE_ENV_VAR,
  createStore,
  getRepoRoot,
} from '../core/store.ts'
import {
  ACTOR_ID_ENV_VAR,
  ALLOW_UNPINNED_PROJECTS_ENV_VAR,
  HOST_ENV_VAR,
  INSTANCE_ENV_VAR,
  PRODUCER_ENV_VAR,
  PROJECT_ID_ENV_VAR,
  WORKSPACE_DIR_ENV_VAR,
  parseBindingConfigFromEnv,
  resolveEffectiveBinding,
} from '../mcp/stdio.ts'
import { probeDaemon, stopDaemon } from '../server/start.ts'

const REPO_ROOT = getRepoRoot()
const MCP_STDIO_PATH = fileURLToPath(new URL('../mcp/stdio.ts', import.meta.url))

interface ConnectedMcpClient {
  readonly client: Client
  readonly transport: StdioClientTransport
  readonly getStderr: () => string
  close(): Promise<void>
}

interface ParsedToolCallResult {
  readonly isError: boolean
  readonly rawText: string
  readonly json: unknown
}

function buildTestEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    [TEST_MODE_ENV_VAR]: '1',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  return env
}

function buildChildProcessEnv(
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {}
  const inheritedKeys =
    process.platform === 'win32'
      ? [
          'APPDATA',
          'COMSPEC',
          'HOMEDRIVE',
          'HOMEPATH',
          'LOCALAPPDATA',
          'PATH',
          'PROCESSOR_ARCHITECTURE',
          'PROGRAMFILES',
          'SYSTEMDRIVE',
          'SYSTEMROOT',
          'TEMP',
          'TMP',
          'USERNAME',
          'USERPROFILE',
        ]
      : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'TMPDIR', 'USER']

  for (const key of inheritedKeys) {
    const val = process.env[key]
    if (typeof val === 'string') {
      env[key] = val
    }
  }
  env[TEST_MODE_ENV_VAR] = '1'
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key]
    } else {
      env[key] = value
    }
  }
  return env
}

async function createTempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), prefix))
}

async function cleanupDataDir(dataDir: string): Promise<void> {
  try {
    await stopDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
  } catch {
    // Best-effort daemon shutdown during cleanup.
  }
  await rm(dataDir, { recursive: true, force: true })
}

async function connectMcpClient(
  name: string,
  envOverrides: Record<string, string>,
): Promise<ConnectedMcpClient> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_STDIO_PATH],
    env: {
      [TEST_MODE_ENV_VAR]: '1',
      ...envOverrides,
    },
    stderr: 'pipe',
  })

  let stderrBuf = ''
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderrBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })

  const client = new Client({ name, version: '0.1.0-test' })
  await client.connect(transport)

  let closed = false
  return {
    client,
    transport,
    getStderr: () => stderrBuf,
    async close(): Promise<void> {
      if (closed) return
      closed = true
      try {
        await client.close()
      } catch {
        // Ignore close errors if transport already closed.
      }
      try {
        await transport.close()
      } catch {
        // Ignore double-close.
      }
    },
  }
}

async function callToolJson(
  conn: ConnectedMcpClient,
  name: string,
  args: Record<string, unknown>,
): Promise<ParsedToolCallResult> {
  const rawResult = await conn.client.callTool({ name, arguments: args })
  assert.ok('content' in rawResult && Array.isArray(rawResult.content), 'Expected content array')
  assert.equal(rawResult.content.length, 1, `Expected single text content block for ${name}`)
  const block = rawResult.content[0]
  assert.ok(block !== undefined && block.type === 'text', `Expected text block for ${name}`)
  const json: unknown = JSON.parse(block.text)
  return {
    isError: rawResult.isError === true,
    rawText: block.text,
    json,
  }
}

async function runStdioProcessOnce(
  envOverrides: Record<string, string | undefined>,
  timeoutMs = 5_000,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MCP_STDIO_PATH], {
      env: buildChildProcessEnv(envOverrides),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    let stdout = ''
    let stderr = ''
    let finished = false

    const timer = setTimeout(() => {
      if (finished) return
      finished = true
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill error on timeout.
      }
      reject(new Error(`mcp/stdio.ts did not exit within ${timeoutMs}ms (stderr=${stderr})`))
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.once('error', (err) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      reject(err)
    })
    child.once('exit', (code) => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end()
  })
}

test('parseBindingConfigFromEnv rejects missing, invalid, reserved, traversal, and unsafe dataDir configs', async () => {
  const safeTempDir = await createTempDir('lethemnesis-bind-parse-')
  const wsDir = path.join(safeTempDir, 'workspace')
  try {
    // Valid baseline (defaults producer to agent_direct)
    const parsedDefault = parseBindingConfigFromEnv(
      buildTestEnv({
        [DATA_DIR_ENV_VAR]: safeTempDir,
        [ACTOR_ID_ENV_VAR]: 'actor-b',
        [HOST_ENV_VAR]: 'agy',
        [INSTANCE_ENV_VAR]: 'agy-test-1',
      }),
    )
    assert.equal(parsedDefault.actor_id, 'actor-b')
    assert.equal(parsedDefault.host, 'agy')
    assert.equal(parsedDefault.instance, 'agy-test-1')
    assert.equal(parsedDefault.producer, 'agent_direct')
    assert.equal(parsedDefault.dataDir, path.resolve(safeTempDir))
    assert.equal(parsedDefault.allow_unpinned_projects, false)

    // Valid with explicit producer, project_id, and workspace_dir
    const parsedFull = parseBindingConfigFromEnv(
      buildTestEnv({
        [DATA_DIR_ENV_VAR]: safeTempDir,
        [ACTOR_ID_ENV_VAR]: 'actor-b',
        [HOST_ENV_VAR]: 'agy',
        [INSTANCE_ENV_VAR]: 'agy-test-1',
        [PRODUCER_ENV_VAR]: 'agent_direct',
        [PROJECT_ID_ENV_VAR]: 'demo-a',
        [WORKSPACE_DIR_ENV_VAR]: wsDir,
      }),
    )
    assert.equal(parsedFull.project_id, 'demo-a')
    assert.equal(parsedFull.workspace_dir, path.resolve(wsDir))
    assert.equal(parsedFull.allow_unpinned_projects, false)

    // Explicit opt-in flag LETHEMNESIS_ALLOW_UNPINNED_PROJECTS strictly requires '1'
    const parsedAllowUnpinned = parseBindingConfigFromEnv(
      buildTestEnv({
        [DATA_DIR_ENV_VAR]: safeTempDir,
        [ACTOR_ID_ENV_VAR]: 'actor-b',
        [HOST_ENV_VAR]: 'agy',
        [INSTANCE_ENV_VAR]: 'agy-test-1',
        [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: '1',
      }),
    )
    assert.equal(parsedAllowUnpinned.allow_unpinned_projects, true)

    for (const nonOptIn of ['0', 'true', 'yes', '']) {
      const parsedStrict = parseBindingConfigFromEnv(
        buildTestEnv({
          [DATA_DIR_ENV_VAR]: safeTempDir,
          [ACTOR_ID_ENV_VAR]: 'actor-b',
          [HOST_ENV_VAR]: 'agy',
          [INSTANCE_ENV_VAR]: 'agy-test-1',
          [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: nonOptIn,
        }),
      )
      assert.equal(parsedStrict.allow_unpinned_projects, false)
    }

    // Missing required identity env vars
    for (const missingVar of [ACTOR_ID_ENV_VAR, HOST_ENV_VAR, INSTANCE_ENV_VAR]) {
      const env = buildTestEnv({
        [DATA_DIR_ENV_VAR]: safeTempDir,
        [ACTOR_ID_ENV_VAR]: 'actor-b',
        [HOST_ENV_VAR]: 'agy',
        [INSTANCE_ENV_VAR]: 'agy-test-1',
        [missingVar]: undefined,
      })
      assert.throws(() => parseBindingConfigFromEnv(env), new RegExp(missingVar))

      const blankEnv = buildTestEnv({
        [DATA_DIR_ENV_VAR]: safeTempDir,
        [ACTOR_ID_ENV_VAR]: 'actor-b',
        [HOST_ENV_VAR]: 'agy',
        [INSTANCE_ENV_VAR]: 'agy-test-1',
        [missingVar]: '   ',
      })
      assert.throws(() => parseBindingConfigFromEnv(blankEnv), new RegExp(missingVar))
    }

    // Reserved & unknown producer values
    for (const badProducer of [...RESERVED_PRODUCERS, 'admin', '']) {
      assert.throws(
        () =>
          parseBindingConfigFromEnv(
            buildTestEnv({
              [DATA_DIR_ENV_VAR]: safeTempDir,
              [ACTOR_ID_ENV_VAR]: 'actor-b',
              [HOST_ENV_VAR]: 'agy',
              [INSTANCE_ENV_VAR]: 'agy-test-1',
              [PRODUCER_ENV_VAR]: badProducer,
            }),
          ),
        /LETHEMNESIS_PRODUCER/i,
      )
    }

    // Path-traversal, reserved device name, and prototype-key actor_id values
    for (const badActor of ['../evil', '..\\evil', 'a/b', 'a\\b', 'CON', '__proto__', 'constructor']) {
      assert.throws(() =>
        parseBindingConfigFromEnv(
          buildTestEnv({
            [DATA_DIR_ENV_VAR]: safeTempDir,
            [ACTOR_ID_ENV_VAR]: badActor,
            [HOST_ENV_VAR]: 'agy',
            [INSTANCE_ENV_VAR]: 'agy-test-1',
          }),
        ),
      )
    }

    // Unsafe LETHEMNESIS_DATA_DIR values
    const unsafeDataDirs: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      './relative-dir',
      FORBIDDEN_REAL_DATA_DIR_DEFAULT,
      path.join(FORBIDDEN_REAL_DATA_DIR_DEFAULT, 'nested'),
      `\\\\?\\${FORBIDDEN_REAL_DATA_DIR_DEFAULT}`,
      REPO_ROOT,
      path.join(REPO_ROOT, 'tmp-data'),
    ]
    for (const badDir of unsafeDataDirs) {
      assert.throws(() =>
        parseBindingConfigFromEnv(
          buildTestEnv({
            [DATA_DIR_ENV_VAR]: badDir,
            [ACTOR_ID_ENV_VAR]: 'actor-b',
            [HOST_ENV_VAR]: 'agy',
            [INSTANCE_ENV_VAR]: 'agy-test-1',
          }),
        ),
      )
    }
  } finally {
    await rm(safeTempDir, { recursive: true, force: true })
  }
})

test('real mcp/stdio.ts process rejects missing/forged bindings and unsafe data dirs without touching stdout or real store', async () => {
  const safeTempDir = await createTempDir('lethemnesis-bind-proc-')
  const realStoreExistedBefore = existsSync(FORBIDDEN_REAL_DATA_DIR_DEFAULT)

  try {
    const baseValid: Record<string, string> = {
      [DATA_DIR_ENV_VAR]: safeTempDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
    }

    const rejectionCases: Array<{
      readonly label: string
      readonly env: Record<string, string | undefined>
    }> = [
      { label: 'missing actor_id', env: { ...baseValid, [ACTOR_ID_ENV_VAR]: undefined } },
      { label: 'missing host', env: { ...baseValid, [HOST_ENV_VAR]: undefined } },
      { label: 'missing instance', env: { ...baseValid, [INSTANCE_ENV_VAR]: undefined } },
      { label: 'reserved producer human', env: { ...baseValid, [PRODUCER_ENV_VAR]: 'human' } },
      {
        label: 'reserved producer sidecar_extractor',
        env: { ...baseValid, [PRODUCER_ENV_VAR]: 'sidecar_extractor' },
      },
      { label: 'reserved producer dream', env: { ...baseValid, [PRODUCER_ENV_VAR]: 'dream' } },
      { label: 'path-traversal actor_id', env: { ...baseValid, [ACTOR_ID_ENV_VAR]: '../evil' } },
      { label: 'empty dataDir', env: { ...baseValid, [DATA_DIR_ENV_VAR]: '' } },
      {
        label: 'protected real dataDir',
        env: { ...baseValid, [DATA_DIR_ENV_VAR]: FORBIDDEN_REAL_DATA_DIR_DEFAULT },
      },
      {
        label: 'in-repo dataDir',
        env: { ...baseValid, [DATA_DIR_ENV_VAR]: path.join(REPO_ROOT, 'forbidden-in-repo-data') },
      },
    ]

    for (const c of rejectionCases) {
      const res = await runStdioProcessOnce(c.env)
      assert.notEqual(res.code, 0, `${c.label}: expected non-zero exit code`)
      assert.equal(res.stdout, '', `${c.label}: expected zero stdout frames`)
      assert.match(
        res.stderr,
        /startup failed/i,
        `${c.label}: expected diagnostic error on stderr, got: ${res.stderr}`,
      )
    }

    assert.equal(
      existsSync(FORBIDDEN_REAL_DATA_DIR_DEFAULT),
      realStoreExistedBefore,
      'Real data directory presence must remain unchanged',
    )
  } finally {
    await rm(safeTempDir, { recursive: true, force: true })
  }
})

test('MCP adapter exposes strictly 4 tools and rejects all injected forbidden caller fields with needs_input', async () => {
  const dataDir = await createTempDir('lethemnesis-bind-forbid-')
  const wsDir = await createTempDir('lethemnesis-bind-forbid-ws-')
  let client: ConnectedMcpClient | undefined

  try {
    const store = createStore({ dataDir, env: { [TEST_MODE_ENV_VAR]: '1' } })
    await store.registerProject({ project_id: 'demo-a', paths: [wsDir] })

    client = await connectMcpClient('agy-forbid-client', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
      [PROJECT_ID_ENV_VAR]: 'demo-a',
    })

    const listed = await client.client.listTools()
    const toolNames = listed.tools.map((t) => t.name).sort()
    assert.deepEqual(toolNames, ['brief', 'get', 'propose', 'search'])
    for (const tool of listed.tools) {
      assert.equal(tool.outputSchema, undefined, `${tool.name} must not advertise outputSchema`)
    }

    const baseChange = {
      kind: 'progress',
      stage: 'implemented',
      topic: 'bind.guard',
      text: 'Guard check entry',
      basis: 'Synthetic unit test',
      root_source_ids: ['SRC-GUARD-1'],
    }

    for (const forbiddenField of FORBIDDEN_CALLER_FIELDS) {
      const injectedVal =
        forbiddenField === 'approved'
          ? true
          : forbiddenField === 'seed'
            ? { id: 'D9', rev: 1 }
            : 'forged-value'

      // 1) Top-level injection on propose
      const topPropose = await callToolJson(client, 'propose', {
        target: { space: 'project', project_id: 'demo-a' },
        change: baseChange,
        operation_id: `op-top-${forbiddenField}`,
        [forbiddenField]: injectedVal,
      })
      assert.equal(topPropose.isError, false, `propose top-level ${forbiddenField} must be normal result`)
      const topBody = topPropose.json as ProposeResult
      assert.equal(topBody.status, 'needs_input')
      assert.match(topBody.message ?? '', new RegExp(forbiddenField))

      // 2) Nested injection inside change on propose
      const nestedPropose = await callToolJson(client, 'propose', {
        target: { space: 'project', project_id: 'demo-a' },
        change: { ...baseChange, [forbiddenField]: injectedVal },
        operation_id: `op-nested-${forbiddenField}`,
      })
      assert.equal(nestedPropose.isError, false, `propose nested ${forbiddenField} must be normal result`)
      const nestedBody = nestedPropose.json as ProposeResult
      assert.equal(nestedBody.status, 'needs_input')
      assert.match(nestedBody.message ?? '', new RegExp(forbiddenField))

      // 3) Read tools (brief / search / get) injection
      const briefRes = await callToolJson(client, 'brief', {
        target: { space: 'project', project_id: 'demo-a' },
        [forbiddenField]: injectedVal,
      })
      assert.equal(briefRes.isError, false)
      assert.equal((briefRes.json as ErrorResult).error, 'needs_input')

      const searchRes = await callToolJson(client, 'search', {
        target: { space: 'project', project_id: 'demo-a' },
        query: { mode: 'recent' },
        [forbiddenField]: injectedVal,
      })
      assert.equal(searchRes.isError, false)
      assert.equal((searchRes.json as ErrorResult).error, 'needs_input')

      const getRes = await callToolJson(client, 'get', {
        target: { space: 'project', project_id: 'demo-a' },
        id: 'R1',
        [forbiddenField]: injectedVal,
      })
      assert.equal(getRes.isError, false)
      assert.equal((getRes.json as ErrorResult).error, 'needs_input')
    }

    // 4) Nested forbidden field inside target and caller-supplied status inside change
    const nestedTargetPropose = await callToolJson(client, 'propose', {
      target: { space: 'project', project_id: 'demo-a', actor_id: 'actor-a' },
      change: baseChange,
      operation_id: 'op-nested-target-actor',
    })
    assert.equal(nestedTargetPropose.isError, false)
    assert.equal((nestedTargetPropose.json as ProposeResult).status, 'needs_input')

    const statusInjectPropose = await callToolJson(client, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      change: { ...baseChange, status: 'confirmed' },
      operation_id: 'op-nested-change-status',
    })
    assert.equal(statusInjectPropose.isError, false)
    assert.equal((statusInjectPropose.json as ProposeResult).status, 'needs_input')

    assert.equal(client.getStderr(), '', 'Healthy adapter session must not emit stderr errors')

    // Confirm zero records or proposals were persisted despite all forged attempts
    const state = await store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.equal(state.records.length, 0)
    assert.equal(state.proposals.length, 0)
  } finally {
    await client?.close()
    await cleanupDataDir(dataDir)
    await rm(wsDir, { recursive: true, force: true })
  }
})

test('Three-role shared demo store: actor-a (codex), actor-b (agy), actor-c (dsh) share one daemon and hand off demo-a', async () => {
  const dataDir = await createTempDir('lethemnesis-bind-three-')
  const wsDir = await createTempDir('lethemnesis-bind-three-ws-')
  const clients: ConnectedMcpClient[] = []

  try {
    const store = createStore({ dataDir, env: { [TEST_MODE_ENV_VAR]: '1' } })
    await store.registerProject({ project_id: 'demo-a', paths: [wsDir] })

    const clientA = await connectMcpClient('codex-actor-a', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-a',
      [HOST_ENV_VAR]: 'codex',
      [INSTANCE_ENV_VAR]: 'codex-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
      [PROJECT_ID_ENV_VAR]: 'demo-a',
    })
    clients.push(clientA)

    const clientB = await connectMcpClient('agy-actor-b', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
    })
    clients.push(clientB)

    const clientC = await connectMcpClient('dsh-actor-c', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-c',
      [HOST_ENV_VAR]: 'dsh',
      [INSTANCE_ENV_VAR]: 'dsh-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [PROJECT_ID_ENV_VAR]: 'demo-a',
    })
    clients.push(clientC)

    // Startup is side-effect free: daemon should not even be spawned before first tool call
    const beforeCallDaemon = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.equal(beforeCallDaemon, null, 'Adapter startup must be lazy and side-effect free')

    // 1) actor-a (codex) proposes a formal decision -> enters Inbox (pending)
    const propRes = await callToolJson(clientA, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-demo-decision-1',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch default import format to B after legacy deprecation',
        basis: 'Synthetic requirement req-17',
        root_source_ids: ['req-17'],
      },
    })
    assert.equal(propRes.isError, false)
    const propBody = propRes.json as ProposeResult
    assert.equal(propBody.status, 'pending')
    assert.ok(propBody.id, 'Pending decision must return proposal ID')
    assert.ok(propBody.reasons.includes('decision_change'))
    assert.ok(propBody.review_url, 'Pending decision must return local review_url')

    const daemonAfterA = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemonAfterA !== null, 'Daemon must be running after first tool call')
    const healthResp = await fetch(`${daemonAfterA.baseUrl}/health`)
    assert.equal(healthResp.status, 200)
    const healthJson = (await healthResp.json()) as {
      readonly ok: boolean
      readonly provisional_providers?: {
        readonly read: boolean
        readonly brief: boolean
        readonly transfer: boolean
      }
    }
    assert.equal(healthJson.ok, true)
    assert.deepEqual(healthJson.provisional_providers, {
      read: false,
      brief: false,
      transfer: false,
    })

    const expectedReviewUrl = `${daemonAfterA.baseUrl}/?space=project&project_id=demo-a&proposal=${encodeURIComponent(propBody.id)}`
    assert.equal(
      propBody.review_url,
      expectedReviewUrl,
      `review_url must carry scoped space, project_id, and proposal (${expectedReviewUrl})`,
    )
    assert.equal(
      propBody.review_url.includes(daemonAfterA.api_token),
      false,
      'review_url must never contain api_token or approval credentials',
    )

    // 2) actor-b (agy) records a tested observation -> recorded immediately
    const obsRes = await callToolJson(clientB, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-demo-obs-1',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'import.test',
        conditions: { environment: 'test', build: '42' },
        next_step: 'Verify production deployment and acceptance evidence',
        text: 'Format B passed automated test suite on build 42',
        basis: 'Synthetic report R-42, test build 42',
        root_source_ids: ['R-42'],
      },
    })
    assert.equal(obsRes.isError, false)
    const obsBody = obsRes.json as ProposeResult
    assert.equal(obsBody.status, 'recorded')
    assert.ok(obsBody.id, 'Recorded observation must return record ID')

    const daemonAfterB = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemonAfterB !== null)
    assert.equal(daemonAfterB.instance_id, daemonAfterA.instance_id)
    assert.equal(daemonAfterB.pid, daemonAfterA.pid)

    // 3) actor-c (dsh) reads brief, search(recent), and get
    const briefRes = await callToolJson(clientC, 'brief', {
      target: { space: 'project', project_id: 'demo-a' },
    })
    assert.equal(briefRes.isError, false)
    const briefBody = briefRes.json as BriefResult
    assert.deepEqual(briefBody.lines, [])
    assert.equal(briefBody.text, '')

    const recentRes = await callToolJson(clientC, 'search', {
      target: { space: 'project', project_id: 'demo-a' },
      query: { mode: 'recent' },
    })
    assert.equal(recentRes.isError, false)
    const recentBody = recentRes.json as SearchResult
    assert.equal(recentBody.items.length, 1)
    assert.equal(recentBody.items[0]?.id, obsBody.id)
    assert.equal(recentBody.items[0]?.actor_id, 'actor-b')
    assert.equal(recentBody.items[0]?.producer, 'agent_direct')
    assert.deepEqual(recentBody.items[0]?.root_source_ids, ['R-42'])

    const getObsRes = await callToolJson(clientC, 'get', {
      target: { space: 'project', project_id: 'demo-a' },
      id: obsBody.id,
    })
    assert.equal(getObsRes.isError, false)
    const getObsBody = getObsRes.json as GetResult
    assert.equal(getObsBody.item.id, obsBody.id)
    assert.equal(getObsBody.item.actor_id, 'actor-b')
    assert.equal(getObsBody.item.host, 'agy')
    assert.equal(getObsBody.item.instance, 'agy-test-1')
    assert.equal(getObsBody.item.source_status, 'unverifiable')
    assert.deepEqual(getObsBody.item.conditions, { environment: 'test', build: '42' })

    // Pending proposal is unavailable via get (no premature leakage)
    const getPendingRes = await callToolJson(clientC, 'get', {
      target: { space: 'project', project_id: 'demo-a' },
      id: propBody.id,
    })
    assert.equal(getPendingRes.isError, false)
    assert.deepEqual(getPendingRes.json, { error: 'unavailable' })

    // Verify all three clients stayed on the exact same single daemon instance
    const daemonAfterC = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemonAfterC !== null)
    assert.equal(daemonAfterC.instance_id, daemonAfterA.instance_id)
    assert.equal(daemonAfterC.pid, daemonAfterA.pid)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await cleanupDataDir(dataDir)
    await rm(wsDir, { recursive: true, force: true })
  }
})

test('Personal space ownership isolation & same actor_id switching host ("同 ID 新宿主")', async () => {
  const dataDir = await createTempDir('lethemnesis-bind-personal-')
  const wsDir = await createTempDir('lethemnesis-bind-personal-ws-')
  const clients: ConnectedMcpClient[] = []

  try {
    const store = createStore({ dataDir, env: { [TEST_MODE_ENV_VAR]: '1' } })
    await store.registerProject({ project_id: 'demo-a', paths: [wsDir] })

    const clientA = await connectMcpClient('codex-actor-a', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-a',
      [HOST_ENV_VAR]: 'codex',
      [INSTANCE_ENV_VAR]: 'codex-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
    })
    clients.push(clientA)

    const clientB_agy = await connectMcpClient('agy-actor-b', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
    })
    clients.push(clientB_agy)

    const clientC = await connectMcpClient('dsh-actor-c', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-c',
      [HOST_ENV_VAR]: 'dsh',
      [INSTANCE_ENV_VAR]: 'dsh-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
      [WORKSPACE_DIR_ENV_VAR]: wsDir,
    })
    clients.push(clientC)

    // actor-b writes a personal episode from host=agy
    const writePersonal = await callToolJson(clientB_agy, 'propose', {
      target: { space: 'personal', project_id: 'demo-a' },
      operation_id: 'op-personal-b-1',
      change: {
        kind: 'episode',
        stage: 'general',
        topic: 'workflow.calibration',
        text: 'Personal calibration episode marker-alpha-739 for actor-b',
        basis: 'Personal test note note-739',
        root_source_ids: ['PERS-SRC-739'],
        firsthand: true,
      },
    })
    assert.equal(writePersonal.isError, false)
    const writeBody = writePersonal.json as ProposeResult
    assert.equal(writeBody.status, 'recorded')
    assert.ok(writeBody.id, 'Personal episode must return an ID')
    const personalId = writeBody.id

    const daemonBeforeSwitch = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemonBeforeSwitch !== null)

    // Owner (actor-b on agy) retrieves via search and get
    const ownerSearch = await callToolJson(clientB_agy, 'search', {
      target: { space: 'personal' },
      query: 'marker-alpha-739',
    })
    assert.equal(ownerSearch.isError, false)
    assert.equal((ownerSearch.json as SearchResult).items.length, 1)
    assert.equal((ownerSearch.json as SearchResult).items[0]?.id, personalId)

    const ownerGet = await callToolJson(clientB_agy, 'get', {
      target: { space: 'personal' },
      id: personalId,
    })
    assert.equal(ownerGet.isError, false)
    assert.equal((ownerGet.json as GetResult).item.id, personalId)
    assert.equal((ownerGet.json as GetResult).item.actor_id, 'actor-b')
    assert.equal((ownerGet.json as GetResult).item.host, 'agy')

    // Other actors (actor-a and actor-c) must see zero leakage and identical { error: 'unavailable' }
    for (const other of [clientA, clientC]) {
      const missingRes = await callToolJson(other, 'get', {
        target: { space: 'personal' },
        id: 'NONEXISTENT-999',
      })
      const crossActorRes = await callToolJson(other, 'get', {
        target: { space: 'personal' },
        id: personalId,
      })
      const crossActorProjectScoped = await callToolJson(other, 'get', {
        target: { space: 'personal', project_id: 'demo-a' },
        id: personalId,
      })

      assert.equal(crossActorRes.isError, false)
      assert.deepEqual(crossActorRes.json, { error: 'unavailable' })
      assert.deepEqual(
        crossActorRes.json,
        missingRes.json,
        'Unauthorized personal get must be indistinguishable from nonexistent ID',
      )
      assert.equal(crossActorRes.rawText, missingRes.rawText)
      assert.deepEqual(crossActorProjectScoped.json, { error: 'unavailable' })

      const otherSearchText = await callToolJson(other, 'search', {
        target: { space: 'personal' },
        query: 'marker-alpha-739',
      })
      assert.equal(otherSearchText.isError, false)
      assert.deepEqual(otherSearchText.json, { items: [] })

      const otherSearchRecent = await callToolJson(other, 'search', {
        target: { space: 'personal' },
        query: { mode: 'recent' },
      })
      assert.equal(otherSearchRecent.isError, false)
      assert.deepEqual(otherSearchRecent.json, { items: [] })

      // Cannot guess personal ID through project space either
      const projectProbe = await callToolJson(other, 'get', {
        target: { space: 'project', project_id: 'demo-a' },
        id: personalId,
      })
      assert.deepEqual(projectProbe.json, { error: 'unavailable' })
    }

    // 4th client: SAME actor_id ('actor-b') switching to host 'dsh' ("同 ID 新宿主")
    const clientB_dsh = await connectMcpClient('dsh-actor-b-alt', {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'dsh',
      [INSTANCE_ENV_VAR]: 'dsh-alt-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
    })
    clients.push(clientB_dsh)

    const altSearch = await callToolJson(clientB_dsh, 'search', {
      target: { space: 'personal' },
      query: 'marker-alpha-739',
    })
    assert.equal(altSearch.isError, false)
    const altSearchBody = altSearch.json as SearchResult
    assert.equal(altSearchBody.items.length, 1)
    assert.equal(altSearchBody.items[0]?.id, personalId)

    const altGet = await callToolJson(clientB_dsh, 'get', {
      target: { space: 'personal' },
      id: personalId,
    })
    assert.equal(altGet.isError, false)
    const altGetBody = altGet.json as GetResult
    assert.equal(altGetBody.item.id, personalId)
    assert.equal(altGetBody.item.actor_id, 'actor-b')
    assert.equal(altGetBody.item.host, 'agy')
    assert.match(altGetBody.item.text, /marker-alpha-739/)

    // Writing from the new host is immediately readable from the original host under same actor_id
    const altWrite = await callToolJson(clientB_dsh, 'propose', {
      target: { space: 'personal' },
      operation_id: 'op-personal-b-dsh-2',
      change: {
        kind: 'episode',
        stage: 'general',
        topic: 'workflow.calibration',
        text: 'Follow-up personal episode marker-beta-842 written on dsh',
        basis: 'Personal test note note-842',
        root_source_ids: ['PERS-SRC-842'],
      },
    })
    assert.equal(altWrite.isError, false)
    const altWriteId = (altWrite.json as ProposeResult).id
    assert.ok(altWriteId)

    const backOnAgyGet = await callToolJson(clientB_agy, 'get', {
      target: { space: 'personal' },
      id: altWriteId,
    })
    assert.equal(backOnAgyGet.isError, false)
    assert.equal((backOnAgyGet.json as GetResult).item.host, 'dsh')
    assert.equal((backOnAgyGet.json as GetResult).item.instance, 'dsh-alt-1')

    // Confirm single daemon instance remained shared across all 4 clients
    const daemonAfterSwitch = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemonAfterSwitch !== null)
    assert.equal(daemonAfterSwitch.instance_id, daemonBeforeSwitch.instance_id)
    assert.equal(daemonAfterSwitch.pid, daemonBeforeSwitch.pid)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await cleanupDataDir(dataDir)
    await rm(wsDir, { recursive: true, force: true })
  }
})

test('Unknown/unbound workspace & duplicate folder basename isolation (project returns unbound while global/personal still work)', async () => {
  const dataDir = await createTempDir('lethemnesis-bind-unbound-')
  const wsRoot = await createTempDir('lethemnesis-bind-basenames-')
  const dir1App = path.join(wsRoot, 'dir1', 'app')
  const dir2App = path.join(wsRoot, 'dir2', 'app')
  const dir3App = path.join(wsRoot, 'dir3', 'app')
  const clients: ConnectedMcpClient[] = []

  try {
    await mkdir(dir1App, { recursive: true })
    await mkdir(dir2App, { recursive: true })
    await mkdir(dir3App, { recursive: true })

    const store = createStore({ dataDir, env: { [TEST_MODE_ENV_VAR]: '1' } })
    await store.registerProject({ project_id: 'demo-a', paths: [dir1App] })
    await store.registerProject({ project_id: 'demo-b', paths: [dir2App] })

    // Direct unit check of resolveEffectiveBinding across identical basenames
    const envBase = {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-test-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
    }
    const resolvedDir1 = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(buildTestEnv({ ...envBase, [WORKSPACE_DIR_ENV_VAR]: dir1App })),
      store,
    )
    const resolvedDir2 = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(buildTestEnv({ ...envBase, [WORKSPACE_DIR_ENV_VAR]: dir2App })),
      store,
    )
    const resolvedDir3 = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(buildTestEnv({ ...envBase, [WORKSPACE_DIR_ENV_VAR]: dir3App })),
      store,
    )
    const resolvedMismatch = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(
        buildTestEnv({
          ...envBase,
          [WORKSPACE_DIR_ENV_VAR]: dir1App,
          [PROJECT_ID_ENV_VAR]: 'demo-b',
        }),
      ),
      store,
    )
    assert.equal(resolvedDir1.bound_project_id, 'demo-a')
    assert.equal(resolvedDir2.bound_project_id, 'demo-b')
    assert.equal(resolvedDir3.bound_project_id, null)
    assert.equal(resolvedMismatch.bound_project_id, null)

    // Spawn 3 real MCP stdio clients bound to dir1/app, dir2/app, and unregistered dir3/app
    const clientDir1 = await connectMcpClient('agy-dir1-app', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-dir1',
      [WORKSPACE_DIR_ENV_VAR]: dir1App,
    })
    clients.push(clientDir1)

    const clientDir2 = await connectMcpClient('agy-dir2-app', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-dir2',
      [WORKSPACE_DIR_ENV_VAR]: dir2App,
    })
    clients.push(clientDir2)

    const clientDir3 = await connectMcpClient('agy-dir3-unbound', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-dir3',
      [WORKSPACE_DIR_ENV_VAR]: dir3App,
    })
    clients.push(clientDir3)

    // dir1/app writes & reads demo-a
    const writeA = await callToolJson(clientDir1, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-dir1-a',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'workspace.identity',
        text: 'Record belonging strictly to demo-a (dir1/app)',
        basis: 'Synthetic fixture A',
        root_source_ids: ['SRC-DIR1'],
      },
    })
    assert.equal(writeA.isError, false)
    const idA = (writeA.json as ProposeResult).id
    assert.equal((writeA.json as ProposeResult).status, 'recorded')
    assert.ok(idA)

    // dir2/app writes & reads demo-b
    const writeB = await callToolJson(clientDir2, 'propose', {
      target: { space: 'project', project_id: 'demo-b' },
      operation_id: 'op-dir2-b',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'workspace.identity',
        text: 'Record belonging strictly to demo-b (dir2/app)',
        basis: 'Synthetic fixture B',
        root_source_ids: ['SRC-DIR2'],
      },
    })
    assert.equal(writeB.isError, false)
    const idB = (writeB.json as ProposeResult).id
    assert.equal((writeB.json as ProposeResult).status, 'recorded')
    assert.ok(idB)

    // Cross-project mismatch: dir1/app querying demo-b returns { error: 'unbound' }
    for (const [toolName, args] of [
      ['brief', { target: { space: 'project', project_id: 'demo-b' } }],
      ['search', { target: { space: 'project', project_id: 'demo-b' }, query: { mode: 'recent' } }],
      ['get', { target: { space: 'project', project_id: 'demo-b' }, id: idB }],
      [
        'propose',
        {
          target: { space: 'project', project_id: 'demo-b' },
          operation_id: 'op-dir1-cross',
          change: {
            kind: 'progress',
            stage: 'implemented',
            topic: 'workspace.cross',
            text: 'Cross-project write attempt',
            basis: 'Synthetic test',
            root_source_ids: ['SRC-X'],
          },
        },
      ],
    ] as const) {
      const res = await callToolJson(clientDir1, toolName, args as Record<string, unknown>)
      assert.equal(res.isError, false, `${toolName} mismatch must be normal MCP result`)
      assert.equal((res.json as ErrorResult).error, 'unbound')
    }

    // Symmetrically, dir2/app querying demo-a returns { error: 'unbound' }
    const dir2Cross = await callToolJson(clientDir2, 'search', {
      target: { space: 'project', project_id: 'demo-a' },
      query: 'demo-a',
    })
    assert.equal(dir2Cross.isError, false)
    assert.equal((dir2Cross.json as ErrorResult).error, 'unbound')

    // Unregistered dir3/app (same basename 'app'): ALL project operations return { error: 'unbound' }
    for (const targetPid of ['demo-a', 'demo-b', 'demo-unknown']) {
      const uBrief = await callToolJson(clientDir3, 'brief', {
        target: { space: 'project', project_id: targetPid },
      })
      assert.equal(uBrief.isError, false)
      assert.equal((uBrief.json as ErrorResult).error, 'unbound')

      const uSearch = await callToolJson(clientDir3, 'search', {
        target: { space: 'project', project_id: targetPid },
        query: { mode: 'recent' },
      })
      assert.equal(uSearch.isError, false)
      assert.equal((uSearch.json as ErrorResult).error, 'unbound')

      const uGet = await callToolJson(clientDir3, 'get', {
        target: { space: 'project', project_id: targetPid },
        id: idA,
      })
      assert.equal(uGet.isError, false)
      assert.equal((uGet.json as ErrorResult).error, 'unbound')

      const uPropose = await callToolJson(clientDir3, 'propose', {
        target: { space: 'project', project_id: targetPid },
        operation_id: `op-dir3-${targetPid}`,
        change: {
          kind: 'progress',
          stage: 'general',
          topic: 'workspace.unbound',
          text: 'Should be rejected as unbound',
          basis: 'Synthetic test',
          root_source_ids: ['SRC-U'],
        },
      })
      assert.equal(uPropose.isError, false)
      assert.equal((uPropose.json as ErrorResult).error, 'unbound')
    }

    // Unbound workspace MUST NOT block bound actor from using global or personal spaces!
    const unboundGlobalBrief = await callToolJson(clientDir3, 'brief', {
      target: { space: 'global' },
    })
    assert.equal(unboundGlobalBrief.isError, false)
    assert.deepEqual(unboundGlobalBrief.json, { lines: [], text: '' })

    const unboundGlobalPropose = await callToolJson(clientDir3, 'propose', {
      target: { space: 'global' },
      operation_id: 'op-dir3-global-1',
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'style.concise',
        text: 'Prefer concise change summaries across projects',
        basis: 'Synthetic global test preference',
        root_source_ids: ['SRC-GLOBAL-1'],
      },
    })
    assert.equal(unboundGlobalPropose.isError, false)
    const globalPropBody = unboundGlobalPropose.json as ProposeResult
    assert.equal(globalPropBody.status, 'pending')
    assert.ok(globalPropBody.id)
    assert.ok(globalPropBody.reasons.includes('global_change'))
    assert.ok(globalPropBody.reasons.includes('long_term_preference'))
    const unboundDaemon = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(unboundDaemon !== null)
    assert.equal(
      globalPropBody.review_url,
      `${unboundDaemon.baseUrl}/?space=global&proposal=${encodeURIComponent(globalPropBody.id)}`,
    )

    const unboundPersonalWrite = await callToolJson(clientDir3, 'propose', {
      target: { space: 'personal' },
      operation_id: 'op-dir3-personal-1',
      change: {
        kind: 'episode',
        stage: 'general',
        topic: 'personal.unbound.ok',
        text: 'Personal note recorded while working in an unregistered directory',
        basis: 'Synthetic personal note',
        root_source_ids: ['SRC-PERS-UNBOUND'],
      },
    })
    assert.equal(unboundPersonalWrite.isError, false)
    const personalId = (unboundPersonalWrite.json as ProposeResult).id
    assert.equal((unboundPersonalWrite.json as ProposeResult).status, 'recorded')
    assert.ok(personalId)

    const unboundPersonalGet = await callToolJson(clientDir3, 'get', {
      target: { space: 'personal' },
      id: personalId,
    })
    assert.equal(unboundPersonalGet.isError, false)
    assert.equal((unboundPersonalGet.json as GetResult).item.id, personalId)

    // Explicit LETHEMNESIS_PROJECT_ID pinning also enforces strict project isolation
    const clientPinnedA = await connectMcpClient('agy-pinned-demo-a', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-pin-a',
      [PROJECT_ID_ENV_VAR]: 'demo-a',
    })
    clients.push(clientPinnedA)

    const pinnedReadA = await callToolJson(clientPinnedA, 'get', {
      target: { space: 'project', project_id: 'demo-a' },
      id: idA,
    })
    assert.equal(pinnedReadA.isError, false)
    assert.equal((pinnedReadA.json as GetResult).item.id, idA)

    const pinnedReadB = await callToolJson(clientPinnedA, 'get', {
      target: { space: 'project', project_id: 'demo-b' },
      id: idB,
    })
    assert.equal(pinnedReadB.isError, false)
    assert.equal((pinnedReadB.json as ErrorResult).error, 'unbound')

    // Unregistered LETHEMNESIS_PROJECT_ID rejects project targets while keeping global/personal usable
    const clientPinnedMissing = await connectMcpClient('agy-pinned-missing', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-pin-missing',
      [PROJECT_ID_ENV_VAR]: 'demo-unregistered',
    })
    clients.push(clientPinnedMissing)

    const missingProjBrief = await callToolJson(clientPinnedMissing, 'brief', {
      target: { space: 'project', project_id: 'demo-a' },
    })
    assert.equal(missingProjBrief.isError, false)
    assert.equal((missingProjBrief.json as ErrorResult).error, 'unbound')

    const missingProjPersonal = await callToolJson(clientPinnedMissing, 'get', {
      target: { space: 'personal' },
      id: personalId,
    })
    assert.equal(missingProjPersonal.isError, false)
    assert.equal((missingProjPersonal.json as GetResult).item.id, personalId)
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await cleanupDataDir(dataDir)
    await rm(wsRoot, { recursive: true, force: true })
  }
})

test('Strict default unpinned entry rejects project targets while explicit LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1 allows registered projects only', async () => {
  const dataDir = await createTempDir('lethemnesis-bind-unpinned-')
  const wsRoot = await createTempDir('lethemnesis-bind-unpinned-ws-')
  const dirA = path.join(wsRoot, 'proj-a')
  const dirB = path.join(wsRoot, 'proj-b')
  const clients: ConnectedMcpClient[] = []

  try {
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })

    const store = createStore({ dataDir, env: { [TEST_MODE_ENV_VAR]: '1' } })
    await store.registerProject({ project_id: 'demo-a', paths: [dirA] })
    await store.registerProject({ project_id: 'demo-b', paths: [dirB] })

    const envBase = {
      [DATA_DIR_ENV_VAR]: dataDir,
      [ACTOR_ID_ENV_VAR]: 'actor-b',
      [HOST_ENV_VAR]: 'agy',
      [INSTANCE_ENV_VAR]: 'agy-unpinned-1',
      [PRODUCER_ENV_VAR]: 'agent_direct',
    }

    // Unit checks on resolveEffectiveBinding
    const resolvedDefault = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(buildTestEnv(envBase)),
      store,
    )
    assert.equal(resolvedDefault.bound_project_id, null)

    const resolvedZero = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(
        buildTestEnv({ ...envBase, [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: '0' }),
      ),
      store,
    )
    assert.equal(resolvedZero.bound_project_id, null)

    const resolvedOptIn = await resolveEffectiveBinding(
      parseBindingConfigFromEnv(
        buildTestEnv({ ...envBase, [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: '1' }),
      ),
      store,
    )
    assert.equal(resolvedOptIn.bound_project_id, undefined)

    // 1) Unpinned default entry (neither WORKSPACE_DIR nor PROJECT_ID, no ALLOW_UNPINNED_PROJECTS=1)
    const clientUnpinnedDefault = await connectMcpClient('agy-unpinned-default', envBase)
    clients.push(clientUnpinnedDefault)

    for (const [toolName, args] of [
      ['brief', { target: { space: 'project', project_id: 'demo-a' } }],
      ['search', { target: { space: 'project', project_id: 'demo-a' }, query: { mode: 'recent' } }],
      ['get', { target: { space: 'project', project_id: 'demo-a' }, id: 'R1' }],
      [
        'propose',
        {
          target: { space: 'project', project_id: 'demo-a' },
          operation_id: 'op-unpinned-default-blocked',
          change: {
            kind: 'progress',
            stage: 'implemented',
            topic: 'unpinned.blocked',
            text: 'Must be rejected when unpinned by default',
            basis: 'Synthetic strict binding test',
            root_source_ids: ['SRC-UNPIN-1'],
          },
        },
      ],
    ] as const) {
      const res = await callToolJson(clientUnpinnedDefault, toolName, args as Record<string, unknown>)
      assert.equal(res.isError, false, `${toolName} on unpinned default must return normal result`)
      assert.equal((res.json as ErrorResult).error, 'unbound')
    }

    // global and personal spaces still work on an unpinned default entry
    const unpinnedGlobalBrief = await callToolJson(clientUnpinnedDefault, 'brief', {
      target: { space: 'global' },
    })
    assert.equal(unpinnedGlobalBrief.isError, false)
    assert.deepEqual(unpinnedGlobalBrief.json, { lines: [], text: '' })

    const unpinnedGlobalPropose = await callToolJson(clientUnpinnedDefault, 'propose', {
      target: { space: 'global' },
      operation_id: 'op-unpinned-global-1',
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'style.unpinned',
        text: 'Global preference remains proposable without a pinned project',
        basis: 'Synthetic global test',
        root_source_ids: ['SRC-UNPIN-G1'],
      },
    })
    assert.equal(unpinnedGlobalPropose.isError, false)
    const unpinnedGlobalBody = unpinnedGlobalPropose.json as ProposeResult
    assert.equal(unpinnedGlobalBody.status, 'pending')
    assert.ok(unpinnedGlobalBody.id)

    const daemon = await probeDaemon(dataDir, { env: { [TEST_MODE_ENV_VAR]: '1' } })
    assert.ok(daemon !== null)
    const healthResp = await fetch(`${daemon.baseUrl}/health`)
    assert.equal(healthResp.status, 200)
    const healthBody = (await healthResp.json()) as {
      readonly provisional_providers?: {
        readonly read: boolean
        readonly brief: boolean
        readonly transfer: boolean
      }
    }
    assert.deepEqual(healthBody.provisional_providers, {
      read: false,
      brief: false,
      transfer: false,
    })
    assert.equal(
      unpinnedGlobalBody.review_url,
      `${daemon.baseUrl}/?space=global&proposal=${encodeURIComponent(unpinnedGlobalBody.id)}`,
    )

    const unpinnedPersonalWrite = await callToolJson(clientUnpinnedDefault, 'propose', {
      target: { space: 'personal' },
      operation_id: 'op-unpinned-personal-1',
      change: {
        kind: 'episode',
        stage: 'general',
        topic: 'personal.unpinned',
        text: 'Personal episode still works without project pin',
        basis: 'Synthetic personal note',
        root_source_ids: ['SRC-UNPIN-P1'],
      },
    })
    assert.equal(unpinnedPersonalWrite.isError, false)
    const unpinnedPersonalBody = unpinnedPersonalWrite.json as ProposeResult
    assert.equal(unpinnedPersonalBody.status, 'recorded')
    assert.ok(unpinnedPersonalBody.id)

    const unpinnedPersonalGet = await callToolJson(clientUnpinnedDefault, 'get', {
      target: { space: 'personal' },
      id: unpinnedPersonalBody.id,
    })
    assert.equal(unpinnedPersonalGet.isError, false)
    assert.equal((unpinnedPersonalGet.json as GetResult).item.id, unpinnedPersonalBody.id)

    // 2) Explicit opt-in LETHEMNESIS_ALLOW_UNPINNED_PROJECTS=1 allows registered projects by project_id
    const clientOptIn = await connectMcpClient('agy-unpinned-opt-in', {
      ...envBase,
      [INSTANCE_ENV_VAR]: 'agy-optin-1',
      [ALLOW_UNPINNED_PROJECTS_ENV_VAR]: '1',
    })
    clients.push(clientOptIn)

    const optInWriteA = await callToolJson(clientOptIn, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-optin-a-obs',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'optin.a',
        conditions: { environment: 'test', build: '101' },
        text: 'Registered project demo-a accessible with opt-in flag',
        basis: 'Synthetic opt-in test A',
        root_source_ids: ['SRC-OPTIN-A'],
      },
    })
    assert.equal(optInWriteA.isError, false)
    const optInWriteABody = optInWriteA.json as ProposeResult
    assert.equal(optInWriteABody.status, 'recorded')
    assert.ok(optInWriteABody.id)

    const optInGetA = await callToolJson(clientOptIn, 'get', {
      target: { space: 'project', project_id: 'demo-a' },
      id: optInWriteABody.id,
    })
    assert.equal(optInGetA.isError, false)
    assert.equal((optInGetA.json as GetResult).item.id, optInWriteABody.id)

    // Distinct scoped review_url for P1 in demo-a vs P1 in demo-b
    const optInDecA = await callToolJson(clientOptIn, 'propose', {
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-optin-a-dec',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'optin.decision',
        text: 'Decision candidate in demo-a',
        basis: 'Synthetic spec A',
        root_source_ids: ['SRC-DEC-A'],
      },
    })
    const optInDecABody = optInDecA.json as ProposeResult
    assert.equal(optInDecABody.status, 'pending')
    assert.ok(optInDecABody.id)
    assert.equal(
      optInDecABody.review_url,
      `${daemon.baseUrl}/?space=project&project_id=demo-a&proposal=${encodeURIComponent(optInDecABody.id)}`,
    )

    const optInDecB = await callToolJson(clientOptIn, 'propose', {
      target: { space: 'project', project_id: 'demo-b' },
      operation_id: 'op-optin-b-dec',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'optin.decision',
        text: 'Decision candidate in demo-b',
        basis: 'Synthetic spec B',
        root_source_ids: ['SRC-DEC-B'],
      },
    })
    const optInDecBBody = optInDecB.json as ProposeResult
    assert.equal(optInDecBBody.status, 'pending')
    assert.ok(optInDecBBody.id)
    assert.equal(
      optInDecBBody.review_url,
      `${daemon.baseUrl}/?space=project&project_id=demo-b&proposal=${encodeURIComponent(optInDecBBody.id)}`,
    )
    assert.notEqual(optInDecABody.review_url, optInDecBBody.review_url)

    // Unregistered project MUST still return { error: 'unbound' } even with opt-in enabled
    for (const [toolName, args] of [
      ['brief', { target: { space: 'project', project_id: 'demo-unregistered' } }],
      [
        'search',
        { target: { space: 'project', project_id: 'demo-unregistered' }, query: { mode: 'recent' } },
      ],
      ['get', { target: { space: 'project', project_id: 'demo-unregistered' }, id: 'R1' }],
      [
        'propose',
        {
          target: { space: 'project', project_id: 'demo-unregistered' },
          operation_id: 'op-optin-unreg',
          change: {
            kind: 'progress',
            stage: 'general',
            topic: 'optin.unreg',
            text: 'Must stay unbound for unregistered project',
            basis: 'Synthetic test',
            root_source_ids: ['SRC-UNREG'],
          },
        },
      ],
    ] as const) {
      const res = await callToolJson(clientOptIn, toolName, args as Record<string, unknown>)
      assert.equal(res.isError, false)
      assert.equal((res.json as ErrorResult).error, 'unbound')
    }
  } finally {
    await Promise.all(clients.map((c) => c.close()))
    await cleanupDataDir(dataDir)
    await rm(wsRoot, { recursive: true, force: true })
  }
})
