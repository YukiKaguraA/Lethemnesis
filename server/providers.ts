/**
 * Dynamic provider loader for Lethemnesis runtime.
 *
 * Bridges to `core/read.ts`, `core/brief.ts`, and `core/transfer.ts` at runtime
 * when present on disk (never static-imported so typecheck passes before cross-team
 * merge), and supplies clearly marked provisional fallbacks otherwise.
 */

import { existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  KINDS,
  PRODUCERS,
  PROPOSAL_STATUSES,
  RECORD_LIFECYCLE_STATUSES,
  RISK_REASONS,
  SCHEMA_VERSION,
  SPACES,
  STAGES,
} from '../core/types.ts'
import type {
  BriefModule,
  BriefResult,
  BundleValidationResult,
  ErrorResult,
  ExportBundle,
  ExportScopeSelection,
  ExportedProjectMeta,
  GetResult,
  PartitionKey,
  PartitionState,
  ProjectRegistry,
  ProjectRegistryEntry,
  ProposalEntry,
  ReadContext,
  ReadModule,
  RecordDetail,
  RecordEntry,
  RecordSummary,
  RestoreBindingInput,
  RestoreResult,
  SearchQuery,
  SearchResult,
  StorePort,
  Target,
  TransferModule,
} from '../core/types.ts'
import { isPlainObject, normalizeLineEndings, validateBinding, validateTarget } from '../core/policy.ts'
import {
  RESTORE_IN_PROGRESS_MARKER,
  StoreError,
  assertSafeDataDir,
  assertValidPartitionId,
  createEmptyProjectRegistry,
  getPartitionFilePath,
  getRegistryFilePath,
  getRestoreMarkerPath,
  normalizeProjectPath,
  upgradeLegacyV01PartitionState,
  validatePartitionState,
  validateProjectRegistry,
  writeJsonAtomic,
} from '../core/store.ts'

export interface ReadCursorStore {
  resolve(handle: string): unknown
  save(handle: string, entry: unknown): void
  clear(): void
}

export interface ProviderOverrides {
  readonly readModule?: ReadModule
  readonly briefModule?: BriefModule
  readonly transferModule?: TransferModule
  readonly createReadCursors?: () => ReadCursorStore
}

export interface ProvisionalFlags {
  readonly read: boolean
  readonly brief: boolean
  readonly transfer: boolean
}

export interface ResolvedProviders {
  readonly read: ReadModule
  readonly brief: BriefModule
  readonly transfer: TransferModule
  readonly createReadCursors?: () => ReadCursorStore
  readonly provisional: ProvisionalFlags
}

const BRIEF_MAX_LINES = 3
const BRIEF_MAX_CODEPOINTS = 500
const BRIEF_GLOBAL_MAX_CODEPOINTS = 100
const SEARCH_MAX_ITEMS = 3

const SPACE_SET: ReadonlySet<string> = new Set(SPACES)
const KIND_SET: ReadonlySet<string> = new Set(KINDS)
const STAGE_SET: ReadonlySet<string> = new Set(STAGES)
const LIFECYCLE_STATUS_SET: ReadonlySet<string> = new Set(RECORD_LIFECYCLE_STATUSES)
const PROPOSAL_STATUS_SET: ReadonlySet<string> = new Set(PROPOSAL_STATUSES)
const PRODUCER_SET: ReadonlySet<string> = new Set(PRODUCERS)
const RISK_REASON_SET: ReadonlySet<string> = new Set(RISK_REASONS)

