import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { brief } from '../core/brief.ts'
import { get, search } from '../core/read.ts'
import { createEmptyPartitionState } from '../core/store.ts'
import type { ReadContext, RecordEntry, SearchQuery } from '../core/types.ts'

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
