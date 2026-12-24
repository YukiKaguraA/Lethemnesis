/** Portable v0.1 JSON. The runtime registry and host credentials never travel with a bundle. */
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  detectRejectedContent, hashOperationPayload, isFormalCategoryWrite, makeConclusionKey, makeOperationKey,
  reasons, validateChangeInput,
} from './policy.ts'
import {
  assertSafeDataDir, assertValidPartitionId, getPartitionFilePath, getRegistryFilePath,
  getRestoreMarkerPath, normalizeProjectPath, RESTORE_IN_PROGRESS_MARKER,
  validatePartitionState, validateProjectRegistry, writeJsonAtomic,
} from './store.ts'
import {
  CHANGE_ACTIONS, CONCLUSION_CATEGORIES, deriveConclusionCategory, KINDS, PRODUCERS,
  PROPOSAL_STATUSES, RECORD_LIFECYCLE_STATUSES, RISK_REASONS, SCHEMA_VERSION, SPACES, STAGES,
  type BundleValidationResult, type ExportBundle, type ExportScopeSelection, type PartitionKey,
  type PartitionState, type ProjectRegistry, type ProjectRegistryEntry, type ProposalEntry,
  type RecordEntry, type RestoreBindingInput, type RestoreResult, type SanitizedChange,
  type StorePort, type Target, type TransferModule,
} from './types.ts'

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

// Check free-form metadata (review notes, contributors, display names, etc.) too.
// Reject contaminated evidence rather than silently changing texts used for replay.
const privateLocator = /(?:\b(?:personal|file):\/\/|\b[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'])\/(?:Users|home|private|tmp|var|mnt|opt|root)\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$))/iu
const inlineCredential = /\b(?:api[_-]?key|auth(?:orization)?|(?:access|refresh|action|api|csrf|auth)?[_-]?token|password|secret)\s*[:=]\s*\S/i
const text = z.string().refine(s => s.trim().length > 0 &&
  !privateLocator.test(s) && !inlineCredential.test(s) &&
  !detectRejectedContent({ topic: '', text: s, basis: '' }))
const id = text.refine(s => {
  try { assertValidPartitionId(s); return true } catch { return false }
})
const positive = z.number().int().positive().lt(Number.MAX_SAFE_INTEGER)
const ref = z.strictObject({ id: text, rev: positive })
const roots = z.array(text).nonempty()
const conditions = z.record(
  text.refine(k => !/^(?:__proto__|prototype|constructor|.*token|.*secret|password|api[_-]?key|authorization)$/i.test(k)),
  z.union([text, z.number(), z.boolean()]),
).refine(c => ['environment', 'build', 'branch', 'version'].every(k => c[k] === undefined || typeof c[k] === 'string'))

const author = { actor_id: id, host: text, instance: text, producer: z.enum(PRODUCERS) }
const changeFields = {
  kind: z.enum(KINDS), stage: z.enum(STAGES), topic: text, text, basis: text,
  root_source_ids: roots, next_step: text.optional(), linked_event_id: text.optional(),
  replaces: ref.optional(), participants: z.array(text).optional(), event_time: text.optional(),
  firsthand: z.boolean().optional(),
}
const change = z.strictObject({
  ...changeFields, conditions: conditions.optional(), action: z.enum(CHANGE_ACTIONS).optional(),
})
const recordChange = z.object({ ...changeFields, conditions })
const entry = {
  ...author, id: text, space: z.enum(SPACES), project_id: id.optional(), owner_actor_id: id.optional(),
  created_at: text, updated_at: text, operation_id: text, conclusion_key: text.optional(),
  supporting_bases: z.array(text), reviewer: text.optional(), review_note: text.optional(),
  contributors: z.array(z.strictObject({
    ...author, basis: text, root_source_ids: roots, timestamp: text,
  })).nonempty(),
}
const record = z.strictObject({
  ...entry, ...recordChange.shape, rev: positive, status: z.enum(RECORD_LIFECYCLE_STATUSES),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES).optional(), scope_upgraded: z.boolean().optional(),
  proposal_id: text.optional(), confirmed_at: text.optional(), superseded_by: ref.optional(),
  superseded_at: text.optional(), supersede_reason: text.optional(), withdrawn_at: text.optional(),
  withdrawn_by: text.optional(), withdrawn_reason: text.optional(), withdrawal_proposal_id: text.optional(),
})
const risks = z.array(z.enum(RISK_REASONS))
const proposal = z.strictObject({
  ...entry, candidate_rev: positive, status: z.enum(PROPOSAL_STATUSES), change,
  target_record_id: text.optional(), target_expected_rev: positive.optional(),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES), scope_upgraded: z.boolean(),
  reasons: risks.nonempty(), reviewed_at: text.optional(), resulting_record_id: text.optional(),
  resulting_rev: positive.optional(),
})
// The provisional exporter included the old process's loopback review link.
// Recognize only its exact format, never follow it, and drop it before reuse.
const portableResult = z.strictObject({
  status: z.enum(['recorded', 'pending', 'duplicate']), id: text,
  rev: positive.optional(), candidate_rev: positive.optional(), reasons: risks, message: text.optional(),
  review_url: z.string().optional(),
}).refine(result => {
  if (result.review_url === undefined) return true
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/\?proposal=(P\d+)$/.exec(result.review_url)
  return !!match && Number(match[1]) <= 65535 && match[2] === result.id &&
    result.candidate_rev !== undefined && result.status !== 'recorded'
}).transform(({ review_url: _oldLink, ...result }) => result)

