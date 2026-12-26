import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { SCHEMA_VERSION } from '../core/types.ts'
import type {
  OperationReceipt,
  OwnerActionReceipt,
  PartitionKey,
  PartitionReadView,
  PartitionState,
  PartitionTxLookup,
  ProposalEntry,
  RecordEntry,
  StorePortV2,
} from '../core/types.ts'
import {
  DATA_DIR_ENV_VAR,
  FORBIDDEN_REAL_DATA_DIR_DEFAULT,
  JsonStore,
  RESTORE_IN_PROGRESS_MARKER,
  StoreError,
  TEST_MODE_ENV_VAR,
  assertSafeDataDir,
  createEmptyPartitionState,
  createEmptyProjectRegistry,
  createStore,
  getPartitionFilePath,
  getRegistryFilePath,
  getRepoRoot,
  getRestoreMarkerPath,
  makeWorkingPlanKey,
  registerProject,
  resolveDataDir,
  updateProjectAliases,
  upgradeLegacyV01PartitionState,
  validatePartitionState,
} from '../core/store.ts'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const STORE_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'core', 'store.ts')).href

async function withTwoFreshTempDirs(
  fn: (dirA: string, dirB: string) => Promise<void>,
): Promise<void> {
  const dirA = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-store-a-'))
  const dirB = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-store-b-'))
  assert.notEqual(dirA, dirB)
  try {
    await fn(dirA, dirB)
  } finally {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
}

function omitUndefinedKeys<T extends object>(obj: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) {
      result[key] = value
    }
  }
  return result as T
}

function makeSyntheticRecord(overrides: Partial<RecordEntry> = {}): RecordEntry {
  return omitUndefinedKeys({
    id: 'R1',
    rev: 1,
    space: 'project',
    project_id: 'demo-a',
    kind: 'observation',
    stage: 'tested',
    status: 'normal',
    topic: 'import.test',
    conditions: { environment: 'test', build: '42' },
    text: 'Candidate B passed on test build 42',
    basis: 'Report R-42, test build 42',
    supporting_bases: ['Report R-42, test build 42'],
    root_source_ids: ['R-42'],
    next_step: 'Verify production status',
    actor_id: 'actor-b',
    host: 'agy',
    instance: 'test-instance-1',
    producer: 'agent_direct',
    created_at: '2026-12-23T10:00:00.000Z',
    updated_at: '2026-12-23T10:00:00.000Z',
    contributors: [
      {
        actor_id: 'actor-b',
        host: 'agy',
        instance: 'test-instance-1',
        producer: 'agent_direct',
        basis: 'Report R-42, test build 42',
        root_source_ids: ['R-42'],
        timestamp: '2026-12-23T10:00:00.000Z',
      },
    ],
    operation_id: 'op-3',
    ...overrides,
  })
}

function makeSyntheticProposal(overrides: Partial<ProposalEntry> = {}): ProposalEntry {
  return omitUndefinedKeys({
    id: 'P1',
    candidate_rev: 1,
    status: 'pending',
    space: 'project',
    project_id: 'demo-a',
    target_record_id: 'D1',
    target_expected_rev: 1,
    conclusion_category: 'decision',
    conclusion_key: 'project:demo-a:import.default:{}:decision',
    change: {
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Switch default to B because legacy format is retired',
      basis: 'Requirement req-17',
      root_source_ids: ['req-17'],
      replaces: { id: 'D1', rev: 1 },
    },
    scope_upgraded: false,
    reasons: ['decision_change', 'formal_revision'],
    actor_id: 'actor-a',
    host: 'codex',
    instance: 'test-instance-1',
    producer: 'agent_direct',
    operation_id: 'op-2',
    created_at: '2026-12-23T10:05:00.000Z',
    updated_at: '2026-12-23T10:05:00.000Z',
    supporting_bases: ['Requirement req-17'],
    contributors: [
      {
        actor_id: 'actor-a',
        host: 'codex',
        instance: 'test-instance-1',
        producer: 'agent_direct',
        basis: 'Requirement req-17',
        root_source_ids: ['req-17'],
        timestamp: '2026-12-23T10:05:00.000Z',
      },
    ],
    ...overrides,
  })
}

function makeSyntheticReceipt(overrides: Partial<OperationReceipt> = {}): OperationReceipt {
  return {
    operation_id: 'op-3',
    actor_id: 'actor-b',
    host: 'agy',
    instance: 'test-instance-1',
    payload_hash: 'sha256:synthetic-op-3',
    result: {
      status: 'recorded',
      id: 'R1',
      rev: 1,
      reasons: [],
    },
    recorded_at: '2026-12-23T10:00:00.000Z',
    ...overrides,
  }
}

function runDataDirGuardChild(envOverrides: Record<string, string | undefined>) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT
  delete childEnv[DATA_DIR_ENV_VAR]
  delete childEnv[TEST_MODE_ENV_VAR]
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete childEnv[key]
    } else {
      childEnv[key] = value
    }
  }

  const script = `
    import { resolveDataDir, createStore } from ${JSON.stringify(STORE_MODULE_URL)};
    const dir = resolveDataDir();
    const store = createStore({ dataDir: dir });
    await store.loadRegistry();
    console.log(store.dataDir);
  `

  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: 'utf8',
    windowsHide: true,
  })
}

