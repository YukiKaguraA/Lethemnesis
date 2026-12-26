import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import http from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import type {
  BindingContext,
  BriefModule,
  ReadModule,
  RecordEntry,
  TransferModule,
} from '../core/types.ts'
import { createEmptyPartitionState, seedConfirmedRecordForTest } from '../core/reduce.ts'
import { createStore, getRepoRoot } from '../core/store.ts'
import { createCoreHttpServer } from '../server/http.ts'
import {
  loadProviders,
  provisionalBriefModule,
  provisionalReadModule,
  provisionalTransferModule,
} from '../server/providers.ts'
import {
  ensureDaemon,
  getRuntimePaths,
  probeDaemon,
  startDaemonForeground,
  stopDaemon,
} from '../server/start.ts'
import { fileURLToPath } from 'node:url'

const START_SCRIPT = fileURLToPath(new URL('../server/start.ts', import.meta.url))

const execFileAsync = promisify(execFile)

async function makeTempDataDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), prefix))
}

async function getDeadPid(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    const pid = child.pid
    child.once('error', reject)
    child.once('exit', () => {
      if (typeof pid !== 'number') {
        reject(new Error('Failed to capture child PID'))
        return
      }
      resolve(pid)
    })
  })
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

async function readProcessCommandLine(pid: number): Promise<string | null> {
  if (process.platform !== 'win32') return null
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
      ],
      { windowsHide: true, timeout: 5000 },
    )
    const trimmed = stdout.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch {
    return null
  }
}

const TEST_BINDING: BindingContext = {
  actor_id: 'actor-a',
  host: 'test-host',
  instance: 'rt-test-1',
  producer: 'agent_direct',
}

