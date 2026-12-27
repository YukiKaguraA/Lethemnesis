/**
 * Lethemnesis v0.1.5 portable archive & bundle transfer (`manifest.json` + `payload.json`),
 * strict unique-key JSON verification, read-only legacy `0.1` -> `0.1.5` bundle upgrade,
 * and fail-closed empty-directory quarantined restore.
 */
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readdir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { TextDecoder } from 'node:util'
import { z } from 'zod'

import {
  detectRejectedContent,
  hashOperationPayload,
  isFormalCategoryWrite,
  makeConclusionKey,
  makeOperationKey,
  normalizeConditions,
  reasons,
  validateChangeInput,
} from './policy.ts'
import {
  RESTORE_IN_PROGRESS_MARKER,
  assertSafeDataDir,
  assertValidPartitionId,
  getPartitionFilePath,
  getRegistryFilePath,
  getRestoreMarkerPath,
  makeWorkingPlanKey,
  normalizeProjectPath,
  upgradeLegacyV01PartitionState,
  validatePartitionState,
  validateProjectRegistry,
  writeJsonAtomic,
} from './store.ts'
import {
  CHANGE_ACTIONS,
  CONCLUSION_CATEGORIES,
  FORBIDDEN_CALLER_FIELDS,
  KINDS,
  OWNER_ACTION_TYPES,
  PIN_AUDIT_ACTIONS,
  PRODUCERS,
  PROPOSAL_ORIGINS,
  PROPOSAL_STATUSES,
  RECORD_LIFECYCLE_STATUSES,
  RISK_REASONS,
  SCHEMA_VERSION,
  SPACES,
  STAGES,
  deriveConclusionCategory,
} from './types.ts'
import type {
  BundleValidationResult,
  ChangeInput,
  Conditions,
  ContributorEntry,
  CorrectedFromRef,
  ExportBundle,
  ExportScopeSelection,
  ExportedProjectMeta,
  OperationReceipt,
  OwnerActionReceipt,
  OwnerPatch,
  PartitionKey,
  PartitionState,
  PinAuditEvent,
  PortableManifest,
  PortableManifestPartitionSummary,
  PortablePackage,
  ProjectRegistry,
  ProjectRegistryEntry,
  ProposalEntry,
  ProposalOrigin,
  RecordEntry,
  RecordRef,
  ReopenedFromRef,
  RestoreBindingInput,
  RestoreResult,
  SanitizedChange,
  StorePort,
  StorePortV2,
  Target,
  TransferModule,
} from './types.ts'

export const PORTABLE_DEFAULT_EXCLUDED = [
  'local_mappings',
  'live_urls',
  'caches',
] as const

export interface PortableGeneratorInfo {
  readonly name: string
  readonly version: string
}

export type LegacyV01BundleValidationResult =
  | { readonly ok: true; readonly bundle: Record<string, unknown> }
  | { readonly ok: false; readonly message: string }

export type PortableArchiveValidationResult =
  | { readonly ok: true; readonly pkg: PortablePackage }
  | { readonly ok: false; readonly message: string }

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const FORBIDDEN_CONDITION_KEY_SET = new Set<string>([
  ...FORBIDDEN_PROTOTYPE_KEYS,
  ...FORBIDDEN_CALLER_FIELDS,
  'status',
])
const SECRET_CONDITION_KEY_RE = /(?:token|secret)$|^(?:password|api[_-]?key|authorization)$/i

const PRIVATE_LOCATOR_RE =
  /(?:\b(?:personal|file):\/\/|\b[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'])\/(?:Users|home|private|tmp|var|mnt|opt|root)\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$))/iu
const INLINE_CREDENTIAL_RE =
  /\b(?:api[_-]?key|auth(?:orization)?|(?:access|refresh|action|api|csrf|auth)?[_-]?token|password|passwd|client[_-]?secret|private[_-]?key|secret[_-]?key|secret)\s*[:=]\s*\S/i
const LEGACY_REVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/\?proposal=(P\d+)$/
const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/

const V01_KINDS = [
  'progress',
  'observation',
  'hypothesis',
  'experience',
  'episode',
  'decision',
  'preference',
  'deployment',
  'acceptance',
] as const

const WORKING_PLAN_ONLY_RECORD_FIELDS = [
  'working_plan_key',
  'based_on',
  'change_reason',
  'valid_until',
  'plan_closed',
  'plan_action',
] as const

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidUtcIso(s: string): boolean {
  const m = UTC_ISO_RE.exec(s)
  if (!m) return false
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const hour = Number(m[4])
  const minute = Number(m[5])
  const second = Number(m[6])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false
  }
  const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day
}

function isSafeText(s: string): boolean {
  return (
    s.trim().length > 0 &&
    !PRIVATE_LOCATOR_RE.test(s) &&
    !INLINE_CREDENTIAL_RE.test(s) &&
    !detectRejectedContent({ topic: '', text: s, basis: '' })
  )
}

/**
 * Iterative RFC 8259 token scanner executed on a JSON text that has already passed `JSON.parse`.
 * Rejects duplicate object keys (including `\uXXXX`-escaped duplicates) and prototype-pollution
 * keys (`__proto__`, `constructor`, `prototype`) at every nesting level.
 */
function scanUniqueAndSafeJsonKeys(jsonText: string): void {
  const stack: Array<Set<string> | null> = []
  const len = jsonText.length
  let i = 0
  while (i < len) {
    const ch = jsonText[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '{') {
      stack.push(new Set<string>())
      i += 1
      continue
    }
    if (ch === '}') {
      stack.pop()
      i += 1
      continue
    }
    if (ch === '[') {
      stack.push(null)
      i += 1
      continue
    }
    if (ch === ']') {
      stack.pop()
      i += 1
      continue
    }
    if (ch === '"') {
      const start = i
      i += 1
      while (i < len) {
        const c = jsonText[i]
        if (c === '\\') {
          i += 2
          continue
        }
        if (c === '"') {
          i += 1
          break
        }
        i += 1
      }
      const end = i
      while (
        i < len &&
        (jsonText[i] === ' ' || jsonText[i] === '\t' || jsonText[i] === '\n' || jsonText[i] === '\r')
      ) {
        i += 1
      }
      if (i < len && jsonText[i] === ':') {
        const top = stack[stack.length - 1]
        if (top instanceof Set) {
          const rawInner = jsonText.slice(start + 1, end - 1)
          const keyName = rawInner.includes('\\')
            ? (JSON.parse(jsonText.slice(start, end)) as string)
            : rawInner
          if (FORBIDDEN_PROTOTYPE_KEYS.has(keyName)) {
            throw new Error(`Forbidden prototype key in JSON object: "${keyName}"`)
          }
          if (top.has(keyName)) {
            throw new Error(`Duplicate JSON object key: "${keyName}"`)
          }
          top.add(keyName)
        }
        i += 1
      }
      continue
    }
    i += 1
  }
}

/**
 * Strictly parses UTF-8 JSON without BOM, lone surrogates, duplicate keys, or prototype keys.
 */
export function parseStrictUniqueJson(input: string | Uint8Array): unknown {
  let decoded: string
  if (typeof input === 'string') {
    check(input.length > 0, 'JSON input cannot be empty')
    if (input.charCodeAt(0) === 0xfeff) {
      throw new Error('UTF-8 BOM is forbidden in portable JSON')
    }
    if (/[\ud800-\udfff]/.test(input)) {
      throw new Error('Invalid unpaired UTF-16 surrogate in JSON input')
    }
    decoded = input
  } else {
    check(input instanceof Uint8Array && input.byteLength > 0, 'JSON buffer cannot be empty')
    if (input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
      throw new Error('UTF-8 BOM is forbidden in portable JSON')
    }
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(input)
    } catch {
      throw new Error('Invalid UTF-8 byte sequence in portable JSON')
    }
    if (decoded.charCodeAt(0) === 0xfeff) {
      throw new Error('UTF-8 BOM is forbidden in portable JSON')
    }
  }

  const parsed: unknown = JSON.parse(decoded)
  scanUniqueAndSafeJsonKeys(decoded)
  return parsed
}

// Check object trees before schema parsing so reserved own keys like `__proto__` never slip by.
function checkMapKeys(value: unknown): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) checkMapKeys(item)
    return
  }
  const obj = value as Record<string, unknown>
  for (const key of Object.getOwnPropertyNames(obj)) {
    check(!FORBIDDEN_PROTOTYPE_KEYS.has(key), `Invalid map key: ${key}`)
    checkMapKeys(obj[key])
  }
}

function scanTreeHygiene(
  value: unknown,
  allowLegacyReviewUrlHere = false,
  parentObj?: Record<string, unknown>,
): void {
  if (typeof value === 'string') {
    check(isSafeText(value), 'Rejected private locator, live URL, or inline credential')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanTreeHygiene(item, false)
    return
  }
  if (!isPlainObject(value)) return
  for (const key of Object.getOwnPropertyNames(value)) {
    check(!FORBIDDEN_PROTOTYPE_KEYS.has(key), `Invalid map key: ${key}`)
    const child = value[key]
    if (child === undefined) continue
    if (key === 'review_url') {
      check(
        allowLegacyReviewUrlHere && typeof child === 'string' && parentObj !== undefined,
        'Live review_url is forbidden in portable bundle',
      )
      const m = LEGACY_REVIEW_URL_RE.exec(child)
      check(
        Boolean(m) &&
          Number(m![1]) <= 65535 &&
          m![2] === value['id'] &&
          typeof value['candidate_rev'] === 'number' &&
          Number.isSafeInteger(value['candidate_rev']) &&
          value['candidate_rev'] >= 1 &&
          value['status'] !== 'recorded',
        'Invalid legacy review_url format',
      )
      continue
    }
    scanTreeHygiene(child, false, value)
  }
}

const text = z.string().refine((s) => isSafeText(s))
const id = text.refine((s) => {
  try {
    assertValidPartitionId(s)
    return true
  } catch {
    return false
  }
})
const positive = z.number().int().positive().lt(Number.MAX_SAFE_INTEGER)
const nonNegative = z.number().int().min(0).lt(Number.MAX_SAFE_INTEGER)
const hex64 = z.string().regex(/^[0-9a-f]{64}$/)
const ref = z.strictObject({ id: text, rev: positive })
const reopenedRef = z.strictObject({ proposal_id: text, candidate_rev: positive })
const correctedRef = z.strictObject({
  id: text,
  rev: positive,
  proposal_id: text.optional(),
})
const ownerPatchSchema = z.strictObject({
  text,
  basis: text,
  root_source_ids: z.array(text).nonempty(),
})
const roots = z.array(text).nonempty()

const legacyConditionsSchema = z
  .record(
    text.refine(
      (k) =>
        !FORBIDDEN_PROTOTYPE_KEYS.has(k) &&
        !SECRET_CONDITION_KEY_RE.test(k),
    ),
    z.union([text, z.number().refine((n) => Number.isFinite(n)), z.boolean()]),
  )
  .refine((c) =>
    ['environment', 'build', 'branch', 'version'].every(
      (k) => c[k] === undefined || typeof c[k] === 'string',
    ),
  )

const v015ConditionsSchema = z
  .record(
    text.refine(
      (k) =>
        !FORBIDDEN_CONDITION_KEY_SET.has(k) &&
        !SECRET_CONDITION_KEY_RE.test(k),
    ),
    z.union([text, z.number().refine((n) => Number.isFinite(n)), z.boolean()]),
  )
  .refine((c) =>
    ['environment', 'build', 'branch', 'version'].every(
      (k) => c[k] === undefined || typeof c[k] === 'string',
    ),
  )

const authorFields = {
  actor_id: id,
  host: text,
  instance: text,
  producer: z.enum(PRODUCERS),
}

const contributorSchema = z.strictObject({
  ...authorFields,
  basis: text,
  root_source_ids: roots,
  timestamp: text,
})

const risksSchema = z.array(z.enum(RISK_REASONS))

// ---------------- Legacy v0.1 schemas ----------------

const legacyChangeFields = {
  kind: z.enum(V01_KINDS),
  stage: z.enum(STAGES),
  topic: text,
  text,
  basis: text,
  root_source_ids: roots,
  next_step: text.optional(),
  linked_event_id: text.optional(),
  replaces: ref.optional(),
  participants: z.array(text).optional(),
  event_time: text.optional(),
  firsthand: z.boolean().optional(),
}

const legacyChangeSchema = z.strictObject({
  ...legacyChangeFields,
  conditions: legacyConditionsSchema.optional(),
  action: z.literal('withdraw').optional(),
})

const legacyRecordSchema = z.strictObject({
  ...authorFields,
  ...legacyChangeFields,
  conditions: legacyConditionsSchema,
  id: text,
  rev: positive,
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  status: z.enum(RECORD_LIFECYCLE_STATUSES),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES).optional(),
  conclusion_key: text.optional(),
  supporting_bases: z.array(text),
  scope_upgraded: z.boolean().optional(),
  created_at: text,
  updated_at: text,
  contributors: z.array(contributorSchema).nonempty(),
  operation_id: text,
  proposal_id: text.optional(),
  confirmed_at: text.optional(),
  reviewer: text.optional(),
  review_note: text.optional(),
  superseded_by: ref.optional(),
  superseded_at: text.optional(),
  supersede_reason: text.optional(),
  withdrawn_at: text.optional(),
  withdrawn_by: text.optional(),
  withdrawn_reason: text.optional(),
  withdrawal_proposal_id: text.optional(),
})

const legacyProposalSchema = z.strictObject({
  ...authorFields,
  id: text,
  candidate_rev: positive,
  status: z.enum(PROPOSAL_STATUSES),
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  target_record_id: text.optional(),
  target_expected_rev: positive.optional(),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES),
  conclusion_key: text.optional(),
  change: legacyChangeSchema,
  scope_upgraded: z.boolean(),
  reasons: risksSchema.nonempty(),
  operation_id: text,
  created_at: text,
  updated_at: text,
  supporting_bases: z.array(text),
  contributors: z.array(contributorSchema).nonempty(),
  reviewed_at: text.optional(),
  reviewer: text.optional(),
  review_note: text.optional(),
  resulting_record_id: text.optional(),
  resulting_rev: positive.optional(),
})

const legacyResultSchema = z
  .strictObject({
    status: z.enum(['recorded', 'pending', 'duplicate']),
    id: text,
    rev: positive.optional(),
    candidate_rev: positive.optional(),
    reasons: risksSchema,
    message: text.optional(),
    review_url: z.string().optional(),
  })
  .refine((result) => {
    if (result.review_url === undefined) return true
    const match = LEGACY_REVIEW_URL_RE.exec(result.review_url)
    return (
      Boolean(match) &&
      Number(match![1]) <= 65535 &&
      match![2] === result.id &&
      result.candidate_rev !== undefined &&
      result.status !== 'recorded'
    )
  })

const legacyReceiptSchema = z.strictObject({
  operation_id: text,
  actor_id: id,
  host: text,
  instance: text,
  recorded_at: text,
  payload_hash: hex64,
  result: legacyResultSchema,
})

const legacyPartitionSchema = z.strictObject({
  schema_version: z.literal('0.1'),
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  next_record_seq: positive,
  next_proposal_seq: positive,
  records: z.array(legacyRecordSchema),
  proposals: z.array(legacyProposalSchema),
  operations: z.record(text, legacyReceiptSchema),
})