const BLOCKER_PATTERN = /(?:block(?:er|ed|ing)?|阻塞|卡住|受阻|失败|故障|broken|stuck)/i
const TOKEN_SPLIT_PATTERN =
  /[\s,;:!?()[\]{}"'<>\\/，。；：！？（）【】《》“”‘’、|+=~`@#$%^&*]+/u
const EDGE_PUNCTUATION_PATTERN = /^[._-]+|[._-]+$/g

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function truncateCodePoints(value: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  const chars = Array.from(value)
  if (chars.length <= maxLen) return value
  if (maxLen === 1) return '…'
  return `${chars.slice(0, maxLen - 1).join('')}…`
}

function singleLine(value: string): string {
  return normalizeLineEndings(value).replace(/\s+/g, ' ').trim()
}

function isPersonalOwnedBy(rec: RecordEntry, actorId: string): boolean {
  const owner = rec.owner_actor_id ?? rec.actor_id
  return rec.space === 'personal' && owner === actorId
}

function selectTargetPartitionRecords(
  ctx: ReadContext,
  target: Target,
): readonly RecordEntry[] {
  if (target.space === 'global') {
    return ctx.globalState.records.filter((r) => r.space === 'global')
  }
  if (target.space === 'project') {
    const state = ctx.projectState
    if (!state || state.space !== 'project' || state.project_id !== target.project_id) {
      return []
    }
    return state.records.filter(
      (r) => r.space === 'project' && r.project_id === target.project_id,
    )
  }
  const personal = ctx.personalState
  if (!personal || personal.space !== 'personal') {
    return []
  }
  if (
    personal.owner_actor_id !== undefined &&
    personal.owner_actor_id !== ctx.binding.actor_id
  ) {
    return []
  }
  return personal.records.filter((r) => {
    if (!isPersonalOwnedBy(r, ctx.binding.actor_id)) return false
    if (target.project_id !== undefined && r.project_id !== target.project_id) return false
    return true
  })
}

function toRecordSummary(
  rec: RecordEntry,
  contradictionHint?: string,
): RecordSummary {
  return {
    id: rec.id,
    rev: rec.rev,
    space: rec.space,
    ...(rec.project_id !== undefined ? { project_id: rec.project_id } : {}),
    kind: rec.kind,
    stage: rec.stage,
    status: rec.status,
    topic: rec.topic,
    conditions: rec.conditions,
    ...(rec.conclusion_category !== undefined
      ? { conclusion_category: rec.conclusion_category }
      : {}),
    text: rec.text,
    ...(rec.next_step !== undefined ? { next_step: rec.next_step } : {}),
    timestamp: rec.updated_at,
    actor_id: rec.actor_id,
    producer: rec.producer,
    basis: rec.basis,
    ...(rec.supporting_bases.length > 0 ? { supporting_bases: rec.supporting_bases } : {}),
    root_source_ids: rec.root_source_ids,
    uncertain: rec.kind === 'hypothesis',
    ...(contradictionHint !== undefined ? { contradiction_hint: contradictionHint } : {}),
  }
}

function briefKindPriority(rec: RecordEntry): number {
  switch (rec.kind) {
    case 'decision':
      return 5
    case 'deployment':
    case 'acceptance':
      return 4
    case 'preference':
      return 3
    case 'experience':
      return 2
    default:
      return 1
  }
}

function compareDescIso(a: string, b: string): number {
  if (a === b) return 0
  return a > b ? -1 : 1
}

function formatBriefLine(rec: RecordEntry, maxCodePoints: number, notice?: string): string {
  const prefix = `[${rec.id}] ${singleLine(rec.topic)}: `
  const suffix = notice ? ` (${notice})` : ''
  const body = singleLine(rec.text)
  const full = `${prefix}${body}${suffix}`
  if (codePointLength(full) <= maxCodePoints) {
    return full
  }
  const fixedLen = codePointLength(prefix) + codePointLength(suffix)
  if (fixedLen < maxCodePoints - 2) {
    const bodyBudget = maxCodePoints - fixedLen
    return `${prefix}${truncateCodePoints(body, bodyBudget)}${suffix}`
  }
  return truncateCodePoints(full, maxCodePoints)
}

function hasNewerObservationOnTopic(
  confirmed: RecordEntry,
  allScopeRecords: readonly RecordEntry[],
): boolean {
  const baselineTime = confirmed.confirmed_at ?? confirmed.updated_at
  return allScopeRecords.some(
    (other) =>
      other.id !== confirmed.id &&
      other.status === 'normal' &&
      other.kind === 'observation' &&
      other.topic === confirmed.topic &&
      other.text !== confirmed.text &&
      other.updated_at >= baselineTime,
  )
}

/**
 * PROVISIONAL fallback for `core/brief.ts` (used only when Codex's `core/brief.ts`
 * is not yet present on disk).
 */
export const provisionalBriefModule: BriefModule = {
  brief(ctx: ReadContext, rawTarget: Target): BriefResult | ErrorResult<'unbound'> {
    const bindingCheck = validateBinding(ctx.binding)
    if (!bindingCheck.ok) {
      return { error: 'unbound', message: bindingCheck.result.message }
    }
    const targetCheck = validateTarget(rawTarget, bindingCheck.binding, {
      projectRegistered: ctx.projectRegistered,
    })
    if (!targetCheck.ok) {
      if ('error' in targetCheck.result) {
        return targetCheck.result
      }
      return { error: 'unbound', message: targetCheck.result.message }
    }
    const target = targetCheck.target
    if (
      target.space === 'project' &&
      ctx.projectState !== undefined &&
      (ctx.projectState.space !== 'project' || ctx.projectState.project_id !== target.project_id)
    ) {
      return { error: 'unbound', message: 'Project state does not match target project' }
    }

    const lines: string[] = []
    let remainingCodePoints = BRIEF_MAX_CODEPOINTS

    const pushLine = (line: string): boolean => {
      if (lines.length >= BRIEF_MAX_LINES) return false
      const separatorCost = lines.length > 0 ? 1 : 0
      const avail = remainingCodePoints - separatorCost
      if (avail <= 0) return false
      const fitted = truncateCodePoints(line, avail)
      if (fitted.length === 0) return false
      lines.push(fitted)
      remainingCodePoints -= separatorCost + codePointLength(fitted)
      return true
    }

    // Slot 1: up to 1 line and <= 100 code points reserved for global/preference confirmed records.
    // Hypotheses are strictly excluded from L0 brief (docs/contract.md §3 & §5).
    const confirmedGlobal = ctx.globalState.records
      .filter((r) => r.space === 'global' && r.status === 'confirmed' && r.kind !== 'hypothesis')
      .slice()
      .sort((a, b) => {
        const aPref = a.kind === 'preference' ? 1 : 0
        const bPref = b.kind === 'preference' ? 1 : 0
        if (aPref !== bPref) return bPref - aPref
        const pDiff = briefKindPriority(b) - briefKindPriority(a)
        if (pDiff !== 0) return pDiff
        const tDiff = compareDescIso(a.updated_at, b.updated_at)
        if (tDiff !== 0) return tDiff
        return b.id.localeCompare(a.id)
      })

    const usedIds = new Set<string>()
    if (confirmedGlobal.length > 0) {
      const topGlobal = confirmedGlobal[0]!
      const globalLine = formatBriefLine(topGlobal, BRIEF_GLOBAL_MAX_CODEPOINTS)
      if (pushLine(globalLine)) {
        usedIds.add(`global:${topGlobal.id}`)
      }
    }

    // Remaining slots: active confirmed records from the target scope only.
    // Non-project targets MUST NEVER inject project records.
    if (target.space === 'global') {
      for (const rec of confirmedGlobal) {
        if (lines.length >= BRIEF_MAX_LINES || remainingCodePoints <= 1) break
        if (usedIds.has(`global:${rec.id}`)) continue
        const budget = remainingCodePoints - (lines.length > 0 ? 1 : 0)
        const notice = hasNewerObservationOnTopic(rec, ctx.globalState.records)
          ? '新证据待核对'
          : undefined
        pushLine(formatBriefLine(rec, budget, notice))
      }
    } else {
      const scopeRecords = selectTargetPartitionRecords(ctx, target)
      const confirmedScope = scopeRecords
        .filter((r) => r.status === 'confirmed' && r.kind !== 'hypothesis')
        .slice()
        .sort((a, b) => {
          const pDiff = briefKindPriority(b) - briefKindPriority(a)
          if (pDiff !== 0) return pDiff
          const tDiff = compareDescIso(a.updated_at, b.updated_at)
          if (tDiff !== 0) return tDiff
          return b.id.localeCompare(a.id)
        })

      for (const rec of confirmedScope) {
        if (lines.length >= BRIEF_MAX_LINES || remainingCodePoints <= 1) break
        const budget = remainingCodePoints - (lines.length > 0 ? 1 : 0)
        const notice = hasNewerObservationOnTopic(rec, scopeRecords)
          ? '新证据待核对'
          : undefined
        pushLine(formatBriefLine(rec, budget, notice))
      }
    }

    const text = lines.join('\n')
    return { lines, text }
  },
}

function tokenizeQuery(raw: string): string[] {
  const parts = raw.split(TOKEN_SPLIT_PATTERN)
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const part of parts) {
    const cleaned = part.replace(EDGE_PUNCTUATION_PATTERN, '').toLowerCase()
    if (cleaned.length === 0 || seen.has(cleaned)) continue
    seen.add(cleaned)
    tokens.push(cleaned)
  }
  return tokens
}

