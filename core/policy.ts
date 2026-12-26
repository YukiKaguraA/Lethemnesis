import { createHash } from 'node:crypto'
import {
  ALLOWED_STAGES_BY_KIND,
  CHANGE_ACTIONS,
  FORBIDDEN_CALLER_FIELDS,
  KINDS,
  PRODUCERS,
  RESERVED_KINDS,
  RESERVED_PRODUCERS,
  RESERVED_STATUSES,
  SESSION_ROLES,
  SPACES,
  STAGES,
  deriveConclusionCategory,
} from './types.ts'
import type {
  BasedOnStatusEntry,
  BindingContext,
  ChangeAction,
  ChangeInput,
  ConclusionCategory,
  Conditions,
  ConditionValue,
  DerivedWorkingPlanState,
  ErrorResult,
  ProposeOptions,
  ProposeResult,
  RecordEntry,
  RecordKind,
  RecordRef,
  RecordStage,
  RiskInput,
  RiskReason,
  SanitizedChange,
  SessionRole,
  Space,
  Target,
} from './types.ts'

export { deriveConclusionCategory }

const MAX_TOPIC_LENGTH = 200
const MAX_TEXT_LENGTH = 4000
const MAX_BASIS_LENGTH = 2000
const MAX_NEXT_STEP_LENGTH = 1000
const MAX_CHANGE_REASON_LENGTH = 2000
const MAX_BASED_ON_REFS = 8

const SPACE_SET: ReadonlySet<string> = new Set(SPACES)
const KIND_SET: ReadonlySet<string> = new Set(KINDS)
const STAGE_SET: ReadonlySet<string> = new Set(STAGES)
const PRODUCER_SET: ReadonlySet<string> = new Set(PRODUCERS)
const RESERVED_PRODUCER_SET: ReadonlySet<string> = new Set(RESERVED_PRODUCERS)
const RESERVED_KIND_SET: ReadonlySet<string> = new Set(RESERVED_KINDS)
const RESERVED_STATUS_SET: ReadonlySet<string> = new Set(RESERVED_STATUSES)
const SESSION_ROLE_SET: ReadonlySet<string> = new Set(SESSION_ROLES)
const FORBIDDEN_FIELD_SET: ReadonlySet<string> = new Set<string>([
  ...FORBIDDEN_CALLER_FIELDS,
  'migrated_from_schema',
])
const CHANGE_ACTION_SET: ReadonlySet<string> = new Set(CHANGE_ACTIONS)

const STRING_ONLY_CONDITION_KEYS: ReadonlySet<string> = new Set([
  'environment',
  'build',
  'branch',
  'version',
])

const FORBIDDEN_PROTOTYPE_KEY_RE = /^(?:__proto__|prototype|constructor)$/i
const CREDENTIAL_CONDITION_KEY_RE =
  /(?:token|secret)$|^(?:password|api[_-]?key|authorization)$/i

const ALLOWED_STANDARD_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'stage',
  'topic',
  'text',
  'basis',
  'root_source_ids',
  'conditions',
  'replaces',
  'next_step',
  'excerpt_of',
  'action',
  'linked_event_id',
  'participants',
  'event_time',
  'firsthand',
])

const ALLOWED_WORKING_PLAN_CHANGE_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'stage',
  'topic',
  'text',
  'basis',
  'root_source_ids',
  'conditions',
  'replaces',
  'next_step',
  'based_on',
  'change_reason',
  'action',
  'valid_until',
])

const UTC_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/

const MONTH_MAX_DAYS: readonly number[] = [
  31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
]

export const MINIMAL_PROPOSE_EXAMPLE: Readonly<Record<string, unknown>> = {
  target: { space: 'project', project_id: 'demo' },
  operation_id: 'op-1',
  change: {
    kind: 'progress',
    stage: 'implemented',
    topic: 'module.task',
    text: 'Concise summary of verified progress',
    basis: 'commit or test reference',
    root_source_ids: ['SRC-1'],
  },
}

export const MINIMAL_WORKING_PLAN_EXAMPLE: Readonly<Record<string, unknown>> = {
  target: { space: 'project', project_id: 'demo' },
  operation_id: 'plan-1',
  change: {
    kind: 'working_plan',
    stage: 'general',
    topic: 'module.plan',
    conditions: {},
    text: 'Current trial approach',
    next_step: 'Verify compatibility check',
    basis: 'Spec S-1',
    root_source_ids: ['S-1'],
    based_on: [],
    change_reason: 'Initial trial scope',
  },
}

export const MINIMAL_WORKING_PLAN_RESUME_EXAMPLE: Readonly<Record<string, unknown>> = {
  target: { space: 'project', project_id: 'demo' },
  operation_id: 'plan-resume-1',
  change: {
    kind: 'working_plan',
    stage: 'general',
    topic: 'module.plan',
    conditions: {},
    text: 'Reopened trial approach after rechecking basis',
    next_step: 'Run verification suite',
    basis: 'Spec S-2',
    root_source_ids: ['S-2'],
    based_on: [],
    change_reason: 'Reopened after reviewing current formal basis',
    action: 'resume',
    replaces: { id: 'R1', rev: 1 },
  },
}

export const MINIMAL_WORKING_PLAN_CONCLUDE_EXAMPLE: Readonly<Record<string, unknown>> = {
  target: { space: 'project', project_id: 'demo' },
  operation_id: 'plan-close-1',
  change: {
    kind: 'working_plan',
    stage: 'general',
    topic: 'module.plan',
    conditions: {},
    text: 'Concluded trial after formal decision submission',
    basis: 'Spec S-2',
    root_source_ids: ['S-2'],
    based_on: [],
    change_reason: 'Trial concluded',
    action: 'conclude',
    replaces: { id: 'R1', rev: 1 },
  },
}

const NON_PROD_ENV_TOKENS: ReadonlySet<string> = new Set([
  'test',
  'testing',
  'dev',
  'development',
  'local',
  'localhost',
  'staging',
  'stage',
  'qa',
  'sandbox',
  'uat',
  'ci',
  'preview',
  'mock',
  'nonprod',
  'preprod',
  '测试',
  '测试环境',
  '测试机',
  '本地',
  '开发',
  '开发环境',
  '预发',
  '预发布',
])

const NON_PROD_ENV_PHRASES: readonly string[] = [
  'non-prod',
  'pre-prod',
  'non_prod',
  'pre_prod',
]

const NON_PROD_CJK_SUBSTRINGS: readonly string[] = [
  '测试',
  '开发',
  '本地',
  '预发',
  '沙箱',
  '仿真',
  '调试',
]

const NON_PROD_TOKEN_PATTERN =
  /^(?:test|testing|dev|development|local|localhost|staging|stage|qa|sandbox|uat|ci|preview|mock|nonprod|preprod)(?:\d+|env\d*)?$/

