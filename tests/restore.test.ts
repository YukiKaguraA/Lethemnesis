import assert from 'node:assert/strict'
import files from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { applyReviewDecision, reducePropose, seedConfirmedRecordForTest } from '../core/reduce.ts'
import {
  createEmptyPartitionState, createStore, getRegistryFilePath, getRestoreMarkerPath,
} from '../core/store.ts'
import { exportBundle, restoreBundle, validateBundle } from '../core/transfer.ts'
import type { BindingContext, ChangeInput, ExportBundle, PartitionState, TransferModule } from '../core/types.ts'

const transfer: TransferModule = { exportBundle, restoreBundle, validateBundle }
const now = '2026-06-01T12:00:00.000Z'
const project = { space: 'project', project_id: 'demo-a' } as const
const actor: BindingContext = {
  actor_id: 'actor-a', host: 'demo', instance: 'one', producer: 'agent_direct',
  bound_project_id: project.project_id,
}
const personal = { space: 'personal', actor_id: actor.actor_id } as const
const decision: ChangeInput = {
  kind: 'decision', stage: 'planned', topic: 'import.default', text: 'B', basis: 'Requirement 17',
  root_source_ids: ['req-17'], replaces: { id: 'D1', rev: 1 },
}
const options = { now, reviewBaseUrl: 'http://127.0.0.1:40777' }

async function sandbox(t: TestContext) {
  const root = await files.mkdtemp(path.join(tmpdir(), 'lethemnesis-transfer-'))
  t.after(() => files.rm(root, { recursive: true, force: true }))
  const target = await files.mkdtemp(path.join(root, 'target-'))
  const source = await files.mkdtemp(path.join(root, 'source-'))
  const store = createStore(source)
  await store.registerProject({
    project_id: project.project_id, display_name: 'Demo A', paths: [path.join(root, 'old-alias')], now,
  })

  let state = seedConfirmedRecordForTest(createEmptyPartitionState(project), {
    id: 'D1', kind: 'decision', stage: 'planned', topic: decision.topic, text: 'A',
    basis: 'Legacy compatibility', root_source_ids: ['req-01'],
  }, now)
  function propose(op: string, change: ChangeInput, review?: 'approve' | 'reject') {
    const next = reducePropose(state, actor, project, change, op, options)
    assert.ok('status' in next.result && next.result.id, JSON.stringify(next.result))
    state = next.state
    if (review) {
      const result = applyReviewDecision(state, {
        proposal_id: next.result.id, expected_candidate_rev: 1, expected_target_rev: change.replaces?.rev,
        reviewer: 'owner', action: review, note: 'Synthetic review',
      }, now)
      assert.ok(result.result.ok)
      state = result.state
    }
    return next.result.id
  }
  propose('op-2', decision, 'approve')
  const other = { ...decision, replaces: undefined, topic: 'secondary', text: 'Pending' }
  propose('op-3', other)
  propose('op-4', { ...other, topic: 'rejected' }, 'reject')
  propose('op-5', { ...other, topic: 'rejected' })
  const progress = { ...other, topic: 'scratch', kind: 'progress', stage: 'general' } as const
  const id = propose('op-6', progress)
  propose('op-7', { ...progress, action: 'withdraw', replaces: { id, rev: 1 } })
  await store.savePartition(project, state)

  const episode = reducePropose(createEmptyPartitionState(personal), actor,
    { space: 'personal', project_id: project.project_id },
    { ...progress, kind: 'episode', text: 'Private note', linked_event_id: 'D1',
      basis: 'Personal log', root_source_ids: ['log-1'] }, 'op-private', options)
  assert.ok(episode.mutated)
  await store.savePartition(personal, episode.state)
  const bundle = await transfer.exportBundle(store, { project_id: project.project_id }, now)
  return { root, source, target, store, bundle }
}

test('T14: project restore survives two reopens, with history, evidence, review and replay intact', async t => {
  const { root, source, target, bundle } = await sandbox(t)
  assert.deepEqual(bundle.scopes, { global: false, project_ids: ['demo-a'], personal_actor_ids: [] })
  assert.doesNotMatch(JSON.stringify(bundle), /127\.0\.0\.1|review_url|old-alias|Private note|op-private/)
  const exported = bundle.partitions.projects['demo-a']!
  assert.deepEqual(exported.records.map(r => r.status), ['superseded', 'confirmed', 'withdrawn'])
  assert.deepEqual(exported.proposals.map(p => p.status), ['approved', 'pending', 'rejected'])
  await files.rename(source, path.join(root, 'offline'))
  const result = await restoreBundle(target, JSON.parse(JSON.stringify(bundle)))
  assert.ok(result.ok, result.message)
  assert.equal(result.requires_rebinding, true)
  const restored = createStore(target)
  assert.equal(await restored.hasProject('demo-a'), false)
  const alias = path.join(root, 'new-alias')
  await restored.registerProject({ project_id: 'demo-a', paths: [alias], now })
  for (let i = 0; i < 2; i++) {
    const reopened = createStore(target)
    assert.equal((await reopened.resolveProjectByPath(alias))?.project_id, 'demo-a')
    assert.equal(await reopened.resolveProjectByPath(path.join(root, 'old-alias')), undefined)
    const state = await reopened.loadPartition(project)
    assert.deepEqual(state, exported)
    const replay = reducePropose(state, actor, project, decision, 'op-2', { now })
    assert.equal(replay.mutated, false)
    assert.deepEqual(replay.result, Object.values(exported.operations)[0]?.result)
    const collision = reducePropose(state, actor, project, { ...decision, text: 'C' }, 'op-2', { now })
    assert.ok('status' in collision.result && collision.result.conflict_code === 'operation_payload_mismatch')
  }
})