test('(a) data directory isolation guard rejects empty, real data dir, relative, and in-repo paths in real child processes', async () => {
  await withTwoFreshTempDirs(async (dirA, dirB) => {
    assert.equal(RESTORE_IN_PROGRESS_MARKER, '.restore-in-progress')
    assert.equal(FORBIDDEN_REAL_DATA_DIR_DEFAULT, 'D:\\LethemnesisData')
    assert.equal(path.resolve(getRepoRoot()), path.resolve(REPO_ROOT))

    // 1. Missing LETHEMNESIS_DATA_DIR fails non-zero and never falls back to D:\LethemnesisData
    const missingRes = runDataDirGuardChild({})
    assert.notEqual(missingRes.status, 0, 'missing LETHEMNESIS_DATA_DIR must fail non-zero')
    assert.equal(missingRes.stdout.trim(), '')

    // 2. Empty/blank LETHEMNESIS_DATA_DIR fails non-zero
    const emptyRes = runDataDirGuardChild({ [DATA_DIR_ENV_VAR]: '   ' })
    assert.notEqual(emptyRes.status, 0, 'blank LETHEMNESIS_DATA_DIR must fail non-zero')
    assert.equal(emptyRes.stdout.trim(), '')

    // 3. Real data dir D:\LethemnesisData (and case/descendant variants) rejected in test/guarded mode
    const realDirRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: FORBIDDEN_REAL_DATA_DIR_DEFAULT,
      [TEST_MODE_ENV_VAR]: '1',
    })
    assert.notEqual(realDirRes.status, 0, 'real data dir must fail in test mode')
    assert.equal(realDirRes.stdout.trim(), '')

    const realSubdirRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: 'd:/lethemnesisdata/nested-test',
      [TEST_MODE_ENV_VAR]: '1',
    })
    assert.notEqual(realSubdirRes.status, 0, 'descendant of real data dir must fail in test mode')
    assert.equal(realSubdirRes.stdout.trim(), '')

    const nodeTestCtxRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: FORBIDDEN_REAL_DATA_DIR_DEFAULT,
      NODE_TEST_CONTEXT: 'child-v8',
    })
    assert.notEqual(nodeTestCtxRes.status, 0, 'real data dir must fail under NODE_TEST_CONTEXT')
    assert.equal(nodeTestCtxRes.stdout.trim(), '')

    // 3b. Windows extended-length and device path prefixes must NEVER bypass guards
    const extendedAndDeviceBypassPaths = [
      `\\\\?\\${FORBIDDEN_REAL_DATA_DIR_DEFAULT}`,
      `\\\\?\\${FORBIDDEN_REAL_DATA_DIR_DEFAULT}\\sub`,
      `\\\\.\\${FORBIDDEN_REAL_DATA_DIR_DEFAULT}`,
      `\\\\?\\${REPO_ROOT}`,
      `//?/${FORBIDDEN_REAL_DATA_DIR_DEFAULT.replaceAll('\\', '/')}`,
      `//./${FORBIDDEN_REAL_DATA_DIR_DEFAULT.replaceAll('\\', '/')}`,
      `\\\\?\\${dirA}`,
    ]
    for (const bypassPath of extendedAndDeviceBypassPaths) {
      assert.throws(
        () => assertSafeDataDir(bypassPath, { rejectRealDataDir: true }),
        (err: unknown) => err instanceof StoreError && err.code === 'unsafe_data_dir',
        `expected assertSafeDataDir to reject prefixed path: ${bypassPath}`,
      )
      assert.throws(
        () => assertSafeDataDir(bypassPath, { rejectRealDataDir: false }),
        (err: unknown) => err instanceof StoreError && err.code === 'unsafe_data_dir',
        `expected assertSafeDataDir to reject prefixed path even outside test mode: ${bypassPath}`,
      )
    }
    const extendedChildRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: `\\\\?\\${FORBIDDEN_REAL_DATA_DIR_DEFAULT}`,
      [TEST_MODE_ENV_VAR]: '1',
    })
    assert.notEqual(extendedChildRes.status, 0, 'extended-length real data dir must fail in child process')
    const extendedRepoChildRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: `\\\\?\\${REPO_ROOT}`,
    })
    assert.notEqual(extendedRepoChildRes.status, 0, 'extended-length repo path must fail in child process')

    // 4. In-repo path fails non-zero without creating anything inside repo
    const forbiddenInRepoPath = path.join(REPO_ROOT, '.tmp-guard-should-not-exist')
    assert.equal(existsSync(forbiddenInRepoPath), false)
    const inRepoRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: forbiddenInRepoPath,
    })
    assert.notEqual(inRepoRes.status, 0, 'in-repo path must fail non-zero')
    assert.equal(existsSync(forbiddenInRepoPath), false, 'guard must not create in-repo directory')

    const repoRootRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: REPO_ROOT,
    })
    assert.notEqual(repoRootRes.status, 0, 'repo root itself must fail non-zero')

    // 5. Relative path fails non-zero
    const relativeRes = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: './relative-store-dir',
    })
    assert.notEqual(relativeRes.status, 0, 'relative path must fail non-zero')

    // 6. Fresh temp directories pass cleanly in test mode
    const okResA = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: dirA,
      [TEST_MODE_ENV_VAR]: '1',
    })
    assert.equal(okResA.status, 0, `expected valid temp dirA to succeed, stderr: ${okResA.stderr}`)
    assert.equal(path.resolve(okResA.stdout.trim()), path.resolve(dirA))

    const okResB = runDataDirGuardChild({
      [DATA_DIR_ENV_VAR]: dirB,
      [TEST_MODE_ENV_VAR]: '1',
    })
    assert.equal(okResB.status, 0, `expected valid temp dirB to succeed, stderr: ${okResB.stderr}`)
    assert.equal(path.resolve(okResB.stdout.trim()), path.resolve(dirB))

    // Direct API guard checks under test context (both explicit and default via NODE_TEST_CONTEXT)
    assert.throws(
      () => assertSafeDataDir(FORBIDDEN_REAL_DATA_DIR_DEFAULT),
      (err: unknown) => err instanceof StoreError && err.code === 'unsafe_data_dir',
    )
    assert.throws(
      () => assertSafeDataDir(FORBIDDEN_REAL_DATA_DIR_DEFAULT, { rejectRealDataDir: true }),
      (err: unknown) => err instanceof StoreError && err.code === 'unsafe_data_dir',
    )
    assert.throws(
      () => resolveDataDir({ env: { [TEST_MODE_ENV_VAR]: '1' } }),
      (err: unknown) => err instanceof StoreError && err.code === 'unsafe_data_dir',
    )
  })
})

test('pure reads on empty or nonexistent dataDir return clean empty state without mutating disk', async () => {
  await withTwoFreshTempDirs(async (dirA, dirB) => {
    const nonexistentDir = path.join(dirA, 'not-created-yet')
    const store = createStore({ dataDir: nonexistentDir })
    assert.ok(store instanceof JsonStore)

    const globalState = await store.loadPartition({ space: 'global' })
    assert.deepEqual(globalState, createEmptyPartitionState({ space: 'global' }))
    assert.equal(globalState.schema_version, SCHEMA_VERSION)
    assert.equal(globalState.space, 'global')
    assert.equal(globalState.records.length, 0)
    assert.equal(globalState.proposals.length, 0)
    assert.deepEqual(globalState.operations, {})

    const projectState = await store.loadPartition({ space: 'project', project_id: 'demo-a' })
    assert.deepEqual(projectState, createEmptyPartitionState({ space: 'project', project_id: 'demo-a' }))
    assert.equal(projectState.project_id, 'demo-a')

    const personalState = await store.loadPartition({ space: 'personal', actor_id: 'actor-a' })
    assert.deepEqual(personalState, createEmptyPartitionState({ space: 'personal', actor_id: 'actor-a' }))
    assert.equal(personalState.owner_actor_id, 'actor-a')

    const registry = await store.loadRegistry()
    assert.deepEqual(registry, createEmptyProjectRegistry())
    assert.equal(registry.schema_version, SCHEMA_VERSION)

    assert.deepEqual(await store.listPartitions(), [])
    assert.equal(await store.hasProject('demo-a'), false)
    assert.equal(await store.resolveProjectByPath(dirB), undefined)

    // Disk must remain completely untouched
    assert.equal(existsSync(nonexistentDir), false)
    assert.deepEqual(await readdir(dirB), [])
  })
})

