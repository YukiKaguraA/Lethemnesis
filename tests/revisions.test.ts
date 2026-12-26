import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type {
  BindingContext,
  ChangeInput,
  PersonalRecordLookup,
  RecordEntry,
  Target,
} from '../core/types.ts'
import {
  applyBatchReview,
  applyOwnerCorrect,
  applyOwnerPin,
  applyOwnerReopen,
  applyOwnerWithdraw,
  applyReviewDecision,
  buildProposalReviewUrl,
  computeOwnerImpact,
  createEmptyPartitionState,
  deriveWorkingPlanState,
  reducePropose,
  seedConfirmedRecordForTest,
} from '../core/reduce.ts'
import { isExplicitBlockerEventRecord } from '../core/policy.ts'
import { createStore, upgradeLegacyV01PartitionState } from '../core/store.ts'
import { validateBundle } from '../core/transfer.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const ACTOR_A: BindingContext = {
  actor_id: 'actor-a',
  host: 'codex',
  instance: 'inst-a',
  producer: 'agent_direct',
  bound_project_id: 'demo-a',
}

const ACTOR_B: BindingContext = {
  actor_id: 'actor-b',
  host: 'agy',
  instance: 'inst-b',
  producer: 'agent_direct',
  bound_project_id: 'demo-a',
}

const ACTOR_C: BindingContext = {
  actor_id: 'actor-c',
  host: 'dsh',
  instance: 'inst-c',
  producer: 'agent_direct',
  bound_project_id: 'demo-a',
}

const PROJECT_TARGET: Target = { space: 'project', project_id: 'demo-a' }

test('evaluation order: validation -> operation replay -> revision conflict -> routing -> dedup -> persist', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  state = seedConfirmedRecordForTest(
    state,
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Choose A for legacy format compatibility',
      basis: 'req-01',
      root_source_ids: ['req-01'],
    },
    '2026-12-23T10:00:00Z',
  )

  const progressChange: ChangeInput = {
    kind: 'progress',
    stage: 'implemented',
    topic: 'import.work',
    text: 'Implemented parser',
    basis: 'commit 1',
    root_source_ids: ['c-1'],
    next_step: 'Run tests',
  }

  // Initial valid write
  const first = reducePropose(state, ACTOR_A, PROJECT_TARGET, progressChange, 'op-100', {
    now: '2026-12-23T10:01:00Z',
  })
  assert.ok('status' in first.result)
  assert.equal(first.result.status, 'recorded')
  const firstId = first.result.id
  assert.ok(firstId)
  state = first.state

  // Step 1 beats Step 2: invalid payload reusing op-100 returns needs_input (not conflict)
  const invalidReuse = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    { ...progressChange, approved: true } as Record<string, unknown>,
    'op-100',
    { now: '2026-12-23T10:02:00Z' },
  )
  assert.ok('status' in invalidReuse.result)
  assert.equal(invalidReuse.result.status, 'needs_input')

  // Step 2: exact replay returns original receipt & ID without mutation
  const exactReplay = reducePropose(state, ACTOR_A, PROJECT_TARGET, progressChange, 'op-100', {
    now: '2026-12-23T10:03:00Z',
  })
  assert.equal(exactReplay.mutated, false)
  assert.ok('status' in exactReplay.result)
  assert.equal(exactReplay.result.status, 'recorded')
  assert.equal(exactReplay.result.id, firstId)

  // Step 2: same (actor, host, instance) + same operation_id + different payload -> conflict
  const mismatchReplay = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    { ...progressChange, text: 'Different payload with same op id' },
    'op-100',
    { now: '2026-12-23T10:04:00Z' },
  )
  assert.equal(mismatchReplay.mutated, false)
  assert.ok('status' in mismatchReplay.result)
  assert.equal(mismatchReplay.result.status, 'conflict')
  assert.equal(mismatchReplay.result.conflict_code, 'operation_payload_mismatch')

  // Different actor using same operation_id is scoped separately (not replay conflict)
  const otherActorSameOp = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    { ...progressChange, topic: 'import.other', text: 'Separate work by actor-b' },
    'op-100',
    { now: '2026-12-23T10:05:00Z' },
  )
  assert.ok('status' in otherActorSameOp.result)
  assert.equal(otherActorSameOp.result.status, 'recorded')
  state = otherActorSameOp.state

  // Step 3: overwriting active confirmed formal conclusion without replaces -> conflict (before routing)
  const overwriteNoReplaces = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Switch to B without referencing D1@1',
      basis: 'req-17',
      root_source_ids: ['req-17'],
    },
    'op-101',
    { now: '2026-12-23T10:06:00Z' },
  )
  assert.equal(overwriteNoReplaces.mutated, false)
  assert.ok('status' in overwriteNoReplaces.result)
  assert.equal(overwriteNoReplaces.result.status, 'conflict')
  assert.equal(overwriteNoReplaces.result.conflict_code, 'formal_conclusion_exists')
  assert.equal(overwriteNoReplaces.result.existing_id, 'D1')
  assert.equal(overwriteNoReplaces.result.current_rev, 1)

  // Step 3: non-author attempting to amend low-risk record -> conflict (not_author)
  const nonAuthorAmend = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      ...progressChange,
      text: 'Actor B trying to overwrite Actor A progress',
      replaces: { id: firstId, rev: 1 },
    },
    'op-102',
    { now: '2026-12-23T10:07:00Z' },
  )
  assert.equal(nonAuthorAmend.mutated, false)
  assert.ok('status' in nonAuthorAmend.result)
  assert.equal(nonAuthorAmend.result.status, 'conflict')
  assert.equal(nonAuthorAmend.result.conflict_code, 'not_author')
  assert.equal(nonAuthorAmend.result.existing_id, firstId)

  // Author amending own low-risk record -> succeeds, old rev preserved as superseded
  const authorAmend = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      ...progressChange,
      text: 'Implemented parser with edge-case fix',
      replaces: { id: firstId, rev: 1 },
    },
    'op-103',
    { now: '2026-12-23T10:08:00Z' },
  )
  assert.ok('status' in authorAmend.result)
  assert.equal(authorAmend.result.status, 'recorded')
  assert.equal(authorAmend.result.id, firstId)
  assert.equal(authorAmend.result.rev, 2)
  const rev1 = authorAmend.state.records.find((r) => r.id === firstId && r.rev === 1)
  const rev2 = authorAmend.state.records.find((r) => r.id === firstId && r.rev === 2)
  assert.equal(rev1?.status, 'superseded')
  assert.deepEqual(rev1?.superseded_by, { id: firstId, rev: 2 })
  assert.equal(rev2?.status, 'normal')
})

test('G0 handoff #3: identical progress text with different next_step is NOT dropped as duplicate', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })

  const step1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'progress',
      stage: 'implemented',
      topic: 'import.pipeline',
      text: 'Parser patch ready on branch main',
      next_step: 'Run unit tests on build 42',
      basis: 'commit c-10',
      root_source_ids: ['c-10'],
    },
    'op-next-1',
    { now: '2026-12-23T11:00:00Z' },
  )
  assert.ok('status' in step1.result)
  assert.equal(step1.result.status, 'recorded')
  state = step1.state

  // Same text, DIFFERENT next_step -> MUST be recorded, NOT duplicate!
  const step2 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'progress',
      stage: 'implemented',
      topic: 'import.pipeline',
      text: 'Parser patch ready on branch main',
      next_step: 'Verify production deployment status with owner',
      basis: 'commit c-10 + handoff update',
      root_source_ids: ['c-10'],
    },
    'op-next-2',
    { now: '2026-12-23T11:05:00Z' },
  )
  assert.ok('status' in step2.result)
  assert.equal(step2.result.status, 'recorded')
  const step2Id = step2.result.id
  assert.ok(step2Id)
  assert.notEqual(step2Id, step1.result.id)
  state = step2.state
  assert.equal(state.records.length, 2)

  // Same text AND same normalized next_step -> duplicate, unions new root source
  const step3 = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'progress',
      stage: 'implemented',
      topic: 'import.pipeline',
      text: '  Parser patch ready on branch main  ',
      next_step: '  Verify production   deployment status with owner ',
      basis: 'confirmation note c-11',
      root_source_ids: ['c-11'],
    },
    'op-next-3',
    { now: '2026-12-23T11:10:00Z' },
  )
  assert.ok('status' in step3.result)
  assert.equal(step3.result.status, 'duplicate')
  assert.equal(step3.result.id, step2Id)
  const merged = step3.state.records.find((r) => r.id === step2Id)
  assert.deepEqual(merged?.root_source_ids, ['c-10', 'c-11'])
})

test('G0 handoff #3: excerpt_of / scope_upgrade NEVER deduplicates against ordinary active shared record, only pending scope_upgrade; rejected proposals never re-enqueued', () => {
  const personalRecord: RecordEntry = {
    id: 'PERS-7',
    rev: 1,
    space: 'personal',
    owner_actor_id: 'actor-a',
    kind: 'episode',
    stage: 'general',
    status: 'normal',
    topic: 'cache.rule',
    conditions: {},
    text: 'Always flush temp file before rename',
    basis: 'private note #7',
    supporting_bases: [],
    root_source_ids: ['p-7'],
    actor_id: 'actor-a',
    host: 'codex',
    instance: 'inst-a',
    producer: 'agent_direct',
    created_at: '2026-12-23T09:00:00Z',
    updated_at: '2026-12-23T09:00:00Z',
    contributors: [],
    operation_id: 'op-p-7',
  }
  const lookup: PersonalRecordLookup = (ref, actorId) =>
    ref.id === 'PERS-7' && ref.rev === 1 && actorId === 'actor-a'
      ? { record: personalRecord }
      : undefined

  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })

  // Ordinary active shared experience record with identical topic & text
  const ordinary = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.rule',
      text: 'Always flush temp file before rename',
      basis: 'shared review #1',
      root_source_ids: ['s-1'],
    },
    'op-ord-1',
    { now: '2026-12-23T11:00:00Z' },
  )
  assert.ok('status' in ordinary.result)
  assert.equal(ordinary.result.status, 'recorded')
  state = ordinary.state

  // Personal excerpt promotion with SAME topic & text MUST NOT deduplicate against ordinary active record to bypass Inbox!
  const promoted1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.rule',
      text: 'Always flush temp file before rename',
      basis: 'Redacted lesson from prior incident',
      root_source_ids: ['ex-1'],
      excerpt_of: { id: 'PERS-7', rev: 1 },
    },
    'op-scope-1',
    { now: '2026-12-23T11:05:00Z', lookupPersonalRecord: lookup },
  )
  assert.ok('status' in promoted1.result)
  assert.equal(promoted1.result.status, 'pending')
  assert.deepEqual(promoted1.result.reasons, ['scope_upgrade'])
  const propId = promoted1.result.id
  assert.ok(propId)
  state = promoted1.state

  // Second identical scope_upgrade while pending DOES deduplicate against the pending scope_upgrade proposal
  const promoted2 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.rule',
      text: 'Always flush temp file before rename',
      basis: 'Additional redacted context',
      root_source_ids: ['ex-2'],
      excerpt_of: { id: 'PERS-7', rev: 1 },
    },
    'op-scope-2',
    { now: '2026-12-23T11:06:00Z', lookupPersonalRecord: lookup },
  )
  assert.ok('status' in promoted2.result)
  assert.equal(promoted2.result.status, 'duplicate')
  assert.equal(promoted2.result.id, propId)
  assert.equal(promoted2.result.candidate_rev, 2) // bumped because new root source/basis merged
  state = promoted2.state
  assert.equal(state.proposals.length, 1)

  // Reject that scope_upgrade proposal (using updated candidate_rev: 2)
  const rejected = applyReviewDecision(
    state,
    {
      proposal_id: propId,
      action: 'reject',
      expected_candidate_rev: 2,
      reviewer: 'owner',
      note: 'Already covered in shared docs',
    },
    '2026-12-23T11:10:00Z',
  )
  assert.equal(rejected.result.ok, true)
  assert.equal(rejected.result.outcome, 'rejected')
  state = rejected.state

  // Re-submitting the rejected scope_upgrade with a new operation_id MUST NOT re-enqueue it!
  const reEnqueue = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.rule',
      text: 'Always flush temp file before rename',
      basis: 'Restated redacted lesson',
      root_source_ids: ['ex-3'],
      excerpt_of: { id: 'PERS-7', rev: 1 },
    },
    'op-scope-3',
    { now: '2026-12-23T11:15:00Z', lookupPersonalRecord: lookup },
  )
  assert.ok('status' in reEnqueue.result)
  assert.equal(reEnqueue.result.status, 'duplicate')
  assert.equal(reEnqueue.result.id, propId)
  assert.equal(reEnqueue.state.proposals.filter((p) => p.status === 'pending').length, 0)
})