const legacyBundleSchema = z.strictObject({
  schema_version: z.literal('0.1'),
  exported_at: text,
  scopes: z.strictObject({
    global: z.boolean(),
    project_ids: z.array(id),
    personal_actor_ids: z.array(id),
  }),
  projects: z.array(z.strictObject({ project_id: id, display_name: text.optional() })),
  partitions: z.strictObject({
    global: legacyPartitionSchema.optional(),
    projects: z.record(id, legacyPartitionSchema),
    personal: z.record(id, legacyPartitionSchema),
  }),
})

// ---------------- v0.1.5 schemas ----------------

const v015ChangeFields = {
  kind: z.enum(KINDS),
  stage: z.enum(STAGES),
  topic: text,
  text,
  basis: text,
  root_source_ids: roots,
  next_step: text.optional(),
  linked_event_id: text.optional(),
  replaces: ref.optional(),
  participants: z.array(text).optional(),
  event_time: text.optional(),
  firsthand: z.boolean().optional(),
  based_on: z.array(ref).max(8).optional(),
  change_reason: text.optional(),
  valid_until: text.optional(),
}

const v015ChangeSchema = z.strictObject({
  ...v015ChangeFields,
  conditions: v015ConditionsSchema.optional(),
  action: z.enum(CHANGE_ACTIONS).optional(),
})

const v015RecordSchema = z.strictObject({
  ...authorFields,
  ...v015ChangeFields,
  conditions: v015ConditionsSchema,
  id: text,
  rev: positive,
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  status: z.enum(RECORD_LIFECYCLE_STATUSES),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES).optional(),
  conclusion_key: text.optional(),
  working_plan_key: text.optional(),
  supporting_bases: z.array(text),
  scope_upgraded: z.boolean().optional(),
  created_at: text,
  updated_at: text,
  contributors: z.array(contributorSchema).nonempty(),
  plan_closed: z.boolean().optional(),
  plan_action: z.enum(['conclude', 'resume']).optional(),
  owner_edit: z.boolean().optional(),
  owner_action_id: text.optional(),
  owner_reason: text.optional(),
  owner_patch: ownerPatchSchema.optional(),
  corrected_from: correctedRef.optional(),
  migrated_from_schema: z.literal('0.1').optional(),
  operation_id: text.optional(),
  proposal_id: text.optional(),
  confirmed_at: text.optional(),
  reviewer: text.optional(),
  review_note: text.optional(),
  superseded_by: ref.optional(),
  superseded_at: text.optional(),
  supersede_reason: text.optional(),
  withdrawn_at: text.optional(),
  withdrawn_by: id.optional(),
  withdrawn_reason: text.optional(),
  withdrawal_proposal_id: text.optional(),
})

const v015ProposalSchema = z.strictObject({
  ...authorFields,
  id: text,
  origin: z.enum(PROPOSAL_ORIGINS),
  reopened_as_proposal_id: text.optional(),
  candidate_rev: positive,
  status: z.enum(PROPOSAL_STATUSES),
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  target_record_id: text.optional(),
  target_expected_rev: positive.optional(),
  conclusion_category: z.enum(CONCLUSION_CATEGORIES),
  conclusion_key: text.optional(),
  change: v015ChangeSchema,
  scope_upgraded: z.boolean(),
  reasons: risksSchema.nonempty(),
  operation_id: text.optional(),
  owner_action_id: text.optional(),
  owner_initiated_by: id.optional(),
  owner_initiated_at: text.optional(),
  owner_reason: text.optional(),
  owner_edit: z.boolean().optional(),
  reopened_from: reopenedRef.optional(),
  corrected_from: correctedRef.optional(),
  owner_patch: ownerPatchSchema.optional(),
  migrated_from_schema: z.literal('0.1').optional(),
  created_at: text,
  updated_at: text,
  supporting_bases: z.array(text),
  contributors: z.array(contributorSchema).nonempty(),
  reviewed_at: text.optional(),
  reviewer: id.optional(),
  review_note: text.optional(),
  resulting_record_id: text.optional(),
  resulting_rev: positive.optional(),
})

// v0.1.5 strictly forbids ANY `review_url` inside exported receipts!
const v015ResultSchema = z.strictObject({
  status: z.enum(['recorded', 'pending', 'duplicate']),
  id: text,
  rev: positive.optional(),
  candidate_rev: positive.optional(),
  reasons: risksSchema,
  message: text.optional(),
})

const v015ReceiptSchema = z.strictObject({
  operation_id: text,
  actor_id: id,
  host: text,
  instance: text,
  recorded_at: text,
  payload_hash: hex64,
  result: v015ResultSchema,
})

const ownerTargetAnySchema = z.strictObject({
  id: text.optional(),
  rev: positive.optional(),
  proposal_id: text.optional(),
  candidate_rev: positive.optional(),
})

const v015OwnerActionReceiptSchema = z.strictObject({
  owner_action_id: text,
  reviewer: id,
  owner_operation_id: text,
  action: z.enum(OWNER_ACTION_TYPES),
  recorded_at: text,
  payload_hash: hex64,
  committed_partition_rev: positive,
  reason: text.optional(),
  target_ref: ref.optional(),
  target: ownerTargetAnySchema.optional(),
  proposal_id: text.optional(),
  result: z.record(text, z.unknown()),
})

const v015PinnedSchema = z.strictObject({
  id: text,
  rev: positive,
  pinned_at: text.optional(),
  pinned_by: id.optional(),
  owner_action_id: text.optional(),
})

const v015PinEventSchema = z.strictObject({
  action: z.enum(PIN_AUDIT_ACTIONS),
  id: text,
  rev: positive,
  owner_action_id: text,
  reviewer: id.optional(),
  timestamp: text.optional(),
  recorded_at: text.optional(),
  reason: text.optional(),
})

const v015PartitionSchema = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  space: z.enum(SPACES),
  project_id: id.optional(),
  owner_actor_id: id.optional(),
  partition_rev: positive,
  next_record_seq: positive,
  next_proposal_seq: positive,
  records: z.array(v015RecordSchema),
  proposals: z.array(v015ProposalSchema),
  operations: z.record(text, v015ReceiptSchema),
  owner_actions: z.record(text, v015OwnerActionReceiptSchema),
  pinned: v015PinnedSchema.nullable().optional(),
  pin_history: z.array(v015PinEventSchema).optional(),
})

const v015BundleSchema = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  exported_at: text,
  scopes: z.strictObject({
    global: z.boolean(),
    project_ids: z.array(id),
    personal_actor_ids: z.array(id),
  }),
  projects: z.array(z.strictObject({ project_id: id, display_name: text.optional() })),
  partitions: z.strictObject({
    global: v015PartitionSchema.optional(),
    projects: z.record(id, v015PartitionSchema),
    personal: z.record(id, v015PartitionSchema),
  }),
})

const manifestPartitionKeySchema = z.union([
  z.strictObject({ space: z.literal('global') }),
  z.strictObject({ space: z.literal('project'), project_id: id }),
  z.strictObject({ space: z.literal('personal'), actor_id: id }),
])

const manifestSchema = z.strictObject({
  schema_version: z.literal(SCHEMA_VERSION),
  generator: z.strictObject({
    name: text,
    version: text,
  }),
  exported_at: text.refine((s) => isValidUtcIso(s)),
  scopes: z.strictObject({
    global: z.boolean(),
    project_ids: z.array(id),
    personal_actor_ids: z.array(id),
  }),
  member: z.strictObject({
    path: z.literal('payload.json'),
    bytes: positive,
    sha256: hex64,
  }),
  partitions: z
    .array(
      z.strictObject({
        partition_key: manifestPartitionKeySchema,
        partition_rev: positive,
        record_versions: nonNegative,
        record_statuses: z.strictObject({
          normal: nonNegative,
          confirmed: nonNegative,
          superseded: nonNegative,
          withdrawn: nonNegative,
        }),
        proposal_statuses: z.strictObject({
          pending: nonNegative,
          approved: nonNegative,
          rejected: nonNegative,
        }),
        operations: nonNegative,
        owner_actions: nonNegative,
        pin_events: nonNegative,
      }),
    )
    .nonempty(),
  missing: z.array(text),
  excluded: z.array(text),
  requires_rebinding: z.boolean(),
})

function checkIds(ids: readonly string[], keys: readonly string[]): void {
  const wanted = new Set(ids)
  check(
    new Set(ids.map((s) => s.toUpperCase())).size === ids.length &&
      new Set(keys).size === ids.length &&
      keys.length === ids.length &&
      keys.every((k) => wanted.has(k)),
    'Missing, duplicate or unexpected scope',
  )
}

function validateConditionSemantics(
  cond: Conditions | undefined,
  kind: string,
  space: string,
  isV015: boolean,
): void {
  if (!cond) return
  if (isV015 && Object.hasOwn(cond, 'blocked') && cond['blocked'] !== undefined) {
    check(
      kind === 'progress' && space === 'project' && typeof cond['blocked'] === 'boolean',
      'conditions.blocked is only allowed as a boolean on project progress records',
    )
  }
  if (kind === 'working_plan') {
    check(!Object.hasOwn(cond, 'blocked'), 'working_plan conditions must not include blocked')
  }
}

function checkV015NonWorkingPlanContent(
  target: Target,
  content: SanitizedChange,
  item: RecordEntry | ProposalEntry,
): ChangeInput {
  check(content.kind !== 'working_plan', 'Unexpected working_plan in standard content validator')
  const isLegacyMigrated = item.migrated_from_schema === '0.1'
  const parsed = validateChangeInput(target, content, item, {
    now: item.created_at,
    allowLegacyConditions: isLegacyMigrated,
  })
  check(parsed.ok, 'Invalid change or evidence')
  return parsed.value.change
}

function checkWorkingPlanRecord(
  state: PartitionState,
  rec: RecordEntry,
  rows: ReadonlyMap<string, RecordEntry>,
  workingPlanIdsByKey: Map<string, string>,
  workingPlanKeyById: Map<string, string>,
): void {
  check(
    state.space === 'project' &&
      typeof state.project_id === 'string' &&
      rec.space === 'project' &&
      rec.project_id === state.project_id &&
      rec.stage === 'general',
    'working_plan records are restricted to project space with stage "general"',
  )
  check(
    rec.status === 'normal' || rec.status === 'superseded',
    'working_plan status must be normal or superseded',
  )
  check(
    rec.confirmed_at === undefined &&
      rec.reviewer === undefined &&
      rec.proposal_id === undefined &&
      rec.withdrawal_proposal_id === undefined &&
      rec.conclusion_category === undefined &&
      rec.conclusion_key === undefined &&
      !rec.owner_edit &&
      rec.corrected_from === undefined,
    'working_plan must not carry formal approval, withdrawal proposal, or owner_edit fields',
  )
  validateConditionSemantics(rec.conditions, 'working_plan', 'project', true)
  check(
    typeof rec.change_reason === 'string' && isSafeText(rec.change_reason),
    'working_plan requires non-empty change_reason',
  )
  check(
    Array.isArray(rec.based_on) && rec.based_on.length <= 8,
    'working_plan requires based_on array of 0..8 references',
  )

  const seenDeps = new Set<string>()
  for (const dep of rec.based_on!) {
    const depKey = `${dep.id}@${dep.rev}`
    check(!seenDeps.has(depKey), `Duplicate based_on dependency ${depKey}`)
    seenDeps.add(depKey)
    const depRec = rows.get(depKey)
    if (depRec !== undefined) {
      check(
        depRec.kind !== 'working_plan' && depRec.kind !== 'preference',
        `working_plan based_on cannot reference ${depRec.kind}`,
      )
    }
  }

  if (rec.plan_action !== undefined) {
    check(
      (rec.plan_action === 'conclude' || rec.plan_action === 'resume') && rec.rev > 1,
      'working_plan plan_action requires rev > 1',
    )
  }
  if (rec.plan_action === 'conclude' || rec.plan_closed === true) {
    check(
      rec.plan_closed === true && rec.valid_until === undefined,
      'Concluded working_plan must set plan_closed: true and omit valid_until',
    )
  } else {
    check(
      typeof rec.next_step === 'string' && isSafeText(rec.next_step),
      'Active working_plan requires non-empty next_step',
    )
  }
  if (rec.valid_until !== undefined) {
    check(isValidUtcIso(rec.valid_until), 'working_plan valid_until must be a valid UTC timestamp')
  }

  const rejectedReason = detectRejectedContent({
    topic: rec.topic,
    text: rec.text,
    basis: rec.basis,
    next_step: rec.next_step,
    conditions: rec.conditions,
    root_source_ids: rec.root_source_ids,
    participants: rec.participants,
    event_time: rec.event_time,
  })
  check(!rejectedReason, rejectedReason ?? 'Rejected working_plan content')

  const expectedWpKey = makeWorkingPlanKey(state.project_id!, rec.topic, rec.conditions)
  if (rec.working_plan_key !== undefined) {
    check(rec.working_plan_key === expectedWpKey, 'Mismatched working_plan_key on record')
  }

  const existingChainId = workingPlanIdsByKey.get(expectedWpKey)
  check(
    existingChainId === undefined || existingChainId === rec.id,
    `Forked working_plan chain: "${existingChainId}" and "${rec.id}" share key ${expectedWpKey}`,
  )
  workingPlanIdsByKey.set(expectedWpKey, rec.id)

  const prevKeyForId = workingPlanKeyById.get(rec.id)
  check(
    prevKeyForId === undefined || prevKeyForId === expectedWpKey,
    `working_plan record "${rec.id}" mutated its normalized working_plan key across revisions`,
  )
  workingPlanKeyById.set(rec.id, expectedWpKey)

  const first = rec.contributors[0]!
  const evidence = [...new Set(rec.contributors.flatMap((c) => c.root_source_ids))]
  check(
    first.actor_id === rec.actor_id &&
      first.host === rec.host &&
      first.instance === rec.instance &&
      first.basis === rec.basis &&
      JSON.stringify(evidence) === JSON.stringify(rec.root_source_ids),
    'Inconsistent contributor or root evidence on working_plan',
  )

  check(typeof rec.operation_id === 'string' && rec.operation_id.length > 0, 'Missing working_plan operation_id')
  const op = state.operations[makeOperationKey(rec, rec.operation_id)]
  check(
    op !== undefined &&
      op.result.status === 'recorded' &&
      op.result.id === rec.id &&
      op.result.rev === rec.rev,
    'Missing or mismatched operation receipt for working_plan',
  )

  const target: Target = { space: 'project', project_id: state.project_id! }
  const normalizedCond = normalizeConditions(rec.conditions)
  const wpCandidateWithCond: ChangeInput = {
    kind: 'working_plan',
    stage: 'general',
    topic: rec.topic.trim(),
    conditions: normalizedCond,
    text: rec.text,
    basis: first.basis,
    root_source_ids: first.root_source_ids,
    based_on: rec.based_on,
    ...(rec.change_reason !== undefined ? { change_reason: rec.change_reason } : {}),
    ...(rec.next_step !== undefined ? { next_step: rec.next_step } : {}),
    ...(rec.replaces !== undefined ? { replaces: rec.replaces } : {}),
    ...(rec.plan_action !== undefined ? { action: rec.plan_action } : {}),
    ...(rec.valid_until !== undefined ? { valid_until: rec.valid_until } : {}),
  }
  const hashWithCond = hashOperationPayload(target, wpCandidateWithCond)
  if (op.payload_hash !== hashWithCond) {
    if (Object.keys(normalizedCond).length === 0) {
      const { conditions: _omitted, ...wpCandidateNoCond } = wpCandidateWithCond
      check(
        op.payload_hash === hashOperationPayload(target, wpCandidateNoCond),
        'Original working_plan operation payload mismatch',
      )
    } else {
      throw new Error('Original working_plan operation payload mismatch')
    }
  }
}

