import { randomUUID } from 'node:crypto'
import {
  canonicalizeJson, deriveWorkingPlanState, findForbiddenFields, isExplicitBlockerEventRecord,
  isPlainObject, isWriteBlockedSession, makeBlockerGroupKey, normalizeConditions,
  parseUtcTimestampMs, validateBinding, validateTarget,
} from './policy.ts'
import { KINDS, STAGES } from './types.ts'
import type {
  Conditions, DerivedWorkingPlanState, ErrorResult, ReadContext, ReadModule, RecordDetail,
  RecordEntry, RecordRef, RecordSummary, SearchQuery, StaleCursorErrorResult, Target,
} from './types.ts'

type Fields = {
  history_revs: number[]
  history_revs_complete: boolean
  conditions_incomplete?: boolean
  event_time?: string
  owner_edit?: boolean
  based_on?: readonly RecordRef[]
  valid_until?: string
  plan_action?: 'conclude' | 'resume'
  plan_closed?: boolean
  change_reason?: string
} & Partial<DerivedWorkingPlanState>
type Detail = RecordDetail & Fields
type Hit = { match_kind: 'exact' | 'cjk_candidate'; matched_fragments: string[] }
type Summary = RecordSummary & Fields & Partial<Hit> & Pick<RecordDetail, 'source_status' | 'source_warning'> & {
  summary_truncated: boolean
  shortened_fields?: string[]
}
type DirectoryEntry = Pick<Summary, 'id' | 'rev' | 'topic' | 'conditions' | 'kind' |
  'history_revs' | 'history_revs_complete' | 'plan_state'>
type PageOptions = { limit?: number; cursor?: string }
type Narrow = { topic?: string; conditions?: Conditions }
type Handoff = PageOptions & Narrow & { mode: 'handoff' }
type Directory = PageOptions & { mode: 'scope_summary' }
type Filter = PageOptions & Narrow & {
  mode: 'filter'
  terms?: string
  match?: 'exact' | 'cjk'
  kinds?: readonly string[]
  stages?: readonly string[]
  from?: string
  until?: string
}
export type PageQuery = Filter | Directory | Handoff

const slotOrder = ['current_plans', 'tests', 'blockers', 'decisions', 'recheck_plans'] as const
type Slot = typeof slotOrder[number]
type Groups<T> = Record<Slot, T>
function groups<T>(make: (slot: Slot) => T): Groups<T> {
  return Object.fromEntries(slotOrder.map(k => [k, make(k)])) as Groups<T>
}

type Stop = 'exhausted' | 'page_limit' | 'byte_limit' | 'summary_shortened' | 'no_match_in_scope'
type Page<T> = { coverage: string; stop_reason: Stop; complete: boolean; truncated: boolean; next_cursor: string | null; items: T[] }
type HandoffPage = Page<Summary> & { slots: Groups<RecordRef[]>; slot_counts: Groups<{total: number; returned: number}> }
type QueryPage = HandoffPage | Page<Summary> | Page<DirectoryEntry>
type Problem = { error: 'unbound' | 'unavailable' | 'needs_input' | 'item_too_large'; field_path?: string; minimal_example?: object; message?: string }
type PageError = Problem | StaleCursorErrorResult
type BatchRow = { ref: RecordRef } & ({ item: Detail } | { error: 'unavailable' } | { deferred: true })
type Batch = {
  truncated: boolean; stop_reason: 'byte_limit' | 'exhausted'
  remaining_refs: RecordRef[]; single_only_refs: RecordRef[]; items: BatchRow[]
}

type Cursor = { identity: string; request: string; revision: string; readAt: string; offset: number; deadline: number }
// A daemon can own its own bounded handle table. Handles never embed query contents.
export function createReadCursors() {
  const values = new Map<string, Cursor>()
  return {
    resolve: (handle: string) => values.get(handle),
    save(handle: string, entry: Cursor) {
      if (values.size >= 512) values.delete(values.keys().next().value!)
      values.set(handle, entry)
    },
    clear: () => values.clear(),
  }
}
const processCursors = createReadCursors()
export interface SnapshotContext extends ReadContext {
  readonly readAt?: string
  readonly registryRevision?: string | number
  readonly cursors?: ReturnType<typeof createReadCursors>
}