function buildSearchHaystack(rec: RecordEntry): {
  readonly topic: string
  readonly combined: string
} {
  const topic = rec.topic.toLowerCase()
  const condValues = Object.entries(rec.conditions)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(' ')
  const parts = [
    rec.id,
    rec.topic,
    rec.kind,
    rec.stage,
    rec.text,
    rec.basis,
    rec.next_step ?? '',
    rec.supporting_bases.join(' '),
    rec.root_source_ids.join(' '),
    condValues,
  ]
  return {
    topic,
    combined: parts.join('\n').toLowerCase(),
  }
}

function recentTier(rec: RecordEntry): number {
  if (rec.kind === 'progress' && BLOCKER_PATTERN.test(`${rec.text} ${rec.next_step ?? ''}`)) {
    return 4
  }
  if (rec.kind === 'observation' && rec.stage === 'tested') {
    return 3
  }
  if (rec.kind === 'observation') {
    return 2
  }
  if (rec.kind === 'progress') {
    return 1
  }
  if (rec.kind === 'hypothesis') {
    return 0
  }
  return 2
}

/**
 * PROVISIONAL fallback for `core/read.ts` (used only when Codex's `core/read.ts`
 * is not yet present on disk).
 */
export const provisionalReadModule: ReadModule = {
  search(
    ctx: ReadContext,
    rawTarget: Target,
    query: SearchQuery,
  ): SearchResult | ErrorResult<'unbound' | 'needs_input'> {
    const bindingCheck = validateBinding(ctx.binding)
    if (!bindingCheck.ok) {
      return { error: 'needs_input', message: bindingCheck.result.message }
    }
    const targetCheck = validateTarget(rawTarget, bindingCheck.binding, {
      projectRegistered: ctx.projectRegistered,
    })
    if (!targetCheck.ok) {
      if ('error' in targetCheck.result) {
        return targetCheck.result
      }
      return { error: 'needs_input', message: targetCheck.result.message }
    }
    const target = targetCheck.target
    if (
      target.space === 'project' &&
      ctx.projectState !== undefined &&
      (ctx.projectState.space !== 'project' || ctx.projectState.project_id !== target.project_id)
    ) {
      return { error: 'unbound', message: 'Project state does not match target project' }
    }

    const activeRecords = selectTargetPartitionRecords(ctx, target).filter(
      (r) => r.status === 'normal' || r.status === 'confirmed',
    )

    if (isPlainObject(query) && query['mode'] === 'recent') {
      const sorted = activeRecords.slice().sort((a, b) => {
        const tierDiff = recentTier(b) - recentTier(a)
        if (tierDiff !== 0) return tierDiff
        const timeDiff = compareDescIso(a.updated_at, b.updated_at)
        if (timeDiff !== 0) return timeDiff
        return b.id.localeCompare(a.id)
      })

      const selected: RecordEntry[] = []
      let ordinaryProgressCount = 0
      for (const rec of sorted) {
        if (selected.length >= SEARCH_MAX_ITEMS) break
        // Cap only ordinary non-blocker progress at 1; blockers (recentTier === 4) stay prioritized.
        if (rec.kind === 'progress' && recentTier(rec) === 1) {
          if (ordinaryProgressCount >= 1) continue
          ordinaryProgressCount += 1
        }
        selected.push(rec)
      }

      return { items: selected.map((r) => toRecordSummary(r)) }
    }

    if (typeof query !== 'string' || query.trim().length === 0) {
      return {
        error: 'needs_input',
        message: 'search query must be a non-empty string or { mode: "recent" }',
      }
    }

    const trimmedQuery = query.trim().toLowerCase()
    const tokens = tokenizeQuery(query)
    if (tokens.length === 0) {
      return {
        error: 'needs_input',
        message: 'search query must contain at least one searchable token',
      }
    }

    // Intersect ALL tokens BEFORE ranking and truncation.
    const scored: Array<{
      readonly rec: RecordEntry
      readonly exactTopic: number
      readonly topicHits: number
      readonly confirmedBoost: number
    }> = []

    for (const rec of activeRecords) {
      const { topic, combined } = buildSearchHaystack(rec)
      let allMatched = true
      let topicHits = 0
      for (const token of tokens) {
        if (!combined.includes(token)) {
          allMatched = false
          break
        }
        if (topic.includes(token)) {
          topicHits += 1
        }
      }
      if (!allMatched) continue
      scored.push({
        rec,
        exactTopic: topic === trimmedQuery ? 1 : 0,
        topicHits,
        confirmedBoost: rec.status === 'confirmed' ? 1 : 0,
      })
    }

    scored.sort((a, b) => {
      if (a.exactTopic !== b.exactTopic) return b.exactTopic - a.exactTopic
      if (a.topicHits !== b.topicHits) return b.topicHits - a.topicHits
      if (a.confirmedBoost !== b.confirmedBoost) return b.confirmedBoost - a.confirmedBoost
      const timeDiff = compareDescIso(a.rec.updated_at, b.rec.updated_at)
      if (timeDiff !== 0) return timeDiff
      return b.rec.id.localeCompare(a.rec.id)
    })

    return {
      items: scored.slice(0, SEARCH_MAX_ITEMS).map((entry) => toRecordSummary(entry.rec)),
    }
  },

  get(
    ctx: ReadContext,
    rawTarget: Target,
    id: string,
    rev?: number,
  ): GetResult | ErrorResult<'unavailable' | 'unbound'> {
    const bindingCheck = validateBinding(ctx.binding)
    if (!bindingCheck.ok) {
      return { error: 'unavailable' }
    }
    const targetCheck = validateTarget(rawTarget, bindingCheck.binding, {
      projectRegistered: ctx.projectRegistered,
    })
    if (!targetCheck.ok) {
      if ('error' in targetCheck.result) {
        return targetCheck.result
      }
      return { error: 'unavailable' }
    }
    const target = targetCheck.target
    if (
      target.space === 'project' &&
      ctx.projectState !== undefined &&
      (ctx.projectState.space !== 'project' || ctx.projectState.project_id !== target.project_id)
    ) {
      return { error: 'unbound', message: 'Project state does not match target project' }
    }

    if (typeof id !== 'string' || id.trim().length === 0) {
      return { error: 'unavailable' }
    }
    const trimmedId = id.trim()

    if (rev !== undefined && (!Number.isInteger(rev) || rev < 1)) {
      return { error: 'unavailable' }
    }

    const matchingRevs = selectTargetPartitionRecords(ctx, target)
      .filter((r) => r.id === trimmedId)
      .sort((a, b) => a.rev - b.rev)

    if (matchingRevs.length === 0) {
      return { error: 'unavailable' }
    }

    let chosen: RecordEntry | undefined
    if (rev !== undefined) {
      const candidate = matchingRevs.find((r) => r.rev === rev)
      if (!candidate || candidate.status === 'withdrawn') {
        return { error: 'unavailable' }
      }
      chosen = candidate
    } else {
      const latest = matchingRevs[matchingRevs.length - 1]
      if (!latest || (latest.status !== 'normal' && latest.status !== 'confirmed')) {
        return { error: 'unavailable' }
      }
      chosen = latest
    }

    const availableRevs = matchingRevs
      .filter((r) => r.status !== 'withdrawn')
      .map((r) => r.rev)

    let sourceStatus: 'available' | 'unverifiable' = 'available'
    let sourceWarning: string | undefined
    if (ctx.sourceVerifier !== undefined) {
      const verification = ctx.sourceVerifier(chosen.basis, chosen.root_source_ids)
      sourceStatus = verification.verifiable ? 'available' : 'unverifiable'
      sourceWarning = verification.warning
    }

    const summary = toRecordSummary(chosen)
    const detail: RecordDetail = {
      ...summary,
      host: chosen.host,
      instance: chosen.instance,
      created_at: chosen.created_at,
      updated_at: chosen.updated_at,
      ...(chosen.replaces !== undefined ? { replaces: chosen.replaces } : {}),
      ...(chosen.superseded_by !== undefined ? { superseded_by: chosen.superseded_by } : {}),
      ...(chosen.superseded_at !== undefined ? { superseded_at: chosen.superseded_at } : {}),
      ...(chosen.supersede_reason !== undefined
        ? { supersede_reason: chosen.supersede_reason }
        : {}),
      ...(chosen.confirmed_at !== undefined ? { confirmed_at: chosen.confirmed_at } : {}),
      ...(chosen.reviewer !== undefined ? { reviewer: chosen.reviewer } : {}),
      ...(chosen.review_note !== undefined ? { review_note: chosen.review_note } : {}),
      ...(chosen.linked_event_id !== undefined
        ? { linked_event_id: chosen.linked_event_id }
        : {}),
      ...(chosen.scope_upgraded !== undefined ? { scope_upgraded: chosen.scope_upgraded } : {}),
      contributors: chosen.contributors,
      ...(chosen.participants !== undefined ? { participants: chosen.participants } : {}),
      ...(chosen.event_time !== undefined ? { event_time: chosen.event_time } : {}),
      ...(chosen.firsthand !== undefined ? { firsthand: chosen.firsthand } : {}),
      source_status: sourceStatus,
      ...(sourceWarning !== undefined ? { source_warning: sourceWarning } : {}),
      available_revs: availableRevs,
    }

    return { item: detail }
  },
}