test('(b) atomic write fault injection leaves original JSON intact and parseable with no success returned', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const key: PartitionKey = { space: 'project', project_id: 'demo-a' }
    const store = createStore({ dataDir: dirA })

    const initialState: PartitionState = {
      ...createEmptyPartitionState(key),
      next_record_seq: 2,
      records: [makeSyntheticRecord({ id: 'R1', text: 'Original persisted record v1' })],
      operations: { 'op-3': makeSyntheticReceipt() },
    }
    await store.savePartition(key, initialState)

    const targetPath = getPartitionFilePath(dirA, key)
    const beforeRaw = await readFile(targetPath, 'utf8')

    let hookCalled = false
    let observedTmpPath = ''
    const failingStore = createStore({
      dataDir: dirA,
      beforeReplace: async (tmpPath, replaceTarget) => {
        hookCalled = true
        observedTmpPath = tmpPath
        assert.equal(path.resolve(replaceTarget), path.resolve(targetPath))
        assert.equal(path.dirname(tmpPath), path.dirname(targetPath))
        assert.equal(existsSync(tmpPath), true, 'temp file must exist and be flushed before replace')
        // Verify temp file already contains valid serialized v2 state
        const tmpParsed = JSON.parse(await readFile(tmpPath, 'utf8')) as PartitionState
        assert.equal(tmpParsed.next_record_seq, 3)
        assert.equal(tmpParsed.records.length, 2)
        throw new Error('simulated failure before atomic replace')
      },
    })

    const nextState: PartitionState = {
      ...initialState,
      next_record_seq: 3,
      records: [
        ...initialState.records,
        makeSyntheticRecord({ id: 'R2', text: 'Uncommitted record v2', operation_id: 'op-4' }),
      ],
    }

    await assert.rejects(
      () => failingStore.savePartition(key, nextState),
      /simulated failure before atomic replace/,
    )

    assert.equal(hookCalled, true)
    assert.equal(existsSync(observedTmpPath), false, 'failed atomic write must clean up temp file')

    // Original file must remain intact and parseable with v1 contents
    const afterRaw = await readFile(targetPath, 'utf8')
    assert.equal(afterRaw, beforeRaw)
    const reloaded = await store.loadPartition(key)
    assert.deepEqual(reloaded, initialState)

    // No stray .tmp files left behind
    const projectFiles = await readdir(path.dirname(targetPath))
    assert.deepEqual(projectFiles, ['demo-a.json'])

    // Also verify registry atomic fault injection leaves old registry intact
    await store.registerProject({
      project_id: 'demo-a',
      display_name: 'Demo A',
      paths: [path.join(dirA, 'repo-demo-a')],
      now: '2026-12-23T10:00:00.000Z',
    })
    const registryPath = getRegistryFilePath(dirA)
    const registryBefore = await readFile(registryPath, 'utf8')

    const failingRegistryStore = createStore({
      dataDir: dirA,
      beforeReplace: () => {
        throw new Error('simulated registry replace failure')
      },
    })
    await assert.rejects(
      () =>
        failingRegistryStore.registerProject({
          project_id: 'demo-b',
          paths: [path.join(dirA, 'repo-demo-b')],
          now: '2026-12-23T10:01:00.000Z',
        }),
      /simulated registry replace failure/,
    )
    assert.equal(await readFile(registryPath, 'utf8'), registryBefore)
    assert.equal(await store.hasProject('demo-a'), true)
    assert.equal(await store.hasProject('demo-b'), false)
  })
})

test('(c) two clean restarts/reopens preserve records, proposals, operations, sequences, and isolate separate dataDirs', async () => {
  await withTwoFreshTempDirs(async (dirA, dirB) => {
    const projectKey: PartitionKey = { space: 'project', project_id: 'demo-a' }
    const globalKey: PartitionKey = { space: 'global' }
    const personalKey: PartitionKey = { space: 'personal', actor_id: 'actor-c' }

    // Session 1: initial writes across all 3 spaces + registry
    const store1 = createStore({ dataDir: dirA })
    await store1.registerProject({
      project_id: 'demo-a',
      display_name: 'Demo A',
      paths: [path.join(dirA, 'work', 'demo-a')],
      now: '2026-12-23T09:00:00.000Z',
    })

    const globalState1: PartitionState = {
      ...createEmptyPartitionState(globalKey),
      next_record_seq: 2,
      next_proposal_seq: 2,
      records: [
        makeSyntheticRecord({
          id: 'G1',
          space: 'global',
          project_id: undefined,
          kind: 'preference',
          stage: 'general',
          status: 'confirmed',
          topic: 'style.concise',
          conditions: {},
          conclusion_category: 'preference',
          text: 'Keep handoff summaries concise and verifiable',
          basis: 'Owner preference P-01',
          supporting_bases: ['Owner preference P-01'],
          root_source_ids: ['P-01'],
          confirmed_at: '2026-12-23T09:00:00.000Z',
          reviewer: 'owner',
          operation_id: 'op-g1',
        }),
      ],
      proposals: [],
      operations: {
        'op-g1': makeSyntheticReceipt({
          operation_id: 'op-g1',
          result: { status: 'recorded', id: 'G1', rev: 1, reasons: [] },
        }),
      },
    }
    const projectState1: PartitionState = {
      ...createEmptyPartitionState(projectKey),
      next_record_seq: 3,
      next_proposal_seq: 2,
      records: [
        makeSyntheticRecord({
          id: 'D1',
          rev: 1,
          kind: 'decision',
          stage: 'planned',
          status: 'confirmed',
          topic: 'import.default',
          conditions: {},
          conclusion_category: 'decision',
          text: 'Choose A for legacy format compatibility',
          basis: 'Requirement req-01',
          supporting_bases: ['Requirement req-01'],
          root_source_ids: ['req-01'],
          confirmed_at: '2026-12-23T09:00:00.000Z',
          reviewer: 'owner',
          operation_id: 'op-seed-1',
        }),
        makeSyntheticRecord({ id: 'R2', rev: 1, operation_id: 'op-3' }),
      ],
      proposals: [makeSyntheticProposal({ id: 'P1', operation_id: 'op-2' })],
      operations: {
        'op-2': makeSyntheticReceipt({
          operation_id: 'op-2',
          actor_id: 'actor-a',
          host: 'codex',
          payload_hash: 'sha256:op-2',
          result: {
            status: 'pending',
            id: 'P1',
            candidate_rev: 1,
            reasons: ['decision_change', 'formal_revision'],
          },
        }),
        'op-3': makeSyntheticReceipt({ operation_id: 'op-3', result: { status: 'recorded', id: 'R2', rev: 1, reasons: [] } }),
      },
    }
    const personalState1: PartitionState = {
      ...createEmptyPartitionState(personalKey),
      next_record_seq: 2,
      next_proposal_seq: 1,
      records: [
        makeSyntheticRecord({
          id: 'E1',
          space: 'personal',
          project_id: 'demo-a',
          owner_actor_id: 'actor-c',
          kind: 'episode',
          stage: 'general',
          status: 'normal',
          topic: 'handoff.note',
          text: 'Reviewed test build 42 report before approval',
          actor_id: 'actor-c',
          host: 'dsh',
          operation_id: 'op-e1',
        }),
      ],
      proposals: [],
      operations: {
        'op-e1': makeSyntheticReceipt({
          operation_id: 'op-e1',
          actor_id: 'actor-c',
          host: 'dsh',
          result: { status: 'recorded', id: 'E1', rev: 1, reasons: [] },
        }),
      },
    }

    await store1.savePartition(globalKey, globalState1)
    await store1.savePartition(projectKey, projectState1)
    await store1.savePartition(personalKey, personalState1)

    // Clean Restart #1 (fresh JsonStore instance)
    const store2 = createStore({ dataDir: dirA })
    assert.deepEqual(await store2.listPartitions(), [globalKey, projectKey, personalKey])
    assert.deepEqual(await store2.loadPartition(globalKey), globalState1)
    assert.deepEqual(await store2.loadPartition(projectKey), projectState1)
    assert.deepEqual(await store2.loadPartition(personalKey), personalState1)
    assert.equal(await store2.hasProject('demo-a'), true)

    // Mutate after Restart #1
    const projectState2: PartitionState = {
      ...projectState1,
      next_record_seq: 4,
      next_proposal_seq: 3,
      records: [
        ...projectState1.records,
        makeSyntheticRecord({
          id: 'R3',
          rev: 1,
          kind: 'progress',
          stage: 'implemented',
          topic: 'import.followup',
          text: 'Prepared rollback checklist',
          basis: 'Checklist doc C-1',
          supporting_bases: ['Checklist doc C-1'],
          root_source_ids: ['C-1'],
          operation_id: 'op-4',
        }),
      ],
      proposals: [
        ...projectState1.proposals,
        makeSyntheticProposal({
          id: 'P2',
          status: 'rejected',
          operation_id: 'op-5',
          reviewed_at: '2026-12-23T11:00:00.000Z',
          reviewer: 'owner',
          review_note: 'Insufficient evidence',
        }),
      ],
      operations: {
        ...projectState1.operations,
        'op-4': makeSyntheticReceipt({
          operation_id: 'op-4',
          result: { status: 'recorded', id: 'R3', rev: 1, reasons: [] },
        }),
      },
    }
    await store2.savePartition(projectKey, projectState2)

    // Clean Restart #2 (third fresh JsonStore instance)
    const store3 = createStore({ dataDir: dirA })
    assert.deepEqual(await store3.loadPartition(globalKey), globalState1)
    assert.deepEqual(await store3.loadPartition(projectKey), projectState2)
    assert.deepEqual(await store3.loadPartition(personalKey), personalState1)

    // Second distinct dataDir must remain completely isolated
    const storeOther = createStore({ dataDir: dirB })
    assert.deepEqual(await storeOther.listPartitions(), [])
    assert.equal(await storeOther.hasProject('demo-a'), false)
  })
})

