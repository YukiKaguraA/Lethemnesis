import assert from 'node:assert/strict'
import fsPromises, { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { reducePropose } from '../core/reduce.ts'
import {
  createEmptyPartitionState,
  createStore,
  getPartitionFilePath,
} from '../core/store.ts'
import type { BindingContext, PartitionKey } from '../core/types.ts'
import { createCoreHttpServer } from '../server/http.ts'

function describeKey(key: PartitionKey): string {
  return key.space === 'project' ? key.project_id : key.space
}

test('D2 §2.1/§2.2: HTTP server enforces authorization & scope guards before opening or caching record partitions', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-access-order-'))
  const dataDir = path.join(rootDir, 'data')
  const now = '2026-01-02T00:00:00Z'

  const targetA = { space: 'project', project_id: 'demo-a' } as const
  const targetB = { space: 'project', project_id: 'demo-b' } as const
  const targetUnregistered = { space: 'project', project_id: 'demo-unregistered' } as const
  const targetPersonal = { space: 'personal' } as const
  const targetGlobal = { space: 'global' } as const

  const mainBinding: BindingContext = {
    actor_id: 'fixture-a',
    host: 'dsh',
    instance: 'access-order-1',
    producer: 'agent_direct',
    bound_project_id: targetA.project_id,
    session_role: 'main',
    main_session_verified: true,
    is_background: false,
  }
  const workerBinding: BindingContext = {
    ...mainBinding,
    is_background: true,
    main_session_verified: false,
  }
  const subagentBinding: BindingContext = {
    ...mainBinding,
    session_role: 'subagent',
    main_session_verified: false,
  }
  const unverifiedBinding: BindingContext = {
    ...mainBinding,
    main_session_verified: false,
  }
  const unpinnedBinding: BindingContext = {
    actor_id: mainBinding.actor_id,
    host: mainBinding.host,
    instance: mainBinding.instance,
    producer: mainBinding.producer,
    session_role: 'main',
    main_session_verified: true,
    is_background: false,
  }

  const progressChange = {
    kind: 'progress',
    stage: 'general',
    topic: 'review.access',
    text: 'Synthetic progress fixture',
    basis: 'synthetic',
    root_source_ids: ['fixture-1'],
  } as const
  const planChange = {
    ...progressChange,
    kind: 'working_plan',
    conditions: {},
    based_on: [],
    next_step: 'Verify partition access order',
    change_reason: 'Initial synthetic plan',
  } as const

  const store = createStore({ dataDir })
  for (const target of [targetA, targetB]) {
    await store.registerProject({
      project_id: target.project_id,
      paths: [path.join(rootDir, target.project_id)],
      now,
    })
    const seeded = reducePropose(
      createEmptyPartitionState(target),
      { ...mainBinding, bound_project_id: target.project_id },
      target,
      progressChange,
      `seed-${target.project_id}`,
      { now, projectRegistered: true },
    )
    assert.equal(seeded.mutated, true)
    await store.savePartition(target, seeded.state)
  }

  const personalSeed = reducePropose(
    createEmptyPartitionState({ space: 'personal', actor_id: mainBinding.actor_id }),
    mainBinding,
    { space: 'personal', project_id: targetA.project_id },
    {
      kind: 'experience',
      stage: 'general',
      topic: 'personal.note',
      text: 'Linked personal experience',
      linked_event_id: 'R1',
      basis: 'synthetic',
      root_source_ids: ['P-1'],
    },
    'seed-personal',
    { now },
  )
  assert.equal(personalSeed.mutated, true)
  await store.savePartition(
    { space: 'personal', actor_id: mainBinding.actor_id },
    personalSeed.state,
  )

  const server = await createCoreHttpServer({ dataDir, host: '127.0.0.1', port: 0 })
  try {
    let accessed: string[] = []
    const origOpen = server.store.openReadSnapshot.bind(server.store)
    server.store.openReadSnapshot = (keys, ...rest) => {
      accessed.push(...keys.map((k) => `read:${describeKey(k)}`))
      return origOpen(keys, ...rest)
    }
    const origTx = server.store.transactPartition.bind(server.store)
    server.store.transactPartition = (key, decide, options) => {
      accessed.push(`tx:${describeKey(key)}`)
      if (options?.preloadPersonalActorId) {
        accessed.push('preload:personal')
      }
      return origTx(key, decide, options)
    }

    const callMcp = async (
      binding: BindingContext,
      op: 'brief' | 'search' | 'get' | 'propose',
      target: Record<string, unknown>,
      args: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      accessed = []
      const resp = await fetch(`${server.baseUrl}/api/v1/mcp/${op}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${server.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ binding, target, ...args }),
      })
      assert.equal(resp.status, 200)
      return (await resp.json()) as Record<string, unknown>
    }

    const filterQuery = { query: { mode: 'filter' } }

    // 1. All determinable refusals MUST happen with ZERO record partition accesses (and zero personal preloads)
    const refusedCases: Array<
      readonly [
        string,
        BindingContext,
        'brief' | 'search' | 'get' | 'propose',
        Record<string, unknown>,
        Record<string, unknown>,
        string,
      ]
    > = [
      ['worker personal search', workerBinding, 'search', targetPersonal, filterQuery, 'unbound'],
      ['worker global get', workerBinding, 'get', targetGlobal, { id: 'R1' }, 'unbound'],
      ['worker personal brief', workerBinding, 'brief', targetPersonal, {}, 'unbound'],
      ['wrong project batch get', mainBinding, 'get', targetB, { refs: [{ id: 'R1', rev: 1 }] }, 'unbound'],
      ['unregistered project search', unpinnedBinding, 'search', targetUnregistered, filterQuery, 'unbound'],
      ['unpinned handoff', unpinnedBinding, 'search', targetA, { query: { mode: 'handoff' } }, 'unbound'],
      ['worker project propose', workerBinding, 'propose', targetA, { change: progressChange, operation_id: 'w1' }, 'unavailable'],
      ['worker excerpt_of propose', workerBinding, 'propose', targetA, { change: { ...progressChange, excerpt_of: { id: 'R1', rev: 1 } }, operation_id: 'w1-ex' }, 'unavailable'],
      ['subagent project propose', subagentBinding, 'propose', targetA, { change: progressChange, operation_id: 'w1-sub' }, 'unavailable'],
      ['worker personal propose', workerBinding, 'propose', targetPersonal, { change: { ...progressChange, kind: 'experience' }, operation_id: 'w2' }, 'unavailable'],
      ['wrong project propose', mainBinding, 'propose', targetB, { change: progressChange, operation_id: 'w3' }, 'unbound'],
      ['unregistered project excerpt_of propose', unpinnedBinding, 'propose', targetUnregistered, { change: { ...progressChange, excerpt_of: { id: 'R1', rev: 1 } }, operation_id: 'w3-unreg' }, 'unbound'],
      ['unverified working_plan', unverifiedBinding, 'propose', targetA, { change: planChange, operation_id: 'w4' }, 'unavailable'],
      ['unpinned working_plan', unpinnedBinding, 'propose', targetA, { change: planChange, operation_id: 'w5' }, 'unbound'],
      ['malformed filter limit=13', mainBinding, 'search', targetA, { query: { mode: 'filter', limit: 13 } }, 'needs_input'],
    ]

    for (const [label, who, op, target, args, expected] of refusedCases) {
      const res = await callMcp(who, op, target, args)
      assert.equal(res['error'] ?? res['status'], expected, label)
      assert.deepEqual(accessed, [], `${label} accessed partitions before refusal: ${JSON.stringify(accessed)}`)
    }

    // 2. Authorized minimal partition access checks
    const workerRead = await callMcp(workerBinding, 'search', targetA, filterQuery)
    assert.deepEqual((workerRead['items'] as Array<{ id: string }>).map((r) => r.id), ['R1'])
    assert.deepEqual(accessed, ['read:demo-a'])

    const workerBrief = await callMcp(workerBinding, 'brief', targetA, {})
    assert.ok(Array.isArray(workerBrief['lines']))
    assert.deepEqual(accessed, ['read:demo-a'])

    const noFallbackProjectBrief = await callMcp(
      { ...mainBinding, allow_global_fallback: false },
      'brief',
      targetA,
      {},
    )
    assert.ok(Array.isArray(noFallbackProjectBrief['lines']))
    assert.deepEqual(accessed, ['read:demo-a'])

    const noFallbackPersonalBrief = await callMcp(
      { ...mainBinding, allow_global_fallback: false },
      'brief',
      targetPersonal,
      {},
    )
    assert.ok(Array.isArray(noFallbackPersonalBrief['lines']))
    assert.deepEqual(accessed, ['read:personal'])

    // 3. Authorized controls: linked personal search keeps required partitions, unpinned search works, main plan write works
    const linkedPersonal = await callMcp(mainBinding, 'search', targetPersonal, filterQuery)
    assert.equal((linkedPersonal['items'] as unknown[]).length, 1)
    assert.deepEqual(accessed, ['read:global', 'read:personal', 'read:demo-a'])

    const unpinnedSearch = await callMcp(unpinnedBinding, 'search', targetA, filterQuery)
    assert.deepEqual((unpinnedSearch['items'] as Array<{ id: string }>).map((r) => r.id), ['R1'])
    assert.deepEqual(accessed, ['read:demo-a'])

    const allowedPlan = await callMcp(mainBinding, 'propose', targetA, {
      change: planChange,
      operation_id: 'allowed-plan-1',
    })
    assert.equal(allowedPlan['status'], 'recorded')
    assert.deepEqual(accessed, ['tx:demo-a'])
  } finally {
    await server.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})

type ConcurrentRegistryMode =
  | 'working_plan'
  | 'progress'
  | 'progress_excerpt'
  | 'filter'
  | 'brief'
  | 'batch_get'

async function withQueueTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 5500)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function runConcurrentAliasRemovalCase(
  mode: ConcurrentRegistryMode,
  enableCache: boolean,
): Promise<void> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-reg-order-'))
  const dataDir = path.join(rootDir, 'data')
  const workspaceDir = path.join(rootDir, 'workspace')
  await mkdir(workspaceDir, { recursive: true })
  const now = '2026-01-02T10:00:00Z'

  const target = { space: 'project', project_id: 'fixture-project' } as const
  const binding: BindingContext = {
    actor_id: 'fixture-a',
    host: 'dsh',
    instance: 'local-review',
    producer: 'agent_direct',
    bound_project_id: target.project_id,
    session_role: 'main',
    main_session_verified: true,
    is_background: false,
  }
  const progress = {
    kind: 'progress',
    stage: 'general',
    topic: 'verification',
    text: 'A new synthetic event',
    basis: 'controlled',
    root_source_ids: ['source-b'],
  } as const
  const plan = {
    ...progress,
    kind: 'working_plan',
    based_on: [],
    conditions: {},
    next_step: 'Verify the binding again',
    change_reason: 'Initial synthetic plan',
  } as const

  const seedStore = createStore({ dataDir })
  await seedStore.registerProject({
    project_id: target.project_id,
    paths: [workspaceDir],
    now,
  })
  const seededProject = reducePropose(
    createEmptyPartitionState(target),
    binding,
    target,
    {
      ...progress,
      text: 'Earlier fixture',
      topic: 'seed',
      root_source_ids: ['source-a'],
    },
    'seed-op',
    { now, projectRegistered: true },
  )
  assert.equal(seededProject.mutated, true)
  await seedStore.savePartition(target, seededProject.state)

  const personalKey: PartitionKey = { space: 'personal', actor_id: binding.actor_id }
  const seededPersonal = reducePropose(
    createEmptyPartitionState(personalKey),
    binding,
    { space: 'personal', project_id: target.project_id },
    {
      kind: 'experience',
      stage: 'general',
      topic: 'personal.seed',
      text: 'Personal excerpt source fixture',
      basis: 'controlled',
      root_source_ids: ['personal-source-a'],
    },
    'seed-personal-op',
    { now },
  )
  assert.equal(seededPersonal.mutated, true)
  await seedStore.savePartition(personalKey, seededPersonal.state)

  const projectPath = path.resolve(getPartitionFilePath(dataDir, target))
  const personalPath = path.resolve(getPartitionFilePath(dataDir, personalKey))
  const originalProjectRaw = await fsPromises.readFile(projectPath, 'utf8')
  const originalProjectJson = JSON.parse(originalProjectRaw) as {
    partition_rev: number
    records: unknown[]
  }

  const server = await createCoreHttpServer({
    dataDir,
    host: '127.0.0.1',
    port: 0,
    ...(enableCache ? {} : { storeOptions: { enableCache: false } }),
  })

  const post = async (
    route: string,
    body: Record<string, unknown>,
    headers: Record<string, string>,
  ): Promise<Record<string, unknown>> => {
    const resp = await fetch(`${server.baseUrl}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    assert.equal(resp.status, 200, route)
    return (await resp.json()) as Record<string, unknown>
  }

  const ownerHeaders = {
    Origin: server.baseUrl,
    'X-Lethemnesis-Token': server.getCsrfTokenForTest(),
  }
  const toolHeaders = {
    Authorization: `Bearer ${server.apiToken}`,
  }

  const invoke = (suffix: string): Promise<Record<string, unknown>> => {
    if (mode === 'filter') {
      return post(
        '/api/v1/mcp/search',
        { binding, target, query: { mode: 'filter' } },
        toolHeaders,
      )
    }
    if (mode === 'brief') {
      return post('/api/v1/mcp/brief', { binding, target }, toolHeaders)
    }
    if (mode === 'batch_get') {
      return post(
        '/api/v1/mcp/get',
        { binding, target, refs: [{ id: 'R1', rev: 1 }] },
        toolHeaders,
      )
    }
    const change =
      mode === 'working_plan'
        ? plan
        : mode === 'progress_excerpt'
          ? { ...progress, excerpt_of: { id: 'R1', rev: 1 } }
          : progress
    return post(
      '/api/v1/mcp/propose',
      { binding, target, change, operation_id: `fixture-${mode}-${suffix}` },
      toolHeaders,
    )
  }

  const savedReadFile = fsPromises.readFile
  let projectDiskReads = 0
  let personalDiskReads = 0
  const partitionStoreOps: string[] = []
  let lockedTask: Promise<void> | undefined
  const releaseLock = Promise.withResolvers<void>()

  try {
    const lockAcquired = Promise.withResolvers<void>()
    const queue = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const originalExclusive = server.store.runExclusive.bind(server.store)

    // Hold the store lock like an in-flight job so the owner alias removal
    // and the MCP request deterministically queue in FIFO order without fake sleeps.
    lockedTask = originalExclusive(async () => {
      lockAcquired.resolve()
      await releaseLock.promise
    })
    await withQueueTimeout(lockAcquired.promise, 'store lock acquisition')

    let queued = 0
    server.store.runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
      const result = originalExclusive(fn)
      if (queued < 2) {
        queue[queued++]!.resolve()
      }
      return result
    }

    const origOpen = server.store.openReadSnapshot.bind(server.store)
    server.store.openReadSnapshot = (keys, ...rest) => {
      partitionStoreOps.push(...keys.map((k) => `read:${describeKey(k)}`))
      return origOpen(keys, ...rest)
    }
    const origTx = server.store.transactPartition.bind(server.store)
    server.store.transactPartition = (key, decide, options) => {
      partitionStoreOps.push(`tx:${describeKey(key)}`)
      if (options?.preloadPersonalActorId) {
        partitionStoreOps.push('preload:personal')
      }
      return origTx(key, decide, options)
    }

    ;(fsPromises as { readFile: typeof fsPromises.readFile }).readFile = (async function (
      this: unknown,
      file: Parameters<typeof fsPromises.readFile>[0],
      ...rest: unknown[]
    ) {
      if (typeof file === 'string') {
        const resolved = path.resolve(file)
        if (resolved === projectPath) projectDiskReads += 1
        if (resolved === personalPath) personalDiskReads += 1
      }
      return await (
        savedReadFile as unknown as (
          this: unknown,
          file: Parameters<typeof fsPromises.readFile>[0],
          ...args: unknown[]
        ) => Promise<unknown>
      ).call(fsPromises, file, ...rest)
    }) as typeof fsPromises.readFile
    syncBuiltinESMExports()

    const clearing = post(
      '/api/review/projects',
      { project_id: target.project_id, paths: [] },
      ownerHeaders,
    )
    await withQueueTimeout(
      Promise.race([
        queue[0]!.promise,
        clearing.then(() => {
          throw new Error('owner alias edit did not enqueue on store lock')
        }),
      ]),
      'owner enqueue',
    )

    const queuedRequest = invoke('queued')
    await withQueueTimeout(
      Promise.race([
        queue[1]!.promise,
        queuedRequest.then(() => {
          throw new Error(`MCP ${mode} request did not enqueue on store lock`)
        }),
      ]),
      `${mode} enqueue`,
    )

    releaseLock.resolve()
    const [editReply, mcpReply] = await Promise.all([clearing, queuedRequest])

    assert.equal(editReply['ok'], true)
    assert.deepEqual((editReply['entry'] as { paths: string[] }).paths, [])
    const registryAfter = await server.store.loadRegistry()
    assert.deepEqual(registryAfter.projects[target.project_id]?.paths, [])

    const code = mcpReply['error'] ?? mcpReply['status']
    assert.equal(code, 'unbound', `${mode} (cache=${enableCache}) must reject as unbound`)
    assert.equal(projectDiskReads, 0, `${mode} (cache=${enableCache}) read target project partition`)
    assert.equal(
      personalDiskReads,
      0,
      `${mode} (cache=${enableCache}) preloaded personal partition before registration check`,
    )
    assert.deepEqual(
      partitionStoreOps,
      [],
      `${mode} (cache=${enableCache}) opened or transacted partitions: ${JSON.stringify(partitionStoreOps)}`,
    )

    const actualProjectRaw = await savedReadFile(projectPath, 'utf8')
    const actualProjectJson = JSON.parse(actualProjectRaw) as {
      partition_rev: number
      records: unknown[]
    }
    assert.equal(actualProjectRaw, originalProjectRaw, 'partition file content must remain unchanged')
    assert.equal(actualProjectJson.partition_rev, originalProjectJson.partition_rev)
    assert.equal(actualProjectJson.records.length, originalProjectJson.records.length)

    const serialReply = await invoke('serial')
    assert.equal(serialReply['error'] ?? serialReply['status'], 'unbound')
    assert.equal(projectDiskReads, 0)
    assert.equal(personalDiskReads, 0)
    assert.deepEqual(partitionStoreOps, [])
  } finally {
    releaseLock.resolve()
    if (lockedTask !== undefined) await lockedTask
    ;(fsPromises as { readFile: typeof fsPromises.readFile }).readFile = savedReadFile
    syncBuiltinESMExports()
    await server.close()
    await rm(rootDir, { recursive: true, force: true })
  }
}

for (const enableCache of [true, false]) {
  for (const mode of ['working_plan', 'progress', 'filter'] as const) {
    test(`D2 §2.1/§2.2/§6.1: clearing final alias before ${mode} acquires lock returns unbound with zero partition reads (cache=${enableCache})`, async () => {
      await runConcurrentAliasRemovalCase(mode, enableCache)
    })
  }
}

test('D2 §2.1/§2.2/§6.1: clearing final alias before brief, batch get, or excerpt_of propose acquires lock reads zero partitions', async () => {
  await runConcurrentAliasRemovalCase('brief', false)
  await runConcurrentAliasRemovalCase('batch_get', false)
  await runConcurrentAliasRemovalCase('progress_excerpt', false)
})

test('D2 §6.1: queued working_plan, progress, and filter continue to succeed when owner updates aliases to a non-empty workspace list', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-reg-keep-'))
  const dataDir = path.join(rootDir, 'data')
  const workspace1 = path.join(rootDir, 'workspace-1')
  const workspace2 = path.join(rootDir, 'workspace-2')
  await mkdir(workspace1, { recursive: true })
  await mkdir(workspace2, { recursive: true })
  const now = '2026-01-02T10:00:00Z'

  const target = { space: 'project', project_id: 'fixture-keep' } as const
  const binding: BindingContext = {
    actor_id: 'fixture-a',
    host: 'dsh',
    instance: 'local-review',
    producer: 'agent_direct',
    bound_project_id: target.project_id,
    session_role: 'main',
    main_session_verified: true,
    is_background: false,
  }
  const progress = {
    kind: 'progress',
    stage: 'general',
    topic: 'verification',
    text: 'Queued progress while registered',
    basis: 'controlled',
    root_source_ids: ['source-b'],
  } as const
  const plan = {
    ...progress,
    kind: 'working_plan',
    based_on: [],
    conditions: {},
    next_step: 'Proceed after alias update',
    change_reason: 'Still registered',
  } as const

  const seedStore = createStore({ dataDir })
  await seedStore.registerProject({
    project_id: target.project_id,
    paths: [workspace1],
    now,
  })
  const seeded = reducePropose(
    createEmptyPartitionState(target),
    binding,
    target,
    { ...progress, text: 'Seeded record', topic: 'seed', root_source_ids: ['source-a'] },
    'seed-keep',
    { now, projectRegistered: true },
  )
  assert.equal(seeded.mutated, true)
  await seedStore.savePartition(target, seeded.state)

  const server = await createCoreHttpServer({ dataDir, host: '127.0.0.1', port: 0 })
  const ownerHeaders = {
    Origin: server.baseUrl,
    'X-Lethemnesis-Token': server.getCsrfTokenForTest(),
    'Content-Type': 'application/json',
  }
  const toolHeaders = {
    Authorization: `Bearer ${server.apiToken}`,
    'Content-Type': 'application/json',
  }
  const releaseLock = Promise.withResolvers<void>()
  let lockedTask: Promise<void> | undefined

  try {
    const lockAcquired = Promise.withResolvers<void>()
    const queue = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ]
    const originalExclusive = server.store.runExclusive.bind(server.store)
    lockedTask = originalExclusive(async () => {
      lockAcquired.resolve()
      await releaseLock.promise
    })
    await withQueueTimeout(lockAcquired.promise, 'positive lock acquisition')

    let queued = 0
    server.store.runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
      const result = originalExclusive(fn)
      if (queued < queue.length) {
        queue[queued++]!.resolve()
      }
      return result
    }

    const editReq = fetch(`${server.baseUrl}/api/review/projects`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({ project_id: target.project_id, paths: [workspace2] }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>)
    await withQueueTimeout(queue[0]!.promise, 'positive owner enqueue')

    const filterReq = fetch(`${server.baseUrl}/api/v1/mcp/search`, {
      method: 'POST',
      headers: toolHeaders,
      body: JSON.stringify({ binding, target, query: { mode: 'filter' } }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>)
    await withQueueTimeout(queue[1]!.promise, 'positive filter enqueue')

    const planReq = fetch(`${server.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: toolHeaders,
      body: JSON.stringify({ binding, target, change: plan, operation_id: 'keep-plan-1' }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>)
    await withQueueTimeout(queue[2]!.promise, 'positive plan enqueue')

    const progressReq = fetch(`${server.baseUrl}/api/v1/mcp/propose`, {
      method: 'POST',
      headers: toolHeaders,
      body: JSON.stringify({ binding, target, change: progress, operation_id: 'keep-progress-1' }),
    }).then((r) => r.json() as Promise<Record<string, unknown>>)
    await withQueueTimeout(queue[3]!.promise, 'positive progress enqueue')

    releaseLock.resolve()
    const [editRes, filterRes, planRes, progressRes] = await Promise.all([
      editReq,
      filterReq,
      planReq,
      progressReq,
    ])

    assert.equal(editRes['ok'], true)
    assert.equal(((editRes['entry'] as { paths: string[] }).paths).length, 1)
    assert.deepEqual(
      (filterRes['items'] as Array<{ id: string }>).map((r) => r.id),
      ['R1'],
    )
    assert.equal(planRes['status'], 'recorded')
    assert.equal(progressRes['status'], 'recorded')
  } finally {
    releaseLock.resolve()
    if (lockedTask !== undefined) await lockedTask
    await server.close()
    await rm(rootDir, { recursive: true, force: true })
  }
})
