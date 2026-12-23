import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('handoff example contains distinct evidence', () => {
  const sample = JSON.parse(readFileSync(new URL('../examples/handoff.json', import.meta.url), 'utf8'))
  assert.equal(sample.target.project_id, 'demo-a')
  assert.deepEqual(sample.writes.map((w: { operation_id: string }) => w.operation_id), ['op-2', 'op-3'])
  assert.deepEqual(
    sample.writes.map((w: { change: { root_source_ids: string[] } }) => w.change.root_source_ids),
    [['req-17'], ['R-42']],
  )
})