const receipt = z.strictObject({
  operation_id: text, actor_id: id, host: text, instance: text, recorded_at: text,
  payload_hash: z.string().regex(/^[0-9a-f]{64}$/),
  result: portableResult,
})
const version = z.literal(SCHEMA_VERSION)
const partition = z.strictObject({
  schema_version: version, space: z.enum(SPACES), project_id: id.optional(), owner_actor_id: id.optional(),
  next_record_seq: positive, next_proposal_seq: positive, records: z.array(record),
  proposals: z.array(proposal), operations: z.record(text, receipt),
})
const bundleSchema = z.strictObject({
  schema_version: version, exported_at: text,
  scopes: z.strictObject({ global: z.boolean(), project_ids: z.array(id), personal_actor_ids: z.array(id) }),
  projects: z.array(z.strictObject({ project_id: id, display_name: text.optional() })),
  partitions: z.strictObject({
    global: partition.optional(), projects: z.record(id, partition), personal: z.record(id, partition),
  }),
})

function checkEntry(state: PartitionState, item: RecordEntry | ProposalEntry, content: SanitizedChange) {
  check(state.space === item.space && state.owner_actor_id === item.owner_actor_id &&
    (state.space === 'personal' || state.project_id === item.project_id), 'Entry scope mismatch')
  if (state.space === 'personal') {
    check(item.actor_id === state.owner_actor_id && !item.scope_upgraded &&
      item.contributors.every(c => c.actor_id === item.actor_id), 'Personal owner mismatch')
  }
  const target: Target = item.space === 'global' ? { space: 'global' }
    : item.space === 'project' ? { space: 'project', project_id: item.project_id! }
    : { space: 'personal', project_id: item.project_id }
  const parsed = validateChangeInput(target, content, item, { now: item.created_at })
  check(parsed.ok, 'Invalid change or evidence')
  const first = item.contributors[0]!
  const evidence = [...new Set(item.contributors.flatMap(c => c.root_source_ids))]
  check(first.actor_id === item.actor_id && first.host === item.host && first.instance === item.instance &&
    first.basis === content.basis && JSON.stringify(evidence) === JSON.stringify(content.root_source_ids),
  'Inconsistent contributor or root evidence')
  // Receipt hashes refer to the very first write, before later evidence was merged.
  // The original personal pointer of an excerpt is deliberately unavailable.
  const op = state.operations[makeOperationKey(item, item.operation_id)]
  if (op && !item.scope_upgraded && !('proposal_id' in item && item.proposal_id)) {
    const initial = { ...parsed.value.change, root_source_ids: first.root_source_ids }
    check(op.payload_hash === hashOperationPayload(target, initial), 'Original operation payload mismatch')
  }
  const category = deriveConclusionCategory(content.kind, content.stage)
  const formal = isFormalCategoryWrite(state.space, content.kind, content.stage)
  const key = formal ? makeConclusionKey(target, content.topic, content.conditions, category) : undefined
  check(item.conclusion_key === key && (item.conclusion_category === undefined && !formal ||
    item.conclusion_category === category), 'Invalid conclusion identity')
}

