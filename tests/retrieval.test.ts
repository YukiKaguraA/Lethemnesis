import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brief } from '../core/brief.ts'
import { createReadCursors, get, search, type PageQuery } from '../core/read.ts'
import { createEmptyPartitionState } from '../core/store.ts'
import type { ReadContext, RecordEntry, RecordRef, SearchQuery } from '../core/types.ts'

const project = { space: 'project', project_id: 'demo' } as const
const global = { space: 'global' } as const
const binding = {
  actor_id: 'a', host: 'codex', instance: 'test', producer: 'agent_direct', bound_project_id: 'demo',
} as const
function record(n: number, text: string, fields: Partial<RecordEntry> = {}): RecordEntry {
  const timestamp = new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString()
  return {
    ...project, id: 'R' + n, rev: 1, operation_id: 'op' + n, kind: 'observation',
    stage: 'tested', status: 'normal', topic: 'check', conditions: {}, text, basis: '报告',
    supporting_bases: [], root_source_ids: ['report-' + n], actor_id: 'b', host: 'agy',
    instance: 'test', producer: 'agent_direct', created_at: timestamp, updated_at: timestamp,
    contributors: [], ...fields,
  }
}
function context(records: RecordEntry[], defaults: RecordEntry[] = []): ReadContext {
  return {
    binding, projectRegistered: true,
    projectState: { ...createEmptyPartitionState(project), records },
    globalState: { ...createEmptyPartitionState(global), records: defaults },
  }
}
function items(ctx: ReadContext, query: SearchQuery) {
  const result = search(ctx, project, query)
  assert.ok('items' in result)
  return result.items
}

test('T15: intersect literal terms before truncating, preserve internal technical punctuation', () => {
  const ctx = context([
    record(1, '林夏核对节点'), record(2, '青禾安装钩子'), record(3, '澄江检查索引'),
    record(4, 'run_42.stage alpha-beta'), record(5, '127.0.0.1'),
    record(6, 'run 42 stage 127 0 0 1 alpha beta'),
    ...[7, 8, 9, 10].map((n) => record(n, '林夏 青禾 澄江')),
  ])
  for (const [query, id] of [
    ['林夏 节点', 'R1'], ['青禾 钩子', 'R2'], ['澄江 索引', 'R3'],
    ['青禾，钩子。', 'R2'], ['run_42.stage', 'R4'], ['「RUN_42.stage」，alpha-beta.', 'R4'],
    ['127.0.0.1', 'R5'],
  ] as const) {
    assert.deepEqual(items(ctx, query).map((r) => r.id), [id], query)
  }
  assert.deepEqual(items(ctx, '未登记的证据'), [])
  for (const bad of [' ', '，。?!', { mode: 'recent', actor_id: 'b' }]) {
    assert.deepEqual(search(ctx, project, bad as SearchQuery), { error: 'needs_input' })
  }
})

test('T15: prioritize exact topics, then field matches and time, and retain evidence metadata', () => {
  const ctx = context([
    record(1, 'tested', { topic: 'node', conditions: { build: '42' }, next_step: 'check status' }),
    record(2, 'node'), record(3, 'node'), record(4, 'node'), record(5, 'node'),
    record(6, 'node', { topic: 'node', status: 'withdrawn' }),
    record(7, 'node', { topic: 'node', project_id: 'other' }),
  ])
  assert.deepEqual(items(ctx, 'node').map((r) => r.id), ['R1', 'R5', 'R4'])
  const [match] = items(ctx, 'node 42')
  assert.equal(match?.next_step, 'check status')
  assert.equal(match?.actor_id, 'b')
  assert.deepEqual(match?.root_source_ids, ['report-1'])
  assert.deepEqual(items(ctx, 'node 99'), [])
  assert.deepEqual(items(ctx, 'R1 tested decision').map((r) => r.id), [])
  assert.deepEqual(items(ctx, 'R1 tested observation').map((r) => r.id), ['R1'])
})