test('T03: A -> pending B (A still active) -> approve B (rev 2 supersedes rev 1) -> old replay & old approval fail -> withdraw B leaves empty (never resurrects A)', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  state = seedConfirmedRecordForTest(
    state,
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: '选择 A，兼容旧格式',
      basis: '需求单 req-01',
      root_source_ids: ['req-01'],
    },
    '2026-12-23T10:00:00Z',
  )

  const changeB: ChangeInput = {
    kind: 'decision',
    stage: 'planned',
    topic: 'import.default',
    text: '改用 B，旧格式要求已取消',
    basis: '需求单 req-17',
    root_source_ids: ['req-17'],
    replaces: { id: 'D1', rev: 1 },
  }

  // Submit B -> pending; A remains active
  const submitB = reducePropose(state, ACTOR_A, PROJECT_TARGET, changeB, 'op-t03-b', {
    now: '2026-12-23T10:10:00Z',
  })
  assert.ok('status' in submitB.result)
  assert.equal(submitB.result.status, 'pending')
  const propBId = submitB.result.id!
  state = submitB.state

  const activeBefore = state.records.filter(
    (r) => r.topic === 'import.default' && r.status === 'confirmed',
  )
  assert.equal(activeBefore.length, 1)
  assert.equal(activeBefore[0]?.rev, 1)
  assert.equal(activeBefore[0]?.text, '选择 A，兼容旧格式')

  // Also enqueue a competing proposal C referencing D1@1 to test stale approval later
  const submitC = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: '改用 C，过渡双格式',
      basis: '需求单 req-18',
      root_source_ids: ['req-18'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-t03-c',
    { now: '2026-12-23T10:12:00Z' },
  )
  assert.ok('status' in submitC.result)
  assert.equal(submitC.result.status, 'pending')
  const propCId = submitC.result.id!
  state = submitC.state

  // Approve B -> D1@2 confirmed, D1@1 superseded with rationale intact
  const approveB = applyReviewDecision(
    state,
    {
      proposal_id: propBId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
      note: 'Approved switch to B',
    },
    '2026-12-23T10:20:00Z',
  )
  assert.equal(approveB.result.ok, true)
  assert.equal(approveB.result.record_id, 'D1')
  assert.equal(approveB.result.record_rev, 2)
  state = approveB.state

  const activeAfterB = state.records.filter(
    (r) => r.topic === 'import.default' && r.status === 'confirmed',
  )
  assert.equal(activeAfterB.length, 1)
  assert.equal(activeAfterB[0]?.id, 'D1')
  assert.equal(activeAfterB[0]?.rev, 2)
  assert.equal(activeAfterB[0]?.text, '改用 B，旧格式要求已取消')

  const historicalA = state.records.find((r) => r.id === 'D1' && r.rev === 1)
  assert.equal(historicalA?.status, 'superseded')
  assert.equal(historicalA?.basis, '需求单 req-01')
  assert.deepEqual(historicalA?.superseded_by, { id: 'D1', rev: 2 })
  assert.ok(historicalA?.supersede_reason)

  // Replay old approval on B -> fails cleanly without mutating
  const replayApproveB = applyReviewDecision(
    state,
    {
      proposal_id: propBId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:21:00Z',
  )
  assert.equal(replayApproveB.mutated, false)
  assert.equal(replayApproveB.result.ok, false)
  assert.equal(replayApproveB.result.conflict_code, 'proposal_already_resolved')

  // Stale approval of competing proposal C (still expecting target rev 1) -> fails cleanly
  const staleApproveC = applyReviewDecision(
    state,
    {
      proposal_id: propCId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:22:00Z',
  )
  assert.equal(staleApproveC.mutated, false)
  assert.equal(staleApproveC.result.ok, false)
  assert.equal(staleApproveC.result.conflict_code, 'stale_target_rev')
  assert.equal(staleApproveC.result.current_rev, 2)

  // Replay old request targeting D1@1 under a new op_id -> conflict
  const lateOldRequest = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: '选择 A，兼容旧格式',
      basis: 'late replay req-01',
      root_source_ids: ['req-01'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-t03-late-1',
    { now: '2026-12-23T10:23:00Z' },
  )
  assert.equal(lateOldRequest.mutated, false)
  assert.ok('status' in lateOldRequest.result)
  assert.equal(lateOldRequest.result.status, 'conflict')
  assert.equal(lateOldRequest.result.conflict_code, 'revision_mismatch')
  assert.equal(lateOldRequest.result.expected_rev, 1)
  assert.equal(lateOldRequest.result.current_rev, 2)

  // Replay old material A without replaces -> conflict (formal_conclusion_exists)
  const lateOldUnversioned = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: '选择 A，兼容旧格式',
      basis: 'late replay req-01',
      root_source_ids: ['req-01'],
    },
    'op-t03-late-2',
    { now: '2026-12-23T10:24:00Z' },
  )
  assert.equal(lateOldUnversioned.mutated, false)
  assert.ok('status' in lateOldUnversioned.result)
  assert.equal(lateOldUnversioned.result.status, 'conflict')
  assert.equal(lateOldUnversioned.result.conflict_code, 'formal_conclusion_exists')

  // Propose withdrawal of B (D1@2) -> enters Inbox (decision_change + formal_revision)
  const withdrawProp = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Withdraw B pending new vendor specification',
      basis: 'req-25 withdrawal rationale',
      root_source_ids: ['req-25'],
      replaces: { id: 'D1', rev: 2 },
      action: 'withdraw',
    },
    'op-t03-withdraw',
    { now: '2026-12-23T10:30:00Z' },
  )
  assert.ok('status' in withdrawProp.result)
  assert.equal(withdrawProp.result.status, 'pending')
  assert.ok(withdrawProp.result.reasons.includes('formal_revision'))
  const withdrawPropId = withdrawProp.result.id!
  state = withdrawProp.state

  // Approve withdrawal -> D1@2 becomes withdrawn; active conclusion is EMPTY (A stays superseded, NEVER resurrected!)
  const approveWithdraw = applyReviewDecision(
    state,
    {
      proposal_id: withdrawPropId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 2,
      reviewer: 'owner',
      note: 'Confirmed withdrawal of B',
    },
    '2026-12-23T10:35:00Z',
  )
  assert.equal(approveWithdraw.result.ok, true)
  state = approveWithdraw.state

  const activeAfterWithdraw = state.records.filter(
    (r) => r.topic === 'import.default' && (r.status === 'confirmed' || r.status === 'normal'),
  )
  assert.equal(activeAfterWithdraw.length, 0)

  const rev1Final = state.records.find((r) => r.id === 'D1' && r.rev === 1)
  const rev2Final = state.records.find((r) => r.id === 'D1' && r.rev === 2)
  assert.equal(rev1Final?.status, 'superseded')
  assert.equal(rev2Final?.status, 'withdrawn')
})

test('T04: 3 normal + 1 decision + 1 preference replayed twice -> 3 normal + 2 pending; approve one, reject one; duplicate submit does not mutate', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })

  const batch: Array<{ opId: string; change: ChangeInput; expectedStatus: 'recorded' | 'pending' }> = [
    {
      opId: 't04-p1',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'mod.a',
        text: 'Completed module A scaffold',
        next_step: 'Add tests for A',
        basis: 'commit a1',
        root_source_ids: ['a1'],
      },
      expectedStatus: 'recorded',
    },
    {
      opId: 't04-p2',
      change: {
        kind: 'progress',
        stage: 'implemented',
        topic: 'mod.b',
        text: 'Completed module B parser',
        next_step: 'Wire module B to CLI',
        basis: 'commit b1',
        root_source_ids: ['b1'],
      },
      expectedStatus: 'recorded',
    },
    {
      opId: 't04-o1',
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'mod.test',
        conditions: { environment: 'test', build: '10' },
        text: 'Unit tests passed on build 10',
        basis: 'report T-10',
        root_source_ids: ['T-10'],
      },
      expectedStatus: 'recorded',
    },
    {
      opId: 't04-d1',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'storage.format',
        text: 'Use UTF-8 JSON per partition',
        basis: 'design note #4',
        root_source_ids: ['dn-4'],
      },
      expectedStatus: 'pending',
    },
    {
      opId: 't04-pref1',
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'review.style',
        text: 'Always list diffs before proposing changes',
        basis: 'owner preference #2',
        root_source_ids: ['pref-2'],
      },
      expectedStatus: 'pending',
    },
  ]

  const firstIds: string[] = []
  for (const item of batch) {
    const res = reducePropose(state, ACTOR_A, PROJECT_TARGET, item.change, item.opId, {
      now: '2026-12-23T12:00:00Z',
    })
    assert.ok('status' in res.result)
    assert.equal(res.result.status, item.expectedStatus)
    assert.ok(res.result.id)
    firstIds.push(res.result.id)
    state = res.state
  }

  // Replay exact same 5 operations a second time (same operation_id)
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i]!
    const replay = reducePropose(state, ACTOR_A, PROJECT_TARGET, item.change, item.opId, {
      now: '2026-12-23T12:01:00Z',
    })
    assert.equal(replay.mutated, false)
    assert.ok('status' in replay.result)
    assert.equal(replay.result.status, item.expectedStatus)
    assert.equal(replay.result.id, firstIds[i])
  }

  // Also replay with NEW operation_ids (equivalent content dedup)
  for (let i = 0; i < batch.length; i++) {
    const item = batch[i]!
    const dup = reducePropose(state, ACTOR_B, PROJECT_TARGET, item.change, `${item.opId}-retry`, {
      now: '2026-12-23T12:02:00Z',
    })
    assert.ok('status' in dup.result)
    assert.equal(dup.result.status, 'duplicate')
    assert.equal(dup.result.id, firstIds[i])
    state = dup.state
  }

  assert.equal(state.records.filter((r) => r.status === 'normal').length, 3)
  assert.equal(state.proposals.filter((p) => p.status === 'pending').length, 2)

  // Approve decision, reject preference
  const decisionPropId = firstIds[3]!
  const prefPropId = firstIds[4]!
  const decProp = state.proposals.find((p) => p.id === decisionPropId)!
  const prefProp = state.proposals.find((p) => p.id === prefPropId)!

  const approved = applyReviewDecision(
    state,
    {
      proposal_id: decisionPropId,
      action: 'approve',
      expected_candidate_rev: decProp.candidate_rev,
      reviewer: 'owner',
    },
    '2026-12-23T12:05:00Z',
  )
  assert.equal(approved.result.ok, true)
  state = approved.state

  const rejected = applyReviewDecision(
    state,
    {
      proposal_id: prefPropId,
      action: 'reject',
      expected_candidate_rev: prefProp.candidate_rev,
      reviewer: 'owner',
    },
    '2026-12-23T12:06:00Z',
  )
  assert.equal(rejected.result.ok, true)
  state = rejected.state

  const snapshotAfterReview = JSON.stringify(state)

  // Duplicate submit of approve / reject must NOT change state
  const dupApprove = applyReviewDecision(
    state,
    {
      proposal_id: decisionPropId,
      action: 'approve',
      expected_candidate_rev: decProp.candidate_rev,
      reviewer: 'owner',
    },
    '2026-12-23T12:07:00Z',
  )
  assert.equal(dupApprove.mutated, false)
  assert.equal(dupApprove.result.ok, false)
  assert.equal(JSON.stringify(dupApprove.state), snapshotAfterReview)

  const dupReject = applyReviewDecision(
    state,
    {
      proposal_id: prefPropId,
      action: 'reject',
      expected_candidate_rev: prefProp.candidate_rev,
      reviewer: 'owner',
    },
    '2026-12-23T12:08:00Z',
  )
  assert.equal(dupReject.mutated, false)
  assert.equal(dupReject.result.ok, false)
  assert.equal(JSON.stringify(dupReject.state), snapshotAfterReview)

  // Re-submitting the rejected preference does NOT re-enqueue it
  const restateRejected = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    batch[4]!.change,
    't04-pref1-restate',
    { now: '2026-12-23T12:09:00Z' },
  )
  assert.ok('status' in restateRejected.result)
  assert.equal(restateRejected.result.status, 'duplicate')
  assert.equal(restateRejected.state.proposals.filter((p) => p.status === 'pending').length, 0)
  assert.equal(restateRejected.state.records.filter((r) => r.status === 'confirmed').length, 1)
})

test('T07: 3 actors relay same root inference -> 1 root; distinct test observation -> 2 roots; hypothesis never promoted', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })

  const sharedHypothesis: ChangeInput = {
    kind: 'hypothesis',
    stage: 'general',
    topic: 'perf.latency',
    text: 'Spike may be caused by cold cache after restart',
    basis: 'inferred from actor-a note',
    root_source_ids: ['infer-root-1', 'infer-root-1'],
  }

  // Actor A records hypothesis
  const rA = reducePropose(state, ACTOR_A, PROJECT_TARGET, sharedHypothesis, 'op-t07-a', {
    now: '2026-12-23T13:00:00Z',
  })
  assert.ok('status' in rA.result)
  assert.equal(rA.result.status, 'recorded')
  const hypId = rA.result.id
  assert.ok(hypId)
  state = rA.state

  // Actor B relays identical hypothesis with same root source
  const rB = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    { ...sharedHypothesis, basis: 'relayed from actor-a' },
    'op-t07-b',
    { now: '2026-12-23T13:01:00Z' },
  )
  assert.ok('status' in rB.result)
  assert.equal(rB.result.status, 'duplicate')
  state = rB.state

  // Actor C relays identical hypothesis with same root source
  const rC = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    { ...sharedHypothesis, basis: 'relayed from actor-b' },
    'op-t07-c',
    { now: '2026-12-23T13:02:00Z' },
  )
  assert.ok('status' in rC.result)
  assert.equal(rC.result.status, 'duplicate')
  state = rC.state

  // Semantically distinct statement sharing the same root source is NOT merged solely by root ID
  const distinctSameRoot = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    {
      kind: 'hypothesis',
      stage: 'general',
      topic: 'perf.latency',
      text: 'Warmup preloader could mitigate startup spikes',
      basis: 'derived suggestion from infer-root-1',
      root_source_ids: ['infer-root-1'],
    },
    'op-t07-c2',
    { now: '2026-12-23T13:03:00Z' },
  )
  assert.ok('status' in distinctSameRoot.result)
  assert.equal(distinctSameRoot.result.status, 'recorded')
  state = distinctSameRoot.state

  const hypRecord = state.records.find((r) => r.id === hypId)
  assert.ok(hypRecord)
  assert.deepEqual(hypRecord.root_source_ids, ['infer-root-1'])
  assert.equal(hypRecord.contributors.length, 3)
  assert.equal(hypRecord.kind, 'hypothesis')
  assert.equal(hypRecord.status, 'normal')

  // Distinct root count across all hypotheses so far is strictly 1
  const rootsBeforeTest = new Set(state.records.flatMap((r) => r.root_source_ids))
  assert.equal(rootsBeforeTest.size, 1)

  // Separate real test observation adds a distinct record and distinct root source
  const realTest = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'observation',
      stage: 'tested',
      topic: 'perf.latency',
      conditions: { environment: 'test', build: '55' },
      text: 'Measured 480ms p95 latency on cold start in test build 55',
      basis: 'benchmark report BM-55',
      root_source_ids: ['BM-55'],
    },
    'op-t07-test',
    { now: '2026-12-23T13:10:00Z' },
  )
  assert.ok('status' in realTest.result)
  assert.equal(realTest.result.status, 'recorded')
  state = realTest.state

  const rootsAfterTest = new Set(state.records.flatMap((r) => r.root_source_ids))
  assert.equal(rootsAfterTest.size, 2)
  assert.deepEqual([...rootsAfterTest], ['infer-root-1', 'BM-55'])

  // No hypothesis was promoted to confirmed
  const confirmedHypotheses = state.records.filter(
    (r) => r.kind === 'hypothesis' && r.status === 'confirmed',
  )
  assert.equal(confirmedHypotheses.length, 0)
  assert.equal(state.proposals.length, 0)
})