type ReadOperation = 'search' | 'handoff' | 'batch'
function invalid(field_path: string, message = 'Check this field and retry', op: ReadOperation = 'search'): Problem {
  const target = { space: 'project', project_id: 'demo' }
  const minimal_example = op === 'batch' || field_path.startsWith('refs')
    ? { target, refs: [{ id: 'R1', rev: 1 }] }
    : { target, query: { mode: op === 'handoff' ? 'handoff' : 'filter' } }
  return { error: 'needs_input', field_path, message, minimal_example }
}
const oversized: Problem = { error: 'item_too_large', message: 'Narrow the query or inspect the local archive.' }
const stale: StaleCursorErrorResult = {
  error: 'stale_cursor', restart_from_first_page: true, message: 'Restart from the first page.',
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
function fits(value: unknown, maxBytes = 12_000) {
  const json = JSON.stringify(value)
  return Buffer.byteLength(json) <= maxBytes && Array.from(json).length <= 7500
}
const textField = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
const refOf = ({ id, rev }: RecordRef): RecordRef => ({ id, rev })

type Scope = { target: Target; records: readonly RecordEntry[] }
type ScopeError = ErrorResult<'unbound' | 'needs_input'>
type BoundScope = Scope & { binding: ReadContext['binding'] }

// Preserve the small legacy error shape for recent, text search and brief.
export function readScope(ctx: ReadContext, raw: Target): Scope | ScopeError {
  const result = resolveScope(ctx, raw, 'search')
  if ('error' in result) return { error: result.error === 'unbound' ? 'unbound' : 'needs_input' }
  return { target: result.target, records: result.records }
}

// Carry the same normalized identity through authorization and cursor binding.
function resolveScope(ctx: ReadContext, raw: Target, op: ReadOperation): BoundScope | Problem {
  const caller = validateBinding(ctx.binding)
  if (!caller.ok) return invalid(caller.result.field_path ?? 'binding', 'Check the host binding', op)
  const { binding } = caller
  const checked = validateTarget(raw, binding, { projectRegistered: ctx.projectRegistered })
  if (!checked.ok) {
    if ('error' in checked.result) return { error: 'unbound' }
    return invalid(checked.result.field_path ?? 'target', 'Check the target fields', op)
  }
  const target = checked.target
  if (op === 'handoff') {
    if (target.space !== 'project') return invalid('target.space', 'Handoff requires a project target', op)
    // Registration alone permits ordinary reads, but handoff requires a bound workspace.
    if (binding.bound_project_id !== target.project_id) return { error: 'unbound' }
  }
  if (isWriteBlockedSession(binding) && (target.space !== 'project' ||
      binding.bound_project_id !== target.project_id)) return { error: 'unbound' }
  if (target.space === 'project') {
    const state = ctx.projectState
    if (state?.space !== 'project' || state.project_id !== target.project_id) {
      return { error: 'unbound' }
    }
    return {
      binding, target,
      records: state.records.filter((r) => r.space === 'project' &&
        r.project_id === target.project_id && r.owner_actor_id === undefined),
    }
  }
  if (target.space === 'personal') {
    const state = ctx.personalState
    if (state?.space !== 'personal' || state.owner_actor_id !== binding.actor_id) {
      return { binding, target, records: [] }
    }
    return {
      binding, target,
      records: state.records.filter((r) => r.space === 'personal' &&
        r.owner_actor_id === binding.actor_id &&
        (target.project_id === undefined || target.project_id === r.project_id)),
    }
  }
  return {
    binding, target,
    records: ctx.globalState.space === 'global' ? ctx.globalState.records.filter((r) =>
      r.space === 'global' && r.project_id === undefined && r.owner_actor_id === undefined) : [],
  }
}

function active(r: RecordEntry): boolean {
  return r.status === 'confirmed' || r.status === 'normal'
}

export function newestFirst(a: RecordEntry, b: RecordEntry): number {
  return Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
    compare(a.id, b.id) || b.rev - a.rev
}

function negativeObservation(text: string): boolean {
  const statement = text.replace(
    /(?:无|没有|未发现|不存在)(?:冲突|矛盾|反证|失败)|\b(?:no|zero|0)\s+(?:conflicts?|failures?|mismatches?)\b/giu,
    '',
  )
  return /矛盾|反证|冲突|不符|不一致|未通过|失败|\b(?:contradicts?|conflicts?|failed|failure|mismatch)\b/iu.test(statement)
}

// v0.1 has no dedicated contradiction field. Require a newer explicitly negative
// observation on the same subject and conditions. Never embed its text in L0.
export function contradictionHint(r: RecordEntry, records: readonly RecordEntry[]): string | undefined {
  if (r.status !== 'confirmed') return undefined
  const conditions = canonicalizeJson(r.conditions)
  const found = records.some((other) =>
    other.kind === 'observation' && active(other) && other.id !== r.id &&
    other.topic === r.topic && other.project_id === r.project_id &&
    Date.parse(other.created_at) > Date.parse(r.confirmed_at ?? r.created_at) &&
    canonicalizeJson(other.conditions) === conditions &&
    negativeObservation(other.text))
  return found ? '有新证据，待核对' : undefined
}

function summary(r: RecordEntry, records: readonly RecordEntry[]): RecordSummary {
  const hint = contradictionHint(r, records)
  return {
    id: r.id, rev: r.rev, status: r.status, kind: r.kind, stage: r.stage, space: r.space,
    topic: r.topic, conditions: r.conditions, text: r.text, timestamp: r.updated_at,
    actor_id: r.actor_id, producer: r.producer, basis: r.basis, root_source_ids: r.root_source_ids,
    uncertain: r.kind === 'hypothesis',
    ...(r.project_id !== undefined && { project_id: r.project_id }),
    ...(r.conclusion_category && { conclusion_category: r.conclusion_category }),
    ...(r.next_step && { next_step: r.next_step }),
    ...(r.supporting_bases.length > 0 && { supporting_bases: r.supporting_bases }),
    ...(hint && { contradiction_hint: hint }),
  }
}

function blockerKey(r: RecordEntry) {
  return makeBlockerGroupKey(r.project_id!, r.topic, r.conditions)
}

function recent(records: readonly RecordEntry[]): RecordEntry[] {
  // An extra source can bump updated_at on a historical event. Determine the
  // winning flag in commit order before sorting ordinary records by timestamp.
  const finalFlags = new Map<string, RecordEntry>()
  for (const r of records) if (isExplicitBlockerEventRecord(r)) finalFlags.set(blockerKey(r), r)
  const ordered = records.filter(r => r.kind !== 'hypothesis' &&
    (!isExplicitBlockerEventRecord(r) || finalFlags.get(blockerKey(r)) === r)).sort(newestFirst)
  const blocker = (r: RecordEntry) => r.kind === 'progress' &&
    (isExplicitBlockerEventRecord(r) ? r.conditions.blocked === true :
    /阻塞|阻碍|卡住|受阻|\bblock(?:er|ed|ing)?\b/iu.test([r.topic, r.text, r.next_step].join(' ')))
  const latestBlocker = ordered.find(blocker)
  const latestTest = ordered.find((r) => r.kind === 'observation' && r.stage === 'tested')
  const picks = ordered.filter((r) => r === latestBlocker || r === latestTest)
  let usedProgress = false
  for (const r of ordered) {
    if (picks.length === 3) break
    if (picks.includes(r)) continue
    if (r.kind === 'progress' && !blocker(r)) {
      if (usedProgress) continue
      usedProgress = true
    }
    picks.push(r)
  }
  return picks
}

function searchFields(r: RecordEntry) {
  const topic = r.topic.toLowerCase()
  const body = [r.text, r.next_step, ...Object.entries(r.conditions).flat()].join(' ').toLowerCase()
  const metadata = [r.id, r.kind, r.stage, r.basis, ...r.supporting_bases, ...r.root_source_ids]
    .join(' ').toLowerCase()
  return { topic, body, metadata }
}

function rank({ topic, body, metadata }: ReturnType<typeof searchFields>, terms: readonly string[], query: string): number {
  let score = topic === query ? 4 * terms.length : 0
  for (const term of terms) {
    if (topic.includes(term)) score += 3
    else if (body.includes(term)) score += 2
    else if (metadata.includes(term)) score++
    else return 0
  }
  return score
}

function legacySearch(scope: Scope, query: SearchQuery): ReturnType<ReadModule['search']> {
  const records = scope.records.filter(r => active(r) && r.kind !== 'working_plan')
  let matches: RecordEntry[]
  if (typeof query === 'string') {
    const text = query.trim().toLowerCase()
    const terms = text.match(/[\p{L}\p{M}\p{N}]+(?:[._-]+[\p{L}\p{M}\p{N}]+)*/gu)
    if (!terms) return { error: 'needs_input' }
    matches = records.map((r) => ({ r, score: rank(searchFields(r), terms, text) }))
      .filter(({ score }) => score > 0)
      .sort((a, b) => b.score - a.score || newestFirst(a.r, b.r))
      .slice(0, 3).map(({ r }) => r)
  } else if (isPlainObject(query) && query.mode === 'recent' && Object.keys(query).length === 1) {
    matches = recent(records)
  } else {
    return { error: 'needs_input' }
  }
  return { items: matches.map((r) => summary(r, records)) }
}

function verifySource(ctx: ReadContext, r: RecordEntry): Pick<RecordDetail, 'source_status' | 'source_warning'> {
  const warnings: string[] = []
  if (r.linked_event_id && r.space === 'personal') {
    const linked = readScope(ctx, r.project_id ? { space: 'project', project_id: r.project_id } : { space: 'global' })
    if ('error' in linked || !linked.records.some((event) => event.id === r.linked_event_id && active(event))) {
      warnings.push('当前范围内无法复核关联事件')
    }
  }
  if (!ctx.sourceVerifier) {
    warnings.push('外部来源尚未核验')
  } else {
    try {
      const result = ctx.sourceVerifier(r.basis, r.root_source_ids)
      if (!result.verifiable) warnings.push(result.warning || '外部来源无法复核')
    } catch {
      warnings.push('来源核验失败，当前无法复核')
    }
  }
  return warnings.length ? { source_status: 'unverifiable', source_warning: warnings.join('。') }
    : { source_status: 'available' }
}

// Index the authorized partition only. Dependency derivation needs the exact
// row plus the head of each referenced chain, never other partitions.
function indexScope(scope: Scope, readAt: string) {
  const chains = new Map<string, RecordEntry[]>()
  for (const row of scope.records) {
    const chain = chains.get(row.id)
    if (chain) chain.push(row)
    else chains.set(row.id, [row])
  }
  for (const chain of chains.values()) {
    if (chain.length > 1) chain.sort((a, b) => a.rev - b.rev)
  }
  function plan(row: RecordEntry): Partial<DerivedWorkingPlanState> {
    if (row.kind !== 'working_plan') return {}
    const edges = row.based_on ?? []
    const related = [row, chains.get(row.id)!.at(-1)!]
    for (const ref of edges) {
      const versions = chains.get(ref.id)
      const exact = versions?.find(r => r.rev === ref.rev)
      if (exact) related.push(exact, versions!.at(-1)!)
    }
    return deriveWorkingPlanState(row, related, readAt, {
      canInspectRef: ref => chains.get(ref.id)?.some(v => v.rev === ref.rev) === true,
    })
  }
  function history(row: RecordEntry) {
    return chains.get(row.id)!.filter(v => v.rev < row.rev && v.status === 'superseded').map(v => v.rev)
  }
  return { chains, plan, history, scope }
}
type Index = ReturnType<typeof indexScope>
function evidence(ctx: ReadContext, index: Index, r: RecordEntry, state: Partial<DerivedWorkingPlanState>) {
  const { id, rev, status, kind, stage, ...body } = summary(r, index.scope.records)
  const c = r.conditions
  return {
    id, rev, status, kind, stage, ...state, ...verifySource(ctx, r), ...body,
    history_revs: index.history(r), history_revs_complete: true,
    ...(r.event_time && { event_time: r.event_time }),
    ...(r.owner_edit && { owner_edit: true }),
    ...(kind === 'observation' && stage === 'tested' && {
      conditions_incomplete: !textField(c.environment) || (!textField(c.build) && !textField(c.version)),
    }),
    ...(r.kind === 'working_plan' && {
      based_on: state.based_on_status!.map(refOf),
      change_reason: r.change_reason,
      ...(r.valid_until && { valid_until: r.valid_until }),
      ...(r.plan_action && { plan_action: r.plan_action }),
      ...(r.plan_closed !== undefined && { plan_closed: r.plan_closed }),
    }),
  }
}

function detail(ctx: ReadContext, index: Index, id: string, rev?: number): Detail | undefined {
  const versions = index.chains.get(id.trim())
  if (!versions) return
  const record = rev === undefined ? versions.at(-1) : versions.find(r => r.rev === rev)
  if (!record || !(active(record) || (rev !== undefined && record.status === 'superseded'))) return
  const plan = index.plan(record)
  if (rev === undefined && (plan.plan_state === 'concluded' || plan.plan_state === 'expired')) return
  return {
    ...evidence(ctx, index, record, plan), host: record.host, instance: record.instance,
    created_at: record.created_at, updated_at: record.updated_at, contributors: record.contributors,
    available_revs: versions.filter(v => active(v) || v.status === 'superseded').map(v => v.rev),
    ...(record.replaces && { replaces: record.replaces }),
    ...(record.superseded_by && { superseded_by: record.superseded_by }),
    ...(record.superseded_at && { superseded_at: record.superseded_at }),
    ...(record.supersede_reason && { supersede_reason: record.supersede_reason }),
    ...(record.confirmed_at && { confirmed_at: record.confirmed_at }),
    ...(record.reviewer && { reviewer: record.reviewer }),
    ...(record.review_note && { review_note: record.review_note }),
    ...(record.space === 'personal' && record.linked_event_id && { linked_event_id: record.linked_event_id }),
    ...(record.scope_upgraded !== undefined && { scope_upgraded: record.scope_upgraded }),
    ...(record.participants && { participants: record.participants }),
    ...(record.firsthand !== undefined && { firsthand: record.firsthand }),
  }
}

type RefBatch = { refs: readonly RecordRef[] }
function envelope(items: BatchRow[], single_only_refs: RecordRef[]): Batch {
  const remaining_refs = items.filter(i => 'deferred' in i).map(i => i.ref)
  const truncated = remaining_refs.length > 0
  return { truncated, stop_reason: truncated ? 'byte_limit' : 'exhausted', remaining_refs, single_only_refs, items }
}

function batchRead(ctx: ReadContext, index: Index, input: RefBatch): Batch | Problem {
  if (!isPlainObject(input) || Object.keys(input).length !== 1 ||
      !Array.isArray(input.refs) || input.refs.length < 1 || input.refs.length > 8) return invalid('refs')
  const seen = new Set<string>()
  const refs: RecordRef[] = []
  for (const [i, ref] of input.refs.entries()) {
    if (!isPlainObject(ref) || Object.keys(ref).length !== 2 || !textField(ref.id) ||
        typeof ref.rev !== 'number' || !Number.isSafeInteger(ref.rev) || ref.rev < 1) return invalid('refs[' + i + ']')
    const clean = { id: ref.id.trim(), rev: ref.rev }
    const k = JSON.stringify(clean)
    if (seen.has(k)) return invalid('refs[' + i + ']', 'Repeated reference')
    seen.add(k)
    refs.push(clean)
  }
  const items: BatchRow[] = refs.map(ref => ({ ref, deferred: true }))
  if (!fits(envelope(items, []), 24_000)) return oversized
  const single: RecordRef[] = []
  const candidates: BatchRow[] = []
  for (const [i, ref] of refs.entries()) {
    const item = detail(ctx, index, ref.id, ref.rev)
    if (!item) items[i] = { ref, error: 'unavailable' }
    else if (!fits(envelope([{ ref, item }], []), 24_000)) single.push(ref)
    else candidates.push({ ref, item })
  }
  if (!fits(envelope(items, single), 24_000)) return oversized
  for (const candidate of candidates) {
    const i = refs.indexOf(candidate.ref)
    const placeholder = items[i]!
    items[i] = candidate
    if (!fits(envelope(items, single), 24_000)) items[i] = placeholder
  }
  // A row can fit alone but not alongside the other required placeholders.
  // Never send the caller back to an identical batch with no way to progress.
  if (!single.length && items.every(row => 'deferred' in row)) {
    const fallback = envelope(items, refs)
    return fits(fallback, 24_000) ? fallback : oversized
  }
  return envelope(items, single)
}

export function get(ctx: SnapshotContext, target: Target, input: RefBatch): Batch | Problem
export function get(ctx: SnapshotContext, target: Target, input: string, rev?: number):
  { item: Detail } | ErrorResult<'unbound' | 'unavailable'>
export function get(ctx: SnapshotContext, target: Target, input: string | RefBatch, rev?: number) {
  const batch = typeof input === 'object' && input !== null
  const scope = resolveScope(ctx, target, batch ? 'batch' : 'search')
  if ('error' in scope) {
    if (batch) return scope
    return { error: scope.error === 'unbound' ? 'unbound' : 'unavailable' } as const
  }
  const index = indexScope(scope, ctx.readAt ?? new Date().toISOString())
  if (batch) return batchRead(ctx, index, input)
  if (!textField(input) || (rev !== undefined && (!Number.isSafeInteger(rev) || rev < 1))) {
    return { error: 'unavailable' } as const
  }
  const item = detail(ctx, index, input, rev)
  return item ? { item } : { error: 'unavailable' } as const
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[._-]+[\p{L}\p{M}\p{N}]+)*/gu) ?? []