test('recent keeps blockers and tests before routine updates, never promotes a hypothesis', () => {
  const ctx = context([
    record(1, '阻塞，缺少环境', { kind: 'progress', stage: 'general' }),
    record(2, '实测通过'), record(3, '可能已部署', { kind: 'hypothesis' }),
    ...[4, 5, 6, 7].map((n) => record(n, '记录进展', { stage: 'general', kind: 'progress' })),
  ])
  assert.deepEqual(items(ctx, { mode: 'recent' }).map((r) => r.id).sort(), ['R1', 'R2', 'R7'])
  assert.equal(items(ctx, '可能')[0]?.uncertain, true)
  assert.deepEqual(brief(ctx, project), { lines: [], text: '' })
})

test('recent recognizes a blocker recorded in the next step', () => {
  const ctx = context([
    record(1, '接口联调', { kind: 'progress', stage: 'general', next_step: '阻塞，等待测试环境' }),
    record(2, '构建完成', { kind: 'progress', stage: 'general' }),
  ])
  assert.deepEqual(items(ctx, { mode: 'recent' }).map((r) => r.id), ['R1', 'R2'])
})

test('L0 shows only current confirmed decisions and one preference within code point budgets', () => {
  const confirmed = { kind: 'decision', status: 'confirmed', stage: 'general' } as const
  const defaults = [4, 5].map((n) => record(n, '默认\n' + '🍀'.repeat(120),
    { ...confirmed, ...global, project_id: undefined, kind: 'preference' }))
  const ctx = context([
    ...[1, 2, 3].map((n) => record(n, '项目\r\n' + '🌠'.repeat(600), { ...confirmed, topic: '主题' + n })),
    record(6, '未确认'), record(7, '旧版', { ...confirmed, status: 'superseded' }),
    record(8, '推断', { ...confirmed, kind: 'hypothesis' }),
  ], defaults)
  const result = brief(ctx, project)
  assert.ok('text' in result)
  assert.deepEqual(result.lines, result.text.split('\n'))
  assert.equal(result.lines.length, 3)
  assert.equal(result.lines.filter((line) => line.includes('默认')).length, 1)
  assert.ok(Array.from(result.lines[0]!).length <= 100)
  assert.ok(Array.from(result.text).length <= 500)
  assert.match(result.text, /R5/)
  assert.match(result.text, /R3/)
  assert.match(result.text, /R2/)
  assert.doesNotMatch(result.text, /未确认|旧版|推断|\r|\p{Cs}/u)
  assert.doesNotMatch(JSON.stringify(brief(ctx, global)), /项目/)
  assert.deepEqual(brief(ctx, project), result)
})

test('L0/L1 flag newer conflicting evidence only for the same topic and conditions', () => {
  const conclusion = record(2, '已验证通过', {
    kind: 'decision', status: 'confirmed', conditions: { build: '42', environment: 'test' },
  })
  const unlike = context([
    conclusion, record(1, '实测失败', { conditions: conclusion.conditions }),
    record(3, '实测失败', { conditions: { build: '43', environment: 'test' } }),
    record(4, '实测失败', { topic: 'other', conditions: conclusion.conditions }),
    record(5, '实测通过，无冲突', { conditions: conclusion.conditions }),
  ])
  assert.doesNotMatch(JSON.stringify(brief(unlike, project)), /待核对/)
  const counter = record(5, '实测失败', { conditions: { environment: 'test', build: '42' } })
  const ctx = context([conclusion, counter])
  const result = brief(ctx, project)
  assert.ok('text' in result)
  assert.match(result.text, /待核对/)
  assert.match(result.text, /42/)
  assert.doesNotMatch(result.text, /实测失败/)
  assert.match(items(ctx, '已验证')[0]?.contradiction_hint ?? '', /待核对/)
  assert.equal(items(ctx, '失败')[0]?.text, '实测失败')
})

test('T15: removing a synthetic report changes source verification without fabricating evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lethemnesis-source-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const report = join(root, 'report-1')
  await writeFile(report, 'synthetic evidence')
  const base = context([record(1, '实测')])
  const ctx: ReadContext = {
    ...base,
    sourceVerifier(basis, ids) {
      assert.equal(basis, '报告')
      assert.deepEqual(ids, ['report-1'])
      return { verifiable: existsSync(report) }
    },
  }
  const before = get(ctx, project, 'R1')
  assert.ok('item' in before && before.item.source_status === 'available')
  await rename(report, join(root, 'moved'))
  for (const check of [ctx, base, { ...base, sourceVerifier: () => { throw Error('private path') } }]) {
    const after = get(check, project, 'R1')
    assert.ok('item' in after && after.item.source_status === 'unverifiable')
    assert.ok(after.item.source_warning)
    assert.equal(after.item.basis, '报告')
    assert.doesNotMatch(JSON.stringify(after), /synthetic evidence|private path/)
  }
  assert.deepEqual(get(ctx, project, 'missing'), { error: 'unavailable' })
})