test('(d) concurrent Promise.all writes through runExclusive are FIFO, re-entrant safe, and lose zero updates', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const store = createStore({ dataDir: dirA })
    const key: PartitionKey = { space: 'project', project_id: 'demo-concurrent' }
    const totalWrites = 20
    const executionOrder: number[] = []

    // Also verify error recovery does not wedge the queue
    const failingTask = store.runExclusive(async () => {
      executionOrder.push(-1)
      throw new Error('intentional queue error')
    })

    const tasks = Array.from({ length: totalWrites }, (_, idx) =>
      store.runExclusive(async () => {
        executionOrder.push(idx)
        // Nested re-entrant runExclusive + savePartition must never deadlock
        return await store.runExclusive(async () => {
          const current = await store.loadPartition(key)
          const seq = current.next_record_seq
          const recordId = `R${seq}`
          const opId = `op-concurrent-${idx}`
          const updated: PartitionState = {
            ...current,
            next_record_seq: seq + 1,
            records: [
              ...current.records,
              makeSyntheticRecord({
                id: recordId,
                project_id: 'demo-concurrent',
                topic: `topic.${idx}`,
                text: `Concurrent update #${idx}`,
                operation_id: opId,
              }),
            ],
            operations: {
              ...current.operations,
              [opId]: makeSyntheticReceipt({
                operation_id: opId,
                payload_hash: `sha256:concurrent-${idx}`,
                result: { status: 'recorded', id: recordId, rev: 1, reasons: [] },
              }),
            },
          }
          await store.savePartition(key, updated)
          return recordId
        })
      }),
    )

    await assert.rejects(() => failingTask, /intentional queue error/)
    const writtenIds = await Promise.all(tasks)

    // Strict FIFO order preserved
    assert.deepEqual(executionOrder, [-1, ...Array.from({ length: totalWrites }, (_, i) => i)])
    assert.equal(writtenIds.length, totalWrites)
    assert.equal(new Set(writtenIds).size, totalWrites)

    // Reopen from disk and verify zero lost updates
    const reopened = createStore({ dataDir: dirA })
    const finalState = await reopened.loadPartition(key)
    assert.equal(finalState.records.length, totalWrites)
    assert.equal(finalState.next_record_seq, totalWrites + 1)
    assert.equal(Object.keys(finalState.operations).length, totalWrites)
    for (let i = 0; i < totalWrites; i += 1) {
      assert.equal(finalState.records[i]?.id, `R${i + 1}`)
      assert.equal(finalState.records[i]?.operation_id, `op-concurrent-${i}`)
      assert.ok(finalState.operations[`op-concurrent-${i}`])
    }
  })
})

test('(e) duplicate project folder basenames stay strictly isolated while directory rename and worktree aliases keep project_id', async () => {
  await withTwoFreshTempDirs(async (dirA, dirB) => {
    const store = createStore({ dataDir: dirA })

    const pathOne = path.join(dirB, 'team-alpha', 'service-app')
    const pathTwo = path.join(dirB, 'team-beta', 'service-app')
    const unregisteredSameBasename = path.join(dirB, 'team-gamma', 'service-app')
    const worktreeOne = path.join(dirB, 'worktrees', 'service-app-wt2')
    const renamedOne = path.join(dirB, 'team-alpha', 'service-app-v2')

    const entryOne = await registerProject(store, {
      project_id: 'proj-alpha',
      display_name: 'Alpha App',
      paths: [pathOne + path.sep],
      now: '2026-12-23T08:00:00.000Z',
    })
    const entryTwo = await store.registerProject({
      project_id: 'proj-beta',
      display_name: 'Beta App',
      paths: [pathTwo],
      now: '2026-12-23T08:01:00.000Z',
    })

    assert.equal(entryOne.project_id, 'proj-alpha')
    assert.equal(entryTwo.project_id, 'proj-beta')

    // Exact alias matching keeps identical basenames isolated
    assert.equal((await store.resolveProjectByPath(pathOne))?.project_id, 'proj-alpha')
    assert.equal((await store.resolveProjectByPath(pathTwo))?.project_id, 'proj-beta')

    // Trailing slash and Windows case-insensitivity work on registered aliases
    assert.equal((await store.resolveProjectByPath(`${pathOne}${path.sep}${path.sep}`))?.project_id, 'proj-alpha')
    if (process.platform === 'win32') {
      assert.equal(
        (await store.resolveProjectByPath(pathOne.toUpperCase().replaceAll('\\', '/')))?.project_id,
        'proj-alpha',
      )
    }

    // Never guess by folder basename or match unregistered child directories
    assert.equal(await store.resolveProjectByPath(unregisteredSameBasename), undefined)
    assert.equal(await store.resolveProjectByPath(path.join(pathOne, 'src')), undefined)

    // Add a worktree alias while keeping original path and project_id
    const withWorktree = await updateProjectAliases(
      store,
      'proj-alpha',
      { addPaths: [worktreeOne], now: '2026-12-23T09:00:00.000Z' },
    )
    assert.equal(withWorktree.project_id, 'proj-alpha')
    assert.equal(withWorktree.created_at, '2026-12-23T08:00:00.000Z')
    assert.equal(withWorktree.updated_at, '2026-12-23T09:00:00.000Z')
    assert.equal((await store.resolveProjectByPath(pathOne))?.project_id, 'proj-alpha')
    assert.equal((await store.resolveProjectByPath(worktreeOne))?.project_id, 'proj-alpha')

    // Directory rename updates mapping without changing project_id
    const afterRename = await store.updateProjectAliases(
      'proj-alpha',
      { addPaths: [renamedOne], removePaths: [pathOne], now: '2026-12-23T10:00:00.000Z' },
    )
    assert.equal(afterRename.project_id, 'proj-alpha')
    assert.equal(afterRename.created_at, '2026-12-23T08:00:00.000Z')
    assert.equal((await store.resolveProjectByPath(pathOne)), undefined)
    assert.equal((await store.resolveProjectByPath(renamedOne))?.project_id, 'proj-alpha')
    assert.equal((await store.resolveProjectByPath(worktreeOne))?.project_id, 'proj-alpha')
    assert.equal((await store.resolveProjectByPath(pathTwo))?.project_id, 'proj-beta')

    // Shorthand array replacement mode also works cleanly
    const renamedFinal = path.join(dirB, 'team-alpha', 'service-app-v3')
    const replacedAliases = await store.updateProjectAliases(
      'proj-alpha',
      [renamedFinal],
      '2026-12-23T11:00:00.000Z',
    )
    assert.deepEqual(replacedAliases.paths, [path.resolve(renamedFinal)])
    assert.equal((await store.resolveProjectByPath(renamedFinal))?.project_id, 'proj-alpha')
    assert.equal(await store.resolveProjectByPath(worktreeOne), undefined)

    // Alias collision across different projects must be rejected
    await assert.rejects(
      () => store.updateProjectAliases('proj-beta', { addPaths: [renamedFinal] }),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )
    await assert.rejects(
      () =>
        store.registerProject({
          project_id: 'proj-gamma',
          paths: [pathTwo],
        }),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )
  })
})

