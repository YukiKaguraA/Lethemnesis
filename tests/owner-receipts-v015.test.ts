import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyOwnerPin } from '../core/reduce.ts'
import { createStore } from '../core/store.ts'
import {
  exportPortablePackage, readAndValidatePortableArchive, restorePortableArchive,
} from '../core/transfer.ts'
import type { OwnerPinInput } from '../core/types.ts'

const now = '2026-12-26T02:00:00Z'
const later = '2026-12-26T02:01:00Z'
const key = { space: 'project', project_id: 'lake-42' } as const
const sample = fileURLToPath(new URL('../portable/sample-v0.1.5/', import.meta.url))
const reader = fileURLToPath(new URL('../portable/read-v0.1.5.mjs', import.meta.url))

async function pinFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'lm-owner-check-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  const loaded = await restorePortableArchive(sample, source, { now })
  assert.ok(loaded.ok, loaded.message)
  const store = createStore(source)
  const state = await store.loadPartition(key)
  const input = {
    action: 'pin', id: 'D1', rev: 2, reviewer: 'fixture-reviewer',
    owner_operation_id: 'fixture-pin', expected_pinned: null,
    expected_partition_rev: state.partition_rev,
  } as const satisfies OwnerPinInput
  const first = applyOwnerPin(state, input, now)
  assert.ok(first.response.ok)
  assert.equal(first.mutated, true)
  await store.savePartition(key, first.state)
  return { root, input, store, saved: first.state, reply: first.response }
}

type Variant = 'clean' | 'pin-result' | 'decision-result' | 'stale-checksum'

async function archive(t: TestContext, variant: Variant) {
  const f = await pinFixture(t)
  const pkg = await exportPortablePackage(f.store, { project_id: key.project_id }, now)
  const body = JSON.parse(pkg.payloadJson)
  const manifest = JSON.parse(pkg.manifestJson)
  const ledger = body.partitions.projects[key.project_id].owner_actions
  if (variant === 'pin-result' || variant === 'stale-checksum') {
    const op = ledger[JSON.stringify([f.input.reviewer, f.input.owner_operation_id])]
    assert.equal(op.result.pinned.id, 'D1')
    op.result.pinned.id = 'D2'
  }
  if (variant === 'decision-result') {
    const op = ledger[JSON.stringify(['synthetic-owner', 'owner-op-approve-p5'])]
    assert.equal(op.action, 'approve')
    assert.equal(op.result.outcome, 'approved')
    op.result.outcome = 'rejected'
  }
  // Keep integrity checks valid so the negative cases reach semantic validation.
  const bytes = Buffer.from(JSON.stringify(body))
  manifest.member.bytes = bytes.length
  if (variant !== 'stale-checksum') {
    manifest.member.sha256 = createHash('sha256').update(bytes).digest('hex')
  }
  const dir = join(f.root, 'archive')
  const target = join(f.root, 'target')
  await mkdir(dir)
  await mkdir(target)
  await writeFile(join(dir, 'payload.json'), bytes)
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  return { ...f, dir, target }
}

function readStandalone(dir: string) {
  const result = spawnSync(process.execPath, [
    '--permission', '--allow-fs-read=' + reader, '--allow-fs-read=' + dir,
    reader, '--dir', dir, '--now', now,
  ], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result.status
}

test('D02: an actual pin survives export, restore and a retry of the original request', async t => {
  const { dir, target, input, saved, reply } = await archive(t, 'clean')
  assert.equal(readStandalone(dir), 0)
  const restored = await restorePortableArchive(dir, target, { now: later })
  assert.ok(restored.ok, restored.message)
  const recovered = await createStore(target).loadPartition(key)
  assert.deepEqual(recovered, saved)
  const retry = applyOwnerPin(recovered, input, later)
  assert.deepEqual(retry.response, { ...reply, replayed: true })
  assert.equal(retry.mutated, false)
  assert.deepEqual(retry.state, recovered)
})

for (const variant of ['stale-checksum', 'pin-result', 'decision-result'] as const) {
  test('D03: reject ' + variant + ' before writing the destination', async t => {
    const { dir, target } = await archive(t, variant)
    const standalone = readStandalone(dir)
    const preflight = await readAndValidatePortableArchive(dir)
    const restored = await restorePortableArchive(dir, target, { now: later })
    assert.deepEqual({
      standalone, preflight: preflight.ok, restored: restored.ok, entries: await readdir(target),
    }, { standalone: 2, preflight: false, restored: false, entries: [] })
  })
}

test('R01/L01: distinguish an exact retry from a changed partition precondition', async t => {
  const { saved, input, reply } = await pinFixture(t)
  const same = applyOwnerPin(saved, input, later)
  assert.deepEqual(same.response, { ...reply, replayed: true })
  assert.equal(same.mutated, false)

  for (const change of [{ id: 'D2' }, { expected_partition_rev: saved.partition_rev }]) {
    const changed = applyOwnerPin(saved, { ...input, ...change }, later)
    assert.equal(changed.mutated, false)
    assert.deepEqual(changed.state, saved)
    assert.ok(!changed.response.ok, 'same operation ID with different ' + Object.keys(change)[0])
    assert.equal(changed.response.conflict_code, 'operation_payload_mismatch')
  }
})