const clock = '2026-01-01T12:00:00Z'
const deadline = '2026-01-02T00:00:00Z'
function trial(n: number, fields: Partial<RecordEntry> = {}) {
  return record(n, 'Trial only', {
    kind: 'working_plan', stage: 'general', based_on: [], next_step: 'Recheck',
    change_reason: 'New evidence', valid_until: deadline, ...fields,
  })
}

function pageSize(page: unknown, bytes = 12_000) {
  const json = JSON.stringify(page)
  assert.ok(Buffer.byteLength(json) <= bytes)
  assert.ok(Array.from(json).length <= 7500)
}

test('L01 and legacy search: pin one exact revision, reserve all lines, exclude trial plans', () => {
  const fact = { kind: 'decision', stage: 'planned', status: 'confirmed' } as const
  const rows = [
    record(1, 'Pinned', { ...fact, topic: 'pin' }), record(2, 'Older', fact),
    record(3, 'New', fact), record(4, 'Newest', fact), trial(5),
    record(6, 'Default', { ...fact, kind: 'preference' }),
    record(7, 'failed', { topic: 'pin' }),
  ]
  const ctx = context(rows)
  const pinned = { ...ctx, projectState: { ...ctx.projectState!, pinned: { id: 'R1', rev: 1 } } }
  const l0 = brief(pinned, project)
  assert.ok('lines' in l0)
  assert.equal(l0.lines.length, 3)
  assert.match(l0.lines[0]!, /Default/)
  assert.match(l0.lines[1]!, /待核对.*Pinned/)
  assert.match(l0.lines[2]!, /Newest/)
  assert.equal(items(ctx, 'Trial').length, 0)
  assert.ok(items(ctx, { mode: 'recent' }).every(r => r.kind !== 'working_plan'))
  const expiredPin = brief({ ...pinned, projectState: { ...pinned.projectState,
    pinned: { id: 'R1', rev: 2 } } }, project)
  assert.ok('text' in expiredPin && !expiredPin.text.includes('Pinned'))
})

test('W03 and I05: handoff interleaves five slots and uses explicit blocker events in commit order', () => {
  const fields = { kind: 'progress', stage: 'general' } as const
  const rows = [
    record(1, 'withdrawn body', { kind: 'decision', status: 'withdrawn' }),
    trial(2, { based_on: [{ id: 'R1', rev: 1 }], conditions: { build: 'v1' } }),
    trial(3), record(4, 'Test with unknown build'), record(5, 'Approved', {
      kind: 'decision', stage: 'planned', status: 'confirmed',
    }),
    record(6, 'Blocked', { ...fields, conditions: { blocked: true }, updated_at: deadline }),
    record(7, 'Cleared', { ...fields, conditions: { blocked: false } }),
    record(8, 'legacy', { ...fields, conditions: { blocked: true }, migrated_from_schema: '0.1' }),
    ...Array.from({ length: 100 }, (_, i) => record(100 + i, 'unrelated', { topic: 'other' })),
  ]
  const q = { mode: 'handoff', topic: 'check' } as const
  const clear = search({ ...context(rows), readAt: clock }, project, q)
  assert.ok('slots' in clear)
  assert.deepEqual(clear.slots.blockers, [])
  const page = search({ ...context([...rows, record(9, 'Blocked', {
    ...fields, conditions: { blocked: true },
  })]), readAt: clock }, project, q)
  assert.ok('slots' in page)
  assert.deepEqual(page.items.map(r => r.id), ['R3', 'R4', 'R9', 'R5', 'R2'])
  assert.equal(page.items[1]?.conditions_incomplete, true)
  assert.equal(page.items[4]?.based_on_status?.[0]?.state, 'withdrawn')
  assert.equal(page.items[4]?.plan_state, 'needs_recheck')
  assert.ok(page.items[4]?.plan_state_reason)
  assert.equal(page.items[0]?.source_status, 'unverifiable')
  assert.ok(!JSON.stringify(page).includes('withdrawn body'))
  assert.deepEqual(page.slot_counts.recheck_plans, { total: 1, returned: 1 })
  assert.equal(page.stop_reason, 'exhausted')
  pageSize(page)
})