test('3 concurrent ensureDaemon calls converge on 1 instance_id/pid with zero secrets in /health or argv', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-concurrent-')
  try {
    const [c1, c2, c3] = await Promise.all([
      ensureDaemon(dataDir),
      ensureDaemon(dataDir),
      ensureDaemon(dataDir),
    ])

    assert.equal(c1.instance_id, c2.instance_id)
    assert.equal(c2.instance_id, c3.instance_id)
    assert.equal(c1.pid, c2.pid)
    assert.equal(c2.pid, c3.pid)
    assert.equal(c1.port, c2.port)
    assert.equal(c2.port, c3.port)
    assert.equal(c1.api_token, c2.api_token)
    assert.equal(c1.host, '127.0.0.1')
    assert.ok(c1.api_token.length >= 64)

    // Probe /health and verify no tokens leak.
    const healthResp = await fetch(`${c1.baseUrl}/health`)
    assert.equal(healthResp.status, 200)
    const healthRaw = await healthResp.text()
    assert.equal(healthRaw.includes(c1.api_token), false)
    const health = JSON.parse(healthRaw) as Record<string, unknown>
    assert.equal(health['ok'], true)
    assert.equal(health['instance_id'], c1.instance_id)
    assert.equal(health['pid'], c1.pid)
    assert.equal(health['schema_version'], '0.1.5')

    // Verify daemon argv never contains api_token.
    const cmdLine = await readProcessCommandLine(c1.pid)
    if (cmdLine !== null) {
      assert.equal(cmdLine.includes(c1.api_token), false)
      assert.ok(cmdLine.includes('--daemon'))
    }
  } finally {
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('2 distinct temp data dirs remain isolated with separate daemons and stores', async () => {
  const dirA = await makeTempDataDir('lethemnesis-rt-iso-a-')
  const dirB = await makeTempDataDir('lethemnesis-rt-iso-b-')
  try {
    const storeA = createStore({ dataDir: dirA })
    await storeA.registerProject({
      project_id: 'demo-a',
      paths: [path.join(dirA, 'workspace-a')],
      now: '2026-12-23T00:00:00Z',
    })

    const [connA, connB] = await Promise.all([ensureDaemon(dirA), ensureDaemon(dirB)])
    assert.notEqual(connA.instance_id, connB.instance_id)
    assert.notEqual(connA.pid, connB.pid)
    assert.notEqual(connA.port, connB.port)
    assert.notEqual(connA.api_token, connB.api_token)

    const writeResp = await fetch(`${connA.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${connA.api_token}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'iso-op-1',
        change: {
          kind: 'progress',
          stage: 'implemented',
          topic: 'iso.check',
          text: 'Only in dirA',
          basis: 'unit test',
          root_source_ids: ['src-iso-1'],
        },
      }),
    })
    assert.equal(writeResp.status, 200)
    const writeJson = (await writeResp.json()) as { status: string; id?: string }
    assert.equal(writeJson.status, 'recorded')
    assert.equal(writeJson.id, 'R1')

    // Querying demo-a against dirB must return unbound (never crosses data dirs).
    const readBResp = await fetch(`${connB.baseUrl}/api/v1/mcp/search`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${connB.api_token}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        query: { mode: 'recent' },
      }),
    })
    assert.equal(readBResp.status, 200)
    const readBJson = (await readBResp.json()) as { error?: string }
    assert.equal(readBJson.error, 'unbound')
  } finally {
    await stopDaemon(dirA).catch(() => {})
    await stopDaemon(dirB).catch(() => {})
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
})

test('stale daemon.json and dead startup.lock are recovered cleanly, while undecidable live lock refuses second writer', async () => {
  const dirRecover = await makeTempDataDir('lethemnesis-rt-stale-')
  const dirBusy = await makeTempDataDir('lethemnesis-rt-busylock-')
  try {
    const deadPid = await getDeadPid()
    const pathsRecover = getRuntimePaths(dirRecover)
    await mkdir(pathsRecover.runtimeDir, { recursive: true })
    await writeFile(
      pathsRecover.daemonFile,
      JSON.stringify({
        schema_version: '0.1',
        pid: deadPid,
        port: 1,
        host: '127.0.0.1',
        instance_id: 'stale-instance-id',
        api_token: '0'.repeat(64),
        data_dir: dirRecover,
        started_at: '2026-12-23T00:00:00Z',
      }),
      'utf8',
    )
    await writeFile(
      pathsRecover.lockFile,
      JSON.stringify({
        pid: deadPid,
        token: 'dead-lock-token',
        started_at: '2026-12-23T00:00:00Z',
      }),
      'utf8',
    )

    const conn = await ensureDaemon(dirRecover)
    assert.notEqual(conn.pid, deadPid)
    assert.notEqual(conn.instance_id, 'stale-instance-id')
    const probed = await probeDaemon(dirRecover)
    assert.ok(probed)
    assert.equal(probed.instance_id, conn.instance_id)

    // Now test undecidable live startup.lock (current test process PID is alive).
    const pathsBusy = getRuntimePaths(dirBusy)
    await mkdir(pathsBusy.runtimeDir, { recursive: true })
    await writeFile(
      pathsBusy.lockFile,
      JSON.stringify({
        pid: process.pid,
        token: 'still-alive-lock',
        started_at: new Date().toISOString(),
      }),
      'utf8',
    )

    await assert.rejects(
      () => ensureDaemon(dirBusy, { timeoutMs: 300, pollIntervalMs: 40 }),
      /unavailable|startup lock/i,
    )
    // Confirm live lock was NOT deleted and no daemon was spawned.
    const lockRaw = await readFile(pathsBusy.lockFile, 'utf8')
    assert.ok(lockRaw.includes('still-alive-lock'))
    assert.equal(await probeDaemon(dirBusy), null)
  } finally {
    await stopDaemon(dirRecover).catch(() => {})
    await stopDaemon(dirBusy).catch(() => {})
    await rm(dirRecover, { recursive: true, force: true })
    await rm(dirBusy, { recursive: true, force: true })
  }
})

test('killing daemon and reconnecting preserves data, starts fresh single instance, and enforces operation_id replay', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-restart-')
  try {
    const store = createStore({ dataDir })
    await store.registerProject({
      project_id: 'demo-a',
      paths: [path.join(dataDir, 'proj-a')],
      now: '2026-12-23T00:00:00Z',
    })

    const conn1 = await ensureDaemon(dataDir)

    // 1. Low-risk recorded write
    const proposeBody = {
      binding: TEST_BINDING,
      target: { space: 'project', project_id: 'demo-a' },
      operation_id: 'op-replay-1',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'import.test',
        conditions: { environment: 'test', build: '42' },
        text: 'Build 42 passed tests',
        basis: 'report R-42',
        root_source_ids: ['R-42'],
      },
    }

    const r1 = await fetch(`${conn1.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn1.api_token}`,
      },
      body: JSON.stringify(proposeBody),
    })
    assert.equal(r1.status, 200)
    const j1 = (await r1.json()) as { status: string; id?: string; rev?: number }
    assert.equal(j1.status, 'recorded')
    assert.equal(j1.id, 'R1')

    // 2. High-risk pending proposal -> verify review_url has zero tokens
    const rPending = await fetch(`${conn1.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn1.api_token}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-pending-1',
        change: {
          kind: 'decision',
          stage: 'planned',
          topic: 'import.default',
          text: 'Switch default to B',
          basis: 'req-17',
          root_source_ids: ['req-17'],
        },
      }),
    })
    assert.equal(rPending.status, 200)
    const jPending = (await rPending.json()) as {
      status: string
      id?: string
      review_url?: string
    }
    assert.equal(jPending.status, 'pending')
    assert.equal(jPending.id, 'P1')
    assert.ok(jPending.review_url)
    const parsedPendingUrl = new URL(jPending.review_url)
    assert.equal(parsedPendingUrl.origin, conn1.baseUrl)
    assert.equal(parsedPendingUrl.searchParams.get('space'), 'project')
    assert.equal(parsedPendingUrl.searchParams.get('project_id'), 'demo-a')
    assert.equal(parsedPendingUrl.searchParams.get('proposal'), 'P1')
    assert.equal(jPending.review_url.includes(conn1.api_token), false)
    assert.equal(/token=/i.test(jPending.review_url), false)

    // 3. Force kill daemon mid-flight
    process.kill(conn1.pid, 'SIGKILL')
    await waitForPidDead(conn1.pid)
    assert.equal(await probeDaemon(dataDir), null)

    // 4. Reconnect via ensureDaemon -> fresh instance & PID
    const conn2 = await ensureDaemon(dataDir)
    assert.notEqual(conn2.instance_id, conn1.instance_id)
    assert.notEqual(conn2.pid, conn1.pid)

    // 5. Replay same operation_id over HTTP -> returns original receipt without extra writes
    const rReplay = await fetch(`${conn2.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn2.api_token}`,
      },
      body: JSON.stringify(proposeBody),
    })
    assert.equal(rReplay.status, 200)
    const jReplay = (await rReplay.json()) as { status: string; id?: string }
    assert.equal(jReplay.status, 'recorded')
    assert.equal(jReplay.id, 'R1')

    // 5b. Replay pending operation_id after restart -> returns SAME P1 with LIVE conn2 origin!
    const rPendingReplay = await fetch(`${conn2.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn2.api_token}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'op-pending-1',
        change: {
          kind: 'decision',
          stage: 'planned',
          topic: 'import.default',
          text: 'Switch default to B',
          basis: 'req-17',
          root_source_ids: ['req-17'],
        },
      }),
    })
    assert.equal(rPendingReplay.status, 200)
    const jPendingReplay = (await rPendingReplay.json()) as {
      status: string
      id?: string
      review_url?: string
    }
    assert.equal(jPendingReplay.status, 'pending')
    assert.equal(jPendingReplay.id, 'P1')
    assert.ok(jPendingReplay.review_url)
    assert.notEqual(jPendingReplay.review_url, jPending.review_url)
    const parsedReplayUrl = new URL(jPendingReplay.review_url)
    assert.equal(parsedReplayUrl.origin, conn2.baseUrl)
    assert.equal(parsedReplayUrl.searchParams.get('space'), 'project')
    assert.equal(parsedReplayUrl.searchParams.get('project_id'), 'demo-a')
    assert.equal(parsedReplayUrl.searchParams.get('proposal'), 'P1')

    // 6. Replay same operation_id with different payload -> conflict
    const rMismatch = await fetch(`${conn2.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn2.api_token}`,
      },
      body: JSON.stringify({
        ...proposeBody,
        change: { ...proposeBody.change, text: 'Mutated payload text' },
      }),
    })
    assert.equal(rMismatch.status, 200)
    const jMismatch = (await rMismatch.json()) as { status: string; conflict_code?: string }
    assert.equal(jMismatch.status, 'conflict')
    assert.equal(jMismatch.conflict_code, 'operation_payload_mismatch')

    // 7. Verify stored partition still has strictly 1 record and 1 pending proposal
    const state = await store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.equal(state.records.length, 1)
    assert.equal(state.proposals.length, 1)
    assert.equal(state.proposals[0]?.status, 'pending')

    // 8. Verify record is still retrievable via /api/v1/mcp/get
    const rGet = await fetch(`${conn2.baseUrl}/api/v1/mcp/get`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${conn2.api_token}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        id: 'R1',
      }),
    })
    assert.equal(rGet.status, 200)
    const jGet = (await rGet.json()) as { item?: { id: string; text: string } }
    assert.equal(jGet.item?.id, 'R1')
    assert.equal(jGet.item?.text, 'Build 42 passed tests')
  } finally {
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('HTTP security boundaries reject apiToken on review routes, webCsrfToken on MCP routes, bad methods, and unsafe data dirs', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-sec-')
  const srv = await createCoreHttpServer({ dataDir })
  try {
    const csrf = srv.getCsrfTokenForTest()
    assert.notEqual(csrf, srv.apiToken)

    // GET / embeds CSRF meta tag, strict CSP, no-store, never apiToken.
    const indexResp = await fetch(`${srv.baseUrl}/`)
    assert.equal(indexResp.status, 200)
    assert.equal(indexResp.headers.get('cache-control'), 'no-store')
    assert.ok(indexResp.headers.get('content-security-policy')?.includes("default-src 'self'"))
    const html = await indexResp.text()
    assert.ok(html.includes(`<meta name="lethemnesis-csrf" content="${csrf}">`))
    assert.equal(html.includes(srv.apiToken), false)

    // MCP route rejects webCsrfToken with 401.
    const badMcp = await fetch(`${srv.baseUrl}/api/v1/mcp/brief`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${csrf}`,
      },
      body: JSON.stringify({ binding: TEST_BINDING, target: { space: 'global' } }),
    })
    assert.equal(badMcp.status, 401)

    // Review POST route rejects apiToken as X-Lethemnesis-Token with 403.
    const badReview = await fetch(`${srv.baseUrl}/api/review/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.apiToken,
      },
      body: JSON.stringify({ project_id: 'demo-x', paths: [path.join(dataDir, 'x')] }),
    })
    assert.equal(badReview.status, 403)

    // Non-GET on /health returns 405.
    const postHealth = await fetch(`${srv.baseUrl}/health`, { method: 'POST' })
    assert.equal(postHealth.status, 405)

    // Data directory guard rejects empty, real data dir, and in-repo paths.
    await assert.rejects(() => ensureDaemon(''), /required|empty|absolute/i)
    await assert.rejects(() => ensureDaemon('D:\\LethemnesisData'), /protected real data directory/i)
    await assert.rejects(
      () => ensureDaemon(path.join(getRepoRoot(), 'illegal-inside-repo')),
      /outside the repository root/i,
    )
  } finally {
    await srv.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('providers bridge supports test injection and provisional fallback obeys brief/search/get contract limits', async () => {
  const customRead: ReadModule = {
    search: () => ({ items: [] }),
    get: () => ({ error: 'unavailable' }),
  }
  const customBrief: BriefModule = {
    brief: () => ({ lines: ['[C1] injected'], text: '[C1] injected' }),
  }
  const customTransfer: TransferModule = {
    exportBundle: async () => {
      throw new Error('stub')
    },
    validateBundle: () => ({ ok: false, message: 'stub' }),
    restoreBundle: async () => ({
      ok: false,
      restored_partitions: [],
      project_ids: [],
      requires_rebinding: false,
    }),
  }

  const injected = await loadProviders({
    readModule: customRead,
    briefModule: customBrief,
    transferModule: customTransfer,
  })
  assert.deepEqual(injected.provisional, { read: false, brief: false, transfer: false })

  // Exercise provisional brief budget & no project leakage on non-project targets.
  let globalState = createEmptyPartitionState({ space: 'global' })
  globalState = seedConfirmedRecordForTest(
    globalState,
    {
      id: 'G1',
      kind: 'preference',
      stage: 'general',
      topic: 'style.concise',
      text: 'A'.repeat(160),
      basis: 'owner pref',
      root_source_ids: ['pref-1'],
    },
    '2026-12-23T01:00:00Z',
  )

  let projectState = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  projectState = seedConfirmedRecordForTest(
    projectState,
    {
      id: 'D1',
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Use format B for demo-a',
      basis: 'req-17',
      root_source_ids: ['req-17'],
    },
    '2026-12-23T02:00:00Z',
  )
  // Add an unapproved normal observation & hypothesis (must NOT enter brief).
  const normalObs: RecordEntry = {
    id: 'R2',
    rev: 1,
    space: 'project',
    project_id: 'demo-a',
    kind: 'observation',
    stage: 'tested',
    status: 'normal',
    topic: 'run_42.stage',
    conditions: { environment: 'test', host_ip: '127.0.0.1' },
    text: 'Verified run_42.stage on 127.0.0.1',
    basis: 'report R-42',
    supporting_bases: [],
    root_source_ids: ['R-42'],
    actor_id: 'actor-a',
    host: 'test',
    instance: 't1',
    producer: 'agent_direct',
    created_at: '2026-12-23T03:00:00Z',
    updated_at: '2026-12-23T03:00:00Z',
    contributors: [],
    operation_id: 'op-r2',
  }
  const hypoRec: RecordEntry = {
    ...normalObs,
    id: 'R3',
    kind: 'hypothesis',
    stage: 'general',
    topic: 'perf.guess',
    conditions: {},
    text: 'Maybe cache is warm',
    updated_at: '2026-12-23T04:00:00Z',
    operation_id: 'op-r3',
  }
  projectState = { ...projectState, records: [...projectState.records, normalObs, hypoRec] }

  const briefProj = provisionalBriefModule.brief(
    {
      binding: TEST_BINDING,
      globalState,
      projectState,
      projectRegistered: true,
    },
    { space: 'project', project_id: 'demo-a' },
  )
  assert.ok('lines' in briefProj)
  assert.ok(briefProj.lines.length <= 3)
  assert.ok(Array.from(briefProj.text).length <= 500)
  assert.ok(Array.from(briefProj.lines[0] ?? '').length <= 100)
  assert.ok(briefProj.text.includes('[D1]'))
  assert.equal(briefProj.text.includes('R2'), false)
  assert.equal(briefProj.text.includes('R3'), false)

  // Non-project target must NEVER inject project facts.
  const briefGlobal = provisionalBriefModule.brief(
    {
      binding: TEST_BINDING,
      globalState,
      projectState,
      projectRegistered: true,
    },
    { space: 'global' },
  )
  assert.ok('lines' in briefGlobal)
  assert.equal(briefGlobal.text.includes('demo-a'), false)
  assert.equal(briefGlobal.text.includes('[D1]'), false)

  // Search technical IDs preserving '.' and '_' and marking hypothesis uncertain.
  const searchTech = provisionalReadModule.search(
    { binding: TEST_BINDING, globalState, projectState, projectRegistered: true },
    { space: 'project', project_id: 'demo-a' },
    'run_42.stage 127.0.0.1',
  )
  assert.ok('items' in searchTech)
  assert.equal(searchTech.items.length, 1)
  assert.equal(searchTech.items[0]?.id, 'R2')

  const searchHypo = provisionalReadModule.search(
    { binding: TEST_BINDING, globalState, projectState, projectRegistered: true },
    { space: 'project', project_id: 'demo-a' },
    'cache warm',
  )
  assert.ok('items' in searchHypo)
  assert.equal(searchHypo.items.length, 1)
  assert.equal(searchHypo.items[0]?.uncertain, true)

  // Regression (#24-1): confirmed hypotheses in global or project MUST stay excluded from L0 brief.
  const globalWithHypo = seedConfirmedRecordForTest(
    createEmptyPartitionState({ space: 'global' }),
    {
      id: 'GH1',
      kind: 'hypothesis',
      stage: 'general',
      topic: 'global.guess',
      text: 'Confirmed global hypothesis must never enter L0',
      basis: 'speculation',
      root_source_ids: ['gh-1'],
    },
    '2026-12-23T05:00:00Z',
  )
  const projWithHypo = seedConfirmedRecordForTest(
    createEmptyPartitionState({ space: 'project', project_id: 'demo-a' }),
    {
      id: 'PH1',
      kind: 'hypothesis',
      stage: 'general',
      topic: 'proj.guess',
      text: 'Confirmed project hypothesis must never enter L0',
      basis: 'speculation',
      root_source_ids: ['ph-1'],
    },
    '2026-12-23T05:01:00Z',
  )
  const hypoBrief = provisionalBriefModule.brief(
    {
      binding: TEST_BINDING,
      globalState: globalWithHypo,
      projectState: projWithHypo,
      projectRegistered: true,
    },
    { space: 'project', project_id: 'demo-a' },
  )
  assert.ok('lines' in hypoBrief)
  assert.deepEqual(hypoBrief.lines, [])
  assert.equal(hypoBrief.text, '')

  // Regression (#24-4a): search({ mode: 'recent' }) keeps multiple blockers + tested obs while capping ordinary progress at 1.
  const makeRec = (overrides: Partial<RecordEntry> & Pick<RecordEntry, 'id' | 'kind' | 'stage' | 'topic' | 'text' | 'updated_at'>): RecordEntry => ({
    ...normalObs,
    conditions: {},
    ...overrides,
  })
  const recentState = {
    ...createEmptyPartitionState({ space: 'project', project_id: 'demo-a' }),
    records: [
      makeRec({ id: 'B1', kind: 'progress', stage: 'implemented', topic: 'b1', text: 'Blocker: CI failed on build', updated_at: '2026-12-23T06:05:00Z' }),
      makeRec({ id: 'B2', kind: 'progress', stage: 'implemented', topic: 'b2', text: '任务阻塞在权限核对', updated_at: '2026-12-23T06:04:00Z' }),
      makeRec({ id: 'T1', kind: 'observation', stage: 'tested', topic: 't1', conditions: { environment: 'test' }, text: 'Test suite green', updated_at: '2026-12-23T06:03:00Z' }),
      makeRec({ id: 'P1', kind: 'progress', stage: 'planned', topic: 'p1', text: 'Ordinary progress 1', updated_at: '2026-12-23T06:02:00Z' }),
      makeRec({ id: 'P2', kind: 'progress', stage: 'planned', topic: 'p2', text: 'Ordinary progress 2', updated_at: '2026-12-23T06:01:00Z' }),
    ],
  }
  const recentRes = provisionalReadModule.search(
    { binding: TEST_BINDING, globalState, projectState: recentState, projectRegistered: true },
    { space: 'project', project_id: 'demo-a' },
    { mode: 'recent' },
  )
  assert.ok('items' in recentRes)
  assert.deepEqual(
    recentRes.items.map((i) => i.id),
    ['B1', 'B2', 'T1'],
  )

  const ordinaryCapState = {
    ...createEmptyPartitionState({ space: 'project', project_id: 'demo-a' }),
    records: [
      makeRec({ id: 'P1', kind: 'progress', stage: 'planned', topic: 'p1', text: 'Ordinary progress 1', updated_at: '2026-12-23T06:02:00Z' }),
      makeRec({ id: 'P2', kind: 'progress', stage: 'planned', topic: 'p2', text: 'Ordinary progress 2', updated_at: '2026-12-23T06:01:00Z' }),
    ],
  }
  const ordinaryCapRes = provisionalReadModule.search(
    { binding: TEST_BINDING, globalState, projectState: ordinaryCapState, projectRegistered: true },
    { space: 'project', project_id: 'demo-a' },
    { mode: 'recent' },
  )
  assert.ok('items' in ordinaryCapRes)
  assert.deepEqual(
    ordinaryCapRes.items.map((i) => i.id),
    ['P1'],
  )
})

function sendRawHttp(options: {
  port: number
  method: string
  path: string
  headers: Record<string, string>
  body?: string
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

test('spoofed Host header, excerpt_of scope upgrade, injected storage write failure, and graceful stopDaemon behave per contract', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-adv-')
  const failDir = await makeTempDataDir('lethemnesis-rt-writefail-')
  const restoreDir = await makeTempDataDir('lethemnesis-rt-restore-')
  const srv = await createCoreHttpServer({ dataDir })
  const failSrv = await createCoreHttpServer({
    dataDir: failDir,
    storeOptions: {
      beforeReplace: () => {
        throw new Error('simulated atomic rename crash')
      },
    },
  })

  try {
    // 1. Raw Host spoofing rejected with 403 on both GET and POST.
    const spoofGet = await sendRawHttp({
      port: srv.port,
      method: 'GET',
      path: '/health',
      headers: { Host: `evil.example:${srv.port}` },
    })
    assert.equal(spoofGet.status, 403)

    const spoofPost = await sendRawHttp({
      port: srv.port,
      method: 'POST',
      path: '/api/review/projects',
      headers: {
        Host: `evil.example:${srv.port}`,
        Origin: `http://evil.example:${srv.port}`,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ project_id: 'bad', paths: [path.join(dataDir, 'bad')] }),
    })
    assert.equal(spoofPost.status, 403)

    // 2. excerpt_of scope upgrade over HTTP: owner succeeds (stripped & pending), non-owner rejected.
    await srv.store.registerProject({
      project_id: 'demo-a',
      paths: [path.join(dataDir, 'proj-a')],
      now: '2026-12-23T00:00:00Z',
    })
    const personalResp = await fetch(`${srv.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.apiToken}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'personal', project_id: 'demo-a' },
        operation_id: 'ep-1',
        change: {
          kind: 'episode',
          stage: 'general',
          topic: 'debug.lesson',
          text: 'Private note about retrying lock files on Windows',
          basis: 'personal session log',
          root_source_ids: ['sess-1'],
        },
      }),
    })
    const personalJson = (await personalResp.json()) as { status: string; id?: string; rev?: number }
    assert.equal(personalJson.status, 'recorded')
    assert.equal(personalJson.id, 'R1')

    // Non-owner actor-b cannot promote actor-a's personal record.
    const nonOwnerPromote = await fetch(`${srv.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.apiToken}`,
      },
      body: JSON.stringify({
        binding: { ...TEST_BINDING, actor_id: 'actor-b' },
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'prom-evil-1',
        change: {
          kind: 'experience',
          stage: 'general',
          topic: 'windows.locks',
          text: 'Retry transient rename failures briefly on Windows',
          basis: 'sanitized team note',
          root_source_ids: ['sess-1'],
          excerpt_of: { id: 'R1', rev: 1 },
        },
      }),
    })
    const nonOwnerJson = (await nonOwnerPromote.json()) as { status: string }
    assert.equal(nonOwnerJson.status, 'needs_input')

    // Owner actor-a promotes redacted excerpt -> pending with scope_upgrade & stripped excerpt_of.
    const ownerPromote = await fetch(`${srv.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${srv.apiToken}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'project', project_id: 'demo-a' },
        operation_id: 'prom-ok-1',
        change: {
          kind: 'experience',
          stage: 'general',
          topic: 'windows.locks',
          text: 'Retry transient rename failures briefly on Windows',
          basis: 'redacted engineering lesson',
          root_source_ids: ['sess-1'],
          excerpt_of: { id: 'R1', rev: 1 },
        },
      }),
    })
    const ownerJson = (await ownerPromote.json()) as { status: string; reasons: string[]; id?: string }
    assert.equal(ownerJson.status, 'pending')
    assert.ok(ownerJson.reasons.includes('scope_upgrade'))
    const projState = await srv.store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.equal(projState.proposals.length, 1)
    assert.equal('excerpt_of' in projState.proposals[0]!.change, false)

    // 3. Injected storage write failure returns HTTP 500 with saved:false (never recorded).
    const failResp = await fetch(`${failSrv.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${failSrv.apiToken}`,
      },
      body: JSON.stringify({
        binding: TEST_BINDING,
        target: { space: 'personal' },
        operation_id: 'fail-op-1',
        change: {
          kind: 'progress',
          stage: 'planned',
          topic: 'fail.test',
          text: 'Should not claim saved',
          basis: 'write fail test',
          root_source_ids: ['wf-1'],
        },
      }),
    })
    assert.equal(failResp.status, 500)
    const failJson = (await failResp.json()) as { saved?: boolean; error?: string }
    assert.equal(failJson.saved, false)
    assert.equal(failJson.error, 'storage_error')

    // 4. Provisional transfer validation rejects mismatched bundle.projects metadata & non-empty dir.
    const bundle = await provisionalTransferModule.exportBundle(
      srv.store,
      { project_id: 'demo-a' },
      '2026-12-23T05:00:00Z',
    )
    const tamperedBundle = {
      ...bundle,
      projects: [...bundle.projects, { project_id: 'ghost-project' }],
    }
    const validation = provisionalTransferModule.validateBundle(tamperedBundle)
    assert.equal(validation.ok, false)

    await writeFile(path.join(restoreDir, 'keep.txt'), 'do not overwrite', 'utf8')
    const nonEmptyRestore = await provisionalTransferModule.restoreBundle(restoreDir, bundle)
    assert.equal(nonEmptyRestore.ok, false)
    assert.equal(await readFile(path.join(restoreDir, 'keep.txt'), 'utf8'), 'do not overwrite')

    // HTTP /api/review/restore returns 400 for invalid bundle (even if message contains "non-empty")
    // and 409 for non-empty target directory.
    const invalidBundleHttp = await fetch(`${srv.baseUrl}/api/review/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
      },
      body: JSON.stringify({
        target_data_dir: restoreDir,
        bundle: { schema_version: '0.1', broken: true },
      }),
    })
    assert.equal(invalidBundleHttp.status, 400)

    const nonEmptyHttp = await fetch(`${srv.baseUrl}/api/review/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
      },
      body: JSON.stringify({
        target_data_dir: restoreDir,
        bundle,
      }),
    })
    assert.equal(nonEmptyHttp.status, 409)

    // Regression (#24-4b): non-plain-object bindings on /api/review/restore MUST return 400.
    const badBindingsHttp = await fetch(`${srv.baseUrl}/api/review/restore`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
      },
      body: JSON.stringify({
        target_data_dir: path.join(dataDir, 'unused-bad-bindings'),
        bundle,
        bindings: 'invalid-string',
      }),
    })
    assert.equal(badBindingsHttp.status, 400)

    // Regression (#24-2): validateBundle rejects cross-project record tampering and shared proposal excerpt_of smuggling.
    const demoPart = bundle.partitions.projects['demo-a']!
    const smuggledProposalBundle = {
      ...bundle,
      partitions: {
        ...bundle.partitions,
        projects: {
          'demo-a': {
            ...demoPart,
            proposals: demoPart.proposals.map((p) => ({
              ...p,
              change: { ...p.change, excerpt_of: { id: 'PERS-1', rev: 1 } },
            })),
          },
        },
      },
    }
    assert.equal(provisionalTransferModule.validateBundle(smuggledProposalBundle).ok, false)

    const crossProjectRecBundle = {
      ...bundle,
      partitions: {
        ...bundle.partitions,
        projects: {
          'demo-a': {
            ...demoPart,
            records: [
              {
                id: 'R99',
                rev: 1,
                space: 'project',
                project_id: 'demo-b',
                kind: 'progress',
                stage: 'planned',
                status: 'normal',
                topic: 'spoof',
                conditions: {},
                text: 'Wrong project_id',
                basis: 'tamper',
                supporting_bases: [],
                root_source_ids: ['t1'],
                actor_id: 'actor-a',
                host: 'test',
                instance: 't1',
                producer: 'agent_direct',
                created_at: '2026-12-23T00:00:00Z',
                updated_at: '2026-12-23T00:00:00Z',
                contributors: [],
                operation_id: 'tamper-op',
              },
            ],
          },
        },
      },
    }
    assert.equal(provisionalTransferModule.validateBundle(crossProjectRecBundle).ok, false)

    // Regression (#24-3): POST /api/review/projects updates aliases of an existing project (200)
    // and still rejects cross-project path collisions (409).
    const updatedAliasPath = path.join(dataDir, 'proj-a-worktree')
    const updateAliasResp = await fetch(`${srv.baseUrl}/api/review/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
      },
      body: JSON.stringify({
        project_id: 'demo-a',
        display_name: 'Demo A Renamed',
        paths: [path.join(dataDir, 'proj-a'), updatedAliasPath],
      }),
    })
    assert.equal(updateAliasResp.status, 200)
    const updateAliasJson = (await updateAliasResp.json()) as {
      ok: boolean
      entry: { project_id: string; display_name?: string; paths: string[] }
    }
    assert.equal(updateAliasJson.ok, true)
    assert.equal(updateAliasJson.entry.display_name, 'Demo A Renamed')
    assert.equal(updateAliasJson.entry.paths.length, 2)

    const collisionResp = await fetch(`${srv.baseUrl}/api/review/projects`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: srv.baseUrl,
        'X-Lethemnesis-Token': srv.getCsrfTokenForTest(),
      },
      body: JSON.stringify({
        project_id: 'demo-other',
        paths: [updatedAliasPath],
      }),
    })
    assert.equal(collisionResp.status, 409)

    // 4b. Empty-dir restore without bindings MUST require explicit rebinding before reads succeed.
    const emptyRestoreDir = await makeTempDataDir('lethemnesis-rt-rebind-')
    const restoredSrv = await (async () => {
      const res = await provisionalTransferModule.restoreBundle(emptyRestoreDir, bundle, {
        now: '2026-12-23T06:00:00Z',
      })
      assert.equal(res.ok, true)
      assert.equal(res.requires_rebinding, true)
      return await createCoreHttpServer({ dataDir: emptyRestoreDir })
    })()
    try {
      const unboundBrief = await fetch(`${restoredSrv.baseUrl}/api/v1/mcp/brief`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restoredSrv.apiToken}`,
        },
        body: JSON.stringify({
          binding: TEST_BINDING,
          target: { space: 'project', project_id: 'demo-a' },
        }),
      })
      assert.equal(unboundBrief.status, 200)
      assert.equal(((await unboundBrief.json()) as { error?: string }).error, 'unbound')

      const rebindResp = await fetch(`${restoredSrv.baseUrl}/api/review/projects`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: restoredSrv.baseUrl,
          'X-Lethemnesis-Token': restoredSrv.getCsrfTokenForTest(),
        },
        body: JSON.stringify({
          project_id: 'demo-a',
          paths: [path.join(emptyRestoreDir, 'rebound-demo-a')],
        }),
      })
      assert.equal(rebindResp.status, 200)

      const boundBrief = await fetch(`${restoredSrv.baseUrl}/api/v1/mcp/brief`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${restoredSrv.apiToken}`,
        },
        body: JSON.stringify({
          binding: TEST_BINDING,
          target: { space: 'project', project_id: 'demo-a' },
        }),
      })
      assert.equal(boundBrief.status, 200)
      const briefData = (await boundBrief.json()) as { lines?: string[]; error?: string }
      assert.equal(briefData.error, undefined)
      assert.ok(Array.isArray(briefData.lines))
    } finally {
      await restoredSrv.close()
      await rm(emptyRestoreDir, { recursive: true, force: true })
    }

    // 5. Graceful stopDaemon removes daemon.json and is idempotent on second call.
    const daemonDir = await makeTempDataDir('lethemnesis-rt-stop-')
    try {
      const conn = await ensureDaemon(daemonDir)
      const stopped1 = await stopDaemon(daemonDir)
      assert.equal(stopped1, true)
      assert.equal(await probeDaemon(daemonDir), null)
      const stopped2 = await stopDaemon(daemonDir)
      assert.equal(stopped2, false)
      assert.ok(conn.pid > 0)
    } finally {
      await stopDaemon(daemonDir).catch(() => {})
      await rm(daemonDir, { recursive: true, force: true })
    }
  } finally {
    await srv.close()
    await failSrv.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(failDir, { recursive: true, force: true })
    await rm(restoreDir, { recursive: true, force: true })
  }
})

function spawnDirectDaemon(dataDir: string): {
  readonly child: ReturnType<typeof spawn>
  readonly stdout: () => string
  readonly stderr: () => string
  readonly exitPromise: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>
} {
  const childEnv: Record<string, string> = {}
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec', 'TEMP', 'TMP']) {
    const v = process.env[key]
    if (typeof v === 'string') childEnv[key] = v
  }
  childEnv['LETHEMNESIS_DATA_DIR'] = dataDir
  childEnv['LETHEMNESIS_TEST_MODE'] = '1'

  const child = spawn(process.execPath, [START_SCRIPT, '--daemon'], {
    env: childEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  let err = ''
  child.stdout?.on('data', (c: Buffer) => {
    out += c.toString('utf8')
  })
  child.stderr?.on('data', (c: Buffer) => {
    err += c.toString('utf8')
  })
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }))
    },
  )
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exitPromise,
  }
}

async function waitForDaemonByPid(
  dataDir: string,
  expectedPid: number,
  timeoutMs = 10_000,
): Promise<Awaited<ReturnType<typeof probeDaemon>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const conn = await probeDaemon(dataDir)
    if (conn && conn.pid === expectedPid) return conn
    await new Promise((r) => setTimeout(r, 50))
  }
  return null
}

test('Wave 2.1: direct --daemon start enforces single writer (sequential, simultaneous, ensureDaemon race, and crash recovery)', async () => {
  const seqDir = await makeTempDataDir('lethemnesis-rt-direct-seq-')
  const raceDir = await makeTempDataDir('lethemnesis-rt-direct-race-')
  const mixDir = await makeTempDataDir('lethemnesis-rt-direct-mix-')
  const lockBusyDir = await makeTempDataDir('lethemnesis-rt-daemonlock-busy-')
  const spawned: Array<ReturnType<typeof spawnDirectDaemon>> = []

  try {
    // 1. Sequential direct --daemon launches: 1st owns daemon.lock; 2nd exits 0 cleanly without overwriting daemon.json
    const d1 = spawnDirectDaemon(seqDir)
    spawned.push(d1)
    assert.ok(d1.child.pid)
    const conn1 = await waitForDaemonByPid(seqDir, d1.child.pid)
    assert.ok(conn1, 'First direct --daemon must become healthy')

    const d2 = spawnDirectDaemon(seqDir)
    spawned.push(d2)
    const d2Exit = await d2.exitPromise
    assert.equal(d2Exit.code, 0, 'Second direct --daemon must exit cleanly with code 0')
    assert.equal(d2.stdout(), '', 'Second direct --daemon must emit zero stdout bytes')
    assert.match(d2.stderr(), /already active/i)

    const stillConn1 = await probeDaemon(seqDir)
    assert.ok(stillConn1)
    assert.equal(stillConn1.instance_id, conn1.instance_id)
    assert.equal(stillConn1.pid, conn1.pid)

    // Programmatic startDaemonForeground also returns { started: false, existing } cleanly
    const progRes = await startDaemonForeground({
      dataDir: seqDir,
      installSignalHandlers: false,
    })
    assert.equal(progRes.started, false)
    if (!progRes.started) {
      assert.equal(progRes.existing.instance_id, conn1.instance_id)
    }

    // 2. Kill daemon 1 abruptly (leaving stale daemon.lock + daemon.json) -> direct --daemon recovers cleanly
    process.kill(conn1.pid, 'SIGKILL')
    await waitForPidDead(conn1.pid)
    assert.equal(await probeDaemon(seqDir), null)

    const d3 = spawnDirectDaemon(seqDir)
    spawned.push(d3)
    assert.ok(d3.child.pid)
    const conn3 = await waitForDaemonByPid(seqDir, d3.child.pid)
    assert.ok(conn3, 'Direct --daemon after hard kill must recover cleanly')
    assert.notEqual(conn3.instance_id, conn1.instance_id)

    // Kill daemon 3 abruptly -> ensureDaemon also recovers cleanly
    process.kill(conn3.pid, 'SIGKILL')
    await waitForPidDead(conn3.pid)
    const conn4 = await ensureDaemon(seqDir)
    assert.notEqual(conn4.instance_id, conn3.instance_id)
    assert.equal(await stopDaemon(seqDir), true)

    // 3. Simultaneous 3 direct --daemon launches against the same dataDir -> strictly 1 winner, 2 clean exit(0)
    const racers = [spawnDirectDaemon(raceDir), spawnDirectDaemon(raceDir), spawnDirectDaemon(raceDir)]
    spawned.push(...racers)

    const deadline = Date.now() + 12_000
    let winnerConn: Awaited<ReturnType<typeof probeDaemon>> = null
    while (Date.now() < deadline) {
      winnerConn = await probeDaemon(raceDir)
      const exitedCount = racers.filter((r) => r.child.exitCode !== null).length
      if (winnerConn && exitedCount === 2) break
      await new Promise((r) => setTimeout(r, 60))
    }
    assert.ok(winnerConn, 'Exactly one direct --daemon racer must become healthy')
    const aliveRacers = racers.filter((r) => r.child.exitCode === null && r.child.signalCode === null)
    assert.equal(aliveRacers.length, 1, 'Strictly 1 direct --daemon process must remain running')
    assert.equal(aliveRacers[0]!.child.pid, winnerConn.pid)
    for (const r of racers) {
      if (r !== aliveRacers[0]) {
        const res = await r.exitPromise
        assert.equal(res.code, 0)
      }
    }
    await stopDaemon(raceDir)

    // 4. Simultaneous direct --daemon + ensureDaemon race -> zero deadlock, strictly 1 healthy instance
    const directMix = spawnDirectDaemon(mixDir)
    spawned.push(directMix)
    const [ensured1, ensured2] = await Promise.all([ensureDaemon(mixDir), ensureDaemon(mixDir)])
    assert.equal(ensured1.instance_id, ensured2.instance_id)
    const mixProbe = await probeDaemon(mixDir)
    assert.ok(mixProbe)
    assert.equal(mixProbe.instance_id, ensured1.instance_id)
    if (directMix.child.pid !== mixProbe.pid) {
      const exitMix = await directMix.exitPromise
      assert.equal(exitMix.code, 0)
    }
    await stopDaemon(mixDir)

    // 5. Undecidable live-PID daemon.lock (without /health) -> both startDaemonForeground and ensureDaemon refuse!
    const busyPaths = getRuntimePaths(lockBusyDir)
    await mkdir(busyPaths.runtimeDir, { recursive: true })
    await writeFile(
      busyPaths.daemonLockFile,
      JSON.stringify({
        pid: process.pid,
        instance_id: 'live-unhealthy-daemon',
        data_dir: lockBusyDir,
        started_at: new Date().toISOString(),
      }),
      'utf8',
    )
    await assert.rejects(
      () =>
        startDaemonForeground({
          dataDir: lockBusyDir,
          installSignalHandlers: false,
          startupTimeoutMs: 250,
          pollIntervalMs: 40,
        }),
      /Refusing to start a second daemon/i,
    )
    await assert.rejects(
      () => ensureDaemon(lockBusyDir, { timeoutMs: 250, pollIntervalMs: 40 }),
      /Refusing to spawn a second daemon|unavailable/i,
    )
    assert.equal(await probeDaemon(lockBusyDir), null)
  } finally {
    for (const s of spawned) {
      if (s.child.exitCode === null && s.child.signalCode === null && s.child.pid) {
        try {
          process.kill(s.child.pid, 'SIGKILL')
        } catch {
          // Already exited.
        }
        await s.exitPromise.catch(() => {})
      }
    }
    for (const d of [seqDir, raceDir, mixDir, lockBusyDir]) {
      await stopDaemon(d).catch(() => {})
      await rm(d, { recursive: true, force: true })
    }
  }
})

test('Wave 2.1: enriched single/batch review results and live review_url hydration across restart and restore', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-batch-enrich-')
  const restoredDir = await makeTempDataDir('lethemnesis-rt-restore-replay-')
  let srv = await createCoreHttpServer({ dataDir })
  let restoredSrv: Awaited<ReturnType<typeof createCoreHttpServer>> | undefined

  const postReview = async (
    server: Awaited<ReturnType<typeof createCoreHttpServer>>,
    endpoint: string,
    payload: unknown,
  ) => {
    const resp = await fetch(`${server.baseUrl}/api/review/${endpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: server.baseUrl,
        'X-Lethemnesis-Token': server.getCsrfTokenForTest(),
      },
      body: JSON.stringify(payload),
    })
    return { status: resp.status, body: (await resp.json()) as Record<string, unknown> }
  }

  const proposeDecision = async (
    server: Awaited<ReturnType<typeof createCoreHttpServer>>,
    projectId: string,
    opId: string,
    topic: string,
    text: string,
  ) => {
    const resp = await fetch(`${server.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${server.apiToken}`,
      },
      body: JSON.stringify({
        binding: { ...TEST_BINDING, bound_project_id: projectId },
        target: { space: 'project', project_id: projectId },
        operation_id: opId,
        change: {
          kind: 'decision',
          stage: 'planned',
          topic,
          text,
          basis: `basis-${opId}`,
          root_source_ids: [`src-${opId}`],
        },
      }),
    })
    assert.equal(resp.status, 200)
    return (await resp.json()) as { status: string; id?: string; review_url?: string }
  }

  try {
    await srv.store.registerProject({
      project_id: 'demo-a',
      paths: [path.join(dataDir, 'proj-a')],
      now: '2026-12-23T00:00:00Z',
    })
    await srv.store.registerProject({
      project_id: 'demo-b',
      paths: [path.join(dataDir, 'proj-b')],
      now: '2026-12-23T00:00:00Z',
    })

    const propA = await proposeDecision(srv, 'demo-a', 'op-a-1', 'alpha.choice', 'Alpha B')
    const propB = await proposeDecision(srv, 'demo-b', 'op-b-1', 'beta.choice', 'Beta B')
    assert.equal(propA.id, 'P1')
    assert.equal(propB.id, 'P1')
    assert.notEqual(propA.review_url, propB.review_url)
    assert.equal(
      propA.review_url,
      `${srv.baseUrl}/?space=project&project_id=demo-a&proposal=P1`,
    )
    assert.equal(
      propB.review_url,
      `${srv.baseUrl}/?space=project&project_id=demo-b&proposal=P1`,
    )

    // Export and restore into a brand-new directory before reviewing
    const exportRes = await postReview(srv, 'export', { project_id: 'demo-a' })
    assert.equal(exportRes.status, 200)
    const restoreRes = await postReview(srv, 'restore', {
      target_data_dir: restoredDir,
      bundle: exportRes.body['bundle'],
      bindings: { project_paths: { 'demo-a': [path.join(restoredDir, 'rebound-a')] } },
    })
    assert.equal(restoreRes.status, 200)

    // Start a separate server on restoredDir -> replay returns live restoredSrv.baseUrl!
    restoredSrv = await createCoreHttpServer({ dataDir: restoredDir })
    const replayedRestored = await proposeDecision(
      restoredSrv,
      'demo-a',
      'op-a-1',
      'alpha.choice',
      'Alpha B',
    )
    assert.equal(replayedRestored.status, 'pending')
    assert.equal(replayedRestored.id, 'P1')
    assert.equal(
      replayedRestored.review_url,
      `${restoredSrv.baseUrl}/?space=project&project_id=demo-a&proposal=P1`,
    )

    // Test mutually_exclusive_batch abort enriches ALL items in exact request order
    const propA2 = await proposeDecision(srv, 'demo-a', 'op-a-2', 'alpha.choice', 'Alpha C')
    assert.equal(propA2.id, 'P2')
    const mutualBatch = await postReview(srv, 'batch', {
      items: [
        {
          partition_key: { space: 'project', project_id: 'demo-b' },
          proposal_id: 'P1',
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: { space: 'project', project_id: 'demo-a' },
          proposal_id: 'P1',
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: { space: 'project', project_id: 'demo-a' },
          proposal_id: 'P2',
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
      ],
    })
    assert.equal(mutualBatch.status, 409)
    assert.equal(mutualBatch.body['conflict_code'], 'mutually_exclusive_batch')
    const mutualRows = mutualBatch.body['results'] as Array<Record<string, unknown>>
    assert.equal(mutualRows.length, 3)
    assert.deepEqual(
      mutualRows.map((r) => [r['project_id'], r['proposal_id'], r['topic'], r['outcome']]),
      [
        ['demo-b', 'P1', 'beta.choice', 'deferred'],
        ['demo-a', 'P1', 'alpha.choice', 'conflict'],
        ['demo-a', 'P2', 'alpha.choice', 'conflict'],
      ],
    )
    assert.deepEqual(mutualRows[0]?.['partition_key'], { space: 'project', project_id: 'demo-b' })
    assert.equal(mutualRows[0]?.['space'], 'project')

    // Mixed batch: demo-a P1 approved + demo-b P1 stale conflict -> 409 with enriched rows in exact order
    const mixedBatch = await postReview(srv, 'batch', {
      items: [
        {
          partition_key: { space: 'project', project_id: 'demo-a' },
          proposal_id: 'P1',
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: { space: 'project', project_id: 'demo-b' },
          proposal_id: 'P1',
          action: 'approve',
          expected_candidate_rev: 99,
          expected_target_rev: null,
          reviewer: 'owner',
        },
      ],
    })
    assert.equal(mixedBatch.status, 409)
    const mixedRows = mixedBatch.body['results'] as Array<Record<string, unknown>>
    assert.deepEqual(
      mixedRows.map((r) => [r['project_id'], r['proposal_id'], r['topic'], r['outcome']]),
      [
        ['demo-a', 'P1', 'alpha.choice', 'approved'],
        ['demo-b', 'P1', 'beta.choice', 'conflict'],
      ],
    )

    // Single /api/review/decide enriches partition_key, space, project_id, topic (and not_found omits topic cleanly)
    const singleDecide = await postReview(srv, 'decide', {
      partition_key: { space: 'project', project_id: 'demo-b' },
      proposal_id: 'P1',
      action: 'reject',
      expected_candidate_rev: 1,
      reviewer: 'owner',
    })
    assert.equal(singleDecide.status, 200)
    const singleResult = singleDecide.body['result'] as Record<string, unknown>
    assert.deepEqual(singleResult['partition_key'], { space: 'project', project_id: 'demo-b' })
    assert.equal(singleResult['space'], 'project')
    assert.equal(singleResult['project_id'], 'demo-b')
    assert.equal(singleResult['topic'], 'beta.choice')
    assert.equal(singleResult['outcome'], 'rejected')

    const missingDecide = await postReview(srv, 'decide', {
      partition_key: { space: 'project', project_id: 'demo-b' },
      proposal_id: 'P999',
      action: 'approve',
      expected_candidate_rev: 1,
      reviewer: 'owner',
    })
    assert.equal(missingDecide.status, 404)
    const missingResult = missingDecide.body['result'] as Record<string, unknown>
    assert.deepEqual(missingResult['partition_key'], { space: 'project', project_id: 'demo-b' })
    assert.equal(missingResult['project_id'], 'demo-b')
    assert.equal(missingResult['topic'], undefined)
  } finally {
    await restoredSrv?.close()
    await srv.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(restoredDir, { recursive: true, force: true })
  }
})