function validateQuery(q: PageQuery): Problem | undefined {
  const keys = ['mode', 'limit', 'cursor']
  if (q.mode !== 'scope_summary') keys.push('topic', 'conditions')
  if (q.mode === 'filter') keys.push('terms', 'match', 'kinds', 'stages', 'from', 'until')
  const extra = Object.keys(q).find(k => !keys.includes(k))
  if (extra !== undefined) return invalid('query.' + extra)
  if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > 12)) return invalid('query.limit')
  if (q.cursor !== undefined && (!textField(q.cursor) || !/^[A-Za-z0-9_.-]{1,512}$/.test(q.cursor))) return invalid('query.cursor')
  if (q.mode === 'scope_summary') return
  if (q.topic !== undefined && !textField(q.topic)) return invalid('query.topic')
  if (q.conditions !== undefined) {
    if (!isPlainObject(q.conditions) || findForbiddenFields(q.conditions, true).length) return invalid('query.conditions')
    for (const [k, v] of Object.entries(q.conditions)) {
      if (!k.trim() || k.trim() !== k || /^(?:__proto__|prototype|constructor|password|api[_-]?key|authorization)$|(?:token|secret)$/i.test(k) ||
          (k === 'blocked' ? q.mode !== 'filter' || typeof v !== 'boolean' :
            !textField(v) && (['environment', 'build', 'version', 'branch'].includes(k) ||
              (typeof v !== 'boolean' && !Number.isFinite(v))))) return invalid('query.conditions.' + k)
    }
  }
  if (q.mode === 'handoff') return
  if (q.terms !== undefined && (!textField(q.terms) || !words(q.terms).length)) return invalid('query.terms')
  if (q.match !== undefined && (!q.terms || !['exact', 'cjk'].includes(q.match))) return invalid('query.match')
  for (const key of ['kinds', 'stages'] as const) {
    const values = q[key]
    const allowed: readonly string[] = key === 'kinds' ? KINDS : STAGES
    if (values !== undefined && (!Array.isArray(values) || !values.length ||
        new Set(values).size !== values.length || values.some(s => !allowed.includes(s)))) return invalid('query.' + key)
  }
  for (const k of ['from', 'until'] as const) {
    if (q[k] !== undefined && (!textField(q[k]) || parseUtcTimestampMs(q[k]) === undefined)) return invalid('query.' + k)
  }
  if (q.from && q.until && parseUtcTimestampMs(q.from)! >= parseUtcTimestampMs(q.until)!) return invalid('query.until')
}