test('I03: traverse stable pages and invalidate on role, scope, revision or deadline changes', () => {
  const rows = [trial(1), ...Array.from({ length: 12 }, (_, i) => record(i + 2, 'item'))]
  const ctx = { ...context(rows), readAt: clock }
  const query = { mode: 'filter', limit: 6 } as const
  const first = search(ctx, project, query)
  assert.ok('next_cursor' in first && first.next_cursor)
  const q2 = { ...query, cursor: first.next_cursor }
  const next = search(ctx, project, q2)
  assert.ok('next_cursor' in next && next.next_cursor)
  const last = search(ctx, project, { ...query, cursor: next.next_cursor })
  assert.ok('complete' in last && last.complete && last.next_cursor === null)
  assert.equal(new Set([...first.items, ...next.items, ...last.items].map(r => r.id)).size, 13)
  for (const altered of [
    { ...ctx, readAt: deadline },
    { ...ctx, projectState: { ...ctx.projectState!, partition_rev: 2 } },
  ]) {
    const stale = search(altered, project, q2)
    assert.ok('error' in stale && stale.error === 'stale_cursor' && stale.restart_from_first_page)
  }
  const wrong = search({ ...ctx, binding: { ...binding, actor_id: 'other' } }, project, q2)
  assert.ok('error' in wrong && wrong.error === 'needs_input')
  const changed = search(ctx, project, { ...q2, topic: 'other' })
  assert.ok('error' in changed && changed.error === 'needs_input')
  const unknown = search(ctx, project, { ...q2, cursor: first.next_cursor + 'x' })
  assert.ok('error' in unknown && unknown.error === 'stale_cursor')
  const archive = get({ ...ctx, readAt: deadline }, project, 'R1', 1)
  assert.ok('item' in archive && archive.item.plan_state === 'expired')
})

test('I04: candidate recall keeps identifiers and negation and respects typed filters', () => {
  const ctx = context([
    record(1, '节点复核未通过 run_42.stage'),
    record(2, '节点现场复核未通过 run_42.stage'),
    record(3, '节点现场复核通过 run_42.stage'),
    record(4, '节点现场复核未通过 run_43.stage'),
    record(5, '节点复核未通过 run_42.stage', { conditions: { level: '2' } }),
  ].map((r, i) => i === 4 ? r : { ...r, conditions: { level: 2 } }))
  const q = { mode: 'filter', terms: '节点复核未通过 run_42.stage', conditions: { level: 2 } } as const
  const exact = search(ctx, project, q)
  assert.ok('items' in exact)
  assert.deepEqual(exact.items.map(i => i.id), ['R1'])
  const fuzzy = search(ctx, project, { ...q, match: 'cjk' })
  assert.ok('items' in fuzzy)
  assert.deepEqual(fuzzy.items.map(i => [i.id, i.match_kind]), [['R1', 'exact'], ['R2', 'cjk_candidate']])
  assert.ok(fuzzy.items[1]?.matched_fragments?.includes('节点'))
  const none = search(ctx, project, { ...q, until: '2026-01-01T00:01:00Z' })
  assert.ok('stop_reason' in none && none.stop_reason === 'no_match_in_scope')
})

