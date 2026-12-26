import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brief } from '../core/brief.ts'
import { get, search } from '../core/read.ts'
import { applyReviewDecision, reducePropose, seedConfirmedRecordForTest } from '../core/reduce.ts'
import { createEmptyPartitionState, createStore } from '../core/store.ts'
import type { BindingContext, ReadContext } from '../core/types.ts'

const now = '2026-01-01T00:00:00Z'
const target = { space: 'project', project_id: 'demo-a' } as const
const other = { ...target, project_id: 'demo-b' }
const personal = { space: 'personal' } as const
const binding: BindingContext = {
  actor_id: 'a', host: 'codex', instance: 'entry', producer: 'agent_direct',
  bound_project_id: target.project_id,
}
const globalState = createEmptyPartitionState({ space: 'global' })
const decision = {
  id: 'D1', kind: 'decision', stage: 'general', topic: 'import.default', text: 'Use Alpha',
  basis: 'request A', root_source_ids: ['req-a'],
} as const
const projectState = seedConfirmedRecordForTest(createEmptyPartitionState(target), decision, now)
const ctx: ReadContext = { binding, globalState, projectState, projectRegistered: true }

test('T02: same basename, rename and unknown worktree use the registered ID only', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lethemnesis-scope-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createStore({ dataDir: join(root, 'data'), rejectRealDataDir: true })
  const a = join(root, 'a', 'app')
  const b = join(root, 'b', 'app')
  const moved = join(root, 'renamed')
  await store.registerProject({ project_id: target.project_id, paths: [a] })
  await store.registerProject({ project_id: other.project_id, paths: [b] })
  await store.savePartition(target, projectState)
  await store.savePartition(other, seedConfirmedRecordForTest(
    createEmptyPartitionState(other), { ...decision, text: 'Use B' }, now,
  ))
  async function at(path: string): Promise<ReadContext> {
    const project = await store.resolveProjectByPath(path)
    return {
      binding: { ...binding, bound_project_id: project?.project_id ?? null },
      globalState, projectRegistered: !!project,
      ...(project && {
        projectState: await store.loadPartition({ space: 'project', project_id: project.project_id }),
      }),
    }
  }
  const before = brief(await at(a), target)
  assert.ok('text' in before && before.text.includes('Use Alpha'))
  const second = get(await at(b), other, 'D1')
  assert.ok('item' in second && second.item.text === 'Use B')
  assert.deepEqual(get(await at(b), target, 'D1'), { error: 'unbound' })
  await store.updateProjectAliases(target.project_id, [moved])
  assert.deepEqual(brief(await at(moved), target), before)
  for (const invalid of [
    await at(a), await at(join(root, 'another', 'app')),
    { ...ctx, projectRegistered: false }, { ...ctx, projectState: createEmptyPartitionState(other) },
    { binding, globalState },
  ]) {
    assert.deepEqual(brief(invalid, target), { error: 'unbound' })
    assert.deepEqual(search(invalid, target, 'Use'), { error: 'unbound' })
    assert.deepEqual(get(invalid, target, 'D1'), { error: 'unbound' })
  }
})

test('T02: a shared event never discloses its private references, even by ID', () => {
  const change = {
    kind: 'experience', stage: 'general', topic: 'private', text: 'private note',
    linked_event_id: 'D1', basis: 'private locator', root_source_ids: ['private-source'],
  } as const
  const written = reducePropose(createEmptyPartitionState({ ...personal, actor_id: 'a' }),
    binding, { ...personal, project_id: target.project_id }, change, 'mine', { now })
  assert.ok('status' in written.result && written.result.status === 'recorded')
  const id = written.result.id!
  const mine = { ...ctx, personalState: written.state }
  const moved = { ...mine, binding: { ...binding, host: 'agy', bound_project_id: null } }
  const detail = get(moved, personal, id)
  assert.ok('item' in detail && detail.item.linked_event_id === 'D1')
  assert.deepEqual(search(moved, { ...personal, project_id: 'demo-b' }, 'private'), { items: [] })
  assert.deepEqual(brief(moved, personal), { lines: [], text: '' })
  const stranger = { ...mine, binding: { ...binding, actor_id: 'b' } }
  const absent = get(stranger, personal, 'unknown')
  assert.deepEqual(absent, { error: 'unavailable' })
  assert.deepEqual(get(stranger, personal, id), absent)
  assert.deepEqual(get(mine, target, id), absent)
  assert.deepEqual(search(stranger, personal, 'private'), { items: [] })
  assert.deepEqual(search(mine, target, 'private'), { items: [] })
  assert.doesNotMatch(JSON.stringify(get(mine, target, 'D1')), /private/)
  const forged = { ...personal, actor_id: 'a' }
  assert.deepEqual(search(stranger, forged, 'private'), { error: 'needs_input' })
})