test('T14: personal-only recovery retains owner and flags unresolvable shared event on a new host', async t => {
  const { target, store } = await sandbox(t)
  const bundle = await exportBundle(store, { include_personal_actor_id: actor.actor_id }, now)
  assert.deepEqual(bundle.projects, [])
  assert.doesNotMatch(JSON.stringify(bundle), /Legacy compatibility|req-17/)
  const result = await restoreBundle(target, bundle)
  assert.ok(result.ok, result.message)
  assert.equal(result.requires_rebinding, true)
  const restored = createStore(target)
  assert.deepEqual(await restored.listPartitions(), [personal])
  const personalState = await restored.loadPartition(personal)
  const ctx = {
    binding: { ...actor, host: 'new-host', bound_project_id: null },
    globalState: await restored.loadPartition({ space: 'global' }), personalState,
  }
  const { get } = await import('../core/read.ts')
  const id = personalState.records[0]!.id
  const detail = get(ctx, { space: 'personal' }, id)
  assert.ok('item' in detail && detail.item.source_status === 'unverifiable')
  const denied = get({ ...ctx, binding: { ...ctx.binding, actor_id: 'actor-b' } }, { space: 'personal' }, id)
  assert.deepEqual(denied, { error: 'unavailable' })
})

type Mutable<T> = { -readonly [P in keyof T]: Mutable<T[P]> }

test('T14: invalid versions, scopes, nested enums, links, receipts and secrets fail before the first write', async t => {
  const { target, store } = await sandbox(t)
  const bundle = await exportBundle(store, { project_id: 'demo-a', include_personal_actor_id: 'actor-a', include_global: true }, now)
  function invalid(edit: (b: Mutable<ExportBundle>, p: Mutable<PartitionState>) => void) {
    const copy = structuredClone(bundle) as Mutable<ExportBundle>
    edit(copy, copy.partitions.projects['demo-a']!)
    return copy
  }
  const cases = [
    invalid(b => Object.assign(b, { schema_version: '9' })),
    invalid(b => Object.assign(b.partitions.global!, { schema_version: '9' })),
    invalid(b => { b.scopes.global = false }),
    invalid(b => { b.projects.length = 0 }),
    invalid(b => { b.scopes.project_ids.push('demo-a') }),
    invalid(b => Object.defineProperty(b.partitions.projects, '__proto__', { value: {}, enumerable: true })),
    invalid(b => { b.scopes.personal_actor_ids[0] = '../outside' }),
    invalid(b => { b.partitions.personal['actor-a']!.records[0]!.actor_id = 'actor-b' }),
    invalid(b => Object.assign(b.projects[0]!, { paths: ['local'] })),
    invalid((_, p) => { p.records[0]!.project_id = 'demo-b' }),
    invalid((_, p) => Object.assign(p.records[0]!, { status: 'archived' })),
    invalid((_, p) => Object.assign(p.records[0]!.contributors[0]!, { producer: 'human' })),
    invalid((_, p) => Object.assign(p.proposals[0]!.change, { kind: 'diary' })),
    invalid((_, p) => Object.assign(p.proposals[0]!.change, { excerpt_of: { id: 'private', rev: 1 } })),
    invalid((_, p) => { p.records[0]!.conclusion_key = 'forged' }),
    invalid((_, p) => { p.records[0]!.superseded_by!.rev = 9 }),
    invalid((_, p) => { p.records.push(p.records[0]!) }),
    invalid((_, p) => { p.proposals[0]!.resulting_record_id = 'missing' }),
    invalid((_, p) => { p.proposals[0]!.change.basis = 'password=synthetic-fake-value' }),
    invalid((_, p) => { p.proposals[0]!.review_note = 'personal://not-portable' }),
    invalid((_, p) => { p.operations.wrong = Object.values(p.operations)[0]! }),
    invalid((_, p) => { Object.values(p.operations)[0]!.payload_hash = 'invalid' }),
    invalid((_, p) => { Object.values(p.operations)[0]!.payload_hash = '0'.repeat(64) }),
    invalid((_, p) => { p.records[1]!.root_source_ids = ['missing'] }),
    invalid((_, p) => { Object.values(p.operations)[0]!.result.id = 'missing' }),
    invalid((_, p) => { Object.values(p.operations)[0]!.result.review_url = options.reviewBaseUrl }),
    invalid((_, p) => { p.operations = {} }),
  ]
  for (const [i, bad] of cases.entries()) {
    assert.equal(validateBundle(bad).ok, false, 'invalid bundle ' + i)
    assert.equal((await restoreBundle(target, bad)).ok, false, 'restore ' + i)
    assert.deepEqual(await files.readdir(target), [])
  }
  await assert.rejects(exportBundle(store, {}, now))
  const original = await store.loadPartition(project)
  await store.savePartition(project, {
    ...original, records: original.records.map(r => ({ ...r, review_note: 'access_token=synthetic-secret' })),
  })
  await assert.rejects(exportBundle(store, { project_id: project.project_id }, now))
})