test('applyBatchReview rejects mutually exclusive approvals, supports independent batch approvals, and defer mutates nothing', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  state = seedConfirmedRecordForTest(
    state,
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Option A',
      basis: 'req-01',
      root_source_ids: ['req-01'],
    },
    '2026-12-23T10:00:00Z',
  )

  // Two mutually exclusive proposals targeting D1@1
  const pB = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Option B',
      basis: 'req-02',
      root_source_ids: ['req-02'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-b-1',
    { now: '2026-12-23T10:01:00Z' },
  )
  state = pB.state
  assert.ok('status' in pB.result && pB.result.id)

  const pC = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Option C',
      basis: 'req-03',
      root_source_ids: ['req-03'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-b-2',
    { now: '2026-12-23T10:02:00Z' },
  )
  state = pC.state
  assert.ok('status' in pC.result && pC.result.id)

  // Two mutually exclusive NEW proposals on the same conclusion key (no replaces)
  const pNew1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'preference',
      stage: 'general',
      topic: 'format.indent',
      text: 'Use 2 spaces',
      basis: 'pref-a',
      root_source_ids: ['pref-a'],
    },
    'op-b-3',
    { now: '2026-12-23T10:03:00Z' },
  )
  state = pNew1.state
  assert.ok('status' in pNew1.result && pNew1.result.id)

  const pNew2 = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'preference',
      stage: 'general',
      topic: 'format.indent',
      text: 'Use 4 spaces',
      basis: 'pref-b',
      root_source_ids: ['pref-b'],
    },
    'op-b-4',
    { now: '2026-12-23T10:04:00Z' },
  )
  state = pNew2.state
  assert.ok('status' in pNew2.result && pNew2.result.id)

  // Defer mutates nothing
  const snapshotBeforeDefer = JSON.stringify(state)
  const deferred = applyReviewDecision(
    state,
    {
      proposal_id: pB.result.id,
      action: 'defer',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:05:00Z',
  )
  assert.equal(deferred.mutated, false)
  assert.equal(deferred.result.ok, true)
  assert.equal(deferred.result.outcome, 'deferred')
  assert.equal(JSON.stringify(deferred.state), snapshotBeforeDefer)

  // Batch approving two proposals targeting same target_record_id MUST fail without mutating
  const conflictTargetBatch = applyBatchReview(
    state,
    [
      {
        proposal_id: pB.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: 1,
        reviewer: 'owner',
      },
      {
        proposal_id: pC.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: 1,
        reviewer: 'owner',
      },
    ],
    '2026-12-23T10:06:00Z',
  )
  assert.equal(conflictTargetBatch.mutated, false)
  assert.equal(conflictTargetBatch.result.ok, false)
  assert.equal(conflictTargetBatch.result.conflict_code, 'mutually_exclusive_batch')

  // Batch approving two new proposals on same conclusion_key MUST fail without mutating
  const conflictKeyBatch = applyBatchReview(
    state,
    [
      {
        proposal_id: pNew1.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        reviewer: 'owner',
      },
      {
        proposal_id: pNew2.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        reviewer: 'owner',
      },
    ],
    '2026-12-23T10:07:00Z',
  )
  assert.equal(conflictKeyBatch.mutated, false)
  assert.equal(conflictKeyBatch.result.ok, false)
  assert.equal(conflictKeyBatch.result.conflict_code, 'mutually_exclusive_batch')

  // Batch approving non-conflicting proposals (one on import.default + one on format.indent) + rejecting competing ones succeeds!
  const validBatch = applyBatchReview(
    state,
    [
      {
        proposal_id: pB.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: 1,
        reviewer: 'owner',
      },
      {
        proposal_id: pNew1.result.id,
        action: 'approve',
        expected_candidate_rev: 1,
        reviewer: 'owner',
      },
      {
        proposal_id: pC.result.id,
        action: 'reject',
        expected_candidate_rev: 1,
        reviewer: 'owner',
      },
      {
        proposal_id: pNew2.result.id,
        action: 'defer',
        expected_candidate_rev: 1,
        reviewer: 'owner',
      },
    ],
    '2026-12-23T10:08:00Z',
  )
  assert.equal(validBatch.mutated, true)
  assert.equal(validBatch.result.ok, true)
  assert.deepEqual(
    validBatch.result.results.map((r) => r.outcome),
    ['approved', 'approved', 'rejected', 'deferred'],
  )
  state = validBatch.state

  // Trying to later approve deferred pNew2 now fails with stale_target_rev because pNew1 already claimed format.indent!
  const lateNew2 = applyReviewDecision(
    state,
    {
      proposal_id: pNew2.result.id,
      action: 'approve',
      expected_candidate_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:09:00Z',
  )
  assert.equal(lateNew2.mutated, false)
  assert.equal(lateNew2.result.ok, false)
  assert.equal(lateNew2.result.conflict_code, 'stale_target_rev')
})

test('independent contradicting observation coexists without replacing confirmed conclusion, stale candidate_rev fails cleanly, and low-risk withdrawal enforces authorship', () => {
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  state = seedConfirmedRecordForTest(
    state,
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Choose A',
      basis: 'req-01',
      root_source_ids: ['req-01'],
    },
    '2026-12-23T10:00:00Z',
  )

  // Independent contradicting observation on SAME topic does NOT overwrite D1@1
  const contraObs = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'observation',
      stage: 'tested',
      topic: 'import.default',
      conditions: { environment: 'test', build: '99' },
      text: 'Format A failed regression case #99',
      basis: 'report R-99',
      root_source_ids: ['R-99'],
    },
    'op-contra-1',
    { now: '2026-12-23T10:05:00Z' },
  )
  assert.ok('status' in contraObs.result)
  assert.equal(contraObs.result.status, 'recorded')
  const obsId = contraObs.result.id!
  state = contraObs.state
  assert.equal(state.records.find((r) => r.id === 'D1' && r.rev === 1)?.status, 'confirmed')

  // Non-author cannot withdraw Actor B's low-risk observation
  const badWithdraw = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'observation',
      stage: 'tested',
      topic: 'import.default',
      conditions: { environment: 'test', build: '99' },
      text: 'Withdraw observation',
      basis: 'retracted',
      root_source_ids: ['R-99'],
      replaces: { id: obsId, rev: 1 },
      action: 'withdraw',
    },
    'op-withdraw-unauth',
    { now: '2026-12-23T10:06:00Z' },
  )
  assert.ok('status' in badWithdraw.result)
  assert.equal(badWithdraw.result.status, 'conflict')
  assert.equal(badWithdraw.result.conflict_code, 'not_author')

  // Missing replaces on withdraw -> needs_input
  const missingReplacesWithdraw = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'observation',
      stage: 'tested',
      topic: 'import.default',
      conditions: { environment: 'test', build: '99' },
      text: 'Withdraw observation',
      basis: 'retracted',
      root_source_ids: ['R-99'],
      action: 'withdraw',
    },
    'op-withdraw-noref',
    { now: '2026-12-23T10:07:00Z' },
  )
  assert.ok('status' in missingReplacesWithdraw.result)
  assert.equal(missingReplacesWithdraw.result.status, 'needs_input')

  // Author can withdraw own low-risk observation directly
  const goodWithdraw = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'observation',
      stage: 'tested',
      topic: 'import.default',
      conditions: { environment: 'test', build: '99' },
      text: 'Test machine misconfigured',
      basis: 'retraction note #99',
      root_source_ids: ['R-99-fix'],
      replaces: { id: obsId, rev: 1 },
      action: 'withdraw',
    },
    'op-withdraw-ok',
    { now: '2026-12-23T10:08:00Z' },
  )
  assert.ok('status' in goodWithdraw.result)
  assert.equal(goodWithdraw.result.status, 'recorded')
  state = goodWithdraw.state
  assert.equal(state.records.find((r) => r.id === obsId && r.rev === 1)?.status, 'withdrawn')

  // Stale candidate_rev on review: proposal receives new independent source -> candidate_rev bumps to 2
  const p1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Switch to B',
      basis: 'req-17',
      root_source_ids: ['req-17'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-cand-1',
    { now: '2026-12-23T10:10:00Z' },
  )
  assert.ok('status' in p1.result)
  const p1Id = p1.result.id!
  state = p1.state

  const p1Merged = reducePropose(
    state,
    ACTOR_C,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Switch to B',
      basis: 'req-18 corroboration',
      root_source_ids: ['req-18'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-cand-2',
    { now: '2026-12-23T10:11:00Z' },
  )
  assert.ok('status' in p1Merged.result)
  assert.equal(p1Merged.result.status, 'duplicate')
  assert.equal(p1Merged.result.candidate_rev, 2)
  state = p1Merged.state

  // Old review page still submitting expected_candidate_rev=1 fails with stale_candidate_rev
  const staleCand = applyReviewDecision(
    state,
    {
      proposal_id: p1Id,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:12:00Z',
  )
  assert.equal(staleCand.mutated, false)
  assert.equal(staleCand.result.ok, false)
  assert.equal(staleCand.result.conflict_code, 'stale_candidate_rev')
  assert.equal(staleCand.result.current_rev, 2)

  // Refreshed review page with expected_candidate_rev=2 succeeds
  const freshCand = applyReviewDecision(
    state,
    {
      proposal_id: p1Id,
      action: 'approve',
      expected_candidate_rev: 2,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T10:13:00Z',
  )
  assert.equal(freshCand.mutated, true)
  assert.equal(freshCand.result.ok, true)
  state = freshCand.state

  // Step 2 beats Step 3: exact replay of op-cand-1 STILL returns original pending receipt without mutating D1@2
  const replayOpCand1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Switch to B',
      basis: 'req-17',
      root_source_ids: ['req-17'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-cand-1',
    { now: '2026-12-23T10:14:00Z' },
  )
  assert.equal(replayOpCand1.mutated, false)
  assert.ok('status' in replayOpCand1.result)
  assert.equal(replayOpCand1.result.status, 'pending')
  assert.equal(replayOpCand1.result.id, p1Id)
  assert.equal(state.records.find((r) => r.id === 'D1' && r.rev === 2)?.status, 'confirmed')
})

test('non-formal scope_upgrade proposals on same topic can be batch-approved and subsequently revised without false conclusion_key collisions', () => {
  const personalA: RecordEntry = {
    id: 'PERS-10',
    rev: 1,
    space: 'personal',
    owner_actor_id: 'actor-a',
    kind: 'episode',
    stage: 'general',
    status: 'normal',
    topic: 'cache.lessons',
    conditions: {},
    text: 'Lesson 1 private',
    basis: 'private #10',
    supporting_bases: [],
    root_source_ids: ['p-10'],
    actor_id: 'actor-a',
    host: 'codex',
    instance: 'inst-a',
    producer: 'agent_direct',
    created_at: '2026-12-23T09:00:00Z',
    updated_at: '2026-12-23T09:00:00Z',
    contributors: [],
    operation_id: 'op-p-10',
  }
  const personalB: RecordEntry = {
    ...personalA,
    id: 'PERS-11',
    text: 'Lesson 2 private',
    basis: 'private #11',
    root_source_ids: ['p-11'],
    operation_id: 'op-p-11',
  }
  const lookup: PersonalRecordLookup = (ref, actorId) => {
    if (actorId !== 'actor-a' || ref.rev !== 1) return undefined
    if (ref.id === 'PERS-10') return { record: personalA }
    if (ref.id === 'PERS-11') return { record: personalB }
    return undefined
  }

  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })

  const p1 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.lessons',
      text: 'Always fsync temp files before rename',
      basis: 'Redacted engineering lesson #1',
      root_source_ids: ['ex-lesson-1'],
      excerpt_of: { id: 'PERS-10', rev: 1 },
    },
    'op-nf-1',
    { now: '2026-12-23T14:00:00Z', lookupPersonalRecord: lookup },
  )
  assert.ok('status' in p1.result)
  assert.equal(p1.result.status, 'pending')
  const prop1Id = p1.result.id!
  state = p1.state

  const p2 = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.lessons',
      text: 'Avoid guessing project IDs by folder basename',
      basis: 'Redacted engineering lesson #2',
      root_source_ids: ['ex-lesson-2'],
      excerpt_of: { id: 'PERS-11', rev: 1 },
    },
    'op-nf-2',
    { now: '2026-12-23T14:01:00Z', lookupPersonalRecord: lookup },
  )
  assert.ok('status' in p2.result)
  assert.equal(p2.result.status, 'pending')
  const prop2Id = p2.result.id!
  state = p2.state

  // Neither non-formal proposal carries a formal conclusion_key
  assert.equal(state.proposals.find((p) => p.id === prop1Id)?.conclusion_key, undefined)
  assert.equal(state.proposals.find((p) => p.id === prop2Id)?.conclusion_key, undefined)

  // Batch approving BOTH non-formal scope_upgrade proposals on the same topic succeeds
  const batchRes = applyBatchReview(
    state,
    [
      { proposal_id: prop1Id, action: 'approve', expected_candidate_rev: 1, reviewer: 'owner' },
      { proposal_id: prop2Id, action: 'approve', expected_candidate_rev: 1, reviewer: 'owner' },
    ],
    '2026-12-23T14:05:00Z',
  )
  assert.equal(batchRes.mutated, true)
  assert.equal(batchRes.result.ok, true)
  assert.deepEqual(
    batchRes.result.results.map((r) => r.outcome),
    ['approved', 'approved'],
  )
  const rec1Id = batchRes.result.results[0]!.record_id!
  const rec2Id = batchRes.result.results[1]!.record_id!
  assert.notEqual(rec1Id, rec2Id)
  state = batchRes.state

  // Revising rec1@1 succeeds cleanly without falsely colliding against rec2@1
  const revProp = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.lessons',
      text: 'Always fsync and re-read temp files before rename',
      basis: 'Clarified atomic write rule',
      root_source_ids: ['ex-lesson-1b'],
      replaces: { id: rec1Id, rev: 1 },
    },
    'op-nf-rev1',
    { now: '2026-12-23T14:10:00Z' },
  )
  assert.ok('status' in revProp.result)
  assert.equal(revProp.result.status, 'pending')
  assert.deepEqual(revProp.result.reasons, ['formal_revision'])
  const revPropId = revProp.result.id!
  state = revProp.state

  const revApproved = applyReviewDecision(
    state,
    {
      proposal_id: revPropId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-23T14:12:00Z',
  )
  assert.equal(revApproved.mutated, true)
  assert.equal(revApproved.result.ok, true)
  assert.equal(revApproved.result.record_id, rec1Id)
  assert.equal(revApproved.result.record_rev, 2)
  state = revApproved.state

  // Competing revisions targeting the SAME non-formal record (rec1@2) STILL cannot be batch-approved together
  const compA = reducePropose(
    state,
    ACTOR_A,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.lessons',
      text: 'Variant A on rec1',
      basis: 'variant A',
      root_source_ids: ['var-a'],
      replaces: { id: rec1Id, rev: 2 },
    },
    'op-nf-comp-a',
    { now: '2026-12-23T14:15:00Z' },
  )
  assert.ok('status' in compA.result)
  const compAId = compA.result.id!
  state = compA.state

  const compB = reducePropose(
    state,
    ACTOR_B,
    PROJECT_TARGET,
    {
      kind: 'experience',
      stage: 'general',
      topic: 'cache.lessons',
      text: 'Variant B on rec1',
      basis: 'variant B',
      root_source_ids: ['var-b'],
      replaces: { id: rec1Id, rev: 2 },
    },
    'op-nf-comp-b',
    { now: '2026-12-23T14:16:00Z' },
  )
  assert.ok('status' in compB.result)
  const compBId = compB.result.id!
  state = compB.state

  const badBatch = applyBatchReview(
    state,
    [
      {
        proposal_id: compAId,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: 2,
        reviewer: 'owner',
      },
      {
        proposal_id: compBId,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: 2,
        reviewer: 'owner',
      },
    ],
    '2026-12-23T14:17:00Z',
  )
  assert.equal(badBatch.mutated, false)
  assert.equal(badBatch.result.ok, false)
  assert.equal(badBatch.result.conflict_code, 'mutually_exclusive_batch')
})