function checkV015Partition(state: PartitionState, key: PartitionKey): void {
  validatePartitionState(state, key, 'invalid_state')
  scanTreeHygiene(state, false)

  const refStr = (idVal: string, revVal: number) => `${idVal}@${revVal}`
  const rows = new Map<string, RecordEntry>()
  for (const r of state.records) {
    const rk = refStr(r.id, r.rev)
    check(!rows.has(rk), `Duplicate record revision ${rk}`)
    rows.set(rk, r)
  }

  const proposals = new Map<string, ProposalEntry>()
  for (const p of state.proposals) {
    check(!proposals.has(p.id), `Duplicate proposal ${p.id}`)
    proposals.set(p.id, p)
  }

  // Contiguous 1..k revision chain verification per record ID
  const recordsById = new Map<string, RecordEntry[]>()
  for (const r of state.records) {
    let list = recordsById.get(r.id)
    if (!list) {
      list = []
      recordsById.set(r.id, list)
    }
    list.push(r)
  }
  for (const list of recordsById.values()) {
    list.sort((a, b) => a.rev - b.rev)
    for (let idx = 0; idx < list.length; idx += 1) {
      const rec = list[idx]!
      check(rec.rev === idx + 1, `Record revision gap on ${rec.id}`)
      if (idx < list.length - 1) {
        check(rec.status === 'superseded', `Non-head revision ${rec.id}@${rec.rev} must be superseded`)
      } else {
        check(rec.status !== 'superseded', `Head revision ${rec.id}@${rec.rev} cannot be superseded without successor`)
      }
    }
  }

  // Validate owner_actions ledger
  const ownerActionsById = new Map<string, OwnerActionReceipt & { readonly target?: Record<string, unknown> }>()
  for (const [oaKey, oaRaw] of Object.entries(state.owner_actions)) {
    const oa = oaRaw as OwnerActionReceipt & { readonly target?: Record<string, unknown> }
    check(
      oaKey === JSON.stringify([oa.reviewer, oa.owner_operation_id]),
      `Invalid owner_actions key ${oaKey}`,
    )
    check(
      oa.committed_partition_rev <= state.partition_rev,
      `owner_action ${oa.owner_action_id} committed_partition_rev (${oa.committed_partition_rev}) exceeds partition_rev (${state.partition_rev})`,
    )
    check(isValidUtcIso(oa.recorded_at), `owner_action ${oa.owner_action_id} requires valid UTC recorded_at`)
    check(!ownerActionsById.has(oa.owner_action_id), `Duplicate owner_action_id ${oa.owner_action_id}`)
    if (oa.proposal_id !== undefined) {
      check(proposals.has(oa.proposal_id), `owner_action ${oa.owner_action_id} references missing proposal ${oa.proposal_id}`)
    }
    if (oa.target_ref !== undefined) {
      check(
        rows.has(refStr(oa.target_ref.id, oa.target_ref.rev)),
        `owner_action ${oa.owner_action_id} references missing target_ref`,
      )
    }
    if (oa.target !== undefined) {
      const tId = oa.target['id']
      const tRev = oa.target['rev']
      if (tId !== undefined || tRev !== undefined) {
        check(
          typeof tId === 'string' && typeof tRev === 'number' && rows.has(refStr(tId, tRev)),
          `owner_action ${oa.owner_action_id} references missing target record`,
        )
      }
      const tPid = oa.target['proposal_id']
      if (tPid !== undefined) {
        check(
          typeof tPid === 'string' && proposals.has(tPid),
          `owner_action ${oa.owner_action_id} references missing target proposal`,
        )
      }
    }
    ownerActionsById.set(oa.owner_action_id, oa)
  }

  // Validate proposals & origin routing
  const reopenedSources = new Set<string>()
  for (const p of state.proposals) {
    check(
      state.space === p.space &&
        state.owner_actor_id === p.owner_actor_id &&
        (state.space === 'personal' || state.project_id === p.project_id),
      'Proposal scope mismatch',
    )
    if (state.space === 'personal') {
      check(
        p.actor_id === state.owner_actor_id &&
          !p.scope_upgraded &&
          p.contributors.every((c) => c.actor_id === p.actor_id),
        'Personal proposal owner mismatch',
      )
    }

    check(p.change.kind !== 'working_plan', 'working_plan must never appear in proposals')
    validateConditionSemantics(
      p.change.conditions,
      p.change.kind,
      state.space,
      p.migrated_from_schema !== '0.1',
    )

    const target: Target =
      p.space === 'global'
        ? { space: 'global' }
        : p.space === 'project'
          ? { space: 'project', project_id: p.project_id! }
          : { space: 'personal', project_id: p.project_id }

    const parsedChange = checkV015NonWorkingPlanContent(target, p.change, p)
    const origin: ProposalOrigin = p.origin ?? 'agent_propose'
    check((PROPOSAL_ORIGINS as readonly string[]).includes(origin), `Invalid proposal origin on ${p.id}`)

    const first = p.contributors[0]!
    const contribRoots = [...new Set(p.contributors.flatMap((c) => c.root_source_ids))]
    check(
      first.actor_id === p.actor_id &&
        first.host === p.host &&
        first.instance === p.instance,
      `Proposal ${p.id} contributor author mismatch`,
    )

    if (origin === 'agent_propose') {
      check(
        typeof p.operation_id === 'string' &&
          p.operation_id.length > 0 &&
          p.owner_action_id === undefined &&
          p.owner_initiated_by === undefined &&
          p.owner_initiated_at === undefined &&
          p.reopened_from === undefined &&
          p.corrected_from === undefined &&
          p.owner_patch === undefined,
        `agent_propose proposal ${p.id} must have operation_id and no owner_* fields`,
      )
      check(
        first.basis === p.change.basis &&
          JSON.stringify(contribRoots) === JSON.stringify(p.change.root_source_ids),
        `Inconsistent contributor or root evidence on proposal ${p.id}`,
      )
      const op = state.operations[makeOperationKey(p, p.operation_id)]
      check(
        op !== undefined &&
          op.result.status === 'pending' &&
          op.result.id === p.id &&
          op.result.candidate_rev === 1,
        `Missing proposal receipt for ${p.id}`,
      )
      if (!p.scope_upgraded) {
        const initial = { ...parsedChange, root_source_ids: first.root_source_ids }
        check(
          op.payload_hash === hashOperationPayload(target, initial),
          `Original operation payload mismatch on proposal ${p.id}`,
        )
      }
    } else {
      // Owner-originated proposal: must NEVER carry a fabricated agent operation_id!
      check(
        p.operation_id === undefined,
        `Owner proposal ${p.id} (${origin}) must not carry fabricated agent operation_id`,
      )
      check(
        typeof p.owner_action_id === 'string' &&
          p.owner_action_id.length > 0 &&
          typeof p.owner_initiated_by === 'string' &&
          p.owner_initiated_by.length > 0,
        `Owner proposal ${p.id} requires owner_action_id and owner_initiated_by`,
      )
      const oa = ownerActionsById.get(p.owner_action_id)
      check(
        oa !== undefined && oa.reviewer === p.owner_initiated_by,
        `Owner proposal ${p.id} references missing or mismatched owner_actions entry ${p.owner_action_id}`,
      )
      if (oa.proposal_id !== undefined) {
        check(oa.proposal_id === p.id, `owner_action ${oa.owner_action_id} proposal_id mismatch`)
      }

      if (origin === 'owner_reopen') {
        check(oa.action === 'reopen', `owner_reopen proposal ${p.id} requires reopen owner_action`)
        check(
          p.reopened_from !== undefined &&
            p.corrected_from === undefined &&
            p.owner_patch === undefined,
          `owner_reopen proposal ${p.id} requires reopened_from without corrected_from`,
        )
        check(
          !reopenedSources.has(p.reopened_from.proposal_id),
          `Duplicate reopen of source proposal ${p.reopened_from.proposal_id}`,
        )
        reopenedSources.add(p.reopened_from.proposal_id)

        // Walk reopened_from chain verifying existence, rejected status, and zero cycles
        const visited = new Set<string>([p.id])
        let curRef: ReopenedFromRef | undefined = p.reopened_from
        let immediateSource: ProposalEntry | undefined
        while (curRef !== undefined) {
          check(!visited.has(curRef.proposal_id), `Cycle detected in reopened_from chain at ${curRef.proposal_id}`)
          visited.add(curRef.proposal_id)
          const src = proposals.get(curRef.proposal_id)
          check(
            src !== undefined &&
              src.status === 'rejected' &&
              curRef.candidate_rev <= src.candidate_rev,
            `Invalid reopened_from source ${curRef.proposal_id}`,
          )
          if (!immediateSource) immediateSource = src
          curRef = src.reopened_from
        }
        check(
          immediateSource !== undefined &&
            p.actor_id === immediateSource.actor_id &&
            p.host === immediateSource.host &&
            p.instance === immediateSource.instance &&
            JSON.stringify({
              ...p.change,
              root_source_ids: immediateSource.change.root_source_ids,
            }) === JSON.stringify(immediateSource.change) &&
            immediateSource.change.root_source_ids.every(
              (rid, idx) => p.change.root_source_ids[idx] === rid,
            ) &&
            (p.candidate_rev > 1 ||
              p.change.root_source_ids.length === immediateSource.change.root_source_ids.length) &&
            first.basis === p.change.basis &&
            JSON.stringify(contribRoots) === JSON.stringify(p.change.root_source_ids),
          `owner_reopen proposal ${p.id} must preserve original author and change`,
        )
      } else if (origin === 'owner_correct') {
        check(oa.action === 'correct', `owner_correct proposal ${p.id} requires correct owner_action`)
        check(
          p.corrected_from !== undefined &&
            p.reopened_from === undefined &&
            p.change.action === undefined,
          `owner_correct proposal ${p.id} requires corrected_from and no action`,
        )
        const baseRec = rows.get(refStr(p.corrected_from.id, p.corrected_from.rev))
        check(
          baseRec !== undefined && Boolean(baseRec.confirmed_at),
          `owner_correct proposal ${p.id} must target an existing confirmed record`,
        )
        if (p.corrected_from.proposal_id !== undefined) {
          check(
            proposals.has(p.corrected_from.proposal_id) &&
              baseRec.proposal_id === p.corrected_from.proposal_id,
            `owner_correct proposal ${p.id} corrected_from.proposal_id mismatch`,
          )
        }
        check(
          p.change.replaces !== undefined &&
            p.change.replaces.id === baseRec.id &&
            p.change.replaces.rev === baseRec.rev &&
            p.actor_id === baseRec.actor_id &&
            p.change.kind === baseRec.kind &&
            p.change.stage === baseRec.stage &&
            p.change.topic.trim() === baseRec.topic.trim() &&
            JSON.stringify(normalizeConditions(p.change.conditions)) ===
              JSON.stringify(normalizeConditions(baseRec.conditions)),
          `owner_correct proposal ${p.id} cannot alter immutable author, kind, stage, topic, or conditions`,
        )
        const baseFirst = baseRec.contributors[0]!
        check(
          first.actor_id === baseFirst.actor_id &&
            first.host === baseFirst.host &&
            first.instance === baseFirst.instance &&
            first.basis === baseFirst.basis,
          `owner_correct proposal ${p.id} must preserve original author contributor entry`,
        )
        if (p.owner_patch !== undefined) {
          const mergedRoots = [...new Set([...contribRoots, ...p.owner_patch.root_source_ids])]
          const draftMatchesOrig =
            first.basis === p.change.basis &&
            JSON.stringify(contribRoots) === JSON.stringify(p.change.root_source_ids)
          const draftMatchesPatched =
            p.owner_patch.text === p.change.text &&
            p.owner_patch.basis === p.change.basis &&
            JSON.stringify(mergedRoots) === JSON.stringify(p.change.root_source_ids)
          check(
            draftMatchesOrig || draftMatchesPatched,
            `owner_correct proposal ${p.id} has inconsistent draft/owner_patch evidence`,
          )
        } else {
          check(
            contribRoots.every((rid) => p.change.root_source_ids.includes(rid)),
            `owner_correct proposal ${p.id} dropped contributor root_source_ids`,
          )
        }
      } else if (origin === 'owner_withdraw') {
        check(oa.action === 'withdraw', `owner_withdraw proposal ${p.id} requires withdraw owner_action`)
        check(
          p.status === 'approved' &&
            p.reopened_from === undefined &&
            p.change.action === 'withdraw' &&
            p.change.replaces !== undefined &&
            p.reviewer === p.owner_initiated_by,
          `Invalid owner_withdraw audit proposal ${p.id}`,
        )
        if (p.corrected_from !== undefined) {
          check(
            p.corrected_from.id === p.change.replaces.id &&
              p.corrected_from.rev === p.change.replaces.rev,
            `owner_withdraw proposal ${p.id} corrected_from must match replaces`,
          )
        }
        check(
          first.basis === p.change.basis &&
            JSON.stringify(contribRoots) === JSON.stringify(p.change.root_source_ids),
          `Inconsistent contributor evidence on owner_withdraw proposal ${p.id}`,
        )
      }

      // Cycle detection across corrected_from lineage
      if (p.corrected_from !== undefined) {
        const seenProps = new Set<string>([p.id])
        const seenRecs = new Set<string>()
        if (
          p.status === 'approved' &&
          origin === 'owner_correct' &&
          p.resulting_record_id !== undefined &&
          p.resulting_rev !== undefined
        ) {
          seenRecs.add(refStr(p.resulting_record_id, p.resulting_rev))
        }
        let curCf: CorrectedFromRef | undefined = p.corrected_from
        while (curCf !== undefined) {
          const rk = refStr(curCf.id, curCf.rev)
          check(!seenRecs.has(rk), `Cycle detected in corrected_from record lineage at ${rk}`)
          seenRecs.add(rk)
          const targetRec = rows.get(rk)
          check(targetRec !== undefined, `Missing corrected_from record ${rk}`)
          if (curCf.proposal_id !== undefined) {
            check(
              proposals.has(curCf.proposal_id) && targetRec.proposal_id === curCf.proposal_id,
              `Mismatched corrected_from.proposal_id ${curCf.proposal_id}`,
            )
          }
          const nextPid = curCf.proposal_id ?? targetRec.proposal_id
          if (!nextPid) break
          check(!seenProps.has(nextPid), `Cycle detected in corrected_from proposal lineage at ${nextPid}`)
          seenProps.add(nextPid)
          const nextProp = proposals.get(nextPid)
          check(nextProp !== undefined, `Missing lineage proposal ${nextPid}`)
          curCf = nextProp.corrected_from
        }
      }
    }

    const category = deriveConclusionCategory(p.change.kind, p.change.stage)
    const formal = isFormalCategoryWrite(state.space, p.change.kind, p.change.stage)
    const expectedConclusionKey = formal
      ? makeConclusionKey(target, p.change.topic, p.change.conditions, category)
      : undefined
    check(
      p.conclusion_category === category && p.conclusion_key === expectedConclusionKey,
      `Invalid conclusion identity on proposal ${p.id}`,
    )

    const replacesTarget = p.change.replaces
    const previous = replacesTarget ? rows.get(refStr(replacesTarget.id, replacesTarget.rev)) : undefined
    check(
      p.target_record_id === replacesTarget?.id &&
        p.target_expected_rev === replacesTarget?.rev &&
        (!replacesTarget || (previous !== undefined && previous.kind !== 'working_plan')),
      `Invalid proposal target on ${p.id}`,
    )

    const expectedReasons = reasons({
      ...p.change,
      space: p.space,
      mutatesFormal: Boolean(previous?.confirmed_at),
      widensScope: p.scope_upgraded,
    })
    check(
      JSON.stringify(expectedReasons) === JSON.stringify(p.reasons),
      `Invalid routing reasons on proposal ${p.id}`,
    )

    const resolved = p.status !== 'pending'
    check(
      resolved === Boolean(p.reviewed_at) &&
        resolved === Boolean(p.reviewer) &&
        (resolved || p.review_note === undefined),
      `Invalid review fields on proposal ${p.id}`,
    )

    const reopenedAsId = (p as ProposalEntry & { readonly reopened_as_proposal_id?: string })
      .reopened_as_proposal_id
    if (reopenedAsId !== undefined) {
      const succ = proposals.get(reopenedAsId)
      check(
        p.status === 'rejected' &&
          succ !== undefined &&
          succ.origin === 'owner_reopen' &&
          succ.reopened_from?.proposal_id === p.id,
        `Invalid reopened_as_proposal_id on ${p.id}`,
      )
    }

    if (p.status === 'approved') {
      check(
        p.resulting_record_id !== undefined && p.resulting_rev !== undefined,
        `Approved proposal ${p.id} missing resulting_record_id/resulting_rev`,
      )
      const resultingRec = rows.get(refStr(p.resulting_record_id, p.resulting_rev))
      check(
        resultingRec !== undefined &&
          (p.change.action === 'withdraw'
            ? resultingRec.withdrawal_proposal_id === p.id && previous === resultingRec
            : resultingRec.proposal_id === p.id &&
              resultingRec.replaces?.id === replacesTarget?.id &&
              resultingRec.replaces?.rev === replacesTarget?.rev),
        `Approval result mismatch on proposal ${p.id}`,
      )
    } else {
      check(
        p.resulting_record_id === undefined && p.resulting_rev === undefined,
        `Unapproved proposal ${p.id} must not have resulting record`,
      )
    }
  }

  // Validate records
  const activeConclusions = new Set<string>()
  const workingPlanIdsByKey = new Map<string, string>()
  const workingPlanKeyById = new Map<string, string>()

  for (const r of state.records) {
    check(
      state.space === r.space &&
        state.owner_actor_id === r.owner_actor_id &&
        (state.space === 'personal' || state.project_id === r.project_id),
      `Record ${r.id}@${r.rev} scope mismatch`,
    )
    if (state.space === 'personal') {
      check(
        r.actor_id === state.owner_actor_id &&
          !r.scope_upgraded &&
          r.contributors.every((c) => c.actor_id === r.actor_id),
        `Personal record ${r.id}@${r.rev} owner mismatch`,
      )
    }

    const superseded = r.status === 'superseded'
    const withdrawn = r.status === 'withdrawn'
    check(
      superseded === Boolean(r.superseded_by) &&
        superseded === Boolean(r.superseded_at) &&
        superseded === Boolean(r.supersede_reason),
      `Invalid supersession state on ${r.id}@${r.rev}`,
    )
    check(
      withdrawn === Boolean(r.withdrawn_at) &&
        withdrawn === Boolean(r.withdrawn_by) &&
        withdrawn === Boolean(r.withdrawn_reason),
      `Invalid withdrawal state on ${r.id}@${r.rev}`,
    )
    if (r.superseded_by) {
      const newer = rows.get(refStr(r.id, r.rev + 1))
      check(
        r.superseded_by.id === r.id &&
          r.superseded_by.rev === r.rev + 1 &&
          newer?.replaces?.id === r.id &&
          newer.replaces.rev === r.rev &&
          (r.kind === 'working_plan') === (newer.kind === 'working_plan'),
        `Invalid successor link on ${r.id}@${r.rev}`,
      )
    }
    if (r.replaces || r.rev > 1) {
      check(
        r.replaces?.id === r.id &&
          r.replaces.rev === r.rev - 1 &&
          rows.get(refStr(r.id, r.rev - 1))?.status === 'superseded',
        `Invalid predecessor link on ${r.id}@${r.rev}`,
      )
    }

    if (r.kind === 'working_plan') {
      checkWorkingPlanRecord(state, r, rows, workingPlanIdsByKey, workingPlanKeyById)
      continue
    }

    for (const wk of WORKING_PLAN_ONLY_RECORD_FIELDS) {
      check(
        (r as unknown as Record<string, unknown>)[wk] === undefined,
        `Non-working_plan record ${r.id}@${r.rev} must not carry ${wk}`,
      )
    }

    validateConditionSemantics(
      r.conditions,
      r.kind,
      state.space,
      r.migrated_from_schema !== '0.1',
    )

    const target: Target =
      r.space === 'global'
        ? { space: 'global' }
        : r.space === 'project'
          ? { space: 'project', project_id: r.project_id! }
          : { space: 'personal', project_id: r.project_id }

    const recContent: SanitizedChange = {
      kind: r.kind,
      stage: r.stage,
      topic: r.topic,
      text: r.text,
      basis: r.basis,
      root_source_ids: r.root_source_ids,
      ...(Object.keys(r.conditions).length > 0 ? { conditions: r.conditions } : {}),
      ...(r.replaces !== undefined ? { replaces: r.replaces } : {}),
      ...(r.next_step !== undefined ? { next_step: r.next_step } : {}),
      ...(r.linked_event_id !== undefined ? { linked_event_id: r.linked_event_id } : {}),
      ...(r.participants !== undefined ? { participants: r.participants } : {}),
      ...(r.event_time !== undefined ? { event_time: r.event_time } : {}),
      ...(r.firsthand !== undefined ? { firsthand: r.firsthand } : {}),
    }
    const parsedChange = checkV015NonWorkingPlanContent(target, recContent, r)

    const category = deriveConclusionCategory(r.kind, r.stage)
    const formal = isFormalCategoryWrite(state.space, r.kind, r.stage)
    const expectedKey = formal
      ? makeConclusionKey(target, r.topic, r.conditions, category)
      : undefined
    check(
      r.conclusion_key === expectedKey &&
        ((r.conclusion_category === undefined && !formal) || r.conclusion_category === category),
      `Invalid conclusion identity on record ${r.id}@${r.rev}`,
    )

    if (r.status === 'confirmed' && r.conclusion_key) {
      check(!activeConclusions.has(r.conclusion_key), `Multiple active conclusions for ${r.conclusion_key}`)
      activeConclusions.add(r.conclusion_key)
    }

    check(
      Boolean(r.confirmed_at) === Boolean(r.reviewer) &&
        (r.status !== 'confirmed' || Boolean(r.confirmed_at)) &&
        (r.status !== 'normal' || (!r.confirmed_at && !r.conclusion_key)),
      `Invalid confirmation state on record ${r.id}@${r.rev}`,
    )

    const first = r.contributors[0]!
    const contribRoots = [...new Set(r.contributors.flatMap((c) => c.root_source_ids))]
    check(
      first.actor_id === r.actor_id &&
        first.host === r.host &&
        first.instance === r.instance,
      `Record ${r.id}@${r.rev} contributor author mismatch`,
    )

    if (r.withdrawal_proposal_id !== undefined) {
      const wp = proposals.get(r.withdrawal_proposal_id)
      check(
        withdrawn &&
          wp !== undefined &&
          wp.status === 'approved' &&
          wp.change.action === 'withdraw' &&
          wp.resulting_record_id === r.id &&
          wp.resulting_rev === r.rev,
        `Missing or invalid withdrawal proposal on ${r.id}@${r.rev}`,
      )
    }

    if (r.proposal_id !== undefined) {
      const p = proposals.get(r.proposal_id)
      check(
        Boolean(r.confirmed_at) &&
          p !== undefined &&
          p.status === 'approved' &&
          !p.change.action &&
          p.resulting_record_id === r.id &&
          p.resulting_rev === r.rev &&
          p.actor_id === r.actor_id &&
          p.change.kind === r.kind &&
          p.change.stage === r.stage &&
          p.change.topic === r.topic &&
          p.conclusion_key === r.conclusion_key,
        `Invalid approved proposal linkage on record ${r.id}@${r.rev}`,
      )
      const pOrigin = p.origin ?? 'agent_propose'
      if (pOrigin === 'agent_propose') {
        check(
          typeof r.operation_id === 'string' &&
            r.operation_id === p.operation_id &&
            !r.owner_edit &&
            r.text === p.change.text &&
            r.basis === p.change.basis &&
            first.basis === r.basis &&
            JSON.stringify(contribRoots) === JSON.stringify(r.root_source_ids),
          `Mismatched agent_propose record ${r.id}@${r.rev}`,
        )
      } else if (pOrigin === 'owner_reopen') {
        check(
          r.operation_id === undefined &&
            !r.owner_edit &&
            r.text === p.change.text &&
            r.basis === p.change.basis &&
            first.basis === r.basis &&
            JSON.stringify(contribRoots) === JSON.stringify(r.root_source_ids),
          `Mismatched owner_reopen record ${r.id}@${r.rev}`,
        )
      } else if (pOrigin === 'owner_correct') {
        check(
          r.operation_id === undefined && r.owner_edit === true,
          `owner_correct record ${r.id}@${r.rev} must set owner_edit: true and omit agent operation_id`,
        )
        if (r.owner_action_id !== undefined) {
          check(
            r.owner_action_id === p.owner_action_id && ownerActionsById.has(r.owner_action_id),
            `owner_correct record ${r.id}@${r.rev} owner_action_id mismatch`,
          )
        }
        if (r.corrected_from !== undefined && p.corrected_from !== undefined) {
          check(
            r.corrected_from.id === p.corrected_from.id &&
              r.corrected_from.rev === p.corrected_from.rev,
            `owner_correct record ${r.id}@${r.rev} corrected_from mismatch`,
          )
        }
        const expectedText = p.owner_patch ? p.owner_patch.text : p.change.text
        const expectedBasis = p.owner_patch ? p.owner_patch.basis : p.change.basis
        const expectedRoots = p.owner_patch
          ? [...new Set([...contribRoots, ...p.owner_patch.root_source_ids])]
          : p.change.root_source_ids
        check(
          r.text === expectedText &&
            r.basis === expectedBasis &&
            JSON.stringify(r.root_source_ids) === JSON.stringify(expectedRoots),
          `owner_correct record ${r.id}@${r.rev} content does not match owner_patch`,
        )
      } else {
        throw new Error(`Record ${r.id}@${r.rev} cannot be created by ${pOrigin}`)
      }
    } else {
      check(!r.owner_edit, `Record ${r.id}@${r.rev} cannot set owner_edit without owner_correct proposal`)
      check(
        first.basis === r.basis &&
          JSON.stringify(contribRoots) === JSON.stringify(r.root_source_ids),
        `Inconsistent contributor or root evidence on record ${r.id}@${r.rev}`,
      )
      if (r.operation_id !== `seed:${r.id}@${r.rev}` || !r.confirmed_at) {
        check(
          typeof r.operation_id === 'string' && r.operation_id.length > 0 && !r.confirmed_at,
          `Missing operation_id on unseeded record ${r.id}@${r.rev}`,
        )
        const op = state.operations[makeOperationKey(r, r.operation_id)]
        check(
          op !== undefined &&
            op.result.status === 'recorded' &&
            op.result.id === r.id &&
            op.result.rev === r.rev,
          `Missing original record receipt on ${r.id}@${r.rev}`,
        )
        if (!r.scope_upgraded) {
          const initial = { ...parsedChange, root_source_ids: first.root_source_ids }
          check(
            op.payload_hash === hashOperationPayload(target, initial),
            `Original operation payload mismatch on record ${r.id}@${r.rev}`,
          )
        }
      }
    }
  }

  // Validate operations ledger replay integrity
  for (const [opKey, op] of Object.entries(state.operations)) {
    check(
      opKey === makeOperationKey({ ...op, producer: 'agent_direct' }, op.operation_id) &&
        (!state.owner_actor_id || state.owner_actor_id === op.actor_id),
      'Invalid operation identity',
    )
    const result = op.result
    check(
      result.id && Boolean(result.candidate_rev) !== Boolean(result.rev),
      'Invalid replay revision',
    )
    if (result.candidate_rev !== undefined) {
      const p = proposals.get(result.id!)
      check(
        result.status !== 'recorded' &&
          p !== undefined &&
          result.candidate_rev <= p.candidate_rev &&
          (result.status !== 'pending' ||
            ((p.origin ?? 'agent_propose') === 'agent_propose' &&
              p.operation_id !== undefined &&
              state.operations[makeOperationKey(p, p.operation_id)]?.result === result)) &&
          JSON.stringify(result.reasons) === JSON.stringify(p.reasons),
        'Invalid proposal replay',
      )
    } else {
      check(
        result.status !== 'pending' && rows.has(refStr(result.id!, result.rev!)),
        'Invalid record replay',
      )
    }
  }

  // Validate pinned & pin_history on project partitions
  if (state.space === 'project') {
    const pinHistory = state.pin_history ?? []
    for (const ev of pinHistory) {
      const targetRec = rows.get(refStr(ev.id, ev.rev))
      check(
        targetRec !== undefined &&
          targetRec.kind !== 'preference' &&
          targetRec.kind !== 'working_plan',
        `pin_history event references invalid target ${ev.id}@${ev.rev}`,
      )
      const oa = ownerActionsById.get(ev.owner_action_id)
      check(oa !== undefined, `pin_history event references missing owner_action ${ev.owner_action_id}`)
      if (ev.reviewer !== undefined) {
        check(ev.reviewer === oa.reviewer, `pin_history reviewer mismatch on ${ev.owner_action_id}`)
      }
      if (ev.action === 'pin') {
        check(oa.action === 'pin', 'pin audit event requires pin owner_action')
      } else if (ev.action === 'unpin') {
        check(oa.action === 'unpin', 'unpin audit event requires unpin owner_action')
      } else if (ev.action === 'auto_unpin_on_withdraw') {
        check(
          targetRec.status === 'withdrawn' &&
            (oa.action === 'withdraw' || oa.action === 'approve' || oa.action === 'batch'),
          'Invalid auto_unpin_on_withdraw event',
        )
      } else if (ev.action === 'auto_unpin_on_supersede') {
        check(
          targetRec.status === 'superseded' &&
            (oa.action === 'approve' || oa.action === 'batch'),
          'Invalid auto_unpin_on_supersede event',
        )
      }
    }

    if (state.pinned !== null && state.pinned !== undefined) {
      const pinnedObj = state.pinned as RecordRef & {
        readonly pinned_at?: string
        readonly pinned_by?: string
        readonly owner_action_id?: string
      }
      const pinTarget = rows.get(refStr(pinnedObj.id, pinnedObj.rev))
      check(
        pinTarget !== undefined &&
          pinTarget.status === 'confirmed' &&
          pinTarget.kind !== 'preference' &&
          pinTarget.kind !== 'working_plan',
        `Invalid pinned target ${pinnedObj.id}@${pinnedObj.rev}`,
      )
      if (pinnedObj.owner_action_id !== undefined) {
        const oa = ownerActionsById.get(pinnedObj.owner_action_id)
        check(oa !== undefined && oa.action === 'pin', 'Invalid pinned.owner_action_id')
      }
      if (pinHistory.length > 0) {
        const lastEv = pinHistory[pinHistory.length - 1]!
        check(
          lastEv.action === 'pin' && lastEv.id === pinnedObj.id && lastEv.rev === pinnedObj.rev,
          'Active pinned record disagrees with latest pin_history event',
        )
      }
    } else if (pinHistory.length > 0) {
      const lastEv = pinHistory[pinHistory.length - 1]!
      check(lastEv.action !== 'pin', 'Null pinned disagrees with trailing pin event in pin_history')
    }
  }

  // Reconcile every owner_actions receipt and its stored result against historical facts
  const pinEventsByActionId = new Map<string, PinAuditEvent[]>()
  if (state.space === 'project') {
    for (const ev of state.pin_history ?? []) {
      const list = pinEventsByActionId.get(ev.owner_action_id)
      if (list) list.push(ev)
      else pinEventsByActionId.set(ev.owner_action_id, [ev])
    }
  }

  const isExactRefMatch = (rawRef: unknown, expectedId: string, expectedRev: number): boolean =>
    isPlainObject(rawRef) &&
    rawRef['id'] === expectedId &&
    rawRef['rev'] === expectedRev

  for (const oa of ownerActionsById.values()) {
    const res = oa.result
    check(isPlainObject(res), `owner_action ${oa.owner_action_id} result must be an object`)
    if (Object.hasOwn(res, 'ok') && res['ok'] !== undefined) {
      check(res['ok'] === true, `owner_action ${oa.owner_action_id} stored failed result`)
    }
    if (Object.hasOwn(res, 'owner_action_id') && res['owner_action_id'] !== undefined) {
      check(
        res['owner_action_id'] === oa.owner_action_id,
        `owner_action ${oa.owner_action_id} result.owner_action_id mismatch`,
      )
    }
    if (Object.hasOwn(res, 'action') && res['action'] !== undefined) {
      check(
        res['action'] === oa.action,
        `owner_action ${oa.owner_action_id} result.action mismatch`,
      )
    }

    const rawTargetObj = oa.target
    const targetFromObj =
      rawTargetObj !== undefined &&
      typeof rawTargetObj['id'] === 'string' &&
      typeof rawTargetObj['rev'] === 'number'
        ? { id: rawTargetObj['id'], rev: rawTargetObj['rev'] }
        : undefined
    if (oa.target_ref !== undefined && targetFromObj !== undefined) {
      check(
        oa.target_ref.id === targetFromObj.id && oa.target_ref.rev === targetFromObj.rev,
        `owner_action ${oa.owner_action_id} target_ref/target mismatch`,
      )
    }
    const oaTargetRef = oa.target_ref ?? targetFromObj
    const pinEvs = pinEventsByActionId.get(oa.owner_action_id) ?? []

    const resolveReceiptProposalId = (): string => {
      const resPid = res['proposal_id']
      if (resPid !== undefined) {
        check(
          typeof resPid === 'string' && resPid.trim().length > 0,
          `owner_action ${oa.owner_action_id} has invalid result.proposal_id`,
        )
      }
      if (oa.proposal_id !== undefined && resPid !== undefined) {
        check(
          oa.proposal_id === resPid,
          `owner_action ${oa.owner_action_id} proposal_id/result.proposal_id mismatch`,
        )
      }
      const pid = oa.proposal_id ?? (resPid as string | undefined)
      check(
        typeof pid === 'string' && pid.length > 0,
        `owner_action ${oa.owner_action_id} (${oa.action}) requires proposal_id`,
      )
      return pid
    }

    if (oa.action === 'approve') {
      const pid = resolveReceiptProposalId()
      const p = proposals.get(pid)
      check(
        p !== undefined &&
          p.status === 'approved' &&
          p.reviewer === oa.reviewer &&
          (p.origin ?? 'agent_propose') !== 'owner_withdraw' &&
          p.resulting_record_id !== undefined &&
          p.resulting_rev !== undefined &&
          rows.has(refStr(p.resulting_record_id, p.resulting_rev)),
        `owner_action ${oa.owner_action_id} (approve) disagrees with proposal ${pid}`,
      )
      if (oaTargetRef !== undefined) {
        check(
          oaTargetRef.id === p.resulting_record_id && oaTargetRef.rev === p.resulting_rev,
          `owner_action ${oa.owner_action_id} (approve) target mismatch`,
        )
      }
      check(
        res['outcome'] === undefined || res['outcome'] === 'approved',
        `owner_action ${oa.owner_action_id} (approve) result.outcome mismatch`,
      )
      check(
        res['status'] === undefined || res['status'] === 'approved',
        `owner_action ${oa.owner_action_id} (approve) result.status mismatch`,
      )
      check(
        res['candidate_rev'] === undefined || res['candidate_rev'] === p.candidate_rev,
        `owner_action ${oa.owner_action_id} (approve) result.candidate_rev mismatch`,
      )
      check(
        res['record_id'] === undefined || res['record_id'] === p.resulting_record_id,
        `owner_action ${oa.owner_action_id} (approve) result.record_id mismatch`,
      )
      check(
        res['record_rev'] === undefined || res['record_rev'] === p.resulting_rev,
        `owner_action ${oa.owner_action_id} (approve) result.record_rev mismatch`,
      )
      if (res['resulting_ref'] !== undefined) {
        check(
          isExactRefMatch(res['resulting_ref'], p.resulting_record_id, p.resulting_rev),
          `owner_action ${oa.owner_action_id} (approve) result.resulting_ref mismatch`,
        )
      }
      for (const ev of pinEvs) {
        const expectedEvAction =
          p.change.action === 'withdraw' ? 'auto_unpin_on_withdraw' : 'auto_unpin_on_supersede'
        check(
          ev.action === expectedEvAction &&
            p.target_record_id !== undefined &&
            p.target_expected_rev !== undefined &&
            ev.id === p.target_record_id &&
            ev.rev === p.target_expected_rev,
          `owner_action ${oa.owner_action_id} (approve) pin_history event mismatch`,
        )
      }
    } else if (oa.action === 'reject') {
      const pid = resolveReceiptProposalId()
      const p = proposals.get(pid)
      check(
        p !== undefined && p.status === 'rejected' && p.reviewer === oa.reviewer,
        `owner_action ${oa.owner_action_id} (reject) disagrees with proposal ${pid}`,
      )
      check(
        oaTargetRef === undefined &&
          (res['outcome'] === undefined || res['outcome'] === 'rejected') &&
          (res['status'] === undefined || res['status'] === 'rejected') &&
          (res['candidate_rev'] === undefined || res['candidate_rev'] === p.candidate_rev) &&
          res['record_id'] === undefined &&
          res['record_rev'] === undefined &&
          res['resulting_ref'] === undefined &&
          pinEvs.length === 0,
        `owner_action ${oa.owner_action_id} (reject) result mismatch`,
      )
    } else if (oa.action === 'defer') {
      const pid = resolveReceiptProposalId()
      check(
        proposals.has(pid) &&
          (res['outcome'] === undefined || res['outcome'] === 'deferred') &&
          (res['status'] === undefined || res['status'] === 'deferred' || res['status'] === 'pending') &&
          res['record_id'] === undefined &&
          res['record_rev'] === undefined &&
          pinEvs.length === 0,
        `owner_action ${oa.owner_action_id} (defer) result mismatch`,
      )
    } else if (oa.action === 'reopen') {
      const pid = resolveReceiptProposalId()
      const p = proposals.get(pid)
      check(
        p !== undefined &&
          p.origin === 'owner_reopen' &&
          p.owner_action_id === oa.owner_action_id &&
          p.owner_initiated_by === oa.reviewer &&
          p.reopened_from !== undefined,
        `owner_action ${oa.owner_action_id} (reopen) disagrees with proposal ${pid}`,
      )
      if (rawTargetObj !== undefined && rawTargetObj['proposal_id'] !== undefined) {
        check(
          rawTargetObj['proposal_id'] === p.reopened_from.proposal_id &&
            (rawTargetObj['candidate_rev'] === undefined ||
              rawTargetObj['candidate_rev'] === p.reopened_from.candidate_rev),
          `owner_action ${oa.owner_action_id} (reopen) target mismatch`,
        )
      }
      if (res['source_proposal_id'] !== undefined) {
        check(
          res['source_proposal_id'] === p.reopened_from.proposal_id,
          `owner_action ${oa.owner_action_id} (reopen) result.source_proposal_id mismatch`,
        )
      }
      if (res['reopened_from'] !== undefined) {
        const rf = res['reopened_from']
        const matchesStr = typeof rf === 'string' && rf === p.reopened_from.proposal_id
        const matchesObj =
          isPlainObject(rf) &&
          rf['proposal_id'] === p.reopened_from.proposal_id &&
          rf['candidate_rev'] === p.reopened_from.candidate_rev
        check(
          matchesStr || matchesObj,
          `owner_action ${oa.owner_action_id} (reopen) result.reopened_from mismatch`,
        )
      }
      check(
        (res['candidate_rev'] === undefined || res['candidate_rev'] === 1) &&
          (res['status'] === undefined || res['status'] === 'pending') &&
          res['outcome'] === undefined &&
          res['record_id'] === undefined &&
          res['record_rev'] === undefined &&
          pinEvs.length === 0,
        `owner_action ${oa.owner_action_id} (reopen) result mismatch`,
      )
    } else if (oa.action === 'correct') {
      const pid = resolveReceiptProposalId()
      const p = proposals.get(pid)
      check(
        p !== undefined &&
          p.origin === 'owner_correct' &&
          p.owner_action_id === oa.owner_action_id &&
          p.owner_initiated_by === oa.reviewer &&
          p.corrected_from !== undefined,
        `owner_action ${oa.owner_action_id} (correct) disagrees with proposal ${pid}`,
      )
      if (oaTargetRef !== undefined) {
        check(
          oaTargetRef.id === p.corrected_from.id && oaTargetRef.rev === p.corrected_from.rev,
          `owner_action ${oa.owner_action_id} (correct) target mismatch`,
        )
      }
      check(
        (res['target_id'] === undefined || res['target_id'] === p.corrected_from.id) &&
          (res['target_rev'] === undefined || res['target_rev'] === p.corrected_from.rev) &&
          (res['candidate_rev'] === undefined || res['candidate_rev'] === 1) &&
          (res['status'] === undefined || res['status'] === 'pending') &&
          res['outcome'] === undefined &&
          pinEvs.length === 0,
        `owner_action ${oa.owner_action_id} (correct) result mismatch`,
      )
    } else if (oa.action === 'withdraw') {
      const pid = resolveReceiptProposalId()
      const p = proposals.get(pid)
      check(
        p !== undefined &&
          p.origin === 'owner_withdraw' &&
          p.status === 'approved' &&
          p.owner_action_id === oa.owner_action_id &&
          p.owner_initiated_by === oa.reviewer &&
          p.reviewer === oa.reviewer &&
          p.resulting_record_id !== undefined &&
          p.resulting_rev !== undefined,
        `owner_action ${oa.owner_action_id} (withdraw) disagrees with proposal ${pid}`,
      )
      const rec = rows.get(refStr(p.resulting_record_id, p.resulting_rev))
      check(
        rec !== undefined && rec.status === 'withdrawn' && rec.withdrawal_proposal_id === p.id,
        `owner_action ${oa.owner_action_id} (withdraw) disagrees with target record`,
      )
      if (oaTargetRef !== undefined) {
        check(
          oaTargetRef.id === rec.id && oaTargetRef.rev === rec.rev,
          `owner_action ${oa.owner_action_id} (withdraw) target mismatch`,
        )
      }
      check(
        pinEvs.length <= 1 &&
          (pinEvs.length === 0 ||
            (pinEvs[0]!.action === 'auto_unpin_on_withdraw' &&
              pinEvs[0]!.id === rec.id &&
              pinEvs[0]!.rev === rec.rev)),
        `owner_action ${oa.owner_action_id} (withdraw) pin_history mismatch`,
      )
      check(
        (res['proposal_status'] === undefined || res['proposal_status'] === 'approved') &&
          (res['record_id'] === undefined || res['record_id'] === rec.id) &&
          (res['record_rev'] === undefined || res['record_rev'] === rec.rev) &&
          (res['record_status'] === undefined || res['record_status'] === 'withdrawn') &&
          (res['status'] === undefined || res['status'] === 'withdrawn') &&
          (res['pinned'] === undefined || res['pinned'] === null) &&
          (res['pin_cleared'] === undefined || res['pin_cleared'] === (pinEvs.length === 1)),
        `owner_action ${oa.owner_action_id} (withdraw) result mismatch`,
      )
    } else if (oa.action === 'pin') {
      check(
        state.space === 'project' &&
          pinEvs.length === 1 &&
          pinEvs[0]!.action === 'pin' &&
          oa.proposal_id === undefined &&
          res['proposal_id'] === undefined,
        `owner_action ${oa.owner_action_id} (pin) missing matching pin_history event`,
      )
      const ev = pinEvs[0]!
      const rec = rows.get(refStr(ev.id, ev.rev))
      check(
        rec !== undefined &&
          Boolean(rec.confirmed_at) &&
          rec.kind !== 'preference' &&
          rec.kind !== 'working_plan',
        `owner_action ${oa.owner_action_id} (pin) references invalid historical target`,
      )
      if (oaTargetRef !== undefined) {
        check(
          oaTargetRef.id === ev.id && oaTargetRef.rev === ev.rev,
          `owner_action ${oa.owner_action_id} (pin) target mismatch`,
        )
      }
      if (Object.hasOwn(res, 'pinned') && res['pinned'] !== undefined) {
        check(
          isExactRefMatch(res['pinned'], ev.id, ev.rev),
          `owner_action ${oa.owner_action_id} (pin) result.pinned disagrees with pin event`,
        )
      }
      if (res['target_ref'] !== undefined) {
        check(
          isExactRefMatch(res['target_ref'], ev.id, ev.rev),
          `owner_action ${oa.owner_action_id} (pin) result.target_ref mismatch`,
        )
      }
      check(
        (res['id'] === undefined || res['id'] === ev.id) &&
          (res['rev'] === undefined || res['rev'] === ev.rev) &&
          (res['record_id'] === undefined || res['record_id'] === ev.id) &&
          (res['record_rev'] === undefined || res['record_rev'] === ev.rev),
        `owner_action ${oa.owner_action_id} (pin) result record reference mismatch`,
      )
    } else if (oa.action === 'unpin') {
      check(
        state.space === 'project' &&
          pinEvs.length === 1 &&
          pinEvs[0]!.action === 'unpin' &&
          oa.proposal_id === undefined &&
          res['proposal_id'] === undefined,
        `owner_action ${oa.owner_action_id} (unpin) missing matching pin_history event`,
      )
      const ev = pinEvs[0]!
      if (oaTargetRef !== undefined) {
        check(
          oaTargetRef.id === ev.id && oaTargetRef.rev === ev.rev,
          `owner_action ${oa.owner_action_id} (unpin) target mismatch`,
        )
      }
      if (res['unpinned_ref'] !== undefined) {
        check(
          isExactRefMatch(res['unpinned_ref'], ev.id, ev.rev),
          `owner_action ${oa.owner_action_id} (unpin) result.unpinned_ref mismatch`,
        )
      }
      check(
        (res['pinned'] === undefined || res['pinned'] === null) &&
          (res['id'] === undefined || res['id'] === ev.id) &&
          (res['rev'] === undefined || res['rev'] === ev.rev),
        `owner_action ${oa.owner_action_id} (unpin) result mismatch`,
      )
    } else if (oa.action === 'batch') {
      check(oa.proposal_id === undefined, `owner_action ${oa.owner_action_id} (batch) must not set proposal_id`)
      const expectedUnpins = new Set<string>()
      if (res['results'] !== undefined) {
        check(
          Array.isArray(res['results']) && res['results'].length > 0,
          `owner_action ${oa.owner_action_id} (batch) result.results must be a non-empty array`,
        )
        for (const item of res['results'] as unknown[]) {
          check(isPlainObject(item) && typeof item['proposal_id'] === 'string', `Invalid batch item in ${oa.owner_action_id}`)
          const p = proposals.get(item['proposal_id'])
          check(p !== undefined, `owner_action ${oa.owner_action_id} (batch) references missing proposal`)
          check(
            item['candidate_rev'] === undefined || item['candidate_rev'] === p.candidate_rev,
            `owner_action ${oa.owner_action_id} (batch) candidate_rev mismatch`,
          )
          if (item['outcome'] === 'approved') {
            check(
              item['ok'] !== false &&
                p.status === 'approved' &&
                p.reviewer === oa.reviewer &&
                (p.origin ?? 'agent_propose') !== 'owner_withdraw' &&
                p.resulting_record_id !== undefined &&
                p.resulting_rev !== undefined &&
                item['record_id'] === p.resulting_record_id &&
                item['record_rev'] === p.resulting_rev,
              `owner_action ${oa.owner_action_id} (batch) approved item disagrees with proposal ${p.id}`,
            )
            if (p.target_record_id !== undefined && p.target_expected_rev !== undefined) {
              const evAct =
                p.change.action === 'withdraw' ? 'auto_unpin_on_withdraw' : 'auto_unpin_on_supersede'
              expectedUnpins.add(`${evAct}:${p.target_record_id}@${p.target_expected_rev}`)
            }
          } else if (item['outcome'] === 'rejected') {
            check(
              item['ok'] !== false &&
                p.status === 'rejected' &&
                p.reviewer === oa.reviewer &&
                item['record_id'] === undefined &&
                item['record_rev'] === undefined,
              `owner_action ${oa.owner_action_id} (batch) rejected item disagrees with proposal ${p.id}`,
            )
          } else if (item['outcome'] === 'deferred') {
            check(
              item['record_id'] === undefined && item['record_rev'] === undefined,
              `owner_action ${oa.owner_action_id} (batch) deferred item invalid`,
            )
          } else {
            throw new Error(`owner_action ${oa.owner_action_id} (batch) unsupported outcome`)
          }
        }
        for (const ev of pinEvs) {
          check(
            (ev.action === 'auto_unpin_on_supersede' || ev.action === 'auto_unpin_on_withdraw') &&
              expectedUnpins.has(`${ev.action}:${ev.id}@${ev.rev}`),
            `owner_action ${oa.owner_action_id} (batch) pin_history mismatch`,
          )
        }
      } else {
        for (const ev of pinEvs) {
          check(
            ev.action === 'auto_unpin_on_supersede' || ev.action === 'auto_unpin_on_withdraw',
            `owner_action ${oa.owner_action_id} (batch) unexpected pin_history event`,
          )
        }
      }
    }
  }
}