interface Candidate {
  row: RecordEntry
  plan: Partial<DerivedWorkingPlanState>
  hit?: Hit
  score: number
  slots?: Slot[]
}

// Only a contiguous Han run can expand. Identifiers, numbers, negation and
// environment qualifiers remain mandatory even on the second pass.
function relevance(r: RecordEntry, terms: readonly string[], query: string, near: boolean) {
  const fields = searchFields(r)
  const exact = rank(fields, terms, query)
  if (exact > 0) return { score: exact, hit: { match_kind: 'exact' as const, matched_fragments: [...terms] } }
  if (!near) return
  const fragments = new Set<string>()
  let identifiers: Set<string> | undefined
  for (const term of terms.flatMap(t => t.match(/\p{Script=Han}+|[^\p{Script=Han}]+/gu) ?? [])) {
    if (!/^\p{Script=Han}/u.test(term)) {
      // Split at Han boundaries only. A build number must not match part of
      // another build number, and punctuation inside identifiers is significant.
      identifiers ??= new Set(words(Object.values(fields).join(' ').replace(/\p{Script=Han}+/gu, ' ')))
      if (!identifiers.has(term)) return
      fragments.add(term)
      continue
    }
    if (rank(fields, [term], term)) {
      fragments.add(term)
      continue
    }
    const chars = Array.from(term)
    if (chars.length <= 2) return
    // Preserve the negated phrase as a unit. An unrelated 未 in 未来 cannot
    // turn a positive 通过 into evidence for 未通过.
    const negated = term.match(/(?:禁止|[没未非无不]).*$/u)?.[0]
    if (negated && (negated.length === 1 || !rank(fields, [negated], negated))) return
    for (const marker of term.match(/测试机|生产机|生产|预发布|测试环境/gu) ?? []) {
      if (!rank(fields, [marker], marker)) return
    }
    const pairs = chars.slice(1).map((c, i) => chars[i]! + c)
    const found = pairs.filter(pair => rank(fields, [pair], pair) > 0)
    if (found.length < Math.ceil(pairs.length / 2)) return
    for (const pair of found) fragments.add(pair)
  }
  const matched = [...fragments]
  return { score: rank(fields, matched, query), hit: { match_kind: 'cjk_candidate' as const, matched_fragments: matched } }
}