test('T02: pending/rejected proposals stay invisible and withdrawing B never revives A', () => {
  const replacement = {
    kind: decision.kind, stage: decision.stage, topic: decision.topic,
    text: 'Use Beta', replaces: { id: 'D1', rev: 1 }, basis: 'request B',
    root_source_ids: ['req-b'],
  }
  const proposed = reducePropose(projectState, binding, target, replacement, 'replace', { now })
  const candidate = proposed.state.proposals[0]!
  const review = {
    proposal_id: candidate.id, reviewer: 'reviewer', expected_candidate_rev: candidate.candidate_rev,
    expected_target_rev: 1, note: 'changed requirements',
  }
  const rejected = applyReviewDecision(proposed.state, { ...review, action: 'reject' }, now)
  assert.ok(rejected.result.ok)
  for (const state of [proposed.state, rejected.state]) {
    const current = { ...ctx, projectState: state }
    assert.deepEqual(get(current, target, candidate.id), { error: 'unavailable' })
    assert.deepEqual(search(current, target, 'Use Beta'), { items: [] })
    assert.deepEqual(brief(current, target), brief(ctx, target))
  }
  const approved = applyReviewDecision(proposed.state, { ...review, action: 'approve' }, now)
  assert.ok(approved.result.ok)
  const current = { ...ctx, projectState: approved.state }
  const latest = get(current, target, 'D1')
  assert.ok('item' in latest && latest.item.text === 'Use Beta')
  assert.deepEqual(latest.item.available_revs, [1, 2])
  assert.deepEqual(search(current, target, 'Use Alpha'), { items: [] })
  const withdrawal = reducePropose(approved.state, binding, target, {
    ...replacement, action: 'withdraw', replaces: { id: 'D1', rev: 2 },
  }, 'withdraw', { now })
  const proposal = withdrawal.state.proposals.at(-1)!
  const withdrawn = applyReviewDecision(withdrawal.state, {
    proposal_id: proposal.id, reviewer: 'reviewer', action: 'approve',
    expected_candidate_rev: proposal.candidate_rev, expected_target_rev: 2,
  }, now)
  assert.ok(withdrawn.result.ok)
  const after = { ...ctx, projectState: withdrawn.state }
  for (const rev of [undefined, 2, 0, 1.5]) {
    assert.deepEqual(get(after, target, 'D1', rev), { error: 'unavailable' })
  }
  assert.deepEqual(brief(after, target), { lines: [], text: '' })
  assert.deepEqual(search(after, target, 'Use'), { items: [] })
  const history = get(after, target, 'D1', 1)
  assert.ok('item' in history)
  assert.equal(history.item.supersede_reason, 'changed requirements')
  assert.deepEqual(history.item.available_revs, [1])
  assert.deepEqual(history.item.root_source_ids, ['req-a'])
})

test('I02: isolate the project directory, batch and preference fallback from delegated callers', () => {
  const preference = seedConfirmedRecordForTest(globalState, {
    ...decision, kind: 'preference', text: 'Global preference',
  }, now)
  const worker = {
    ...ctx, globalState: preference,
    binding: { ...binding, session_role: 'worker', allow_global_fallback: true } as const,
  }
  const directory = search(worker, target, { mode: 'scope_summary' })
  assert.ok('items' in directory)
  assert.deepEqual(directory.items.map(i => i.id), ['D1'])
  const view = brief(worker, target)
  assert.ok('text' in view && view.text.includes('Alpha') && !view.text.includes('Global preference'))
  const refs = [{ id: 'D1', rev: 1 }]
  for (const forbidden of [personal, other, { space: 'global' } as const]) {
    assert.equal('items' in search(worker, forbidden, { mode: 'filter' }), false)
    assert.equal('items' in get(worker, forbidden, { refs }), false)
  }
  const unbound = { ...worker, binding: { ...worker.binding, bound_project_id: null } }
  assert.equal('items' in search(unbound, target, { mode: 'handoff' }), false)
  const local = brief({ ...ctx, globalState: preference, binding: { ...binding, allow_global_fallback: false } }, target)
  assert.ok('text' in local && !local.text.includes('Global preference'))
})

