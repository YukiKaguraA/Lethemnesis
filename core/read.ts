import { canonicalizeJson, isPlainObject, validateBinding, validateTarget } from './policy.ts'
import type {
  ErrorResult, ReadContext, ReadModule, RecordDetail, RecordEntry, RecordSummary, Target,
} from './types.ts'

type Scope = { target: Target; records: readonly RecordEntry[] }
type ScopeError = ErrorResult<'unbound' | 'needs_input'>

// Resolve the partition first. IDs and revisions are local to a partition.
export function readScope(ctx: ReadContext, raw: Target): Scope | ScopeError {
  const caller = validateBinding(ctx.binding)
  if (!caller.ok) return { error: 'needs_input' }
  const { binding } = caller
  const checked = validateTarget(raw, binding, { projectRegistered: ctx.projectRegistered })
  if (!checked.ok) return { error: 'error' in checked.result ? 'unbound' : 'needs_input' }
  const target = checked.target
  if (target.space === 'project') {
    const state = ctx.projectState
    if (state?.space !== 'project' || state.project_id !== target.project_id) {
      return { error: 'unbound' }
    }
    return {
      target,
      records: state.records.filter((r) => r.space === 'project' &&
        r.project_id === target.project_id && r.owner_actor_id === undefined),
    }
  }
  if (target.space === 'personal') {
    const state = ctx.personalState
    if (state?.space !== 'personal' || state.owner_actor_id !== binding.actor_id) {
      return { target, records: [] }
    }
    return {
      target,
      records: state.records.filter((r) => r.space === 'personal' &&
        r.owner_actor_id === binding.actor_id &&
        (target.project_id === undefined || target.project_id === r.project_id)),
    }
  }
  return {
    target,
    records: ctx.globalState.space === 'global' ? ctx.globalState.records.filter((r) =>
      r.space === 'global' && r.project_id === undefined && r.owner_actor_id === undefined) : [],
  }
}

function active(r: RecordEntry): boolean {
  return r.status === 'confirmed' || r.status === 'normal'
}

export function newestFirst(a: RecordEntry, b: RecordEntry): number {
  return Date.parse(b.updated_at) - Date.parse(a.updated_at) ||
    a.id.localeCompare(b.id) || b.rev - a.rev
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
    id: r.id, rev: r.rev, space: r.space, kind: r.kind, stage: r.stage, status: r.status,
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

function recent(records: readonly RecordEntry[]): RecordEntry[] {
  const ordered = records.filter((r) => r.kind !== 'hypothesis').sort(newestFirst)
  const blocker = (r: RecordEntry) => r.kind === 'progress' &&
    /阻塞|阻碍|卡住|受阻|\bblock(?:er|ed|ing)?\b/iu.test([r.topic, r.text, r.next_step].join(' '))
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

function rank(r: RecordEntry, terms: readonly string[], query: string): number {
  const topic = r.topic.toLowerCase()
  const body = [r.text, r.next_step, ...Object.entries(r.conditions).flat()].join(' ').toLowerCase()
  const metadata = [r.id, r.kind, r.stage, r.basis, ...r.supporting_bases, ...r.root_source_ids]
    .join(' ').toLowerCase()
  let score = topic === query ? 4 * terms.length : 0
  for (const term of terms) {
    if (topic.includes(term)) score += 3
    else if (body.includes(term)) score += 2
    else if (metadata.includes(term)) score++
    else return 0
  }
  return score
}

export const search: ReadModule['search'] = (ctx, target, query) => {
  const scope = readScope(ctx, target)
  if ('error' in scope) return scope
  const records = scope.records.filter(active)
  let matches: RecordEntry[]
  if (typeof query === 'string') {
    const text = query.trim().toLowerCase()
    const terms = text.match(/[\p{L}\p{M}\p{N}]+(?:[._-]+[\p{L}\p{M}\p{N}]+)*/gu)
    if (!terms) return { error: 'needs_input' }
    matches = records.map((r) => ({ r, score: rank(r, terms, text) }))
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

export const get: ReadModule['get'] = (ctx, target, id, rev) => {
  const scope = readScope(ctx, target)
  if ('error' in scope) return { error: scope.error === 'unbound' ? 'unbound' : 'unavailable' }
  if (typeof id !== 'string' || !id.trim() || (rev !== undefined && (!Number.isSafeInteger(rev) || rev < 1))) {
    return { error: 'unavailable' }
  }
  const versions = scope.records.filter((r) => r.id === id.trim()).sort((a, b) => a.rev - b.rev)
  const record = rev === undefined ? versions.at(-1) : versions.find((r) => r.rev === rev)
  if (!record || !(active(record) || (rev !== undefined && record.status === 'superseded'))) {
    return { error: 'unavailable' }
  }
  const item: RecordDetail = {
    ...summary(record, scope.records), host: record.host, instance: record.instance,
    created_at: record.created_at, updated_at: record.updated_at, contributors: record.contributors,
    available_revs: versions.filter((v) => active(v) || v.status === 'superseded').map((v) => v.rev),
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
    ...(record.event_time && { event_time: record.event_time }),
    ...(record.firsthand !== undefined && { firsthand: record.firsthand }),
    ...verifySource(ctx, record),
  }
  return { item }
}
