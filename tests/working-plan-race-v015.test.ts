import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reducePropose } from '../core/reduce.ts'
import { createStore } from '../core/store.ts'
import type { BindingContext, ChangeInput, ProposeTransition } from '../core/types.ts'

const target = { space: 'project', project_id: 'demo' } as const
const now = '2026-12-25T13:00:00Z'
const until = '2026-12-26T00:00:00Z'
const change: ChangeInput = {
  kind: 'working_plan', stage: 'general', topic: 'fixture.relay', conditions: {},
  text: 'Trial', basis: 'Fixture', root_source_ids: ['fixture-source'], based_on: [],
  change_reason: 'Initial scope', next_step: 'Recheck the fixture',
}

function caller(host: string): BindingContext {
  return {
    host, actor_id: 'fixture-' + host, instance: 'fixture', producer: 'agent_direct',
    bound_project_id: target.project_id, session_role: 'main', main_session_verified: true,
  }
}

test('W01/W02/W05: race the same head, re-read, recheck and retry at the deadline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lm-relay-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = join(root, 'db')
  const store = createStore(db)
  await store.registerProject({ project_id: target.project_id, paths: [root], now })

  function submit(who: BindingContext, op: string, payload: ChangeInput, at = now) {
    return store.transactPartition<ProposeTransition['result']>(target, (view, aux) => {
      const tr = reducePropose(view.state, who, target, payload, op, {
        now: at, projectRegistered: aux.isProjectRegistered(target.project_id),
      })
      return tr.mutated
        ? { commit: true, mutation: { replaceState: tr.state }, value: tr.result }
        : { commit: false, value: tr.result }
    })
  }

  const start = await submit(caller('codex'), 'create', change)
  assert.ok('status' in start && start.status === 'recorded' && start.id)
  const replace = { ...change, replaces: { id: start.id, rev: 1 }, change_reason: 'Rechecked' }
  const peers = [caller('agy'), caller('dsh')] as const
  const attempts = await Promise.all(peers.map(who => submit(who, 'concurrent', replace)))
  const winner = attempts.findIndex(r => 'status' in r && r.status === 'recorded')
  assert.ok(winner === 0 || winner === 1)
  const other = winner === 0 ? 1 : 0
  const lost = attempts[other]!
  assert.ok('status' in lost && lost.status === 'conflict')
  assert.equal(lost.conflict_code, 'revision_mismatch')
  const second = await store.loadPartition(target)
  assert.equal(second.partition_rev, 3)
  assert.equal(Object.keys(second.operations).length, 2)
  assert.equal(second.records.at(-1)?.host, peers[winner].host)

  const latest = second.records.at(-1)!
  const retry = { ...replace, replaces: { id: latest.id, rev: latest.rev }, valid_until: until }
  const third = await submit(peers[other], 'recheck', retry)
  assert.ok('status' in third && third.status === 'recorded' && third.rev === 3)
  const saved = await store.loadPartition(target)
  assert.deepEqual(saved.records.map(r => [r.id, r.rev, r.status]), [
    [start.id, 1, 'superseded'], [start.id, 2, 'superseded'], [start.id, 3, 'normal'],
  ])
  assert.equal(saved.proposals.length, 0)
  assert.equal(Object.keys(saved.operations).length, 3)
  assert.equal(saved.partition_rev, 4)

  assert.deepEqual(await submit(peers[other], 'recheck', retry, until), third)
  const denied = await submit({ ...peers[other], session_role: 'subagent' }, 'recheck', retry, until)
  assert.ok('error' in denied && denied.error === 'unavailable')
  const implicit = await submit(peers[other], 'extend', {
    ...replace, replaces: { id: start.id, rev: 3 },
  }, until)
  assert.ok('status' in implicit && implicit.status === 'needs_input')
  assert.deepEqual(await createStore(db).loadPartition(target), saved)
})