// ---------------- Deterministic Canonical Shape Helpers ----------------

function canonicalizeConditionsObject(cond: Conditions | undefined): Conditions | undefined {
  if (cond === undefined) return undefined
  const out: Record<string, string | number | boolean> = {}
  for (const k of Object.keys(cond).sort()) {
    const v = cond[k]
    if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

function canonicalizeContributor(c: ContributorEntry): ContributorEntry {
  return {
    actor_id: c.actor_id,
    host: c.host,
    instance: c.instance,
    producer: c.producer,
    basis: c.basis,
    root_source_ids: [...c.root_source_ids],
    timestamp: c.timestamp,
  }
}

function canonicalizeSanitizedChange(c: SanitizedChange): SanitizedChange {
  const cond = canonicalizeConditionsObject(c.conditions)
  return {
    kind: c.kind,
    stage: c.stage,
    topic: c.topic,
    ...(cond !== undefined ? { conditions: cond } : {}),
    text: c.text,
    basis: c.basis,
    root_source_ids: [...c.root_source_ids],
    ...(c.replaces !== undefined ? { replaces: { id: c.replaces.id, rev: c.replaces.rev } } : {}),
    ...(c.next_step !== undefined ? { next_step: c.next_step } : {}),
    ...(c.linked_event_id !== undefined ? { linked_event_id: c.linked_event_id } : {}),
    ...(c.action !== undefined ? { action: c.action } : {}),
    ...(c.participants !== undefined ? { participants: [...c.participants] } : {}),
    ...(c.event_time !== undefined ? { event_time: c.event_time } : {}),
    ...(c.firsthand !== undefined ? { firsthand: c.firsthand } : {}),
    ...(c.based_on !== undefined
      ? { based_on: c.based_on.map((r) => ({ id: r.id, rev: r.rev })) }
      : {}),
    ...(c.change_reason !== undefined ? { change_reason: c.change_reason } : {}),
    ...(c.valid_until !== undefined ? { valid_until: c.valid_until } : {}),
  }
}

function canonicalizeRecordEntry(r: RecordEntry): RecordEntry {
  const extra = r as RecordEntry & {
    readonly owner_reason?: string
    readonly owner_patch?: OwnerPatch
    readonly migrated_from_schema?: '0.1'
  }
  return {
    id: r.id,
    rev: r.rev,
    space: r.space,
    ...(r.project_id !== undefined ? { project_id: r.project_id } : {}),
    ...(r.owner_actor_id !== undefined ? { owner_actor_id: r.owner_actor_id } : {}),
    kind: r.kind,
    stage: r.stage,
    status: r.status,
    topic: r.topic,
    conditions: canonicalizeConditionsObject(r.conditions) ?? {},
    ...(r.conclusion_category !== undefined ? { conclusion_category: r.conclusion_category } : {}),
    ...(r.conclusion_key !== undefined ? { conclusion_key: r.conclusion_key } : {}),
    ...(r.working_plan_key !== undefined ? { working_plan_key: r.working_plan_key } : {}),
    text: r.text,
    basis: r.basis,
    supporting_bases: [...r.supporting_bases],
    root_source_ids: [...r.root_source_ids],
    ...(r.next_step !== undefined ? { next_step: r.next_step } : {}),
    ...(r.linked_event_id !== undefined ? { linked_event_id: r.linked_event_id } : {}),
    ...(r.replaces !== undefined ? { replaces: { id: r.replaces.id, rev: r.replaces.rev } } : {}),
    ...(r.scope_upgraded !== undefined ? { scope_upgraded: r.scope_upgraded } : {}),
    actor_id: r.actor_id,
    host: r.host,
    instance: r.instance,
    producer: r.producer,
    created_at: r.created_at,
    updated_at: r.updated_at,
    contributors: r.contributors.map(canonicalizeContributor),
    ...(r.participants !== undefined ? { participants: [...r.participants] } : {}),
    ...(r.event_time !== undefined ? { event_time: r.event_time } : {}),
    ...(r.firsthand !== undefined ? { firsthand: r.firsthand } : {}),
    ...(r.based_on !== undefined
      ? { based_on: r.based_on.map((refItem) => ({ id: refItem.id, rev: refItem.rev })) }
      : {}),
    ...(r.change_reason !== undefined ? { change_reason: r.change_reason } : {}),
    ...(r.valid_until !== undefined ? { valid_until: r.valid_until } : {}),
    ...(r.plan_closed !== undefined ? { plan_closed: r.plan_closed } : {}),
    ...(r.plan_action !== undefined ? { plan_action: r.plan_action } : {}),
    ...(r.owner_edit !== undefined ? { owner_edit: r.owner_edit } : {}),
    ...(r.owner_action_id !== undefined ? { owner_action_id: r.owner_action_id } : {}),
    ...(extra.owner_reason !== undefined ? { owner_reason: extra.owner_reason } : {}),
    ...(extra.owner_patch !== undefined
      ? {
          owner_patch: {
            text: extra.owner_patch.text,
            basis: extra.owner_patch.basis,
            root_source_ids: [...extra.owner_patch.root_source_ids],
          },
        }
      : {}),
    ...(r.corrected_from !== undefined
      ? {
          corrected_from: {
            id: r.corrected_from.id,
            rev: r.corrected_from.rev,
            ...(r.corrected_from.proposal_id !== undefined
              ? { proposal_id: r.corrected_from.proposal_id }
              : {}),
          },
        }
      : {}),
    ...(extra.migrated_from_schema !== undefined
      ? { migrated_from_schema: extra.migrated_from_schema }
      : {}),
    ...(r.operation_id !== undefined ? { operation_id: r.operation_id } : {}),
    ...(r.proposal_id !== undefined ? { proposal_id: r.proposal_id } : {}),
    ...(r.confirmed_at !== undefined ? { confirmed_at: r.confirmed_at } : {}),
    ...(r.reviewer !== undefined ? { reviewer: r.reviewer } : {}),
    ...(r.review_note !== undefined ? { review_note: r.review_note } : {}),
    ...(r.superseded_by !== undefined
      ? { superseded_by: { id: r.superseded_by.id, rev: r.superseded_by.rev } }
      : {}),
    ...(r.superseded_at !== undefined ? { superseded_at: r.superseded_at } : {}),
    ...(r.supersede_reason !== undefined ? { supersede_reason: r.supersede_reason } : {}),
    ...(r.withdrawn_at !== undefined ? { withdrawn_at: r.withdrawn_at } : {}),
    ...(r.withdrawn_by !== undefined ? { withdrawn_by: r.withdrawn_by } : {}),
    ...(r.withdrawn_reason !== undefined ? { withdrawn_reason: r.withdrawn_reason } : {}),
    ...(r.withdrawal_proposal_id !== undefined
      ? { withdrawal_proposal_id: r.withdrawal_proposal_id }
      : {}),
  } as RecordEntry
}

function canonicalizeProposalEntry(p: ProposalEntry): ProposalEntry {
  const extra = p as ProposalEntry & {
    readonly reopened_as_proposal_id?: string
    readonly owner_edit?: boolean
  }
  return {
    id: p.id,
    origin: p.origin ?? 'agent_propose',
    ...(extra.reopened_as_proposal_id !== undefined
      ? { reopened_as_proposal_id: extra.reopened_as_proposal_id }
      : {}),
    candidate_rev: p.candidate_rev,
    status: p.status,
    space: p.space,
    ...(p.project_id !== undefined ? { project_id: p.project_id } : {}),
    ...(p.owner_actor_id !== undefined ? { owner_actor_id: p.owner_actor_id } : {}),
    ...(p.target_record_id !== undefined ? { target_record_id: p.target_record_id } : {}),
    ...(p.target_expected_rev !== undefined ? { target_expected_rev: p.target_expected_rev } : {}),
    conclusion_category: p.conclusion_category,
    ...(p.conclusion_key !== undefined ? { conclusion_key: p.conclusion_key } : {}),
    change: canonicalizeSanitizedChange(p.change),
    scope_upgraded: p.scope_upgraded,
    reasons: [...p.reasons],
    actor_id: p.actor_id,
    host: p.host,
    instance: p.instance,
    producer: p.producer,
    ...(p.operation_id !== undefined ? { operation_id: p.operation_id } : {}),
    ...(p.owner_action_id !== undefined ? { owner_action_id: p.owner_action_id } : {}),
    ...(p.owner_initiated_by !== undefined ? { owner_initiated_by: p.owner_initiated_by } : {}),
    ...(p.owner_initiated_at !== undefined ? { owner_initiated_at: p.owner_initiated_at } : {}),
    ...(p.owner_reason !== undefined ? { owner_reason: p.owner_reason } : {}),
    ...(extra.owner_edit !== undefined ? { owner_edit: extra.owner_edit } : {}),
    ...(p.reopened_from !== undefined
      ? {
          reopened_from: {
            proposal_id: p.reopened_from.proposal_id,
            candidate_rev: p.reopened_from.candidate_rev,
          },
        }
      : {}),
    ...(p.corrected_from !== undefined
      ? {
          corrected_from: {
            id: p.corrected_from.id,
            rev: p.corrected_from.rev,
            ...(p.corrected_from.proposal_id !== undefined
              ? { proposal_id: p.corrected_from.proposal_id }
              : {}),
          },
        }
      : {}),
    ...(p.owner_patch !== undefined
      ? {
          owner_patch: {
            text: p.owner_patch.text,
            basis: p.owner_patch.basis,
            root_source_ids: [...p.owner_patch.root_source_ids],
          },
        }
      : {}),
    ...(p.migrated_from_schema !== undefined
      ? { migrated_from_schema: p.migrated_from_schema }
      : {}),
    created_at: p.created_at,
    updated_at: p.updated_at,
    supporting_bases: [...p.supporting_bases],
    contributors: p.contributors.map(canonicalizeContributor),
    ...(p.reviewed_at !== undefined ? { reviewed_at: p.reviewed_at } : {}),
    ...(p.reviewer !== undefined ? { reviewer: p.reviewer } : {}),
    ...(p.review_note !== undefined ? { review_note: p.review_note } : {}),
    ...(p.resulting_record_id !== undefined ? { resulting_record_id: p.resulting_record_id } : {}),
    ...(p.resulting_rev !== undefined ? { resulting_rev: p.resulting_rev } : {}),
  } as ProposalEntry
}

function sortKeysDeep(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(sortKeysDeep)
  const obj = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k]
    if (v !== undefined) {
      out[k] = sortKeysDeep(v)
    }
  }
  return out
}