function handoff(candidates: Candidate[]) {
  const newer = (a: Candidate, b: Candidate) => newestFirst(a.row, b.row)
  const buckets = groups<Candidate[]>(() => [])
  const tests = new Map<string, Candidate>()
  const flags = new Map<string, Candidate>()
  for (const item of candidates) {
    const r = item.row
    if (r.kind === 'working_plan') {
      buckets[item.plan.plan_state === 'current' ? 'current_plans' : 'recheck_plans'].push(item)
    } else if (r.kind === 'observation' && r.stage === 'tested') {
      const key = canonicalizeJson([r.topic, normalizeConditions(r.conditions)])
      const prior = tests.get(key)
      if (!prior || newer(item, prior) < 0) tests.set(key, item)
    } else if (isExplicitBlockerEventRecord(r)) {
      const key = blockerKey(r)
      // Respect array commit order. Later corroboration may change updated_at.
      flags.delete(key)
      if (r.conditions.blocked === true) flags.set(key, item)
    }
    // An approved excerpt can also be the latest test. Count both memberships
    // while paging the exact revision only once.
    if (r.status === 'confirmed' && r.kind !== 'preference' && r.kind !== 'working_plan') {
      buckets.decisions.push(item)
    }
  }
  buckets.tests = [...tests.values()].sort(newer)
  buckets.blockers = [...flags.values()].reverse()
  buckets.current_plans.sort(newer)
  buckets.recheck_plans.sort(newer)
  buckets.decisions.sort((a, b) => Number(b.row.rev > 1) - Number(a.row.rev > 1) || newer(a, b))
  const ordered: Candidate[] = []
  const totals = groups(k => buckets[k].length)
  const length = Math.max(...Object.values(totals))
  for (let i = 0; i < length; i++) {
    for (const slot of slotOrder) {
      const item = buckets[slot][i]
      if (!item) continue
      if (!item.slots) {
        item.slots = []
        ordered.push(item)
      }
      item.slots.push(slot)
    }
  }
  return { ordered, totals }
}

