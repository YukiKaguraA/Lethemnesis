import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { reducePropose } from '../core/reduce.ts'
import { createEmptyPartitionState, createStore } from '../core/store.ts'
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