function canonicalizePartitionState(state: PartitionState): PartitionState {
  const sortedOpKeys = Object.keys(state.operations).sort()
  const operations: Record<string, OperationReceipt> = {}
  for (const k of sortedOpKeys) {
    const op = state.operations[k]!
    const res = op.result
    operations[k] = {
      operation_id: op.operation_id,
      actor_id: op.actor_id,
      host: op.host,
      instance: op.instance,
      recorded_at: op.recorded_at,
      payload_hash: op.payload_hash,
      result: {
        status: res.status,
        ...(res.id !== undefined ? { id: res.id } : {}),
        ...(res.rev !== undefined ? { rev: res.rev } : {}),
        ...(res.candidate_rev !== undefined ? { candidate_rev: res.candidate_rev } : {}),
        reasons: [...res.reasons],
        ...(res.message !== undefined ? { message: res.message } : {}),
      },
    }
  }

  const sortedOaKeys = Object.keys(state.owner_actions).sort()
  const ownerActions: Record<string, OwnerActionReceipt> = {}
  for (const k of sortedOaKeys) {
    const oa = state.owner_actions[k]! as OwnerActionReceipt & {
      readonly target?: Record<string, unknown>
    }
    ownerActions[k] = {
      owner_action_id: oa.owner_action_id,
      reviewer: oa.reviewer,
      owner_operation_id: oa.owner_operation_id,
      action: oa.action,
      recorded_at: oa.recorded_at,
      payload_hash: oa.payload_hash,
      committed_partition_rev: oa.committed_partition_rev,
      ...(oa.reason !== undefined ? { reason: oa.reason } : {}),
      ...(oa.target_ref !== undefined
        ? { target_ref: { id: oa.target_ref.id, rev: oa.target_ref.rev } }
        : {}),
      ...(oa.target !== undefined
        ? { target: sortKeysDeep(oa.target) as Record<string, unknown> }
        : {}),
      ...(oa.proposal_id !== undefined ? { proposal_id: oa.proposal_id } : {}),
      result: sortKeysDeep(oa.result) as Readonly<Record<string, unknown>>,
    } as OwnerActionReceipt
  }

  if (state.space === 'project') {
    const rawPinned = state.pinned as
      | (RecordRef & {
          readonly pinned_at?: string
          readonly pinned_by?: string
          readonly owner_action_id?: string
        })
      | null
      | undefined
    const pinned =
      rawPinned === null || rawPinned === undefined
        ? null
        : {
            id: rawPinned.id,
            rev: rawPinned.rev,
            ...(rawPinned.pinned_at !== undefined ? { pinned_at: rawPinned.pinned_at } : {}),
            ...(rawPinned.pinned_by !== undefined ? { pinned_by: rawPinned.pinned_by } : {}),
            ...(rawPinned.owner_action_id !== undefined
              ? { owner_action_id: rawPinned.owner_action_id }
              : {}),
          }
    const pinHistory: PinAuditEvent[] = (state.pin_history ?? []).map((ev) => {
      const extraEv = ev as PinAuditEvent & { readonly recorded_at?: string }
      return {
        action: ev.action,
        id: ev.id,
        rev: ev.rev,
        owner_action_id: ev.owner_action_id,
        ...(ev.reviewer !== undefined ? { reviewer: ev.reviewer } : {}),
        ...(ev.timestamp !== undefined ? { timestamp: ev.timestamp } : {}),
        ...(extraEv.recorded_at !== undefined ? { recorded_at: extraEv.recorded_at } : {}),
        ...(ev.reason !== undefined ? { reason: ev.reason } : {}),
      } as PinAuditEvent
    })

    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: state.project_id,
      partition_rev: state.partition_rev,
      next_record_seq: state.next_record_seq,
      next_proposal_seq: state.next_proposal_seq,
      records: state.records.map(canonicalizeRecordEntry),
      proposals: state.proposals.map(canonicalizeProposalEntry),
      operations,
      owner_actions: ownerActions,
      pinned,
      pin_history: pinHistory,
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    space: state.space,
    ...(state.space === 'personal' ? { owner_actor_id: state.owner_actor_id } : {}),
    partition_rev: state.partition_rev,
    next_record_seq: state.next_record_seq,
    next_proposal_seq: state.next_proposal_seq,
    records: state.records.map(canonicalizeRecordEntry),
    proposals: state.proposals.map(canonicalizeProposalEntry),
    operations,
    owner_actions: ownerActions,
  }
}