test('Wave 2.1: scoped review_url uniqueness, non-persisted receipt URL, and dynamic replay hydration', () => {
  const base1 = 'http://127.0.0.1:41001/'
  const base2 = 'http://127.0.0.1:42002'

  assert.equal(
    buildProposalReviewUrl(base1, { space: 'project', project_id: 'demo-a' }, 'P1'),
    'http://127.0.0.1:41001/?space=project&project_id=demo-a&proposal=P1',
  )
  assert.equal(
    buildProposalReviewUrl(base1, { space: 'project', project_id: 'demo-b' }, 'P1'),
    'http://127.0.0.1:41001/?space=project&project_id=demo-b&proposal=P1',
  )
  assert.equal(
    buildProposalReviewUrl(base1, { space: 'global' }, 'P1'),
    'http://127.0.0.1:41001/?space=global&proposal=P1',
  )
  assert.equal(
    buildProposalReviewUrl(base1, { space: 'personal', owner_actor_id: 'actor-a' }, 'P1'),
    'http://127.0.0.1:41001/?space=personal&actor_id=actor-a&proposal=P1',
  )
  assert.equal(buildProposalReviewUrl(undefined, { space: 'global' }, 'P1'), undefined)
  assert.equal(buildProposalReviewUrl('   ', { space: 'global' }, 'P1'), undefined)

  const change: ChangeInput = {
    kind: 'decision',
    stage: 'planned',
    topic: 'scope.link',
    text: 'Adopt scoped review links',
    basis: 'spec req-21',
    root_source_ids: ['req-21'],
  }

  // Two distinct projects both create P1 -> distinct scoped review_url values
  const stateA0 = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  const stateB0 = createEmptyPartitionState({ space: 'project', project_id: 'demo-b' })
  const resA = reducePropose(stateA0, ACTOR_A, { space: 'project', project_id: 'demo-a' }, change, 'op-scope-a', {
    now: '2026-12-23T15:00:00Z',
    reviewBaseUrl: base1,
  })
  const resB = reducePropose(
    stateB0,
    { ...ACTOR_A, bound_project_id: 'demo-b' },
    { space: 'project', project_id: 'demo-b' },
    change,
    'op-scope-b',
    { now: '2026-12-23T15:00:00Z', reviewBaseUrl: base1 },
  )
  assert.ok('status' in resA.result && resA.result.status === 'pending')
  assert.ok('status' in resB.result && resB.result.status === 'pending')
  assert.equal(resA.result.id, 'P1')
  assert.equal(resB.result.id, 'P1')
  assert.notEqual(resA.result.review_url, resB.result.review_url)
  assert.equal(
    resA.result.review_url,
    'http://127.0.0.1:41001/?space=project&project_id=demo-a&proposal=P1',
  )
  assert.equal(
    resB.result.review_url,
    'http://127.0.0.1:41001/?space=project&project_id=demo-b&proposal=P1',
  )

  // Persisted OperationReceipt.result NEVER stores ephemeral review_url
  const storedReceiptA = Object.values(resA.state.operations)[0]!
  assert.equal('review_url' in storedReceiptA.result, false)

  // Step 2 replay with a NEW live reviewBaseUrl hydrates live origin & scoped params
  const replayNewPort = reducePropose(
    resA.state,
    ACTOR_A,
    { space: 'project', project_id: 'demo-a' },
    change,
    'op-scope-a',
    { now: '2026-12-23T15:01:00Z', reviewBaseUrl: base2 },
  )
  assert.equal(replayNewPort.mutated, false)
  assert.ok('status' in replayNewPort.result && replayNewPort.result.status === 'pending')
  assert.equal(replayNewPort.result.id, 'P1')
  assert.equal(
    replayNewPort.result.review_url,
    'http://127.0.0.1:42002/?space=project&project_id=demo-a&proposal=P1',
  )

  // Step 2 replay without reviewBaseUrl omits review_url (portable)
  const replayNoBase = reducePropose(
    resA.state,
    ACTOR_A,
    { space: 'project', project_id: 'demo-a' },
    change,
    'op-scope-a',
    { now: '2026-12-23T15:02:00Z' },
  )
  assert.equal(replayNoBase.mutated, false)
  assert.ok('status' in replayNoBase.result)
  assert.equal(replayNoBase.result.review_url, undefined)

  // Duplicate against pending proposal hydrates scoped review_url and does NOT persist it
  const dupPending = reducePropose(
    resA.state,
    ACTOR_B,
    { space: 'project', project_id: 'demo-a' },
    { ...change, basis: 'corroboration req-22', root_source_ids: ['req-22'] },
    'op-scope-a-dup',
    { now: '2026-12-23T15:03:00Z', reviewBaseUrl: base1 },
  )
  assert.ok('status' in dupPending.result && dupPending.result.status === 'duplicate')
  assert.equal(
    dupPending.result.review_url,
    'http://127.0.0.1:41001/?space=project&project_id=demo-a&proposal=P1',
  )
  const dupReceipt = Object.values(dupPending.state.operations).find(
    (op) => op.operation_id === 'op-scope-a-dup',
  )!
  assert.equal('review_url' in dupReceipt.result, false)

  // Replaying duplicate-to-proposal receipt with new reviewBaseUrl hydrates live origin
  const replayDupNewPort = reducePropose(
    dupPending.state,
    ACTOR_B,
    { space: 'project', project_id: 'demo-a' },
    { ...change, basis: 'corroboration req-22', root_source_ids: ['req-22'] },
    'op-scope-a-dup',
    { now: '2026-12-23T15:04:00Z', reviewBaseUrl: base2 },
  )
  assert.equal(replayDupNewPort.mutated, false)
  assert.ok('status' in replayDupNewPort.result && replayDupNewPort.result.status === 'duplicate')
  assert.equal(
    replayDupNewPort.result.review_url,
    'http://127.0.0.1:42002/?space=project&project_id=demo-a&proposal=P1',
  )

  // Legacy receipt containing stale review_url is stripped & replaced on replay
  const opKey = Object.keys(resA.state.operations)[0]!
  const legacyState = {
    ...resA.state,
    operations: {
      [opKey]: {
        ...resA.state.operations[opKey]!,
        result: {
          ...resA.state.operations[opKey]!.result,
          review_url: 'http://127.0.0.1:19999/?proposal=P1',
        },
      },
    },
  }
  const replayLegacy = reducePropose(
    legacyState,
    ACTOR_A,
    { space: 'project', project_id: 'demo-a' },
    change,
    'op-scope-a',
    { now: '2026-12-23T15:05:00Z', reviewBaseUrl: base2 },
  )
  assert.ok('status' in replayLegacy.result)
  assert.equal(
    replayLegacy.result.review_url,
    'http://127.0.0.1:42002/?space=project&project_id=demo-a&proposal=P1',
  )
  const replayLegacyNoBase = reducePropose(
    legacyState,
    ACTOR_A,
    { space: 'project', project_id: 'demo-a' },
    change,
    'op-scope-a',
    { now: '2026-12-23T15:06:00Z' },
  )
  assert.ok('status' in replayLegacyNoBase.result)
  assert.equal(replayLegacyNoBase.result.review_url, undefined)

  // Global proposal produces ?space=global&proposal=P1
  const globalRes = reducePropose(
    createEmptyPartitionState({ space: 'global' }),
    ACTOR_A,
    { space: 'global' },
    {
      kind: 'preference',
      stage: 'general',
      topic: 'global.style',
      text: 'Prefer concise diffs',
      basis: 'owner preference',
      root_source_ids: ['pref-g1'],
    },
    'op-global-1',
    { now: '2026-12-23T15:07:00Z', reviewBaseUrl: base2 },
  )
  assert.ok('status' in globalRes.result && globalRes.result.status === 'pending')
  assert.equal(
    globalRes.result.review_url,
    'http://127.0.0.1:42002/?space=global&proposal=P1',
  )
})