test('I02 and I06: ordered batch preserves single details, unavailable refs and deferred retries', () => {
  const ctx = context([record(1, '𠀀'.repeat(8500)), record(2, 'short'),
    record(3, 'withdrawn', { status: 'withdrawn' }), record(4, 'old', { status: 'superseded' }),
    record(4, 'new', { rev: 2 })])
  const refs = ['R1', 'R2', 'R3', 'R999', 'R4'].map(id => ({ id, rev: 1 }))
  const batch = get(ctx, project, { refs })
  assert.ok('items' in batch)
  assert.deepEqual(batch.items.map(e => e.ref), refs)
  assert.deepEqual(batch.remaining_refs, refs.slice(0, 1))
  assert.deepEqual(batch.single_only_refs, refs.slice(0, 1))
  assert.deepEqual(batch.items[1], { ref: refs[1], ...get(ctx, project, 'R2', 1) })
  assert.deepEqual(batch.items[2], { ref: refs[2], error: 'unavailable' })
  assert.deepEqual(batch.items[3], { ref: refs[3], error: 'unavailable' })
  const one = get(ctx, project, 'R1', 1)
  assert.ok('item' in one && Array.from(one.item.text).length === 8500)
  const current = get(ctx, project, 'R4')
  assert.ok('item' in current)
  assert.deepEqual(current.item.history_revs, [1])
  assert.deepEqual(current.item.available_revs, [1, 2])
  for (const invalid of [[], [...refs, refs[0]!], Array.from({ length: 9 }, (_, n) => ({id: 'R' + n, rev: 1}))]) {
    const res = get(ctx, project, { refs: invalid })
    assert.ok('error' in res && res.error === 'needs_input')
  }
  pageSize(batch, 24_000)
})

test('I05: apply both response budgets, keep long histories explicit and make forward progress', () => {
  const long = '𠀀甲"\n'.repeat(850)
  const ctx = context(Array.from({ length: 13 }, (_, i) => record(i + 1, long, { basis: long })))
  let cursor: string | undefined
  const ids = new Set<string>()
  do {
    const result = search(ctx, project, { mode: 'filter', limit: 12, cursor })
    assert.ok('items' in result && result.items.length)
    pageSize(result)
    for (const r of result.items) {
      assert.equal(r.summary_truncated, true)
      assert.ok(r.shortened_fields?.includes('text'))
      assert.ok(!ids.has(r.id))
      ids.add(r.id)
    }
    cursor = result.next_cursor ?? undefined
    if (!cursor) assert.equal(result.stop_reason, 'summary_shortened')
  } while (cursor)
  assert.equal(ids.size, 13)
  const huge = context([record(1, 'oversized', { id: 'x'.repeat(8000) })])
  const failed = search(huge, project, { mode: 'filter' })
  assert.ok('error' in failed && failed.error === 'item_too_large')
})

test('I03: isolated cursor tables, registry snapshots and canonical equivalent queries', () => {
  const cursors = createReadCursors()
  const env = { ...context([record(1, 'one'), record(2, 'two')]), readAt: clock, cursors, registryRevision: 1 }
  const q = { mode: 'filter', topic: 'check', limit: 1, kinds: ['observation', 'decision'] } as const
  const first = search(env, project, q)
  assert.ok('next_cursor' in first && first.next_cursor)
  const cursor = first.next_cursor
  const continued = search(env, project, { ...q, cursor, kinds: ['decision', 'observation'], topic: ' check ' })
  assert.ok('complete' in continued && continued.complete)
  const otherRole = search({ ...env, binding: { ...binding, session_role: 'worker' } }, project, { ...q, cursor })
  assert.ok('error' in otherRole && otherRole.error === 'needs_input')
  const changed = search({ ...env, registryRevision: 2 }, project, { ...q, cursor })
  assert.ok('error' in changed && changed.error === 'stale_cursor')
  cursors.clear()
  const restarted = search(env, project, { ...q, cursor })
  assert.ok('error' in restarted && restarted.error === 'stale_cursor')
})

test('I05/I06: short directories mark omitted revisions, single reads keep accessible history', () => {
  const history = Array.from({ length: 2100 }, (_, i) => record(1, 'old', {
    rev: i + 1, status: i === 0 ? 'withdrawn' : 'superseded',
  }))
  const ctx = context([...history, record(1, 'latest', { rev: 2101 })])
  const directory = search(ctx, project, { mode: 'scope_summary' })
  assert.ok('items' in directory && directory.items.length === 1)
  assert.equal(directory.items[0]?.history_revs_complete, false)
  assert.equal(directory.stop_reason, 'summary_shortened')
  pageSize(directory)
  const current = get(ctx, project, 'R1')
  assert.ok('item' in current)
  assert.equal(current.item.history_revs_complete, true)
  assert.equal(current.item.history_revs.length, 2099)
  assert.equal(current.item.history_revs[0], 2)
  assert.ok(!('summary_truncated' in current.item))
  const unavailable = get(ctx, project, 'R1', 1)
  assert.deepEqual(unavailable, { error: 'unavailable' })
})