function select(index: Index, q: PageQuery, readAt: string) {
  const topic = q.mode !== 'scope_summary' ? q.topic?.trim() : undefined
  const pairs = q.mode === 'scope_summary' ? [] : Object.entries(normalizeConditions(q.conditions))
  const filter = q.mode === 'filter' ? q : undefined
  const text = filter?.terms?.trim().toLowerCase()
  const terms = text ? words(text) : []
  const from = filter?.from ? parseUtcTimestampMs(filter.from)! : -Infinity
  const until = filter?.until ? parseUtcTimestampMs(filter.until)! : Infinity
  const candidates: Candidate[] = []
  let deadline = Infinity
  // Iterate committed rows, not heads in ID-map order, for explicit blockers.
  for (const row of index.scope.records) {
    if (!active(row) || index.chains.get(row.id)?.at(-1) !== row ||
        (topic !== undefined && topic !== row.topic) || pairs.some(([k, v]) => row.conditions[k] !== v) ||
        (filter?.kinds && !filter.kinds.includes(row.kind)) || (filter?.stages && !filter.stages.includes(row.stage))) continue
    const timestamp = Date.parse(row.updated_at)
    if (timestamp < from || timestamp >= until) continue
    const match = text ? relevance(row, terms, text, filter?.match === 'cjk') : undefined
    if (text && !match) continue
    const plan = index.plan(row)
    if (plan.plan_state === 'expired' || plan.plan_state === 'concluded') continue
    if (row.kind === 'working_plan' && row.valid_until) {
      const at = parseUtcTimestampMs(row.valid_until)
      if (at !== undefined && at > Date.parse(readAt)) deadline = Math.min(deadline, at)
    }
    candidates.push({ row, plan, score: match?.score ?? 0, hit: match?.hit })
  }
  if (q.mode === 'handoff') return { ...handoff(candidates), deadline }
  if (q.mode === 'scope_summary') {
    candidates.sort(({ row: a }, { row: b }) => compare(a.topic, b.topic) ||
      compare(canonicalizeJson(normalizeConditions(a.conditions)), canonicalizeJson(normalizeConditions(b.conditions))) ||
      compare(a.id, b.id) || b.rev - a.rev)
  } else {
    candidates.sort((a, b) => Number(a.hit?.match_kind === 'cjk_candidate') - Number(b.hit?.match_kind === 'cjk_candidate') ||
      b.score - a.score || newestFirst(a.row, b.row))
  }
  return { ordered: candidates, totals: undefined, deadline }
}