function sanitizeProvisionalExportPartition(state: PartitionState): PartitionState {
  const operations = Object.fromEntries(
    Object.entries(state.operations).map(([k, receipt]) => {
      const { review_url: _stripLiveUrl, ...cleanResult } = receipt.result
      return [k, { ...receipt, result: cleanResult }]
    }),
  )
  const proposals = state.proposals.map((p) => ({
    ...p,
    origin: p.origin ?? 'agent_propose',
  }))
  return {
    ...state,
    proposals,
    operations,
  }
}

function validateBundlePartitionRecordsAndProposals(state: PartitionState): string | undefined {
  for (const [, receipt] of Object.entries(state.operations)) {
    if ('review_url' in receipt.result && receipt.result.review_url !== undefined) {
      return 'Exported v0.1.5 operation receipts must not carry live review_url'
    }
  }
  for (const [, oa] of Object.entries(state.owner_actions)) {
    if (oa.committed_partition_rev > state.partition_rev) {
      return `Owner action ${oa.owner_action_id} committed_partition_rev exceeds partition_rev`
    }
  }
  for (const rec of state.records) {
    if (!SPACE_SET.has(rec.space)) return `Invalid record space: ${String(rec.space)}`
    if (!KIND_SET.has(rec.kind)) return `Invalid record kind: ${String(rec.kind)}`
    if (!STAGE_SET.has(rec.stage)) return `Invalid record stage: ${String(rec.stage)}`
    if (!LIFECYCLE_STATUS_SET.has(rec.status)) {
      return `Invalid record status: ${String(rec.status)}`
    }
    if (!PRODUCER_SET.has(rec.producer)) return `Invalid record producer: ${String(rec.producer)}`
    if (rec.space !== state.space) return `Record ${rec.id} space mismatch`
    if (rec.kind === 'working_plan' && state.space !== 'project') {
      return `Record ${rec.id} working_plan is restricted to project space`
    }
    if (rec.kind === 'episode' && state.space !== 'personal') {
      return `Record ${rec.id} episode is restricted to personal space`
    }
    if ('excerpt_of' in (rec as unknown as Record<string, unknown>)) {
      return `Record ${rec.id} must not store private excerpt_of locator`
    }
    if (state.space === 'global') {
      if (rec.project_id !== undefined || rec.owner_actor_id !== undefined) {
        return `Global record ${rec.id} must not carry project_id or owner_actor_id`
      }
    } else if (state.space === 'project') {
      if (rec.project_id !== state.project_id) {
        return `Project record ${rec.id} project_id mismatch`
      }
      if (rec.owner_actor_id !== undefined) {
        return `Project record ${rec.id} must not carry owner_actor_id`
      }
    } else if (state.space === 'personal') {
      if (rec.owner_actor_id !== undefined && rec.owner_actor_id !== state.owner_actor_id) {
        return `Personal record ${rec.id} owner_actor_id mismatch`
      }
      if (rec.owner_actor_id === undefined && rec.actor_id !== state.owner_actor_id) {
        return `Personal record ${rec.id} actor_id does not match partition owner`
      }
      if (rec.project_id !== undefined) {
        try {
          assertValidPartitionId(rec.project_id, 'project_id')
        } catch (err) {
          return err instanceof Error ? err.message : String(err)
        }
      }
    }
  }

  for (const prop of state.proposals) {
    const p = prop as ProposalEntry
    if (!SPACE_SET.has(p.space)) return `Invalid proposal space: ${String(p.space)}`
    if (!PROPOSAL_STATUS_SET.has(p.status)) return `Invalid proposal status: ${String(p.status)}`
    if (!PRODUCER_SET.has(p.producer)) return `Invalid proposal producer: ${String(p.producer)}`
    if (!isPlainObject(p.change)) return `Proposal ${p.id} change must be an object`
    if (!KIND_SET.has(p.change.kind)) return `Invalid proposal kind: ${String(p.change.kind)}`
    if (!STAGE_SET.has(p.change.stage)) return `Invalid proposal stage: ${String(p.change.stage)}`
    if (!Array.isArray(p.reasons) || !p.reasons.every((r) => RISK_REASON_SET.has(r))) {
      return `Proposal ${p.id} contains invalid risk reason`
    }
    if (p.space !== state.space) return `Proposal ${p.id} space mismatch`
    if (
      state.space !== 'personal' &&
      'excerpt_of' in (p.change as unknown as Record<string, unknown>)
    ) {
      return `Shared proposal ${p.id} must not include private excerpt_of locator`
    }
    if (state.space === 'global') {
      if (p.project_id !== undefined || p.owner_actor_id !== undefined) {
        return `Global proposal ${p.id} must not carry project_id or owner_actor_id`
      }
    } else if (state.space === 'project') {
      if (p.project_id !== state.project_id) {
        return `Project proposal ${p.id} project_id mismatch`
      }
      if (p.owner_actor_id !== undefined) {
        return `Project proposal ${p.id} must not carry owner_actor_id`
      }
    } else if (state.space === 'personal') {
      if (p.owner_actor_id !== undefined && p.owner_actor_id !== state.owner_actor_id) {
        return `Personal proposal ${p.id} owner_actor_id mismatch`
      }
      if (p.owner_actor_id === undefined && p.actor_id !== state.owner_actor_id) {
        return `Personal proposal ${p.id} actor_id does not match partition owner`
      }
      if (p.project_id !== undefined) {
        try {
          assertValidPartitionId(p.project_id, 'project_id')
        } catch (err) {
          return err instanceof Error ? err.message : String(err)
        }
      }
    }
  }
  return undefined
}