test('(f) .restore-in-progress marker blocks loading and writing half-restored state', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const store = createStore({ dataDir: dirA })
    const key: PartitionKey = { space: 'project', project_id: 'demo-a' }

    await store.savePartition(key, {
      ...createEmptyPartitionState(key),
      next_record_seq: 2,
      records: [makeSyntheticRecord()],
    })

    // Place restore-in-progress marker
    const markerPath = getRestoreMarkerPath(dirA)
    assert.equal(path.basename(markerPath), RESTORE_IN_PROGRESS_MARKER)
    await writeFile(markerPath, JSON.stringify({ started_at: '2026-12-23T12:00:00.000Z' }), 'utf8')

    const isRestoreError = (err: unknown): boolean =>
      err instanceof StoreError && err.code === 'restore_in_progress'

    await assert.rejects(() => store.loadPartition(key), isRestoreError)
    await assert.rejects(() => store.savePartition(key, createEmptyPartitionState(key)), isRestoreError)
    await assert.rejects(() => store.listPartitions(), isRestoreError)
    await assert.rejects(() => store.loadRegistry(), isRestoreError)
    await assert.rejects(() => store.saveRegistry(createEmptyProjectRegistry()), isRestoreError)
    await assert.rejects(() => store.resolveProjectByPath(path.join(dirA, 'repo')), isRestoreError)
    await assert.rejects(() => store.hasProject('demo-a'), isRestoreError)

    // Once marker is removed, store recovers cleanly
    await rm(markerPath)
    const loaded = await store.loadPartition(key)
    assert.equal(loaded.records.length, 1)
  })
})

test('(g) personal partition remains byte-unchanged when shared partitions receive scope-upgraded proposals', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const store = createStore({ dataDir: dirA })
    const personalKey: PartitionKey = { space: 'personal', actor_id: 'actor-a' }
    const projectKey: PartitionKey = { space: 'project', project_id: 'demo-a' }
    const globalKey: PartitionKey = { space: 'global' }

    const personalState: PartitionState = {
      ...createEmptyPartitionState(personalKey),
      next_record_seq: 2,
      records: [
        makeSyntheticRecord({
          id: 'E1',
          space: 'personal',
          project_id: 'demo-a',
          owner_actor_id: 'actor-a',
          kind: 'episode',
          stage: 'general',
          topic: 'deploy.lesson',
          text: 'Private personal notes with sensitive phrasing not for direct exposure',
          basis: 'Personal session journal #1',
          supporting_bases: ['Personal session journal #1'],
          root_source_ids: ['priv-src-1'],
          actor_id: 'actor-a',
          host: 'codex',
          operation_id: 'op-priv-1',
        }),
      ],
      operations: {
        'op-priv-1': makeSyntheticReceipt({
          operation_id: 'op-priv-1',
          actor_id: 'actor-a',
          result: { status: 'recorded', id: 'E1', rev: 1, reasons: [] },
        }),
      },
    }
    await store.savePartition(personalKey, personalState)

    const personalFile = getPartitionFilePath(dirA, personalKey)
    const personalBytesBefore = await readFile(personalFile)

    // Write scope-upgraded sanitized proposal into project partition
    const sharedProjectProposal = makeSyntheticProposal({
      id: 'P1',
      space: 'project',
      project_id: 'demo-a',
      target_record_id: undefined,
      target_expected_rev: undefined,
      conclusion_category: 'formal_other',
      change: {
        kind: 'experience',
        stage: 'tested',
        topic: 'deploy.lesson',
        text: 'Redacted shared engineering lesson verified on test build 42',
        basis: 'Redacted excerpt verified by actor-a',
        root_source_ids: ['R-42'],
      },
      scope_upgraded: true,
      reasons: ['scope_upgrade'],
      operation_id: 'op-upgrade-proj',
    })
    await store.savePartition(projectKey, {
      ...createEmptyPartitionState(projectKey),
      next_proposal_seq: 2,
      proposals: [sharedProjectProposal],
    })

    // Write scope-upgraded sanitized proposal into global partition
    const sharedGlobalProposal = makeSyntheticProposal({
      id: 'P1',
      space: 'global',
      project_id: undefined,
      target_record_id: undefined,
      target_expected_rev: undefined,
      conclusion_category: 'preference',
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'review.checklist',
        text: 'Always attach verifiable build IDs to deployment proposals',
        basis: 'Redacted team guideline from actor-a',
        root_source_ids: ['R-42'],
      },
      scope_upgraded: true,
      reasons: ['global_change', 'long_term_preference', 'scope_upgrade'],
      operation_id: 'op-upgrade-global',
    })
    await store.savePartition(globalKey, {
      ...createEmptyPartitionState(globalKey),
      next_proposal_seq: 2,
      proposals: [sharedGlobalProposal],
    })

    // Personal partition file must remain strictly byte-identical
    const personalBytesAfter = await readFile(personalFile)
    assert.equal(Buffer.compare(personalBytesBefore, personalBytesAfter), 0)

    // Shared partitions must not contain private excerpt_of locator or private source ID
    const projectRaw = await readFile(getPartitionFilePath(dirA, projectKey), 'utf8')
    const globalRaw = await readFile(getPartitionFilePath(dirA, globalKey), 'utf8')
    assert.equal(projectRaw.includes('excerpt_of'), false)
    assert.equal(projectRaw.includes('priv-src-1'), false)
    assert.equal(globalRaw.includes('excerpt_of'), false)
    assert.equal(globalRaw.includes('priv-src-1'), false)
  })
})