test('W01-W06 & all 20 frozen D2 state vectors (create, same-key, at-deadline, expired-edit, stale, identity, basis-changed, resume-expired, resume-ended, close, same-operation, moved, recheck, same-words, denied-key, review-failed, block-again, resume-active, withdrawn, conflicting-op)', async () => {
  const verifiedVectors = new Set<string>()
  const PROJ: Target = { space: 'project', project_id: 'demo-a' }

  const MAIN_A: BindingContext = {
    ...ACTOR_A,
    session_role: 'main',
    main_session_verified: true,
  }
  const MAIN_B: BindingContext = {
    ...ACTOR_B,
    session_role: 'main',
    main_session_verified: true,
  }
  const MAIN_C: BindingContext = {
    actor_id: 'actor-c',
    host: 'dsh',
    instance: 'inst-c',
    producer: 'agent_direct',
    bound_project_id: 'demo-a',
    session_role: 'main',
    main_session_verified: true,
  }
  const UNVERIFIED_CHILD_A: BindingContext = {
    ...ACTOR_A,
    session_role: 'subagent',
    main_session_verified: false,
  }

  // 1. Vector `create`: no chain -> main, project, explicit {}, based_on:[] -> R1@1 current, partition_rev +1, inbox +0
  let s0 = createEmptyPartitionState({ space: 'project', project_id: 'demo-a' })
  const vCreate = reducePropose(
    s0,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Trial plan alpha',
      next_step: 'Run smoke verification',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'Open initial trial',
      valid_until: '2026-12-30T00:00:00Z',
    },
    'wp-create-1',
    { now: '2026-12-25T10:00:00Z' },
  )
  assert.equal(vCreate.mutated, true)
  assert.equal(vCreate.state.partition_rev - s0.partition_rev, 1)
  assert.equal(vCreate.state.proposals.length - s0.proposals.length, 0)
  assert.ok('status' in vCreate.result && vCreate.result.status === 'recorded')
  assert.equal(vCreate.result.id, 'R1')
  assert.equal(vCreate.result.rev, 1)
  assert.equal(
    deriveWorkingPlanState(vCreate.state.records[0]!, vCreate.state.records, '2026-12-25T10:00:00Z')
      .plan_state,
    'current',
  )
  verifiedVectors.add('create')

  // 2. Vector `conflicting-op`: same operation_id with different text -> operation_payload_mismatch, delta 0
  const vConflictOp = reducePropose(
    vCreate.state,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Tampered payload under wp-create-1',
      next_step: 'Run smoke verification',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'Open initial trial',
      valid_until: '2026-12-30T00:00:00Z',
    },
    'wp-create-1',
    { now: '2026-12-25T10:01:00Z' },
  )
  assert.equal(vConflictOp.mutated, false)
  assert.equal(vConflictOp.state.partition_rev, vCreate.state.partition_rev)
  assert.ok(
    'status' in vConflictOp.result &&
      vConflictOp.result.status === 'conflict' &&
      vConflictOp.result.conflict_code === 'operation_payload_mismatch',
  )
  verifiedVectors.add('conflicting-op')

  // 3. Vector `resume-active`: current plan rejects action='resume' with needs_input
  const vResumeActive = reducePropose(
    vCreate.state,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Attempt resume while active',
      next_step: 'Next',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'bad resume',
      action: 'resume',
      replaces: { id: 'R1', rev: 1 },
    },
    'wp-resume-active',
    { now: '2026-12-25T11:00:00Z' },
  )
  assert.equal(vResumeActive.mutated, false)
  assert.equal(vResumeActive.state.partition_rev, vCreate.state.partition_rev)
  assert.ok('status' in vResumeActive.result && vResumeActive.result.status === 'needs_input')
  verifiedVectors.add('resume-active')

  // 4. Vector `denied-key`: write working_plan with blocked:true -> needs_input
  const vDeniedKey = reducePropose(
    vCreate.state,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial2',
      conditions: { blocked: true },
      text: 'Illegal blocked key',
      next_step: 'Next',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'illegal key',
    },
    'wp-denied-key',
    { now: '2026-12-25T11:00:00Z' },
  )
  assert.equal(vDeniedKey.mutated, false)
  assert.ok('status' in vDeniedKey.result && vDeniedKey.result.status === 'needs_input')
  assert.equal(vDeniedKey.result.field_path, 'change.conditions.blocked')
  verifiedVectors.add('denied-key')

  // 5. Vector `identity`: unverified child session inheriting actor_id tries edit replaces R1@1 -> unavailable
  const vIdentity = reducePropose(
    vCreate.state,
    UNVERIFIED_CHILD_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Child edit attempt',
      next_step: 'Next',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'child attempt',
      replaces: { id: 'R1', rev: 1 },
    },
    'wp-child-edit',
    { now: '2026-12-25T11:00:00Z' },
  )
  assert.equal(vIdentity.mutated, false)
  assert.equal(vIdentity.state.partition_rev, vCreate.state.partition_rev)
  assert.ok('error' in vIdentity.result && vIdentity.result.error === 'unavailable')
  verifiedVectors.add('identity')

  // 6. Vector `at-deadline`: valid_until === readNow -> derived plan_state is 'expired' (no disk mutation)
  const beforeDeadline = deriveWorkingPlanState(
    vCreate.state.records[0]!,
    vCreate.state.records,
    '2026-12-29T23:59:59.999Z',
  )
  assert.equal(beforeDeadline.plan_state, 'current')
  const atDeadline = deriveWorkingPlanState(
    vCreate.state.records[0]!,
    vCreate.state.records,
    '2026-12-30T00:00:00Z',
  )
  assert.equal(atDeadline.plan_state, 'expired')
  verifiedVectors.add('at-deadline')

  // 7. Vector `same-operation`: retry original wp-create-1 AFTER expiry -> returns original receipt, remains expired, delta 0
  const vSameOp = reducePropose(
    vCreate.state,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Trial plan alpha',
      next_step: 'Run smoke verification',
      basis: 'Spec W-1',
      root_source_ids: ['W-1'],
      based_on: [],
      change_reason: 'Open initial trial',
      valid_until: '2026-12-30T00:00:00Z',
    },
    'wp-create-1',
    { now: '2026-12-31T00:00:00Z' },
  )
  assert.equal(vSameOp.mutated, false)
  assert.equal(vSameOp.state.partition_rev, vCreate.state.partition_rev)
  assert.deepEqual(vSameOp.result, { status: 'recorded', id: 'R1', rev: 1, reasons: [] })
  assert.equal(
    deriveWorkingPlanState(vSameOp.state.records[0]!, vSameOp.state.records, '2026-12-31T00:00:00Z')
      .plan_state,
    'expired',
  )
  verifiedVectors.add('same-operation')

  // 8. Vector `expired-edit`: ordinary edit without action='resume' on expired R1@1 -> needs_input
  const vExpiredEdit = reducePropose(
    vCreate.state,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.trial',
      conditions: {},
      text: 'Implicitly extend expired plan',
      next_step: 'Continue',
      basis: 'Spec W-2',
      root_source_ids: ['W-2'],
      based_on: [],
      change_reason: 'Attempt ordinary edit after deadline',
      replaces: { id: 'R1', rev: 1 },
      valid_until: '2027-01-15T00:00:00Z',
    },
    'wp-expired-edit',
    { now: '2026-12-31T00:00:00Z' },
  )
  assert.equal(vExpiredEdit.mutated, false)
  assert.ok('status' in vExpiredEdit.result && vExpiredEdit.result.status === 'needs_input')
  assert.equal(vExpiredEdit.result.field_path, 'change.action')
  verifiedVectors.add('expired-edit')

  // Seed confirmed D1@1 and D1@2 chain so we can verify based_on transitions
  let sPlan = seedConfirmedRecordForTest(
    createEmptyPartitionState({ space: 'project', project_id: 'demo-a' }),
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Use format A',
      basis: 'S-1',
      root_source_ids: ['S-1'],
    },
    '2026-12-25T09:00:00Z',
  )
  // Create R7@1 referencing D1@1 with build 42 and valid_until
  const r7Create = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Trial B under D1@1',
      next_step: 'Benchmark build 42',
      basis: 'W-1',
      root_source_ids: ['W-1'],
      based_on: [{ id: 'D1', rev: 1 }],
      change_reason: 'Initial trial under D1@1',
      valid_until: '2026-12-26T00:00:00Z',
    },
    'op-r7-1',
    { now: '2026-12-25T10:00:00Z' },
  )
  assert.ok('status' in r7Create.result && r7Create.result.status === 'recorded')
  const r7Id = r7Create.result.id!
  sPlan = r7Create.state

  // 9. Vector `moved`: edit replaces R7@1 changing build 42 -> build 43 -> needs_input (immutable key)
  const vMoved = reducePropose(
    sPlan,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '43' },
      text: 'Trial B on build 43',
      next_step: 'Benchmark build 43',
      basis: 'W-1',
      root_source_ids: ['W-1'],
      based_on: [{ id: 'D1', rev: 1 }],
      change_reason: 'Try changing key via replaces',
      replaces: { id: r7Id, rev: 1 },
    },
    'op-r7-moved',
    { now: '2026-12-25T10:05:00Z' },
  )
  assert.equal(vMoved.mutated, false)
  assert.ok('status' in vMoved.result && vMoved.result.status === 'needs_input')
  assert.equal(vMoved.result.field_path, 'change.conditions')
  verifiedVectors.add('moved')

  // 10. Vector `same-words`: different authorized actor (MAIN_B), exact same words, new reason & operation, replaces R7@1 -> rev 2 new author!
  const vSameWords = reducePropose(
    sPlan,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Trial B under D1@1',
      next_step: 'Benchmark build 42',
      basis: 'W-1',
      root_source_ids: ['W-1'],
      based_on: [{ id: 'D1', rev: 1 }],
      change_reason: 'Actor B takes over maintenance and re-verifies',
      replaces: { id: r7Id, rev: 1 },
      valid_until: '2026-12-26T00:00:00Z',
    },
    'op-r7-same-words',
    { now: '2026-12-25T10:10:00Z' },
  )
  assert.equal(vSameWords.mutated, true)
  assert.equal(vSameWords.state.partition_rev - sPlan.partition_rev, 1)
  assert.equal(vSameWords.state.proposals.length, 0)
  assert.ok('status' in vSameWords.result && vSameWords.result.status === 'recorded')
  assert.equal(vSameWords.result.id, r7Id)
  assert.equal(vSameWords.result.rev, 2)
  const r7Rev2 = vSameWords.state.records.find((r) => r.id === r7Id && r.rev === 2)!
  assert.equal(r7Rev2.actor_id, 'actor-b')
  assert.equal(
    deriveWorkingPlanState(r7Rev2, vSameWords.state.records, '2026-12-25T10:15:00Z')
      .current_maintainer,
    'actor-b',
  )
  sPlan = vSameWords.state
  verifiedVectors.add('same-words')

  // 11. Vector `stale`: edit replaces stale R7@1 when R7@2 is current -> revision_mismatch, delta 0
  const vStale = reducePropose(
    sPlan,
    MAIN_C,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Stale edit on rev 1',
      next_step: 'Next',
      basis: 'W-3',
      root_source_ids: ['W-3'],
      based_on: [{ id: 'D1', rev: 1 }],
      change_reason: 'Concurrent stale edit',
      replaces: { id: r7Id, rev: 1 },
    },
    'op-r7-stale',
    { now: '2026-12-25T10:20:00Z' },
  )
  assert.equal(vStale.mutated, false)
  assert.equal(vStale.state.partition_rev, sPlan.partition_rev)
  assert.ok(
    'status' in vStale.result &&
      vStale.result.status === 'conflict' &&
      vStale.result.conflict_code === 'revision_mismatch' &&
      vStale.result.current_rev === 2,
  )
  verifiedVectors.add('stale')

  // Supersede D1@1 -> D1@2 via formal decision proposal + owner approval (W04)
  const propD1v2 = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Adopt format C',
      basis: 'S-2',
      root_source_ids: ['S-2'],
      replaces: { id: 'D1', rev: 1 },
    },
    'op-d1-v2',
    { now: '2026-12-25T11:00:00Z' },
  )
  assert.ok('status' in propD1v2.result && propD1v2.result.status === 'pending')
  // Before approval, D1@1 is still active so R7@2 is still 'current' (W04)
  assert.equal(
    deriveWorkingPlanState(r7Rev2, propD1v2.state.records, '2026-12-25T11:01:00Z').plan_state,
    'current',
  )
  const appD1v2 = applyReviewDecision(
    propD1v2.state,
    {
      proposal_id: propD1v2.result.id!,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    },
    '2026-12-25T11:05:00Z',
  )
  assert.equal(appD1v2.result.ok, true)
  sPlan = appD1v2.state

  // 12. Vector `basis-changed`: D1@2 is now current -> R7@2 derived as needs_recheck with latest_confirmed_rev: 2
  const r7AfterD1v2 = deriveWorkingPlanState(
    sPlan.records.find((r) => r.id === r7Id && r.rev === 2)!,
    sPlan.records,
    '2026-12-25T11:06:00Z',
  )
  assert.equal(r7AfterD1v2.plan_state, 'needs_recheck')
  assert.deepEqual(r7AfterD1v2.based_on_status, [
    { id: 'D1', rev: 1, state: 'superseded', latest_confirmed_rev: 2 },
  ])
  assert.ok(r7AfterD1v2.plan_state_reason?.includes('D1@2'))
  verifiedVectors.add('basis-changed')

  // Writing a working_plan with stale based_on D1@1 MUST fail with stale_target_rev
  const badBasedOn = reducePropose(
    sPlan,
    MAIN_C,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Still referencing stale D1@1',
      next_step: 'Next',
      basis: 'W-2',
      root_source_ids: ['W-2'],
      based_on: [{ id: 'D1', rev: 1 }],
      change_reason: 'Forgot to update based_on',
      replaces: { id: r7Id, rev: 2 },
    },
    'op-r7-bad-basis',
    { now: '2026-12-25T11:07:00Z' },
  )
  assert.equal(badBasedOn.mutated, false)
  assert.ok(
    'status' in badBasedOn.result &&
      badBasedOn.result.status === 'conflict' &&
      badBasedOn.result.conflict_code === 'stale_target_rev',
  )

  // 13. Vector `recheck`: update needs_recheck R7@2 to valid D1@2 -> R7@3 current (Actor C, tri-client relay!)
  const vRecheck = reducePropose(
    sPlan,
    MAIN_C,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Aligned trial to format C under D1@2',
      next_step: 'Run build 42 import compatibility check',
      basis: 'W-3',
      root_source_ids: ['W-3'],
      based_on: [{ id: 'D1', rev: 2 }],
      change_reason: 'Rechecked against confirmed D1@2',
      replaces: { id: r7Id, rev: 2 },
      valid_until: '2026-12-26T00:00:00Z',
    },
    'op-r7-recheck',
    { now: '2026-12-25T11:10:00Z' },
  )
  assert.equal(vRecheck.mutated, true)
  assert.ok('status' in vRecheck.result && vRecheck.result.status === 'recorded')
  assert.equal(vRecheck.result.rev, 3)
  assert.equal(
    deriveWorkingPlanState(
      vRecheck.state.records.find((r) => r.id === r7Id && r.rev === 3)!,
      vRecheck.state.records,
      '2026-12-25T11:10:00Z',
    ).plan_state,
    'current',
  )
  sPlan = vRecheck.state
  verifiedVectors.add('recheck')

  // 14. Vector `resume-expired`: advance clock past 2026-12-26T00:00:00Z so R7@3 is expired, then resume -> R7@4 current
  const vResumeExpired = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Resumed trial after holiday freeze',
      next_step: 'Re-run verification suite',
      basis: 'W-4',
      root_source_ids: ['W-4'],
      based_on: [{ id: 'D1', rev: 2 }],
      change_reason: 'Explicit resume after expiry',
      action: 'resume',
      replaces: { id: r7Id, rev: 3 },
      valid_until: '2027-01-10T00:00:00Z',
    },
    'op-r7-resume-exp',
    { now: '2026-12-27T00:00:00Z' },
  )
  assert.equal(vResumeExpired.mutated, true)
  assert.ok('status' in vResumeExpired.result && vResumeExpired.result.status === 'recorded')
  assert.equal(vResumeExpired.result.rev, 4)
  assert.equal(
    deriveWorkingPlanState(
      vResumeExpired.state.records.find((r) => r.id === r7Id && r.rev === 4)!,
      vResumeExpired.state.records,
      '2026-12-27T00:00:00Z',
    ).plan_state,
    'current',
  )
  sPlan = vResumeExpired.state
  verifiedVectors.add('resume-expired')

  // 15. Vector `withdrawn`: withdraw D1@2 via owner Scheme A -> R7@4 derived as needs_recheck with state='withdrawn' and zero old body leak
  const impactD1v2 = computeOwnerImpact(sPlan, {
    reviewer: 'owner',
    expected_partition_rev: sPlan.partition_rev,
    id: 'D1',
    rev: 2,
    intent: 'withdraw',
  })
  assert.equal(impactD1v2.ok, true)
  const wD1v2 = applyOwnerWithdraw(
    sPlan,
    {
      reviewer: 'owner',
      owner_operation_id: 'owner-w-d1v2',
      expected_partition_rev: sPlan.partition_rev,
      id: 'D1',
      expected_target_rev: 2,
      expected_impact_fingerprint: impactD1v2.preview.impact_fingerprint,
      reason: 'Rollback format C decision',
    },
    '2026-12-27T01:00:00Z',
  )
  assert.equal(wD1v2.mutated, true)
  assert.equal(wD1v2.response.ok, true)
  sPlan = wD1v2.state

  const derivedWithdrawn = deriveWorkingPlanState(
    sPlan.records.find((r) => r.id === r7Id && r.rev === 4)!,
    sPlan.records,
    '2026-12-27T01:05:00Z',
  )
  assert.equal(derivedWithdrawn.plan_state, 'needs_recheck')
  assert.deepEqual(derivedWithdrawn.based_on_status, [{ id: 'D1', rev: 2, state: 'withdrawn' }])
  assert.equal(JSON.stringify(derivedWithdrawn).includes('Adopt format C'), false)
  verifiedVectors.add('withdrawn')

  // 16. Vector `close`: conclude needs_recheck R7@4 with based_on:[] -> R7@5 concluded
  const vClose = reducePropose(
    sPlan,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Closing trial after D1@2 withdrawal',
      basis: 'W-5',
      root_source_ids: ['W-5'],
      based_on: [],
      change_reason: 'Concluded following withdrawal of D1@2',
      action: 'conclude',
      replaces: { id: r7Id, rev: 4 },
    },
    'op-r7-close',
    { now: '2026-12-27T02:00:00Z' },
  )
  assert.equal(vClose.mutated, true)
  assert.ok('status' in vClose.result && vClose.result.status === 'recorded')
  assert.equal(vClose.result.rev, 5)
  assert.equal(
    deriveWorkingPlanState(
      vClose.state.records.find((r) => r.id === r7Id && r.rev === 5)!,
      vClose.state.records,
      '2026-12-27T02:00:00Z',
    ).plan_state,
    'concluded',
  )
  sPlan = vClose.state
  verifiedVectors.add('close')

  // 17. Vector `same-key`: R7@5 is concluded; create without replaces on same key -> working_plan_exists with plan_state='concluded'
  const vSameKey = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { build: '42', environment: 'test' },
      text: 'Try opening second chain on same key',
      next_step: 'Next',
      basis: 'W-6',
      root_source_ids: ['W-6'],
      based_on: [],
      change_reason: 'Attempt second chain',
    },
    'op-r7-same-key',
    { now: '2026-12-27T02:05:00Z' },
  )
  assert.equal(vSameKey.mutated, false)
  assert.ok(
    'status' in vSameKey.result &&
      vSameKey.result.status === 'conflict' &&
      vSameKey.result.conflict_code === 'working_plan_exists' &&
      vSameKey.result.existing_id === r7Id &&
      vSameKey.result.current_rev === 5 &&
      vSameKey.result.plan_state === 'concluded',
  )
  verifiedVectors.add('same-key')

  // Concluded plan rejects ordinary edit and duplicate conclude
  for (const badAction of [undefined, 'conclude'] as const) {
    const res = reducePropose(
      sPlan,
      MAIN_A,
      PROJ,
      {
        kind: 'working_plan',
        stage: 'general',
        topic: 'storage.format',
        conditions: { environment: 'test', build: '42' },
        text: 'Invalid transition from concluded',
        next_step: 'Next',
        basis: 'W-6',
        root_source_ids: ['W-6'],
        based_on: [],
        change_reason: 'Invalid on concluded',
        ...(badAction ? { action: badAction } : {}),
        replaces: { id: r7Id, rev: 5 },
      },
      `op-r7-concluded-bad-${String(badAction)}`,
      { now: '2026-12-27T02:06:00Z' },
    )
    assert.equal(res.mutated, false)
    assert.ok('status' in res.result && res.result.status === 'needs_input')
  }

  // 18. Vector `resume-ended`: resume concluded R7@5 with valid D2@1 -> R7@6 current
  sPlan = seedConfirmedRecordForTest(
    sPlan,
    {
      id: 'D2',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'storage.format.v2',
      text: 'Adopt format D',
      basis: 'S-3',
      root_source_ids: ['S-3'],
    },
    '2026-12-27T02:10:00Z',
  )
  const vResumeEnded = reducePropose(
    sPlan,
    MAIN_C,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Reopened trial under D2@1',
      next_step: 'Verify format D migration',
      basis: 'W-7',
      root_source_ids: ['W-7'],
      based_on: [{ id: 'D2', rev: 1 }],
      change_reason: 'Reopened under newly confirmed D2@1',
      action: 'resume',
      replaces: { id: r7Id, rev: 5 },
    },
    'op-r7-resume-ended',
    { now: '2026-12-27T02:15:00Z' },
  )
  assert.equal(vResumeEnded.mutated, true)
  assert.ok('status' in vResumeEnded.result && vResumeEnded.result.status === 'recorded')
  assert.equal(vResumeEnded.result.rev, 6)
  assert.equal(
    deriveWorkingPlanState(
      vResumeEnded.state.records.find((r) => r.id === r7Id && r.rev === 6)!,
      vResumeEnded.state.records,
      '2026-12-27T02:15:00Z',
    ).plan_state,
    'current',
  )
  sPlan = vResumeEnded.state
  verifiedVectors.add('resume-ended')

  // Cross-kind replacement rejected in both directions (W01)
  const planReplacingDecision = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format.v2',
      conditions: {},
      text: 'Try replacing D2 with working_plan',
      next_step: 'Next',
      basis: 'W-x',
      root_source_ids: ['W-x'],
      based_on: [],
      change_reason: 'cross-kind',
      replaces: { id: 'D2', rev: 1 },
    },
    'op-cross-kind-1',
    { now: '2026-12-27T02:16:00Z' },
  )
  assert.equal(planReplacingDecision.mutated, false)
  assert.ok('status' in planReplacingDecision.result && planReplacingDecision.result.status === 'needs_input')

  const progressReplacingPlan = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'progress',
      stage: 'implemented',
      topic: 'storage.format',
      conditions: { environment: 'test', build: '42' },
      text: 'Try replacing working_plan with progress',
      basis: 'P-x',
      root_source_ids: ['P-x'],
      replaces: { id: r7Id, rev: 6 },
    },
    'op-cross-kind-2',
    { now: '2026-12-27T02:16:00Z' },
  )
  assert.equal(progressReplacingPlan.mutated, false)
  assert.ok('status' in progressReplacingPlan.result && progressReplacingPlan.result.status === 'needs_input')

  // 19. Vector `block-again` & W06: progress blocked=true -> false -> identical true with new operation_id appends new active blocker
  const b1 = reducePropose(
    sPlan,
    MAIN_A,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'staging', blocked: true },
      text: 'Waiting for staging import sample',
      basis: 'BLK-1',
      root_source_ids: ['BLK-1'],
    },
    'op-blk-1',
    { now: '2026-12-27T03:00:00Z' },
  )
  assert.equal(b1.mutated, true)
  assert.ok('status' in b1.result && b1.result.status === 'recorded')
  const b1Id = b1.result.id!

  // Independent environment (prod) blocked=true stays separate
  const bProd = reducePropose(
    b1.state,
    MAIN_A,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'production', blocked: true },
      text: 'Waiting for prod window',
      basis: 'BLK-P1',
      root_source_ids: ['BLK-P1'],
    },
    'op-blk-prod',
    { now: '2026-12-27T03:01:00Z' },
  )
  assert.ok('status' in bProd.result && bProd.result.status === 'recorded')

  // Actor B unblocks staging (blocked: false)
  const b2 = reducePropose(
    bProd.state,
    MAIN_B,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'staging', blocked: false },
      text: 'Staging sample delivered',
      basis: 'BLK-2',
      root_source_ids: ['BLK-2'],
    },
    'op-blk-2',
    { now: '2026-12-27T03:02:00Z' },
  )
  assert.equal(b2.mutated, true)
  assert.ok('status' in b2.result && b2.result.status === 'recorded')

  // Retrying op-blk-1 (old operation_id) replays receipt without re-blocking
  const b1Retry = reducePropose(
    b2.state,
    MAIN_A,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'staging', blocked: true },
      text: 'Waiting for staging import sample',
      basis: 'BLK-1',
      root_source_ids: ['BLK-1'],
    },
    'op-blk-1',
    { now: '2026-12-27T03:03:00Z' },
  )
  assert.equal(b1Retry.mutated, false)

  // Actor A submits IDENTICAL words to op-blk-1 under NEW operation_id op-blk-3 -> MUST append new record (NOT duplicate of b1!)
  const vBlockAgain = reducePropose(
    b2.state,
    MAIN_A,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'staging', blocked: true },
      text: 'Waiting for staging import sample',
      basis: 'BLK-3',
      root_source_ids: ['BLK-3'],
    },
    'op-blk-3',
    { now: '2026-12-27T03:04:00Z' },
  )
  assert.equal(vBlockAgain.mutated, true)
  assert.equal(vBlockAgain.state.partition_rev - b2.state.partition_rev, 1)
  assert.ok('status' in vBlockAgain.result && vBlockAgain.result.status === 'recorded')
  const vBlockAgainId = vBlockAgain.result.id!
  assert.notEqual(vBlockAgainId, b1Id)
  const stagingBlockerEvents = vBlockAgain.state.records.filter(
    (r) =>
      isExplicitBlockerEventRecord(r) &&
      r.topic === 'staging.fixture' &&
      r.conditions.environment === 'staging',
  )
  assert.deepEqual(
    stagingBlockerEvents.map((r) => r.conditions.blocked),
    [true, false, true],
  )
  // Corroborating the CURRENT active blocker state (op-blk-4 identical to op-blk-3) merges into the latest record without shifting order
  const b3Corroborate = reducePropose(
    vBlockAgain.state,
    MAIN_C,
    PROJ,
    {
      kind: 'progress',
      stage: 'general',
      topic: 'staging.fixture',
      conditions: { environment: 'staging', blocked: true },
      text: 'Waiting for staging import sample',
      basis: 'BLK-4',
      root_source_ids: ['BLK-4'],
    },
    'op-blk-4',
    { now: '2026-12-27T03:05:00Z' },
  )
  assert.ok('status' in b3Corroborate.result && b3Corroborate.result.status === 'duplicate')
  assert.equal(b3Corroborate.result.id, vBlockAgainId)
  verifiedVectors.add('block-again')

  // 20. Vector `review-failed`: confirmed D2@1 pinned, pending P2 replacing D2@1, inject failure before atomic replacement -> zero partial visibility
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'lethemnesis-vec-review-failed-'))
  try {
    let failNextReplace = false
    const store = createStore({
      dataDir: tmpDir,
      onWriteStage: (stage) => {
        if (failNextReplace && stage === 'before_replace') {
          throw new Error('Injected fault before atomic replacement')
        }
      },
    })
    const partKey = { space: 'project', project_id: 'demo-a' } as const
    const pinnedTrans = applyOwnerPin(
      b3Corroborate.state,
      {
        reviewer: 'owner',
        owner_operation_id: 'op-pin-d2',
        expected_partition_rev: b3Corroborate.state.partition_rev,
        expected_pinned: null,
        action: 'pin',
        id: 'D2',
        rev: 1,
      },
      '2026-12-27T03:10:00Z',
    )
    assert.equal(pinnedTrans.response.ok, true)

    const p2Prop = reducePropose(
      pinnedTrans.state,
      MAIN_A,
      PROJ,
      {
        kind: 'decision',
        stage: 'planned',
        topic: 'storage.format.v2',
        text: 'Supersede D2@1 with E',
        basis: 'S-4',
        root_source_ids: ['S-4'],
        replaces: { id: 'D2', rev: 1 },
      },
      'op-d2-v2',
      { now: '2026-12-27T03:11:00Z' },
    )
    assert.ok('status' in p2Prop.result && p2Prop.result.status === 'pending')
    const p2PropId = p2Prop.result.id!
    await store.savePartition(partKey, p2Prop.state)
    const revBeforeFail = (await store.loadPartition(partKey)).partition_rev

    failNextReplace = true
    await assert.rejects(
      store.transactPartition(partKey, (view) => {
        const approved = applyReviewDecision(
          view.state,
          {
            proposal_id: p2PropId,
            action: 'approve',
            expected_candidate_rev: 1,
            expected_target_rev: 1,
            reviewer: 'owner',
            owner_operation_id: 'op-approve-p2',
          },
          '2026-12-27T03:12:00Z',
        )
        return {
          commit: approved.mutated,
          mutation: { replaceState: approved.state },
          value: approved,
        }
      }),
      /Injected fault before atomic replacement/,
    )
    failNextReplace = false

    const snap = await store.openReadSnapshot([partKey])
    const afterFail = snap.getPartition(partKey)!.state
    snap.release()
    assert.equal(afterFail.partition_rev, revBeforeFail)
    assert.deepEqual(afterFail.pinned, p2Prop.state.pinned)
    assert.equal(afterFail.records.find((r) => r.id === 'D2' && r.rev === 2), undefined)
    assert.equal(afterFail.proposals.find((p) => p.id === p2PropId)?.status, 'pending')
    verifiedVectors.add('review-failed')
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }

  assert.equal(verifiedVectors.size, 20)
})