function checkPartition(state: PartitionState, key: PartitionKey) {
  validatePartitionState(state, key, 'invalid_state')
  const refKey = (id: string, rev: number) => JSON.stringify([id, rev])
  const records = new Map(state.records.map(r => [refKey(r.id, r.rev), r]))
  const proposals = new Map(state.proposals.map(p => [p.id, p]))
  const active = new Set<string>()
  const receiptFor = (item: RecordEntry | ProposalEntry) =>
    state.operations[makeOperationKey(item, item.operation_id)]?.result
  check(records.size === state.records.length && proposals.size === state.proposals.length,
    'Duplicate record revision or proposal')

  for (const r of state.records) {
    checkEntry(state, r, recordChange.parse(r))
    if (r.status === 'confirmed' && r.conclusion_key) {
      check(!active.has(r.conclusion_key), 'Multiple active conclusions')
      active.add(r.conclusion_key)
    }
    const superseded = r.status === 'superseded'
    const withdrawn = r.status === 'withdrawn'
    check(superseded === !!r.superseded_by && superseded === !!r.superseded_at &&
      superseded === !!r.supersede_reason, 'Invalid supersession')
    check(withdrawn === !!r.withdrawn_at && withdrawn === !!r.withdrawn_by &&
      withdrawn === !!r.withdrawn_reason, 'Invalid withdrawal')
    if (r.superseded_by) {
      const newer = records.get(refKey(r.id, r.rev + 1))
      check(r.superseded_by.id === r.id && r.superseded_by.rev === r.rev + 1 &&
        newer?.replaces?.rev === r.rev, 'Missing successor')
    }
    if (r.replaces || r.rev > 1) {
      check(r.replaces?.id === r.id && r.replaces.rev === r.rev - 1 &&
        records.get(refKey(r.id, r.rev - 1))?.status === 'superseded', 'Missing predecessor')
    }
    check(!!r.confirmed_at === !!r.reviewer && (r.status !== 'confirmed' || !!r.confirmed_at) &&
      (r.status !== 'normal' || (!r.confirmed_at && !r.conclusion_key)), 'Invalid confirmation')
    if (r.withdrawal_proposal_id) {
      const p = proposals.get(r.withdrawal_proposal_id)
      check(withdrawn && p?.status === 'approved' && p.change.action === 'withdraw' &&
        p.resulting_record_id === r.id && p.resulting_rev === r.rev, 'Missing withdrawal proposal')
    }
    if (r.proposal_id) {
      const p = proposals.get(r.proposal_id)
      check(r.confirmed_at && p?.status === 'approved' && !p.change.action &&
        p.resulting_record_id === r.id && p.resulting_rev === r.rev &&
        p.operation_id === r.operation_id && p.actor_id === r.actor_id &&
        p.change.kind === r.kind && p.change.stage === r.stage && p.change.text === r.text &&
        p.change.basis === r.basis && p.change.topic === r.topic &&
        p.conclusion_key === r.conclusion_key, 'Invalid approved revision')
    } else if (r.operation_id !== 'seed:' + r.id + '@' + r.rev || !r.confirmed_at) {
      const op = receiptFor(r)
      check(!r.confirmed_at && op?.status === 'recorded' && op.id === r.id && op.rev === r.rev,
        'Missing original record receipt')
    }
  }

  for (const p of state.proposals) {
    checkEntry(state, p, p.change)
    const target = p.change.replaces
    const previous = target && records.get(refKey(target.id, target.rev))
    check(p.target_record_id === target?.id && p.target_expected_rev === target?.rev &&
      (!target || previous), 'Invalid proposal target')
    const expected = reasons({ ...p.change, space: p.space, mutatesFormal: !!previous?.confirmed_at,
      widensScope: p.scope_upgraded })
    check(JSON.stringify(expected) === JSON.stringify(p.reasons), 'Invalid routing reasons')
    const op = receiptFor(p)
    check(op?.status === 'pending' && op.id === p.id && op.candidate_rev === 1, 'Missing proposal receipt')
    const resolved = p.status !== 'pending'
    check(resolved === !!p.reviewed_at && resolved === !!p.reviewer &&
      (resolved || !p.review_note), 'Invalid proposal review')
    if (p.status === 'approved') {
      check(p.resulting_record_id && p.resulting_rev, 'Missing approval result')
      const r = records.get(refKey(p.resulting_record_id, p.resulting_rev))
      check(r && (p.change.action === 'withdraw'
        ? r.withdrawal_proposal_id === p.id && previous === r
        : r.proposal_id === p.id && r.replaces?.id === target?.id && r.replaces?.rev === target?.rev),
      'Approval result mismatch')
    } else {
      check(!p.resulting_record_id && !p.resulting_rev, 'Unexpected approval result')
    }
  }

  for (const [key, op] of Object.entries(state.operations)) {
    check(key === makeOperationKey({ ...op, producer: 'agent_direct' }, op.operation_id) &&
      (!state.owner_actor_id || state.owner_actor_id === op.actor_id), 'Invalid operation identity')
    const result = op.result
    check(result.id && !!result.candidate_rev !== !!result.rev, 'Invalid replay revision')
    if (result.candidate_rev) {
      const p = proposals.get(result.id)
      check(result.status !== 'recorded' && p && result.candidate_rev <= p.candidate_rev &&
        (result.status !== 'pending' || receiptFor(p) === result) &&
        JSON.stringify(result.reasons) === JSON.stringify(p.reasons), 'Invalid proposal replay')
    } else {
      check(result.status !== 'pending' && records.has(refKey(result.id, result.rev!)), 'Invalid record replay')
    }
  }
}