const SECRET_PATTERNS: ReadonlyArray<{ readonly label: string; readonly regex: RegExp }> = [
  {
    label: 'private key block',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    label: 'bearer token',
    regex: /\bBearer\s+[A-Za-z0-9\-._~+/=]{16,}\b/i,
  },
  {
    label: 'JWT credential',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    label: 'provider API token',
    regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    label: 'inline secret assignment',
    regex: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|password|passwd|client[_-]?secret|private[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9/+=._-]{8,}["']?/i,
  },
  {
    label: 'embedded URL credentials',
    regex: /https?:\/\/[^/\s:@]+:[^/\s:@]+@/i,
  },
]

const PRIVATE_LOCATOR_PATTERNS: readonly RegExp[] = [
  /\bpersonal:\/\//i,
  /[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/i,
  /\/(?:Users|home)\/[^/\s]+/,
]

const TRANSCRIPT_TURN_LINE = /^\s*(?:user|assistant|system|human|ai|用户|助手)\s*[:：]/i
const STACK_FRAME_LINE = /^\s*at\s+\S+\s+\([^)]+\)/
const TIMESTAMP_LOG_LINE = /^\s*(?:\[\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2})/

/**
 * Pure arithmetic Gregorian UTC parser returning epoch milliseconds,
 * or `undefined` when format or calendar day/time is invalid.
 */
export function parseUtcTimestampMs(raw: string): number | undefined {
  if (typeof raw !== 'string') return undefined
  const match = UTC_TIMESTAMP_RE.exec(raw)
  if (!match) return undefined

  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = Number(match[6])
  const frac = match[7]
  const ms = frac !== undefined ? Number(frac.padEnd(3, '0')) : 0

  if (month < 1 || month > 12) return undefined
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const maxDay = month === 2 && isLeap ? 29 : (MONTH_MAX_DAYS[month - 1] ?? 0)
  if (day < 1 || day > maxDay) return undefined
  if (hour > 23 || minute > 59 || second > 59) return undefined

  const y = year - (month <= 2 ? 1 : 0)
  const era = Math.floor(y / 400)
  const yoe = y - era * 400
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  const days = era * 146097 + doe - 719468

  return days * 86_400_000 + hour * 3_600_000 + minute * 60_000 + second * 1_000 + ms
}

export function isValidUtcTimestamp(raw: string): boolean {
  return parseUtcTimestampMs(raw) !== undefined
}

/**
 * Deterministic risk routing function.
 * Collects all matching risk reasons in canonical order.
 */
export function reasons(x: RiskInput): RiskReason[] {
  const out: RiskReason[] = []
  if (x.space === 'global') out.push('global_change')
  if (x.kind === 'decision') out.push('decision_change')
  if (x.kind === 'preference') out.push('long_term_preference')
  if (
    x.kind === 'deployment' ||
    x.kind === 'acceptance' ||
    x.stage === 'deployed' ||
    x.stage === 'accepted'
  ) {
    out.push('prod_status')
  }
  if (x.mutatesFormal) out.push('formal_revision')
  if (x.widensScope) out.push('scope_upgrade')
  return out
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function hasForbiddenPrototypeOwnKeys(obj: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(obj, '__proto__') ||
    Object.hasOwn(obj, 'constructor') ||
    Object.hasOwn(obj, 'prototype')
  )
}

export function normalizeLineEndings(value: string): string {
  return value.replace(/\r\n/g, '\n')
}

export function normalizeTextForDedup(value: string | undefined): string {
  if (!value) return ''
  return normalizeLineEndings(value).trim().replace(/[ \t]+/g, ' ')
}

export function normalizeConditions(conditions?: Conditions): Conditions {
  if (!conditions) return {}
  const keys = Object.keys(conditions).sort()
  const out: Record<string, ConditionValue> = {}
  for (const key of keys) {
    const val = conditions[key]
    if (val === undefined) continue
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) {
        out[key] = trimmed
      }
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val
    }
  }
  return out
}

export function hasNonEmptyConditions(conditions?: Conditions): boolean {
  const normalized = normalizeConditions(conditions)
  return Object.keys(normalized).length > 0
}

/**
 * Checks whether `conditions` specifies a production-compatible environment.
 * Required for `deployment` / `acceptance` kinds and `deployed` / `accepted` stages.
 */
export function isProductionCompatibleConditions(conditions?: Conditions): boolean {
  if (!conditions || typeof conditions.environment !== 'string') return false
  const env = conditions.environment.trim().toLowerCase()
  if (env.length === 0) return false
  for (const phrase of NON_PROD_ENV_PHRASES) {
    if (env.includes(phrase)) return false
  }
  for (const cjk of NON_PROD_CJK_SUBSTRINGS) {
    if (env.includes(cjk)) return false
  }
  const tokens = env.split(/[-_\s/.,:]+/).filter((t) => t.length > 0)
  if (tokens.length === 0) return false
  for (const token of tokens) {
    if (NON_PROD_ENV_TOKENS.has(token) || NON_PROD_TOKEN_PATTERN.test(token)) {
      return false
    }
  }
  return true
}

export function isProdStatusClaim(kind: RecordKind, stage: RecordStage): boolean {
  return (
    kind === 'deployment' ||
    kind === 'acceptance' ||
    stage === 'deployed' ||
    stage === 'accepted'
  )
}