test('R01-R03, L01, W06 legacy migration & validateBundle compliance: reopen/replay current_review, impact/correct/withdraw/pin, and legacy blocked isolation', () => {
  const PROJ: Target = { space: 'project', project_id: 'demo-gov' }
  const REVIEW_URL_BASE = 'http://127.0.0.1:43100'
  const MAIN_A: BindingContext = {
    actor_id: 'actor-a',
    host: 'codex',
    instance: 'inst-a',
    producer: 'agent_direct',
    bound_project_id: 'demo-gov',
    session_role: 'main',
    main_session_verified: true,
  }
  const MAIN_B: BindingContext = {
    actor_id: 'actor-b',
    host: 'agy',
    instance: 'inst-b',
    producer: 'agent_direct',
    bound_project_id: 'demo-gov',
    session_role: 'main',
    main_session_verified: true,
  }

  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-gov' })

  // 1. R01: Agent proposes P1 -> pending
  const decChange: ChangeInput = {
    kind: 'decision',
    stage: 'planned',
    topic: 'gov.decision',
    text: 'Adopt protocol alpha',
    basis: 'RFC-1',
    root_source_ids: ['RFC-1'],
  }
  const p1Res = reducePropose(state, MAIN_A, PROJ, decChange, 'op-gov-1', {
    now: '2026-12-25T12:00:00Z',
    reviewBaseUrl: REVIEW_URL_BASE,
  })
  assert.ok('status' in p1Res.result && p1Res.result.status === 'pending')
  const p1Id = p1Res.result.id!
  state = p1Res.state

  // Owner mistakenly rejects P1
  const rej1 = applyReviewDecision(
    state,
    {
      proposal_id: p1Id,
      action: 'reject',
      expected_candidate_rev: 1,
      reviewer: 'owner',
      owner_operation_id: 'own-rej-1',
    },
    '2026-12-25T12:01:00Z',
  )
  assert.equal(rej1.mutated, true)
  state = rej1.state

  // Replay op-gov-1 while P1 is rejected: original status='pending', current_review.status='rejected', NO top-level review_url!
  const replayAfterReject = reducePropose(state, MAIN_A, PROJ, decChange, 'op-gov-1', {
    now: '2026-12-25T12:02:00Z',
    reviewBaseUrl: REVIEW_URL_BASE,
  })
  assert.equal(replayAfterReject.mutated, false)
  assert.ok('status' in replayAfterReject.result && replayAfterReject.result.status === 'pending')
  assert.equal(replayAfterReject.result.review_url, undefined)
  assert.deepEqual(replayAfterReject.result.current_review, {
    proposal_id: p1Id,
    candidate_rev: 1,
    status: 'rejected',
    reviewed_at: '2026-12-25T12:01:00Z',
  })

  // Owner reopens P1 -> creates P2 (origin: 'owner_reopen')
  const revBeforeReop1 = state.partition_rev
  const reop1 = applyOwnerReopen(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-reopen-1',
      expected_partition_rev: revBeforeReop1,
      proposal_id: p1Id,
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Accidental rejection click',
    },
    '2026-12-25T12:03:00Z',
  )
  assert.equal(reop1.mutated, true)
  assert.equal(reop1.response.ok, true)
  const p2Id = reop1.response.result['proposal_id'] as string
  state = reop1.state

  // Exact retry of own-reopen-1 with original expected_partition_rev replays even after partition_rev advanced
  const reop1Retry = applyOwnerReopen(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-reopen-1',
      expected_partition_rev: revBeforeReop1,
      proposal_id: p1Id,
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Accidental rejection click',
    },
    '2026-12-25T12:03:30Z',
  )
  assert.equal(reop1Retry.mutated, false)
  assert.equal(reop1Retry.response.ok, true)
  assert.equal(reop1Retry.response.replayed, true)

  // Reusing own-reopen-1 with a DIFFERENT expected_partition_rev MUST conflict with operation_payload_mismatch
  const reop1ChangedRev = applyOwnerReopen(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-reopen-1',
      expected_partition_rev: state.partition_rev,
      proposal_id: p1Id,
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Accidental rejection click',
    },
    '2026-12-25T12:03:30Z',
  )
  assert.equal(reop1ChangedRev.mutated, false)
  assert.equal(reop1ChangedRev.response.ok, false)
  assert.equal(reop1ChangedRev.response.conflict_code, 'operation_payload_mismatch')

  const reop1Mismatch = applyOwnerReopen(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-reopen-1',
      expected_partition_rev: state.partition_rev,
      proposal_id: p1Id,
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Different reason payload',
    },
    '2026-12-25T12:03:31Z',
  )
  assert.equal(reop1Mismatch.mutated, false)
  assert.equal(reop1Mismatch.response.ok, false)
  assert.equal(reop1Mismatch.response.conflict_code, 'operation_payload_mismatch')

  // Competing page trying to reopen P1 with a new operation_id gets reopen_already_pending pointing to P2
  const reop1Dup = applyOwnerReopen(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-reopen-competing',
      expected_partition_rev: state.partition_rev,
      proposal_id: p1Id,
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Second tab reopen click',
    },
    '2026-12-25T12:03:32Z',
  )
  assert.equal(reop1Dup.mutated, false)
  assert.equal(reop1Dup.response.ok, false)
  assert.equal(reop1Dup.response.conflict_code, 'reopen_already_pending')
  assert.equal(reop1Dup.response.existing_id, p2Id)

  // Replay op-gov-1 while P2 is pending: NO top-level review_url, reopened_as carries P2's live review_url!
  const replayWhileReopenedPending = reducePropose(state, MAIN_A, PROJ, decChange, 'op-gov-1', {
    now: '2026-12-25T12:04:00Z',
    reviewBaseUrl: REVIEW_URL_BASE,
  })
  assert.ok(
    'status' in replayWhileReopenedPending.result &&
      replayWhileReopenedPending.result.status === 'pending',
  )
  assert.equal(replayWhileReopenedPending.result.review_url, undefined)
  assert.equal(
    replayWhileReopenedPending.result.current_review?.reopened_as?.review_url,
    `${REVIEW_URL_BASE}/?space=project&project_id=demo-gov&proposal=${p2Id}`,
  )

  // Step 5a/5b check: Actor B corroborating decChange while P2 is pending skips P1's old rejection and merges evidence into P2!
  const corrobP2 = reducePropose(
    state,
    MAIN_B,
    PROJ,
    { ...decChange, basis: 'RFC-1 + benchmark B-1', root_source_ids: ['B-1'] },
    'op-gov-corrob',
    { now: '2026-12-25T12:04:30Z', reviewBaseUrl: REVIEW_URL_BASE },
  )
  assert.ok('status' in corrobP2.result && corrobP2.result.status === 'duplicate')
  assert.equal(corrobP2.result.id, p2Id)
  assert.equal(corrobP2.result.candidate_rev, 2)
  state = corrobP2.state

  // Owner approves P2 (at candidate_rev 2) -> creates R1@1 confirmed (no fabricated agent operation_id!)
  const appP2 = applyReviewDecision(
    state,
    {
      proposal_id: p2Id,
      action: 'approve',
      expected_candidate_rev: 2,
      reviewer: 'owner',
      owner_operation_id: 'own-app-p2',
    },
    '2026-12-25T12:05:00Z',
  )
  assert.equal(appP2.result.ok, true)
  const dId = appP2.result.record_id!
  state = appP2.state

  // Replay op-gov-1 after P2 approval: reopened_as shows approved + resulting_ref + resulting_status='confirmed' and ZERO review_url
  const replayAfterApprove = reducePropose(state, MAIN_A, PROJ, decChange, 'op-gov-1', {
    now: '2026-12-25T12:05:30Z',
    reviewBaseUrl: REVIEW_URL_BASE,
  })
  assert.ok('status' in replayAfterApprove.result)
  assert.equal(replayAfterApprove.result.review_url, undefined)
  assert.deepEqual(replayAfterApprove.result.current_review?.reopened_as, {
    proposal_id: p2Id,
    candidate_rev: 2,
    status: 'approved',
    reviewed_at: '2026-12-25T12:05:00Z',
    resulting_ref: { id: dId, rev: 1 },
    resulting_status: 'confirmed',
  })

  // 2. L01 & R03: Pin R1@1, initiate owner_correct, approve correction -> R1@2 owner_edit=true and auto_unpin_on_supersede!
  const pin1 = applyOwnerPin(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-pin-1',
      expected_partition_rev: state.partition_rev,
      expected_pinned: null,
      action: 'pin',
      id: dId,
      rev: 1,
    },
    '2026-12-25T12:06:00Z',
  )
  assert.equal(pin1.response.ok, true)
  state = pin1.state
  assert.equal(state.pinned?.id, dId)
  assert.equal(state.pinned?.rev, 1)

  // Stale expected_pinned: null must conflict with pin_conflict
  const pinConflict = applyOwnerPin(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-pin-conflict',
      expected_partition_rev: state.partition_rev,
      expected_pinned: null,
      action: 'pin',
      id: dId,
      rev: 1,
    },
    '2026-12-25T12:06:10Z',
  )
  assert.equal(pinConflict.response.ok, false)
  assert.equal(pinConflict.response.conflict_code, 'pin_conflict')

  const impactCorrect = computeOwnerImpact(state, {
    reviewer: 'owner',
    expected_partition_rev: state.partition_rev,
    id: dId,
    rev: 1,
    intent: 'correct',
  })
  assert.equal(impactCorrect.ok, true)
  assert.equal(impactCorrect.preview.pin_will_clear, true)

  const corr1 = applyOwnerCorrect(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-corr-1',
      expected_partition_rev: state.partition_rev,
      id: dId,
      expected_target_rev: 1,
      expected_impact_fingerprint: impactCorrect.preview.impact_fingerprint,
      reason: 'Clarify protocol version number',
      patch: {
        text: 'Adopt protocol alpha v1.2',
        basis: 'Owner audit note A-1',
        root_source_ids: ['AUDIT-1'],
      },
    },
    '2026-12-25T12:07:00Z',
  )
  assert.equal(corr1.response.ok, true)
  const corrPropId = corr1.response.result['proposal_id'] as string
  state = corr1.state
  // Before approval, R1@1 remains active confirmed and pinned!
  assert.equal(state.records.find((r) => r.id === dId && r.rev === 1)?.status, 'confirmed')
  assert.equal(state.pinned?.rev, 1)

  const appCorr = applyReviewDecision(
    state,
    {
      proposal_id: corrPropId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
      owner_operation_id: 'own-app-corr',
    },
    '2026-12-25T12:08:00Z',
  )
  assert.equal(appCorr.result.ok, true)
  assert.equal(appCorr.result.record_rev, 2)
  state = appCorr.state

  // R1@2 carries owner_edit=true, preserves original author actor-a, merges root_source_ids, and auto-unpins R1@1 (never inherited by R1@2!)
  const dRev2 = state.records.find((r) => r.id === dId && r.rev === 2)!
  assert.equal(dRev2.owner_edit, true)
  assert.equal(dRev2.actor_id, 'actor-a')
  assert.deepEqual(dRev2.root_source_ids, ['RFC-1', 'B-1', 'AUDIT-1'])
  assert.equal(state.pinned, null)
  assert.equal(state.pin_history?.at(-1)?.action, 'auto_unpin_on_supersede')

  // 3. R02: Pin R1@2, attach dependent working_plan, preview withdraw, add new dependent working_plan -> stale_impact_preview!
  const pin2 = applyOwnerPin(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-pin-2',
      expected_partition_rev: state.partition_rev,
      expected_pinned: null,
      action: 'pin',
      id: dId,
      rev: 2,
    },
    '2026-12-25T12:09:00Z',
  )
  assert.equal(pin2.response.ok, true)
  state = pin2.state

  const wpDep1 = reducePropose(
    state,
    MAIN_A,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'gov.rollout.a',
      conditions: {},
      text: 'Rollout plan A',
      next_step: 'Step A',
      basis: 'WP-A',
      root_source_ids: ['WP-A'],
      based_on: [{ id: dId, rev: 2 }],
      change_reason: 'Depends on R1@2',
    },
    'op-wp-dep-1',
    { now: '2026-12-25T12:10:00Z' },
  )
  state = wpDep1.state

  const stalePreview = computeOwnerImpact(state, {
    reviewer: 'owner',
    expected_partition_rev: state.partition_rev,
    id: dId,
    rev: 2,
    intent: 'withdraw',
  })
  assert.equal(stalePreview.ok, true)
  assert.equal(stalePreview.preview.affected_plans.length, 1)
  assert.equal(stalePreview.preview.prior_rev_will_not_reactivate, true)
  assert.equal(stalePreview.preview.prior_rev, 1)

  // Another session adds a second dependent working_plan BEFORE owner clicks confirm!
  const wpDep2 = reducePropose(
    state,
    MAIN_B,
    PROJ,
    {
      kind: 'working_plan',
      stage: 'general',
      topic: 'gov.rollout.b',
      conditions: {},
      text: 'Rollout plan B',
      next_step: 'Step B',
      basis: 'WP-B',
      root_source_ids: ['WP-B'],
      based_on: [{ id: dId, rev: 2 }],
      change_reason: 'Also depends on R1@2',
    },
    'op-wp-dep-2',
    { now: '2026-12-25T12:11:00Z' },
  )
  state = wpDep2.state

  const staleWithdrawAttempt = applyOwnerWithdraw(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-withdraw-stale',
      expected_partition_rev: stalePreview.preview.partition_rev,
      id: dId,
      expected_target_rev: 2,
      expected_impact_fingerprint: stalePreview.preview.impact_fingerprint,
      reason: 'Attempt with stale preview',
    },
    '2026-12-25T12:12:00Z',
  )
  assert.equal(staleWithdrawAttempt.mutated, false)
  assert.equal(staleWithdrawAttempt.response.ok, false)
  assert.equal(staleWithdrawAttempt.response.conflict_code, 'stale_impact_preview')
  assert.equal(staleWithdrawAttempt.response.affected_plans?.length, 2)

  // Re-preview and execute atomic Scheme A withdraw -> R1@2 withdrawn, R1@1 stays superseded, pinned cleared, partition_rev +1!
  const freshPreview = computeOwnerImpact(state, {
    reviewer: 'owner',
    expected_partition_rev: state.partition_rev,
    id: dId,
    rev: 2,
    intent: 'withdraw',
  })
  assert.equal(freshPreview.ok, true)
  const revBeforeWithdraw = state.partition_rev
  const okWithdraw = applyOwnerWithdraw(
    state,
    {
      reviewer: 'owner',
      owner_operation_id: 'own-withdraw-ok',
      expected_partition_rev: state.partition_rev,
      id: dId,
      expected_target_rev: 2,
      expected_impact_fingerprint: freshPreview.preview.impact_fingerprint,
      reason: 'Confirmed withdrawal after reviewing both dependent plans',
    },
    '2026-12-25T12:13:00Z',
  )
  assert.equal(okWithdraw.mutated, true)
  assert.equal(okWithdraw.response.ok, true)
  assert.equal(okWithdraw.state.partition_rev - revBeforeWithdraw, 1)
  state = okWithdraw.state
  assert.equal(state.records.find((r) => r.id === dId && r.rev === 2)?.status, 'withdrawn')
  assert.equal(state.records.find((r) => r.id === dId && r.rev === 1)?.status, 'superseded')
  assert.equal(state.pinned, null)
  assert.equal(state.pin_history?.at(-1)?.action, 'auto_unpin_on_withdraw')

  // Validate produced PartitionState against full core/transfer.ts 0.1.5 bundle validator!
  const validated = validateBundle({
    schema_version: '0.1.5',
    exported_at: '2026-12-25T12:30:00Z',
    scopes: { global: false, project_ids: ['demo-gov'], personal_actor_ids: [] },
    projects: [{ project_id: 'demo-gov', display_name: 'Governance Demo' }],
    partitions: {
      projects: { 'demo-gov': state },
      personal: {},
    },
  })
  assert.equal(validated.ok, true, validated.ok ? undefined : validated.message)

  // 4. W06 legacy v0.1 migration check: legacy free-form conditions.blocked upgrades with migrated_from_schema='0.1' and never triggers structured blocker!
  const legacyRaw = {
    schema_version: '0.1',
    space: 'project',
    project_id: 'demo-legacy',
    next_record_seq: 2,
    next_proposal_seq: 1,
    records: [
      {
        id: 'R1',
        rev: 1,
        space: 'project',
        project_id: 'demo-legacy',
        kind: 'progress',
        stage: 'general',
        status: 'normal',
        topic: 'legacy.blocker.field',
        conditions: { blocked: true, environment: 'staging' },
        text: 'Legacy v0.1 free-form blocked condition',
        basis: 'legacy-1',
        supporting_bases: [],
        root_source_ids: ['legacy-1'],
        actor_id: 'actor-a',
        host: 'codex',
        instance: 'inst-a',
        producer: 'agent_direct',
        created_at: '2026-12-20T00:00:00Z',
        updated_at: '2026-12-20T00:00:00Z',
        contributors: [
          {
            actor_id: 'actor-a',
            host: 'codex',
            instance: 'inst-a',
            producer: 'agent_direct',
            basis: 'legacy-1',
            root_source_ids: ['legacy-1'],
            timestamp: '2026-12-20T00:00:00Z',
          },
        ],
        operation_id: 'seed:R1@1',
        confirmed_at: undefined,
      },
    ],
    proposals: [],
    operations: {},
  }
  delete (legacyRaw.records[0] as { confirmed_at?: unknown }).confirmed_at
  const upgradedLegacy = upgradeLegacyV01PartitionState(legacyRaw, {
    space: 'project',
    project_id: 'demo-legacy',
  })
  assert.equal(upgradedLegacy.records[0]?.migrated_from_schema, '0.1')
  assert.equal(isExplicitBlockerEventRecord(upgradedLegacy.records[0]!), false)
})

