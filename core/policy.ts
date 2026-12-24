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
  SPACES,
  STAGES,
  deriveConclusionCategory,
} from './types.ts'
import type {
  BindingContext,
  ChangeAction,
  ChangeInput,
  ConclusionCategory,
  Conditions,
  ConditionValue,
  ErrorResult,
  ProposeOptions,
  ProposeResult,
  RecordKind,
  RecordRef,
  RecordStage,
  RiskInput,
  RiskReason,
  SanitizedChange,
  Space,
  Target,
} from './types.ts'

export { deriveConclusionCategory }

const MAX_TOPIC_LENGTH = 200
const MAX_TEXT_LENGTH = 4000
const MAX_BASIS_LENGTH = 2000
const MAX_NEXT_STEP_LENGTH = 1000

const SPACE_SET: ReadonlySet<string> = new Set(SPACES)
const KIND_SET: ReadonlySet<string> = new Set(KINDS)
const STAGE_SET: ReadonlySet<string> = new Set(STAGES)
const PRODUCER_SET: ReadonlySet<string> = new Set(PRODUCERS)
const RESERVED_PRODUCER_SET: ReadonlySet<string> = new Set(RESERVED_PRODUCERS)
const RESERVED_KIND_SET: ReadonlySet<string> = new Set(RESERVED_KINDS)
const RESERVED_STATUS_SET: ReadonlySet<string> = new Set(RESERVED_STATUSES)
const FORBIDDEN_FIELD_SET: ReadonlySet<string> = new Set(FORBIDDEN_CALLER_FIELDS)
const CHANGE_ACTION_SET: ReadonlySet<string> = new Set(CHANGE_ACTIONS)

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
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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

  for (const key of Object.keys(value)) {
    const v = value[key]
    if (v === undefined) continue
    if (FORBIDDEN_FIELD_SET.has(key)) {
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

  const fieldsToScan: Array<[string, string]> = [
    ['topic', change.topic],
    ['text', change.text],
    ['basis', change.basis],
  ]
  if (change.next_step) {
    fieldsToScan.push(['next_step', change.next_step])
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

function makeNeedsInput(message: string, missingFields?: readonly string[]): ProposeResult {
  return {
    status: 'needs_input',
    reasons: [],
    message,
    ...(missingFields && missingFields.length > 0 ? { missing_fields: missingFields } : {}),
  }
}

export type BindingValidationResult =
  | { readonly ok: true; readonly binding: BindingContext }
  | { readonly ok: false; readonly result: ProposeResult }

export function validateBinding(raw: unknown): BindingValidationResult {
  if (!isPlainObject(raw)) {
    return { ok: false, result: makeNeedsInput('Invalid binding context') }
  }
  const actorId = typeof raw['actor_id'] === 'string' ? raw['actor_id'].trim() : ''
  const host = typeof raw['host'] === 'string' ? raw['host'].trim() : ''
  const instance = typeof raw['instance'] === 'string' ? raw['instance'].trim() : ''
  const producer = typeof raw['producer'] === 'string' ? raw['producer'].trim() : ''

  if (!actorId || !host || !instance) {
    return {
      ok: false,
      result: makeNeedsInput('Binding context requires non-empty actor_id, host, and instance'),
    }
  }
  if (RESERVED_PRODUCER_SET.has(producer)) {
    return {
      ok: false,
      result: makeNeedsInput(`Reserved producer "${producer}" is not allowed on the v0.1 agent channel`),
    }
  }
  if (!PRODUCER_SET.has(producer)) {
    return {
      ok: false,
      result: makeNeedsInput(`Unsupported producer "${producer}"`),
    }
  }

  const rawBound = raw['bound_project_id']
  let boundProjectId: string | null | undefined = undefined
  if (rawBound === null) {
    boundProjectId = null
  } else if (typeof rawBound === 'string') {
    const trimmed = rawBound.trim()
    if (trimmed.length === 0) {
      return { ok: false, result: makeNeedsInput('bound_project_id must be non-empty when set') }
    }
    boundProjectId = trimmed
  } else if (rawBound !== undefined) {
    return { ok: false, result: makeNeedsInput('Invalid bound_project_id in binding context') }
  }

  return {
    ok: true,
    binding: {
      actor_id: actorId,
      host,
      instance,
      producer: producer as BindingContext['producer'],
      ...(boundProjectId !== undefined ? { bound_project_id: boundProjectId } : {}),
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
  if (!isPlainObject(rawTarget)) {
    return { ok: false, result: makeNeedsInput('Target must be an object', ['target']) }
  }
  const forbidden = findForbiddenFields(rawTarget, false)
  if (forbidden.length > 0) {
    return {
      ok: false,
      result: makeNeedsInput(`Forbidden caller-supplied field(s) on target: ${forbidden.join(', ')}`),
    }
  }

  const rawSpace = rawTarget['space']
  if (typeof rawSpace !== 'string' || !SPACE_SET.has(rawSpace)) {
    return {
      ok: false,
      result: makeNeedsInput('target.space must be one of global, project, personal', ['target.space']),
    }
  }
  const space = rawSpace as Space
  const rawProjectId = rawTarget['project_id']

  if (space === 'global') {
    if (rawProjectId !== undefined) {
      return {
        ok: false,
        result: makeNeedsInput('global target must not specify project_id'),
      }
    }
    return { ok: true, target: { space: 'global' } }
  }

  if (space === 'project') {
    if (typeof rawProjectId !== 'string' || rawProjectId.trim().length === 0) {
      return {
        ok: false,
        result: makeNeedsInput('project target requires non-empty project_id', ['target.project_id']),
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
  if (rawProjectId !== undefined) {
    if (typeof rawProjectId !== 'string' || rawProjectId.trim().length === 0) {
      return {
        ok: false,
        result: makeNeedsInput('personal target project_id must be a non-empty string when provided'),
      }
    }
    return { ok: true, target: { space: 'personal', project_id: rawProjectId.trim() } }
  }
  return { ok: true, target: { space: 'personal' } }
}

function parseRecordRef(raw: unknown, fieldName: string): { ok: true; ref: RecordRef } | { ok: false; message: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, message: `${fieldName} must be an object with { id, rev }` }
  }
  const id = raw['id']
  const rev = raw['rev']
  if (typeof id !== 'string' || id.trim().length === 0) {
    return { ok: false, message: `${fieldName}.id must be a non-empty string` }
  }
  if (typeof rev !== 'number' || !Number.isInteger(rev) || rev < 1) {
    return { ok: false, message: `${fieldName}.rev must be a positive integer` }
  }
  return { ok: true, ref: { id: id.trim(), rev } }
}

function parseConditions(raw: unknown): { ok: true; conditions: Conditions } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, conditions: {} }
  if (!isPlainObject(raw)) {
    return { ok: false, message: 'conditions must be a plain object' }
  }
  const out: Record<string, ConditionValue> = {}
  for (const key of Object.keys(raw).sort()) {
    const val = raw[key]
    if (val === undefined) continue
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) {
        out[key] = trimmed
      }
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        return { ok: false, message: `conditions.${key} must be a finite number` }
      }
      out[key] = val
    } else if (typeof val === 'boolean') {
      out[key] = val
    } else {
      return { ok: false, message: `conditions.${key} must be a string, number, or boolean` }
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
  if (!isPlainObject(rawChange)) {
    return { ok: false, result: makeNeedsInput('change must be an object', ['change']) }
  }

  const forbidden = findForbiddenFields(rawChange, true)
  if (forbidden.length > 0) {
    const rawStatus = rawChange['status']
    if (typeof rawStatus === 'string' && RESERVED_STATUS_SET.has(rawStatus)) {
      return {
        ok: false,
        result: makeNeedsInput(`Reserved status "${rawStatus}" is not allowed`),
      }
    }
    return {
      ok: false,
      result: makeNeedsInput(`Forbidden caller-supplied field(s) on change: ${forbidden.join(', ')}`),
    }
  }

  const rawKind = rawChange['kind']
  if (typeof rawKind === 'string' && RESERVED_KIND_SET.has(rawKind)) {
    return {
      ok: false,
      result: makeNeedsInput(`Reserved kind "${rawKind}" is not allowed in v0.1`),
    }
  }
  if (typeof rawKind !== 'string' || !KIND_SET.has(rawKind)) {
    return {
      ok: false,
      result: makeNeedsInput('change.kind must be a valid v0.1 kind', ['change.kind']),
    }
  }
  const kind = rawKind as RecordKind

  const rawStage = rawChange['stage']
  if (typeof rawStage !== 'string' || !STAGE_SET.has(rawStage)) {
    return {
      ok: false,
      result: makeNeedsInput('change.stage must be a valid v0.1 stage', ['change.stage']),
    }
  }
  const stage = rawStage as RecordStage

  if (kind === 'episode' && target.space !== 'personal') {
    return {
      ok: false,
      result: makeNeedsInput('episode records are restricted to personal space'),
    }
  }

  const allowedStages = ALLOWED_STAGES_BY_KIND[kind]
  if (!allowedStages.includes(stage)) {
    return {
      ok: false,
      result: makeNeedsInput(`Stage "${stage}" is incompatible with kind "${kind}"`),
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
  if (missing.length > 0) {
    return {
      ok: false,
      result: makeNeedsInput(`Missing required field(s): ${missing.join(', ')}`, missing),
    }
  }

  const rootStrings: string[] = []
  for (const entry of rawRoots as unknown[]) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      return {
        ok: false,
        result: makeNeedsInput('root_source_ids must contain only non-empty strings', ['root_source_ids']),
      }
    }
    rootStrings.push(entry.trim())
  }
  const rootSourceIds = deduplicateStrings(rootStrings)
  if (rootSourceIds.length === 0) {
    return {
      ok: false,
      result: makeNeedsInput('root_source_ids must contain at least one non-empty identifier', ['root_source_ids']),
    }
  }

  const parsedCond = parseConditions(rawChange['conditions'])
  if (!parsedCond.ok) {
    return { ok: false, result: makeNeedsInput(parsedCond.message, ['conditions']) }
  }
  const conditions = parsedCond.conditions

  if (kind === 'observation' && stage === 'tested' && !hasNonEmptyConditions(conditions)) {
    return {
      ok: false,
      result: makeNeedsInput('observation with stage "tested" requires non-empty conditions', ['conditions']),
    }
  }

  if (isProdStatusClaim(kind, stage) && !isProductionCompatibleConditions(conditions)) {
    return {
      ok: false,
      result: makeNeedsInput(
        'deployment/acceptance claims and deployed/accepted stages require production-compatible conditions.environment',
        ['conditions.environment'],
      ),
    }
  }

  let replaces: RecordRef | undefined
  if (rawChange['replaces'] !== undefined) {
    const parsedRef = parseRecordRef(rawChange['replaces'], 'replaces')
    if (!parsedRef.ok) {
      return { ok: false, result: makeNeedsInput(parsedRef.message, ['replaces']) }
    }
    replaces = parsedRef.ref
  }

  let action: ChangeAction | undefined
  if (rawChange['action'] !== undefined) {
    if (typeof rawChange['action'] !== 'string' || !CHANGE_ACTION_SET.has(rawChange['action'])) {
      return { ok: false, result: makeNeedsInput('Unsupported change.action; only "withdraw" is valid') }
    }
    action = rawChange['action'] as ChangeAction
    if (!replaces) {
      return {
        ok: false,
        result: makeNeedsInput('action "withdraw" requires replaces { id, rev }', ['replaces']),
      }
    }
  }

  let nextStep: string | undefined
  if (rawChange['next_step'] !== undefined) {
    if (typeof rawChange['next_step'] !== 'string') {
      return { ok: false, result: makeNeedsInput('next_step must be a string') }
    }
    const trimmedNext = normalizeLineEndings(rawChange['next_step']).trim()
    if (trimmedNext.length > 0) {
      nextStep = trimmedNext
    }
  }

  let linkedEventId: string | undefined
  if (rawChange['linked_event_id'] !== undefined) {
    if (target.space !== 'personal') {
      return {
        ok: false,
        result: makeNeedsInput('linked_event_id is only allowed in personal space'),
      }
    }
    if (typeof rawChange['linked_event_id'] !== 'string' || rawChange['linked_event_id'].trim().length === 0) {
      return { ok: false, result: makeNeedsInput('linked_event_id must be a non-empty string') }
    }
    linkedEventId = rawChange['linked_event_id'].trim()
  }

  let excerptOf: RecordRef | undefined
  let widensScope = false
  if (rawChange['excerpt_of'] !== undefined) {
    if (target.space === 'personal') {
      return {
        ok: false,
        result: makeNeedsInput('excerpt_of is only valid when promoting a personal record to project or global space'),
      }
    }
    const parsedExcerpt = parseRecordRef(rawChange['excerpt_of'], 'excerpt_of')
    if (!parsedExcerpt.ok) {
      return { ok: false, result: makeNeedsInput(parsedExcerpt.message, ['excerpt_of']) }
    }
    excerptOf = parsedExcerpt.ref
    if (!options.lookupPersonalRecord) {
      return {
        ok: false,
        result: makeNeedsInput('Personal record verification is unavailable for excerpt_of'),
      }
    }
    const lookupRes = options.lookupPersonalRecord(excerptOf, binding.actor_id)
    if (!lookupRes) {
      return {
        ok: false,
        result: makeNeedsInput('Cannot verify ownership of personal record referenced by excerpt_of'),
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
        result: makeNeedsInput('Personal record referenced by excerpt_of is not owned or unavailable'),
      }
    }
    widensScope = true
  }

  let participants: readonly string[] | undefined
  if (rawChange['participants'] !== undefined) {
    if (!Array.isArray(rawChange['participants'])) {
      return { ok: false, result: makeNeedsInput('participants must be an array of strings') }
    }
    const validParticipants: string[] = []
    for (const p of rawChange['participants']) {
      if (typeof p !== 'string' || p.trim().length === 0) {
        return { ok: false, result: makeNeedsInput('participants entries must be non-empty strings') }
      }
      validParticipants.push(p.trim())
    }
    participants = deduplicateStrings(validParticipants)
  }

  let eventTime: string | undefined
  if (rawChange['event_time'] !== undefined) {
    if (typeof rawChange['event_time'] !== 'string' || rawChange['event_time'].trim().length === 0) {
      return { ok: false, result: makeNeedsInput('event_time must be a non-empty string') }
    }
    eventTime = rawChange['event_time'].trim()
  }

  let firsthand: boolean | undefined
  if (rawChange['firsthand'] !== undefined) {
    if (typeof rawChange['firsthand'] !== 'boolean') {
      return { ok: false, result: makeNeedsInput('firsthand must be a boolean') }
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
            result: makeNeedsInput(
              `Shared excerpt must strip private locators before proposing (found in ${fieldName})`,
            ),
          }
        }
      }
      if (content.includes(excerptOf.id)) {
        return {
          ok: false,
          result: makeNeedsInput(
            `Shared excerpt must not expose personal record identifiers (found in ${fieldName})`,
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
    conditions,
    root_source_ids: rootSourceIds,
    participants,
    event_time: eventTime,
    linked_event_id: linkedEventId,
  })
  if (rejectedContentReason) {
    return { ok: false, result: makeNeedsInput(rejectedContentReason) }
  }

  const sanitizedChange: SanitizedChange = {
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