test('I01: reject malformed new queries without leaking cursor state or consulting sources', () => {
  let checks = 0
  const ctx = { ...context([record(1, 'sample')]), sourceVerifier() { checks++; return { verifiable: true } } }
  for (const query of [
    { mode: 'filter', limit: 0 }, { mode: 'filter', limit: 13 },
    { mode: 'filter', from: '2026-02-30T00:00:00Z' }, { mode: 'filter', match: 'cjk' },
    { mode: 'filter', stages: ['tested', 'tested'] }, { mode: 'filter', cursor: ' ! ' },
    { mode: 'scope_summary', topic: 'extra' }, { mode: 'handoff', conditions: { blocked: true } },
    { mode: 'filter', conditions: { reviewer: 'other' } }, { mode: 'handoff', conditions: { build: 23 } },
  ] as const) {
    const result = search(ctx, project, query as PageQuery)
    assert.ok('error' in result && result.error === 'needs_input' && result.field_path)
  }
  assert.equal(checks, 0)
})

test('W06: recent cannot promote a superseded blocker after a later explicit clear', () => {
  const progress = { kind: 'progress', stage: 'general' } as const
  const rows = [
    record(1, 'Blocked', { ...progress, conditions: { blocked: true }, updated_at: deadline }),
    record(2, 'No longer blocked', { ...progress, conditions: { blocked: false } }),
    record(3, 'Observation 3'), record(4, 'Observation 4'), record(5, 'Observation 5'),
  ]
  const result = items(context(rows), { mode: 'recent' })
  assert.ok(!result.some(item => item.id === 'R1'))
  const explicit = search(context(rows), project, { mode: 'filter', conditions: { blocked: true } })
  assert.ok('items' in explicit && explicit.items[0]?.id === 'R1')
})

test('I05: a full first page gives each handoff slot a turn before a second plan', () => {
  const long = '𠀀'.repeat(240)
  const rows = [
    record(1, 'disabled', { status: 'withdrawn', kind: 'decision' }),
    record(2, long, { kind: 'decision', stage: 'planned', status: 'confirmed' }),
    record(3, long), record(4, long, { kind: 'progress', stage: 'general', conditions: { blocked: true } }),
    trial(5, { text: long, based_on: [{ id: 'R1', rev: 1 }] }),
    ...Array.from({ length: 12 }, (_, i) => trial(6 + i, { text: long, conditions: { build: String(i) } })),
  ]
  const ctx = { ...context(rows), readAt: clock }
  const first = search(ctx, project, { mode: 'handoff' })
  assert.ok('slots' in first && first.next_cursor)
  assert.equal(first.slot_counts.current_plans.total, 12)
  for (const [slot, counts] of Object.entries(first.slot_counts)) {
    assert.ok(counts.returned >= 1, slot)
    const refs: readonly RecordRef[] = first.slots[slot as keyof typeof first.slots]
    assert.equal(counts.returned, refs.length)
    assert.ok(refs.every(ref => first.items.some(item => item.id === ref.id && item.rev === ref.rev)))
  }
  pageSize(first)
})

test('I05: tested observations always declare a boolean conditions gap in summaries and details', () => {
  for (const [conditions, incomplete] of [
    [{ environment: 'test', build: '42' }, false],
    [{ environment: 'test', version: '1.0' }, false],
    [{ environment: '   ', build: '42' }, true],
    [{ environment: 'test', version: ' ', build: '\t' }, true],
    [{ build: '42' }, true],
  ] as const) {
    const ctx = context([record(1, 'Check', { conditions })])
    const handoff = search(ctx, project, { mode: 'handoff' })
    const filter = search(ctx, project, { mode: 'filter' })
    const single = get(ctx, project, 'R1', 1)
    const batch = get(ctx, project, { refs: [{ id: 'R1', rev: 1 }] })
    assert.ok('items' in handoff && 'items' in filter && 'item' in single && 'items' in batch)
    const row = batch.items[0]!
    assert.ok('item' in row)
    for (const item of [handoff.items[0]!, filter.items[0]!, single.item, row.item]) {
      assert.equal(item.conditions_incomplete, incomplete, JSON.stringify(conditions))
    }
  }
})