test('v0.1.5 owner action idempotency: expected_partition_rev distinguishes exact retry from operation_payload_mismatch across all owner actions', () => {
  const PROJ: Target = { space: 'project', project_id: 'demo-idem' }
  const MAIN_A: BindingContext = {
    actor_id: 'actor-a',
    host: 'codex',
    instance: 'inst-idem-a',
    producer: 'agent_direct',
    bound_project_id: 'demo-idem',
    session_role: 'main',
    main_session_verified: true,
  }
  let state = createEmptyPartitionState({ space: 'project', project_id: 'demo-idem' })

  // Create two pending decisions: P1 (reject -> reopen -> approve) and P2 (batch approve)
  const p1Res = reducePropose(
    state,
    MAIN_A,
    PROJ,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'idem.alpha',
      text: 'Alpha choice',
      basis: 'B-1',
      root_source_ids: ['B-1'],
    },
    'op-idem-p1',
    { now: '2026-12-26T00:00:00Z' },
  )
  state = p1Res.state
  assert.ok('status' in p1Res.result && p1Res.result.id)
  const p1Id = p1Res.result.id

  const p2Res = reducePropose(
    state,
    MAIN_A,
    PROJ,
    {
      kind: 'decision',
      stage: 'planned',
      topic: 'idem.beta',
      text: 'Beta choice',
      basis: 'B-2',
      root_source_ids: ['B-2'],
    },
    'op-idem-p2',
    { now: '2026-12-26T00:01:00Z' },
  )
  state = p2Res.state
  assert.ok('status' in p2Res.result && p2Res.result.id)
  const p2Id = p2Res.result.id

  // 1. Reject P1 with owner_operation_id + expected_partition_rev
  const revBeforeReject = state.partition_rev
  const rejectInput = {
    proposal_id: p1Id,
    action: 'reject' as const,
    expected_candidate_rev: 1,
    reviewer: 'owner',
    owner_operation_id: 'own-reject-p1',
    expected_partition_rev: revBeforeReject,
  }
  const rej1 = applyReviewDecision(state, rejectInput, '2026-12-26T00:02:00Z')
  assert.equal(rej1.result.ok, true)
  state = rej1.state

  const rejReplay = applyReviewDecision(state, rejectInput, '2026-12-26T00:02:05Z')
  assert.equal(rejReplay.mutated, false)
  assert.equal(rejReplay.result.ok, true)
  assert.deepEqual(rejReplay.result, rej1.result)

  const rejMismatch = applyReviewDecision(
    state,
    { ...rejectInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:02:10Z',
  )
  assert.equal(rejMismatch.mutated, false)
  assert.equal(rejMismatch.result.ok, false)
  assert.equal(rejMismatch.result.conflict_code, 'operation_payload_mismatch')

  // 2. Reopen P1 -> P3
  const revBeforeReopen = state.partition_rev
  const reopenInput = {
    reviewer: 'owner',
    owner_operation_id: 'own-reopen-p1',
    expected_partition_rev: revBeforeReopen,
    proposal_id: p1Id,
    expected_candidate_rev: 1,
    expected_target_rev: null,
    reason: 'Reopen alpha',
  }
  const reop1 = applyOwnerReopen(state, reopenInput, '2026-12-26T00:03:00Z')
  assert.equal(reop1.response.ok, true)
  const p3Id = reop1.response.result['proposal_id'] as string
  state = reop1.state

  const reopReplay = applyOwnerReopen(state, reopenInput, '2026-12-26T00:03:05Z')
  assert.equal(reopReplay.response.ok, true)
  assert.equal(reopReplay.response.replayed, true)
  const reopMismatch = applyOwnerReopen(
    state,
    { ...reopenInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:03:10Z',
  )
  assert.equal(reopMismatch.response.ok, false)
  assert.equal(reopMismatch.response.conflict_code, 'operation_payload_mismatch')

  // 3. Batch approve P3 + P2 with owner_operation_id + expected_partition_rev
  const revBeforeBatch = state.partition_rev
  const batchItems = [
    {
      proposal_id: p3Id,
      action: 'approve' as const,
      expected_candidate_rev: 1,
      reviewer: 'owner',
    },
    {
      proposal_id: p2Id,
      action: 'approve' as const,
      expected_candidate_rev: 1,
      reviewer: 'owner',
    },
  ]
  const batchOpts = {
    reviewer: 'owner',
    owner_operation_id: 'own-batch-1',
    expected_partition_rev: revBeforeBatch,
  }
  const batch1 = applyBatchReview(state, batchItems, '2026-12-26T00:04:00Z', batchOpts)
  assert.equal(batch1.result.ok, true)
  const d1Id = batch1.result.results[0]!.record_id!
  state = batch1.state

  const batchReplay = applyBatchReview(state, batchItems, '2026-12-26T00:04:05Z', batchOpts)
  assert.equal(batchReplay.mutated, false)
  assert.equal(batchReplay.result.ok, true)
  assert.deepEqual(batchReplay.result, batch1.result)

  const batchMismatch = applyBatchReview(
    state,
    batchItems,
    '2026-12-26T00:04:10Z',
    { ...batchOpts, expected_partition_rev: state.partition_rev },
  )
  assert.equal(batchMismatch.mutated, false)
  assert.equal(batchMismatch.result.ok, false)
  assert.equal(batchMismatch.result.conflict_code, 'operation_payload_mismatch')

  // 4. Pin then Unpin D1@1
  const revBeforePin = state.partition_rev
  const pinInput = {
    reviewer: 'owner',
    owner_operation_id: 'own-pin-d1',
    expected_partition_rev: revBeforePin,
    expected_pinned: null,
    action: 'pin' as const,
    id: d1Id,
    rev: 1,
  }
  const pin1 = applyOwnerPin(state, pinInput, '2026-12-26T00:05:00Z')
  assert.equal(pin1.response.ok, true)
  state = pin1.state
  const pinReplay = applyOwnerPin(state, pinInput, '2026-12-26T00:05:05Z')
  assert.equal(pinReplay.response.ok, true)
  assert.equal(pinReplay.response.replayed, true)
  const pinMismatch = applyOwnerPin(
    state,
    { ...pinInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:05:10Z',
  )
  assert.equal(pinMismatch.response.ok, false)
  assert.equal(pinMismatch.response.conflict_code, 'operation_payload_mismatch')

  const revBeforeUnpin = state.partition_rev
  const unpinInput = {
    reviewer: 'owner',
    owner_operation_id: 'own-unpin-d1',
    expected_partition_rev: revBeforeUnpin,
    expected_pinned: { id: d1Id, rev: 1 },
    action: 'unpin' as const,
  }
  const unpin1 = applyOwnerPin(state, unpinInput, '2026-12-26T00:06:00Z')
  assert.equal(unpin1.response.ok, true)
  state = unpin1.state
  const unpinReplay = applyOwnerPin(state, unpinInput, '2026-12-26T00:06:05Z')
  assert.equal(unpinReplay.response.ok, true)
  assert.equal(unpinReplay.response.replayed, true)
  const unpinMismatch = applyOwnerPin(
    state,
    { ...unpinInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:06:10Z',
  )
  assert.equal(unpinMismatch.response.ok, false)
  assert.equal(unpinMismatch.response.conflict_code, 'operation_payload_mismatch')

  // 5. Correct D1@1
  const revBeforeCorrect = state.partition_rev
  const impCorr = computeOwnerImpact(state, {
    reviewer: 'owner',
    expected_partition_rev: revBeforeCorrect,
    id: d1Id,
    rev: 1,
    intent: 'correct',
  })
  assert.equal(impCorr.ok, true)
  const corrInput = {
    reviewer: 'owner',
    owner_operation_id: 'own-correct-d1',
    expected_partition_rev: revBeforeCorrect,
    id: d1Id,
    expected_target_rev: 1,
    expected_impact_fingerprint: impCorr.preview.impact_fingerprint,
    reason: 'Refine alpha wording',
    patch: { text: 'Alpha choice v2', basis: 'Audit-2', root_source_ids: ['AUDIT-2'] },
  }
  const corr1 = applyOwnerCorrect(state, corrInput, '2026-12-26T00:07:00Z')
  assert.equal(corr1.response.ok, true)
  state = corr1.state
  const corrReplay = applyOwnerCorrect(state, corrInput, '2026-12-26T00:07:05Z')
  assert.equal(corrReplay.response.ok, true)
  assert.equal(corrReplay.response.replayed, true)
  const corrMismatch = applyOwnerCorrect(
    state,
    { ...corrInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:07:10Z',
  )
  assert.equal(corrMismatch.response.ok, false)
  assert.equal(corrMismatch.response.conflict_code, 'operation_payload_mismatch')

  // 6. Withdraw D1@1
  const revBeforeWithdraw = state.partition_rev
  const impW = computeOwnerImpact(state, {
    reviewer: 'owner',
    expected_partition_rev: revBeforeWithdraw,
    id: d1Id,
    rev: 1,
    intent: 'withdraw',
  })
  assert.equal(impW.ok, true)
  const withdrawInput = {
    reviewer: 'owner',
    owner_operation_id: 'own-withdraw-d1',
    expected_partition_rev: revBeforeWithdraw,
    id: d1Id,
    expected_target_rev: 1,
    expected_impact_fingerprint: impW.preview.impact_fingerprint,
    reason: 'Retire alpha',
  }
  const w1 = applyOwnerWithdraw(state, withdrawInput, '2026-12-26T00:08:00Z')
  assert.equal(w1.response.ok, true)
  state = w1.state
  const wReplay = applyOwnerWithdraw(state, withdrawInput, '2026-12-26T00:08:05Z')
  assert.equal(wReplay.response.ok, true)
  assert.equal(wReplay.response.replayed, true)
  const wMismatch = applyOwnerWithdraw(
    state,
    { ...withdrawInput, expected_partition_rev: state.partition_rev },
    '2026-12-26T00:08:10Z',
  )
  assert.equal(wMismatch.response.ok, false)
  assert.equal(wMismatch.response.conflict_code, 'operation_payload_mismatch')

  // Export bundle validation passes on the complete multi-action state
  const validated = validateBundle({
    schema_version: '0.1.5',
    exported_at: '2026-12-26T00:10:00Z',
    scopes: { global: false, project_ids: ['demo-idem'], personal_actor_ids: [] },
    projects: [{ project_id: 'demo-idem' }],
    partitions: { projects: { 'demo-idem': state }, personal: {} },
  })
  assert.equal(validated.ok, true, validated.ok ? undefined : validated.message)
})

test('purity guard: core/policy.ts and core/reduce.ts contain no disk I/O or wall-clock calls', () => {
  for (const rel of ['../core/policy.ts', '../core/reduce.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.equal(src.includes('node:fs'), false, `${rel} must not import node:fs`)
    assert.equal(src.includes('Date.now'), false, `${rel} must not call Date.now`)
    assert.equal(src.includes('new Date'), false, `${rel} must not call new Date`)
  }
})