test('(h) path traversal and Windows-forbidden partition IDs are strictly rejected', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const store = createStore({ dataDir: dirA })
    const badIds = [
      '',
      '   ',
      '.',
      '..',
      '../evil',
      '..\\evil',
      'a/b',
      'a\\b',
      'foo..bar',
      'bad:id',
      'bad*id',
      'bad?id',
      'bad<id>',
      'bad|id',
      'bad"id',
      'bad\0id',
      'CON',
      'nul',
      'COM1',
      'trailing.',
      'trailing ',
      ' leading',
      '__proto__',
      'constructor',
      'prototype',
    ]

    assert.equal(await store.hasProject('__proto__'), false)
    assert.equal(await store.hasProject('constructor'), false)
    assert.equal(await store.hasProject('prototype'), false)

    const isInvalidIdError = (err: unknown): boolean =>
      err instanceof StoreError && err.code === 'invalid_id'

    for (const badId of badIds) {
      assert.throws(() => createEmptyPartitionState({ space: 'project', project_id: badId }), isInvalidIdError)
      assert.throws(() => createEmptyPartitionState({ space: 'personal', actor_id: badId }), isInvalidIdError)
      assert.throws(() => getPartitionFilePath(dirA, { space: 'project', project_id: badId }), isInvalidIdError)
      assert.throws(() => getPartitionFilePath(dirA, { space: 'personal', actor_id: badId }), isInvalidIdError)
      await assert.rejects(() => store.loadPartition({ space: 'project', project_id: badId }), isInvalidIdError)
      await assert.rejects(() => store.loadPartition({ space: 'personal', actor_id: badId }), isInvalidIdError)
      await assert.rejects(
        () =>
          store.savePartition(
            { space: 'project', project_id: badId },
            {
              schema_version: SCHEMA_VERSION,
              space: 'project',
              project_id: badId,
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
          ),
        isInvalidIdError,
      )
      await assert.rejects(
        () => store.registerProject({ project_id: badId, paths: [path.join(dirA, 'valid-path')] }),
        isInvalidIdError,
      )
    }

    // Mismatched PartitionState vs key is rejected before writing
    await assert.rejects(
      () =>
        store.savePartition(
          { space: 'project', project_id: 'demo-a' },
          createEmptyPartitionState({ space: 'project', project_id: 'demo-b' }),
        ),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )

    // Verify no files or directories were created by rejected attempts
    assert.deepEqual(await readdir(dirA), [])

    // Also verify corrupt JSON on disk throws corrupt_data rather than silently resetting
    const corruptKey: PartitionKey = { space: 'project', project_id: 'corrupt-proj' }
    const corruptPath = getPartitionFilePath(dirA, corruptKey)
    await mkdir(path.dirname(corruptPath), { recursive: true })
    await writeFile(corruptPath, '{ not valid json', 'utf8')
    await assert.rejects(
      () => store.loadPartition(corruptKey),
      (err: unknown) => err instanceof StoreError && err.code === 'corrupt_data',
    )
  })
})

test('D01 (store): v0.1.5 schema validation rejects un-migrated v0.1 disk files while upgradeLegacyV01PartitionState upgrades cleanly in memory', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    assert.equal(SCHEMA_VERSION, '0.1.5')
    const projectKey: PartitionKey = { space: 'project', project_id: 'demo-a' }
    const globalKey: PartitionKey = { space: 'global' }
    const personalKey: PartitionKey = { space: 'personal', actor_id: 'actor-a' }

    const emptyProject = createEmptyPartitionState(projectKey)
    assert.equal(emptyProject.schema_version, '0.1.5')
    assert.equal(emptyProject.partition_rev, 1)
    assert.deepEqual(emptyProject.owner_actions, {})
    assert.equal(emptyProject.pinned, null)
    assert.deepEqual(emptyProject.pin_history, [])

    const emptyGlobal = createEmptyPartitionState(globalKey)
    assert.equal(emptyGlobal.partition_rev, 1)
    assert.deepEqual(emptyGlobal.owner_actions, {})
    assert.equal('pinned' in emptyGlobal, false)
    assert.equal('pin_history' in emptyGlobal, false)

    const emptyPersonal = createEmptyPartitionState(personalKey)
    assert.equal(emptyPersonal.partition_rev, 1)
    assert.deepEqual(emptyPersonal.owner_actions, {})
    assert.equal('pinned' in emptyPersonal, false)
    assert.equal('pin_history' in emptyPersonal, false)

    // Global and personal partitions MUST reject pinned/pin_history; project MUST require them
    assert.throws(
      () => validatePartitionState({ ...emptyGlobal, pinned: null }, globalKey, 'invalid_state'),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )
    assert.throws(
      () => validatePartitionState({ ...emptyPersonal, pin_history: [] }, personalKey, 'invalid_state'),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )
    const missingProjectPinned = { ...emptyProject } as Record<string, unknown>
    delete missingProjectPinned['pinned']
    assert.throws(
      () => validatePartitionState(missingProjectPinned, projectKey, 'invalid_state'),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )

    // Un-migrated v0.1 file on disk fails closed rather than silently mutating in place
    const legacyV01Raw = {
      schema_version: '0.1',
      space: 'project',
      project_id: 'demo-a',
      next_record_seq: 2,
      next_proposal_seq: 2,
      records: [
        makeSyntheticRecord({
          id: 'D1',
          rev: 1,
          kind: 'decision',
          stage: 'planned',
          status: 'confirmed',
          confirmed_at: '2026-12-23T09:00:00.000Z',
          reviewer: 'owner',
          operation_id: 'seed:D1@1',
        }),
      ],
      proposals: [makeSyntheticProposal({ id: 'P1', operation_id: 'op-2' })],
      operations: { 'op-2': makeSyntheticReceipt({ operation_id: 'op-2' }) },
    }

    const legacySnapshotJson = JSON.stringify(legacyV01Raw)
    const projPath = getPartitionFilePath(dirA, projectKey)
    await mkdir(path.dirname(projPath), { recursive: true })
    await writeFile(projPath, legacySnapshotJson, 'utf8')

    const store = createStore({ dataDir: dirA })
    await assert.rejects(
      () => store.loadPartition(projectKey),
      (err: unknown) => err instanceof StoreError && err.code === 'corrupt_data',
    )
    assert.equal(await readFile(projPath, 'utf8'), legacySnapshotJson)

    // Pure in-memory upgrade helper preserves IDs, seed gaps, sequences, and does not mutate input
    const upgraded = upgradeLegacyV01PartitionState(legacyV01Raw, projectKey)
    assert.equal(JSON.stringify(legacyV01Raw), legacySnapshotJson)
    assert.equal(upgraded.schema_version, '0.1.5')
    assert.equal(upgraded.partition_rev, 1)
    assert.deepEqual(upgraded.owner_actions, {})
    assert.equal(upgraded.pinned, null)
    assert.deepEqual(upgraded.pin_history, [])
    assert.equal(upgraded.records[0]?.id, 'D1')
    assert.equal(upgraded.records[0]?.operation_id, 'seed:D1@1')
    assert.equal(upgraded.proposals[0]?.origin, 'agent_propose')

    // Reject v0.1 state polluted with v0.1.5 fields
    assert.throws(
      () => upgradeLegacyV01PartitionState({ ...legacyV01Raw, partition_rev: 2 }, projectKey),
      (err: unknown) => err instanceof StoreError,
    )
  })
})