function canonicalizeExportBundle(bundle: ExportBundle): ExportBundle {
  const projectIds = [...bundle.scopes.project_ids].sort()
  const personalIds = [...bundle.scopes.personal_actor_ids].sort()
  const projectMetaById = new Map<string, ExportedProjectMeta>()
  for (const meta of bundle.projects) {
    projectMetaById.set(
      meta.project_id,
      meta.display_name !== undefined
        ? { project_id: meta.project_id, display_name: meta.display_name }
        : { project_id: meta.project_id },
    )
  }

  const projects: ExportedProjectMeta[] = projectIds.map((pid) => projectMetaById.get(pid)!)
  const projectPartitions: Record<string, PartitionState> = {}
  for (const pid of projectIds) {
    projectPartitions[pid] = canonicalizePartitionState(bundle.partitions.projects[pid]!)
  }
  const personalPartitions: Record<string, PartitionState> = {}
  for (const aid of personalIds) {
    personalPartitions[aid] = canonicalizePartitionState(bundle.partitions.personal[aid]!)
  }

  return {
    schema_version: SCHEMA_VERSION,
    exported_at: bundle.exported_at,
    scopes: {
      global: bundle.scopes.global,
      project_ids: projectIds,
      personal_actor_ids: personalIds,
    },
    projects,
    partitions: {
      ...(bundle.partitions.global !== undefined
        ? { global: canonicalizePartitionState(bundle.partitions.global) }
        : {}),
      projects: projectPartitions,
      personal: personalPartitions,
    },
  }
}

