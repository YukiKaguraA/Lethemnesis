/**
 * Loopback HTTP server for Lethemnesis core & local review UI.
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
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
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
  PartitionKey,
  PartitionState,
  PersonalRecordLookup,
  ProjectRegistryEntry,
  ProposalEntry,
  ReadContext,
  RecordEntry,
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
  validateBinding,
  validateTarget,
} from '../core/policy.ts'
import { applyBatchReview, applyReviewDecision, reducePropose } from '../core/reduce.ts'
import {
  JsonStore,
  StoreError,
  assertSafeDataDir,
  assertValidPartitionId,
  createStore,
  getRepoRoot,
} from '../core/store.ts'
import type { StoreOptions } from '../core/store.ts'
import { loadProviders } from './providers.ts'
import type { ProviderOverrides, ProvisionalFlags, ResolvedProviders } from './providers.ts'

const MAX_BODY_BYTES = 2 * 1024 * 1024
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

export interface CoreHttpServerOptions {
  readonly dataDir: string
  readonly port?: number
  readonly host?: '127.0.0.1'
  readonly webDir?: string
  readonly instanceId?: string
  readonly apiToken?: string
  readonly webCsrfToken?: string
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
  readonly current_record: RecordEntry | null
  readonly current_conclusion: RecordEntry | null
  readonly conflict_group_key: string | null
  readonly mutually_exclusive_ids: readonly string[]
}

export interface ReviewHistoryItem {
  readonly proposal: ProposalEntry
  readonly partition_key: PartitionKey
}

export interface ReviewStateSnapshot {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly projects: readonly ProjectRegistryEntry[]
  readonly pending: readonly ReviewPendingItem[]
  readonly history: readonly ReviewHistoryItem[]
  readonly personal_actors: readonly string[]
  readonly stats: {
    readonly pending_count: number
    readonly history_count: number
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

function serializePartitionKey(key: PartitionKey): string {
  if (key.space === 'global') return 'global'
  if (key.space === 'project') return `project:${key.project_id}`
  return `personal:${key.actor_id}`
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

function parsePartitionKey(raw: unknown): { ok: true; key: PartitionKey } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'partition_key must be an object' }
  }
  const space = raw['space']
  if (space === 'global') {
    return { ok: true, key: { space: 'global' } }
  }
  if (space === 'project') {
    const pid = raw['project_id']
    if (typeof pid !== 'string' || pid.trim().length === 0) {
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
    const aid = raw['actor_id']
    if (typeof aid !== 'string' || aid.trim().length === 0) {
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
  return { ok: false, message: 'partition_key.space must be global, project, or personal' }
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
      current_record: currentRecord,
      current_conclusion: currentConclusion,
      conflict_group_key: groupKeyById.get(proposal.id) ?? null,
      mutually_exclusive_ids: peersById.get(proposal.id) ?? [],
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

  const nowFn = options.now ?? (() => new Date().toISOString())
  const requestedPort = options.port ?? 0

  let boundPort = 0
  let started = false
  let closed = false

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
    if (!originHeader || originHeader.trim().toLowerCase() !== `http://${hostHeader!.trim().toLowerCase()}`) {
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

  const isProjectRegisteredAndBound = async (projectId: string): Promise<boolean> => {
    const registry = await store.loadRegistry()
    if (!Object.hasOwn(registry.projects, projectId)) return false
    const entry = registry.projects[projectId]
    return entry !== undefined && entry.paths.length > 0
  }

  const buildReadContext = async (
    binding: BindingContext,
    rawTarget: unknown,
  ): Promise<ReadContext> => {
    const globalState = await store.loadPartition({ space: 'global' })
    let projectState: PartitionState | undefined
    let projectRegistered: boolean | undefined
    let personalState: PartitionState | undefined

    if (isPlainObject(rawTarget) && rawTarget['space'] === 'project') {
      const rawPid = rawTarget['project_id']
      if (typeof rawPid === 'string' && rawPid.trim().length > 0) {
        const trimmedPid = rawPid.trim()
        try {
          assertValidPartitionId(trimmedPid, 'project_id')
          projectRegistered = await isProjectRegisteredAndBound(trimmedPid)
          if (projectRegistered) {
            projectState = await store.loadPartition({
              space: 'project',
              project_id: trimmedPid,
            })
          }
        } catch {
          projectRegistered = false
        }
      }
    }

    if (isPlainObject(rawTarget) && rawTarget['space'] === 'personal') {
      try {
        const validActor = assertValidPartitionId(binding.actor_id, 'actor_id')
        personalState = await store.loadPartition({
          space: 'personal',
          actor_id: validActor,
        })
      } catch {
        personalState = undefined
      }
    }

    return {
      binding,
      globalState,
      ...(projectState !== undefined ? { projectState } : {}),
      ...(personalState !== undefined ? { personalState } : {}),
      ...(projectRegistered !== undefined ? { projectRegistered } : {}),
    }
  }

  const computeReviewState = async (): Promise<ReviewStateSnapshot> => {
    const registry = await store.loadRegistry()
    const partitions = await store.listPartitions()

    const pending: ReviewPendingItem[] = []
    const history: ReviewHistoryItem[] = []
    const personalActors: string[] = []

    for (const partKey of partitions) {
      if (partKey.space === 'personal') {
        personalActors.push(partKey.actor_id)
      }
      const state = await store.loadPartition(partKey)
      pending.push(...computePartitionPendingItems(partKey, state))
      for (const prop of state.proposals) {
        if (prop.status !== 'pending') {
          history.push({ proposal: prop, partition_key: partKey })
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
    const projects = Object.values(registry.projects).sort((a, b) =>
      a.project_id.localeCompare(b.project_id),
    )

    return {
      schema_version: SCHEMA_VERSION,
      projects,
      pending,
      history,
      personal_actors: personalActors,
      stats: {
        pending_count: pending.length,
        history_count: history.length,
      },
    }
  }

  const computeBriefPreview = async (
    partitionKey: PartitionKey,
    updatedState: PartitionState,
  ): Promise<BriefResult | undefined> => {
    const globalState =
      partitionKey.space === 'global'
        ? updatedState
        : await store.loadPartition({ space: 'global' })
    const binding: BindingContext = {
      actor_id: partitionKey.space === 'personal' ? partitionKey.actor_id : 'owner-review',
      host: 'web-review',
      instance: instanceId,
      producer: 'agent_direct',
    }
    const target: Target =
      partitionKey.space === 'global'
        ? { space: 'global' }
        : partitionKey.space === 'project'
          ? { space: 'project', project_id: partitionKey.project_id }
          : { space: 'personal' }

    const ctx: ReadContext = {
      binding,
      globalState,
      ...(partitionKey.space === 'project'
        ? { projectState: updatedState, projectRegistered: true }
        : {}),
      ...(partitionKey.space === 'personal' ? { personalState: updatedState } : {}),
    }

    const res = providers.brief.brief(ctx, target)
    if ('lines' in res) {
      return res
    }
    return undefined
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
        const ctx = await buildReadContext(bindingCheck.binding, body['target'])
        const result = providers.brief.brief(ctx, body['target'] as Target)
        sendJson(res, 200, result)
        return
      }

      if (pathname === '/api/v1/mcp/search') {
        const bindingCheck = validateBinding(body['binding'])
        if (!bindingCheck.ok) {
          sendJson(res, 200, { error: 'needs_input', message: bindingCheck.result.message })
          return
        }
        const ctx = await buildReadContext(bindingCheck.binding, body['target'])
        const result = providers.read.search(
          ctx,
          body['target'] as Target,
          body['query'] as SearchQuery,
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
        const ctx = await buildReadContext(bindingCheck.binding, body['target'])
        const rawId = body['id']
        const rawRev = body['rev']
        const result = providers.read.get(
          ctx,
          body['target'] as Target,
          typeof rawId === 'string' ? rawId : '',
          typeof rawRev === 'number' ? rawRev : undefined,
        )
        sendJson(res, 200, result)
        return
      }

      if (pathname === '/api/v1/mcp/propose') {
        const proposeResult = await store.runExclusive(async () => {
          const bindingCheck = validateBinding(body['binding'])
          if (!bindingCheck.ok) {
            return bindingCheck.result
          }
          const binding = bindingCheck.binding

          let projectRegistered: boolean | undefined
          if (isPlainObject(body['target']) && body['target']['space'] === 'project') {
            const rawPid = body['target']['project_id']
            if (typeof rawPid === 'string' && rawPid.trim().length > 0) {
              try {
                const validPid = assertValidPartitionId(rawPid.trim(), 'project_id')
                projectRegistered = await isProjectRegisteredAndBound(validPid)
              } catch {
                projectRegistered = false
              }
            }
          }

          const targetCheck = validateTarget(body['target'], binding, { projectRegistered })
          if (!targetCheck.ok) {
            return targetCheck.result
          }
          const target = targetCheck.target

          let partitionKey: PartitionKey
          if (target.space === 'global') {
            partitionKey = { space: 'global' }
          } else if (target.space === 'project') {
            partitionKey = { space: 'project', project_id: target.project_id }
          } else {
            try {
              partitionKey = {
                space: 'personal',
                actor_id: assertValidPartitionId(binding.actor_id, 'actor_id'),
              }
            } catch (err) {
              return {
                status: 'needs_input' as const,
                reasons: [],
                message: err instanceof Error ? err.message : String(err),
              }
            }
          }

          const state = await store.loadPartition(partitionKey)

          let lookupPersonalRecord: PersonalRecordLookup | undefined
          if (
            target.space !== 'personal' &&
            isPlainObject(body['change']) &&
            body['change']['excerpt_of'] !== undefined
          ) {
            try {
              const validActor = assertValidPartitionId(binding.actor_id, 'actor_id')
              const personalState = await store.loadPartition({
                space: 'personal',
                actor_id: validActor,
              })
              lookupPersonalRecord = (ref, actorId) => {
                if (actorId !== binding.actor_id) return undefined
                const found = personalState.records.find(
                  (r) => r.id === ref.id && r.rev === ref.rev,
                )
                return found ? { record: found } : undefined
              }
            } catch {
              lookupPersonalRecord = undefined
            }
          }

          const transition = reducePropose(
            state,
            binding,
            target,
            body['change'] as ChangeInput,
            typeof body['operation_id'] === 'string' ? body['operation_id'] : '',
            {
              now: nowFn(),
              reviewBaseUrl: getBaseUrl(),
              ...(lookupPersonalRecord !== undefined ? { lookupPersonalRecord } : {}),
              ...(projectRegistered !== undefined ? { projectRegistered } : {}),
            },
          )

          if (transition.mutated) {
            await store.savePartition(partitionKey, transition.state)
          }

          return transition.result
        })

        sendJson(res, 200, proposeResult)
        return
      }
    }

    // --- Web Review & Management POST routes (Host + Origin + webCsrfToken + JSON) ---
    if (
      pathname === '/api/review/decide' ||
      pathname === '/api/review/batch' ||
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

        const outcome = await store.runExclusive(async () => {
          const state = await store.loadPartition(parsedItem.item.partitionKey)
          const transition = applyReviewDecision(state, parsedItem.item.input, nowFn())
          if (transition.mutated) {
            await store.savePartition(parsedItem.item.partitionKey, transition.state)
          }
          const briefPreview =
            transition.result.outcome === 'approved'
              ? await computeBriefPreview(parsedItem.item.partitionKey, transition.state)
              : undefined
          const enrichedResult = enrichReviewDecisionResult(
            transition.result,
            parsedItem.item.partitionKey,
            transition.state,
          )
          return { result: enrichedResult, briefPreview }
        })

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
          result: outcome.result,
          ...(outcome.briefPreview !== undefined ? { brief_preview: outcome.briefPreview } : {}),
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
            return existing !== undefined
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
