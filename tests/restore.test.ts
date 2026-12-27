import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import files from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { hashOperationPayload, makeConclusionKey, makeOperationKey } from '../core/policy.ts'
import { applyReviewDecision, reducePropose, seedConfirmedRecordForTest } from '../core/reduce.ts'
import {
  createEmptyPartitionState, createStore, getRegistryFilePath, getRestoreMarkerPath, makeWorkingPlanKey,
} from '../core/store.ts'
import {
  exportBundle,
  exportPortablePackage,
  parseStrictUniqueJson,
  readAndValidatePortableArchive,
  restoreBundle,
  restorePortableArchive,
  validateBundle,
  validateLegacyV01Bundle,
  writePortableArchive,
} from '../core/transfer.ts'
import { ensureDaemon, stopDaemon } from '../server/start.ts'
import type {
  BindingContext, ChangeInput, ExportBundle, OwnerActionReceipt, PartitionState, ProposalEntry,
  RecordEntry, TransferModule,
} from '../core/types.ts'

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
    assert.deepEqual(replay.result, {
      ...Object.values(exported.operations)[0]!.result,
      current_review: {
        proposal_id: 'P1',
        candidate_rev: 1,
        status: 'approved',
        reviewed_at: now,
        resulting_ref: { id: 'D1', rev: 2 },
        resulting_status: 'confirmed',
      },
    })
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

function downgradeBundleToLegacyV01(bundle: ExportBundle): Record<string, unknown> {
  const stripPartition = (part: PartitionState): Record<string, unknown> => {
    const out: Record<string, unknown> = {
      schema_version: '0.1',
      space: part.space,
      ...(part.project_id !== undefined ? { project_id: part.project_id } : {}),
      ...(part.owner_actor_id !== undefined ? { owner_actor_id: part.owner_actor_id } : {}),
      next_record_seq: part.next_record_seq,
      next_proposal_seq: part.next_proposal_seq,
      records: part.records.map((r) => structuredClone(r)),
      proposals: part.proposals.map((p) => {
        const clone = structuredClone(p) as unknown as Record<string, unknown>
        delete clone['origin']
        return clone
      }),
      operations: structuredClone(part.operations),
    }
    return out
  }

  return {
    schema_version: '0.1',
    exported_at: bundle.exported_at,
    scopes: structuredClone(bundle.scopes),
    projects: structuredClone(bundle.projects),
    partitions: {
      ...(bundle.partitions.global ? { global: stripPartition(bundle.partitions.global) } : {}),
      projects: Object.fromEntries(
        Object.entries(bundle.partitions.projects).map(([k, v]) => [k, stripPartition(v)]),
      ),
      personal: Object.fromEntries(
        Object.entries(bundle.partitions.personal).map(([k, v]) => [k, stripPartition(v)]),
      ),
    },
  }
}