function validateBundleImpl(raw: unknown): BundleValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Export bundle must be a JSON object' }
  }
  const isLegacyV01 = raw['schema_version'] === '0.1'
  if (raw['schema_version'] !== SCHEMA_VERSION && !isLegacyV01) {
    return {
      ok: false,
      message: `Unsupported export bundle schema_version: ${String(raw['schema_version'])}`,
    }
  }
  if (typeof raw['exported_at'] !== 'string' || raw['exported_at'].trim().length === 0) {
    return { ok: false, message: 'Export bundle requires non-empty exported_at string' }
  }

  const scopes = raw['scopes']
  if (!isPlainObject(scopes)) {
    return { ok: false, message: 'Export bundle requires scopes object' }
  }
  if (typeof scopes['global'] !== 'boolean') {
    return { ok: false, message: 'Export bundle scopes.global must be boolean' }
  }
  if (!Array.isArray(scopes['project_ids']) || !Array.isArray(scopes['personal_actor_ids'])) {
    return {
      ok: false,
      message: 'Export bundle scopes.project_ids and scopes.personal_actor_ids must be arrays',
    }
  }

  const scopeProjectIds: string[] = []
  for (const pid of scopes['project_ids']) {
    if (typeof pid !== 'string') {
      return { ok: false, message: 'scopes.project_ids entries must be strings' }
    }
    try {
      assertValidPartitionId(pid, 'project_id')
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    scopeProjectIds.push(pid)
  }

  const scopePersonalIds: string[] = []
  for (const aid of scopes['personal_actor_ids']) {
    if (typeof aid !== 'string') {
      return { ok: false, message: 'scopes.personal_actor_ids entries must be strings' }
    }
    try {
      assertValidPartitionId(aid, 'actor_id')
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    scopePersonalIds.push(aid)
  }

  const projectsRaw = raw['projects']
  if (!Array.isArray(projectsRaw)) {
    return { ok: false, message: 'Export bundle projects must be an array' }
  }
  const seenProjectMetaIds = new Set<string>()
  for (const entry of projectsRaw) {
    if (!isPlainObject(entry) || typeof entry['project_id'] !== 'string') {
      return { ok: false, message: 'Export bundle projects entries must have project_id' }
    }
    if ('paths' in entry) {
      return { ok: false, message: 'Export bundle must not include machine-local project paths' }
    }
    if (entry['display_name'] !== undefined && typeof entry['display_name'] !== 'string') {
      return { ok: false, message: 'Export bundle project display_name must be a string' }
    }
    try {
      assertValidPartitionId(entry['project_id'], 'project_id')
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
    if (seenProjectMetaIds.has(entry['project_id'])) {
      return {
        ok: false,
        message: `Duplicate project metadata entry for "${entry['project_id']}"`,
      }
    }
    if (!scopeProjectIds.includes(entry['project_id'])) {
      return {
        ok: false,
        message: `Export bundle projects metadata contains "${entry['project_id']}" not listed in scopes.project_ids`,
      }
    }
    seenProjectMetaIds.add(entry['project_id'])
  }

  const partitionsRaw = raw['partitions']
  if (!isPlainObject(partitionsRaw)) {
    return { ok: false, message: 'Export bundle requires partitions object' }
  }
  if (!isPlainObject(partitionsRaw['projects']) || !isPlainObject(partitionsRaw['personal'])) {
    return {
      ok: false,
      message: 'Export bundle partitions.projects and partitions.personal must be objects',
    }
  }

  const hasGlobal = partitionsRaw['global'] !== undefined
  if (scopes['global'] !== hasGlobal) {
    return { ok: false, message: 'Export bundle scopes.global disagrees with partitions.global' }
  }

  let validatedGlobal: PartitionState | undefined
  if (hasGlobal) {
    try {
      validatedGlobal = isLegacyV01
        ? upgradeLegacyV01PartitionState(partitionsRaw['global'], { space: 'global' })
        : validatePartitionState(partitionsRaw['global'], { space: 'global' }, 'invalid_state')
      const detailErr = validateBundlePartitionRecordsAndProposals(validatedGlobal)
      if (detailErr) return { ok: false, message: detailErr }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  const projectPartitions = partitionsRaw['projects']
  const projectKeys = Object.keys(projectPartitions)
  if (
    projectKeys.length !== scopeProjectIds.length ||
    !projectKeys.every((k) => scopeProjectIds.includes(k))
  ) {
    return {
      ok: false,
      message: 'Export bundle scopes.project_ids disagrees with partitions.projects keys',
    }
  }
  const validatedProjects: Record<string, PartitionState> = {}
  for (const pid of projectKeys) {
    try {
      assertValidPartitionId(pid, 'project_id')
      const validated = isLegacyV01
        ? upgradeLegacyV01PartitionState(projectPartitions[pid], {
            space: 'project',
            project_id: pid,
          })
        : validatePartitionState(
            projectPartitions[pid],
            { space: 'project', project_id: pid },
            'invalid_state',
          )
      const detailErr = validateBundlePartitionRecordsAndProposals(validated)
      if (detailErr) return { ok: false, message: detailErr }
      validatedProjects[pid] = validated
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  const personalPartitions = partitionsRaw['personal']
  const personalKeys = Object.keys(personalPartitions)
  if (
    personalKeys.length !== scopePersonalIds.length ||
    !personalKeys.every((k) => scopePersonalIds.includes(k))
  ) {
    return {
      ok: false,
      message: 'Export bundle scopes.personal_actor_ids disagrees with partitions.personal keys',
    }
  }
  const validatedPersonal: Record<string, PartitionState> = {}
  for (const aid of personalKeys) {
    try {
      assertValidPartitionId(aid, 'actor_id')
      const validated = isLegacyV01
        ? upgradeLegacyV01PartitionState(personalPartitions[aid], {
            space: 'personal',
            actor_id: aid,
          })
        : validatePartitionState(
            personalPartitions[aid],
            { space: 'personal', actor_id: aid },
            'invalid_state',
          )
      const detailErr = validateBundlePartitionRecordsAndProposals(validated)
      if (detailErr) return { ok: false, message: detailErr }
      validatedPersonal[aid] = validated
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }

  const normalizedBundle: ExportBundle = {
    schema_version: SCHEMA_VERSION,
    exported_at: raw['exported_at'] as string,
    scopes: {
      global: scopes['global'],
      project_ids: scopeProjectIds,
      personal_actor_ids: scopePersonalIds,
    },
    projects: (projectsRaw as Array<{ project_id: string; display_name?: string }>).map((p) =>
      p.display_name !== undefined
        ? { project_id: p.project_id, display_name: p.display_name }
        : { project_id: p.project_id },
    ),
    partitions: {
      ...(validatedGlobal !== undefined ? { global: validatedGlobal } : {}),
      projects: validatedProjects,
      personal: validatedPersonal,
    },
  }

  return { ok: true, bundle: normalizedBundle }
}

/**
 * PROVISIONAL fallback for `core/transfer.ts` (used only when Codex's `core/transfer.ts`
 * is not yet present on disk).
 */
export const provisionalTransferModule: TransferModule = {
  async exportBundle(
    store: StorePort,
    selection: ExportScopeSelection,
    now: string,
  ): Promise<ExportBundle> {
    const includeGlobal = selection.include_global === true
    const projectIds: string[] = []
    const exportedProjects: ExportedProjectMeta[] = []
    const projectPartitions: Record<string, PartitionState> = {}
    const personalActorIds: string[] = []
    const personalPartitions: Record<string, PartitionState> = {}

    let globalPartition: PartitionState | undefined
    if (includeGlobal) {
      globalPartition = sanitizeProvisionalExportPartition(
        await store.loadPartition({ space: 'global' }),
      )
    }

    if (selection.project_id !== undefined && selection.project_id.trim().length > 0) {
      const projectId = assertValidPartitionId(selection.project_id.trim(), 'project_id')
      const registry = await store.loadRegistry()
      const regEntry = Object.hasOwn(registry.projects, projectId)
        ? registry.projects[projectId]
        : undefined
      const existingPartitions = await store.listPartitions()
      const hasPartitionFile = existingPartitions.some(
        (k) => k.space === 'project' && k.project_id === projectId,
      )
      if (!regEntry && !hasPartitionFile) {
        throw new StoreError('invalid_state', `Project "${projectId}" is not registered`)
      }
      projectIds.push(projectId)
      exportedProjects.push(
        regEntry?.display_name !== undefined
          ? { project_id: projectId, display_name: regEntry.display_name }
          : { project_id: projectId },
      )
      projectPartitions[projectId] = sanitizeProvisionalExportPartition(
        await store.loadPartition({
          space: 'project',
          project_id: projectId,
        }),
      )
    }

    if (
      selection.include_personal_actor_id !== undefined &&
      selection.include_personal_actor_id.trim().length > 0
    ) {
      const actorId = assertValidPartitionId(
        selection.include_personal_actor_id.trim(),
        'actor_id',
      )
      personalActorIds.push(actorId)
      personalPartitions[actorId] = sanitizeProvisionalExportPartition(
        await store.loadPartition({
          space: 'personal',
          actor_id: actorId,
        }),
      )
    }

    return {
      schema_version: SCHEMA_VERSION,
      exported_at: now,
      scopes: {
        global: includeGlobal,
        project_ids: projectIds,
        personal_actor_ids: personalActorIds,
      },
      projects: exportedProjects,
      partitions: {
        ...(globalPartition !== undefined ? { global: globalPartition } : {}),
        projects: projectPartitions,
        personal: personalPartitions,
      },
    }
  },

  validateBundle(bundle: unknown): BundleValidationResult {
    return validateBundleImpl(bundle)
  },

  async restoreBundle(
    targetDataDir: string,
    rawBundle: unknown,
    options?: {
      readonly bindings?: RestoreBindingInput
      readonly now?: string
    },
  ): Promise<RestoreResult> {
    let safeDir: string
    try {
      safeDir = assertSafeDataDir(targetDataDir)
    } catch (err) {
      return {
        ok: false,
        restored_partitions: [],
        project_ids: [],
        requires_rebinding: false,
        message: err instanceof Error ? err.message : String(err),
      }
    }

    const validated = validateBundleImpl(rawBundle)
    if (!validated.ok) {
      return {
        ok: false,
        restored_partitions: [],
        project_ids: [],
        requires_rebinding: false,
        message: validated.message,
      }
    }
    const bundle = validated.bundle
    const now = options?.now ?? new Date().toISOString()

    // Validate optional bindings upfront before touching targetDataDir.
    const normalizedBindings: Record<string, readonly string[]> = {}
    const projectIds = [...bundle.scopes.project_ids]
    if (options?.bindings?.project_paths !== undefined) {
      if (!isPlainObject(options.bindings.project_paths)) {
        return {
          ok: false,
          restored_partitions: [],
          project_ids: [],
          requires_rebinding: false,
          message: 'bindings.project_paths must be an object map',
        }
      }
      for (const [pid, rawPaths] of Object.entries(options.bindings.project_paths)) {
        if (!projectIds.includes(pid)) {
          return {
            ok: false,
            restored_partitions: [],
            project_ids: [],
            requires_rebinding: false,
            message: `Binding references project "${pid}" not present in export bundle`,
          }
        }
        if (!Array.isArray(rawPaths)) {
          return {
            ok: false,
            restored_partitions: [],
            project_ids: [],
            requires_rebinding: false,
            message: `Binding paths for "${pid}" must be an array of strings`,
          }
        }
        try {
          normalizedBindings[pid] = rawPaths.map((p) => normalizeProjectPath(p))
        } catch (err) {
          return {
            ok: false,
            restored_partitions: [],
            project_ids: [],
            requires_rebinding: false,
            message: err instanceof Error ? err.message : String(err),
          }
        }
      }
    }

    // Build & validate target registry upfront (also catches cross-project path collisions).
    const projectMetaById = new Map<string, ExportedProjectMeta>()
    for (const meta of bundle.projects) {
      projectMetaById.set(meta.project_id, meta)
    }

    const registryEntries: Record<string, ProjectRegistryEntry> = {}
    for (const pid of projectIds) {
      const paths = normalizedBindings[pid] ?? []
      if (paths.length === 0) {
        // Leave unbound restored projects out of registry.json so reads fail with `unbound`
        // until the owner explicitly rebinds project directory paths (contract §7 / T14).
        continue
      }
      const meta = projectMetaById.get(pid)
      registryEntries[pid] =
        meta?.display_name !== undefined
          ? {
              project_id: pid,
              display_name: meta.display_name,
              paths,
              created_at: now,
              updated_at: now,
            }
          : {
              project_id: pid,
              paths,
              created_at: now,
              updated_at: now,
            }
    }

    const targetRegistry: ProjectRegistry =
      Object.keys(registryEntries).length > 0
        ? { schema_version: SCHEMA_VERSION, projects: registryEntries }
        : createEmptyProjectRegistry()

    try {
      validateProjectRegistry(targetRegistry, 'invalid_state')
    } catch (err) {
      return {
        ok: false,
        restored_partitions: [],
        project_ids: [],
        requires_rebinding: false,
        message: err instanceof Error ? err.message : String(err),
      }
    }

    // Enforce empty target directory ONLY.
    try {
      const stat = await lstat(safeDir)
      if (!stat.isDirectory()) {
        return {
          ok: false,
          restored_partitions: [],
          project_ids: [],
          requires_rebinding: false,
          message: `Restore target is not a directory: ${safeDir}`,
        }
      }
      const existing = await readdir(safeDir)
      if (existing.length > 0) {
        return {
          ok: false,
          restored_partitions: [],
          project_ids: [],
          requires_rebinding: false,
          message: `Restore target directory must be empty: ${safeDir}`,
        }
      }
    } catch (err) {
      if (getErrorCode(err) !== 'ENOENT') {
        return {
          ok: false,
          restored_partitions: [],
          project_ids: [],
          requires_rebinding: false,
          message: err instanceof Error ? err.message : String(err),
        }
      }
      await mkdir(safeDir, { recursive: true })
    }

    const markerPath = getRestoreMarkerPath(safeDir)
    const fh = await open(markerPath, 'wx', 0o600)
    try {
      await fh.writeFile(
        `${JSON.stringify({ marker: RESTORE_IN_PROGRESS_MARKER, started_at: now })}\n`,
        'utf8',
      )
      await fh.sync()
    } finally {
      await fh.close()
    }

    const restoredPartitions: PartitionKey[] = []

    // If any write fails, intentionally leave RESTORE_IN_PROGRESS_MARKER in place
    // so the store refuses half-restored state.
    if (bundle.partitions.global !== undefined) {
      const key: PartitionKey = { space: 'global' }
      const filePath = getPartitionFilePath(safeDir, key)
      await writeJsonAtomic(filePath, bundle.partitions.global, {
        validateParsed: (parsed) => validatePartitionState(parsed, key, 'corrupt_data'),
      })
      restoredPartitions.push(key)
    }

    for (const pid of projectIds) {
      const key: PartitionKey = { space: 'project', project_id: pid }
      const partState = bundle.partitions.projects[pid]
      if (!partState) continue
      const filePath = getPartitionFilePath(safeDir, key)
      await writeJsonAtomic(filePath, partState, {
        validateParsed: (parsed) => validatePartitionState(parsed, key, 'corrupt_data'),
      })
      restoredPartitions.push(key)
    }

    for (const aid of bundle.scopes.personal_actor_ids) {
      const key: PartitionKey = { space: 'personal', actor_id: aid }
      const partState = bundle.partitions.personal[aid]
      if (!partState) continue
      const filePath = getPartitionFilePath(safeDir, key)
      await writeJsonAtomic(filePath, partState, {
        validateParsed: (parsed) => validatePartitionState(parsed, key, 'corrupt_data'),
      })
      restoredPartitions.push(key)
    }

    await writeJsonAtomic(getRegistryFilePath(safeDir), targetRegistry, {
      validateParsed: (parsed) => validateProjectRegistry(parsed, 'corrupt_data'),
    })

    await unlink(markerPath)

    const requiresRebinding = projectIds.some((pid) => (normalizedBindings[pid]?.length ?? 0) === 0)
    return {
      ok: true,
      restored_partitions: restoredPartitions,
      project_ids: projectIds,
      requires_rebinding: requiresRebinding,
    }
  },
}

async function tryLoadDynamicModule(relativePath: string): Promise<Record<string, unknown> | undefined> {
  const url = new URL(relativePath, import.meta.url)
  const filePath = fileURLToPath(url)
  if (!existsSync(filePath)) {
    return undefined
  }
  const href: string = url.href
  const loaded: unknown = await import(href)
  if (typeof loaded === 'object' && loaded !== null) {
    return loaded as Record<string, unknown>
  }
  return undefined
}

function extractReadModule(
  mod: Record<string, unknown> | undefined,
): { readonly read: ReadModule; readonly createReadCursors?: () => ReadCursorStore } | undefined {
  if (!mod) return undefined
  if (typeof mod['search'] === 'function' && typeof mod['get'] === 'function') {
    const createCursors =
      typeof mod['createReadCursors'] === 'function'
        ? (mod['createReadCursors'] as () => ReadCursorStore)
        : undefined
    return {
      read: {
        search: mod['search'] as ReadModule['search'],
        get: mod['get'] as ReadModule['get'],
      },
      ...(createCursors !== undefined ? { createReadCursors: createCursors } : {}),
    }
  }
  const def = mod['default']
  if (
    typeof def === 'object' &&
    def !== null &&
    typeof (def as Record<string, unknown>)['search'] === 'function' &&
    typeof (def as Record<string, unknown>)['get'] === 'function'
  ) {
    const obj = def as Record<string, unknown>
    const createCursors =
      typeof obj['createReadCursors'] === 'function'
        ? (obj['createReadCursors'] as () => ReadCursorStore)
        : undefined
    return {
      read: {
        search: obj['search'] as ReadModule['search'],
        get: obj['get'] as ReadModule['get'],
      },
      ...(createCursors !== undefined ? { createReadCursors: createCursors } : {}),
    }
  }
  return undefined
}

function extractBriefModule(mod: Record<string, unknown> | undefined): BriefModule | undefined {
  if (!mod) return undefined
  if (typeof mod['brief'] === 'function') {
    return { brief: mod['brief'] as BriefModule['brief'] }
  }
  const def = mod['default']
  if (
    typeof def === 'object' &&
    def !== null &&
    typeof (def as Record<string, unknown>)['brief'] === 'function'
  ) {
    return { brief: (def as Record<string, unknown>)['brief'] as BriefModule['brief'] }
  }
  return undefined
}

function extractTransferModule(
  mod: Record<string, unknown> | undefined,
): TransferModule | undefined {
  if (!mod) return undefined
  if (
    typeof mod['exportBundle'] === 'function' &&
    typeof mod['validateBundle'] === 'function' &&
    typeof mod['restoreBundle'] === 'function'
  ) {
    return {
      exportBundle: mod['exportBundle'] as TransferModule['exportBundle'],
      validateBundle: mod['validateBundle'] as TransferModule['validateBundle'],
      restoreBundle: mod['restoreBundle'] as TransferModule['restoreBundle'],
    }
  }
  const def = mod['default']
  if (
    typeof def === 'object' &&
    def !== null &&
    typeof (def as Record<string, unknown>)['exportBundle'] === 'function' &&
    typeof (def as Record<string, unknown>)['validateBundle'] === 'function' &&
    typeof (def as Record<string, unknown>)['restoreBundle'] === 'function'
  ) {
    const obj = def as Record<string, unknown>
    return {
      exportBundle: obj['exportBundle'] as TransferModule['exportBundle'],
      validateBundle: obj['validateBundle'] as TransferModule['validateBundle'],
      restoreBundle: obj['restoreBundle'] as TransferModule['restoreBundle'],
    }
  }
  return undefined
}

export async function loadProviders(overrides?: ProviderOverrides): Promise<ResolvedProviders> {
  let readModule = overrides?.readModule
  let createReadCursors = overrides?.createReadCursors
  let readProvisional = false
  if (!readModule) {
    const dynamicRead = extractReadModule(await tryLoadDynamicModule('../core/read.ts'))
    if (dynamicRead) {
      readModule = dynamicRead.read
      createReadCursors = createReadCursors ?? dynamicRead.createReadCursors
    } else {
      readModule = provisionalReadModule
      readProvisional = true
    }
  }

  let briefModule = overrides?.briefModule
  let briefProvisional = false
  if (!briefModule) {
    const dynamicBrief = extractBriefModule(await tryLoadDynamicModule('../core/brief.ts'))
    if (dynamicBrief) {
      briefModule = dynamicBrief
    } else {
      briefModule = provisionalBriefModule
      briefProvisional = true
    }
  }

  let transferModule = overrides?.transferModule
  let transferProvisional = false
  if (!transferModule) {
    const dynamicTransfer = extractTransferModule(
      await tryLoadDynamicModule('../core/transfer.ts'),
    )
    if (dynamicTransfer) {
      transferModule = dynamicTransfer
    } else {
      transferModule = provisionalTransferModule
      transferProvisional = true
    }
  }

  return {
    read: readModule,
    brief: briefModule,
    transfer: transferModule,
    ...(createReadCursors !== undefined ? { createReadCursors } : {}),
    provisional: {
      read: readProvisional,
      brief: briefProvisional,
      transfer: transferProvisional,
    },
  }
}