function partitionsOfBundle(bundle: ExportBundle): Array<[PartitionKey, PartitionState]> {
  const result: Array<[PartitionKey, PartitionState]> = []
  if (bundle.partitions.global) {
    result.push([{ space: 'global' }, bundle.partitions.global])
  }
  for (const project_id of bundle.scopes.project_ids) {
    result.push([{ space: 'project', project_id }, bundle.partitions.projects[project_id]!])
  }
  for (const actor_id of bundle.scopes.personal_actor_ids) {
    result.push([{ space: 'personal', actor_id }, bundle.partitions.personal[actor_id]!])
  }
  return result
}

/**
 * Strictly validates a legacy `'0.1'` bundle WITHOUT mutating `raw`.
 * Rejects `'0.1.5'` bundles as well as `'0.1'` bundles polluted with `'0.1.5'` fields.
 */
export function validateLegacyV01Bundle(raw: unknown): LegacyV01BundleValidationResult {
  try {
    checkMapKeys(raw)
    const parsed = legacyBundleSchema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, message: 'Invalid or unsupported legacy portable v0.1 bundle' }
    }
    const data = parsed.data
    const { scopes, projects, partitions } = data
    check(
      scopes.global || scopes.project_ids.length > 0 || scopes.personal_actor_ids.length > 0,
      'No scope selected',
    )
    check(scopes.global === Boolean(partitions.global), 'Global scope mismatch')
    checkIds(scopes.project_ids, Object.keys(partitions.projects))
    checkIds(
      scopes.project_ids,
      projects.map((p) => p.project_id),
    )
    checkIds(scopes.personal_actor_ids, Object.keys(partitions.personal))

    // Upgrade a detached clone in memory to verify full semantic referential integrity
    const upgradedGlobal = partitions.global
      ? upgradeLegacyV01PartitionState(partitions.global, { space: 'global' })
      : undefined
    const upgradedProjects: Record<string, PartitionState> = {}
    for (const pid of scopes.project_ids) {
      upgradedProjects[pid] = upgradeLegacyV01PartitionState(partitions.projects[pid], {
        space: 'project',
        project_id: pid,
      })
    }
    const upgradedPersonal: Record<string, PartitionState> = {}
    for (const aid of scopes.personal_actor_ids) {
      upgradedPersonal[aid] = upgradeLegacyV01PartitionState(partitions.personal[aid], {
        space: 'personal',
        actor_id: aid,
      })
    }

    const upgradedBundle: ExportBundle = {
      schema_version: SCHEMA_VERSION,
      exported_at: data.exported_at,
      scopes: {
        global: scopes.global,
        project_ids: [...scopes.project_ids],
        personal_actor_ids: [...scopes.personal_actor_ids],
      },
      projects: projects.map((p) =>
        p.display_name !== undefined
          ? { project_id: p.project_id, display_name: p.display_name }
          : { project_id: p.project_id },
      ),
      partitions: {
        ...(upgradedGlobal !== undefined ? { global: upgradedGlobal } : {}),
        projects: upgradedProjects,
        personal: upgradedPersonal,
      },
    }

    for (const [key, state] of partitionsOfBundle(upgradedBundle)) {
      checkV015Partition(state, key)
    }

    return { ok: true, bundle: structuredClone(raw) as Record<string, unknown> }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid legacy portable v0.1 bundle',
    }
  }
}

/**
 * Validates a `'0.1.5'` bundle (or upgrades a valid legacy `'0.1'` bundle cleanly in memory
 * without mutating `raw`), returning a detached, deterministically ordered `'0.1.5'` `ExportBundle`.
 */
export function validateBundle(raw: unknown): BundleValidationResult {
  try {
    checkMapKeys(raw)
    if (!isPlainObject(raw)) {
      return { ok: false, message: 'Portable bundle must be a JSON object' }
    }

    if (raw['schema_version'] === '0.1') {
      const legacyCheck = validateLegacyV01Bundle(raw)
      if (!legacyCheck.ok) {
        return { ok: false, message: legacyCheck.message }
      }
      const legacyParsed = legacyBundleSchema.parse(raw)
      const upgradedGlobal = legacyParsed.partitions.global
        ? upgradeLegacyV01PartitionState(legacyParsed.partitions.global, { space: 'global' })
        : undefined
      const upgradedProjects: Record<string, PartitionState> = {}
      for (const pid of legacyParsed.scopes.project_ids) {
        upgradedProjects[pid] = upgradeLegacyV01PartitionState(
          legacyParsed.partitions.projects[pid],
          { space: 'project', project_id: pid },
        )
      }
      const upgradedPersonal: Record<string, PartitionState> = {}
      for (const aid of legacyParsed.scopes.personal_actor_ids) {
        upgradedPersonal[aid] = upgradeLegacyV01PartitionState(
          legacyParsed.partitions.personal[aid],
          { space: 'personal', actor_id: aid },
        )
      }
      const upgradedBundle = canonicalizeExportBundle({
        schema_version: SCHEMA_VERSION,
        exported_at: legacyParsed.exported_at,
        scopes: {
          global: legacyParsed.scopes.global,
          project_ids: [...legacyParsed.scopes.project_ids],
          personal_actor_ids: [...legacyParsed.scopes.personal_actor_ids],
        },
        projects: legacyParsed.projects.map((p) =>
          p.display_name !== undefined
            ? { project_id: p.project_id, display_name: p.display_name }
            : { project_id: p.project_id },
        ),
        partitions: {
          ...(upgradedGlobal !== undefined ? { global: upgradedGlobal } : {}),
          projects: upgradedProjects,
          personal: upgradedPersonal,
        },
      })
      for (const [key, state] of partitionsOfBundle(upgradedBundle)) {
        checkV015Partition(state, key)
      }
      return { ok: true, bundle: upgradedBundle }
    }

    const parsed = v015BundleSchema.safeParse(raw)
    if (!parsed.success) {
      return { ok: false, message: 'Invalid or unsupported portable v0.1.5 bundle' }
    }

    const rawBundle = parsed.data as unknown as ExportBundle
    const { scopes, projects, partitions: data } = rawBundle
    check(
      scopes.global || scopes.project_ids.length > 0 || scopes.personal_actor_ids.length > 0,
      'No scope selected',
    )
    check(scopes.global === Boolean(data.global), 'Global scope mismatch')
    checkIds(scopes.project_ids, Object.keys(data.projects))
    checkIds(
      scopes.project_ids,
      projects.map((p) => p.project_id),
    )
    checkIds(scopes.personal_actor_ids, Object.keys(data.personal))

    const bundle = canonicalizeExportBundle(rawBundle)
    for (const [key, state] of partitionsOfBundle(bundle)) {
      checkV015Partition(state, key)
    }
    return { ok: true, bundle }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid portable bundle',
    }
  }
}

function sanitizePartitionForExport(state: PartitionState): PartitionState {
  const operations = Object.fromEntries(
    Object.entries(state.operations).map(([k, receipt]) => {
      const { review_url: _localUrl, ...cleanResult } = receipt.result
      return [k, { ...receipt, result: cleanResult }]
    }),
  )
  const proposals = state.proposals.map((p) => ({
    ...p,
    origin: p.origin ?? 'agent_propose',
  }))
  return canonicalizePartitionState({
    ...state,
    proposals,
    operations,
  })
}

function isStorePortV2(store: StorePort): store is StorePortV2 {
  return (
    'openReadSnapshot' in store &&
    typeof (store as Partial<StorePortV2>).openReadSnapshot === 'function'
  )
}

const selectionSchema = z.strictObject({
  project_id: id.optional(),
  include_global: z.boolean().optional(),
  include_personal_actor_id: id.optional(),
})

export async function exportBundle(
  store: StorePort,
  selection: ExportScopeSelection,
  now: string,
): Promise<ExportBundle> {
  checkMapKeys(selection)
  const parsed = selectionSchema.safeParse(selection)
  check(parsed.success, 'Invalid export selection')
  check(text.safeParse(now).success, 'Invalid export timestamp')

  const { project_id, include_global, include_personal_actor_id: actor_id } = parsed.data
  check(Boolean(include_global || project_id || actor_id), 'No scope selected')

  const keysToRead: PartitionKey[] = []
  if (include_global) keysToRead.push({ space: 'global' })
  if (project_id) keysToRead.push({ space: 'project', project_id })
  if (actor_id) keysToRead.push({ space: 'personal', actor_id })

  return await store.runExclusive(async () => {
    const projects: Record<string, PartitionState> = {}
    const personal: Record<string, PartitionState> = {}
    const metadata: ExportedProjectMeta[] = []
    let globalState: PartitionState | undefined

    if (isStorePortV2(store)) {
      const snap = await store.openReadSnapshot(keysToRead, { readAt: now })
      try {
        if (project_id) {
          const regProject =
            Object.hasOwn(snap.registry.projects, project_id)
              ? snap.registry.projects[project_id]
              : undefined
          const hasDiskFile =
            regProject !== undefined ||
            (await store.listPartitions()).some(
              (k) => k.space === 'project' && k.project_id === project_id,
            )
          check(hasDiskFile, 'Unknown project')
          const label = regProject?.display_name
          metadata.push(
            label !== undefined && text.safeParse(label).success
              ? { project_id, display_name: label }
              : { project_id },
          )
          projects[project_id] = sanitizePartitionForExport(
            snap.getPartition({ space: 'project', project_id })!.state,
          )
        }
        if (actor_id) {
          personal[actor_id] = sanitizePartitionForExport(
            snap.getPartition({ space: 'personal', actor_id })!.state,
          )
        }
        if (include_global) {
          globalState = sanitizePartitionForExport(
            snap.getPartition({ space: 'global' })!.state,
          )
        }
      } finally {
        snap.release()
      }
    } else {
      if (project_id) {
        const registry = await store.loadRegistry()
        const regProject =
          Object.hasOwn(registry.projects, project_id) ? registry.projects[project_id] : undefined
        check(
          regProject ||
            (await store.listPartitions()).some(
              (k) => k.space === 'project' && k.project_id === project_id,
            ),
          'Unknown project',
        )
        const label = regProject?.display_name
        metadata.push(
          label !== undefined && text.safeParse(label).success
            ? { project_id, display_name: label }
            : { project_id },
        )
        projects[project_id] = sanitizePartitionForExport(
          await store.loadPartition({ space: 'project', project_id }),
        )
      }
      if (actor_id) {
        personal[actor_id] = sanitizePartitionForExport(
          await store.loadPartition({ space: 'personal', actor_id }),
        )
      }
      if (include_global) {
        globalState = sanitizePartitionForExport(await store.loadPartition({ space: 'global' }))
      }
    }

    const validated = validateBundle({
      schema_version: SCHEMA_VERSION,
      exported_at: now,
      scopes: {
        global: Boolean(include_global),
        project_ids: Object.keys(projects),
        personal_actor_ids: Object.keys(personal),
      },
      projects: metadata,
      partitions: {
        ...(globalState !== undefined ? { global: globalState } : {}),
        projects,
        personal,
      },
    })
    if (!validated.ok) throw new Error(validated.message)
    return validated.bundle
  })
}

function summarizePartitionForManifest(
  key: PartitionKey,
  state: PartitionState,
): PortableManifestPartitionSummary {
  const recCounts = { normal: 0, confirmed: 0, superseded: 0, withdrawn: 0 }
  for (const r of state.records) {
    recCounts[r.status] += 1
  }
  const propCounts = { pending: 0, approved: 0, rejected: 0 }
  for (const p of state.proposals) {
    propCounts[p.status] += 1
  }
  const canonicalKey: PartitionKey =
    key.space === 'global'
      ? { space: 'global' }
      : key.space === 'project'
        ? { space: 'project', project_id: key.project_id }
        : { space: 'personal', actor_id: key.actor_id }

  return {
    partition_key: canonicalKey,
    partition_rev: state.partition_rev,
    record_versions: state.records.length,
    record_statuses: recCounts,
    proposal_statuses: propCounts,
    operations: Object.keys(state.operations).length,
    owner_actions: Object.keys(state.owner_actions).length,
    pin_events: key.space === 'project' ? (state.pin_history?.length ?? 0) : 0,
  }
}