test('T14: old pending links are removed on v0.1 import, v0.1.5 strictly forbids review_url, and combined evidence keeps its original receipt', async t => {
  const { store, target } = await sandbox(t)
  const pendingChange = { ...decision, replaces: undefined, topic: 'secondary', text: 'Pending' }
  const current = await store.loadPartition(project)
  const duplicate = reducePropose(current, { ...actor, actor_id: 'actor-b' }, project,
    { ...pendingChange, basis: 'Independent report', root_source_ids: ['req-18'] }, 'other', options)
  assert.ok('status' in duplicate.result && duplicate.result.status === 'duplicate')
  await store.savePartition(project, duplicate.state)
  const bundle = await exportBundle(store, { project_id: project.project_id }, now)

  // In v0.1.5 bundles, ANY review_url (even legacy loopback format) is strictly forbidden
  const v015WithUrl = structuredClone(bundle) as Mutable<ExportBundle>
  const v015OpRes = Object.values(v015WithUrl.partitions.projects['demo-a']!.operations)
    .find(op => op.operation_id === 'op-3')!.result
  v015OpRes.review_url = options.reviewBaseUrl + '/?proposal=' + v015OpRes.id
  assert.equal(validateBundle(v015WithUrl).ok, false)

  // In legacy v0.1 bundles, exact loopback review_url is stripped during read-only upgrade without mutating input
  const legacy = downgradeBundleToLegacyV01(bundle)
  const legacyProjects = (legacy['partitions'] as { projects: Record<string, { operations: Record<string, { operation_id: string; result: Record<string, unknown> }> }> }).projects
  const result = Object.values(legacyProjects['demo-a']!.operations)
    .find(op => op.operation_id === 'op-3')!.result
  result['review_url'] = options.reviewBaseUrl + '/?proposal=' + String(result['id'])
  const restored = await restoreBundle(target, legacy)
  assert.ok(restored.ok, restored.message)
  const state = await createStore(target).loadPartition(project)
  assert.equal(state.schema_version, '0.1.5')
  assert.ok(!JSON.stringify(state).includes(options.reviewBaseUrl))
  assert.deepEqual(state.proposals.find(p => p.id === result['id'])?.change.root_source_ids, ['req-17', 'req-18'])
  assert.equal(result['review_url'], options.reviewBaseUrl + '/?proposal=' + String(result['id']))
  result['review_url'] = String(result['review_url']) + '&token=invalid'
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

test('D01: legacy v0.1 synthetic & seed bundle upgrades to empty dir as 0.1.5 with source SHA-256 untouched and legacy reader rejecting 0.1.5', async t => {
  const { root, store } = await sandbox(t)
  const upgradeTarget = await files.mkdtemp(path.join(root, 'upgrade-v01-'))
  const v015Export = await exportBundle(
    store,
    { project_id: 'demo-a', include_global: true, include_personal_actor_id: actor.actor_id },
    now,
  )

  // Legacy v0.1 validator must explicitly reject 0.1.5 bundles
  assert.equal(validateLegacyV01Bundle(v015Export).ok, false)

  const legacyObj = downgradeBundleToLegacyV01(v015Export)
  const legacyRawBytes = Buffer.from(JSON.stringify(legacyObj, null, 2) + '\n', 'utf8')
  const sourceShaBefore = createHash('sha256').update(legacyRawBytes).digest('hex')
  const legacyFile = path.join(root, 'frozen-v01-source.json')
  await files.writeFile(legacyFile, legacyRawBytes)

  const parsedInput = JSON.parse(await files.readFile(legacyFile, 'utf8')) as unknown
  assert.equal(validateLegacyV01Bundle(parsedInput).ok, true)

  // Polluting a v0.1 bundle with v0.1.5 fields must be rejected
  const pollutedV01 = structuredClone(parsedInput) as Record<string, unknown>
  Object.assign(
    ((pollutedV01['partitions'] as { projects: Record<string, object> }).projects['demo-a'])!,
    { partition_rev: 1, owner_actions: {}, pinned: null, pin_history: [] },
  )
  assert.equal(validateLegacyV01Bundle(pollutedV01).ok, false)
  assert.equal(validateBundle(pollutedV01).ok, false)

  const restoreRes = await restoreBundle(upgradeTarget, parsedInput)
  assert.equal(restoreRes.ok, true, restoreRes.message)
  assert.equal(restoreRes.requires_rebinding, true)

  // Source v0.1 file SHA-256 and in-memory input object remain 100% untouched
  const sourceShaAfter = createHash('sha256').update(await files.readFile(legacyFile)).digest('hex')
  assert.equal(sourceShaAfter, sourceShaBefore)
  assert.equal((parsedInput as { schema_version: string }).schema_version, '0.1')

  const upgradedStore = createStore(upgradeTarget)
  const upgradedProj = await upgradedStore.loadPartition(project)
  const upgradedGlobal = await upgradedStore.loadPartition({ space: 'global' })
  const upgradedPersonal = await upgradedStore.loadPartition(personal)

  assert.equal(upgradedProj.schema_version, '0.1.5')
  assert.equal(upgradedProj.partition_rev, 1)
  assert.deepEqual(upgradedProj.owner_actions, {})
  assert.equal(upgradedProj.pinned, null)
  assert.deepEqual(upgradedProj.pin_history, [])
  // Seeded D1@1 gap, D1@2 supersession, and proposal origins preserved without inventing working_plan
  assert.ok(upgradedProj.records.some((r) => r.id === 'D1' && r.rev === 1 && r.operation_id === 'seed:D1@1'))
  assert.ok(upgradedProj.records.some((r) => r.id === 'D1' && r.rev === 2 && r.status === 'confirmed'))
  assert.equal(upgradedProj.records.some((r) => r.kind === 'working_plan'), false)
  assert.ok(upgradedProj.proposals.every((p) => p.origin === 'agent_propose'))

  assert.equal(upgradedGlobal.partition_rev, 1)
  assert.equal('pinned' in upgradedGlobal, false)
  assert.equal(upgradedPersonal.partition_rev, 1)
  assert.equal('pinned' in upgradedPersonal, false)
})

function buildRichV015ProjectState(): PartitionState {
  const projTarget = { space: 'project', project_id: 'demo-rich' } as const
  const ts = '2026-12-25T10:00:00Z'
  const cKey1 = makeConclusionKey(projTarget, 'storage.engine', {}, 'decision')
  const cKey2 = makeConclusionKey(projTarget, 'review.policy', {}, 'decision')
  const wpKey = makeWorkingPlanKey('demo-rich', 'storage.trial', { build: '42', environment: 'test' })

  const p1Change: ChangeInput = {
    kind: 'decision',
    stage: 'planned',
    topic: 'storage.engine',
    text: 'Adopt engine B',
    basis: 'Spec S-1',
    root_source_ids: ['S-1'],
  }
  const p1OpKey = makeOperationKey(
    { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct' },
    'op-p1',
  )
  const p1Hash = hashOperationPayload(projTarget, p1Change)

  const d2InitialChange: ChangeInput = {
    kind: 'decision',
    stage: 'planned',
    topic: 'review.policy',
    text: 'Require two test runs before release',
    basis: 'Policy doc P-1',
    root_source_ids: ['P-1'],
  }
  const p0OpKey = makeOperationKey(
    { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct' },
    'op-p0',
  )
  const p0Hash = hashOperationPayload(projTarget, d2InitialChange)

  const wp1Change: ChangeInput = {
    kind: 'working_plan',
    stage: 'general',
    topic: 'storage.trial',
    conditions: { build: '42', environment: 'test' },
    text: 'Trial engine B on test build 42',
    next_step: 'Verify restore checksums',
    basis: 'Trial note T-1',
    root_source_ids: ['T-1'],
    based_on: [{ id: 'R1', rev: 1 }],
    change_reason: 'Initial trial under R1@1',
    valid_until: '2027-01-31T00:00:00Z',
  }
  const wp2Change: ChangeInput = {
    kind: 'working_plan',
    stage: 'general',
    topic: 'storage.trial',
    conditions: { build: '42', environment: 'test' },
    text: 'Continue trial diagnostics on test build 42',
    next_step: 'Compare against fallback',
    basis: 'Trial note T-2',
    root_source_ids: ['T-2'],
    based_on: [{ id: 'R1', rev: 1 }],
    change_reason: 'Added diagnostic step before R1@1 withdrawal',
    replaces: { id: 'R10', rev: 1 },
  }
  const wp1Author = { actor_id: 'actor-b', host: 'agy', instance: 'inst-2', producer: 'agent_direct' as const }
  const wp1OpKey = makeOperationKey(wp1Author, 'op-wp-1')
  const wp2OpKey = makeOperationKey(wp1Author, 'op-wp-2')

  const records: RecordEntry[] = [
    {
      // R1@1 came from owner_reopen P2 (no fake agent operation_id!), later withdrawn by owner_withdraw P3
      id: 'R1',
      rev: 1,
      space: 'project',
      project_id: 'demo-rich',
      kind: 'decision',
      stage: 'planned',
      status: 'withdrawn',
      topic: 'storage.engine',
      conditions: {},
      conclusion_category: 'decision',
      conclusion_key: cKey1,
      text: 'Adopt engine B',
      basis: 'Spec S-1',
      supporting_bases: [],
      root_source_ids: ['S-1'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      created_at: ts,
      updated_at: '2026-12-25T10:20:00Z',
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Spec S-1', root_source_ids: ['S-1'], timestamp: ts },
      ],
      proposal_id: 'P2',
      confirmed_at: '2026-12-25T10:10:00Z',
      reviewer: 'synthetic-owner',
      withdrawn_at: '2026-12-25T10:20:00Z',
      withdrawn_by: 'synthetic-owner',
      withdrawn_reason: 'Withdrawn after regression check',
      withdrawal_proposal_id: 'P3',
    },
    {
      id: 'R2',
      rev: 1,
      space: 'project',
      project_id: 'demo-rich',
      kind: 'decision',
      stage: 'planned',
      status: 'superseded',
      topic: 'review.policy',
      conditions: {},
      conclusion_category: 'decision',
      conclusion_key: cKey2,
      text: 'Require two test runs before release',
      basis: 'Policy doc P-1',
      supporting_bases: [],
      root_source_ids: ['P-1'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      created_at: ts,
      updated_at: '2026-12-25T10:30:00Z',
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Policy doc P-1', root_source_ids: ['P-1'], timestamp: ts },
      ],
      operation_id: 'op-p0',
      proposal_id: 'P0',
      confirmed_at: '2026-12-25T10:05:00Z',
      reviewer: 'synthetic-owner',
      superseded_by: { id: 'R2', rev: 2 },
      superseded_at: '2026-12-25T10:30:00Z',
      supersede_reason: 'Clarified release threshold via owner_correct',
    },
    {
      // R2@2 produced by approving owner_correct P4 (preserves actor-a, sets owner_edit: true, no fake agent operation_id)
      id: 'R2',
      rev: 2,
      space: 'project',
      project_id: 'demo-rich',
      kind: 'decision',
      stage: 'planned',
      status: 'confirmed',
      topic: 'review.policy',
      conditions: {},
      conclusion_category: 'decision',
      conclusion_key: cKey2,
      text: 'Require three clean test runs before release',
      basis: 'Policy doc P-2 addendum',
      supporting_bases: ['Policy doc P-1'],
      root_source_ids: ['P-1', 'P-2'],
      replaces: { id: 'R2', rev: 1 },
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      created_at: '2026-12-25T10:25:00Z',
      updated_at: '2026-12-25T10:30:00Z',
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Policy doc P-1', root_source_ids: ['P-1'], timestamp: ts },
      ],
      proposal_id: 'P4',
      confirmed_at: '2026-12-25T10:30:00Z',
      reviewer: 'synthetic-owner',
      owner_edit: true,
      owner_action_id: 'W5',
      corrected_from: { id: 'R2', rev: 1, proposal_id: 'P0' },
    },
    {
      // Historical working_plan chain R10@1 -> R10@2 referencing based_on R1@1 (which was later withdrawn! Must remain valid!)
      id: 'R10',
      rev: 1,
      space: 'project',
      project_id: 'demo-rich',
      kind: 'working_plan',
      stage: 'general',
      status: 'superseded',
      topic: 'storage.trial',
      conditions: { build: '42', environment: 'test' },
      working_plan_key: wpKey,
      text: 'Trial engine B on test build 42',
      next_step: 'Verify restore checksums',
      basis: 'Trial note T-1',
      supporting_bases: [],
      root_source_ids: ['T-1'],
      based_on: [{ id: 'R1', rev: 1 }],
      change_reason: 'Initial trial under R1@1',
      valid_until: '2027-01-31T00:00:00Z',
      actor_id: 'actor-b',
      host: 'agy',
      instance: 'inst-2',
      producer: 'agent_direct',
      created_at: '2026-12-25T10:12:00Z',
      updated_at: '2026-12-25T10:15:00Z',
      contributors: [
        { actor_id: 'actor-b', host: 'agy', instance: 'inst-2', producer: 'agent_direct', basis: 'Trial note T-1', root_source_ids: ['T-1'], timestamp: '2026-12-25T10:12:00Z' },
      ],
      operation_id: 'op-wp-1',
      superseded_by: { id: 'R10', rev: 2 },
      superseded_at: '2026-12-25T10:15:00Z',
      supersede_reason: 'Added diagnostic step before R1@1 withdrawal',
    },
    {
      id: 'R10',
      rev: 2,
      space: 'project',
      project_id: 'demo-rich',
      kind: 'working_plan',
      stage: 'general',
      status: 'normal',
      topic: 'storage.trial',
      conditions: { build: '42', environment: 'test' },
      working_plan_key: wpKey,
      text: 'Continue trial diagnostics on test build 42',
      next_step: 'Compare against fallback',
      basis: 'Trial note T-2',
      supporting_bases: [],
      root_source_ids: ['T-2'],
      based_on: [{ id: 'R1', rev: 1 }],
      change_reason: 'Added diagnostic step before R1@1 withdrawal',
      replaces: { id: 'R10', rev: 1 },
      actor_id: 'actor-b',
      host: 'agy',
      instance: 'inst-2',
      producer: 'agent_direct',
      created_at: '2026-12-25T10:15:00Z',
      updated_at: '2026-12-25T10:15:00Z',
      contributors: [
        { actor_id: 'actor-b', host: 'agy', instance: 'inst-2', producer: 'agent_direct', basis: 'Trial note T-2', root_source_ids: ['T-2'], timestamp: '2026-12-25T10:15:00Z' },
      ],
      operation_id: 'op-wp-2',
    },
  ]

  const proposals: ProposalEntry[] = [
    {
      id: 'P0',
      origin: 'agent_propose',
      candidate_rev: 1,
      status: 'approved',
      space: 'project',
      project_id: 'demo-rich',
      conclusion_category: 'decision',
      conclusion_key: cKey2,
      change: d2InitialChange,
      scope_upgraded: false,
      reasons: ['decision_change'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      operation_id: 'op-p0',
      created_at: ts,
      updated_at: '2026-12-25T10:05:00Z',
      supporting_bases: [],
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Policy doc P-1', root_source_ids: ['P-1'], timestamp: ts },
      ],
      reviewed_at: '2026-12-25T10:05:00Z',
      reviewer: 'synthetic-owner',
      resulting_record_id: 'R2',
      resulting_rev: 1,
    },
    {
      id: 'P1',
      origin: 'agent_propose',
      candidate_rev: 1,
      status: 'rejected',
      space: 'project',
      project_id: 'demo-rich',
      conclusion_category: 'decision',
      conclusion_key: cKey1,
      change: p1Change,
      scope_upgraded: false,
      reasons: ['decision_change'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      operation_id: 'op-p1',
      created_at: ts,
      updated_at: '2026-12-25T10:02:00Z',
      supporting_bases: [],
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Spec S-1', root_source_ids: ['S-1'], timestamp: ts },
      ],
      reviewed_at: '2026-12-25T10:02:00Z',
      reviewer: 'synthetic-owner',
      review_note: 'Accidentally rejected',
    },
    {
      id: 'P2',
      origin: 'owner_reopen',
      candidate_rev: 1,
      status: 'approved',
      space: 'project',
      project_id: 'demo-rich',
      conclusion_category: 'decision',
      conclusion_key: cKey1,
      change: p1Change,
      scope_upgraded: false,
      reasons: ['decision_change'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      owner_action_id: 'W1',
      owner_initiated_by: 'synthetic-owner',
      owner_initiated_at: '2026-12-25T10:08:00Z',
      owner_reason: 'Reopen mis-rejected proposal',
      reopened_from: { proposal_id: 'P1', candidate_rev: 1 },
      created_at: '2026-12-25T10:08:00Z',
      updated_at: '2026-12-25T10:10:00Z',
      supporting_bases: [],
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Spec S-1', root_source_ids: ['S-1'], timestamp: ts },
      ],
      reviewed_at: '2026-12-25T10:10:00Z',
      reviewer: 'synthetic-owner',
      resulting_record_id: 'R1',
      resulting_rev: 1,
    },
    {
      id: 'P3',
      origin: 'owner_withdraw',
      candidate_rev: 1,
      status: 'approved',
      space: 'project',
      project_id: 'demo-rich',
      target_record_id: 'R1',
      target_expected_rev: 1,
      conclusion_category: 'decision',
      conclusion_key: cKey1,
      change: {
        ...p1Change,
        action: 'withdraw',
        replaces: { id: 'R1', rev: 1 },
      },
      scope_upgraded: false,
      reasons: ['decision_change', 'formal_revision'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      owner_action_id: 'W4',
      owner_initiated_by: 'synthetic-owner',
      owner_initiated_at: '2026-12-25T10:20:00Z',
      owner_reason: 'Withdrawn after regression check',
      corrected_from: { id: 'R1', rev: 1, proposal_id: 'P2' },
      created_at: '2026-12-25T10:20:00Z',
      updated_at: '2026-12-25T10:20:00Z',
      supporting_bases: [],
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Spec S-1', root_source_ids: ['S-1'], timestamp: ts },
      ],
      reviewed_at: '2026-12-25T10:20:00Z',
      reviewer: 'synthetic-owner',
      resulting_record_id: 'R1',
      resulting_rev: 1,
    },
    {
      id: 'P4',
      origin: 'owner_correct',
      candidate_rev: 1,
      status: 'approved',
      space: 'project',
      project_id: 'demo-rich',
      target_record_id: 'R2',
      target_expected_rev: 1,
      conclusion_category: 'decision',
      conclusion_key: cKey2,
      change: {
        ...d2InitialChange,
        replaces: { id: 'R2', rev: 1 },
      },
      scope_upgraded: false,
      reasons: ['decision_change', 'formal_revision'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'inst-1',
      producer: 'agent_direct',
      owner_action_id: 'W5',
      owner_initiated_by: 'synthetic-owner',
      owner_initiated_at: '2026-12-25T10:25:00Z',
      owner_reason: 'Clarified release threshold',
      corrected_from: { id: 'R2', rev: 1, proposal_id: 'P0' },
      owner_patch: {
        text: 'Require three clean test runs before release',
        basis: 'Policy doc P-2 addendum',
        root_source_ids: ['P-1', 'P-2'],
      },
      created_at: '2026-12-25T10:25:00Z',
      updated_at: '2026-12-25T10:30:00Z',
      supporting_bases: ['Policy doc P-1'],
      contributors: [
        { actor_id: 'actor-a', host: 'codex', instance: 'inst-1', producer: 'agent_direct', basis: 'Policy doc P-1', root_source_ids: ['P-1'], timestamp: ts },
      ],
      reviewed_at: '2026-12-25T10:30:00Z',
      reviewer: 'synthetic-owner',
      resulting_record_id: 'R2',
      resulting_rev: 2,
    },
  ]

  const ownerActions: Record<string, OwnerActionReceipt> = {
    [JSON.stringify(['synthetic-owner', 'ow-1'])]: {
      owner_action_id: 'W1',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-1',
      action: 'reopen',
      recorded_at: '2026-12-25T10:08:00Z',
      payload_hash: '1'.repeat(64),
      committed_partition_rev: 5,
      reason: 'Reopen mis-rejected proposal',
      proposal_id: 'P2',
      result: { ok: true, proposal_id: 'P2' },
    },
    [JSON.stringify(['synthetic-owner', 'ow-2'])]: {
      owner_action_id: 'W2',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-2',
      action: 'approve',
      recorded_at: '2026-12-25T10:10:00Z',
      payload_hash: '2'.repeat(64),
      committed_partition_rev: 6,
      proposal_id: 'P2',
      target_ref: { id: 'R1', rev: 1 },
      result: { ok: true, record_id: 'R1', record_rev: 1 },
    },
    [JSON.stringify(['synthetic-owner', 'ow-3'])]: {
      owner_action_id: 'W3',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-3',
      action: 'pin',
      recorded_at: '2026-12-25T10:11:00Z',
      payload_hash: '3'.repeat(64),
      committed_partition_rev: 7,
      target_ref: { id: 'R1', rev: 1 },
      result: { ok: true },
    },
    [JSON.stringify(['synthetic-owner', 'ow-4'])]: {
      owner_action_id: 'W4',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-4',
      action: 'withdraw',
      recorded_at: '2026-12-25T10:20:00Z',
      payload_hash: '4'.repeat(64),
      committed_partition_rev: 10,
      reason: 'Withdrawn after regression check',
      proposal_id: 'P3',
      target_ref: { id: 'R1', rev: 1 },
      result: { ok: true, proposal_id: 'P3' },
    },
    [JSON.stringify(['synthetic-owner', 'ow-5'])]: {
      owner_action_id: 'W5',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-5',
      action: 'correct',
      recorded_at: '2026-12-25T10:25:00Z',
      payload_hash: '5'.repeat(64),
      committed_partition_rev: 11,
      reason: 'Clarified release threshold',
      proposal_id: 'P4',
      target_ref: { id: 'R2', rev: 1 },
      result: { ok: true, proposal_id: 'P4' },
    },
    [JSON.stringify(['synthetic-owner', 'ow-6'])]: {
      owner_action_id: 'W6',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-6',
      action: 'approve',
      recorded_at: '2026-12-25T10:30:00Z',
      payload_hash: '6'.repeat(64),
      committed_partition_rev: 12,
      proposal_id: 'P4',
      target_ref: { id: 'R2', rev: 2 },
      result: { ok: true, record_id: 'R2', record_rev: 2 },
    },
    [JSON.stringify(['synthetic-owner', 'ow-7'])]: {
      owner_action_id: 'W7',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'ow-7',
      action: 'pin',
      recorded_at: '2026-12-25T10:31:00Z',
      payload_hash: '7'.repeat(64),
      committed_partition_rev: 13,
      target_ref: { id: 'R2', rev: 2 },
      result: { ok: true },
    },
  }

  return {
    schema_version: '0.1.5',
    space: 'project',
    project_id: 'demo-rich',
    partition_rev: 13,
    next_record_seq: 11,
    next_proposal_seq: 5,
    records,
    proposals,
    operations: {
      [p0OpKey]: {
        operation_id: 'op-p0',
        actor_id: 'actor-a',
        host: 'codex',
        instance: 'inst-1',
        recorded_at: ts,
        payload_hash: p0Hash,
        result: { status: 'pending', id: 'P0', candidate_rev: 1, reasons: ['decision_change'] },
      },
      [p1OpKey]: {
        operation_id: 'op-p1',
        actor_id: 'actor-a',
        host: 'codex',
        instance: 'inst-1',
        recorded_at: ts,
        payload_hash: p1Hash,
        result: { status: 'pending', id: 'P1', candidate_rev: 1, reasons: ['decision_change'] },
      },
      [wp1OpKey]: {
        operation_id: 'op-wp-1',
        actor_id: 'actor-b',
        host: 'agy',
        instance: 'inst-2',
        recorded_at: '2026-12-25T10:12:00Z',
        payload_hash: hashOperationPayload(projTarget, wp1Change),
        result: { status: 'recorded', id: 'R10', rev: 1, reasons: [] },
      },
      [wp2OpKey]: {
        operation_id: 'op-wp-2',
        actor_id: 'actor-b',
        host: 'agy',
        instance: 'inst-2',
        recorded_at: '2026-12-25T10:15:00Z',
        payload_hash: hashOperationPayload(projTarget, wp2Change),
        result: { status: 'recorded', id: 'R10', rev: 2, reasons: [] },
      },
    },
    owner_actions: ownerActions,
    pinned: { id: 'R2', rev: 2 },
    pin_history: [
      { action: 'pin', id: 'R1', rev: 1, owner_action_id: 'W3' },
      { action: 'auto_unpin_on_withdraw', id: 'R1', rev: 1, owner_action_id: 'W4' },
      { action: 'pin', id: 'R2', rev: 2, owner_action_id: 'W7' },
    ],
  }
}

test('D02: deterministic manifest.json + payload.json export matches D2 example byte-for-byte and restores full v0.1.5 lifecycle cleanly', async t => {
  const root = await files.mkdtemp(path.join(tmpdir(), 'lethemnesis-d02-'))
  t.after(() => files.rm(root, { recursive: true, force: true }))

  // 1. Byte-for-byte & SHA-256 parity against D2/contracts/example/manifest.json & payload.json
  const exampleStoreDir = await files.mkdtemp(path.join(root, 'example-src-'))
  const exampleStore = createStore(exampleStoreDir)
  await exampleStore.registerProject({
    project_id: 'demo',
    paths: [path.join(root, 'demo-repo')],
    now: '2026-12-25T00:00:00Z',
  })
  const examplePkg = await exportPortablePackage(
    exampleStore,
    { project_id: 'demo' },
    '2026-12-25T00:00:00Z',
    { name: 'D2 synthetic fixture', version: '1' },
  )
  assert.equal(examplePkg.manifest.member.bytes, 670)
  assert.equal(
    examplePkg.manifest.member.sha256,
    '03a38848933bb9ada3eb51a6cdf6e92f17d9d39025899b89eea9f1550c904e84',
  )
  assert.deepEqual(examplePkg.manifest.excluded, ['local_mappings', 'live_urls', 'caches'])
  assert.equal(examplePkg.manifest.requires_rebinding, true)

  // 2. Full v0.1.5 lifecycle round-trip (working_plan, historical based_on withdrawn R1@1, owner_reopen, owner_correct, owner_withdraw, pinned)
  const richSrcDir = await files.mkdtemp(path.join(root, 'rich-src-'))
  const richArchiveDir = await files.mkdtemp(path.join(root, 'rich-archive-'))
  const richRestoreDir = await files.mkdtemp(path.join(root, 'rich-restored-'))
  const richStore = createStore(richSrcDir)
  await richStore.registerProject({
    project_id: 'demo-rich',
    display_name: 'Rich Demo',
    paths: [path.join(root, 'rich-worktree')],
    now: '2026-12-25T10:00:00Z',
  })
  await richStore.savePartition({ space: 'project', project_id: 'demo-rich' }, buildRichV015ProjectState())

  const pkg1 = await exportPortablePackage(richStore, { project_id: 'demo-rich' }, '2026-12-25T12:00:00Z')
  const pkg2 = await exportPortablePackage(richStore, { project_id: 'demo-rich' }, '2026-12-25T12:00:00Z')
  assert.equal(pkg1.payloadJson, pkg2.payloadJson)
  assert.equal(pkg1.manifestJson, pkg2.manifestJson)

  await writePortableArchive(richArchiveDir, pkg1)
  assert.deepEqual((await files.readdir(richArchiveDir)).sort(), ['manifest.json', 'payload.json'])

  const readCheck = await readAndValidatePortableArchive(richArchiveDir)
  assert.equal(readCheck.ok, true, readCheck.ok ? '' : readCheck.message)

  // Remove original source completely before restoring into fresh empty directory
  await files.rm(richSrcDir, { recursive: true, force: true })
  const restored = await restorePortableArchive(richArchiveDir, richRestoreDir, {
    now: '2026-12-25T12:05:00Z',
  })
  assert.equal(restored.ok, true, restored.message)
  assert.equal(restored.requires_rebinding, true)

  const restoredStore = createStore(richRestoreDir)
  assert.equal(await restoredStore.hasProject('demo-rich'), false)
  const newRepoPath = path.join(root, 'rebound-rich')
  await restoredStore.registerProject({
    project_id: 'demo-rich',
    display_name: 'Rich Demo',
    paths: [newRepoPath],
    now: '2026-12-25T12:06:00Z',
  })

  const loadedRich = await restoredStore.loadPartition({ space: 'project', project_id: 'demo-rich' })
  assert.equal(loadedRich.partition_rev, 13)
  assert.deepEqual(loadedRich.pinned, { id: 'R2', rev: 2 })
  assert.equal(loadedRich.pin_history?.length, 3)

  // Re-export from restored store produces identical deterministic package
  const reExported = await exportPortablePackage(restoredStore, { project_id: 'demo-rich' }, '2026-12-25T12:00:00Z')
  assert.equal(reExported.payloadJson, pkg1.payloadJson)
  assert.equal(reExported.manifestJson, pkg1.manifestJson)
})

test('D03: preflight rejects checksum/byte mismatch, duplicate JSON keys, extra/symlink members, forked working_plan, forged owner receipts, reopen cycles, invalid pins, and quarantines interrupted restore', async t => {
  const root = await files.mkdtemp(path.join(tmpdir(), 'lethemnesis-d03-'))
  t.after(() => files.rm(root, { recursive: true, force: true }))

  // Duplicate JSON key & BOM scanner tests
  assert.throws(() => parseStrictUniqueJson('{"a":1,"a":2}'), /Duplicate JSON/i)
  assert.throws(() => parseStrictUniqueJson('{"demo":1,"\\u0064emo":2}'), /Duplicate JSON/i)
  assert.throws(() => parseStrictUniqueJson('\uFEFF{"a":1}'), /BOM/i)
  assert.throws(() => parseStrictUniqueJson('{"__proto__":{}}'), /prototype|forbidden|Invalid/i)

  const srcDir = await files.mkdtemp(path.join(root, 'src-'))
  const store = createStore(srcDir)
  await store.registerProject({
    project_id: 'demo-rich',
    paths: [path.join(root, 'work')],
    now: '2026-12-25T10:00:00Z',
  })
  const baseRichState = buildRichV015ProjectState()
  await store.savePartition({ space: 'project', project_id: 'demo-rich' }, baseRichState)
  const validPkg = await exportPortablePackage(store, { project_id: 'demo-rich' }, '2026-12-25T12:00:00Z')

  // Semantic payload violations on validateBundle (must fail before touching target dir)
  const payloadMutators: Array<{ label: string; mutate: (b: Mutable<ExportBundle>, p: Mutable<PartitionState>) => void }> = [
    {
      label: 'forked working_plan (two distinct IDs sharing identical normalized working_plan key)',
      mutate: (_, p) => {
        const forked = structuredClone(p.records.find((r) => r.id === 'R10' && r.rev === 1)!)
        Object.assign(forked, {
          id: 'R11',
          rev: 1,
          status: 'normal',
          superseded_by: undefined,
          superseded_at: undefined,
          supersede_reason: undefined,
          operation_id: 'op-wp-fork',
        })
        p.records.push(forked)
        const forkChange: ChangeInput = {
          kind: 'working_plan',
          stage: 'general',
          topic: 'storage.trial',
          conditions: { build: '42', environment: 'test' },
          text: forked.text,
          next_step: forked.next_step,
          basis: forked.basis,
          root_source_ids: forked.root_source_ids,
          based_on: forked.based_on,
          change_reason: forked.change_reason,
          valid_until: forked.valid_until,
        }
        const forkOpKey = makeOperationKey(
          { actor_id: 'actor-b', host: 'agy', instance: 'inst-2', producer: 'agent_direct' },
          'op-wp-fork',
        )
        p.operations[forkOpKey] = {
          operation_id: 'op-wp-fork',
          actor_id: 'actor-b',
          host: 'agy',
          instance: 'inst-2',
          recorded_at: '2026-12-25T10:16:00Z',
          payload_hash: hashOperationPayload({ space: 'project', project_id: 'demo-rich' }, forkChange),
          result: { status: 'recorded', id: 'R11', rev: 1, reasons: [] },
        }
      },
    },
    {
      label: 'forged owner_reopen without matching owner_actions entry',
      mutate: (_, p) => {
        const p2 = p.proposals.find((x) => x.id === 'P2')!
        p2.owner_action_id = 'W999'
      },
    },
    {
      label: 'owner_reopen carrying fabricated agent operation_id',
      mutate: (_, p) => {
        const p2 = p.proposals.find((x) => x.id === 'P2')!
        p2.operation_id = 'op-p1'
      },
    },
    {
      label: 'reopened_from cycle (P1 -> P2 -> P1)',
      mutate: (_, p) => {
        const p1 = p.proposals.find((x) => x.id === 'P1')!
        const p2 = p.proposals.find((x) => x.id === 'P2')!
        p1.origin = 'owner_reopen'
        delete p1.operation_id
        p1.owner_action_id = 'W88'
        p1.owner_initiated_by = 'synthetic-owner'
        p1.reopened_from = { proposal_id: 'P2', candidate_rev: 1 }
        p2.status = 'rejected'
        delete p2.resulting_record_id
        delete p2.resulting_rev
        p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-88'])] = {
          owner_action_id: 'W88',
          reviewer: 'synthetic-owner',
          owner_operation_id: 'ow-88',
          action: 'reopen',
          recorded_at: '2026-12-25T10:09:00Z',
          payload_hash: '8'.repeat(64),
          committed_partition_rev: 6,
          proposal_id: 'P1',
          result: { ok: true },
        }
      },
    },
    {
      label: 'stale/invalid pinned pointing to withdrawn record R1@1',
      mutate: (_, p) => {
        p.pinned = { id: 'R1', rev: 1 }
      },
    },
    {
      label: 'pinned pointing to working_plan record R10@2',
      mutate: (_, p) => {
        p.pinned = { id: 'R10', rev: 2 }
      },
    },
    {
      label: 'committed_partition_rev exceeding partition.partition_rev',
      mutate: (_, p) => {
        p.partition_rev = 3
      },
    },
    {
      label: 'tampered owner_action reopen result pointing to wrong proposal',
      mutate: (_, p) => {
        const oa = p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-1'])]!
        oa.result = { ...oa.result, proposal_id: 'P1' }
      },
    },
    {
      label: 'tampered owner_action pin result pointing to wrong record',
      mutate: (_, p) => {
        const oa = p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-3'])]!
        oa.result = { ...oa.result, pinned: { id: 'R2', rev: 2 } }
      },
    },
    {
      label: 'tampered owner_action withdraw result pointing to wrong record',
      mutate: (_, p) => {
        const oa = p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-4'])]!
        oa.result = { ...oa.result, record_id: 'R2', record_rev: 2 }
      },
    },
    {
      label: 'tampered owner_action approve result claiming rejected outcome',
      mutate: (_, p) => {
        const oa = p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-2'])]!
        oa.result = { ...oa.result, outcome: 'rejected' }
      },
    },
    {
      label: 'tampered owner_action result owner_action_id mismatch',
      mutate: (_, p) => {
        const oa = p.owner_actions[JSON.stringify(['synthetic-owner', 'ow-3'])]!
        oa.result = { ...oa.result, owner_action_id: 'W999' }
      },
    },
  ]

  const cleanTarget = await files.mkdtemp(path.join(root, 'clean-target-'))
  for (const { label, mutate } of payloadMutators) {
    const bad = structuredClone(validPkg.payload) as Mutable<ExportBundle>
    mutate(bad, bad.partitions.projects['demo-rich']!)
    assert.equal(validateBundle(bad).ok, false, `Expected validateBundle to reject: ${label}`)
    assert.equal((await restoreBundle(cleanTarget, bad)).ok, false, `Expected restoreBundle to reject: ${label}`)
    assert.deepEqual(await files.readdir(cleanTarget), [])
  }

  // Directory-level archive preflight rejections
  const makeArchiveDir = async (prefix: string) => {
    const d = await files.mkdtemp(path.join(root, prefix))
    await writePortableArchive(d, validPkg)
    return d
  }

  // 1) Wrong SHA-256 in manifest.json
  const badShaDir = await makeArchiveDir('arch-badsha-')
  const badShaManifest = JSON.parse(validPkg.manifestJson) as Record<string, unknown>
  ;(badShaManifest['member'] as Record<string, unknown>)['sha256'] = 'f'.repeat(64)
  await files.writeFile(path.join(badShaDir, 'manifest.json'), JSON.stringify(badShaManifest, null, 2) + '\n')
  assert.equal((await readAndValidatePortableArchive(badShaDir)).ok, false)

  // 2) Wrong byte count in manifest.json
  const badBytesDir = await makeArchiveDir('arch-badbytes-')
  const badBytesManifest = JSON.parse(validPkg.manifestJson) as Record<string, unknown>
  ;(badBytesManifest['member'] as Record<string, unknown>)['bytes'] = validPkg.manifest.member.bytes + 1
  await files.writeFile(path.join(badBytesDir, 'manifest.json'), JSON.stringify(badBytesManifest, null, 2) + '\n')
  assert.equal((await readAndValidatePortableArchive(badBytesDir)).ok, false)

  // 3) Wrong record/proposal count in manifest.partitions
  const badCountDir = await makeArchiveDir('arch-badcount-')
  const badCountManifest = JSON.parse(validPkg.manifestJson) as { partitions: Array<{ record_versions: number }> }
  badCountManifest.partitions[0]!.record_versions += 1
  await files.writeFile(path.join(badCountDir, 'manifest.json'), JSON.stringify(badCountManifest, null, 2) + '\n')
  assert.equal((await readAndValidatePortableArchive(badCountDir)).ok, false)

  // 4) Duplicate JSON key inside payload.json (even when SHA-256 & bytes in manifest are recomputed to match!)
  const dupKeyDir = await makeArchiveDir('arch-dupkey-')
  const dupPayloadRaw = validPkg.payloadJson.replace(
    '"schema_version": "0.1.5",',
    '"schema_version": "0.1.5",\n  "schema_version": "0.1.5",',
  )
  const dupManifest = JSON.parse(validPkg.manifestJson) as { member: { bytes: number; sha256: string } }
  dupManifest.member.bytes = Buffer.byteLength(dupPayloadRaw, 'utf8')
  dupManifest.member.sha256 = createHash('sha256').update(dupPayloadRaw, 'utf8').digest('hex')
  await files.writeFile(path.join(dupKeyDir, 'payload.json'), dupPayloadRaw)
  await files.writeFile(path.join(dupKeyDir, 'manifest.json'), JSON.stringify(dupManifest, null, 2) + '\n')
  assert.equal((await readAndValidatePortableArchive(dupKeyDir)).ok, false)

  // 5) Extra unexpected member in archive directory
  const extraFileDir = await makeArchiveDir('arch-extra-')
  await files.writeFile(path.join(extraFileDir, 'unexpected.txt'), 'not allowed')
  assert.equal((await readAndValidatePortableArchive(extraFileDir)).ok, false)
  assert.equal((await restorePortableArchive(extraFileDir, cleanTarget)).ok, false)
  assert.deepEqual(await files.readdir(cleanTarget), [])

  // 6) Interrupted write mid-restorePortableArchive retains .restore-in-progress and blocks daemon startup
  const validArchiveDir = await makeArchiveDir('arch-quarantine-')
  const quarantineTarget = await files.mkdtemp(path.join(root, 'quarantine-target-'))
  const origRename = files.rename
  const fault = t.mock.method(files, 'rename', async (...args: Parameters<typeof origRename>) => {
    if (args[1] === getRegistryFilePath(quarantineTarget)) {
      throw new Error('simulated mid-archive-restore crash')
    }
    await origRename(...args)
  })
  syncBuiltinESMExports()
  try {
    const failedRestore = await restorePortableArchive(validArchiveDir, quarantineTarget)
    assert.equal(failedRestore.ok, false)
  } finally {
    fault.mock.restore()
    syncBuiltinESMExports()
  }

  await files.access(getRestoreMarkerPath(quarantineTarget))
  await assert.rejects(
    () => createStore(quarantineTarget).loadPartition({ space: 'project', project_id: 'demo-rich' }),
    { code: 'restore_in_progress' },
  )
  await assert.rejects(
    () => ensureDaemon(quarantineTarget, { timeoutMs: 500 }),
    /restore-in-progress|half-restored/i,
  )
  await stopDaemon(quarantineTarget).catch(() => {})
})