export function isFormalCategoryWrite(
  space: Space,
  kind: RecordKind,
  stage: RecordStage,
): boolean {
  return (
    space === 'global' ||
    kind === 'decision' ||
    kind === 'preference' ||
    isProdStatusClaim(kind, stage)
  )
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`)
  return `{${pairs.join(',')}}`
}

export function makeOperationKey(binding: BindingContext, operationId: string): string {
  return JSON.stringify([
    binding.actor_id,
    binding.host,
    binding.instance,
    operationId.trim(),
  ])
}

export function hashOperationPayload(target: Target, change: ChangeInput): string {
  const canonical = canonicalizeJson({ target, change })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function makeConclusionKey(
  target: Target,
  topic: string,
  conditions: Conditions | undefined,
  category: ConclusionCategory,
): string {
  return canonicalizeJson({
    space: target.space,
    project_id:
      target.space === 'project' || target.space === 'personal'
        ? target.project_id
        : undefined,
    topic: topic.trim(),
    conditions: normalizeConditions(conditions),
    conclusion_category: category,
  })
}

export function makeWorkingPlanKey(
  projectId: string,
  topic: string,
  conditions?: Conditions,
): string {
  return canonicalizeJson({
    space: 'project',
    project_id: projectId.trim(),
    topic: topic.trim(),
    conditions: normalizeConditions(conditions),
  })
}

export function makeBlockerGroupKey(
  projectId: string,
  topic: string,
  conditions?: Conditions,
): string {
  const normalized = normalizeConditions(conditions)
  const rest: Record<string, ConditionValue> = {}
  for (const key of Object.keys(normalized).sort()) {
    if (key === 'blocked') continue
    const val = normalized[key]
    if (val !== undefined) {
      rest[key] = val
    }
  }
  return canonicalizeJson({
    space: 'project',
    project_id: projectId.trim(),
    topic: topic.trim(),
    conditions: rest,
  })
}

/**
 * Only non-migrated v0.1.5 project progress records carrying an explicit boolean
 * `conditions.blocked` participate in structured blocker state transitions.
 */
export function isExplicitBlockerEventRecord(record: RecordEntry): boolean {
  if (record.migrated_from_schema === '0.1') return false
  if (record.space !== 'project' || record.kind !== 'progress') return false
  if (record.status !== 'normal' && record.status !== 'confirmed') return false
  return (
    Object.hasOwn(record.conditions, 'blocked') &&
    typeof record.conditions['blocked'] === 'boolean'
  )
}

/**
 * Canonical content equivalence key used for step 5 deduplication.
 * Includes normalized `next_step` so identical progress text with a new
 * `next_step` is never silently collapsed as a duplicate.
 */
export function makeEquivalenceKey(
  target: Target,
  change: Pick<
    SanitizedChange,
    'kind' | 'stage' | 'topic' | 'conditions' | 'text' | 'next_step' | 'replaces' | 'action' | 'linked_event_id'
  >,
): string {
  return canonicalizeJson({
    space: target.space,
    project_id:
      target.space === 'project' || target.space === 'personal'
        ? target.project_id
        : undefined,
    kind: change.kind,
    stage: change.stage,
    topic: change.topic.trim(),
    conditions: normalizeConditions(change.conditions),
    text: normalizeTextForDedup(change.text),
    next_step: normalizeTextForDedup(change.next_step),
    replaces: change.replaces
      ? { id: change.replaces.id.trim(), rev: change.replaces.rev }
      : null,
    action: change.action ?? null,
    linked_event_id: change.linked_event_id?.trim() ?? null,
  })
}

export function deduplicateStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const trimmed = raw.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

export function findForbiddenFields(
  value: unknown,
  rejectStatusField: boolean,
): string[] {
  const found: string[] = []
  if (!isPlainObject(value)) return found

  if (hasForbiddenPrototypeOwnKeys(value)) {
    for (const protoKey of ['__proto__', 'constructor', 'prototype'] as const) {
      if (Object.hasOwn(value, protoKey)) {
        found.push(protoKey)
      }
    }
  }

  for (const key of Object.keys(value)) {
    const v = value[key]
    if (v === undefined) continue
    if (FORBIDDEN_FIELD_SET.has(key) || FORBIDDEN_PROTOTYPE_KEY_RE.test(key)) {
      found.push(key)
      continue
    }
    if (rejectStatusField && key === 'status') {
      found.push('status')
      continue
    }
    if (isPlainObject(v)) {
      for (const nested of findForbiddenFields(v, false)) {
        found.push(`${key}.${nested}`)
      }
    }
  }
  return found
}

export function detectRejectedContent(change: {
  readonly topic: string
  readonly text: string
  readonly basis: string
  readonly next_step?: string
  readonly change_reason?: string
  readonly conditions?: Conditions
  readonly root_source_ids?: readonly string[]
  readonly participants?: readonly string[]
  readonly event_time?: string
  readonly linked_event_id?: string
}): string | undefined {
  if (change.topic.length > MAX_TOPIC_LENGTH) {
    return `topic exceeds maximum length (${MAX_TOPIC_LENGTH})`
  }
  if (change.text.length > MAX_TEXT_LENGTH) {
    return `text exceeds maximum length (${MAX_TEXT_LENGTH}); verbose logs and transcripts are not accepted`
  }
  if (change.basis.length > MAX_BASIS_LENGTH) {
    return `basis exceeds maximum length (${MAX_BASIS_LENGTH})`
  }
  if (change.next_step && change.next_step.length > MAX_NEXT_STEP_LENGTH) {
    return `next_step exceeds maximum length (${MAX_NEXT_STEP_LENGTH})`
  }
  if (change.change_reason && change.change_reason.length > MAX_CHANGE_REASON_LENGTH) {
    return `change_reason exceeds maximum length (${MAX_CHANGE_REASON_LENGTH})`
  }

  const fieldsToScan: Array<[string, string]> = [
    ['topic', change.topic],
    ['text', change.text],
    ['basis', change.basis],
  ]
  if (change.next_step) {
    fieldsToScan.push(['next_step', change.next_step])
  }
  if (change.change_reason) {
    fieldsToScan.push(['change_reason', change.change_reason])
  }
  if (change.event_time) {
    fieldsToScan.push(['event_time', change.event_time])
  }
  if (change.linked_event_id) {
    fieldsToScan.push(['linked_event_id', change.linked_event_id])
  }
  if (change.root_source_ids) {
    for (let i = 0; i < change.root_source_ids.length; i++) {
      fieldsToScan.push([`root_source_ids[${i}]`, change.root_source_ids[i]!])
    }
  }
  if (change.participants) {
    for (let i = 0; i < change.participants.length; i++) {
      fieldsToScan.push([`participants[${i}]`, change.participants[i]!])
    }
  }
  if (change.conditions) {
    for (const [k, v] of Object.entries(change.conditions)) {
      if (typeof v === 'string') {
        fieldsToScan.push([`conditions.${k}`, v])
      }
    }
  }

  for (const [fieldName, content] of fieldsToScan) {
    for (const { label, regex } of SECRET_PATTERNS) {
      if (regex.test(content)) {
        return `Rejected raw secret/credential (${label}) in ${fieldName}`
      }
    }
  }

  const lines = normalizeLineEndings(change.text).split('\n')
  let transcriptTurns = 0
  let stackFrames = 0
  let logLines = 0
  for (const line of lines) {
    if (TRANSCRIPT_TURN_LINE.test(line)) transcriptTurns++
    if (STACK_FRAME_LINE.test(line)) stackFrames++
    if (TIMESTAMP_LOG_LINE.test(line)) logLines++
  }
  if (transcriptTurns >= 3) {
    return 'Rejected full raw conversation transcript in text'
  }
  if (stackFrames >= 10 || logLines >= 20) {
    return 'Rejected verbose log or stack trace dump in text'
  }

  return undefined
}

export interface NeedsInputOptions {
  readonly fieldPath?: string
  readonly minimalExample?: Readonly<Record<string, unknown>>
  readonly missingFields?: readonly string[]
}

export function makeWriteNeedsInput(
  message: string,
  options?: NeedsInputOptions,
): ProposeResult {
  const missing = options?.missingFields
  const defaultFieldPath =
    options?.fieldPath ??
    (missing && missing.length > 0
      ? missing[0]!.startsWith('target') || missing[0] === 'operation_id' || missing[0] === 'change'
        ? missing[0]!
        : `change.${missing[0]!}`
      : 'change')
  return {
    status: 'needs_input',
    reasons: [],
    field_path: defaultFieldPath,
    message,
    minimal_example: options?.minimalExample ?? MINIMAL_PROPOSE_EXAMPLE,
    ...(missing && missing.length > 0 ? { missing_fields: missing } : {}),
  }
}

export function isWriteBlockedSession(binding: BindingContext): boolean {
  return (
    binding.is_background === true ||
    binding.session_role === 'worker' ||
    binding.session_role === 'subagent'
  )
}

export function isVerifiedMainSession(binding: BindingContext): boolean {
  if (isWriteBlockedSession(binding)) return false
  if (binding.session_role === 'unknown') return false
  return (
    binding.main_session_verified === true &&
    (binding.session_role === 'main' || binding.session_role === undefined)
  )
}

export type BindingValidationResult =
  | { readonly ok: true; readonly binding: BindingContext }
  | { readonly ok: false; readonly result: ProposeResult }

export function validateBinding(raw: unknown): BindingValidationResult {
  if (!isPlainObject(raw) || hasForbiddenPrototypeOwnKeys(raw)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('Invalid binding context', { fieldPath: 'binding' }),
    }
  }
  const actorId = typeof raw['actor_id'] === 'string' ? raw['actor_id'].trim() : ''
  const host = typeof raw['host'] === 'string' ? raw['host'].trim() : ''
  const instance = typeof raw['instance'] === 'string' ? raw['instance'].trim() : ''
  const producer = typeof raw['producer'] === 'string' ? raw['producer'].trim() : ''

  if (!actorId || !host || !instance) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        'Binding context requires non-empty actor_id, host, and instance',
        { fieldPath: 'binding' },
      ),
    }
  }
  if (RESERVED_PRODUCER_SET.has(producer)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        `Reserved producer "${producer}" is not allowed on the agent channel`,
        { fieldPath: 'binding.producer' },
      ),
    }
  }
  if (!PRODUCER_SET.has(producer)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(`Unsupported producer "${producer}"`, {
        fieldPath: 'binding.producer',
      }),
    }
  }

  const rawBound = raw['bound_project_id']
  let boundProjectId: string | null | undefined = undefined
  if (rawBound === null) {
    boundProjectId = null
  } else if (typeof rawBound === 'string') {
    const trimmed = rawBound.trim()
    if (trimmed.length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput('bound_project_id must be non-empty when set', {
          fieldPath: 'binding.bound_project_id',
        }),
      }
    }
    boundProjectId = trimmed
  } else if (rawBound !== undefined) {
    return {
      ok: false,
      result: makeWriteNeedsInput('Invalid bound_project_id in binding context', {
        fieldPath: 'binding.bound_project_id',
      }),
    }
  }

  let sessionRole: SessionRole | undefined
  if (raw['session_role'] !== undefined) {
    if (typeof raw['session_role'] !== 'string' || !SESSION_ROLE_SET.has(raw['session_role'])) {
      return {
        ok: false,
        result: makeWriteNeedsInput('Invalid session_role in binding context', {
          fieldPath: 'binding.session_role',
        }),
      }
    }
    sessionRole = raw['session_role'] as SessionRole
  }

  let mainSessionVerified: boolean | undefined
  if (raw['main_session_verified'] !== undefined) {
    if (typeof raw['main_session_verified'] !== 'boolean') {
      return {
        ok: false,
        result: makeWriteNeedsInput('Invalid main_session_verified in binding context', {
          fieldPath: 'binding.main_session_verified',
        }),
      }
    }
    mainSessionVerified = raw['main_session_verified']
  }

  let isBackground: boolean | undefined
  if (raw['is_background'] !== undefined) {
    if (typeof raw['is_background'] !== 'boolean') {
      return {
        ok: false,
        result: makeWriteNeedsInput('Invalid is_background in binding context', {
          fieldPath: 'binding.is_background',
        }),
      }
    }
    isBackground = raw['is_background']
  }

  let allowGlobalFallback: boolean | undefined
  if (raw['allow_global_fallback'] !== undefined) {
    if (typeof raw['allow_global_fallback'] !== 'boolean') {
      return {
        ok: false,
        result: makeWriteNeedsInput('Invalid allow_global_fallback in binding context', {
          fieldPath: 'binding.allow_global_fallback',
        }),
      }
    }
    allowGlobalFallback = raw['allow_global_fallback']
  }

  return {
    ok: true,
    binding: {
      actor_id: actorId,
      host,
      instance,
      producer: producer as BindingContext['producer'],
      ...(boundProjectId !== undefined ? { bound_project_id: boundProjectId } : {}),
      ...(sessionRole !== undefined ? { session_role: sessionRole } : {}),
      ...(mainSessionVerified !== undefined
        ? { main_session_verified: mainSessionVerified }
        : {}),
      ...(isBackground !== undefined ? { is_background: isBackground } : {}),
      ...(allowGlobalFallback !== undefined
        ? { allow_global_fallback: allowGlobalFallback }
        : {}),
    },
  }
}

export type TargetValidationResult =
  | { readonly ok: true; readonly target: Target }
  | { readonly ok: false; readonly result: ProposeResult | ErrorResult<'unbound'> }

export function validateTarget(
  rawTarget: unknown,
  binding: BindingContext,
  options?: Pick<ProposeOptions, 'projectRegistered'>,
): TargetValidationResult {
  if (!isPlainObject(rawTarget) || hasForbiddenPrototypeOwnKeys(rawTarget)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('Target must be an object', {
        fieldPath: 'target',
        missingFields: ['target'],
      }),
    }
  }
  const forbidden = findForbiddenFields(rawTarget, false)
  if (forbidden.length > 0) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        `Forbidden caller-supplied field(s) on target: ${forbidden.join(', ')}`,
        { fieldPath: `target.${forbidden[0]!}` },
      ),
    }
  }

  for (const key of Object.keys(rawTarget)) {
    if (key !== 'space' && key !== 'project_id') {
      return {
        ok: false,
        result: makeWriteNeedsInput(`Unexpected field "${key}" on target`, {
          fieldPath: `target.${key}`,
        }),
      }
    }
  }

  const rawSpace = rawTarget['space']
  if (typeof rawSpace !== 'string' || !SPACE_SET.has(rawSpace)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('target.space must be one of global, project, personal', {
        fieldPath: 'target.space',
        missingFields: ['target.space'],
      }),
    }
  }
  const space = rawSpace as Space
  const rawProjectId = rawTarget['project_id']

  if (space === 'global') {
    if (rawProjectId !== undefined || Object.hasOwn(rawTarget, 'project_id')) {
      return {
        ok: false,
        result: makeWriteNeedsInput('global target must not specify project_id', {
          fieldPath: 'target.project_id',
        }),
      }
    }
    return { ok: true, target: { space: 'global' } }
  }

  if (space === 'project') {
    if (typeof rawProjectId !== 'string' || rawProjectId.trim().length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput('project target requires non-empty project_id', {
          fieldPath: 'target.project_id',
          missingFields: ['target.project_id'],
        }),
      }
    }
    const projectId = rawProjectId.trim()
    if (binding.bound_project_id === null) {
      return {
        ok: false,
        result: { error: 'unbound', message: 'Workspace is not bound to any registered project' },
      }
    }
    if (typeof binding.bound_project_id === 'string' && binding.bound_project_id !== projectId) {
      return {
        ok: false,
        result: {
          error: 'unbound',
          message: `Target project "${projectId}" does not match bound project`,
        },
      }
    }
    if (options?.projectRegistered === false) {
      return {
        ok: false,
        result: { error: 'unbound', message: `Project "${projectId}" is not registered` },
      }
    }
    return { ok: true, target: { space: 'project', project_id: projectId } }
  }

  // personal space
  if (rawProjectId !== undefined || Object.hasOwn(rawTarget, 'project_id')) {
    if (typeof rawProjectId !== 'string' || rawProjectId.trim().length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput(
          'personal target project_id must be a non-empty string when provided',
          { fieldPath: 'target.project_id' },
        ),
      }
    }
    return { ok: true, target: { space: 'personal', project_id: rawProjectId.trim() } }
  }
  return { ok: true, target: { space: 'personal' } }
}

function parseRecordRef(
  raw: unknown,
  fieldPath: string,
): { ok: true; ref: RecordRef } | { ok: false; fieldPath: string; message: string } {
  if (!isPlainObject(raw) || hasForbiddenPrototypeOwnKeys(raw)) {
    return { ok: false, fieldPath, message: `${fieldPath} must be an object with { id, rev }` }
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'id' && key !== 'rev') {
      return {
        ok: false,
        fieldPath: `${fieldPath}.${key}`,
        message: `Unexpected field "${key}" in ${fieldPath}`,
      }
    }
  }
  const id = raw['id']
  const rev = raw['rev']
  if (typeof id !== 'string' || id.trim().length === 0) {
    return {
      ok: false,
      fieldPath: `${fieldPath}.id`,
      message: `${fieldPath}.id must be a non-empty string`,
    }
  }
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 1) {
    return {
      ok: false,
      fieldPath: `${fieldPath}.rev`,
      message: `${fieldPath}.rev must be a positive integer`,
    }
  }
  return { ok: true, ref: { id: id.trim(), rev } }
}

interface ParseConditionsOptions {
  readonly space: Space
  readonly kind: RecordKind
  readonly requireExplicitObject: boolean
  readonly allowLegacyConditions: boolean
}

function parseConditions(
  raw: unknown,
  hasOwnConditions: boolean,
  opts: ParseConditionsOptions,
):
  | { ok: true; conditions: Conditions }
  | { ok: false; fieldPath: string; message: string } {
  if (!hasOwnConditions || raw === undefined) {
    if (opts.requireExplicitObject || (hasOwnConditions && raw === undefined)) {
      return {
        ok: false,
        fieldPath: 'change.conditions',
        message: 'conditions is required and must be a plain object',
      }
    }
    return { ok: true, conditions: {} }
  }

  if (!isPlainObject(raw) || hasForbiddenPrototypeOwnKeys(raw)) {
    return {
      ok: false,
      fieldPath: 'change.conditions',
      message: 'conditions must be a plain object',
    }
  }

  const out: Record<string, ConditionValue> = {}
  for (const key of Object.keys(raw).sort()) {
    if (key.trim().length === 0) {
      return {
        ok: false,
        fieldPath: 'change.conditions',
        message: 'conditions keys must be non-empty strings',
      }
    }
    if (
      FORBIDDEN_PROTOTYPE_KEY_RE.test(key) ||
      FORBIDDEN_FIELD_SET.has(key) ||
      key === 'status' ||
      CREDENTIAL_CONDITION_KEY_RE.test(key)
    ) {
      return {
        ok: false,
        fieldPath: `change.conditions.${key}`,
        message: `Forbidden or credential-like condition key "${key}" is not allowed`,
      }
    }

    const val = raw[key]
    if (val === undefined) {
      return {
        ok: false,
        fieldPath: `change.conditions.${key}`,
        message: `conditions.${key} must not be undefined`,
      }
    }

    if (STRING_ONLY_CONDITION_KEYS.has(key)) {
      if (typeof val !== 'string' || val.trim().length === 0) {
        return {
          ok: false,
          fieldPath: `change.conditions.${key}`,
          message: `conditions.${key} must be a non-empty string`,
        }
      }
      out[key] = val.trim()
      continue
    }

    if (key === 'blocked' && !opts.allowLegacyConditions) {
      if (opts.kind !== 'progress' || opts.space !== 'project') {
        return {
          ok: false,
          fieldPath: 'change.conditions.blocked',
          message: 'conditions.blocked is only permitted on project progress records',
        }
      }
      if (typeof val !== 'boolean') {
        return {
          ok: false,
          fieldPath: 'change.conditions.blocked',
          message: 'conditions.blocked must be a boolean',
        }
      }
      out[key] = val
      continue
    }

    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length === 0) {
        return {
          ok: false,
          fieldPath: `change.conditions.${key}`,
          message: `conditions.${key} must not be empty or whitespace-only`,
        }
      }
      out[key] = trimmed
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        return {
          ok: false,
          fieldPath: `change.conditions.${key}`,
          message: `conditions.${key} must be a finite number`,
        }
      }
      out[key] = val
    } else if (typeof val === 'boolean') {
      out[key] = val
    } else {
      return {
        ok: false,
        fieldPath: `change.conditions.${key}`,
        message: `conditions.${key} must be a non-empty string, finite number, or boolean`,
      }
    }
  }
  return { ok: true, conditions: out }
}

export interface ValidatedChange {
  readonly change: ChangeInput
  readonly sanitizedChange: SanitizedChange
  readonly widensScope: boolean
}

export type ChangeValidationResult =
  | { readonly ok: true; readonly value: ValidatedChange }
  | { readonly ok: false; readonly result: ProposeResult }

export function validateChangeInput(
  target: Target,
  rawChange: unknown,
  binding: BindingContext,
  options: ProposeOptions,
): ChangeValidationResult {
  if (!isPlainObject(rawChange) || hasForbiddenPrototypeOwnKeys(rawChange)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('change must be an object', {
        fieldPath: 'change',
        missingFields: ['change'],
      }),
    }
  }

  const forbidden = findForbiddenFields(rawChange, true)
  if (forbidden.length > 0) {
    const rawStatus = rawChange['status']
    if (typeof rawStatus === 'string' && RESERVED_STATUS_SET.has(rawStatus)) {
      return {
        ok: false,
        result: makeWriteNeedsInput(`Reserved status "${rawStatus}" is not allowed`, {
          fieldPath: 'change.status',
        }),
      }
    }
    return {
      ok: false,
      result: makeWriteNeedsInput(
        `Forbidden caller-supplied field(s) on change: ${forbidden.join(', ')}`,
        { fieldPath: `change.${forbidden[0]!}` },
      ),
    }
  }

  const rawKind = rawChange['kind']
  if (typeof rawKind === 'string' && RESERVED_KIND_SET.has(rawKind)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(`Reserved kind "${rawKind}" is not allowed in v0.1.5`, {
        fieldPath: 'change.kind',
      }),
    }
  }
  if (typeof rawKind !== 'string' || !KIND_SET.has(rawKind)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('change.kind must be a valid v0.1.5 kind', {
        fieldPath: 'change.kind',
        missingFields: ['change.kind'],
      }),
    }
  }
  const kind = rawKind as RecordKind
  const isWorkingPlan = kind === 'working_plan'
  const exampleForKind = isWorkingPlan ? MINIMAL_WORKING_PLAN_EXAMPLE : MINIMAL_PROPOSE_EXAMPLE

  const allowedKeys = isWorkingPlan
    ? ALLOWED_WORKING_PLAN_CHANGE_KEYS
    : ALLOWED_STANDARD_CHANGE_KEYS
  for (const key of Object.keys(rawChange)) {
    if (!allowedKeys.has(key) || rawChange[key] === undefined) {
      if (!allowedKeys.has(key)) {
        return {
          ok: false,
          result: makeWriteNeedsInput(`Unexpected field "${key}" on ${kind} change`, {
            fieldPath: `change.${key}`,
            minimalExample: exampleForKind,
          }),
        }
      }
    }
  }

  const rawStage = rawChange['stage']
  if (typeof rawStage !== 'string' || !STAGE_SET.has(rawStage)) {
    return {
      ok: false,
      result: makeWriteNeedsInput('change.stage must be a valid v0.1.5 stage', {
        fieldPath: 'change.stage',
        minimalExample: exampleForKind,
        missingFields: ['change.stage'],
      }),
    }
  }
  const stage = rawStage as RecordStage

  if (kind === 'episode' && target.space !== 'personal') {
    return {
      ok: false,
      result: makeWriteNeedsInput('episode records are restricted to personal space', {
        fieldPath: 'target.space',
      }),
    }
  }

  if (isWorkingPlan && target.space !== 'project') {
    return {
      ok: false,
      result: makeWriteNeedsInput('working_plan records are restricted to project space', {
        fieldPath: 'target.space',
        minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
      }),
    }
  }

  const allowedStages = ALLOWED_STAGES_BY_KIND[kind]
  if (!allowedStages.includes(stage)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(`Stage "${stage}" is incompatible with kind "${kind}"`, {
        fieldPath: 'change.stage',
        minimalExample: exampleForKind,
      }),
    }
  }

  const rawTopic = rawChange['topic']
  const rawText = rawChange['text']
  const rawBasis = rawChange['basis']
  const rawRoots = rawChange['root_source_ids']
  const missing: string[] = []
  if (typeof rawTopic !== 'string' || rawTopic.trim().length === 0) missing.push('topic')
  if (typeof rawText !== 'string' || rawText.trim().length === 0) missing.push('text')
  if (typeof rawBasis !== 'string' || rawBasis.trim().length === 0) missing.push('basis')
  if (!Array.isArray(rawRoots) || rawRoots.length === 0) {
    missing.push('root_source_ids')
  }
  if (isWorkingPlan) {
    if (!Object.hasOwn(rawChange, 'conditions') || rawChange['conditions'] === undefined) {
      missing.push('conditions')
    }
    if (!Array.isArray(rawChange['based_on'])) {
      missing.push('based_on')
    }
    if (
      typeof rawChange['change_reason'] !== 'string' ||
      rawChange['change_reason'].trim().length === 0
    ) {
      missing.push('change_reason')
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      result: makeWriteNeedsInput(`Missing required field(s): ${missing.join(', ')}`, {
        fieldPath: `change.${missing[0]!}`,
        minimalExample: exampleForKind,
        missingFields: missing,
      }),
    }
  }

  const rootStrings: string[] = []
  for (let i = 0; i < (rawRoots as unknown[]).length; i++) {
    const entry = (rawRoots as unknown[])[i]
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput('root_source_ids must contain only non-empty strings', {
          fieldPath: `change.root_source_ids[${i}]`,
          minimalExample: exampleForKind,
          missingFields: ['root_source_ids'],
        }),
      }
    }
    rootStrings.push(entry.trim())
  }
  const rootSourceIds = deduplicateStrings(rootStrings)
  if (rootSourceIds.length === 0) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        'root_source_ids must contain at least one non-empty identifier',
        {
          fieldPath: 'change.root_source_ids',
          minimalExample: exampleForKind,
          missingFields: ['root_source_ids'],
        },
      ),
    }
  }

  const parsedCond = parseConditions(
    rawChange['conditions'],
    Object.hasOwn(rawChange, 'conditions'),
    {
      space: target.space,
      kind,
      requireExplicitObject: isWorkingPlan,
      allowLegacyConditions: options.allowLegacyConditions === true,
    },
  )
  if (!parsedCond.ok) {
    return {
      ok: false,
      result: makeWriteNeedsInput(parsedCond.message, {
        fieldPath: parsedCond.fieldPath,
        minimalExample: exampleForKind,
        missingFields: parsedCond.fieldPath === 'change.conditions' ? ['conditions'] : undefined,
      }),
    }
  }
  const conditions = parsedCond.conditions

  if (kind === 'observation' && stage === 'tested' && !hasNonEmptyConditions(conditions)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        'observation with stage "tested" requires non-empty conditions',
        {
          fieldPath: 'change.conditions',
          missingFields: ['conditions'],
        },
      ),
    }
  }

  if (isProdStatusClaim(kind, stage) && !isProductionCompatibleConditions(conditions)) {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        'deployment/acceptance claims and deployed/accepted stages require production-compatible conditions.environment',
        {
          fieldPath: 'change.conditions.environment',
          missingFields: ['conditions.environment'],
        },
      ),
    }
  }

  let replaces: RecordRef | undefined
  if (rawChange['replaces'] !== undefined) {
    const parsedRef = parseRecordRef(rawChange['replaces'], 'change.replaces')
    if (!parsedRef.ok) {
      return {
        ok: false,
        result: makeWriteNeedsInput(parsedRef.message, {
          fieldPath: parsedRef.fieldPath,
          minimalExample: exampleForKind,
          missingFields: ['replaces'],
        }),
      }
    }
    replaces = parsedRef.ref
  }

  let action: ChangeAction | undefined
  if (rawChange['action'] !== undefined) {
    if (typeof rawChange['action'] !== 'string' || !CHANGE_ACTION_SET.has(rawChange['action'])) {
      return {
        ok: false,
        result: makeWriteNeedsInput('Unsupported change.action', {
          fieldPath: 'change.action',
          minimalExample: exampleForKind,
        }),
      }
    }
    action = rawChange['action'] as ChangeAction
    if (isWorkingPlan) {
      if (action === 'withdraw') {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            'working_plan does not allow action "withdraw"; use "conclude" to close a plan',
            {
              fieldPath: 'change.action',
              minimalExample: MINIMAL_WORKING_PLAN_CONCLUDE_EXAMPLE,
            },
          ),
        }
      }
      if (!replaces) {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            `working_plan action "${action}" requires replaces { id, rev }`,
            {
              fieldPath: 'change.replaces',
              minimalExample:
                action === 'conclude'
                  ? MINIMAL_WORKING_PLAN_CONCLUDE_EXAMPLE
                  : MINIMAL_WORKING_PLAN_RESUME_EXAMPLE,
              missingFields: ['replaces'],
            },
          ),
        }
      }
    } else {
      if (action !== 'withdraw') {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            `action "${action}" is only supported on working_plan records`,
            {
              fieldPath: 'change.action',
              minimalExample: MINIMAL_PROPOSE_EXAMPLE,
            },
          ),
        }
      }
      if (!replaces) {
        return {
          ok: false,
          result: makeWriteNeedsInput('action "withdraw" requires replaces { id, rev }', {
            fieldPath: 'change.replaces',
            missingFields: ['replaces'],
          }),
        }
      }
    }
  }

  let nextStep: string | undefined
  if (rawChange['next_step'] !== undefined) {
    if (typeof rawChange['next_step'] !== 'string') {
      return {
        ok: false,
        result: makeWriteNeedsInput('next_step must be a non-empty string', {
          fieldPath: 'change.next_step',
          minimalExample: exampleForKind,
        }),
      }
    }
    const trimmedNext = normalizeLineEndings(rawChange['next_step']).trim()
    if (trimmedNext.length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput('next_step must not be empty or whitespace-only', {
          fieldPath: 'change.next_step',
          minimalExample: exampleForKind,
        }),
      }
    }
    nextStep = trimmedNext
  } else if (isWorkingPlan && action !== 'conclude') {
    return {
      ok: false,
      result: makeWriteNeedsInput(
        'working_plan requires non-empty next_step unless action is "conclude"',
        {
          fieldPath: 'change.next_step',
          minimalExample:
            action === 'resume'
              ? MINIMAL_WORKING_PLAN_RESUME_EXAMPLE
              : MINIMAL_WORKING_PLAN_EXAMPLE,
          missingFields: ['next_step'],
        },
      ),
    }
  }

  let basedOn: readonly RecordRef[] | undefined
  let changeReason: string | undefined
  let validUntil: string | undefined

  if (isWorkingPlan) {
    const rawBasedOn = rawChange['based_on'] as unknown[]
    if (rawBasedOn.length > MAX_BASED_ON_REFS) {
      return {
        ok: false,
        result: makeWriteNeedsInput(
          `working_plan based_on supports at most ${MAX_BASED_ON_REFS} references`,
          {
            fieldPath: 'change.based_on',
            minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
          },
        ),
      }
    }
    const parsedRefs: RecordRef[] = []
    const seenDeps = new Set<string>()
    for (let i = 0; i < rawBasedOn.length; i++) {
      const parsedDep = parseRecordRef(rawBasedOn[i], `change.based_on[${i}]`)
      if (!parsedDep.ok) {
        return {
          ok: false,
          result: makeWriteNeedsInput(parsedDep.message, {
            fieldPath: parsedDep.fieldPath,
            minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
          }),
        }
      }
      const depKey = `${parsedDep.ref.id}@${parsedDep.ref.rev}`
      if (seenDeps.has(depKey)) {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            `Duplicate reference "${depKey}" in working_plan based_on`,
            {
              fieldPath: `change.based_on[${i}]`,
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
        }
      }
      seenDeps.add(depKey)
      parsedRefs.push(parsedDep.ref)
    }
    basedOn = parsedRefs

    changeReason = normalizeLineEndings(rawChange['change_reason'] as string).trim()
    if (changeReason.length === 0) {
      return {
        ok: false,
        result: makeWriteNeedsInput('working_plan requires non-empty change_reason', {
          fieldPath: 'change.change_reason',
          minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
          missingFields: ['change_reason'],
        }),
      }
    }

    if (rawChange['valid_until'] !== undefined) {
      if (action === 'conclude') {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            'Concluded working_plan must not specify valid_until',
            {
              fieldPath: 'change.valid_until',
              minimalExample: MINIMAL_WORKING_PLAN_CONCLUDE_EXAMPLE,
            },
          ),
        }
      }
      if (
        typeof rawChange['valid_until'] !== 'string' ||
        !isValidUtcTimestamp(rawChange['valid_until'])
      ) {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            'valid_until must be a valid UTC timestamp (YYYY-MM-DDTHH:mm:ssZ)',
            {
              fieldPath: 'change.valid_until',
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
        }
      }
      validUntil = rawChange['valid_until']
    }
  }

  let linkedEventId: string | undefined
  if (rawChange['linked_event_id'] !== undefined) {
    if (target.space !== 'personal') {
      return {
        ok: false,
        result: makeWriteNeedsInput('linked_event_id is only allowed in personal space', {
          fieldPath: 'change.linked_event_id',
        }),
      }
    }
    if (
      typeof rawChange['linked_event_id'] !== 'string' ||
      rawChange['linked_event_id'].trim().length === 0
    ) {
      return {
        ok: false,
        result: makeWriteNeedsInput('linked_event_id must be a non-empty string', {
          fieldPath: 'change.linked_event_id',
        }),
      }
    }
    linkedEventId = rawChange['linked_event_id'].trim()
  }

  let excerptOf: RecordRef | undefined
  let widensScope = false
  if (rawChange['excerpt_of'] !== undefined) {
    if (target.space === 'personal') {
      return {
        ok: false,
        result: makeWriteNeedsInput(
          'excerpt_of is only valid when promoting a personal record to project or global space',
          { fieldPath: 'change.excerpt_of' },
        ),
      }
    }
    const parsedExcerpt = parseRecordRef(rawChange['excerpt_of'], 'change.excerpt_of')
    if (!parsedExcerpt.ok) {
      return {
        ok: false,
        result: makeWriteNeedsInput(parsedExcerpt.message, {
          fieldPath: parsedExcerpt.fieldPath,
          missingFields: ['excerpt_of'],
        }),
      }
    }
    excerptOf = parsedExcerpt.ref
    if (!options.lookupPersonalRecord) {
      return {
        ok: false,
        result: makeWriteNeedsInput('Personal record verification is unavailable for excerpt_of', {
          fieldPath: 'change.excerpt_of',
        }),
      }
    }
    const lookupRes = options.lookupPersonalRecord(excerptOf, binding.actor_id)
    if (!lookupRes) {
      return {
        ok: false,
        result: makeWriteNeedsInput(
          'Cannot verify ownership of personal record referenced by excerpt_of',
          { fieldPath: 'change.excerpt_of' },
        ),
      }
    }
    const personalRec = lookupRes.record
    const ownerId = personalRec.owner_actor_id ?? personalRec.actor_id
    if (
      personalRec.space !== 'personal' ||
      ownerId !== binding.actor_id ||
      personalRec.id !== excerptOf.id ||
      personalRec.rev !== excerptOf.rev ||
      personalRec.status === 'withdrawn'
    ) {
      return {
        ok: false,
        result: makeWriteNeedsInput(
          'Personal record referenced by excerpt_of is not owned or unavailable',
          { fieldPath: 'change.excerpt_of' },
        ),
      }
    }
    widensScope = true
  }

  let participants: readonly string[] | undefined
  if (rawChange['participants'] !== undefined) {
    if (!Array.isArray(rawChange['participants'])) {
      return {
        ok: false,
        result: makeWriteNeedsInput('participants must be an array of strings', {
          fieldPath: 'change.participants',
        }),
      }
    }
    const validParticipants: string[] = []
    for (let i = 0; i < rawChange['participants'].length; i++) {
      const p = rawChange['participants'][i]
      if (typeof p !== 'string' || p.trim().length === 0) {
        return {
          ok: false,
          result: makeWriteNeedsInput('participants entries must be non-empty strings', {
            fieldPath: `change.participants[${i}]`,
          }),
        }
      }
      validParticipants.push(p.trim())
    }
    participants = deduplicateStrings(validParticipants)
  }

  let eventTime: string | undefined
  if (rawChange['event_time'] !== undefined) {
    if (
      typeof rawChange['event_time'] !== 'string' ||
      rawChange['event_time'].trim().length === 0
    ) {
      return {
        ok: false,
        result: makeWriteNeedsInput('event_time must be a non-empty string', {
          fieldPath: 'change.event_time',
        }),
      }
    }
    eventTime = rawChange['event_time'].trim()
  }

  let firsthand: boolean | undefined
  if (rawChange['firsthand'] !== undefined) {
    if (typeof rawChange['firsthand'] !== 'boolean') {
      return {
        ok: false,
        result: makeWriteNeedsInput('firsthand must be a boolean', {
          fieldPath: 'change.firsthand',
        }),
      }
    }
    firsthand = rawChange['firsthand']
  }

  const topic = (rawTopic as string).trim()
  const text = normalizeLineEndings(rawText as string).trim()
  const basis = normalizeLineEndings(rawBasis as string).trim()

  if (widensScope && excerptOf) {
    const excerptFields: Array<[string, string]> = [
      ['topic', topic],
      ['text', text],
      ['basis', basis],
    ]
    if (nextStep) {
      excerptFields.push(['next_step', nextStep])
    }
    if (eventTime) {
      excerptFields.push(['event_time', eventTime])
    }
    for (let i = 0; i < rootSourceIds.length; i++) {
      excerptFields.push([`root_source_ids[${i}]`, rootSourceIds[i]!])
    }
    if (participants) {
      for (let i = 0; i < participants.length; i++) {
        excerptFields.push([`participants[${i}]`, participants[i]!])
      }
    }
    for (const [k, v] of Object.entries(conditions)) {
      if (typeof v === 'string') {
        excerptFields.push([`conditions.${k}`, v])
      }
    }

    for (const [fieldName, content] of excerptFields) {
      for (const pattern of PRIVATE_LOCATOR_PATTERNS) {
        if (pattern.test(content)) {
          return {
            ok: false,
            result: makeWriteNeedsInput(
              `Shared excerpt must strip private locators before proposing (found in ${fieldName})`,
              { fieldPath: `change.${fieldName}` },
            ),
          }
        }
      }
      if (content.includes(excerptOf.id)) {
        return {
          ok: false,
          result: makeWriteNeedsInput(
            `Shared excerpt must not expose personal record identifiers (found in ${fieldName})`,
            { fieldPath: `change.${fieldName}` },
          ),
        }
      }
    }
  }

  const rejectedContentReason = detectRejectedContent({
    topic,
    text,
    basis,
    next_step: nextStep,
    change_reason: changeReason,
    conditions,
    root_source_ids: rootSourceIds,
    participants,
    event_time: eventTime,
    linked_event_id: linkedEventId,
  })
  if (rejectedContentReason) {
    return {
      ok: false,
      result: makeWriteNeedsInput(rejectedContentReason, {
        fieldPath: 'change.text',
        minimalExample: exampleForKind,
      }),
    }
  }

  const sanitizedChange: SanitizedChange = isWorkingPlan
    ? {
        kind,
        stage,
        topic,
        conditions,
        text,
        basis,
        root_source_ids: rootSourceIds,
        based_on: basedOn ?? [],
        change_reason: changeReason!,
        ...(nextStep ? { next_step: nextStep } : {}),
        ...(replaces ? { replaces } : {}),
        ...(action ? { action } : {}),
        ...(validUntil !== undefined ? { valid_until: validUntil } : {}),
      }
    : {
        kind,
        stage,
        topic,
        text,
        basis,
        root_source_ids: rootSourceIds,
        ...(Object.keys(conditions).length > 0 ? { conditions } : {}),
        ...(replaces ? { replaces } : {}),
        ...(nextStep ? { next_step: nextStep } : {}),
        ...(linkedEventId ? { linked_event_id: linkedEventId } : {}),
        ...(action ? { action } : {}),
        ...(participants && participants.length > 0 ? { participants } : {}),
        ...(eventTime ? { event_time: eventTime } : {}),
        ...(firsthand !== undefined ? { firsthand } : {}),
      }

  const normalizedChange: ChangeInput = {
    ...sanitizedChange,
    ...(excerptOf ? { excerpt_of: excerptOf } : {}),
  }

  return {
    ok: true,
    value: {
      change: normalizedChange,
      sanitizedChange,
      widensScope,
    },
  }
}

/**
 * Pure read-time `working_plan` state and dependency status derivation (D2 §3.2).
 *
 * Evaluation order:
 * 1. Non-head / superseded revision -> `'superseded'`
 * 2. Closed (`plan_closed: true` / `plan_action: 'conclude'`) -> `'concluded'`
 * 3. `readNow >= valid_until` -> `'expired'`
 * 4. Any `based_on` dependency no longer active confirmed non-preference formal or unverifiable -> `'needs_recheck'`
 * 5. Otherwise -> `'current'`
 */
export function deriveWorkingPlanState(
  record: RecordEntry,
  partitionRecords: readonly RecordEntry[],
  readNow: string,
  options?: {
    readonly canInspectRef?: (ref: RecordRef) => boolean
  },
): DerivedWorkingPlanState {
  const byExactRef = new Map<string, RecordEntry>()
  const latestById = new Map<string, RecordEntry>()
  for (const r of partitionRecords) {
    byExactRef.set(`${r.id}@${r.rev}`, r)
    const prev = latestById.get(r.id)
    if (!prev || r.rev > prev.rev) {
      latestById.set(r.id, r)
    }
  }

  const chainHead = latestById.get(record.id) ?? record
  const currentMaintainer = chainHead.actor_id
  const basedOn = record.based_on ?? []
  const basedOnStatus: BasedOnStatusEntry[] = []
  const reasonParts: string[] = []
  let hasHiddenUnverifiableEdge = false

  for (const dep of basedOn) {
    if (options?.canInspectRef && !options.canInspectRef(dep)) {
      hasHiddenUnverifiableEdge = true
      continue
    }

    const depExact = byExactRef.get(`${dep.id}@${dep.rev}`)
    const depLatest = latestById.get(dep.id)
    const latestConfirmedRev =
      depLatest &&
      depLatest.status === 'confirmed' &&
      depLatest.kind !== 'preference' &&
      depLatest.kind !== 'working_plan' &&
      isFormalCategoryWrite('project', depLatest.kind, depLatest.stage)
        ? depLatest.rev
        : undefined

    if (
      !depExact ||
      depExact.kind === 'preference' ||
      depExact.kind === 'working_plan' ||
      !isFormalCategoryWrite('project', depExact.kind, depExact.stage)
    ) {
      basedOnStatus.push({ id: dep.id, rev: dep.rev, state: 'unavailable' })
      reasonParts.push(`${dep.id}@${dep.rev} 无法复核`)
    } else if (depExact.status === 'confirmed') {
      basedOnStatus.push({ id: dep.id, rev: dep.rev, state: 'confirmed' })
    } else if (depExact.status === 'superseded') {
      basedOnStatus.push({
        id: dep.id,
        rev: dep.rev,
        state: 'superseded',
        ...(latestConfirmedRev !== undefined ? { latest_confirmed_rev: latestConfirmedRev } : {}),
      })
      if (latestConfirmedRev !== undefined) {
        reasonParts.push(`${dep.id}@${dep.rev} 已由 ${dep.id}@${latestConfirmedRev} 替代`)
      } else {
        reasonParts.push(`${dep.id}@${dep.rev} 已替代且无现行确认版本`)
      }
    } else if (depExact.status === 'withdrawn') {
      basedOnStatus.push({ id: dep.id, rev: dep.rev, state: 'withdrawn' })
      reasonParts.push(`${dep.id}@${dep.rev} 已撤回`)
    } else {
      basedOnStatus.push({ id: dep.id, rev: dep.rev, state: 'unavailable' })
      reasonParts.push(`${dep.id}@${dep.rev} 无法复核`)
    }
  }

  if (hasHiddenUnverifiableEdge && reasonParts.length === 0) {
    reasonParts.push('关联依据需重新复核')
  }

  if (record.status === 'superseded' || record.rev < chainHead.rev) {
    return {
      plan_state: 'superseded',
      based_on_status: basedOnStatus,
      current_maintainer: currentMaintainer,
      next_owner: null,
    }
  }

  if (record.plan_closed === true || record.plan_action === 'conclude') {
    return {
      plan_state: 'concluded',
      based_on_status: basedOnStatus,
      current_maintainer: currentMaintainer,
      next_owner: null,
    }
  }

  if (record.valid_until !== undefined) {
    const readMs = parseUtcTimestampMs(readNow)
    const untilMs = parseUtcTimestampMs(record.valid_until)
    if (readMs !== undefined && untilMs !== undefined && readMs >= untilMs) {
      return {
        plan_state: 'expired',
        based_on_status: basedOnStatus,
        current_maintainer: currentMaintainer,
        next_owner: null,
      }
    }
  }

  if (reasonParts.length > 0) {
    return {
      plan_state: 'needs_recheck',
      plan_state_reason: reasonParts.join('；'),
      based_on_status: basedOnStatus,
      current_maintainer: currentMaintainer,
      next_owner: null,
    }
  }

  return {
    plan_state: 'current',
    based_on_status: basedOnStatus,
    current_maintainer: currentMaintainer,
    next_owner: null,
  }
}