export async function exportPortablePackage(
  store: StorePort,
  selection: ExportScopeSelection,
  now: string,
  generator: PortableGeneratorInfo = { name: 'lethemnesis', version: SCHEMA_VERSION },
  options?: { readonly missing?: readonly string[] },
): Promise<PortablePackage> {
  check(isValidUtcIso(now), 'exportPortablePackage requires a valid UTC ISO-8601 timestamp')
  check(
    isPlainObject(generator) &&
      text.safeParse(generator.name).success &&
      text.safeParse(generator.version).success,
    'Invalid portable generator metadata',
  )
  const missingList = options?.missing ? [...options.missing] : []
  check(
    missingList.every((m) => text.safeParse(m).success) &&
      new Set(missingList).size === missingList.length,
    'manifest.missing must contain unique non-empty safe strings',
  )

  const payload = await exportBundle(store, selection, now)
  const payloadJson = `${JSON.stringify(payload, null, 2)}\n`
  const bytes = Buffer.byteLength(payloadJson, 'utf8')
  const sha256 = createHash('sha256').update(payloadJson, 'utf8').digest('hex')

  const partitionSummaries = partitionsOfBundle(payload).map(([key, state]) =>
    summarizePartitionForManifest(key, state),
  )

  const manifest: PortableManifest = {
    schema_version: SCHEMA_VERSION,
    generator: {
      name: generator.name,
      version: generator.version,
    },
    exported_at: now,
    scopes: {
      global: payload.scopes.global,
      project_ids: [...payload.scopes.project_ids],
      personal_actor_ids: [...payload.scopes.personal_actor_ids],
    },
    member: {
      path: 'payload.json',
      bytes,
      sha256,
    },
    partitions: partitionSummaries,
    missing: missingList,
    excluded: [...PORTABLE_DEFAULT_EXCLUDED],
    requires_rebinding:
      payload.scopes.project_ids.length > 0 || payload.scopes.personal_actor_ids.length > 0,
  }

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
  validateManifestAgainstPayload(manifest, payload, Buffer.from(payloadJson, 'utf8'), sha256)

  return {
    manifest,
    payload,
    manifestJson,
    payloadJson,
  }
}

function manifestPartitionKeyId(pk: PartitionKey): string {
  if (pk.space === 'global') return 'global:-'
  if (pk.space === 'project') return `project:${pk.project_id}`
  return `personal:${pk.actor_id}`
}

function validateManifestAgainstPayload(
  rawManifest: unknown,
  payload: ExportBundle,
  payloadBytes: Buffer,
  payloadSha256: string,
): PortableManifest {
  checkMapKeys(rawManifest)
  scanTreeHygiene(rawManifest, false)
  const parsed = manifestSchema.safeParse(rawManifest)
  check(parsed.success, 'Invalid portable manifest.json structure')
  const manifest = parsed.data as PortableManifest

  check(
    manifest.exported_at === payload.exported_at,
    'manifest.exported_at disagrees with payload.exported_at',
  )
  check(
    manifest.scopes.global === payload.scopes.global &&
      JSON.stringify(manifest.scopes.project_ids) === JSON.stringify(payload.scopes.project_ids) &&
      JSON.stringify(manifest.scopes.personal_actor_ids) ===
        JSON.stringify(payload.scopes.personal_actor_ids),
    'manifest.scopes disagrees with payload.scopes',
  )
  check(
    manifest.member.bytes === payloadBytes.byteLength,
    `manifest.member.bytes (${manifest.member.bytes}) disagrees with payload.json byte length (${payloadBytes.byteLength})`,
  )
  check(
    manifest.member.sha256 === payloadSha256,
    'manifest.member.sha256 disagrees with payload.json SHA-256 digest',
  )
  check(
    new Set(manifest.missing).size === manifest.missing.length &&
      new Set(manifest.excluded).size === manifest.excluded.length,
    'manifest.missing and manifest.excluded must not contain duplicates',
  )

  const expectedByKey = new Map<string, [PartitionKey, PartitionState]>()
  for (const [pk, state] of partitionsOfBundle(payload)) {
    expectedByKey.set(manifestPartitionKeyId(pk), [pk, state])
  }
  check(
    manifest.partitions.length === expectedByKey.size,
    'manifest.partitions count disagrees with payload partitions',
  )

  const seenKeys = new Set<string>()
  for (const mp of manifest.partitions) {
    const pkId = manifestPartitionKeyId(mp.partition_key)
    check(!seenKeys.has(pkId) && expectedByKey.has(pkId), `Unexpected or duplicate manifest partition ${pkId}`)
    seenKeys.add(pkId)
    const [pk, state] = expectedByKey.get(pkId)!
    const expected = summarizePartitionForManifest(pk, state)
    check(
      mp.partition_rev === expected.partition_rev &&
        mp.record_versions === expected.record_versions &&
        JSON.stringify(mp.record_statuses) === JSON.stringify(expected.record_statuses) &&
        JSON.stringify(mp.proposal_statuses) === JSON.stringify(expected.proposal_statuses) &&
        mp.operations === expected.operations &&
        mp.owner_actions === expected.owner_actions &&
        mp.pin_events === expected.pin_events,
      `manifest partition counts mismatch for ${pkId}`,
    )
  }

  return manifest
}

async function writeExactTextAtomic(targetPath: string, exactUtf8Text: string): Promise<void> {
  const resolvedTarget = path.resolve(targetPath)
  const rand = randomBytes(8).toString('hex')
  const tmpPath = `${resolvedTarget}.${process.pid}.${rand}.tmp`
  let replaced = false
  try {
    let fh: FileHandle | undefined
    try {
      fh = await open(tmpPath, 'wx', 0o600)
      await fh.writeFile(exactUtf8Text, 'utf8')
      await fh.sync()
    } finally {
      if (fh !== undefined) await fh.close()
    }
    const reread = await readFile(tmpPath, 'utf8')
    check(reread === exactUtf8Text, `Atomic archive write verification failed for ${resolvedTarget}`)
    await rename(tmpPath, resolvedTarget)
    replaced = true
  } catch (err) {
    if (!replaced) {
      await unlink(tmpPath).catch(() => {})
    }
    throw err
  }
}

export async function writePortableArchive(
  archiveDir: string,
  pkg: PortablePackage,
): Promise<void> {
  const safeDir = assertSafeDataDir(archiveDir)
  const payloadRaw = Buffer.from(pkg.payloadJson, 'utf8')
  const manifestRaw = Buffer.from(pkg.manifestJson, 'utf8')
  const parsedPayload = parseStrictUniqueJson(payloadRaw)
  const parsedManifest = parseStrictUniqueJson(manifestRaw)
  check(
    isPlainObject(parsedPayload) && parsedPayload['schema_version'] === SCHEMA_VERSION,
    'Portable archive payload.json must have schema_version "0.1.5"',
  )
  const validatedPayload = validateBundle(parsedPayload)
  if (!validatedPayload.ok) throw new Error(validatedPayload.message)
  const payloadSha = createHash('sha256').update(payloadRaw).digest('hex')
  validateManifestAgainstPayload(parsedManifest, validatedPayload.bundle, payloadRaw, payloadSha)

  try {
    const st = await lstat(safeDir)
    check(
      st.isDirectory() && !st.isSymbolicLink() && !path.relative(safeDir, await realpath(safeDir)),
      'Archive target must be a real directory',
    )
    check((await readdir(safeDir)).length === 0, 'Archive target directory must be empty')
  } catch (err) {
    if (typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === 'ENOENT') {
      await mkdir(safeDir, { recursive: true })
    } else {
      throw err
    }
  }

  await writeExactTextAtomic(path.join(safeDir, 'payload.json'), pkg.payloadJson)
  await writeExactTextAtomic(path.join(safeDir, 'manifest.json'), pkg.manifestJson)
}

export async function readAndValidatePortableArchive(
  archiveDir: string,
  options?: { readonly expectedManifestSha256?: string },
): Promise<PortableArchiveValidationResult> {
  try {
    check(typeof archiveDir === 'string' && archiveDir.trim().length > 0, 'Invalid archive directory')
    const resolvedDir = path.resolve(archiveDir)
    const dirStat = await lstat(resolvedDir)
    check(
      dirStat.isDirectory() &&
        !dirStat.isSymbolicLink() &&
        !path.relative(resolvedDir, await realpath(resolvedDir)),
      'Archive directory must be a real non-symlink directory',
    )

    const entries = (await readdir(resolvedDir)).sort()
    check(
      entries.length === 2 && entries[0] === 'manifest.json' && entries[1] === 'payload.json',
      'Portable archive directory must contain strictly manifest.json and payload.json only',
    )

    const manifestPath = path.join(resolvedDir, 'manifest.json')
    const payloadPath = path.join(resolvedDir, 'payload.json')
    const [mStat, pStat] = await Promise.all([lstat(manifestPath), lstat(payloadPath)])
    check(
      mStat.isFile() && !mStat.isSymbolicLink() && pStat.isFile() && !pStat.isSymbolicLink(),
      'manifest.json and payload.json must be regular files (symlinks forbidden)',
    )

    const [manifestRaw, payloadRaw] = await Promise.all([
      readFile(manifestPath),
      readFile(payloadPath),
    ])

    if (options?.expectedManifestSha256 !== undefined) {
      const actualManifestSha = createHash('sha256').update(manifestRaw).digest('hex')
      check(
        actualManifestSha === options.expectedManifestSha256,
        'manifest.json SHA-256 does not match expected trusted digest',
      )
    }

    const parsedManifest = parseStrictUniqueJson(manifestRaw)
    const parsedPayload = parseStrictUniqueJson(payloadRaw)
    check(
      isPlainObject(parsedPayload) && parsedPayload['schema_version'] === SCHEMA_VERSION,
      'Separated portable archive payload.json must have schema_version "0.1.5"',
    )

    const validatedPayload = validateBundle(parsedPayload)
    if (!validatedPayload.ok) {
      return { ok: false, message: validatedPayload.message }
    }

    const payloadSha256 = createHash('sha256').update(payloadRaw).digest('hex')
    const manifest = validateManifestAgainstPayload(
      parsedManifest,
      validatedPayload.bundle,
      payloadRaw,
      payloadSha256,
    )

    return {
      ok: true,
      pkg: {
        manifest,
        payload: validatedPayload.bundle,
        manifestJson: manifestRaw.toString('utf8'),
        payloadJson: payloadRaw.toString('utf8'),
      },
    }
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : 'Invalid portable archive',
    }
  }
}

const bindingSchema = z.strictObject({
  project_paths: z
    .record(
      id,
      z.array(
        z.string().refine(
          (s) => s.trim() === s && path.isAbsolute(s) && !s.split(/[\\/]/).includes('..'),
        ),
      ),
    )
    .optional(),
})

function makeRegistry(
  bundle: ExportBundle,
  bindings: RestoreBindingInput | undefined,
  now: string,
): ProjectRegistry {
  checkMapKeys(bindings)
  const result = bindingSchema.safeParse(bindings === undefined ? {} : bindings)
  check(result.success && text.safeParse(now).success, 'Invalid restore bindings or timestamp')
  const projects: Record<string, ProjectRegistryEntry> = {}
  for (const [key, aliases] of Object.entries(result.data.project_paths ?? {})) {
    const meta = bundle.projects.find((p) => p.project_id === key)
    check(meta, 'Binding refers to an unselected project')
    if (!aliases.length) continue
    projects[key] = {
      ...meta,
      paths: aliases.map(normalizeProjectPath),
      created_at: now,
      updated_at: now,
    }
  }
  return validateProjectRegistry({ schema_version: SCHEMA_VERSION, projects }, 'invalid_state')
}

async function claimEmptyDirectory(dir: string, now: string): Promise<string> {
  let stat
  try {
    stat = await lstat(dir)
  } catch (err) {
    if (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: unknown }).code === 'ENOENT'
    ) {
      await mkdir(dir, { recursive: true })
      stat = await lstat(dir)
    } else {
      throw err
    }
  }
  check(
    stat.isDirectory() && !stat.isSymbolicLink() && !path.relative(dir, await realpath(dir)),
    'Restore target must be a real directory',
  )
  check((await readdir(dir)).length === 0, 'Restore target must be empty')

  const marker = getRestoreMarkerPath(dir)
  const file = await open(marker, 'wx', 0o600)
  try {
    await file.writeFile(
      `${JSON.stringify({ marker: RESTORE_IN_PROGRESS_MARKER, started_at: now })}\n`,
      'utf8',
    )
    await file.sync()
  } finally {
    await file.close()
  }

  // A second restorer may have raced between the initial listing and exclusive marker creation.
  const claimed = await readdir(dir)
  if (claimed.length !== 1 || claimed[0] !== RESTORE_IN_PROGRESS_MARKER) {
    await unlink(marker)
    throw new Error('Restore target must be empty')
  }
  return marker
}

async function restoreValidatedBundleToDir(
  dir: string,
  bundle: ExportBundle,
  options?: {
    readonly bindings?: RestoreBindingInput
    readonly now?: string
  },
): Promise<RestoreResult> {
  const now = options?.now ?? new Date().toISOString()
  const registry = makeRegistry(bundle, options?.bindings, now)
  const writes = partitionsOfBundle(bundle).map(([key, state]) => ({
    key,
    state,
    file: getPartitionFilePath(dir, key),
  }))

  const marker = await claimEmptyDirectory(dir, now)

  // After claiming the directory with `.restore-in-progress`, any failure intentionally
  // leaves the quarantine marker in place so stores and daemons refuse half-restored state.
  for (const { key, state, file } of writes) {
    await writeJsonAtomic(file, state, {
      validateParsed: (value) => validatePartitionState(value, key),
    })
  }
  await writeJsonAtomic(getRegistryFilePath(dir), registry, {
    validateParsed: (value) => validateProjectRegistry(value),
  })
  await unlink(marker)

  return {
    ok: true,
    project_ids: bundle.scopes.project_ids,
    restored_partitions: writes.map((w) => w.key),
    // Personal identities can only be reattached by a host, never by imported data.
    requires_rebinding:
      bundle.scopes.personal_actor_ids.length > 0 ||
      bundle.scopes.project_ids.some((k) => !Object.hasOwn(registry.projects, k)),
  }
}

export async function restoreBundle(
  targetDataDir: string,
  raw: unknown,
  options?: Parameters<TransferModule['restoreBundle']>[2],
): Promise<RestoreResult> {
  try {
    const dir = assertSafeDataDir(targetDataDir)
    const validated = validateBundle(raw)
    if (!validated.ok) throw new Error(validated.message)
    return await restoreValidatedBundleToDir(dir, validated.bundle, options)
  } catch (err) {
    return {
      ok: false,
      restored_partitions: [],
      project_ids: [],
      requires_rebinding: false,
      message: err instanceof Error ? err.message : 'Restore failed',
    }
  }
}

export async function restorePortableArchive(
  archiveDir: string,
  targetDataDir: string,
  options?: {
    readonly bindings?: RestoreBindingInput
    readonly now?: string
    readonly expectedManifestSha256?: string
  },
): Promise<RestoreResult> {
  try {
    const dir = assertSafeDataDir(targetDataDir)
    const archiveCheck = await readAndValidatePortableArchive(archiveDir, {
      ...(options?.expectedManifestSha256 !== undefined
        ? { expectedManifestSha256: options.expectedManifestSha256 }
        : {}),
    })
    if (!archiveCheck.ok) {
      throw new Error(archiveCheck.message)
    }
    return await restoreValidatedBundleToDir(dir, archiveCheck.pkg.payload, options)
  } catch (err) {
    return {
      ok: false,
      restored_partitions: [],
      project_ids: [],
      requires_rebinding: false,
      message: err instanceof Error ? err.message : 'Archive restore failed',
    }
  }
}