test('T14: old pending links are removed on import and combined evidence keeps its original receipt', async t => {
  const { store, target } = await sandbox(t)
  const pendingChange = { ...decision, replaces: undefined, topic: 'secondary', text: 'Pending' }
  const current = await store.loadPartition(project)
  const duplicate = reducePropose(current, { ...actor, actor_id: 'actor-b' }, project,
    { ...pendingChange, basis: 'Independent report', root_source_ids: ['req-18'] }, 'other', options)
  assert.ok('status' in duplicate.result && duplicate.result.status === 'duplicate')
  await store.savePartition(project, duplicate.state)
  const bundle = await exportBundle(store, { project_id: project.project_id }, now)
  const legacy = structuredClone(bundle) as Mutable<ExportBundle>
  const result = Object.values(legacy.partitions.projects['demo-a']!.operations)
    .find(op => op.operation_id === 'op-3')!.result
  result.review_url = options.reviewBaseUrl + '/?proposal=' + result.id
  const restored = await restoreBundle(target, legacy)
  assert.ok(restored.ok, restored.message)
  const state = await createStore(target).loadPartition(project)
  assert.ok(!JSON.stringify(state).includes(options.reviewBaseUrl))
  assert.deepEqual(state.proposals.find(p => p.id === result.id)?.change.root_source_ids, ['req-17', 'req-18'])
  assert.equal(result.review_url, options.reviewBaseUrl + '/?proposal=' + result.id)
  result.review_url += '&token=invalid'
  assert.equal(validateBundle(legacy).ok, false)
})

test('T14: reject nonempty targets, wrong mappings and aliases, register explicit paths only', async t => {
  const { root, target, bundle } = await sandbox(t)
  const alias = path.join(root, 'new-location')
  const badPaths: Record<string, string[]>[] = [
    { 'demo-b': [alias] }, { 'demo-a': ['../relative'] }, { 'demo-a': [alias + '/../escape'] },
  ]
  for (const project_paths of badPaths) {
    assert.equal((await restoreBundle(target, bundle, { bindings: { project_paths } })).ok, false)
    assert.deepEqual(await files.readdir(target), [])
  }
  const link = path.join(root, 'link')
  await files.symlink(target, link, 'junction')
  assert.equal((await restoreBundle(link, bundle)).ok, false)
  assert.deepEqual(await files.readdir(target), [])
  const result = await restoreBundle(target, bundle, { bindings: { project_paths: { 'demo-a': [alias] } } })
  assert.ok(result.ok, result.message)
  assert.equal(result.requires_rebinding, false)
  assert.equal((await createStore(target).resolveProjectByPath(alias))?.display_name, 'Demo A')
  assert.match((await restoreBundle(target, bundle)).message!, /must be empty/)
})

test('T14: a failed registry replacement leaves an inaccessible partial restore', async t => {
  const { target, bundle } = await sandbox(t)
  const rename = files.rename
  const fault = t.mock.method(files, 'rename', async (...args: Parameters<typeof rename>) => {
    if (args[1] === getRegistryFilePath(target)) throw new Error('simulated registry failure')
    await rename(...args)
  })
  syncBuiltinESMExports()
  try {
    const result = await restoreBundle(target, bundle)
    assert.equal(result.ok, false)
    assert.deepEqual(result.restored_partitions, [])
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }
  await files.access(getRestoreMarkerPath(target))
  await files.access(path.join(target, 'partitions', 'projects', 'demo-a.json'))
  await assert.rejects(createStore(target).loadPartition(project), { code: 'restore_in_progress' })
  assert.equal((await restoreBundle(target, bundle)).ok, false)
})
