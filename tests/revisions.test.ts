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
  applyReviewDecision,
  buildProposalReviewUrl,
  createEmptyPartitionState,
  reducePropose,
  seedConfirmedRecordForTest,
} from '../core/reduce.ts'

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

test('purity guard: core/policy.ts and core/reduce.ts contain no disk I/O or wall-clock calls', () => {
  for (const rel of ['../core/policy.ts', '../core/reduce.ts']) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8')
    assert.equal(src.includes('node:fs'), false, `${rel} must not import node:fs`)
    assert.equal(src.includes('Date.now'), false, `${rel} must not call Date.now`)
    assert.equal(src.includes('new Date'), false, `${rel} must not call new Date`)
  }
})