function shorten(item: Summary, compact: boolean): Summary {
  const shortened: string[] = []
  const clip = (key: string, s: string, limit: number) => {
    if (s.length <= limit) return s
    const chars = Array.from(s)
    if (chars.length <= limit) return s
    shortened.push(key)
    return chars.slice(0, limit - 1).join('') + '…'
  }
  const result = {
    ...item,
    text: clip('text', item.text, compact ? 48 : 240),
    basis: clip('basis', item.basis, compact ? 32 : 120),
    ...(item.next_step && { next_step: clip('next_step', item.next_step, compact ? 40 : 120) }),
    ...(item.change_reason && { change_reason: clip('change_reason', item.change_reason, compact ? 40 : 120) }),
    ...(item.source_warning && { source_warning: clip('source_warning', item.source_warning, 120) }),
  }
  if (compact) {
    if (result.history_revs.length > 8) {
      shortened.push('history_revs')
      result.history_revs = result.history_revs.slice(-8)
      result.history_revs_complete = false
    }
    if (result.root_source_ids.length > 1) {
      shortened.push('root_source_ids')
      result.root_source_ids = result.root_source_ids.slice(0, 1)
    }
    if (result.supporting_bases?.length) {
      shortened.push('supporting_bases')
      delete result.supporting_bases
    }
    if (result.matched_fragments && result.matched_fragments.length > 4) {
      shortened.push('matched_fragments')
      result.matched_fragments = result.matched_fragments.slice(0, 4)
    }
  }
  if (shortened.length) return { ...result, summary_truncated: true, shortened_fields: shortened }
  return result
}

function renderPage(ctx: SnapshotContext, index: Index, q: PageQuery, readAt: string, offset: number,
  saveCursor: (token: string, next: number, deadline: number) => void): QueryPage | Problem {
  const { ordered, totals, deadline } = select(index, q, readAt)
  const limit = q.limit ?? 6
  const candidates = ordered.slice(offset, offset + limit)
  const token = randomUUID()
  const pairs = candidates.map(({ row: r, plan, hit }) => {
    if (q.mode === 'scope_summary') {
      const entry: DirectoryEntry = {
        id: r.id, rev: r.rev, kind: r.kind, topic: r.topic, conditions: r.conditions,
        history_revs: index.history(r), history_revs_complete: true,
        ...(plan.plan_state && { plan_state: plan.plan_state }),
      }
      return { full: entry, tiny: entry.history_revs.length <= 8 ? entry :
        { ...entry, history_revs: entry.history_revs.slice(-8), history_revs_complete: false } }
    }
    const item: Summary = {
      ...evidence(ctx, index, r, plan), ...hit, summary_truncated: false,
    }
    return { full: shorten(item, false), tiny: shorten(item, true) }
  })

  function pack(items: DirectoryEntry[]): QueryPage {
    const more = offset + items.length < ordered.length
    const shortened = items.some(i => !i.history_revs_complete || ('summary_truncated' in i && i.summary_truncated))
    const stop_reason: Stop = !ordered.length ? 'no_match_in_scope'
      : more ? (items.length < limit ? 'byte_limit' : 'page_limit')
      : shortened ? 'summary_shortened' : 'exhausted'
    const coverage = q.mode === 'handoff' ? 'handoff_slots'
      : q.mode === 'scope_summary' ? 'topic_directory' : 'matching_visible_records'
    const truncated = more || shortened
    const info = { coverage, stop_reason, complete: !truncated, truncated, next_cursor: more ? token : null }
    if (!totals) return { ...info, items }
    const slots = groups<RecordRef[]>(() => [])
    items.forEach((item, i) => {
      for (const slot of candidates[i]!.slots!) slots[slot].push(refOf(item))
    })
    const slot_counts = groups(k => ({ total: totals[k], returned: slots[k].length }))
    return { ...info, slot_counts, slots, items: items as Summary[] }
  }

  // Reserve a place for each minimal item before expanding any text. Never
  // cut the serialized JSON, identifier, reference or applicability conditions.
  const items: DirectoryEntry[] = []
  for (const p of pairs) {
    if (!fits(pack([...items, p.tiny]))) break
    items.push(p.tiny)
  }
  if (!items.length && candidates.length) return oversized
  for (let i = 0; i < items.length; i++) {
    items[i] = pairs[i]!.full
    if (!fits(pack(items))) items[i] = pairs[i]!.tiny
  }
  const page = pack(items)
  if (page.next_cursor) saveCursor(token, offset + items.length, deadline)
  return page
}