test('StorePortV2: openReadSnapshot isolation, release guard, transactPartition batch mutation (>2 rows), and indexed lookups', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const store: StorePortV2 = createStore({ dataDir: dirA, maxCachedPartitions: 2 })
    const projectKey: PartitionKey = { space: 'project', project_id: 'demo-a' }
    const personalKey: PartitionKey = { space: 'personal', actor_id: 'actor-a' }
    const globalKey: PartitionKey = { space: 'global' }

    await registerProject(store, {
      project_id: 'demo-a',
      display_name: 'Demo A',
      paths: [path.join(dirA, 'repo-demo-a')],
      now: '2026-12-25T00:00:00Z',
    })

    // Seed personal partition to verify preloadPersonalActorId in BoundTxAux
    await store.transactPartition(personalKey, () => ({
      commit: true,
      value: undefined,
      mutation: {
        next_record_seq: 2,
        upsert_records: [
          makeSyntheticRecord({
            id: 'E1',
            rev: 1,
            space: 'personal',
            project_id: 'demo-a',
            owner_actor_id: 'actor-a',
            kind: 'episode',
            stage: 'general',
            status: 'normal',
            actor_id: 'actor-a',
            operation_id: 'op-ep-1',
          }),
        ],
      },
    }))

    // Pure non-committing transaction must NOT increment partition_rev or create disk file
    const dryRunRev = await store.transactPartition(
      projectKey,
      (view, aux) => {
        assert.equal(view.partition_rev, 1)
        assert.equal(aux.isProjectRegistered('demo-a'), true)
        assert.equal(aux.isProjectRegistered('unknown-proj'), false)
        assert.equal(aux.getPersonalView('actor-a')?.getRecord('E1', 1)?.id, 'E1')
        return { commit: false, value: view.partition_rev }
      },
      { preloadPersonalActorId: 'actor-a' },
    )
    assert.equal(dryRunRev, 1)
    assert.equal(existsSync(getPartitionFilePath(dirA, projectKey)), false)

    // Multi-row batch commit (>2 records & >2 proposals + receipts + pin) increments partition_rev once (1 -> 2)
    const wpKey = makeWorkingPlanKey('demo-a', 'storage.format', { build: '42', environment: 'test' })
    const ownerReceiptKey = JSON.stringify(['synthetic-owner', 'owner-op-1'])
    const ownerReceipt: OwnerActionReceipt = {
      owner_action_id: 'W1',
      reviewer: 'synthetic-owner',
      owner_operation_id: 'owner-op-1',
      action: 'pin',
      recorded_at: '2026-12-25T01:00:00Z',
      payload_hash: 'a'.repeat(64),
      committed_partition_rev: 2,
      target_ref: { id: 'D1', rev: 1 },
      result: { ok: true },
    }

    await store.transactPartition(projectKey, (view) => {
      assert.equal(view.partition_rev, 1)
      return {
        commit: true,
        value: 'committed-batch',
        mutation: {
          next_record_seq: 5,
          next_proposal_seq: 4,
          upsert_records: [
            makeSyntheticRecord({
              id: 'D1',
              rev: 1,
              kind: 'decision',
              stage: 'planned',
              status: 'confirmed',
              topic: 'import.default',
              conditions: {},
              conclusion_category: 'decision',
              conclusion_key: 'conclusion:import.default',
              confirmed_at: '2026-12-25T01:00:00Z',
              reviewer: 'synthetic-owner',
              operation_id: 'seed:D1@1',
            }),
            makeSyntheticRecord({ id: 'R1', rev: 1, status: 'superseded', superseded_by: { id: 'R1', rev: 2 }, superseded_at: '2026-12-25T01:00:00Z', supersede_reason: 'rev2' }),
            makeSyntheticRecord({ id: 'R1', rev: 2, status: 'normal', replaces: { id: 'R1', rev: 1 }, text: 'Updated observation rev 2' }),
            makeSyntheticRecord({
              id: 'R2',
              rev: 1,
              kind: 'working_plan',
              stage: 'general',
              status: 'normal',
              topic: 'storage.format',
              conditions: { environment: 'test', build: '42' },
              working_plan_key: wpKey,
              based_on: [{ id: 'D1', rev: 1 }],
              change_reason: 'Initial working plan',
              operation_id: 'op-wp-1',
            }),
          ],
          upsert_proposals: [
            makeSyntheticProposal({ id: 'P1', status: 'rejected', reviewed_at: '2026-12-25T00:30:00Z', reviewer: 'synthetic-owner' }),
            makeSyntheticProposal({
              id: 'P2',
              origin: 'owner_reopen',
              operation_id: undefined,
              owner_action_id: 'W0',
              owner_initiated_by: 'synthetic-owner',
              status: 'pending',
              reopened_from: { proposal_id: 'P1', candidate_rev: 1 },
            }),
            makeSyntheticProposal({ id: 'P3', status: 'pending', topic: 'third' } as unknown as Partial<ProposalEntry>),
          ],
          put_operation: {
            key: 'op-key-1',
            receipt: makeSyntheticReceipt({ operation_id: 'op-wp-1', result: { status: 'recorded', id: 'R2', rev: 1, reasons: [] } }),
          },
          put_owner_action: {
            key: ownerReceiptKey,
            receipt: ownerReceipt,
          },
          next_pinned: { id: 'D1', rev: 1 },
          append_pin_events: [
            { action: 'pin', id: 'D1', rev: 1, owner_action_id: 'W1', reviewer: 'synthetic-owner', timestamp: '2026-12-25T01:00:00Z' },
          ],
        },
      }
    })

    // Open consistent ReadSnapshot at partition_rev = 2
    const snap = await store.openReadSnapshot([globalKey, projectKey, personalKey], {
      readAt: '2026-12-25T02:00:00Z',
    })
    assert.equal(snap.readAt, '2026-12-25T02:00:00Z')
    assert.ok(snap.registry.projects['demo-a'])

    const projViewAtRev2 = snap.getPartition(projectKey)
    assert.ok(projViewAtRev2)
    assert.equal(projViewAtRev2.partition_rev, 2)
    assert.deepEqual(projViewAtRev2.pinned, { id: 'D1', rev: 1 })
    assert.deepEqual(
      projViewAtRev2.getRecordVersions('R1').map((r) => r.rev),
      [1, 2],
    )
    assert.equal(projViewAtRev2.getRecord('R1')?.rev, 2)
    assert.equal(projViewAtRev2.getRecord('R1', 1)?.status, 'superseded')
    assert.deepEqual(
      projViewAtRev2.getRecordsByRefs([{ id: 'D1', rev: 1 }, { id: 'MISSING', rev: 1 }]).map((r) => r?.id),
      ['D1', undefined],
    )
    assert.equal(projViewAtRev2.queryVisibleRecords().length, 3)
    assert.equal(projViewAtRev2.listProposals('pending').length, 2)

    // Mutate project partition to rev = 3 while snap is still open -> snap MUST still see rev = 2!
    await store.transactPartition(projectKey, (view) => {
      assert.equal(view.partition_rev, 2)
      assert.equal(view.hasRecordId('D1'), true)
      assert.equal(view.hasRecordId('NOPE'), false)
      assert.equal(view.hasProposalId('P2'), true)
      assert.equal(view.getOperationReceipt('op-key-1')?.operation_id, 'op-wp-1')
      assert.equal(view.getOwnerActionReceipt(ownerReceiptKey)?.owner_action_id, 'W1')
      assert.equal(view.getLatestRecord('R1')?.rev, 2)
      assert.equal(view.findReopenedSuccessor('P1')?.id, 'P2')
      assert.equal(view.findActiveByConclusionKey('conclusion:import.default')?.id, 'D1')
      assert.equal(view.findActiveByConclusionKey('conclusion:import.default', 'D1'), undefined)
      assert.equal(view.findLatestByWorkingPlanKey(wpKey)?.id, 'R2')
      return {
        commit: true,
        value: undefined,
        mutation: {
          next_pinned: null,
          append_pin_events: [{ action: 'unpin', id: 'D1', rev: 1, owner_action_id: 'W1' }],
        },
      }
    })

    // Snapshot isolation holds across concurrent commit
    assert.equal(snap.getPartition(projectKey)?.partition_rev, 2)
    assert.deepEqual(snap.getPartition(projectKey)?.pinned, { id: 'D1', rev: 1 })
    assert.equal((await store.loadPartition(projectKey)).partition_rev, 3)
    assert.equal((await store.loadPartition(projectKey)).pinned, null)

    // Releasing snapshot blocks further reads from it
    snap.release()
    assert.throws(
      () => snap.getPartition(projectKey),
      (err: unknown) => err instanceof StoreError && err.code === 'invalid_state',
    )
  })
})

