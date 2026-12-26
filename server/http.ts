/**
 * Loopback HTTP server for Lethemnesis v0.1.5 core & local review UI.
 *
 * Security boundaries:
 * - Strictly listens on IPv4 loopback `127.0.0.1`.
 * - Two completely distinct 32-byte random hex secrets:
 *   1) `apiToken`: Bearer token for `/api/v1/mcp/*` & `/api/v1/internal/shutdown`.
 *   2) `webCsrfToken`: memory-only CSRF token embedded solely into `GET /` HTML;
 *      never written to disk, never returned by `/health` or MCP endpoints, and
 *      never interchangeable with `apiToken`.
 * - All GET routes are strictly read-only and validate `Host`.
 * - All `/api/review/*` POST routes enforce Host + Origin + X-Lethemnesis-Token + JSON Content-Type.
 * - The 5 new v0.1.5 owner governance routes (`/api/review/{impact,reopen,correct,withdraw,pin}`)
 *   strictly enforce `D2/contracts/owner.schema.json` (`additionalProperties: false`) and bind
 *   reviewer identity exclusively from trusted local server context.
 * - Uses `StorePortV2` (`openReadSnapshot` with guaranteed release for consistent reads and
 *   `transactPartition` for single-partition atomic mutations).
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'

import { REVIEW_ACTIONS, SCHEMA_VERSION } from '../core/types.ts'
import type {
  BindingContext,
  BriefResult,
  ChangeInput,
  ExportScopeSelection,
  OwnerGovernanceResult,
  OwnerPinInput,
  PartitionKey,
  PartitionState,
  PersonalRecordLookup,
  PinAuditEvent,
  ProjectRegistry,
  ProjectRegistryEntry,
  ProposalEntry,
  ReadContext,
  RecordEntry,
  RecordRef,
  RestoreBindingInput,
  ReviewAction,
  ReviewDecisionInput,
  ReviewDecisionResult,
  SearchQuery,
  Target,
} from '../core/types.ts'
import {
  isFormalCategoryWrite,
  isPlainObject,
  isVerifiedMainSession,
  isWriteBlockedSession,
  validateBinding,
  validateTarget,
} from '../core/policy.ts'
import {
  applyBatchReview,
  applyOwnerCorrect,
  applyOwnerPin,
  applyOwnerReopen,
  applyOwnerWithdraw,
  applyReviewDecision,
  computeOwnerImpact,
  reducePropose,
} from '../core/reduce.ts'
import {
  JsonStore,
  StoreError,
  assertSafeDataDir,
  assertValidPartitionId,
  createEmptyPartitionState,
  createStore,
  getRepoRoot,
} from '../core/store.ts'
import type { StoreOptions } from '../core/store.ts'
import { validateMcpToolArgs } from '../mcp/contract.ts'
import { loadProviders } from './providers.ts'
import type {
  ProviderOverrides,
  ProvisionalFlags,
  ReadCursorStore,
  ResolvedProviders,
} from './providers.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_IMPACT_PREVIEWS = 512
const BATCH_GET_MAX_BYTES = 24_000
const BATCH_GET_MAX_CODEPOINTS = 7_500
const CSP_HEADER =
  "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const REVIEW_ACTION_SET: ReadonlySet<string> = new Set(REVIEW_ACTIONS)

const FALLBACK_REVIEW_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Lethemnesis Review</title>
  <!--CSRF_META-->
</head>
<body>
  <main id="app">Lethemnesis Local Review</main>
</body>
</html>
`

interface SnapshotReadContext extends ReadContext {
  readonly readAt: string
  readonly registryRevision: string
  readonly cursors?: ReadCursorStore
}

interface StoredImpactPreview {
  readonly impact_id: string
  readonly reviewer: string
  readonly partitionIdKey: string
  readonly id: string
  readonly rev: number
  readonly intent: 'correct' | 'withdraw'
  readonly impact_fingerprint: string
  readonly partition_rev: number
}

export interface CoreHttpServerOptions {
  readonly dataDir: string
  readonly port?: number
  readonly host?: '127.0.0.1'
  readonly webDir?: string
  readonly instanceId?: string
  readonly apiToken?: string
  readonly webCsrfToken?: string
  readonly localReviewer?: string
  readonly providers?: ProviderOverrides
  readonly now?: () => string
  readonly autoStart?: boolean
  readonly onShutdown?: () => Promise<void> | void
  readonly storeOptions?: Omit<StoreOptions, 'dataDir'>
}

export interface CoreHttpServerHandle {
  readonly server: http.Server
  readonly host: '127.0.0.1'
  readonly port: number
  readonly baseUrl: string
  readonly instanceId: string
  readonly apiToken: string
  readonly dataDir: string
  readonly store: JsonStore
  readonly provisionalProviders: ProvisionalFlags
  getCsrfTokenForTest(): string
  start(): Promise<void>
  close(): Promise<void>
}

export interface ReviewPendingItem {
  readonly proposal: ProposalEntry
  readonly partition_key: PartitionKey
  readonly partition_rev: number
  readonly current_record: RecordEntry | null
  readonly current_conclusion: RecordEntry | null
  readonly conflict_group_key: string | null
  readonly mutually_exclusive_ids: readonly string[]
}

export interface ReviewHistoryItem {
  readonly proposal: ProposalEntry
  readonly partition_key: PartitionKey
  readonly partition_rev: number
  readonly reopenable: boolean
  readonly reopened_as_id: string | null
  readonly expected_target_rev: number | null
}

export interface ReviewConfirmedRecordItem {
  readonly record: RecordEntry
  readonly partition_key: PartitionKey
  readonly partition_rev: number
  readonly is_pinned: boolean
  readonly can_pin: boolean
  readonly prior_rev: number | null
  readonly affected_plan_count: number
  readonly competing_pending_count: number
}

export interface ReviewStateSnapshot {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly projects: readonly ProjectRegistryEntry[]
  readonly pending: readonly ReviewPendingItem[]
  readonly history: readonly ReviewHistoryItem[]
  readonly confirmed_records: readonly ReviewConfirmedRecordItem[]
  readonly partition_revs: Readonly<Record<string, number>>
  readonly pinned_by_partition: Readonly<Record<string, RecordRef | null>>
  readonly pin_history_by_partition: Readonly<Record<string, readonly PinAuditEvent[]>>
  readonly personal_actors: readonly string[]
  readonly stats: {
    readonly pending_count: number
    readonly history_count: number
    readonly confirmed_count: number
  }
}

interface ParsedDecideItem {
  readonly partitionKey: PartitionKey
  readonly partitionIdKey: string
  readonly input: ReviewDecisionInput
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function getHeaderSingle(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name.toLowerCase()]
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw[0]
  return undefined
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function isRegisteredProject(registry: ProjectRegistry, projectId: string): boolean {
  if (!Object.hasOwn(registry.projects, projectId)) return false
  const entry = registry.projects[projectId]
  return entry !== undefined && entry.paths.length > 0
}

function serializePartitionKey(key: PartitionKey): string {
  if (key.space === 'global') return 'global'
  if (key.space === 'project') return `project:${key.project_id}`
  return `personal:${key.actor_id}`
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && /\S/.test(v)
}

function isPositiveSafeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function hasExactOwnKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const keys = Object.getOwnPropertyNames(obj).filter((k) => obj[k] !== undefined)
  if (keys.length !== allowed.length) return false
  const allowSet = new Set(allowed)
  return keys.every((k) => allowSet.has(k))
}

function sanitizeServerBinding(binding: BindingContext): BindingContext {
  const isBackground = binding.is_background === true
  const verifiedMain =
    !isBackground &&
    binding.session_role === 'main' &&
    binding.main_session_verified === true

  return {
    actor_id: binding.actor_id,
    host: binding.host,
    instance: binding.instance,
    producer: binding.producer,
    ...(binding.bound_project_id !== undefined
      ? { bound_project_id: binding.bound_project_id }
      : {}),
    ...(binding.session_role !== undefined ? { session_role: binding.session_role } : {}),
    ...(binding.main_session_verified !== undefined
      ? { main_session_verified: verifiedMain }
      : {}),
    ...(binding.is_background !== undefined ? { is_background: isBackground } : {}),
    ...(binding.allow_global_fallback !== undefined
      ? { allow_global_fallback: binding.allow_global_fallback }
      : {}),
  }
}

function extractMcpToolArgs(body: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(body)) {
    if (key === 'binding') continue
    args[key] = body[key]
  }
  return args
}

function fitsBatchGetBudget(value: unknown): boolean {
  const json = JSON.stringify(value)
  return (
    Buffer.byteLength(json, 'utf8') <= BATCH_GET_MAX_BYTES &&
    Array.from(json).length <= BATCH_GET_MAX_CODEPOINTS
  )
}

function enrichReviewDecisionResult(
  result: ReviewDecisionResult,
  partitionKey: PartitionKey,
  state: PartitionState,
): ReviewDecisionResult {
  const proposal = state.proposals.find((p) => p.id === result.proposal_id)
  const topic = proposal?.change.topic
  return {
    ...result,
    partition_key: partitionKey,
    space: partitionKey.space,
    ...(partitionKey.space === 'project' ? { project_id: partitionKey.project_id } : {}),
    ...(topic !== undefined ? { topic } : {}),
  }
}

function parsePartitionKey(
  raw: unknown,
  options?: { readonly strict?: boolean; readonly projectOnly?: boolean },
): { ok: true; key: PartitionKey } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'partition_key must be an object' }
  }
  const strict = options?.strict === true
  const projectOnly = options?.projectOnly === true
  const space = raw['space']
  if (space === 'global') {
    if (projectOnly) {
      return { ok: false, message: 'partition_key.space must be "project" for this route' }
    }
    if (strict && !hasExactOwnKeys(raw, ['space'])) {
      return { ok: false, message: 'global partition_key must only contain "space"' }
    }
    return { ok: true, key: { space: 'global' } }
  }
  if (space === 'project') {
    if (strict && !hasExactOwnKeys(raw, ['space', 'project_id'])) {
      return { ok: false, message: 'project partition_key must contain only "space" and "project_id"' }
    }
    const pid = raw['project_id']
    if (!isNonEmptyString(pid)) {
      return { ok: false, message: 'project partition_key requires project_id' }
    }
    try {
      return {
        ok: true,
        key: { space: 'project', project_id: assertValidPartitionId(pid.trim(), 'project_id') },
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }
  if (space === 'personal') {
    if (projectOnly) {
      return { ok: false, message: 'partition_key.space must be "project" for this route' }
    }
    if (strict && !hasExactOwnKeys(raw, ['space', 'actor_id'])) {
      return { ok: false, message: 'personal partition_key must contain only "space" and "actor_id"' }
    }
    const aid = raw['actor_id']
    if (!isNonEmptyString(aid)) {
      return { ok: false, message: 'personal partition_key requires actor_id' }
    }
    try {
      return {
        ok: true,
        key: { space: 'personal', actor_id: assertValidPartitionId(aid.trim(), 'actor_id') },
      }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  }
  return {
    ok: false,
    message: projectOnly
      ? 'partition_key.space must be "project"'
      : 'partition_key.space must be global, project, or personal',
  }
}

function parseStrictRecordRef(
  raw: unknown,
  label: string,
): { ok: true; ref: RecordRef } | { ok: false; message: string } {
  if (!isPlainObject(raw) || !hasExactOwnKeys(raw, ['id', 'rev'])) {
    return { ok: false, message: `${label} must be an object with exact keys { id, rev }` }
  }
  if (!isNonEmptyString(raw['id'])) {
    return { ok: false, message: `${label}.id must be a non-empty string` }
  }
  if (!isPositiveSafeInt(raw['rev'])) {
    return { ok: false, message: `${label}.rev must be a positive integer` }
  }
  return { ok: true, ref: { id: raw['id'].trim(), rev: raw['rev'] } }
}

function parseDecideItem(raw: unknown): { ok: true; item: ParsedDecideItem } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'Decision item must be an object' }
  }
  const parsedKey = parsePartitionKey(raw['partition_key'])
  if (!parsedKey.ok) return parsedKey

  const proposalId = raw['proposal_id']
  if (typeof proposalId !== 'string' || proposalId.trim().length === 0) {
    return { ok: false, message: 'proposal_id must be a non-empty string' }
  }

  const action = raw['action']
  if (typeof action !== 'string' || !REVIEW_ACTION_SET.has(action)) {
    return { ok: false, message: 'action must be approve, reject, or defer' }
  }

  const expectedCandidateRev = raw['expected_candidate_rev']
  if (
    typeof expectedCandidateRev !== 'number' ||
    !Number.isInteger(expectedCandidateRev) ||
    expectedCandidateRev < 1
  ) {
    return { ok: false, message: 'expected_candidate_rev must be a positive integer' }
  }

  const rawTargetRev = raw['expected_target_rev']
  let expectedTargetRev: number | null | undefined = undefined
  if (rawTargetRev === null) {
    expectedTargetRev = null
  } else if (rawTargetRev !== undefined) {
    if (typeof rawTargetRev !== 'number' || !Number.isInteger(rawTargetRev) || rawTargetRev < 0) {
      return { ok: false, message: 'expected_target_rev must be a non-negative integer or null' }
    }
    expectedTargetRev = rawTargetRev
  }

  const rawReviewer = raw['reviewer']
  let reviewer = 'owner'
  if (rawReviewer !== undefined) {
    if (typeof rawReviewer !== 'string') {
      return { ok: false, message: 'reviewer must be a string' }
    }
    const trimmed = rawReviewer.trim()
    if (trimmed.length > 0) reviewer = trimmed
  }

  const rawNote = raw['note']
  let note: string | undefined
  if (rawNote !== undefined) {
    if (typeof rawNote !== 'string') {
      return { ok: false, message: 'note must be a string' }
    }
    note = rawNote
  }

  let ownerOperationId: string | undefined
  if (raw['owner_operation_id'] !== undefined) {
    if (!isNonEmptyString(raw['owner_operation_id'])) {
      return { ok: false, message: 'owner_operation_id must be a non-empty string when provided' }
    }
    ownerOperationId = raw['owner_operation_id'].trim()
  }

  let expectedPartitionRev: number | undefined
  if (raw['expected_partition_rev'] !== undefined) {
    if (!isPositiveSafeInt(raw['expected_partition_rev'])) {
      return { ok: false, message: 'expected_partition_rev must be a positive integer when provided' }
    }
    expectedPartitionRev = raw['expected_partition_rev']
  }

  return {
    ok: true,
    item: {
      partitionKey: parsedKey.key,
      partitionIdKey: serializePartitionKey(parsedKey.key),
      input: {
        proposal_id: proposalId.trim(),
        action: action as ReviewAction,
        expected_candidate_rev: expectedCandidateRev,
        ...(expectedTargetRev !== undefined ? { expected_target_rev: expectedTargetRev } : {}),
        reviewer,
        ...(note !== undefined ? { note } : {}),
        ...(ownerOperationId !== undefined ? { owner_operation_id: ownerOperationId } : {}),
        ...(expectedPartitionRev !== undefined
          ? { expected_partition_rev: expectedPartitionRev }
          : {}),
      },
    },
  }
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly = false,
): void {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  if (headOnly) {
    res.end()
  } else {
    res.end(body)
  }
}

function sendText(
  res: ServerResponse,
  statusCode: number,
  contentType: string,
  body: string,
  extraHeaders: Record<string, string> = {},
  headOnly = false,
): void {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  })
  if (headOnly) {
    res.end()
  } else {
    res.end(body)
  }
}

function sendGovernanceError(
  res: ServerResponse,
  error: Extract<OwnerGovernanceResult, { readonly ok: false }>,
): void {
  const status =
    error.outcome === 'not_found' ? 404 : error.outcome === 'conflict' ? 409 : 400
  sendJson(res, status, {
    ok: false,
    outcome: error.outcome,
    ...(error.conflict_code !== undefined ? { conflict_code: error.conflict_code } : {}),
    ...(error.current_partition_rev !== undefined
      ? { current_partition_rev: error.current_partition_rev }
      : {}),
    ...(error.existing_id !== undefined ? { existing_id: error.existing_id } : {}),
    ...(error.expected_rev !== undefined ? { expected_rev: error.expected_rev } : {}),
    ...(error.current_rev !== undefined ? { current_rev: error.current_rev } : {}),
    ...(error.current_pinned !== undefined ? { current_pinned: error.current_pinned } : {}),
    ...(error.affected_plans !== undefined ? { affected_plans: error.affected_plans } : {}),
    message: error.message,
  })
}

async function readJsonBody(
  req: IncomingMessage,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; message: string }> {
  return await new Promise((resolve) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let done = false

    const finish = (res: { ok: true; data: unknown } | { ok: false; status: number; message: string }) => {
      if (done) return
      done = true
      resolve(res)
    }

    req.on('data', (chunk: Buffer) => {
      if (done) return
      totalBytes += chunk.length
      if (totalBytes > MAX_BODY_BYTES) {
        finish({ ok: false, status: 413, message: 'Request body exceeds maximum size' })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })

    req.on('error', (err) => {
      finish({ ok: false, status: 400, message: `Request stream error: ${err.message}` })
    })

    req.on('end', () => {
      if (done) return
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw.length === 0) {
        finish({ ok: false, status: 400, message: 'Request body must be non-empty JSON' })
        return
      }
      try {
        finish({ ok: true, data: JSON.parse(raw) })
      } catch {
        finish({ ok: false, status: 400, message: 'Invalid JSON request body' })
      }
    })
  })
}

function injectCsrfMeta(html: string, token: string): string {
  const metaTag = `<meta name="lethemnesis-csrf" content="${token}">`
  if (html.includes('<!--CSRF_META-->')) {
    return html.replace('<!--CSRF_META-->', metaTag)
  }
  const headCloseIdx = html.toLowerCase().indexOf('</head>')
  if (headCloseIdx >= 0) {
    return `${html.slice(0, headCloseIdx)}  ${metaTag}\n${html.slice(headCloseIdx)}`
  }
  return `${metaTag}\n${html}`
}

function findLatestRecord(records: readonly RecordEntry[], id: string): RecordEntry | null {
  let latest: RecordEntry | null = null
  for (const rec of records) {
    if (rec.id !== id) continue
    if (latest === null || rec.rev > latest.rev) {
      latest = rec
    }
  }
  return latest
}

function findActiveConfirmedConclusion(
  records: readonly RecordEntry[],
  conclusionKey: string,
): RecordEntry | null {
  for (const rec of records) {
    if (rec.status === 'confirmed' && rec.conclusion_key === conclusionKey) {
      return rec
    }
  }
  return null
}

function proposalsConflictInPartition(a: ProposalEntry, b: ProposalEntry): boolean {
  if (a.id === b.id) return false
  if (a.target_record_id !== undefined && a.target_record_id === b.target_record_id) {
    return true
  }
  const aFormal =
    a.conclusion_key !== undefined &&
    isFormalCategoryWrite(a.space, a.change.kind, a.change.stage)
  const bFormal =
    b.conclusion_key !== undefined &&
    isFormalCategoryWrite(b.space, b.change.kind, b.change.stage)
  if (aFormal && bFormal && a.conclusion_key === b.conclusion_key) {
    return true
  }
  return false
}

function computePartitionPendingItems(
  partitionKey: PartitionKey,
  state: PartitionState,
): ReviewPendingItem[] {
  const partStr = serializePartitionKey(partitionKey)
  const pendingProps = state.proposals.filter((p) => p.status === 'pending')
  if (pendingProps.length === 0) return []

  // Build adjacency for mutually exclusive pending proposals within the partition.
  const peersById = new Map<string, string[]>()
  for (const p of pendingProps) {
    const peers: string[] = []
    for (const other of pendingProps) {
      if (proposalsConflictInPartition(p, other)) {
        peers.push(other.id)
      }
    }
    peers.sort()
    peersById.set(p.id, peers)
  }

  // Connected components so transitive conflicts share one conflict_group_key.
  const visited = new Set<string>()
  const groupKeyById = new Map<string, string | null>()

  for (const p of pendingProps) {
    if (visited.has(p.id)) continue
    const component: ProposalEntry[] = []
    const queue: ProposalEntry[] = [p]
    visited.add(p.id)
    while (queue.length > 0) {
      const cur = queue.shift()!
      component.push(cur)
      const peerIds = peersById.get(cur.id) ?? []
      for (const peerId of peerIds) {
        if (visited.has(peerId)) continue
        const found = pendingProps.find((cand) => cand.id === peerId)
        if (found) {
          visited.add(peerId)
          queue.push(found)
        }
      }
    }

    let canonicalKey: string | null = null
    const formalWithKey = component.find(
      (c) =>
        c.conclusion_key !== undefined &&
        isFormalCategoryWrite(c.space, c.change.kind, c.change.stage),
    )
    if (formalWithKey?.conclusion_key !== undefined) {
      canonicalKey = `${partStr}:conclusion:${formalWithKey.conclusion_key}`
    } else {
      const withTarget = component.find((c) => c.target_record_id !== undefined)
      if (withTarget?.target_record_id !== undefined) {
        canonicalKey = `${partStr}:record:${withTarget.target_record_id}`
      }
    }

    for (const member of component) {
      groupKeyById.set(member.id, canonicalKey)
    }
  }

  return pendingProps.map((proposal) => {
    const currentRecord =
      proposal.target_record_id !== undefined
        ? findLatestRecord(state.records, proposal.target_record_id)
        : null
    const currentConclusion =
      proposal.conclusion_key !== undefined
        ? findActiveConfirmedConclusion(state.records, proposal.conclusion_key)
        : null
    return {
      proposal,
      partition_key: partitionKey,
      partition_rev: state.partition_rev,
      current_record: currentRecord,
      current_conclusion: currentConclusion,
      conflict_group_key: groupKeyById.get(proposal.id) ?? null,
      mutually_exclusive_ids: peersById.get(proposal.id) ?? [],
    }
  })
}

function computePartitionConfirmedItems(
  partitionKey: PartitionKey,
  state: PartitionState,
): ReviewConfirmedRecordItem[] {
  const latestById = new Map<string, RecordEntry>()
  const revsById = new Map<string, number[]>()
  for (const r of state.records) {
    const prev = latestById.get(r.id)
    if (!prev || r.rev > prev.rev) {
      latestById.set(r.id, r)
    }
    const list = revsById.get(r.id)
    if (list) list.push(r.rev)
    else revsById.set(r.id, [r.rev])
  }

  const activeWorkingPlans = Array.from(latestById.values()).filter(
    (r) => r.kind === 'working_plan' && r.status === 'normal' && r.plan_closed !== true,
  )
  const pendingProposals = state.proposals.filter((p) => p.status === 'pending')
  const pinned = partitionKey.space === 'project' ? (state.pinned ?? null) : null

  const confirmed = state.records
    .filter((r) => r.status === 'confirmed')
    .slice()
    .sort((a, b) => {
      const aPinned = pinned !== null && pinned.id === a.id && pinned.rev === a.rev ? 1 : 0
      const bPinned = pinned !== null && pinned.id === b.id && pinned.rev === b.rev ? 1 : 0
      if (aPinned !== bPinned) return bPinned - aPinned
      const aTime = a.confirmed_at ?? a.updated_at
      const bTime = b.confirmed_at ?? b.updated_at
      if (aTime !== bTime) return aTime > bTime ? -1 : 1
      return a.id.localeCompare(b.id)
    })

  return confirmed.map((record) => {
    const isPinned = pinned !== null && pinned.id === record.id && pinned.rev === record.rev
    const canPin =
      partitionKey.space === 'project' &&
      record.kind !== 'preference' &&
      record.conclusion_category !== 'preference' &&
      record.kind !== 'working_plan'
    const lowerRevs = (revsById.get(record.id) ?? []).filter((rev) => rev < record.rev)
    const priorRev = lowerRevs.length > 0 ? Math.max(...lowerRevs) : null
    const affectedPlanCount = activeWorkingPlans.filter((wp) =>
      (wp.based_on ?? []).some((dep) => dep.id === record.id && dep.rev === record.rev),
    ).length
    const competingPendingCount = pendingProposals.filter(
      (p) =>
        p.target_record_id === record.id ||
        (record.conclusion_key !== undefined && p.conclusion_key === record.conclusion_key),
    ).length
    return {
      record,
      partition_key: partitionKey,
      partition_rev: state.partition_rev,
      is_pinned: isPinned,
      can_pin: canPin,
      prior_rev: priorRev,
      affected_plan_count: affectedPlanCount,
      competing_pending_count: competingPendingCount,
    }
  })
}

export async function createCoreHttpServer(
  options: CoreHttpServerOptions,
): Promise<CoreHttpServerHandle> {
  const host: '127.0.0.1' = options.host ?? '127.0.0.1'
  if (host !== '127.0.0.1') {
    throw new Error('Core HTTP server must bind exclusively to 127.0.0.1')
  }

  const store = createStore({
    ...options.storeOptions,
    dataDir: options.dataDir,
  })
  const providers: ResolvedProviders = await loadProviders(options.providers)
  const webDir = options.webDir ?? path.join(getRepoRoot(), 'web')
  const instanceId = options.instanceId ?? randomUUID()
  const apiToken = options.apiToken ?? randomBytes(32).toString('hex')
  const webCsrfToken = options.webCsrfToken ?? randomBytes(32).toString('hex')
  if (safeEqualStrings(apiToken, webCsrfToken)) {
    throw new Error('apiToken and webCsrfToken must be distinct secrets')
  }
  const localReviewer = assertValidPartitionId(
    (options.localReviewer ?? 'owner').trim(),
    'actor_id',
  )

  const nowFn = options.now ?? (() => new Date().toISOString())
  const requestedPort = options.port ?? 0

  let boundPort = 0
  let started = false
  let closed = false
  let registryGeneration = 1

  // One bounded cursor store per daemon when v0.1.5 read core provides `createReadCursors`.
  const readCursors: ReadCursorStore | undefined = providers.createReadCursors
    ? providers.createReadCursors()
    : undefined

  // In-memory impact preview table bound to reviewer + partition + target + intent + fingerprint.
  // Cleared automatically on server restart/close so stale previews require re-running /impact.
  const impactPreviews = new Map<string, StoredImpactPreview>()

  const storeImpactPreview = (entry: StoredImpactPreview): void => {
    if (impactPreviews.size >= MAX_IMPACT_PREVIEWS) {
      const oldestKey = impactPreviews.keys().next().value
      if (oldestKey !== undefined) impactPreviews.delete(oldestKey)
    }
    impactPreviews.set(entry.impact_id, entry)
  }

  const computeRegistryRevisionToken = (registry: ProjectRegistry): string => {
    const hash = createHash('sha256')
      .update(JSON.stringify(registry))
      .digest('hex')
      .slice(0, 16)
    return `${registryGeneration}:${hash}`
  }

  const getBaseUrl = (): string => `http://${host}:${boundPort}`

  const isAllowedHost = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false
    const lowered = hostHeader.trim().toLowerCase()
    return lowered === `127.0.0.1:${boundPort}` || lowered === `localhost:${boundPort}`
  }

  const verifyReviewPostSecurity = (
    req: IncomingMessage,
  ): { ok: true } | { ok: false; message: string } => {
    const hostHeader = getHeaderSingle(req, 'host')
    if (!isAllowedHost(hostHeader)) {
      return { ok: false, message: 'Forbidden Host header' }
    }
    const originHeader = getHeaderSingle(req, 'origin')
    if (
      !originHeader ||
      originHeader.trim().toLowerCase() !== `http://${hostHeader!.trim().toLowerCase()}`
    ) {
      return { ok: false, message: 'Missing or mismatched Origin header' }
    }
    const csrfHeader = getHeaderSingle(req, 'x-lethemnesis-token')
    if (!csrfHeader || !safeEqualStrings(csrfHeader, webCsrfToken)) {
      return { ok: false, message: 'Missing or invalid X-Lethemnesis-Token header' }
    }
    const contentType = getHeaderSingle(req, 'content-type')
    const mediaType = contentType?.split(';')[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') {
      return { ok: false, message: 'Content-Type must be application/json' }
    }
    return { ok: true }
  }

  const verifyMcpBearerAuth = (req: IncomingMessage): boolean => {
    const auth = getHeaderSingle(req, 'authorization')
    if (!auth) return false
    const prefix = 'Bearer '
    if (!auth.startsWith(prefix)) return false
    const provided = auth.slice(prefix.length)
    return provided.length > 0 && safeEqualStrings(provided, apiToken)
  }

  const withReadSnapshotContext = async <T>(
    binding: BindingContext,
    rawTarget: unknown,
    mode: 'brief' | 'search' | 'handoff' | 'get',
    fn: (ctx: SnapshotReadContext) => T,
  ): Promise<T | { readonly error: 'unbound' }> => {
    // Tool argument shapes have already passed Layer-2 validation. Enforce all
    // determinable binding/role/scope/registration guards BEFORE opening any
    // record partition snapshot, while retaining core-layer checks as defense in depth.
    const checked = validateTarget(rawTarget, binding)
    if (!checked.ok) {
      return { error: 'unbound' }
    }
    const { target } = checked
    const restricted = isWriteBlockedSession(binding)
    if (
      (restricted || mode === 'handoff') &&
      (target.space !== 'project' || binding.bound_project_id !== target.project_id)
    ) {
      return { error: 'unbound' }
    }

    const needGlobal =
      target.space === 'global' ||
      (target.space === 'personal' &&
        (mode !== 'brief' || (!restricted && binding.allow_global_fallback !== false))) ||
      (target.space === 'project' &&
        mode === 'brief' &&
        !restricted &&
        binding.allow_global_fallback !== false)

    const keys: PartitionKey[] = needGlobal ? [{ space: 'global' }] : []
    let targetProjectId: string | undefined
    let targetPersonalActorId: string | undefined

    if (target.space === 'project') {
      try {
        targetProjectId = assertValidPartitionId(target.project_id, 'project_id')
      } catch {
        return { error: 'unbound' }
      }
    }

    if (target.space === 'personal') {
      try {
        targetPersonalActorId = assertValidPartitionId(binding.actor_id, 'actor_id')
        keys.push({ space: 'personal', actor_id: targetPersonalActorId })
      } catch {
        targetPersonalActorId = undefined
      }
      // Preload authorized linked project partition for search/get so personal
      // linked_event_id verification and cursor revision checks stay snapshot-consistent.
      if (mode !== 'brief') {
        const rawLinkedPid = target.project_id ?? binding.bound_project_id
        if (
          typeof rawLinkedPid === 'string' &&
          (binding.bound_project_id === undefined || binding.bound_project_id === rawLinkedPid)
        ) {
          try {
            targetProjectId = assertValidPartitionId(rawLinkedPid, 'project_id')
          } catch {
            targetProjectId = undefined
          }
        }
      }
    }

    // Check project registration and open the read snapshot inside the same
    // reentrant store lock so an owner alias edit cannot detach the project
    // between authorization and the first partition read.
    const opened = await store.runExclusive(async () => {
      if (targetProjectId !== undefined) {
        const registry = await store.loadRegistry()
        if (isRegisteredProject(registry, targetProjectId)) {
          keys.push({ space: 'project', project_id: targetProjectId })
        } else if (target.space === 'project') {
          return undefined
        } else {
          targetProjectId = undefined
        }
      }
      const snap = await store.openReadSnapshot(keys, { readAt: nowFn() })
      return {
        snap,
        registryRevision: computeRegistryRevisionToken(snap.registry),
      }
    })
    if (opened === undefined) {
      return { error: 'unbound' }
    }
    const { snap, registryRevision } = opened
    try {
      const globalState = needGlobal
        ? snap.getPartition({ space: 'global' })!.state
        : createEmptyPartitionState({ space: 'global' })
      let projectRegistered: boolean | undefined
      let projectState: PartitionState | undefined

      if (targetProjectId !== undefined) {
        projectRegistered = isRegisteredProject(snap.registry, targetProjectId)
        if (projectRegistered) {
          projectState = snap.getPartition({
            space: 'project',
            project_id: targetProjectId,
          })?.state
        }
      }

      let personalState: PartitionState | undefined
      if (targetPersonalActorId !== undefined) {
        personalState = snap.getPartition({
          space: 'personal',
          actor_id: targetPersonalActorId,
        })?.state
      }

      const ctx: SnapshotReadContext = {
        binding,
        globalState,
        ...(projectState !== undefined ? { projectState } : {}),
        ...(personalState !== undefined ? { personalState } : {}),
        ...(projectRegistered !== undefined ? { projectRegistered } : {}),
        readAt: snap.readAt,
        registryRevision,
        ...(readCursors !== undefined ? { cursors: readCursors } : {}),
      }

      return fn(ctx)
    } finally {
      snap.release()
    }
  }

  const executeBatchGetFallback = (
    ctx: SnapshotReadContext,
    target: Target,
    refs: readonly RecordRef[],
  ): unknown => {
    const scopeCheck = validateTarget(target, ctx.binding, {
      projectRegistered: ctx.projectRegistered,
    })
    if (!scopeCheck.ok) {
      return 'error' in scopeCheck.result
        ? scopeCheck.result
        : { error: 'needs_input', message: scopeCheck.result.message }
    }
    const cleanRefs = refs.map((r) => ({ id: r.id.trim(), rev: r.rev }))
    type FallbackRow =
      | { readonly ref: RecordRef; readonly item: unknown }
      | { readonly ref: RecordRef; readonly error: 'unavailable' }
      | { readonly ref: RecordRef; readonly deferred: true }

    const resolvedRows: FallbackRow[] = cleanRefs.map((ref) => {
      const single = providers.read.get(ctx, target, ref.id, ref.rev)
      if ('item' in single) {
        return { ref, item: single.item }
      }
      if ('error' in single && single.error === 'unbound') {
        return { ref, error: 'unavailable' }
      }
      return { ref, error: 'unavailable' }
    })

    // First verify target isn't unbound (e.g. unregistered project)
    const firstCheck = providers.read.get(ctx, target, cleanRefs[0]!.id, cleanRefs[0]!.rev)
    if ('error' in firstCheck && firstCheck.error === 'unbound') {
      return firstCheck
    }

    const pack = (
      items: readonly FallbackRow[],
      remainingRefs: readonly RecordRef[],
      singleOnlyRefs: readonly RecordRef[],
    ) => ({
      truncated: remainingRefs.length > 0,
      stop_reason: remainingRefs.length > 0 ? ('byte_limit' as const) : ('exhausted' as const),
      remaining_refs: remainingRefs,
      single_only_refs: singleOnlyRefs,
      items,
    })

    const placeholders: FallbackRow[] = cleanRefs.map((ref) => ({ ref, deferred: true }))
    if (!fitsBatchGetBudget(pack(placeholders, cleanRefs, []))) {
      return {
        error: 'item_too_large',
        message: 'Batch placeholder exceeds response budget; request single items instead',
      }
    }

    const currentItems: FallbackRow[] = [...placeholders]
    const remainingRefs: RecordRef[] = []
    const singleOnlyRefs: RecordRef[] = []
    let stopped = false

    for (let i = 0; i < cleanRefs.length; i++) {
      const ref = cleanRefs[i]!
      if (stopped) {
        remainingRefs.push(ref)
        continue
      }
      const candidate = resolvedRows[i]!
      const nextItems = [...currentItems]
      nextItems[i] = candidate
      const tailRefs = cleanRefs.slice(i + 1)
      if (fitsBatchGetBudget(pack(nextItems, tailRefs, singleOnlyRefs))) {
        currentItems[i] = candidate
      } else {
        stopped = true
        remainingRefs.push(ref)
        const soloPlaceholders = placeholders.map((p, idx) => (idx === i ? candidate : p))
        if (!fitsBatchGetBudget(pack(soloPlaceholders, cleanRefs.filter((_, idx) => idx !== i), [ref]))) {
          singleOnlyRefs.push(ref)
        }
      }
    }

    return pack(currentItems, remainingRefs, singleOnlyRefs)
  }

  const computeReviewState = async (): Promise<ReviewStateSnapshot> => {
    const existingPartitions = await store.listPartitions()
    const preRegistry = await store.loadRegistry()

    const keyMap = new Map<string, PartitionKey>()
    const addKey = (k: PartitionKey) => {
      keyMap.set(serializePartitionKey(k), k)
    }
    addKey({ space: 'global' })
    for (const k of existingPartitions) addKey(k)
    for (const pid of Object.keys(preRegistry.projects)) {
      addKey({ space: 'project', project_id: pid })
    }
    const allKeys = Array.from(keyMap.values())

    const snap = await store.openReadSnapshot(allKeys, { readAt: nowFn() })
    try {
      const pending: ReviewPendingItem[] = []
      const history: ReviewHistoryItem[] = []
      const confirmedRecords: ReviewConfirmedRecordItem[] = []
      const partitionRevs: Record<string, number> = {}
      const pinnedByPartition: Record<string, RecordRef | null> = {}
      const pinHistoryByPartition: Record<string, readonly PinAuditEvent[]> = {}
      const personalActors: string[] = []

      for (const partKey of existingPartitions) {
        if (partKey.space === 'personal') {
          personalActors.push(partKey.actor_id)
        }
      }

      for (const partKey of allKeys) {
        const pkStr = serializePartitionKey(partKey)
        const view = snap.getPartition(partKey)
        if (!view) continue
        const state = view.state
        partitionRevs[pkStr] = state.partition_rev
        if (partKey.space === 'project') {
          pinnedByPartition[pkStr] =
            state.pinned !== undefined && state.pinned !== null
              ? { id: state.pinned.id, rev: state.pinned.rev }
              : null
          pinHistoryByPartition[pkStr] = state.pin_history ?? []
        }

        pending.push(...computePartitionPendingItems(partKey, state))
        confirmedRecords.push(...computePartitionConfirmedItems(partKey, state))

        const reopenedMap = new Map<string, string>()
        for (const p of state.proposals) {
          if (p.reopened_from !== undefined) {
            reopenedMap.set(p.reopened_from.proposal_id, p.id)
          }
        }

        for (const prop of state.proposals) {
          if (prop.status !== 'pending') {
            const reopenedAsId = reopenedMap.get(prop.id) ?? null
            const targetLatest =
              prop.target_record_id !== undefined
                ? findLatestRecord(state.records, prop.target_record_id)
                : null
            history.push({
              proposal: prop,
              partition_key: partKey,
              partition_rev: state.partition_rev,
              reopenable: prop.status === 'rejected' && reopenedAsId === null,
              reopened_as_id: reopenedAsId,
              expected_target_rev: targetLatest ? targetLatest.rev : null,
            })
          }
        }
      }

      history.sort((a, b) => {
        const aTime = a.proposal.reviewed_at ?? a.proposal.updated_at
        const bTime = b.proposal.reviewed_at ?? b.proposal.updated_at
        if (aTime === bTime) return b.proposal.id.localeCompare(a.proposal.id)
        return aTime > bTime ? -1 : 1
      })

      personalActors.sort()
      const projects = Object.values(snap.registry.projects).sort((a, b) =>
        a.project_id.localeCompare(b.project_id),
      )

      return {
        schema_version: SCHEMA_VERSION,
        projects,
        pending,
        history,
        confirmed_records: confirmedRecords,
        partition_revs: partitionRevs,
        pinned_by_partition: pinnedByPartition,
        pin_history_by_partition: pinHistoryByPartition,
        personal_actors: personalActors,
        stats: {
          pending_count: pending.length,
          history_count: history.length,
          confirmed_count: confirmedRecords.length,
        },
      }
    } finally {
      snap.release()
    }
  }

  const computeBriefPreview = async (
    partitionKey: PartitionKey,
    updatedState: PartitionState,
  ): Promise<BriefResult | undefined> => {
    const snap = await store.openReadSnapshot([{ space: 'global' }], { readAt: nowFn() })
    try {
      const globalState =
        partitionKey.space === 'global'
          ? updatedState
          : snap.getPartition({ space: 'global' })!.state
      const binding: BindingContext = {
        actor_id: partitionKey.space === 'personal' ? partitionKey.actor_id : 'owner-review',
        host: 'web-review',
        instance: instanceId,
        producer: 'agent_direct',
        ...(partitionKey.space === 'project'
          ? { bound_project_id: partitionKey.project_id }
          : {}),
      }
      const target: Target =
        partitionKey.space === 'global'
          ? { space: 'global' }
          : partitionKey.space === 'project'
            ? { space: 'project', project_id: partitionKey.project_id }
            : { space: 'personal' }

      const ctx: SnapshotReadContext = {
        binding,
        globalState,
        ...(partitionKey.space === 'project'
          ? { projectState: updatedState, projectRegistered: true }
          : {}),
        ...(partitionKey.space === 'personal' ? { personalState: updatedState } : {}),
        readAt: snap.readAt,
        registryRevision: computeRegistryRevisionToken(snap.registry),
      }

      const res = providers.brief.brief(ctx, target)
      if ('lines' in res) {
        return res
      }
      return undefined
    } finally {
      snap.release()
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : String(err)
        sendJson(res, 500, { ok: false, error: 'storage_error', saved: false, message })
      } else {
        res.end()
      }
    })
  })

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const rawUrl = req.url ?? '/'
    const parsedUrl = new URL(rawUrl, `http://${host}:${boundPort || 80}`)
    const pathname = parsedUrl.pathname

    // Validate Host on EVERY route (prevents DNS rebinding).
    const hostHeader = getHeaderSingle(req, 'host')
    if (!isAllowedHost(hostHeader)) {
      sendJson(res, 403, { ok: false, error: 'forbidden', message: 'Forbidden Host header' })
      return
    }

    // --- Strictly read-only GET/HEAD routes ---
    if (
      pathname === '/health' ||
      pathname === '/' ||
      pathname === '/review.js' ||
      pathname === '/style.css' ||
      pathname === '/api/review/state'
    ) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: `Method ${method} is not allowed on ${pathname}`,
        })
        return
      }
      const headOnly = method === 'HEAD'

      if (pathname === '/health') {
        sendJson(
          res,
          200,
          {
            ok: true,
            instance_id: instanceId,
            pid: process.pid,
            schema_version: SCHEMA_VERSION,
            data_dir: store.dataDir,
            provisional_providers: providers.provisional,
          },
          headOnly,
        )
        return
      }

      if (pathname === '/') {
        let html: string
        try {
          html = await readFile(path.join(webDir, 'index.html'), 'utf8')
        } catch (err) {
          if (getErrorCode(err) === 'ENOENT') {
            html = FALLBACK_REVIEW_HTML
          } else {
            throw err
          }
        }
        const injected = injectCsrfMeta(html, webCsrfToken)
        sendText(
          res,
          200,
          'text/html; charset=utf-8',
          injected,
          { 'Content-Security-Policy': CSP_HEADER },
          headOnly,
        )
        return
      }

      if (pathname === '/review.js') {
        try {
          const js = await readFile(path.join(webDir, 'review.js'), 'utf8')
          sendText(res, 200, 'text/javascript; charset=utf-8', js, {}, headOnly)
        } catch (err) {
          if (getErrorCode(err) === 'ENOENT') {
            sendJson(res, 404, { ok: false, error: 'not_found', message: 'review.js not found' }, headOnly)
          } else {
            throw err
          }
        }
        return
      }

      if (pathname === '/style.css') {
        try {
          const css = await readFile(path.join(webDir, 'style.css'), 'utf8')
          sendText(res, 200, 'text/css; charset=utf-8', css, {}, headOnly)
        } catch (err) {
          if (getErrorCode(err) === 'ENOENT') {
            sendJson(res, 404, { ok: false, error: 'not_found', message: 'style.css not found' }, headOnly)
          } else {
            throw err
          }
        }
        return
      }

      if (pathname === '/api/review/state') {
        const snapshot = await computeReviewState()
        sendJson(res, 200, snapshot, headOnly)
        return
      }
    }

    // --- Internal MCP & Shutdown API (Bearer apiToken ONLY) ---
    if (pathname.startsWith('/api/v1/mcp/') || pathname === '/api/v1/internal/shutdown') {
      if (method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: `Method ${method} is not allowed on ${pathname}`,
        })
        return
      }
      if (!verifyMcpBearerAuth(req)) {
        sendJson(res, 401, {
          ok: false,
          error: 'unauthorized',
          message: 'Missing or invalid Bearer API token',
        })
        return
      }

      if (pathname === '/api/v1/internal/shutdown') {
        res.on('finish', () => {
          void Promise.resolve(options.onShutdown?.())
            .catch(() => {})
            .finally(() => {
              void closeServer()
            })
        })
        sendJson(res, 200, { ok: true, instance_id: instanceId })
        return
      }

      const parsedBody = await readJsonBody(req)
      if (!parsedBody.ok) {
        sendJson(res, parsedBody.status, {
          ok: false,
          error: 'invalid_request',
          message: parsedBody.message,
        })
        return
      }
      if (!isPlainObject(parsedBody.data)) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'JSON body must be an object',
        })
        return
      }
      const body = parsedBody.data

      if (pathname === '/api/v1/mcp/brief') {
        const bindingCheck = validateBinding(body['binding'])
        if (!bindingCheck.ok) {
          sendJson(res, 200, { error: 'needs_input', message: bindingCheck.result.message })
          return
        }
        const shape = validateMcpToolArgs('brief', extractMcpToolArgs(body))
        if (!shape.ok) {
          sendJson(res, 200, shape.response)
          return
        }
        const binding = sanitizeServerBinding(bindingCheck.binding)
        const result = await withReadSnapshotContext(binding, body['target'], 'brief', (ctx) =>
          providers.brief.brief(ctx, body['target'] as Target),
        )
        sendJson(res, 200, result)
        return
      }

      if (pathname === '/api/v1/mcp/search') {
        const bindingCheck = validateBinding(body['binding'])
        if (!bindingCheck.ok) {
          sendJson(res, 200, { error: 'needs_input', message: bindingCheck.result.message })
          return
        }
        const shape = validateMcpToolArgs('search', extractMcpToolArgs(body))
        if (!shape.ok) {
          sendJson(res, 200, shape.response)
          return
        }
        const binding = sanitizeServerBinding(bindingCheck.binding)
        const mode =
          isPlainObject(body['query']) && body['query']['mode'] === 'handoff'
            ? 'handoff'
            : 'search'
        const result = await withReadSnapshotContext(binding, body['target'], mode, (ctx) =>
          providers.read.search(ctx, body['target'] as Target, body['query'] as SearchQuery),
        )
        sendJson(res, 200, result)
        return
      }

      if (pathname === '/api/v1/mcp/get') {
        const bindingCheck = validateBinding(body['binding'])
        if (!bindingCheck.ok) {
          sendJson(res, 200, { error: 'needs_input', message: bindingCheck.result.message })
          return
        }
        const shape = validateMcpToolArgs('get', extractMcpToolArgs(body))
        if (!shape.ok) {
          sendJson(res, 200, shape.response)
          return
        }
        const binding = sanitizeServerBinding(bindingCheck.binding)
        const result = await withReadSnapshotContext(binding, body['target'], 'get', (ctx) => {
          const target = body['target'] as Target
          if (body['refs'] !== undefined) {
            const refs = body['refs'] as readonly RecordRef[]
            if (providers.createReadCursors !== undefined) {
              return (
                providers.read.get as unknown as (
                  c: SnapshotReadContext,
                  t: Target,
                  batch: { readonly refs: readonly RecordRef[] },
                ) => unknown
              )(ctx, target, { refs })
            }
            return executeBatchGetFallback(ctx, target, refs)
          }
          const rawId = body['id']
          const rawRev = body['rev']
          return providers.read.get(
            ctx,
            target,
            typeof rawId === 'string' ? rawId : '',
            typeof rawRev === 'number' ? rawRev : undefined,
          )
        })
        sendJson(res, 200, result)
        return
      }

      if (pathname === '/api/v1/mcp/propose') {
        const bindingCheck = validateBinding(body['binding'])
        if (!bindingCheck.ok) {
          sendJson(res, 200, bindingCheck.result)
          return
        }
        const shape = validateMcpToolArgs('propose', extractMcpToolArgs(body))
        if (!shape.ok) {
          sendJson(res, 200, shape.response)
          return
        }
        const binding = sanitizeServerBinding(bindingCheck.binding)
        const rawTarget = body['target'] as Target

        // Enforce all determinable scope, role, write-authority, and project
        // registration checks BEFORE opening any partition transaction or
        // preloading personal excerpt sources. Transaction-internal re-checks
        // remain intact as defense in depth against concurrent registry changes.
        const preTarget = validateTarget(rawTarget, binding)
        if (!preTarget.ok) {
          sendJson(res, 200, preTarget.result)
          return
        }
        if (isWriteBlockedSession(binding)) {
          sendJson(res, 200, {
            error: 'unavailable',
            message: 'Background, worker, and subagent sessions are not permitted to propose writes',
          })
          return
        }
        if (isPlainObject(body['change']) && body['change']['kind'] === 'working_plan') {
          if (
            preTarget.target.space !== 'project' ||
            binding.bound_project_id !== preTarget.target.project_id
          ) {
            sendJson(res, 200, {
              error: 'unbound',
              message: 'working_plan writes require an explicitly bound project workspace',
            })
            return
          }
          if (!isVerifiedMainSession(binding)) {
            sendJson(res, 200, {
              error: 'unavailable',
              message: 'working_plan writes require a verified main session',
            })
            return
          }
        }

        let partitionKey: PartitionKey
        if (preTarget.target.space === 'global') {
          partitionKey = { space: 'global' }
        } else if (preTarget.target.space === 'project') {
          try {
            partitionKey = {
              space: 'project',
              project_id: assertValidPartitionId(preTarget.target.project_id, 'project_id'),
            }
          } catch {
            sendJson(res, 200, {
              error: 'unbound',
              message: 'Target project_id is invalid or unregistered',
            })
            return
          }
        } else {
          try {
            partitionKey = {
              space: 'personal',
              actor_id: assertValidPartitionId(binding.actor_id, 'actor_id'),
            }
          } catch (err) {
            sendJson(res, 200, {
              status: 'needs_input',
              reasons: [],
              message: err instanceof Error ? err.message : String(err),
            })
            return
          }
        }

        const needsPersonalPreload =
          rawTarget.space !== 'personal' &&
          isPlainObject(body['change']) &&
          body['change']['excerpt_of'] !== undefined

        const preloadPersonalActorId = needsPersonalPreload
          ? (() => {
              try {
                return assertValidPartitionId(binding.actor_id, 'actor_id')
              } catch {
                return undefined
              }
            })()
          : undefined

        const commitProposal = () =>
          store.transactPartition(
            partitionKey,
            (view, aux) => {
              const projectRegistered =
                partitionKey.space === 'project'
                  ? aux.isProjectRegistered(partitionKey.project_id) &&
                    isRegisteredProject(aux.registry, partitionKey.project_id)
                  : undefined

              const targetCheck = validateTarget(rawTarget, binding, { projectRegistered })
              if (!targetCheck.ok) {
                return { commit: false, value: targetCheck.result }
              }

              let lookupPersonalRecord: PersonalRecordLookup | undefined
              if (needsPersonalPreload && preloadPersonalActorId !== undefined) {
                const personalView = aux.getPersonalView(preloadPersonalActorId)
                if (personalView) {
                  lookupPersonalRecord = (ref, actorId) => {
                    if (actorId !== binding.actor_id) return undefined
                    const found = personalView.getRecord(ref.id, ref.rev)
                    return found ? { record: found } : undefined
                  }
                }
              }

              const transition = reducePropose(
                view.state,
                binding,
                targetCheck.target,
                body['change'] as ChangeInput,
                typeof body['operation_id'] === 'string' ? body['operation_id'] : '',
                {
                  now: nowFn(),
                  reviewBaseUrl: getBaseUrl(),
                  ...(lookupPersonalRecord !== undefined ? { lookupPersonalRecord } : {}),
                  ...(projectRegistered !== undefined ? { projectRegistered } : {}),
                },
              )

              return transition.mutated
                ? {
                    commit: true,
                    mutation: { replaceState: transition.state },
                    value: transition.result,
                  }
                : { commit: false, value: transition.result }
            },
            preloadPersonalActorId !== undefined ? { preloadPersonalActorId } : undefined,
          )

        // The daemon's JsonStore lock is reentrant. Project alias edits,
        // registration validation, and the partition transaction must run in
        // the same critical section so a detached project never reads or mutates.
        const proposeResult =
          partitionKey.space === 'project'
            ? await store.runExclusive(async () => {
                const registry = await store.loadRegistry()
                if (!isRegisteredProject(registry, partitionKey.project_id)) {
                  return {
                    error: 'unbound',
                    message: 'Target project is not registered',
                  } as const
                }
                return await commitProposal()
              })
            : await commitProposal()

        sendJson(res, 200, proposeResult)
        return
      }
    }

    // --- Web Review & Management POST routes (Host + Origin + webCsrfToken + JSON) ---
    if (
      pathname === '/api/review/decide' ||
      pathname === '/api/review/batch' ||
      pathname === '/api/review/impact' ||
      pathname === '/api/review/reopen' ||
      pathname === '/api/review/correct' ||
      pathname === '/api/review/withdraw' ||
      pathname === '/api/review/pin' ||
      pathname === '/api/review/export' ||
      pathname === '/api/review/restore' ||
      pathname === '/api/review/projects'
    ) {
      if (method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: `Method ${method} is not allowed on ${pathname}`,
        })
        return
      }

      const sec = verifyReviewPostSecurity(req)
      if (!sec.ok) {
        sendJson(res, 403, { ok: false, error: 'forbidden', message: sec.message })
        return
      }

      const parsedBody = await readJsonBody(req)
      if (!parsedBody.ok) {
        sendJson(res, parsedBody.status, {
          ok: false,
          error: 'invalid_request',
          message: parsedBody.message,
        })
        return
      }
      if (!isPlainObject(parsedBody.data)) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'Request body must be a JSON object',
        })
        return
      }
      const body = parsedBody.data

      // --- 1. POST /api/review/impact (D2 §5.2 read-only impact preview) ---
      if (pathname === '/api/review/impact') {
        if (
          !hasExactOwnKeys(body, ['partition_key', 'expected_partition_rev', 'id', 'rev', 'intent'])
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message:
              'Impact requires exact fields: partition_key, expected_partition_rev, id, rev, intent',
          })
          return
        }
        const parsedKey = parsePartitionKey(body['partition_key'], { strict: true })
        if (!parsedKey.ok) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedKey.message })
          return
        }
        const expectedPartitionRev = body['expected_partition_rev']
        const targetId = body['id']
        const targetRev = body['rev']
        const intent = body['intent']
        if (
          !isPositiveSafeInt(expectedPartitionRev) ||
          !isNonEmptyString(targetId) ||
          !isPositiveSafeInt(targetRev) ||
          (intent !== 'correct' && intent !== 'withdraw')
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid expected_partition_rev, id, rev, or intent ("correct" | "withdraw")',
          })
          return
        }

        const snap = await store.openReadSnapshot([parsedKey.key], { readAt: nowFn() })
        let impactRes: ReturnType<typeof computeOwnerImpact>
        try {
          const view = snap.getPartition(parsedKey.key)!
          impactRes = computeOwnerImpact(view.state, {
            reviewer: localReviewer,
            expected_partition_rev: expectedPartitionRev,
            id: targetId.trim(),
            rev: targetRev,
            intent,
          })
        } finally {
          snap.release()
        }

        if (!impactRes.ok) {
          sendGovernanceError(res, impactRes)
          return
        }

        const impactId = `imp_${randomBytes(16).toString('hex')}`
        storeImpactPreview({
          impact_id: impactId,
          reviewer: localReviewer,
          partitionIdKey: serializePartitionKey(parsedKey.key),
          id: impactRes.preview.target.id,
          rev: impactRes.preview.target.rev,
          intent,
          impact_fingerprint: impactRes.preview.impact_fingerprint,
          partition_rev: impactRes.preview.partition_rev,
        })

        sendJson(res, 200, {
          ok: true,
          impact_id: impactId,
          partition_rev: impactRes.preview.partition_rev,
          intent: impactRes.preview.intent,
          target: impactRes.preview.target,
          affected_plans: impactRes.preview.affected_plans,
          competing_pending_proposals: impactRes.preview.competing_pending_proposals,
          pin_will_clear: impactRes.preview.pin_will_clear,
          prior_rev_will_not_reactivate: impactRes.preview.prior_rev_will_not_reactivate,
          prior_rev: impactRes.preview.prior_rev,
        })
        return
      }

      // --- 2. POST /api/review/reopen (D2 §5.2 reopen rejected proposal) ---
      if (pathname === '/api/review/reopen') {
        if (
          !hasExactOwnKeys(body, [
            'partition_key',
            'expected_partition_rev',
            'owner_operation_id',
            'proposal_id',
            'expected_candidate_rev',
            'expected_target_rev',
            'reason',
          ])
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message:
              'Reopen requires exact fields: partition_key, expected_partition_rev, owner_operation_id, proposal_id, expected_candidate_rev, expected_target_rev, reason',
          })
          return
        }
        const parsedKey = parsePartitionKey(body['partition_key'], { strict: true })
        if (!parsedKey.ok) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedKey.message })
          return
        }
        const expectedPartitionRev = body['expected_partition_rev']
        const ownerOperationId = body['owner_operation_id']
        const proposalId = body['proposal_id']
        const expectedCandidateRev = body['expected_candidate_rev']
        const rawExpectedTargetRev = body['expected_target_rev']
        const reason = body['reason']
        const validTargetRev =
          rawExpectedTargetRev === null || isPositiveSafeInt(rawExpectedTargetRev)
        if (
          !isPositiveSafeInt(expectedPartitionRev) ||
          !isNonEmptyString(ownerOperationId) ||
          !isNonEmptyString(proposalId) ||
          !isPositiveSafeInt(expectedCandidateRev) ||
          !validTargetRev ||
          !isNonEmptyString(reason)
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid reopen request field types or empty strings',
          })
          return
        }

        const response = await store.transactPartition(parsedKey.key, (view) => {
          const tr = applyOwnerReopen(
            view.state,
            {
              reviewer: localReviewer,
              owner_operation_id: ownerOperationId.trim(),
              expected_partition_rev: expectedPartitionRev,
              proposal_id: proposalId.trim(),
              expected_candidate_rev: expectedCandidateRev,
              expected_target_rev: rawExpectedTargetRev as number | null,
              reason: reason.trim(),
            },
            nowFn(),
          )
          return tr.mutated
            ? { commit: true, mutation: { replaceState: tr.state }, value: tr.response }
            : { commit: false, value: tr.response }
        })

        if (!response.ok) {
          sendGovernanceError(res, response)
          return
        }
        sendJson(res, 200, response)
        return
      }

      // --- 3. POST /api/review/correct (D2 §5.2 owner controlled correction) ---
      if (pathname === '/api/review/correct') {
        if (
          !hasExactOwnKeys(body, [
            'partition_key',
            'expected_partition_rev',
            'owner_operation_id',
            'id',
            'expected_target_rev',
            'impact_id',
            'reason',
            'patch',
          ])
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message:
              'Correct requires exact fields: partition_key, expected_partition_rev, owner_operation_id, id, expected_target_rev, impact_id, reason, patch',
          })
          return
        }
        const parsedKey = parsePartitionKey(body['partition_key'], { strict: true })
        if (!parsedKey.ok) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedKey.message })
          return
        }
        const expectedPartitionRev = body['expected_partition_rev']
        const ownerOperationId = body['owner_operation_id']
        const targetId = body['id']
        const expectedTargetRev = body['expected_target_rev']
        const impactId = body['impact_id']
        const reason = body['reason']
        const patchRaw = body['patch']

        if (
          !isPositiveSafeInt(expectedPartitionRev) ||
          !isNonEmptyString(ownerOperationId) ||
          !isNonEmptyString(targetId) ||
          !isPositiveSafeInt(expectedTargetRev) ||
          !isNonEmptyString(impactId) ||
          !isNonEmptyString(reason) ||
          !isPlainObject(patchRaw) ||
          !hasExactOwnKeys(patchRaw, ['text', 'basis', 'root_source_ids']) ||
          !isNonEmptyString(patchRaw['text']) ||
          !isNonEmptyString(patchRaw['basis']) ||
          !Array.isArray(patchRaw['root_source_ids']) ||
          patchRaw['root_source_ids'].length === 0 ||
          !patchRaw['root_source_ids'].every((r) => isNonEmptyString(r))
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid correct request or patch shape',
          })
          return
        }
        const patchRoots = (patchRaw['root_source_ids'] as string[]).map((r) => r.trim())
        if (new Set(patchRoots).size !== patchRoots.length) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'patch.root_source_ids must contain unique strings',
          })
          return
        }

        const partitionIdKey = serializePartitionKey(parsedKey.key)
        const trimmedTargetId = targetId.trim()
        const storedImpact = impactPreviews.get(impactId.trim())
        const impactValid =
          storedImpact !== undefined &&
          storedImpact.reviewer === localReviewer &&
          storedImpact.partitionIdKey === partitionIdKey &&
          storedImpact.id === trimmedTargetId &&
          storedImpact.rev === expectedTargetRev &&
          storedImpact.intent === 'correct'

        const response = await store.transactPartition<OwnerGovernanceResult>(
          parsedKey.key,
          (view) => {
            if (!impactValid) {
              const liveImpact = computeOwnerImpact(view.state, {
                reviewer: localReviewer,
                expected_partition_rev: view.partition_rev,
                id: trimmedTargetId,
                rev: expectedTargetRev,
                intent: 'correct',
              })
              return {
                commit: false,
                value: {
                  ok: false,
                  outcome: 'conflict',
                  conflict_code: 'stale_impact_preview',
                  current_partition_rev: view.partition_rev,
                  ...(liveImpact.ok ? { affected_plans: liveImpact.preview.affected_plans } : {}),
                  message:
                    'Impact preview is missing, expired, or does not match target/intent; run /api/review/impact again',
                },
              }
            }
            const tr = applyOwnerCorrect(
              view.state,
              {
                reviewer: localReviewer,
                owner_operation_id: ownerOperationId.trim(),
                expected_partition_rev: expectedPartitionRev,
                id: trimmedTargetId,
                expected_target_rev: expectedTargetRev,
                expected_impact_fingerprint: storedImpact.impact_fingerprint,
                reason: reason.trim(),
                patch: {
                  text: (patchRaw['text'] as string).trim(),
                  basis: (patchRaw['basis'] as string).trim(),
                  root_source_ids: patchRoots,
                },
              },
              nowFn(),
            )
            return tr.mutated
              ? { commit: true, mutation: { replaceState: tr.state }, value: tr.response }
              : { commit: false, value: tr.response }
          },
        )

        if (!response.ok) {
          sendGovernanceError(res, response)
          return
        }
        sendJson(res, 200, response)
        return
      }

      // --- 4. POST /api/review/withdraw (D2 §5.2 Scheme A atomic owner withdrawal) ---
      if (pathname === '/api/review/withdraw') {
        if (
          !hasExactOwnKeys(body, [
            'partition_key',
            'expected_partition_rev',
            'owner_operation_id',
            'id',
            'expected_target_rev',
            'impact_id',
            'reason',
          ])
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message:
              'Withdraw requires exact fields: partition_key, expected_partition_rev, owner_operation_id, id, expected_target_rev, impact_id, reason',
          })
          return
        }
        const parsedKey = parsePartitionKey(body['partition_key'], { strict: true })
        if (!parsedKey.ok) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedKey.message })
          return
        }
        const expectedPartitionRev = body['expected_partition_rev']
        const ownerOperationId = body['owner_operation_id']
        const targetId = body['id']
        const expectedTargetRev = body['expected_target_rev']
        const impactId = body['impact_id']
        const reason = body['reason']
        if (
          !isPositiveSafeInt(expectedPartitionRev) ||
          !isNonEmptyString(ownerOperationId) ||
          !isNonEmptyString(targetId) ||
          !isPositiveSafeInt(expectedTargetRev) ||
          !isNonEmptyString(impactId) ||
          !isNonEmptyString(reason)
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'Invalid withdraw request field types or empty strings',
          })
          return
        }

        const partitionIdKey = serializePartitionKey(parsedKey.key)
        const trimmedTargetId = targetId.trim()
        const storedImpact = impactPreviews.get(impactId.trim())
        const impactValid =
          storedImpact !== undefined &&
          storedImpact.reviewer === localReviewer &&
          storedImpact.partitionIdKey === partitionIdKey &&
          storedImpact.id === trimmedTargetId &&
          storedImpact.rev === expectedTargetRev &&
          storedImpact.intent === 'withdraw'

        const txOut = await store.transactPartition<{
          readonly response: OwnerGovernanceResult
          readonly nextState?: PartitionState
        }>(parsedKey.key, (view) => {
          if (!impactValid) {
            const liveImpact = computeOwnerImpact(view.state, {
              reviewer: localReviewer,
              expected_partition_rev: view.partition_rev,
              id: trimmedTargetId,
              rev: expectedTargetRev,
              intent: 'withdraw',
            })
            return {
              commit: false,
              value: {
                response: {
                  ok: false,
                  outcome: 'conflict',
                  conflict_code: 'stale_impact_preview',
                  current_partition_rev: view.partition_rev,
                  ...(liveImpact.ok ? { affected_plans: liveImpact.preview.affected_plans } : {}),
                  message:
                    'Impact preview is missing, expired, or does not match target/intent; run /api/review/impact again',
                },
              },
            }
          }
          const tr = applyOwnerWithdraw(
            view.state,
            {
              reviewer: localReviewer,
              owner_operation_id: ownerOperationId.trim(),
              expected_partition_rev: expectedPartitionRev,
              id: trimmedTargetId,
              expected_target_rev: expectedTargetRev,
              expected_impact_fingerprint: storedImpact.impact_fingerprint,
              reason: reason.trim(),
            },
            nowFn(),
          )
          return tr.mutated
            ? {
                commit: true,
                mutation: { replaceState: tr.state },
                value: { response: tr.response, nextState: tr.state },
              }
            : { commit: false, value: { response: tr.response, nextState: tr.state } }
        })

        if (!txOut.response.ok) {
          sendGovernanceError(res, txOut.response)
          return
        }
        const briefPreview = txOut.nextState
          ? await computeBriefPreview(parsedKey.key, txOut.nextState)
          : undefined
        sendJson(res, 200, {
          ...txOut.response,
          ...(briefPreview !== undefined ? { brief_preview: briefPreview } : {}),
        })
        return
      }

      // --- 5. POST /api/review/pin (D2 §5.1, §5.2, L01 project pin/unpin) ---
      if (pathname === '/api/review/pin') {
        const action = body['action']
        if (action !== 'pin' && action !== 'unpin') {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'pin route requires action="pin" or action="unpin"',
          })
          return
        }
        const expectedKeys =
          action === 'pin'
            ? [
                'partition_key',
                'expected_partition_rev',
                'owner_operation_id',
                'expected_pinned',
                'action',
                'id',
                'rev',
              ]
            : [
                'partition_key',
                'expected_partition_rev',
                'owner_operation_id',
                'expected_pinned',
                'action',
              ]
        if (!hasExactOwnKeys(body, expectedKeys)) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: `Invalid fields for action="${action}"; expected ${expectedKeys.join(', ')}`,
          })
          return
        }

        const parsedKey = parsePartitionKey(body['partition_key'], {
          strict: true,
          projectOnly: true,
        })
        if (!parsedKey.ok) {
          sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedKey.message })
          return
        }
        const expectedPartitionRev = body['expected_partition_rev']
        const ownerOperationId = body['owner_operation_id']
        if (!isPositiveSafeInt(expectedPartitionRev) || !isNonEmptyString(ownerOperationId)) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'expected_partition_rev (>=1) and non-empty owner_operation_id are required',
          })
          return
        }

        const rawExpectedPinned = body['expected_pinned']
        let expectedPinned: RecordRef | null
        if (rawExpectedPinned === null) {
          if (action === 'unpin') {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: 'unpin requires explicit expected_pinned { id, rev } (cannot be null)',
            })
            return
          }
          expectedPinned = null
        } else {
          const parsedPinned = parseStrictRecordRef(rawExpectedPinned, 'expected_pinned')
          if (!parsedPinned.ok) {
            sendJson(res, 400, { ok: false, error: 'invalid_request', message: parsedPinned.message })
            return
          }
          expectedPinned = parsedPinned.ref
        }

        let pinInput: OwnerPinInput
        if (action === 'pin') {
          if (!isNonEmptyString(body['id']) || !isPositiveSafeInt(body['rev'])) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: 'pin requires non-empty id and positive integer rev',
            })
            return
          }
          pinInput = {
            reviewer: localReviewer,
            owner_operation_id: ownerOperationId.trim(),
            expected_partition_rev: expectedPartitionRev,
            expected_pinned: expectedPinned,
            action: 'pin',
            id: (body['id'] as string).trim(),
            rev: body['rev'] as number,
          }
        } else {
          pinInput = {
            reviewer: localReviewer,
            owner_operation_id: ownerOperationId.trim(),
            expected_partition_rev: expectedPartitionRev,
            expected_pinned: expectedPinned,
            action: 'unpin',
          }
        }

        const txOut = await store.transactPartition<{
          readonly response: OwnerGovernanceResult
          readonly nextState?: PartitionState
        }>(parsedKey.key, (view) => {
          const tr = applyOwnerPin(view.state, pinInput, nowFn())
          return tr.mutated
            ? {
                commit: true,
                mutation: { replaceState: tr.state },
                value: { response: tr.response, nextState: tr.state },
              }
            : { commit: false, value: { response: tr.response, nextState: tr.state } }
        })

        if (!txOut.response.ok) {
          sendGovernanceError(res, txOut.response)
          return
        }
        const briefPreview = txOut.nextState
          ? await computeBriefPreview(parsedKey.key, txOut.nextState)
          : undefined
        sendJson(res, 200, {
          ...txOut.response,
          ...(briefPreview !== undefined ? { brief_preview: briefPreview } : {}),
        })
        return
      }

      if (pathname === '/api/review/decide') {
        const parsedItem = parseDecideItem(body)
        if (!parsedItem.ok) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: parsedItem.message,
          })
          return
        }

        const outcome = await store.transactPartition(parsedItem.item.partitionKey, (view) => {
          const transition = applyReviewDecision(view.state, parsedItem.item.input, nowFn())
          const enrichedResult = enrichReviewDecisionResult(
            transition.result,
            parsedItem.item.partitionKey,
            transition.state,
          )
          return transition.mutated
            ? {
                commit: true,
                mutation: { replaceState: transition.state },
                value: { result: enrichedResult, state: transition.state },
              }
            : {
                commit: false,
                value: { result: enrichedResult, state: transition.state },
              }
        })

        const briefPreview =
          outcome.result.outcome === 'approved'
            ? await computeBriefPreview(parsedItem.item.partitionKey, outcome.state)
            : undefined

        if (outcome.result.outcome === 'not_found') {
          sendJson(res, 404, { ok: false, result: outcome.result })
          return
        }
        if (outcome.result.outcome === 'conflict') {
          sendJson(res, 409, { ok: false, result: outcome.result })
          return
        }
        sendJson(res, 200, {
          ok: true,
          partition_rev: outcome.state.partition_rev,
          result: outcome.result,
          ...(briefPreview !== undefined ? { brief_preview: briefPreview } : {}),
        })
        return
      }

      if (pathname === '/api/review/batch') {
        const rawItems = body['items']
        if (!Array.isArray(rawItems)) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'items must be an array',
          })
          return
        }
        if (rawItems.length === 0) {
          sendJson(res, 200, { ok: true, results: [] })
          return
        }

        let topOwnerOpId: string | undefined
        if (body['owner_operation_id'] !== undefined) {
          if (!isNonEmptyString(body['owner_operation_id'])) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: 'owner_operation_id must be a non-empty string when provided',
            })
            return
          }
          topOwnerOpId = body['owner_operation_id'].trim()
        }

        let topExpectedPartitionRev: number | undefined
        if (body['expected_partition_rev'] !== undefined) {
          if (!isPositiveSafeInt(body['expected_partition_rev'])) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: 'expected_partition_rev must be a positive integer when provided',
            })
            return
          }
          topExpectedPartitionRev = body['expected_partition_rev']
        }

        const parsedItems: ParsedDecideItem[] = []
        for (let i = 0; i < rawItems.length; i++) {
          const parsed = parseDecideItem(rawItems[i])
          if (!parsed.ok) {
            sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: `items[${i}]: ${parsed.message}`,
            })
            return
          }
          parsedItems.push(parsed.item)
        }

        const uniquePartitions = new Set(parsedItems.map((p) => p.partitionIdKey))
        if (uniquePartitions.size === 1) {
          const singleKey = parsedItems[0]!.partitionKey
          const singleBatch = await store.transactPartition(singleKey, (view) => {
            const transition = applyBatchReview(
              view.state,
              parsedItems.map((p) => p.input),
              nowFn(),
              {
                ...(topOwnerOpId !== undefined ? { owner_operation_id: topOwnerOpId } : {}),
                ...(topExpectedPartitionRev !== undefined
                  ? { expected_partition_rev: topExpectedPartitionRev }
                  : {}),
                reviewer: parsedItems[0]!.input.reviewer,
              },
            )
            const enriched = transition.result.results.map((r) =>
              enrichReviewDecisionResult(r, singleKey, transition.state),
            )
            const payload = {
              ok: transition.result.ok,
              partition_rev: transition.state.partition_rev,
              ...(transition.result.conflict_code !== undefined
                ? { conflict_code: transition.result.conflict_code }
                : {}),
              ...(transition.result.message !== undefined
                ? { message: transition.result.message }
                : {}),
              results: enriched,
            }
            const status = transition.result.ok ? (200 as const) : (409 as const)
            return transition.mutated
              ? {
                  commit: true,
                  mutation: { replaceState: transition.state },
                  value: { status, payload },
                }
              : { commit: false, value: { status, payload } }
          })
          sendJson(res, singleBatch.status, singleBatch.payload)
          return
        }

        const batchOutcome = await store.runExclusive(async () => {
          const now = nowFn()
          const grouped = new Map<
            string,
            { readonly key: PartitionKey; readonly entries: Array<{ index: number; input: ReviewDecisionInput }> }
          >()

          for (let i = 0; i < parsedItems.length; i++) {
            const item = parsedItems[i]!
            let bucket = grouped.get(item.partitionIdKey)
            if (!bucket) {
              bucket = { key: item.partitionKey, entries: [] }
              grouped.set(item.partitionIdKey, bucket)
            }
            bucket.entries.push({ index: i, input: item.input })
          }

          // Load all target partitions and pre-check ALL partitions for mutually_exclusive_batch
          // BEFORE saving any partition so a collision anywhere leaves ZERO state mutated.
          const transitions = new Map<
            string,
            {
              readonly key: PartitionKey
              readonly state: PartitionState
              readonly entries: Array<{ index: number; input: ReviewDecisionInput }>
              readonly transition: ReturnType<typeof applyBatchReview>
            }
          >()

          let hasMutuallyExclusive = false
          let mutualMessage: string | undefined

          for (const [partIdKey, group] of grouped.entries()) {
            const state = await store.loadPartition(group.key)
            const transition = applyBatchReview(
              state,
              group.entries.map((e) => e.input),
              now,
              topOwnerOpId !== undefined
                ? {
                    owner_operation_id: `${topOwnerOpId}:${partIdKey}`,
                    reviewer: group.entries[0]!.input.reviewer,
                  }
                : undefined,
            )
            transitions.set(partIdKey, { key: group.key, state, entries: group.entries, transition })
            if (transition.result.conflict_code === 'mutually_exclusive_batch') {
              hasMutuallyExclusive = true
              mutualMessage = transition.result.message
            }
          }

          if (hasMutuallyExclusive) {
            const results: ReviewDecisionResult[] = new Array(parsedItems.length)
            for (const { key, state, entries, transition } of transitions.values()) {
              if (transition.result.conflict_code === 'mutually_exclusive_batch') {
                for (let j = 0; j < entries.length; j++) {
                  results[entries[j]!.index] = enrichReviewDecisionResult(
                    transition.result.results[j]!,
                    key,
                    state,
                  )
                }
              } else {
                for (const entry of entries) {
                  results[entry.index] = enrichReviewDecisionResult(
                    {
                      ok: false,
                      outcome: 'deferred',
                      proposal_id: entry.input.proposal_id,
                      message: 'Batch aborted due to mutually exclusive selections',
                    },
                    key,
                    state,
                  )
                }
              }
            }
            return {
              status: 409 as const,
              payload: {
                ok: false,
                conflict_code: 'mutually_exclusive_batch' as const,
                message:
                  mutualMessage ??
                  'Batch contains mutually exclusive proposals targeting the same conclusion key or record ID',
                results,
              },
            }
          }

          // Commit mutated partitions and assemble ordered results.
          const results: ReviewDecisionResult[] = new Array(parsedItems.length)
          for (const { key, entries, transition } of transitions.values()) {
            if (transition.mutated) {
              await store.savePartition(key, transition.state)
            }
            for (let j = 0; j < entries.length; j++) {
              results[entries[j]!.index] = enrichReviewDecisionResult(
                transition.result.results[j]!,
                key,
                transition.state,
              )
            }
          }

          const allOk = results.every((r) => r.ok)
          return {
            status: allOk ? (200 as const) : (409 as const),
            payload: {
              ok: allOk,
              results,
            },
          }
        })

        sendJson(res, batchOutcome.status, batchOutcome.payload)
        return
      }

      if (pathname === '/api/review/export') {
        const selection: ExportScopeSelection = {
          ...(typeof body['project_id'] === 'string' && body['project_id'].trim().length > 0
            ? { project_id: body['project_id'].trim() }
            : {}),
          ...(body['include_global'] === true ? { include_global: true } : {}),
          ...(typeof body['include_personal_actor_id'] === 'string' &&
          body['include_personal_actor_id'].trim().length > 0
            ? { include_personal_actor_id: body['include_personal_actor_id'].trim() }
            : {}),
        }
        try {
          const bundle = await providers.transfer.exportBundle(store, selection, nowFn())
          sendJson(res, 200, { ok: true, bundle })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          sendJson(res, 400, { ok: false, error: 'invalid_request', message })
        }
        return
      }

      if (pathname === '/api/review/restore') {
        const targetDirRaw = body['target_data_dir']
        if (typeof targetDirRaw !== 'string' || targetDirRaw.trim().length === 0) {
          sendJson(res, 400, {
            ok: false,
            result: {
              ok: false,
              restored_partitions: [],
              project_ids: [],
              requires_rebinding: false,
              message: 'target_data_dir must be a non-empty path string',
            },
          })
          return
        }
        if (body['bundle'] === undefined) {
          sendJson(res, 400, {
            ok: false,
            result: {
              ok: false,
              restored_partitions: [],
              project_ids: [],
              requires_rebinding: false,
              message: 'bundle is required',
            },
          })
          return
        }

        let safeTargetDir: string
        try {
          safeTargetDir = assertSafeDataDir(targetDirRaw, options.storeOptions)
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            result: {
              ok: false,
              restored_partitions: [],
              project_ids: [],
              requires_rebinding: false,
              message: err instanceof Error ? err.message : String(err),
            },
          })
          return
        }

        if (body['bindings'] !== undefined && !isPlainObject(body['bindings'])) {
          sendJson(res, 400, {
            ok: false,
            result: {
              ok: false,
              restored_partitions: [],
              project_ids: [],
              requires_rebinding: false,
              message: 'bindings must be a plain object when provided',
            },
          })
          return
        }

        const bindings = isPlainObject(body['bindings'])
          ? (body['bindings'] as unknown as RestoreBindingInput)
          : undefined

        const result = await providers.transfer.restoreBundle(safeTargetDir, body['bundle'], {
          ...(bindings !== undefined ? { bindings } : {}),
          now: nowFn(),
        })
        if (result.ok) {
          sendJson(res, 200, { ok: true, result })
          return
        }
        const isNonEmptyConflict =
          typeof result.message === 'string' &&
          /\bmust be empty\b|\bnot empty\b/i.test(result.message)
        sendJson(res, isNonEmptyConflict ? 409 : 400, { ok: false, result })
        return
      }

      if (pathname === '/api/review/projects') {
        const projectId = body['project_id']
        const pathsRaw = body['paths']
        const displayName = body['display_name']
        if (typeof projectId !== 'string' || projectId.trim().length === 0) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'project_id must be a non-empty string',
          })
          return
        }
        if (
          !Array.isArray(pathsRaw) ||
          !pathsRaw.every((p) => typeof p === 'string' && p.trim().length > 0)
        ) {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'paths must be an array of non-empty path strings',
          })
          return
        }
        if (displayName !== undefined && typeof displayName !== 'string') {
          sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'display_name must be a string when provided',
          })
          return
        }

        try {
          const trimmedProjectId = projectId.trim()
          const entry = await store.runExclusive(async () => {
            const registry = await store.loadRegistry()
            const existing = Object.hasOwn(registry.projects, trimmedProjectId)
              ? registry.projects[trimmedProjectId]
              : undefined
            const updated =
              existing !== undefined
                ? await store.updateProjectAliases(trimmedProjectId, {
                    paths: pathsRaw as string[],
                    ...(displayName !== undefined ? { display_name: displayName } : {}),
                    now: nowFn(),
                  })
                : await store.registerProject({
                    project_id: trimmedProjectId,
                    ...(displayName !== undefined ? { display_name: displayName } : {}),
                    paths: pathsRaw as string[],
                    now: nowFn(),
                  })
            registryGeneration += 1
            readCursors?.clear()
            return updated
          })
          sendJson(res, 200, { ok: true, entry })
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          const status =
            err instanceof StoreError && /already registered|collision/i.test(message) ? 409 : 400
          sendJson(res, status, { ok: false, error: 'invalid_request', message })
        }
        return
      }
    }

    sendJson(res, 404, { ok: false, error: 'not_found', message: `Unknown route: ${pathname}` })
  }

  const startServer = async (): Promise<void> => {
    if (started) return
    if (closed) {
      throw new Error('Cannot start a closed CoreHttpServer')
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        const addr = server.address() as AddressInfo | null
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to resolve bound loopback TCP port'))
          return
        }
        boundPort = addr.port
        started = true
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(requestedPort, host)
    })
  }

  const closeServer = async (): Promise<void> => {
    if (closed) return
    closed = true
    readCursors?.clear()
    impactPreviews.clear()
    if (!started) return
    started = false
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err)
          return
        }
        resolve()
      })
      server.closeIdleConnections?.()
      server.closeAllConnections?.()
    })
  }

  if (options.autoStart !== false) {
    await startServer()
  }

  return {
    server,
    host,
    get port(): number {
      return boundPort
    },
    get baseUrl(): string {
      return getBaseUrl()
    },
    instanceId,
    apiToken,
    dataDir: store.dataDir,
    store,
    provisionalProviders: providers.provisional,
    getCsrfTokenForTest(): string {
      return webCsrfToken
    },
    start: startServer,
    close: closeServer,
  }
}
