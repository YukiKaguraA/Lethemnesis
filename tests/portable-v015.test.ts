import assert from 'node:assert/strict'
import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORTABLE_DIR = path.join(REPO_ROOT, 'portable')
const READER_SRC = path.join(PORTABLE_DIR, 'read-v0.1.5.mjs')
const FORMAT_DOC = path.join(PORTABLE_DIR, 'FORMAT-v0.1.5.md')
const SAMPLE_DIR = path.join(PORTABLE_DIR, 'sample-v0.1.5')
const SAMPLE_MANIFEST = path.join(SAMPLE_DIR, 'manifest.json')
const SAMPLE_PAYLOAD = path.join(SAMPLE_DIR, 'payload.json')

const D2_EXAMPLE_PAYLOAD_SHA256 = '03a38848933bb9ada3eb51a6cdf6e92f17d9d39025899b89eea9f1550c904e84'
const D2_EXAMPLE_PAYLOAD_BYTES = 670

interface PartitionSummaryOutput {
  readonly space: string
  readonly owner: string
  readonly partition_rev: number | null
  readonly current: readonly string[]
  readonly historical: readonly string[]
  readonly working_plans: ReadonlyArray<{
    readonly ref: string
    readonly plan_state: string
    readonly valid_until?: string
    readonly based_on: readonly string[]
  }>
  readonly pinned: { readonly id: string; readonly rev: number } | null
  readonly approved: readonly string[]
  readonly pending: readonly string[]
  readonly rejected: readonly string[]
  readonly operations: number
  readonly original_pending: number
  readonly owner_actions: number
  readonly pin_events: number
}

interface SummaryOutput {
  readonly mode: 'directory' | 'stdin'
  readonly schema_version: string
  readonly exported_at: string
  readonly evaluated_at: string
  readonly sha256: string
  readonly manifest_sha256?: string
  readonly payload_bytes?: number
  readonly requires_rebinding?: boolean
  readonly partitions: readonly PartitionSummaryOutput[]
}

interface RecordDetailOutput {
  readonly mode: 'directory' | 'stdin'
  readonly schema_version: string
  readonly exported_at: string
  readonly evaluated_at: string
  readonly sha256: string
  readonly record: Record<string, unknown>
  readonly derived_plan: {
    readonly plan_state: string
    readonly plan_state_reason?: string
    readonly current_maintainer: string
    readonly based_on_status: ReadonlyArray<Record<string, unknown>>
  } | null
  readonly based_on_status: ReadonlyArray<Record<string, unknown>> | null
  readonly review: Record<string, unknown> | null
  readonly review_lineage: ReadonlyArray<Record<string, unknown>>
  readonly withdrawal: Record<string, unknown> | null
  readonly receipt: Record<string, unknown> | null
  readonly owner_receipts: ReadonlyArray<Record<string, unknown>>
  readonly pin_events: ReadonlyArray<Record<string, unknown>>
}