test('D04 (store): 5-stage fault injection (before_write, before_sync, before_reread, before_replace, after_replace) and external tamper cache invalidation', async () => {
  await withTwoFreshTempDirs(async (dirA) => {
    const key: PartitionKey = { space: 'project', project_id: 'demo-fault' }
    let injectStage: 'before_write' | 'before_sync' | 'before_reread' | 'before_replace' | 'after_replace' | null = null

    const store = createStore({
      dataDir: dirA,
      onWriteStage: async (stage) => {
        if (injectStage === stage) {
          throw new Error(`injected fault at ${stage}`)
        }
      },
    })

    // Initial commit -> partition_rev = 2, warm in cache
    await store.transactPartition(key, () => ({
      commit: true,
      value: undefined,
      mutation: {
        next_record_seq: 2,
        upsert_records: [makeSyntheticRecord({ id: 'R1', rev: 1, project_id: 'demo-fault', operation_id: 'op-init' })],
        put_operation: {
          key: 'op-init',
          receipt: makeSyntheticReceipt({ operation_id: 'op-init', result: { status: 'recorded', id: 'R1', rev: 1, reasons: [] } }),
        },
      },
    }))

    const targetPath = getPartitionFilePath(dirA, key)
    const committedRev2Raw = await readFile(targetPath, 'utf8')

    // Pre-replace faults MUST leave both disk AND warm in-memory cache at partition_rev = 2
    const preCommitStages = ['before_write', 'before_sync', 'before_reread', 'before_replace'] as const
    for (const stage of preCommitStages) {
      injectStage = stage
      await assert.rejects(
        () =>
          store.transactPartition(key, () => ({
            commit: true,
            value: undefined,
            mutation: {
              next_record_seq: 3,
              upsert_records: [makeSyntheticRecord({ id: 'R2', rev: 1, project_id: 'demo-fault', operation_id: `op-fail-${stage}` })],
            },
          })),
        new RegExp(`injected fault at ${stage}`),
      )
      injectStage = null

      // Disk unchanged and zero .tmp leftovers
      assert.equal(await readFile(targetPath, 'utf8'), committedRev2Raw)
      assert.deepEqual(await readdir(path.dirname(targetPath)), ['demo-fault.json'])

      // Warm cache MUST match disk (rev = 2, only R1)
      const snap = await store.openReadSnapshot([key])
      const view: PartitionReadView = snap.getPartition(key)!
      assert.equal(view.partition_rev, 2)
      assert.equal(view.state.records.length, 1)
      assert.equal(view.getRecord('R2'), undefined)
      snap.release()
    }

    // Stage 5: after_replace (atomic rename succeeded on disk, error thrown before caller gets response)
    injectStage = 'after_replace'
    const runIdempotentWrite = () =>
      store.transactPartition(key, (view: PartitionTxLookup) => {
        const existing = view.getOperationReceipt('op-after-replace')
        if (existing) {
          return { commit: false, value: { replayed: true, receipt: existing.result, rev: view.partition_rev } }
        }
        return {
          commit: true,
          value: {
            replayed: false,
            receipt: { status: 'recorded' as const, id: 'R2', rev: 1, reasons: [] },
            rev: view.partition_rev + 1,
          },
          mutation: {
            next_record_seq: 3,
            upsert_records: [makeSyntheticRecord({ id: 'R2', rev: 1, project_id: 'demo-fault', operation_id: 'op-after-replace' })],
            put_operation: {
              key: 'op-after-replace',
              receipt: makeSyntheticReceipt({
                operation_id: 'op-after-replace',
                result: { status: 'recorded', id: 'R2', rev: 1, reasons: [] },
              }),
            },
          },
        }
      })

    await assert.rejects(runIdempotentWrite, /injected fault at after_replace/)
    injectStage = null

    // Retry with same operation_id replays receipt from committed rev = 3 without creating rev = 4
    const retryRes = await runIdempotentWrite()
    assert.equal(retryRes.replayed, true)
    assert.equal(retryRes.rev, 3)
    assert.equal(retryRes.receipt.id, 'R2')
    const diskState = JSON.parse(await readFile(targetPath, 'utf8')) as PartitionState
    assert.equal(diskState.partition_rev, 3)
    assert.equal(diskState.records.length, 2)

    // External tamper on disk while store cache is warm:
    // 1) Valid external edit -> cache invalidates via stat check and reloads new partition_rev = 9
    const externallyEdited: PartitionState = { ...diskState, partition_rev: 9 }
    await writeFile(targetPath, `${JSON.stringify(externallyEdited, null, 2)}\n`, 'utf8')
    const afterExternalValid = await store.openReadSnapshot([key])
    assert.equal(afterExternalValid.getPartition(key)?.partition_rev, 9)
    afterExternalValid.release()

    // 2) Corrupt external edit -> cache invalidates and fails closed with corrupt_data
    await writeFile(targetPath, '{ tampered corrupt json', 'utf8')
    await assert.rejects(
      () => store.openReadSnapshot([key]),
      (err: unknown) => err instanceof StoreError && err.code === 'corrupt_data',
    )

    // 3) External deletion -> cache invalidates and serves clean empty partition (rev = 1)
    await rm(targetPath)
    const afterDelete = await store.openReadSnapshot([key])
    assert.equal(afterDelete.getPartition(key)?.partition_rev, 1)
    assert.equal(afterDelete.getPartition(key)?.state.records.length, 0)
    afterDelete.release()
  })
})