test('I02: a cursor cannot be moved between projects sharing IDs, revision and clock', () => {
  const a = seedConfirmedRecordForTest(projectState, { ...decision, id: 'D2', topic: 'next' }, now)
  const b = seedConfirmedRecordForTest(createEmptyPartitionState(other), decision, now)
  const filter = { mode: 'filter', limit: 1 } as const
  const first = search({ ...ctx, projectState: a, readAt: now }, target, filter)
  assert.ok('next_cursor' in first && first.next_cursor)
  const changed = search({
    ...ctx, projectState: b, readAt: now, binding: { ...binding, bound_project_id: other.project_id },
  }, other, { ...filter, cursor: first.next_cursor })
  assert.ok('error' in changed && changed.error === 'needs_input')
  assert.ok(!JSON.stringify(changed).includes('Alpha'))
})

test('I01: new search and batch calls return actionable target errors without changing legacy shapes', () => {
  const invalid = { space: 'global', project_id: 'demo-a' } as const
  const forged = { ...personal, actor_id: 'other' }
  const refs = [{ id: 'D1', rev: 1 }]
  const global = { space: 'global' } as const
  for (const [result, field, example] of [
    [search(ctx, global, { mode: 'handoff' }), 'target.space', 'query'],
    [search(ctx, personal, { mode: 'handoff' }), 'target.space', 'query'],
    [search(ctx, invalid, { mode: 'filter' }), 'target.project_id', 'query'],
    [get(ctx, forged, { refs }), 'target.actor_id', 'refs'],
  ] as const) {
    assert.ok('error' in result && result.error === 'needs_input')
    assert.equal(result.field_path, field)
    assert.ok(result.message && result.minimal_example && example in result.minimal_example)
    assert.ok(!JSON.stringify(result).includes('other'))
  }
  assert.deepEqual(search(ctx, forged, { mode: 'recent' }), { error: 'needs_input' })
  assert.deepEqual(get(ctx, forged, 'D1'), { error: 'unavailable' })
})

test('I02/I03: canonical bindings apply to handoff and pagination, while handoff requires a pin', () => {
  const state = seedConfirmedRecordForTest(projectState, { ...decision, id: 'D2', topic: 'next' }, now)
  const source = { ...ctx, projectState: state }
  const q = { mode: 'handoff', limit: 1 } as const
  const first = search(source, target, q)
  assert.ok('next_cursor' in first && first.next_cursor)
  const continuation = { ...q, cursor: first.next_cursor }
  const previousId = first.items[0]!.id
  for (const change of [{ bound_project_id: ' demo-a ' }, { actor_id: ' a ' }]) {
    const page = search({ ...source, binding: { ...binding, ...change } }, target, continuation)
    assert.ok('items' in page && page.items[0]!.id !== previousId)
  }
  const { bound_project_id, ...unpinned } = binding
  const loose = { ...source, binding: unpinned }
  assert.ok('items' in search(loose, target, { mode: 'filter' }))
  assert.deepEqual(search(loose, target, q), { error: 'unbound' })
})

for (const link of ['project', 'global'] as const) {
  test('I03: personal page invalidates only on relevant linked ' + link + ' changes', () => {
    const personalTarget = link === 'project' ? { ...personal, project_id: target.project_id } : personal
    let state = createEmptyPartitionState({ ...personal, actor_id: 'a' })
    for (const id of ['one', 'two']) {
      const written = reducePropose(state, binding, personalTarget, {
        kind: 'experience', stage: 'general', topic: 'note.' + id, text: 'note ' + id,
        linked_event_id: 'D1', basis: 'synthetic', root_source_ids: [id],
      }, id, { now })
      assert.ok('status' in written.result && written.result.status === 'recorded')
      state = written.state
    }
    const source = { ...ctx, personalState: state, sourceVerifier: () => ({ verifiable: true }),
      globalState: seedConfirmedRecordForTest(globalState, decision, now) }
    const q = { mode: 'filter', limit: 1 } as const
    const first = search(source, personal, q)
    assert.ok('next_cursor' in first && first.next_cursor)
    assert.equal(first.items[0]!.source_status, 'available')
    const next = { ...q, cursor: first.next_cursor }
    const change = (key: 'globalState' | 'projectState') => {
      const partition = source[key]!
      return { ...source, [key]: { ...partition, partition_rev: partition.partition_rev + 1,
        records: partition.records.map(r => ({ ...r, status: 'withdrawn' as const })) } }
    }
    const unrelated = search(change(link === 'project' ? 'globalState' : 'projectState'), personal, next)
    assert.ok('items' in unrelated && unrelated.items[0]?.source_status === 'available')
    const changed = search(change(link === 'project' ? 'projectState' : 'globalState'), personal, next)
    assert.ok('error' in changed && changed.error === 'stale_cursor' && changed.restart_from_first_page)
  })
}