function partitions(bundle: ExportBundle): Array<[PartitionKey, PartitionState]> {
  const result: Array<[PartitionKey, PartitionState]> = []
  if (bundle.partitions.global) result.push([{ space: 'global' }, bundle.partitions.global])
  for (const project_id of bundle.scopes.project_ids) {
    result.push([{ space: 'project', project_id }, bundle.partitions.projects[project_id]!])
  }
  for (const actor_id of bundle.scopes.personal_actor_ids) {
    result.push([{ space: 'personal', actor_id }, bundle.partitions.personal[actor_id]!])
  }
  return result
}

function checkIds(ids: readonly string[], keys: readonly string[]) {
  const wanted = new Set(ids)
  check(new Set(ids.map(s => s.toUpperCase())).size === ids.length &&
    new Set(keys).size === ids.length && keys.length === ids.length && keys.every(k => wanted.has(k)),
  'Missing, duplicate or unexpected scope')
}

// Check the input before a schema parser can silently omit reserved map keys.
function checkMapKeys(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    check(key !== '__proto__' && key !== 'prototype' && key !== 'constructor', 'Invalid map key')
    checkMapKeys(child)
  }
}

export function validateBundle(raw: unknown): BundleValidationResult {
  try {
    checkMapKeys(raw)
    const parsed = bundleSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: 'Invalid or unsupported portable v0.1 bundle' }
    // Use a detached snapshot so callers cannot mutate a validated bundle during I/O.
    const bundle: ExportBundle = parsed.data
    const { scopes, projects, partitions: data } = bundle
    check(scopes.global || scopes.project_ids.length || scopes.personal_actor_ids.length, 'No scope selected')
    check(scopes.global === !!data.global, 'Global scope mismatch')
    checkIds(scopes.project_ids, Object.keys(data.projects))
    checkIds(scopes.project_ids, projects.map(p => p.project_id))
    checkIds(scopes.personal_actor_ids, Object.keys(data.personal))
    for (const [key, state] of partitions(bundle)) checkPartition(state, key)
    return { ok: true, bundle }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'Invalid portable bundle' }
  }
}

async function portablePartition(store: StorePort, key: PartitionKey) {
  const state = await store.loadPartition(key)
  const operations = Object.fromEntries(Object.entries(state.operations).map(([k, receipt]) => {
    const { review_url: _local, ...result } = receipt.result
    return [k, { ...receipt, result }]
  }))
  return { ...state, operations }
}

const selectionSchema = z.strictObject({
  project_id: id.optional(), include_global: z.boolean().optional(), include_personal_actor_id: id.optional(),
})