function sha256Hex(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function setupIsolatedReader(): Promise<{
  readonly rootDir: string
  readonly readerDir: string
  readonly readerPath: string
}> {
  assert.ok(fs.existsSync(READER_SRC), 'missing portable/read-v0.1.5.mjs')
  const rootDir = await mkdtemp(path.join(tmpdir(), 'lethemnesis-portable-v015-'))
  const readerDir = path.join(rootDir, 'isolated-reader')
  await mkdir(readerDir, { recursive: true })
  const readerPath = path.join(readerDir, 'read-v0.1.5.mjs')
  fs.copyFileSync(READER_SRC, readerPath, fs.constants.COPYFILE_EXCL)
  assert.deepEqual(fs.readdirSync(readerDir), ['read-v0.1.5.mjs'])
  return { rootDir, readerDir, readerPath }
}

function runIsolated(
  readerDir: string,
  readerPath: string,
  args: readonly string[],
  options?: {
    readonly stdin?: Buffer | string
    readonly allowReadPaths?: readonly string[]
  },
): SpawnSyncReturns<string> {
  const allowReads = [readerPath, ...(options?.allowReadPaths ?? [])]
  const nodeArgs = [
    '--permission',
    ...allowReads.map((p) => `--allow-fs-read=${p}`),
    readerPath,
    ...args,
  ]
  return spawnSync(process.execPath, nodeArgs, {
    cwd: readerDir,
    input: options?.stdin,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
    env: {
      SystemRoot: process.env.SystemRoot ?? '',
      PATH: process.env.PATH ?? '',
      USERPROFILE: readerDir,
      HOME: readerDir,
    },
  })
}

function assertRefused(res: SpawnSyncReturns<string>, label: string): void {
  assert.equal(
    res.status,
    2,
    `Expected exit 2 for [${label}], got status=${String(res.status)} stderr=${res.stderr} stdout=${res.stdout}`,
  )
  assert.equal(res.stdout, '', `Expected empty stdout on failure for [${label}], got: ${res.stdout}`)
  assert.match(res.stderr, /archive refused \([a-z0-9-]+\)/i, `Expected concise refusal code for [${label}]`)
}

function makeD2CanonicalExampleFiles(): { readonly manifestJson: string; readonly payloadJson: string } {
  const payloadObj = {
    schema_version: '0.1.5',
    exported_at: '2026-12-25T00:00:00Z',
    scopes: {
      global: false,
      project_ids: ['demo'],
      personal_actor_ids: [],
    },
    projects: [
      {
        project_id: 'demo',
      },
    ],
    partitions: {
      projects: {
        demo: {
          schema_version: '0.1.5',
          space: 'project',
          project_id: 'demo',
          partition_rev: 1,
          next_record_seq: 1,
          next_proposal_seq: 1,
          records: [],
          proposals: [],
          operations: {},
          owner_actions: {},
          pinned: null,
          pin_history: [],
        },
      },
      personal: {},
    },
  }
  const payloadJson = `${JSON.stringify(payloadObj, null, 2)}\n`
  const manifestObj = {
    schema_version: '0.1.5',
    generator: {
      name: 'D2 synthetic fixture',
      version: '1',
    },
    exported_at: '2026-12-25T00:00:00Z',
    scopes: {
      global: false,
      project_ids: ['demo'],
      personal_actor_ids: [],
    },
    member: {
      path: 'payload.json',
      bytes: D2_EXAMPLE_PAYLOAD_BYTES,
      sha256: D2_EXAMPLE_PAYLOAD_SHA256,
    },
    partitions: [
      {
        partition_key: {
          space: 'project',
          project_id: 'demo',
        },
        partition_rev: 1,
        record_versions: 0,
        record_statuses: {
          normal: 0,
          confirmed: 0,
          superseded: 0,
          withdrawn: 0,
        },
        proposal_statuses: {
          pending: 0,
          approved: 0,
          rejected: 0,
        },
        operations: 0,
        owner_actions: 0,
        pin_events: 0,
      },
    ],
    missing: [],
    excluded: ['local_mappings', 'live_urls', 'caches'],
    requires_rebinding: true,
  }
  const manifestJson = `${JSON.stringify(manifestObj, null, 2)}\n`
  return { manifestJson, payloadJson }
}

function makeLegacyV01Bundle(): Record<string, unknown> {
  return {
    schema_version: '0.1',
    exported_at: '2026-12-24T22:55:56.719Z',
    scopes: {
      global: false,
      project_ids: ['lake-42'],
      personal_actor_ids: [],
    },
    projects: [
      {
        project_id: 'lake-42',
        display_name: 'Synthetic legacy lake-42',
      },
    ],
    partitions: {
      projects: {
        'lake-42': {
          schema_version: '0.1',
          space: 'project',
          project_id: 'lake-42',
          next_record_seq: 3,
          next_proposal_seq: 2,
          records: [
            {
              actor_id: 'fixture-a',
              host: 'codex',
              instance: 'fixture-codex',
              producer: 'agent_direct',
              id: 'D1',
              rev: 1,
              space: 'project',
              project_id: 'lake-42',
              created_at: '2026-12-24T20:00:00.000Z',
              updated_at: '2026-12-24T20:00:00.000Z',
              operation_id: 'seed:D1@1',
              conclusion_category: 'decision',
              conclusion_key:
                '{"conclusion_category":"decision","conditions":{},"project_id":"lake-42","space":"project","topic":"legacy.seed"}',
              supporting_bases: [],
              reviewer: 'synthetic-owner',
              confirmed_at: '2026-12-24T20:00:00.000Z',
              contributors: [
                {
                  actor_id: 'fixture-a',
                  host: 'codex',
                  instance: 'fixture-codex',
                  producer: 'agent_direct',
                  basis: 'Synthetic seed basis S-0',
                  root_source_ids: ['S-0'],
                  timestamp: '2026-12-24T20:00:00.000Z',
                },
              ],
              kind: 'decision',
              stage: 'planned',
              topic: 'legacy.seed',
              text: 'Seeded legacy decision text',
              basis: 'Synthetic seed basis S-0',
              root_source_ids: ['S-0'],
              conditions: {},
              status: 'confirmed',
            },
            {
              actor_id: 'fixture-b',
              host: 'agy',
              instance: 'fixture-agy',
              producer: 'agent_direct',
              id: 'R2',
              rev: 1,
              space: 'project',
              project_id: 'lake-42',
              created_at: '2026-12-24T21:00:00.000Z',
              updated_at: '2026-12-24T21:00:00.000Z',
              operation_id: 'op-obs-1',
              supporting_bases: [],
              contributors: [
                {
                  actor_id: 'fixture-b',
                  host: 'agy',
                  instance: 'fixture-agy',
                  producer: 'agent_direct',
                  basis: 'Synthetic test run T-42',
                  root_source_ids: ['T-42'],
                  timestamp: '2026-12-24T21:00:00.000Z',
                },
              ],
              kind: 'observation',
              stage: 'tested',
              topic: 'legacy.test',
              text: 'Tested on synthetic build 42',
              basis: 'Synthetic test run T-42',
              root_source_ids: ['T-42'],
              conditions: { build: '42', environment: 'test' },
              status: 'normal',
            },
          ],
          proposals: [
            {
              actor_id: 'fixture-a',
              host: 'codex',
              instance: 'fixture-codex',
              producer: 'agent_direct',
              id: 'P1',
              candidate_rev: 1,
              status: 'pending',
              space: 'project',
              project_id: 'lake-42',
              created_at: '2026-12-24T22:00:00.000Z',
              updated_at: '2026-12-24T22:00:00.000Z',
              operation_id: 'op-prop-1',
              conclusion_category: 'decision',
              conclusion_key:
                '{"conclusion_category":"decision","conditions":{},"project_id":"lake-42","space":"project","topic":"legacy.next"}',
              scope_upgraded: false,
              reasons: ['decision_change'],
              supporting_bases: [],
              contributors: [
                {
                  actor_id: 'fixture-a',
                  host: 'codex',
                  instance: 'fixture-codex',
                  producer: 'agent_direct',
                  basis: 'Synthetic proposal basis P-0',
                  root_source_ids: ['P-0'],
                  timestamp: '2026-12-24T22:00:00.000Z',
                },
              ],
              change: {
                kind: 'decision',
                stage: 'planned',
                topic: 'legacy.next',
                text: 'Pending decision candidate',
                basis: 'Synthetic proposal basis P-0',
                root_source_ids: ['P-0'],
              },
            },
          ],
          operations: {
            '["fixture-b","agy","fixture-agy","op-obs-1"]': {
              operation_id: 'op-obs-1',
              actor_id: 'fixture-b',
              host: 'agy',
              instance: 'fixture-agy',
              recorded_at: '2026-12-24T21:00:00.000Z',
              payload_hash: 'a'.repeat(64),
              result: {
                status: 'recorded',
                id: 'R2',
                rev: 1,
                reasons: [],
              },
            },
            '["fixture-a","codex","fixture-codex","op-prop-1"]': {
              operation_id: 'op-prop-1',
              actor_id: 'fixture-a',
              host: 'codex',
              instance: 'fixture-codex',
              recorded_at: '2026-12-24T22:00:00.000Z',
              payload_hash: 'b'.repeat(64),
              result: {
                status: 'pending',
                id: 'P1',
                candidate_rev: 1,
                reasons: ['decision_change'],
              },
            },
          },
        },
      },
      personal: {},
    },
  }
}

function recomputeManifestForPayload(
  baseManifest: Record<string, unknown>,
  payloadObj: Record<string, unknown>,
): { readonly manifestRaw: Buffer; readonly payloadRaw: Buffer } {
  const payloadRaw = Buffer.from(`${JSON.stringify(payloadObj, null, 2)}\n`, 'utf8')
  const scopes = payloadObj['scopes'] as {
    readonly global: boolean
    readonly project_ids: readonly string[]
    readonly personal_actor_ids: readonly string[]
  }
  const partitionsObj = payloadObj['partitions'] as {
    readonly global?: Record<string, unknown>
    readonly projects: Readonly<Record<string, Record<string, unknown>>>
    readonly personal: Readonly<Record<string, Record<string, unknown>>>
  }

  const manifestPartitions: Array<Record<string, unknown>> = []
  const entries: Array<[Record<string, unknown>, Record<string, unknown>]> = []
  if (scopes.global && partitionsObj.global) {
    entries.push([{ space: 'global' }, partitionsObj.global])
  }
  for (const pid of scopes.project_ids) {
    const pState = partitionsObj.projects[pid]
    if (pState) entries.push([{ space: 'project', project_id: pid }, pState])
  }
  for (const aid of scopes.personal_actor_ids) {
    const pState = partitionsObj.personal[aid]
    if (pState) entries.push([{ space: 'personal', actor_id: aid }, pState])
  }

  for (const [pkey, state] of entries) {
    const records = (state['records'] as ReadonlyArray<Record<string, unknown>>) ?? []
    const proposals = (state['proposals'] as ReadonlyArray<Record<string, unknown>>) ?? []
    const operations = (state['operations'] as Record<string, unknown>) ?? {}
    const ownerActions = (state['owner_actions'] as Record<string, unknown>) ?? {}
    const pinHistory = (state['pin_history'] as ReadonlyArray<unknown>) ?? []
    const recStatuses = { normal: 0, confirmed: 0, superseded: 0, withdrawn: 0 }
    for (const r of records) {
      const st = r['status'] as keyof typeof recStatuses
      if (st in recStatuses) recStatuses[st] += 1
    }
    const propStatuses = { pending: 0, approved: 0, rejected: 0 }
    for (const p of proposals) {
      const st = p['status'] as keyof typeof propStatuses
      if (st in propStatuses) propStatuses[st] += 1
    }
    manifestPartitions.push({
      partition_key: pkey,
      partition_rev: state['partition_rev'],
      record_versions: records.length,
      record_statuses: recStatuses,
      proposal_statuses: propStatuses,
      operations: Object.keys(operations).length,
      owner_actions: Object.keys(ownerActions).length,
      pin_events: Array.isArray(state['pin_history']) ? pinHistory.length : 0,
    })
  }

  const nextManifest = {
    ...baseManifest,
    exported_at: payloadObj['exported_at'],
    scopes,
    member: {
      path: 'payload.json',
      bytes: payloadRaw.byteLength,
      sha256: sha256Hex(payloadRaw),
    },
    partitions: manifestPartitions,
  }
  const manifestRaw = Buffer.from(`${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8')
  return { manifestRaw, payloadRaw }
}

test('portable deliverables have zero external imports and zero personal/host leaks', () => {
  for (const file of [READER_SRC, FORMAT_DOC, SAMPLE_MANIFEST, SAMPLE_PAYLOAD]) {
    assert.ok(fs.existsSync(file), `Expected deliverable to exist: ${path.basename(file)}`)
    const content = fs.readFileSync(file, 'utf8')
    const profile = path.basename(homedir())
    if (profile.length >= 4 && !/^(?:user|root|home|test|admin|runner)$/i.test(profile)) {
      assert.ok(!content.includes(profile), `Personal user ID leak in ${path.basename(file)}`)
    }
    assert.ok(!/[A-Za-z]:\\Users\\/i.test(content), `Windows user path leak in ${path.basename(file)}`)
    assert.ok(!/[A-Za-z]:\\(?:PluginDev|Codex|Antigravity)/i.test(content), `Workspace path leak in ${path.basename(file)}`)
  }

  const readerCode = fs.readFileSync(READER_SRC, 'utf8')
  const imports = [...readerCode.matchAll(/\b(?:import|from)\s+['"]([^'"]+)['"]/g)].map((m) => m[1] ?? '')
  assert.ok(imports.length > 0, 'Expected ESM built-in imports in read-v0.1.5.mjs')
  const allowedBuiltins = new Set(['node:fs', 'node:path', 'node:crypto', 'node:util'])
  for (const spec of imports) {
    assert.ok(allowedBuiltins.has(spec), `Forbidden import "${spec}" in standalone read-v0.1.5.mjs`)
  }
  assert.ok(!/\brequire\s*\(/.test(readerCode), 'Unexpected CommonJS require() in read-v0.1.5.mjs')
})

test('isolated read-v0.1.5.mjs verifies sample-v0.1.5 in --dir, --now, stdin, and --record modes', async (t) => {
  const { rootDir, readerDir, readerPath } = await setupIsolatedReader()
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  const copiedSampleDir = path.join(rootDir, 'sample-copy')
  await cp(SAMPLE_DIR, copiedSampleDir, { recursive: true })
  const manifestBytes = fs.readFileSync(path.join(copiedSampleDir, 'manifest.json'))
  const payloadBytes = fs.readFileSync(path.join(copiedSampleDir, 'payload.json'))
  const expectedManifestSha = sha256Hex(manifestBytes)
  const expectedPayloadSha = sha256Hex(payloadBytes)

  // 1. Directory summary mode with --sha256 verifying manifest.json
  const sumRes = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--sha256', expectedManifestSha],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(sumRes.status, 0, sumRes.stderr)
  const summary = JSON.parse(sumRes.stdout) as SummaryOutput
  assert.equal(summary.mode, 'directory')
  assert.equal(summary.schema_version, '0.1.5')
  assert.equal(summary.manifest_sha256, expectedManifestSha)
  assert.equal(summary.sha256, expectedPayloadSha)
  assert.equal(summary.payload_bytes, payloadBytes.byteLength)
  assert.equal(summary.partitions.length, 1)

  const part = summary.partitions[0]
  assert.ok(part)
  assert.equal(part.space, 'project')
  assert.equal(part.owner, 'lake-42')
  assert.equal(part.pinned, null)
  assert.equal(part.pin_events, 2)
  assert.ok(part.owner_actions >= 5)
  assert.ok(part.operations >= 4)

  // Summary must NOT leak sensitive text bodies
  const rawPayloadObj = JSON.parse(payloadBytes.toString('utf8')) as {
    readonly partitions: {
      readonly projects: {
        readonly 'lake-42': {
          readonly records: ReadonlyArray<{ readonly text: string }>
        }
      }
    }
  }
  for (const rec of rawPayloadObj.partitions.projects['lake-42'].records) {
    assert.ok(
      !sumRes.stdout.includes(rec.text),
      `Default summary output must not expose record text body: "${rec.text}"`,
    )
  }

  // Verify working_plans derived states at exported_at: current, needs_recheck, concluded
  const planStates = new Map(part.working_plans.map((wp) => [wp.ref, wp.plan_state]))
  assert.ok([...planStates.values()].includes('current'), 'Expected an active current working_plan')
  assert.ok([...planStates.values()].includes('needs_recheck'), 'Expected a needs_recheck working_plan')
  assert.ok([...planStates.values()].includes('concluded'), 'Expected a concluded working_plan')

  // 2. --now past valid_until derives expired without touching disk
  const futureRes = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--now', '2028-01-01T00:00:00Z'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(futureRes.status, 0, futureRes.stderr)
  const futureSummary = JSON.parse(futureRes.stdout) as SummaryOutput
  const futurePart = futureSummary.partitions[0]
  assert.ok(futurePart)
  assert.ok(
    futurePart.working_plans.some((wp) => wp.plan_state === 'expired'),
    'Expected working_plan with valid_until to become expired at future --now',
  )

  // 3. Stdin mode on 0.1.5 payload.json
  const stdinRes = runIsolated(readerDir, readerPath, ['--sha256', expectedPayloadSha], {
    stdin: payloadBytes,
  })
  assert.equal(stdinRes.status, 0, stdinRes.stderr)
  const stdinSummary = JSON.parse(stdinRes.stdout) as SummaryOutput
  assert.equal(stdinSummary.mode, 'stdin')
  assert.equal(stdinSummary.sha256, expectedPayloadSha)

  // 4. --record detail checks across D1@1 -> D1@2, R3@1 (reopen -> pin -> withdraw), R1@1 (needs_recheck), owner_correct
  const d1v1Res = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', 'D1', '1'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(d1v1Res.status, 0, d1v1Res.stderr)
  const d1v1 = JSON.parse(d1v1Res.stdout) as RecordDetailOutput
  assert.equal(d1v1.record['status'], 'superseded')
  assert.deepEqual(d1v1.record['superseded_by'], { id: 'D1', rev: 2 })

  const d1v2Res = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', 'D1', '2'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(d1v2Res.status, 0, d1v2Res.stderr)
  const d1v2 = JSON.parse(d1v2Res.stdout) as RecordDetailOutput
  assert.equal(d1v2.record['status'], 'confirmed')
  assert.deepEqual(d1v2.record['replaces'], { id: 'D1', rev: 1 })

  // Withdrawn R3@1 from P1 (rejected) -> P2 (owner_reopen -> approved) -> W3 (pin) -> P3 (owner_withdraw)
  const r3Res = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', 'R3', '1'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(r3Res.status, 0, r3Res.stderr)
  const r3 = JSON.parse(r3Res.stdout) as RecordDetailOutput
  assert.equal(r3.record['status'], 'withdrawn')
  assert.equal(r3.review?.['id'], 'P2')
  assert.equal(r3.review?.['origin'], 'owner_reopen')
  assert.equal(r3.withdrawal?.['id'], 'P3')
  assert.equal(r3.withdrawal?.['origin'], 'owner_withdraw')
  assert.ok(r3.review_lineage.some((item) => item['id'] === 'P1' && item['status'] === 'rejected'))
  assert.equal(r3.pin_events.length, 2)
  assert.equal(r3.pin_events[0]?.['action'], 'pin')
  assert.equal(r3.pin_events[0]?.['owner_action_id'], 'W3')
  assert.equal(r3.pin_events[1]?.['action'], 'auto_unpin_on_withdraw')

  // Working plan whose based_on D1@1 became needs_recheck
  const recheckPlanRef = part.working_plans.find((wp) => wp.plan_state === 'needs_recheck')?.ref
  assert.ok(recheckPlanRef)
  const [recheckId, recheckRev] = recheckPlanRef.split('@')
  assert.ok(recheckId && recheckRev)
  const wpRes = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', recheckId, recheckRev],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(wpRes.status, 0, wpRes.stderr)
  const wpDetail = JSON.parse(wpRes.stdout) as RecordDetailOutput
  assert.equal(wpDetail.derived_plan?.plan_state, 'needs_recheck')
  assert.ok(
    wpDetail.based_on_status?.some(
      (b) => b['id'] === 'D1' && b['rev'] === 1 && b['state'] === 'superseded' && b['latest_confirmed_rev'] === 2,
    ),
  )

  // Concluded cross-agent working_plan chain R4@1 -> R4@2
  const r4Res = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', 'R4', '2'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(r4Res.status, 0, r4Res.stderr)
  const r4Detail = JSON.parse(r4Res.stdout) as RecordDetailOutput
  assert.equal(r4Detail.derived_plan?.plan_state, 'concluded')
  assert.equal(r4Detail.derived_plan?.current_maintainer, 'fixture-b')

  // Owner-corrected confirmed record D2@2 via P4 (owner_correct, owner_edit: true)
  const d2Res = runIsolated(
    readerDir,
    readerPath,
    ['--dir', copiedSampleDir, '--record', 'project', 'lake-42', 'D2', '2'],
    { allowReadPaths: [copiedSampleDir] },
  )
  assert.equal(d2Res.status, 0, d2Res.stderr)
  const d2Detail = JSON.parse(d2Res.stdout) as RecordDetailOutput
  assert.equal(d2Detail.record['status'], 'confirmed')
  assert.equal(d2Detail.record['owner_edit'], true)
  assert.equal(d2Detail.record['actor_id'], 'fixture-a')
  assert.equal(d2Detail.review?.['id'], 'P4')
  assert.equal(d2Detail.review?.['origin'], 'owner_correct')
  assert.deepEqual(d2Detail.review?.['corrected_from'], { id: 'D2', rev: 1 })
})

test('isolated read-v0.1.5.mjs verifies D2 canonical empty 0.1.5 example archive pair', async (t) => {
  const { rootDir, readerDir, readerPath } = await setupIsolatedReader()
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  const d2Dir = path.join(rootDir, 'd2-example')
  await mkdir(d2Dir, { recursive: true })
  const { manifestJson, payloadJson } = makeD2CanonicalExampleFiles()
  const payloadBuf = Buffer.from(payloadJson, 'utf8')
  assert.equal(payloadBuf.byteLength, D2_EXAMPLE_PAYLOAD_BYTES)
  assert.equal(sha256Hex(payloadBuf), D2_EXAMPLE_PAYLOAD_SHA256)

  await writeFile(path.join(d2Dir, 'manifest.json'), manifestJson, 'utf8')
  await writeFile(path.join(d2Dir, 'payload.json'), payloadBuf)

  const res = runIsolated(readerDir, readerPath, ['--dir', d2Dir], {
    allowReadPaths: [d2Dir],
  })
  assert.equal(res.status, 0, res.stderr)
  const out = JSON.parse(res.stdout) as SummaryOutput
  assert.equal(out.schema_version, '0.1.5')
  assert.equal(out.sha256, D2_EXAMPLE_PAYLOAD_SHA256)
  assert.equal(out.payload_bytes, D2_EXAMPLE_PAYLOAD_BYTES)
  assert.equal(out.partitions.length, 1)
  assert.equal(out.partitions[0]?.owner, 'demo')
  assert.equal(out.partitions[0]?.partition_rev, 1)
})

test('isolated read-v0.1.5.mjs preserves legacy 0.1 stdin compatibility and strips legacy 0.1 review_url only', async (t) => {
  const { rootDir, readerDir, readerPath } = await setupIsolatedReader()
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  const legacy = makeLegacyV01Bundle()
  const legacyPart = (
    (legacy['partitions'] as Record<string, unknown>)['projects'] as Record<string, Record<string, unknown>>
  )['lake-42']!
  const legacyOps = legacyPart['operations'] as Record<string, Record<string, unknown>>
  const pendingOpResult = legacyOps['["fixture-a","codex","fixture-codex","op-prop-1"]']!['result'] as Record<
    string,
    unknown
  >
  // Construct legacy loopback review link dynamically so no literal loopback URL lives in repo text
  const legacyLoopback = ['http:', '', '127.0.0.1:4312', '?proposal=P1'].join('/')
  pendingOpResult['review_url'] = legacyLoopback

  const raw = Buffer.from(JSON.stringify(legacy), 'utf8')
  const sumRes = runIsolated(readerDir, readerPath, ['--sha256', sha256Hex(raw)], { stdin: raw })
  assert.equal(sumRes.status, 0, sumRes.stderr)
  const out = JSON.parse(sumRes.stdout) as SummaryOutput
  assert.equal(out.schema_version, '0.1')
  assert.deepEqual(out.partitions[0]?.current, ['D1@1', 'R2@1'])
  assert.deepEqual(out.partitions[0]?.pending, ['P1'])
  assert.ok(!sumRes.stdout.includes('review_url'))

  const seedRes = runIsolated(readerDir, readerPath, ['--record', 'project', 'lake-42', 'D1', '1'], {
    stdin: raw,
  })
  assert.equal(seedRes.status, 0, seedRes.stderr)
  const seedDetail = JSON.parse(seedRes.stdout) as RecordDetailOutput
  assert.equal(seedDetail.record['status'], 'confirmed')
  assert.equal(seedDetail.review, null)
  assert.equal(seedDetail.receipt, null)
})

test('D03 negative corruption matrix: every bad archive or broken invariant exits 2 with empty stdout', async (t) => {
  const { rootDir, readerDir, readerPath } = await setupIsolatedReader()
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true })
  })

  const baseManifest = JSON.parse(fs.readFileSync(SAMPLE_MANIFEST, 'utf8')) as Record<string, unknown>
  const basePayload = JSON.parse(fs.readFileSync(SAMPLE_PAYLOAD, 'utf8')) as Record<string, unknown>

  let caseSeq = 0
  async function runDirCase(
    label: string,
    mutate: (dir: string, manifest: Record<string, unknown>, payload: Record<string, unknown>) => Promise<void> | void,
    extraArgs: readonly string[] = [],
  ): Promise<void> {
    caseSeq += 1
    const dir = path.join(rootDir, `bad-dir-${String(caseSeq)}`)
    await mkdir(dir, { recursive: true })
    const manifestClone = structuredClone(baseManifest)
    const payloadClone = structuredClone(basePayload)
    const synced = recomputeManifestForPayload(manifestClone, payloadClone)
    await writeFile(path.join(dir, 'manifest.json'), synced.manifestRaw)
    await writeFile(path.join(dir, 'payload.json'), synced.payloadRaw)
    await mutate(dir, JSON.parse(synced.manifestRaw.toString('utf8')), payloadClone)
    const res = runIsolated(readerDir, readerPath, ['--dir', dir, ...extraArgs], {
      allowReadPaths: [dir],
    })
    assertRefused(res, label)
  }

  async function runPayloadMutationCase(
    label: string,
    mutatePayload: (payload: Record<string, unknown>, projectState: Record<string, unknown>) => void,
  ): Promise<void> {
    await runDirCase(label, async (dir, manifest, payload) => {
      const partitions = payload['partitions'] as { projects: Record<string, Record<string, unknown>> }
      const projectState = partitions.projects['lake-42']!
      mutatePayload(payload, projectState)
      const { manifestRaw, payloadRaw } = recomputeManifestForPayload(manifest, payload)
      await writeFile(path.join(dir, 'manifest.json'), manifestRaw)
      await writeFile(path.join(dir, 'payload.json'), payloadRaw)
    })
  }

  // 1. Bad --sha256 on --dir and stdin
  await runDirCase('bad-cli-manifest-sha256', () => {}, ['--sha256', '0'.repeat(64)])
  assertRefused(
    runIsolated(readerDir, readerPath, ['--sha256', 'f'.repeat(64)], {
      stdin: fs.readFileSync(SAMPLE_PAYLOAD),
    }),
    'bad-cli-stdin-sha256',
  )

  // 2. Wrong member.sha256, wrong member.bytes, wrong member.path
  await runDirCase('wrong-member-sha256', async (dir, manifest) => {
    const member = manifest['member'] as Record<string, unknown>
    member['sha256'] = 'e'.repeat(64)
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })
  await runDirCase('wrong-member-bytes', async (dir, manifest) => {
    const member = manifest['member'] as Record<string, unknown>
    member['bytes'] = (member['bytes'] as number) + 1
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })
  await runDirCase('wrong-member-path-traversal', async (dir, manifest) => {
    const member = manifest['member'] as Record<string, unknown>
    member['path'] = '../payload.json'
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })

  // 3. Extra file in archive directory / missing manifest.json
  await runDirCase('extra-file-in-archive-dir', async (dir) => {
    await writeFile(path.join(dir, 'extra.json'), '{}', 'utf8')
  })
  await runDirCase('missing-manifest-in-archive-dir', async (dir) => {
    await rm(path.join(dir, 'manifest.json'))
  })

  // 4. UTF-8 BOM and invalid UTF-8 bytes
  await runDirCase('utf8-bom-in-payload', async (dir) => {
    const raw = fs.readFileSync(path.join(dir, 'payload.json'))
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw])
    await writeFile(path.join(dir, 'payload.json'), withBom)
  })
  assertRefused(
    runIsolated(readerDir, readerPath, [], { stdin: Buffer.from([0x7b, 0xff, 0xfe, 0x7d]) }),
    'invalid-utf8-bytes-on-stdin',
  )

  // 5. Duplicate JSON keys in raw bytes (plain & Unicode-escaped) and prototype pollution keys
  await runDirCase('duplicate-key-in-manifest-raw-bytes', async (dir) => {
    const raw = fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')
    const dup = raw.replace('"requires_rebinding": true', '"requires_rebinding": false,\n  "requires_rebinding": true')
    await writeFile(path.join(dir, 'manifest.json'), dup, 'utf8')
  })
  assertRefused(
    runIsolated(readerDir, readerPath, [], {
      stdin: fs.readFileSync(SAMPLE_PAYLOAD, 'utf8').replace(
        '"schema_version": "0.1.5"',
        '"schema_version": "0.1.5",\n  "\\u0073chema_version": "0.1.5"',
      ),
    }),
    'unicode-escaped-duplicate-key-in-payload',
  )
  assertRefused(
    runIsolated(readerDir, readerPath, [], {
      stdin: '{"schema_version":"0.1.5","__proto__":{}}',
    }),
    'prototype-pollution-key-in-raw-json',
  )

  // 6. Wrong schema_version & missing partition
  await runDirCase('wrong-manifest-schema-version', async (dir, manifest) => {
    manifest['schema_version'] = '0.2.0'
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest))
  })
  await runDirCase('missing-partition-in-payload', async (dir, manifest, payload) => {
    const scopes = payload['scopes'] as { project_ids: string[] }
    scopes.project_ids.push('missing-proj')
    const payloadRaw = Buffer.from(JSON.stringify(payload, null, 2))
    const member = manifest['member'] as Record<string, unknown>
    member['bytes'] = payloadRaw.byteLength
    member['sha256'] = sha256Hex(payloadRaw)
    const mScopes = manifest['scopes'] as { project_ids: string[] }
    mScopes.project_ids.push('missing-proj')
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    await writeFile(path.join(dir, 'payload.json'), payloadRaw)
  })
  await runDirCase('windows-reserved-partition-id', async (dir, manifest, payload) => {
    const scopes = payload['scopes'] as { personal_actor_ids: string[] }
    scopes.personal_actor_ids.push('CON')
    const partitions = payload['partitions'] as { personal: Record<string, unknown> }
    partitions.personal['CON'] = {
      schema_version: '0.1.5',
      space: 'personal',
      owner_actor_id: 'CON',
      partition_rev: 1,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
      owner_actions: {},
    }
    const synced = recomputeManifestForPayload(manifest, payload)
    await writeFile(path.join(dir, 'manifest.json'), synced.manifestRaw)
    await writeFile(path.join(dir, 'payload.json'), synced.payloadRaw)
  })

  // 7. Wrong status counts & partition_rev in manifest.json
  for (const field of ['partition_rev', 'record_versions', 'operations', 'owner_actions', 'pin_events'] as const) {
    await runDirCase(`wrong-manifest-count-${field}`, async (dir, manifest) => {
      const p0 = (manifest['partitions'] as Array<Record<string, unknown>>)[0]!
      p0[field] = (p0[field] as number) + 1
      await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
    })
  }
  await runDirCase('wrong-manifest-record-status-breakdown', async (dir, manifest) => {
    const p0 = (manifest['partitions'] as Array<Record<string, unknown>>)[0]!
    const rs = p0['record_statuses'] as Record<string, number>
    rs['normal'] = (rs['normal'] ?? 0) + 1
    rs['confirmed'] = Math.max(0, (rs['confirmed'] ?? 1) - 1)
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })
  await runDirCase('wrong-manifest-proposal-status-breakdown', async (dir, manifest) => {
    const p0 = (manifest['partitions'] as Array<Record<string, unknown>>)[0]!
    const ps = p0['proposal_statuses'] as Record<string, number>
    ps['pending'] = (ps['pending'] ?? 0) + 1
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })

  // 8. Broken revision chain
  await runPayloadMutationCase('broken-revision-chain-gap', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const d1v2 = records.find((r) => r['id'] === 'D1' && r['rev'] === 2)!
    const d1v1 = records.find((r) => r['id'] === 'D1' && r['rev'] === 1)!
    d1v2['rev'] = 3
    ;(d1v1['superseded_by'] as Record<string, unknown>)['rev'] = 3
  })

  // 9. Duplicate active conclusion_key
  await runPayloadMutationCase('duplicate-active-conclusion-key', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const d1v2 = records.find((r) => r['id'] === 'D1' && r['rev'] === 2)!
    const clone = structuredClone(d1v2)
    clone['id'] = 'D99'
    clone['rev'] = 1
    delete clone['replaces']
    delete clone['proposal_id']
    clone['operation_id'] = 'seed:D99@1'
    records.push(clone)
  })

  // 10. Forked working_plan key across two different record IDs (including whitespace & condition key order)
  await runPayloadMutationCase('forked-working-plan-key-across-two-ids', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const operations = state['operations'] as Record<string, unknown>
    const wp = records.find((r) => r['kind'] === 'working_plan' && r['rev'] === 1 && r['status'] === 'normal')!
    const forked = structuredClone(wp)
    forked['id'] = 'R99'
    forked['topic'] = `  ${String(wp['topic'])}  `
    // Reverse condition key insertion order to verify canonical normalization catches it
    const origCond = wp['conditions'] as Record<string, unknown>
    const reversedCond: Record<string, unknown> = {}
    for (const k of Object.keys(origCond).reverse()) {
      reversedCond[k] = typeof origCond[k] === 'string' ? ` ${origCond[k]} ` : origCond[k]
    }
    forked['conditions'] = reversedCond
    forked['operation_id'] = 'op-forked-wp'
    records.push(forked)
    operations[
      JSON.stringify([forked['actor_id'], forked['host'], forked['instance'], 'op-forked-wp'])
    ] = {
      operation_id: 'op-forked-wp',
      actor_id: forked['actor_id'],
      host: forked['host'],
      instance: forked['instance'],
      recorded_at: forked['created_at'],
      payload_hash: 'c'.repeat(64),
      result: { status: 'recorded', id: 'R99', rev: 1, reasons: [] },
    }
  })

  // 11. working_plan with forbidden conditions.blocked
  await runPayloadMutationCase('working-plan-with-blocked-condition', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const wp = records.find((r) => r['kind'] === 'working_plan' && r['status'] === 'normal')!
    ;(wp['conditions'] as Record<string, unknown>)['blocked'] = true
  })

  // 12. Forged owner_* proposal without owner_actions receipt
  await runPayloadMutationCase('forged-owner-reopen-without-owner-receipt', (_payload, state) => {
    const proposals = state['proposals'] as Array<Record<string, unknown>>
    const p2 = proposals.find((p) => p['origin'] === 'owner_reopen')!
    p2['owner_action_id'] = 'W-NONEXISTENT'
  })

  // 13. owner_* proposal carrying fabricated agent operation_id
  await runPayloadMutationCase('owner-proposal-with-fabricated-operation-id', (_payload, state) => {
    const proposals = state['proposals'] as Array<Record<string, unknown>>
    const p2 = proposals.find((p) => p['origin'] === 'owner_reopen')!
    p2['operation_id'] = 'fabricated-agent-op'
  })

  // 14. reopened_from cycle
  await runPayloadMutationCase('reopened-from-cycle', (_payload, state) => {
    const proposals = state['proposals'] as Array<Record<string, unknown>>
    const p1 = proposals.find((p) => p['id'] === 'P1')!
    const p2 = proposals.find((p) => p['id'] === 'P2')!
    // Turn P1 into an owner_reopen pointing back to P2 while P2 points to P1
    delete p1['operation_id']
    p1['origin'] = 'owner_reopen'
    p1['owner_action_id'] = p2['owner_action_id']
    p1['owner_initiated_by'] = p2['owner_initiated_by']
    p1['reopened_from'] = { proposal_id: 'P2', candidate_rev: 1 }
    p2['status'] = 'rejected'
    delete p2['resulting_record_id']
    delete p2['resulting_rev']
  })

  // 15. corrected_from cycle
  await runPayloadMutationCase('corrected-from-self-cycle', (_payload, state) => {
    const proposals = state['proposals'] as Array<Record<string, unknown>>
    const pCorr = proposals.find((p) => p['origin'] === 'owner_correct')!
    if (pCorr['status'] === 'approved') {
      pCorr['corrected_from'] = {
        id: pCorr['resulting_record_id'],
        rev: pCorr['resulting_rev'],
        proposal_id: pCorr['id'],
      }
    } else {
      pCorr['corrected_from'] = { id: 'MISSING', rev: 1 }
    }
  })

  // 16. pinned pointing to superseded, withdrawn, and preference records
  await runPayloadMutationCase('pinned-pointing-to-superseded-record', (_payload, state) => {
    state['pinned'] = { id: 'D1', rev: 1 }
  })
  await runPayloadMutationCase('pinned-pointing-to-withdrawn-record', (_payload, state) => {
    state['pinned'] = { id: 'R3', rev: 1 }
  })
  await runPayloadMutationCase('pinned-pointing-to-preference-record', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    records.push({
      actor_id: 'fixture-a',
      host: 'codex',
      instance: 'fixture-codex',
      producer: 'agent_direct',
      id: 'PRF1',
      rev: 1,
      space: 'project',
      project_id: 'lake-42',
      created_at: '2026-12-25T10:00:00Z',
      updated_at: '2026-12-25T10:00:00Z',
      operation_id: 'seed:PRF1@1',
      conclusion_category: 'preference',
      conclusion_key:
        '{"conclusion_category":"preference","conditions":{},"project_id":"lake-42","space":"project","topic":"style.indent"}',
      supporting_bases: [],
      reviewer: 'synthetic-owner',
      confirmed_at: '2026-12-25T10:00:00Z',
      contributors: [
        {
          actor_id: 'fixture-a',
          host: 'codex',
          instance: 'fixture-codex',
          producer: 'agent_direct',
          basis: 'Synthetic pref basis',
          root_source_ids: ['PREF-1'],
          timestamp: '2026-12-25T10:00:00Z',
        },
      ],
      kind: 'preference',
      stage: 'general',
      topic: 'style.indent',
      text: 'Two spaces',
      basis: 'Synthetic pref basis',
      root_source_ids: ['PREF-1'],
      conditions: {},
      status: 'confirmed',
    })
    state['pinned'] = { id: 'PRF1', rev: 1 }
  })

  // 17. Cross-actor personal partition leak
  await runDirCase('cross-actor-personal-partition-leak', async (dir, manifest, payload) => {
    const scopes = payload['scopes'] as { personal_actor_ids: string[] }
    scopes.personal_actor_ids.push('fixture-a')
    const partitions = payload['partitions'] as { personal: Record<string, unknown> }
    partitions.personal['fixture-a'] = {
      schema_version: '0.1.5',
      space: 'personal',
      owner_actor_id: 'fixture-a',
      partition_rev: 1,
      next_record_seq: 2,
      next_proposal_seq: 1,
      records: [
        {
          actor_id: 'fixture-b', // WRONG owner!
          host: 'agy',
          instance: 'fixture-agy',
          producer: 'agent_direct',
          id: 'E1',
          rev: 1,
          space: 'personal',
          owner_actor_id: 'fixture-a',
          created_at: '2026-12-25T10:00:00Z',
          updated_at: '2026-12-25T10:00:00Z',
          operation_id: 'ep-1',
          supporting_bases: [],
          contributors: [
            {
              actor_id: 'fixture-b',
              host: 'agy',
              instance: 'fixture-agy',
              producer: 'agent_direct',
              basis: 'Personal note',
              root_source_ids: ['N-1'],
              timestamp: '2026-12-25T10:00:00Z',
            },
          ],
          kind: 'episode',
          stage: 'general',
          topic: 'diary.note',
          text: 'Leaked actor entry',
          basis: 'Personal note',
          root_source_ids: ['N-1'],
          conditions: {},
          status: 'normal',
        },
      ],
      proposals: [],
      operations: {
        '["fixture-b","agy","fixture-agy","ep-1"]': {
          operation_id: 'ep-1',
          actor_id: 'fixture-b',
          host: 'agy',
          instance: 'fixture-agy',
          recorded_at: '2026-12-25T10:00:00Z',
          payload_hash: 'd'.repeat(64),
          result: { status: 'recorded', id: 'E1', rev: 1, reasons: [] },
        },
      },
      owner_actions: {},
    }
    const synced = recomputeManifestForPayload(manifest, payload)
    await writeFile(path.join(dir, 'manifest.json'), synced.manifestRaw)
    await writeFile(path.join(dir, 'payload.json'), synced.payloadRaw)
  })

  // 18. Live review_url inside 0.1.5 payload MUST be rejected
  await runPayloadMutationCase('live-review-url-in-015-payload', (_payload, state) => {
    const ops = state['operations'] as Record<string, Record<string, unknown>>
    const firstKey = Object.keys(ops).find((k) => {
      const r = ops[k]?.['result'] as Record<string, unknown> | undefined
      return r?.['status'] === 'pending'
    })!
    const res = ops[firstKey]!['result'] as Record<string, unknown>
    res['review_url'] = ['http:', '', '127.0.0.1:4312', `?proposal=${String(res['id'])}`].join('/')
  })

  // 19. pin_history referencing missing owner_action_id
  await runPayloadMutationCase('pin-history-missing-owner-action', (_payload, state) => {
    const ph = state['pin_history'] as Array<Record<string, unknown>>
    ph[0]!['owner_action_id'] = 'W-MISSING'
  })

  // 20. owner_withdraw targeting record without matching withdrawal_proposal_id
  await runPayloadMutationCase('owner-withdraw-broken-record-backlink', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const r3 = records.find((r) => r['id'] === 'R3' && r['rev'] === 1)!
    delete r3['withdrawal_proposal_id']
  })

  // 21. working_plan with non-general stage
  await runPayloadMutationCase('working-plan-non-general-stage', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    const wp = records.find((r) => r['kind'] === 'working_plan' && r['status'] === 'normal')!
    wp['stage'] = 'planned'
  })

  // 22. Private filesystem path or impossible calendar UTC date inside archive
  await runPayloadMutationCase('private-path-inside-record-text', (_payload, state) => {
    const records = state['records'] as Array<Record<string, unknown>>
    records[0]!['text'] = ['file:', '', 'workspace', 'secret.json'].join('/')
  })
  await runDirCase('impossible-calendar-utc-date', async (dir, manifest) => {
    manifest['exported_at'] = '2026-02-30T00:00:00Z'
    await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))
  })

  // 23. D03 owner_actions semantic receipt reconciliation across reopen, correct, withdraw, approve, reject, pin
  await runPayloadMutationCase('owner-action-approve-outcome-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-approve-p5'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['outcome'] = 'rejected'
  })
  await runPayloadMutationCase('owner-action-reopen-proposal-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-reopen-p1'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['proposal_id'] = 'P5'
  })
  await runPayloadMutationCase('owner-action-reject-outcome-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-reject-p1'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['outcome'] = 'approved'
  })
  await runPayloadMutationCase('owner-action-correct-proposal-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-correct-d2'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['proposal_id'] = 'P2'
  })
  await runPayloadMutationCase('owner-action-withdraw-record-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-withdraw-r3'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['record_id'] = 'D1'
  })
  await runPayloadMutationCase('owner-action-pin-target-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-pin-r3'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['pinned'] = { id: 'D1', rev: 2 }
  })
  await runPayloadMutationCase('owner-action-result-action-id-tampered', (_payload, state) => {
    const oa = (state['owner_actions'] as Record<string, Record<string, unknown>>)[
      JSON.stringify(['synthetic-owner', 'owner-op-pin-r3'])
    ]!
    ;(oa['result'] as Record<string, unknown>)['owner_action_id'] = 'W999'
  })
})