test('D04 (daemon): probeDaemon refuses live mismatched schema_version daemon and ensureDaemon refuses to spawn second writer while old PID is alive', async () => {
  const dataDir = await makeTempDataDir('lethemnesis-rt-vermismatch-')
  const fakeLegacyServer = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          ok: true,
          instance_id: 'legacy-v01-live',
          pid: process.pid,
          schema_version: '0.1',
          data_dir: dataDir,
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve, reject) => {
    fakeLegacyServer.once('error', reject)
    fakeLegacyServer.listen(0, '127.0.0.1', () => resolve())
  })

  try {
    const addr = fakeLegacyServer.address()
    assert.ok(addr && typeof addr === 'object')
    const paths = getRuntimePaths(dataDir)
    await mkdir(paths.runtimeDir, { recursive: true })
    await writeFile(
      paths.daemonFile,
      JSON.stringify({
        schema_version: '0.1',
        pid: process.pid,
        port: addr.port,
        host: '127.0.0.1',
        instance_id: 'legacy-v01-live',
        api_token: 'a'.repeat(64),
        data_dir: dataDir,
        started_at: '2026-12-25T00:00:00Z',
      }),
      'utf8',
    )

    // Active v0.1 daemon MUST NOT be reused as a v0.1.5 daemon
    assert.equal(await probeDaemon(dataDir), null)

    // And while its PID is still alive, ensureDaemon MUST NOT spawn a second concurrent writer
    await assert.rejects(
      () => ensureDaemon(dataDir, { timeoutMs: 300, pollIntervalMs: 40 }),
      /Refusing to spawn a second daemon/i,
    )
  } finally {
    await new Promise<void>((resolve) => fakeLegacyServer.close(() => resolve()))
    await stopDaemon(dataDir).catch(() => {})
    await rm(dataDir, { recursive: true, force: true })
  }
})