// Dimensions are sets. A caller can reorder them without changing the
// selection, just as omitting an explicit default leaves it unchanged.
function queryKey(target: Target, q: PageQuery) {
  const filter = q.mode === 'filter' ? q : undefined
  return canonicalizeJson({
    target, mode: q.mode, limit: q.limit ?? 6,
    ...(q.mode !== 'scope_summary' && {
      topic: q.topic?.trim() ?? null, conditions: normalizeConditions(q.conditions),
    }),
    ...(filter && {
      terms: filter.terms?.trim().toLowerCase() ?? null, match: filter.match ?? 'exact',
      kinds: [...(filter.kinds ?? [])].sort(), stages: [...(filter.stages ?? [])].sort(),
      from: filter.from ? parseUtcTimestampMs(filter.from) : null,
      until: filter.until ? parseUtcTimestampMs(filter.until) : null,
    }),
  })
}

function pageRevision(ctx: SnapshotContext, scope: BoundScope, q: PageQuery) {
  const state = scope.target.space === 'project' ? ctx.projectState :
    scope.target.space === 'personal' ? ctx.personalState : ctx.globalState
  const versions: unknown[] = [ctx.projectRegistered ?? null, ctx.registryRevision ?? null, state?.partition_rev ?? null]
  // Personal summaries can consult a second partition in verifySource. Do not
  // bind the cursor to changes in unrelated or inaccessible partitions.
  if (scope.target.space === 'personal' && q.mode === 'filter') {
    const hasLink = (id?: string) => scope.records.some(r => active(r) && r.linked_event_id && r.project_id === id)
    if (hasLink()) versions.push(['global', ctx.globalState.partition_rev])
    const project = ctx.projectState
    if (project?.space === 'project' && hasLink(project.project_id) &&
        validateTarget({ space: 'project', project_id: project.project_id }, scope.binding, ctx).ok) {
      versions.push(['project', project.project_id, project.partition_rev])
    }
  }
  return canonicalizeJson(versions)
}

function pageSearch(ctx: SnapshotContext, scope: BoundScope, q: PageQuery): QueryPage | PageError {
  const { cursor } = q
  const request = queryKey(scope.target, q)
  const identity = canonicalizeJson(scope.binding)
  const revision = pageRevision(ctx, scope, q)
  const now = ctx.readAt ?? new Date().toISOString()
  const current = parseUtcTimestampMs(now)
  if (current === undefined) return { error: 'unavailable', message: 'Snapshot clock is invalid' }
  const cache = ctx.cursors ?? processCursors
  const previous = cursor ? cache.resolve(cursor) : undefined
  if (cursor && !previous) return stale
  if (previous) {
    if (previous.request !== request || previous.identity !== identity) return invalid('query.cursor', 'Query or binding changed')
    if (previous.revision !== revision || current >= previous.deadline) return stale
  }
  const readAt = previous?.readAt ?? now
  return renderPage(ctx, indexScope(scope, readAt), q, readAt, previous?.offset ?? 0,
    (token, offset, deadline) => cache.save(token, { identity, request, revision, offset, readAt, deadline }))
}

export function search(ctx: SnapshotContext, target: Target, query: Handoff): HandoffPage | PageError
export function search(ctx: SnapshotContext, target: Target, query: Directory): Page<DirectoryEntry> | PageError
export function search(ctx: SnapshotContext, target: Target, query: Filter): Page<Summary> | PageError
export function search(ctx: SnapshotContext, target: Target, query: PageQuery): QueryPage | PageError
export function search(ctx: SnapshotContext, target: Target, query: SearchQuery): ReturnType<ReadModule['search']>
export function search(ctx: SnapshotContext, target: Target, query: SearchQuery | PageQuery) {
  if (typeof query === 'object' && query && query.mode !== 'recent') {
    if (!isPlainObject(query) || !['handoff', 'scope_summary', 'filter'].includes(query.mode)) return invalid('query.mode')
    const problem = validateQuery(query)
    if (problem) return problem
    const scope = resolveScope(ctx, target, query.mode === 'handoff' ? 'handoff' : 'search')
    if ('error' in scope) return scope
    return pageSearch(ctx, scope, query)
  }
  const scope = readScope(ctx, target)
  if ('error' in scope) return scope
  return legacySearch(scope, query)
}