for (const [unit, budget] of [['A', 7500], ['𠀀', 24_000]] as const) {
  test('I06: deferred batches make progress even on the ' + budget + ' boundary', () => {
    const refs = ['R1', 'R2'].map(id => ({ id, rev: 1 }))
    const make = (length: number) => context([1, 2].map(n => record(n, unit.repeat(length), {
      kind: 'progress', stage: 'general',
    })))
    // Calibrate a single complete row just below one limit, including all metadata.
    const size = (s: string) => budget === 7500 ? Array.from(s).length : Buffer.byteLength(s)
    const base = size(JSON.stringify(get(make(1), project, { refs: refs.slice(0, 1) })))
    const ctx = make(1 + Math.floor((budget - base - 8) / size(unit)))
    for (const ref of refs) {
      const one = get(ctx, project, { refs: [ref] })
      assert.ok('items' in one && 'item' in one.items[0]!)
      pageSize(one, 24_000)
    }
    const batch = get(ctx, project, { refs })
    assert.ok('items' in batch)
    pageSize(batch, 24_000)
    assert.deepEqual(batch.items.map(row => row.ref), refs)
    assert.deepEqual(batch.remaining_refs, refs)
    assert.deepEqual(batch.single_only_refs, refs, 'a retry must not reproduce the same batch')
    for (const ref of batch.single_only_refs) assert.ok('item' in get(ctx, project, ref.id, ref.rev))
  })
}

test('I04: an unrelated occurrence of a negation character cannot negate a positive statement', () => {
  for (const [terms, text] of [
    ['没通过', '测试机实测通过'], ['未通过', '未来测试通过'],
    ['节点复核未通过', '节点现场复核通过，未来安排发布'], ['不兼容', '不同环境都完全兼容'],
    ['不得覆盖导入', '不同场景都允许覆盖导入'], ['非生产环境', '非常稳定的生产环境'],
  ] as const) {
    const result = search(context([record(1, text)]), project, { mode: 'filter', match: 'cjk', terms })
    assert.ok('items' in result)
    assert.deepEqual(result.items.map(r => r.id), [], terms)
  }
})

test('I04: contiguous Han runs can expand around exact numbers, versions and identifiers', () => {
  for (const token of ['42', 'v1.2', 'run_42.stage', 'alpha-beta']) {
    const ctx = context([record(1, '构建' + token + '的导入功能完全兼容'),
      record(2, '构建' + token + '1的导入功能完全兼容'), record(3, '构建其他导入兼容')])
    const terms = '构建' + token + '导入兼容'
    const exact = search(ctx, project, { mode: 'filter', terms })
    const near = search(ctx, project, { mode: 'filter', terms, match: 'cjk' })
    assert.ok('items' in near && 'items' in exact)
    assert.deepEqual(exact.items, [])
    assert.deepEqual(near.items.map(r => [r.id, r.match_kind]), [['R1', 'cjk_candidate']], token)
    assert.ok(near.items[0]!.matched_fragments?.includes(token))
  }
})

test('I05: a confirmed test counts in both eligible slots but occupies only one page position', () => {
  const rows = [record(1, 'Accepted test', { status: 'confirmed' }),
    record(2, 'Planned', { kind: 'decision', stage: 'planned', status: 'confirmed' })]
  const ctx = context(rows)
  const first = search(ctx, project, { mode: 'handoff', limit: 1 })
  assert.ok('slots' in first && first.next_cursor)
  assert.deepEqual(first.slots.tests, [{ id: 'R1', rev: 1 }])
  assert.deepEqual(first.slots.decisions, first.slots.tests)
  assert.deepEqual(first.slot_counts.decisions, { total: 2, returned: 1 })
  const last = search(ctx, project, { mode: 'handoff', limit: 1, cursor: first.next_cursor })
  assert.ok('slots' in last)
  assert.deepEqual(last.slots.tests, [])
  assert.deepEqual([...first.items, ...last.items].map(r => r.id), ['R1', 'R2'])
  assert.equal(last.next_cursor, null)
})