export async function exportBundle(store: StorePort, selection: ExportScopeSelection, now: string): Promise<ExportBundle> {
  const parsed = selectionSchema.safeParse(selection)
  check(parsed.success, 'Invalid export selection')
  const { project_id, include_global, include_personal_actor_id: actor_id } = parsed.data
  return store.runExclusive(async () => {
    const projects: Record<string, PartitionState> = {}
    const personal: Record<string, PartitionState> = {}
    const metadata: ExportBundle['projects'][number][] = []
    if (project_id) {
      const registry = await store.loadRegistry()
      const project = Object.hasOwn(registry.projects, project_id) && registry.projects[project_id]
      check(project || (await store.listPartitions()).some(k =>
        k.space === 'project' && k.project_id === project_id), 'Unknown project')
      const label = project && project.display_name
      metadata.push(label && text.safeParse(label).success ? { project_id, display_name: label } : { project_id })
      projects[project_id] = await portablePartition(store, { space: 'project', project_id })
    }
    if (actor_id) personal[actor_id] = await portablePartition(store, { space: 'personal', actor_id })
    const validated = validateBundle({
      schema_version: SCHEMA_VERSION, exported_at: now,
      scopes: { global: !!include_global, project_ids: Object.keys(projects), personal_actor_ids: Object.keys(personal) },
      projects: metadata,
      partitions: {
        projects, personal,
        ...(include_global ? { global: await portablePartition(store, { space: 'global' }) } : {}),
      },
    })
    if (!validated.ok) throw new Error(validated.message)
    return validated.bundle
  })
}

const bindingSchema = z.strictObject({
  project_paths: z.record(id, z.array(z.string().refine(s =>
    s.trim() === s && path.isAbsolute(s) && !s.split(/[\\/]/).includes('..')))).optional(),
})

function makeRegistry(bundle: ExportBundle, bindings: RestoreBindingInput | undefined, now: string): ProjectRegistry {
  checkMapKeys(bindings)
  const result = bindingSchema.safeParse(bindings === undefined ? {} : bindings)
  check(result.success && text.safeParse(now).success, 'Invalid restore bindings or timestamp')
  const projects: Record<string, ProjectRegistryEntry> = {}
  for (const [key, aliases] of Object.entries(result.data.project_paths ?? {})) {
    const meta = bundle.projects.find(p => p.project_id === key)
    check(meta, 'Binding refers to an unselected project')
    if (!aliases.length) continue
    projects[key] = { ...meta, paths: aliases.map(normalizeProjectPath), created_at: now, updated_at: now }
  }
  return validateProjectRegistry({ schema_version: SCHEMA_VERSION, projects }, 'invalid_state')
}

async function claimEmptyDirectory(dir: string, now: string) {
  const stat = await lstat(dir)
  check(stat.isDirectory() && !stat.isSymbolicLink() && !path.relative(dir, await realpath(dir)),
    'Restore target must be a real directory')
  check((await readdir(dir)).length === 0, 'Restore target must be empty')
  const marker = getRestoreMarkerPath(dir)
  const file = await open(marker, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify({ marker: RESTORE_IN_PROGRESS_MARKER, started_at: now }) + '\n')
    await file.sync()
  } finally {
    await file.close()
  }
  // A second restorer may have completed between the first listing and exclusive creation.
  const claimed = await readdir(dir)
  if (claimed.length !== 1 || claimed[0] !== RESTORE_IN_PROGRESS_MARKER) {
    await unlink(marker)
    throw new Error('Restore target must be empty')
  }
  return marker
}

export async function restoreBundle(
  targetDataDir: string, raw: unknown, options?: Parameters<TransferModule['restoreBundle']>[2],
): Promise<RestoreResult> {
  try {
    const dir = assertSafeDataDir(targetDataDir)
    const validated = validateBundle(raw)
    if (!validated.ok) throw new Error(validated.message)
    const { bundle } = validated
    const now = options?.now ?? new Date().toISOString()
    const registry = makeRegistry(bundle, options?.bindings, now)
    const writes = partitions(bundle).map(([key, state]) => ({
      key, state, file: getPartitionFilePath(dir, key),
    }))
    const marker = await claimEmptyDirectory(dir, now)
    // After the first attempted write, any failure leaves the quarantine marker in place.
    for (const { key, state, file } of writes) {
      await writeJsonAtomic(file, state, { validateParsed: value => validatePartitionState(value, key) })
    }
    await writeJsonAtomic(getRegistryFilePath(dir), registry, { validateParsed: validateProjectRegistry })
    await unlink(marker)
    return {
      ok: true, project_ids: bundle.scopes.project_ids, restored_partitions: writes.map(w => w.key),
      // Personal identities can only be reattached by a host, never by imported data.
      requires_rebinding: bundle.scopes.personal_actor_ids.length > 0 ||
        bundle.scopes.project_ids.some(k => !Object.hasOwn(registry.projects, k)),
    }
  } catch (err) {
    return {
      ok: false, restored_partitions: [], project_ids: [], requires_rebinding: false,
      message: err instanceof Error ? err.message : 'Restore failed',
    }
  }
}
