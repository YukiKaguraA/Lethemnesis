// Standalone, zero-dependency read-only Lethemnesis archive verifier & explorer (v0.1.5 + legacy v0.1 stdin).
// Uses ONLY Node.js built-in standard library modules. Never loads Lethemnesis core, SQLite, MCP, or network.
// Verification here proves structural & referential integrity of an archive; it does not grant runtime import trust.
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { TextDecoder } from 'node:util'

class BadBundle extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function check(cond, code = 'structure') {
  if (!cond) throw new BadBundle(code)
}

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
])
const WINDOWS_FORBIDDEN_ID_CHARS = /[<>:"/\\|?*]/
const ASCII_CONTROL_CHARS = /[\x00-\x1f\x7f]/

const PRIVATE_LOCATOR_RE =
  /(?:\b(?:personal|file):\/\/|\b[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s"'])\/(?:Users|home|private|tmp|var|mnt|opt|root)\/|https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$))/iu
const CREDENTIAL_RE =
  /(?:-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\bBearer\s+[A-Za-z0-9\-._~+/=]{16,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{30,}|xox[baprs]-[A-Za-z0-9-]{10,})\b|\b(?:api[_-]?key|auth(?:orization)?|(?:access|refresh|action|api|csrf|auth)?[_-]?token|password|passwd|client[_-]?secret|private[_-]?key|secret[_-]?key|secret)\s*[:=]\s*\S|https?:\/\/[^/\s:@]+:[^/\s:@]+@)/i
const LEGACY_REVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/\?proposal=(P\d+)$/

const FORBIDDEN_CONDITION_KEYS = new Set([
  '__proto__', 'prototype', 'constructor',
  'actor_id', 'host', 'producer', 'instance', 'owner_actor_id', 'reviewer',
  'pinned', 'status', 'bound_project_id', 'approved', 'seed', 'source_cursor',
  'main_verified', 'caller_role', 'role', 'is_main', 'reviewed_by',
  'owner_initiated_by', 'owner_action_id', 'owner_operation_id', 'review_url',
  'origin', 'partition_rev', 'plan_state', 'include_global',
])
const SECRET_CONDITION_KEY_RE = /(?:token|secret)$|^(?:password|api[_-]?key|authorization)$/i

const V01_KINDS = [
  'progress', 'observation', 'hypothesis', 'experience', 'episode',
  'decision', 'preference', 'deployment', 'acceptance',
]
const V015_KINDS = [...V01_KINDS, 'working_plan']
const STAGES = ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted']
const ALLOWED_STAGES_BY_KIND = {
  working_plan: ['general'],
  deployment: ['deployed'],
  acceptance: ['accepted'],
  preference: ['general', 'planned'],
  progress: ['general', 'planned', 'implemented', 'tested'],
  hypothesis: ['general', 'planned', 'implemented', 'tested'],
  observation: ['general', 'implemented', 'tested', 'deployed', 'accepted'],
  experience: ['general', 'implemented', 'tested', 'deployed', 'accepted'],
  episode: ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted'],
  decision: ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted'],
}
const RISK_REASONS = new Set([
  'global_change', 'decision_change', 'long_term_preference',
  'prod_status', 'formal_revision', 'scope_upgrade',
])
const RECORD_STATUSES = ['normal', 'confirmed', 'superseded', 'withdrawn']
const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected']
const PROPOSAL_ORIGINS = ['agent_propose', 'owner_reopen', 'owner_correct', 'owner_withdraw']
const OWNER_ACTIONS = ['reopen', 'correct', 'withdraw', 'pin', 'unpin', 'approve', 'reject', 'defer', 'batch']
const PIN_ACTIONS = ['pin', 'unpin', 'auto_unpin_on_supersede', 'auto_unpin_on_withdraw']

const obj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const nonNegInt = (x) => Number.isSafeInteger(x) && x >= 0
const positive = (x) => Number.isSafeInteger(x) && x > 0
const hex64 = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)
const text = (x) => typeof x === 'string' && x.trim().length > 0 && !PRIVATE_LOCATOR_RE.test(x) && !CREDENTIAL_RE.test(x)
const strings = (x) => Array.isArray(x) && x.length > 0 && x.every(text)
const uniqueStrings = (x) => Array.isArray(x) && x.every(text) && new Set(x).size === x.length
const refStr = (r) => `${r.id}@${String(r.rev)}`
const opKey = (r) => JSON.stringify([r.actor_id, r.host, r.instance, r.operation_id])
const ownerOpKey = (r) => JSON.stringify([r.reviewer, r.owner_operation_id])
const ident = (x) => [x.actor_id, x.host, x.instance]
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

function hasOnlyKeys(target, allowedSet) {
  return obj(target) && Object.keys(target).every((k) => allowedSet.has(k))
}

function hasExactKeys(target, requiredList) {
  if (!obj(target)) return false
  const keys = Object.keys(target)
  return keys.length === requiredList.length && requiredList.every((k) => Object.hasOwn(target, k))
}

function validUtc(s) {
  if (typeof s !== 'string') return false
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(s)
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

function validPartitionId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return false
  if (id !== id.trim()) return false
  if (id === '.' || id === '..' || id.includes('..') || id.includes('/') || id.includes('\\')) return false
  if (ASCII_CONTROL_CHARS.test(id) || WINDOWS_FORBIDDEN_ID_CHARS.test(id)) return false
  if (id.endsWith('.') || id.endsWith(' ')) return false
  if (FORBIDDEN_PROTOTYPE_KEYS.has(id)) return false
  if (PRIVATE_LOCATOR_RE.test(id) || CREDENTIAL_RE.test(id)) return false
  const base = id.split('.')[0]?.toUpperCase() ?? ''
  if (WINDOWS_RESERVED_BASENAMES.has(base)) return false
  return true
}

function validRecordRef(r) {
  return hasExactKeys(r, ['id', 'rev']) && text(r.id) && positive(r.rev)
}

/**
 * Iterative RFC 8259 token scanner executed on a string that has already passed `JSON.parse`.
 * Detects duplicate object property keys (including `\uXXXX`-escaped duplicates) and
 * prototype-pollution property names (`__proto__`, `constructor`, `prototype`) at any depth.
 */
function scanJsonKeys(jsonText) {
  const stack = []
  const len = jsonText.length
  let i = 0
  while (i < len) {
    const ch = jsonText[i]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1
      continue
    }
    if (ch === '{') {
      stack.push(new Set())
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
          const keyName = rawInner.includes('\\') ? JSON.parse(jsonText.slice(start, end)) : rawInner
          check(!FORBIDDEN_PROTOTYPE_KEYS.has(keyName), 'forbidden-key')
          check(!top.has(keyName), 'duplicate-key')
          top.add(keyName)
        }
        i += 1
      }
      continue
    }
    i += 1
  }
}

function parseStrictJsonBuffer(raw) {
  check(Buffer.isBuffer(raw) && raw.byteLength > 0, 'empty')
  check(!(raw.byteLength >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), 'bom')
  let decoded
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    throw new BadBundle('encoding')
  }
  let parsed
  try {
    parsed = JSON.parse(decoded)
  } catch {
    throw new BadBundle('json')
  }
  scanJsonKeys(decoded)
  check(obj(parsed), 'structure')
  return parsed
}

function scanTreeHygiene(value, isLegacyV01, allowLegacyReviewUrlHere = false) {
  if (typeof value === 'string') {
    check(!PRIVATE_LOCATOR_RE.test(value) && !CREDENTIAL_RE.test(value), 'private-or-secret')
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanTreeHygiene(item, isLegacyV01, false)
    return
  }
  if (!obj(value)) return
  for (const k of Object.keys(value)) {
    check(!FORBIDDEN_PROTOTYPE_KEYS.has(k), 'forbidden-key')
    const v = value[k]
    if (k === 'review_url') {
      check(isLegacyV01 && allowLegacyReviewUrlHere && typeof v === 'string', 'live-url')
      const m = LEGACY_REVIEW_URL_RE.exec(v)
      check(
        Boolean(m) &&
          Number(m[1]) <= 65535 &&
          m[2] === value.id &&
          positive(value.candidate_rev) &&
          value.status !== 'recorded',
        'live-url',
      )
      continue
    }
    scanTreeHygiene(v, isLegacyV01, false)
  }
}

function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(',')}}`
}

function normalizeConditions(cond) {
  if (!cond) return {}
  const out = {}
  for (const k of Object.keys(cond).sort()) {
    const v = cond[k]
    if (v === undefined) continue
    if (typeof v === 'string') {
      const trimmed = v.trim()
      if (trimmed.length > 0) out[k] = trimmed
    } else {
      out[k] = v
    }
  }
  return out
}

function validateConditions(cond, schemaVersion, kind, space, migratedFromSchema) {
  check(obj(cond), 'conditions')
  for (const [k, v] of Object.entries(cond)) {
    check(text(k), 'conditions')
    check(!FORBIDDEN_PROTOTYPE_KEYS.has(k), 'forbidden-key')
    if (schemaVersion === '0.1.5' && migratedFromSchema !== '0.1') {
      check(!FORBIDDEN_CONDITION_KEYS.has(k) && !SECRET_CONDITION_KEY_RE.test(k), 'conditions')
    } else {
      check(!SECRET_CONDITION_KEY_RE.test(k), 'conditions')
    }
    if (typeof v === 'string') {
      check(text(v), 'conditions')
    } else if (typeof v === 'number') {
      check(Number.isFinite(v), 'conditions')
    } else {
      check(typeof v === 'boolean', 'conditions')
    }
    if (k === 'environment' || k === 'build' || k === 'branch' || k === 'version') {
      check(typeof v === 'string', 'conditions')
    }
    if (k === 'blocked' && schemaVersion === '0.1.5' && migratedFromSchema !== '0.1') {
      check(kind === 'progress' && space === 'project' && typeof v === 'boolean', 'blocked-condition')
    }
  }
  if (kind === 'working_plan') {
    check(!Object.hasOwn(cond, 'blocked'), 'working-plan-conditions')
  }
}

function deriveConclusionCategory(kind, stage) {
  if (kind === 'decision') return 'decision'
  if (kind === 'preference') return 'preference'
  if (kind === 'deployment' || stage === 'deployed') return 'deployment'
  if (kind === 'acceptance' || stage === 'accepted') return 'acceptance'
  return 'formal_other'
}

function isFormalCategoryWrite(space, kind, stage) {
  if (kind === 'working_plan') return false
  return (
    space === 'global' ||
    kind === 'decision' ||
    kind === 'preference' ||
    kind === 'deployment' ||
    kind === 'acceptance' ||
    stage === 'deployed' ||
    stage === 'accepted'
  )
}

function makeConclusionKey(space, projectId, topic, conditions, category) {
  return canonicalizeJson({
    space,
    project_id: space === 'project' || space === 'personal' ? projectId : undefined,
    topic: topic.trim(),
    conditions: normalizeConditions(conditions),
    conclusion_category: category,
  })
}

function makeWorkingPlanKey(projectId, topic, conditions) {
  return canonicalizeJson({
    space: 'project',
    project_id: projectId,
    topic: topic.trim(),
    conditions: normalizeConditions(conditions),
  })
}

function checkIdSet(list, keys) {
  check(
    Array.isArray(list) &&
      list.every(validPartitionId) &&
      new Set(list.map((x) => x.toUpperCase())).size === list.length,
    'scope',
  )
  check(same([...list].sort(), [...keys].sort()), 'scope')
}

function validateScopesObject(scopes) {
  check(hasExactKeys(scopes, ['global', 'project_ids', 'personal_actor_ids']), 'scope')
  check(typeof scopes.global === 'boolean', 'scope')
  check(
    Array.isArray(scopes.project_ids) &&
      scopes.project_ids.every(validPartitionId) &&
      new Set(scopes.project_ids.map((x) => x.toUpperCase())).size === scopes.project_ids.length,
    'scope',
  )
  check(
    Array.isArray(scopes.personal_actor_ids) &&
      scopes.personal_actor_ids.every(validPartitionId) &&
      new Set(scopes.personal_actor_ids.map((x) => x.toUpperCase())).size === scopes.personal_actor_ids.length,
    'scope',
  )
  check(scopes.global || scopes.project_ids.length > 0 || scopes.personal_actor_ids.length > 0, 'empty-scope')
}

const ALLOWED_RECORD_KEYS = new Set([
  'id', 'rev', 'space', 'project_id', 'owner_actor_id',
  'kind', 'stage', 'status', 'topic', 'conditions',
  'conclusion_category', 'conclusion_key', 'working_plan_key',
  'text', 'basis', 'supporting_bases', 'root_source_ids',
  'next_step', 'linked_event_id', 'replaces', 'scope_upgraded',
  'actor_id', 'host', 'instance', 'producer',
  'created_at', 'updated_at', 'contributors',
  'participants', 'event_time', 'firsthand',
  'operation_id', 'proposal_id', 'confirmed_at', 'reviewer', 'review_note',
  'superseded_by', 'superseded_at', 'supersede_reason',
  'withdrawn_at', 'withdrawn_by', 'withdrawn_reason', 'withdrawal_proposal_id',
  'based_on', 'change_reason', 'valid_until', 'plan_action', 'plan_closed',
  'owner_edit', 'owner_patch', 'owner_action_id', 'owner_reason', 'corrected_from',
  'migrated_from_schema',
])

const WORKING_PLAN_ONLY_KEYS = [
  'working_plan_key',
  'based_on',
  'change_reason',
  'valid_until',
  'plan_action',
  'plan_closed',
]

const ALLOWED_PROPOSAL_KEYS = new Set([
  'id', 'candidate_rev', 'status', 'space', 'project_id', 'owner_actor_id',
  'origin', 'reopened_from', 'reopened_as_proposal_id', 'corrected_from',
  'owner_action_id', 'owner_initiated_by', 'owner_initiated_at', 'owner_reason',
  'owner_edit', 'owner_patch',
  'target_record_id', 'target_expected_rev',
  'conclusion_category', 'conclusion_key', 'change',
  'scope_upgraded', 'reasons',
  'actor_id', 'host', 'instance', 'producer', 'operation_id',
  'created_at', 'updated_at', 'supporting_bases', 'contributors',
  'reviewed_at', 'reviewer', 'review_note',
  'resulting_record_id', 'resulting_rev', 'migrated_from_schema',
])

const ALLOWED_CHANGE_KEYS = new Set([
  'kind', 'stage', 'topic', 'text', 'basis', 'root_source_ids',
  'conditions', 'replaces', 'next_step', 'linked_event_id',
  'action', 'participants', 'event_time', 'firsthand',
])

function deriveWorkingPlanInfo(record, rows, latestByRecordId, evalMs) {
  const basedOnStatus = []
  const reasons = []
  for (const depRef of record.based_on) {
    const dep = rows.get(refStr(depRef))
    const latest = latestByRecordId.get(depRef.id)
    const latestConfirmedRev =
      latest && latest.status === 'confirmed' && latest.kind !== 'preference' && latest.kind !== 'working_plan'
        ? latest.rev
        : undefined
    if (!dep || dep.kind === 'preference' || dep.kind === 'working_plan') {
      basedOnStatus.push({ id: depRef.id, rev: depRef.rev, state: 'unavailable' })
      reasons.push(`${refStr(depRef)} unavailable`)
    } else if (dep.status === 'confirmed') {
      basedOnStatus.push({ id: depRef.id, rev: depRef.rev, state: 'confirmed' })
    } else if (dep.status === 'superseded') {
      basedOnStatus.push({
        id: depRef.id,
        rev: depRef.rev,
        state: 'superseded',
        ...(latestConfirmedRev !== undefined ? { latest_confirmed_rev: latestConfirmedRev } : {}),
      })
      reasons.push(
        latestConfirmedRev !== undefined
          ? `${refStr(depRef)} superseded by ${depRef.id}@${String(latestConfirmedRev)}`
          : `${refStr(depRef)} superseded`,
      )
    } else if (dep.status === 'withdrawn') {
      basedOnStatus.push({
        id: depRef.id,
        rev: depRef.rev,
        state: 'withdrawn',
        ...(latestConfirmedRev !== undefined ? { latest_confirmed_rev: latestConfirmedRev } : {}),
      })
      reasons.push(`${refStr(depRef)} withdrawn`)
    } else {
      basedOnStatus.push({ id: depRef.id, rev: depRef.rev, state: 'unavailable' })
      reasons.push(`${refStr(depRef)} unavailable`)
    }
  }

  let planState
  let planStateReason
  if (record.status === 'superseded') {
    planState = 'superseded'
  } else if (record.plan_closed === true || record.plan_action === 'conclude') {
    planState = 'concluded'
  } else if (record.valid_until !== undefined && evalMs >= Date.parse(record.valid_until)) {
    planState = 'expired'
  } else if (basedOnStatus.some((b) => b.state !== 'confirmed')) {
    planState = 'needs_recheck'
    planStateReason = reasons.join('; ')
  } else {
    planState = 'current'
  }

  const head = latestByRecordId.get(record.id) ?? record
  return {
    plan_state: planState,
    ...(planStateReason !== undefined ? { plan_state_reason: planStateReason } : {}),
    current_maintainer: head.actor_id,
    based_on_status: basedOnStatus,
  }
}

function inspectPartition(state, space, owner, schemaVersion, evalMs, selection) {
  const isV015 = schemaVersion === '0.1.5'
  check(obj(state) && state.schema_version === schemaVersion && state.space === space, 'partition')
  check(
    state.project_id === (space === 'project' ? owner : undefined) &&
      state.owner_actor_id === (space === 'personal' ? owner : undefined),
    'scope',
  )

  const expectedPartKeys = isV015
    ? [
        'schema_version', 'space', 'partition_rev', 'next_record_seq', 'next_proposal_seq',
        'records', 'proposals', 'operations', 'owner_actions',
        ...(space === 'project' ? ['project_id', 'pinned', 'pin_history'] : []),
        ...(space === 'personal' ? ['owner_actor_id'] : []),
      ]
    : [
        'schema_version', 'space', 'next_record_seq', 'next_proposal_seq',
        'records', 'proposals', 'operations',
        ...(space === 'project' ? ['project_id'] : []),
        ...(space === 'personal' ? ['owner_actor_id'] : []),
      ]
  check(hasExactKeys(state, expectedPartKeys), 'partition-keys')

  check(
    Array.isArray(state.records) &&
      Array.isArray(state.proposals) &&
      obj(state.operations) &&
      positive(state.next_record_seq) &&
      positive(state.next_proposal_seq),
    'partition',
  )
  if (isV015) {
    check(positive(state.partition_rev) && obj(state.owner_actions), 'partition-rev')
    if (space === 'project') {
      check(state.pinned === null || obj(state.pinned), 'pinned')
      check(Array.isArray(state.pin_history), 'pin-history')
    } else {
      check(state.pinned === undefined && state.pin_history === undefined, 'pin-scope')
    }
  }

  for (const r of state.records) {
    check(obj(r) && text(r.id) && positive(r.rev), 'revision')
    scanTreeHygiene(r, !isV015, false)
  }
  for (const p of state.proposals) {
    check(obj(p) && text(p.id) && positive(p.candidate_rev), 'proposal')
    scanTreeHygiene(p, !isV015, false)
  }

  const rows = new Map(state.records.map((r) => [refStr(r), r]))
  const proposals = new Map(state.proposals.map((p) => [p.id, p]))
  check(rows.size === state.records.length && proposals.size === state.proposals.length, 'duplicate')

  // Validate operations ledger
  let originalPendingCount = 0
  for (const [k, o] of Object.entries(state.operations)) {
    check(
      hasExactKeys(o, ['operation_id', 'actor_id', 'host', 'instance', 'recorded_at', 'payload_hash', 'result']),
      'operation',
    )
    check(
      validPartitionId(o.actor_id) &&
        text(o.host) &&
        text(o.instance) &&
        text(o.operation_id) &&
        validUtc(o.recorded_at) &&
        hex64(o.payload_hash) &&
        k === opKey(o),
      'operation',
    )
    check(space !== 'personal' || o.actor_id === owner, 'owner')
    const x = o.result
    check(obj(x), 'receipt')
    for (const rk of Object.keys(x)) {
      check(
        ['status', 'id', 'rev', 'candidate_rev', 'reasons', 'message', 'review_url'].includes(rk),
        'receipt',
      )
    }
    scanTreeHygiene(x, !isV015, !isV015)
    check(
      ['recorded', 'pending', 'duplicate'].includes(x.status) &&
        text(x.id) &&
        Array.isArray(x.reasons) &&
        x.reasons.every((reason) => RISK_REASONS.has(reason)) &&
        (positive(x.rev) !== positive(x.candidate_rev)),
      'receipt',
    )
    if (x.candidate_rev !== undefined) {
      const p = proposals.get(x.id)
      check(
        x.status !== 'recorded' &&
          p !== undefined &&
          x.candidate_rev <= p.candidate_rev &&
          same(x.reasons, p.reasons),
        'receipt',
      )
      if (x.status === 'pending') {
        check(p.operation_id !== undefined && state.operations[opKey(p)] === o, 'receipt')
        originalPendingCount += 1
      }
    } else {
      check(x.status !== 'pending' && rows.has(refStr(x)), 'receipt')
    }
  }

  // Validate owner_actions ledger (v0.1.5)
  const ownerActionsById = new Map()
  if (isV015) {
    for (const [k, oa] of Object.entries(state.owner_actions)) {
      check(obj(oa), 'owner-action')
      scanTreeHygiene(oa, false, false)
      check(
        text(oa.owner_action_id) &&
          validPartitionId(oa.reviewer) &&
          text(oa.owner_operation_id) &&
          k === ownerOpKey(oa) &&
          OWNER_ACTIONS.includes(oa.action) &&
          positive(oa.committed_partition_rev) &&
          oa.committed_partition_rev <= state.partition_rev,
        'owner-action',
      )
      const ts = oa.recorded_at ?? oa.acted_at ?? oa.timestamp
      check(validUtc(ts), 'owner-action-time')
      if (oa.payload_hash !== undefined) check(hex64(oa.payload_hash), 'owner-action-hash')
      if (oa.request_hash !== undefined) check(hex64(oa.request_hash), 'owner-action-hash')
      if (oa.reason !== undefined) check(text(oa.reason), 'owner-action')
      if (oa.proposal_id !== undefined) check(proposals.has(oa.proposal_id), 'owner-action-ref')
      if (oa.target_ref !== undefined) {
        check(validRecordRef(oa.target_ref) && rows.has(refStr(oa.target_ref)), 'owner-action-target')
      }
      if (oa.target !== undefined) {
        check(obj(oa.target), 'owner-action-target')
        if (oa.target.id !== undefined || oa.target.rev !== undefined) {
          check(text(oa.target.id) && positive(oa.target.rev) && rows.has(refStr(oa.target)), 'owner-action-target')
        }
        if (oa.target.proposal_id !== undefined) {
          check(proposals.has(oa.target.proposal_id), 'owner-action-target')
        }
      }
      if (oa.result !== undefined) check(obj(oa.result), 'owner-action')
      check(!ownerActionsById.has(oa.owner_action_id), 'duplicate-owner-action-id')
      ownerActionsById.set(oa.owner_action_id, oa)
    }
  }

  const allowedKinds = isV015 ? V015_KINDS : V01_KINDS

  function checkContributorsAndScope(item, content, isOwnerEdit, baseContributors) {
    check(
      item.space === space &&
        item.owner_actor_id === state.owner_actor_id &&
        (space === 'personal' || item.project_id === state.project_id),
      'scope',
    )
    if (item.project_id !== undefined) check(validPartitionId(item.project_id), 'scope')
    check(
      validPartitionId(item.actor_id) &&
        text(item.host) &&
        text(item.instance) &&
        validUtc(item.created_at) &&
        validUtc(item.updated_at) &&
        item.producer === 'agent_direct',
      'author',
    )
    check(
      [content.kind, content.stage, content.topic, content.basis, content.text].every(text) &&
        uniqueStrings(content.root_source_ids),
      'source',
    )
    check(
      allowedKinds.includes(content.kind) &&
        STAGES.includes(content.stage) &&
        ALLOWED_STAGES_BY_KIND[content.kind].includes(content.stage),
      'kind-stage',
    )
    if (content.kind === 'episode') check(space === 'personal', 'kind-stage')
    if (content.kind === 'working_plan') check(isV015 && space === 'project' && content.stage === 'general', 'working-plan-scope')
    if (content.next_step !== undefined) check(text(content.next_step), 'content')
    if (content.linked_event_id !== undefined) check(text(content.linked_event_id), 'content')
    if (content.event_time !== undefined) check(validUtc(content.event_time), 'content')
    if (content.firsthand !== undefined) check(typeof content.firsthand === 'boolean', 'content')
    if (content.participants !== undefined) check(strings(content.participants), 'content')
    check(Array.isArray(item.supporting_bases) && item.supporting_bases.every(text), 'source')

    const cs = item.contributors
    check(
      Array.isArray(cs) &&
        cs.length > 0 &&
        cs.every(
          (x) =>
            hasExactKeys(x, ['actor_id', 'host', 'instance', 'producer', 'basis', 'root_source_ids', 'timestamp']) &&
            validPartitionId(x.actor_id) &&
            text(x.host) &&
            text(x.instance) &&
            x.producer === 'agent_direct' &&
            text(x.basis) &&
            uniqueStrings(x.root_source_ids) &&
            validUtc(x.timestamp),
        ),
      'contributors',
    )
    check(same(ident(cs[0]), ident(item)), 'contributors')
    const contribRoots = [...new Set(cs.flatMap((x) => x.root_source_ids))]
    if (isOwnerEdit) {
      if (baseContributors) {
        check(same(ident(cs[0]), ident(baseContributors[0])) && cs[0].basis === baseContributors[0].basis, 'owner-edit-author')
      }
      if (item.owner_patch !== undefined) {
        check(
          hasExactKeys(item.owner_patch, ['text', 'basis', 'root_source_ids']) &&
            text(item.owner_patch.text) &&
            text(item.owner_patch.basis) &&
            uniqueStrings(item.owner_patch.root_source_ids),
          'owner-patch',
        )
        const mergedRoots = [...new Set([...contribRoots, ...item.owner_patch.root_source_ids])]
        check(
          content.text === item.owner_patch.text &&
            content.basis === item.owner_patch.basis &&
            same(mergedRoots, content.root_source_ids),
          'owner-patch',
        )
      } else {
        check(contribRoots.every((id) => content.root_source_ids.includes(id)), 'source')
      }
    } else {
      check(cs[0].basis === content.basis && same(contribRoots, content.root_source_ids), 'source')
    }
    if (space === 'personal') {
      check(!item.scope_upgraded && item.actor_id === owner && cs.every((x) => x.actor_id === owner), 'owner')
    }
  }

  // Group records by ID to verify contiguous 1..k revision chains & find latest revisions
  const recordsById = new Map()
  for (const r of rows.values()) {
    const list = recordsById.get(r.id) ?? []
    list.push(r)
    recordsById.set(r.id, list)
  }
  const latestByRecordId = new Map()
  for (const [id, list] of recordsById.entries()) {
    list.sort((a, b) => a.rev - b.rev)
    for (let idx = 0; idx < list.length; idx += 1) {
      const rec = list[idx]
      check(rec.rev === idx + 1, 'chain-gap')
      if (idx < list.length - 1) {
        check(rec.status === 'superseded', 'chain-status')
      } else {
        check(rec.status !== 'superseded', 'chain-head')
        latestByRecordId.set(id, rec)
      }
    }
  }

  // Validate proposals first so records can cross-check approved originating/withdrawal proposals
  const reopenedSources = new Set()
  for (const p of proposals.values()) {
    check(hasOnlyKeys(p, ALLOWED_PROPOSAL_KEYS), 'proposal-keys')
    check(obj(p.change) && hasOnlyKeys(p.change, ALLOWED_CHANGE_KEYS), 'proposal-change')
    check(p.change.kind !== 'working_plan', 'working-plan-proposal')
    if (p.change.conditions !== undefined) {
      validateConditions(p.change.conditions, schemaVersion, p.change.kind, space, p.migrated_from_schema)
    }

    const origin = isV015 ? p.origin : 'agent_propose'
    if (isV015) {
      check(PROPOSAL_ORIGINS.includes(origin), 'proposal-origin')
    } else {
      check(p.origin === undefined, 'proposal-origin')
    }

    const isOwnerOrigin = origin !== 'agent_propose'
    let baseRecordForCorrect
    if (!isOwnerOrigin) {
      check(
        text(p.operation_id) &&
          p.owner_action_id === undefined &&
          p.owner_initiated_by === undefined &&
          p.owner_initiated_at === undefined &&
          p.reopened_from === undefined &&
          p.corrected_from === undefined &&
          !p.owner_edit &&
          p.owner_patch === undefined,
        'agent-proposal-origin',
      )
      const receiptResult = state.operations[opKey(p)]?.result
      check(
        receiptResult?.status === 'pending' && receiptResult.id === p.id && receiptResult.candidate_rev === 1,
        'proposal-receipt',
      )
    } else {
      check(p.operation_id === undefined, 'forged-operation-id')
      check(text(p.owner_action_id) && validPartitionId(p.owner_initiated_by), 'owner-proposal-auth')
      if (p.owner_initiated_at !== undefined) check(validUtc(p.owner_initiated_at), 'owner-proposal-time')
      if (p.owner_reason !== undefined) check(text(p.owner_reason), 'owner-proposal-reason')
      const oa = ownerActionsById.get(p.owner_action_id)
      check(oa !== undefined && oa.reviewer === p.owner_initiated_by, 'missing-owner-receipt')
      if (oa.proposal_id !== undefined) check(oa.proposal_id === p.id, 'owner-receipt-mismatch')

      if (origin === 'owner_reopen') {
        check(oa.action === 'reopen', 'owner-receipt-action')
        check(
          hasExactKeys(p.reopened_from, ['proposal_id', 'candidate_rev']) &&
            text(p.reopened_from.proposal_id) &&
            positive(p.reopened_from.candidate_rev) &&
            p.corrected_from === undefined &&
            !p.owner_edit,
          'reopen-ref',
        )
        check(!reopenedSources.has(p.reopened_from.proposal_id), 'duplicate-reopen')
        reopenedSources.add(p.reopened_from.proposal_id)

        // Walk reopened_from chain checking existence, rejected status, and cycle freedom
        const visited = new Set([p.id])
        let curRef = p.reopened_from
        let immediateSource
        while (curRef !== undefined) {
          check(!visited.has(curRef.proposal_id), 'reopen-cycle')
          visited.add(curRef.proposal_id)
          const src = proposals.get(curRef.proposal_id)
          check(
            src !== undefined && src.status === 'rejected' && curRef.candidate_rev <= src.candidate_rev,
            'reopen-target',
          )
          if (!immediateSource) immediateSource = src
          curRef = src.reopened_from
        }
        check(
          immediateSource !== undefined &&
            p.actor_id === immediateSource.actor_id &&
            p.host === immediateSource.host &&
            p.instance === immediateSource.instance &&
            same(
              { ...p.change, root_source_ids: immediateSource.change.root_source_ids },
              immediateSource.change,
            ) &&
            immediateSource.change.root_source_ids.every(
              (rid, idx) => p.change.root_source_ids[idx] === rid,
            ) &&
            (p.candidate_rev > 1 ||
              p.change.root_source_ids.length === immediateSource.change.root_source_ids.length),
          'reopen-preserve-author',
        )
      } else if (origin === 'owner_correct') {
        check(oa.action === 'correct', 'owner-receipt-action')
        check(
          obj(p.corrected_from) &&
            hasOnlyKeys(p.corrected_from, new Set(['id', 'rev', 'proposal_id'])) &&
            text(p.corrected_from.id) &&
            positive(p.corrected_from.rev) &&
            p.reopened_from === undefined &&
            p.owner_edit === true &&
            p.change.action === undefined,
          'correct-ref',
        )
        baseRecordForCorrect = rows.get(refStr(p.corrected_from))
        check(baseRecordForCorrect !== undefined && Boolean(baseRecordForCorrect.confirmed_at), 'correct-target')
        if (p.corrected_from.proposal_id !== undefined) {
          check(
            proposals.has(p.corrected_from.proposal_id) &&
              baseRecordForCorrect.proposal_id === p.corrected_from.proposal_id,
            'correct-target',
          )
        }
        check(
          p.change.replaces !== undefined &&
            p.change.replaces.id === baseRecordForCorrect.id &&
            p.change.replaces.rev === baseRecordForCorrect.rev &&
            p.actor_id === baseRecordForCorrect.actor_id &&
            p.change.kind === baseRecordForCorrect.kind &&
            p.change.stage === baseRecordForCorrect.stage &&
            p.change.topic.trim() === baseRecordForCorrect.topic.trim() &&
            same(normalizeConditions(p.change.conditions), normalizeConditions(baseRecordForCorrect.conditions)),
          'correct-immutable-key',
        )
      } else if (origin === 'owner_withdraw') {
        check(oa.action === 'withdraw', 'owner-receipt-action')
        check(
          p.status === 'approved' &&
            p.reopened_from === undefined &&
            p.change.action === 'withdraw' &&
            validRecordRef(p.change.replaces) &&
            p.reviewer === p.owner_initiated_by,
          'owner-withdraw',
        )
        if (p.corrected_from !== undefined) {
          check(
            obj(p.corrected_from) &&
              hasOnlyKeys(p.corrected_from, new Set(['id', 'rev', 'proposal_id'])) &&
              p.corrected_from.id === p.change.replaces.id &&
              p.corrected_from.rev === p.change.replaces.rev,
            'owner-withdraw-ref',
          )
        }
      }

      // Cycle detection for corrected_from lineage
      if (p.corrected_from !== undefined) {
        const seenProposals = new Set([p.id])
        const seenRecords = new Set(
          p.status === 'approved' && origin === 'owner_correct' && p.resulting_record_id && p.resulting_rev
            ? [`${p.resulting_record_id}@${String(p.resulting_rev)}`]
            : [],
        )
        let curCf = p.corrected_from
        while (curCf !== undefined) {
          const recKey = refStr(curCf)
          check(!seenRecords.has(recKey), 'correction-cycle')
          seenRecords.add(recKey)
          const targetRec = rows.get(recKey)
          check(targetRec !== undefined, 'correct-target')
          if (curCf.proposal_id !== undefined) {
            check(proposals.has(curCf.proposal_id) && targetRec.proposal_id === curCf.proposal_id, 'correct-target')
          }
          const nextPid = curCf.proposal_id ?? targetRec.proposal_id
          if (!nextPid) break
          check(!seenProposals.has(nextPid), 'correction-cycle')
          seenProposals.add(nextPid)
          const nextProp = proposals.get(nextPid)
          check(nextProp !== undefined, 'correct-target')
          curCf = nextProp.corrected_from
        }
      }
    }

    checkContributorsAndScope(p, p.change, origin === 'owner_correct', baseRecordForCorrect?.contributors)

    const category = deriveConclusionCategory(p.change.kind, p.change.stage)
    const formal = isFormalCategoryWrite(space, p.change.kind, p.change.stage)
    const expectedKey = formal
      ? makeConclusionKey(space, p.project_id, p.change.topic, p.change.conditions, category)
      : undefined
    check(p.conclusion_category === category && p.conclusion_key === expectedKey, 'conclusion-key')

    const t = p.change.replaces
    if (t !== undefined) {
      check(validRecordRef(t), 'target')
      const targetRec = rows.get(refStr(t))
      check(targetRec !== undefined && targetRec.kind !== 'working_plan', 'target')
    }
    check(p.target_record_id === t?.id && p.target_expected_rev === t?.rev, 'target')
    if (p.change.action !== undefined) {
      check(p.change.action === 'withdraw' && t !== undefined, 'withdraw-target')
    }

    check(
      PROPOSAL_STATUSES.includes(p.status) &&
        typeof p.scope_upgraded === 'boolean' &&
        Array.isArray(p.reasons) &&
        p.reasons.length > 0 &&
        p.reasons.every((reason) => RISK_REASONS.has(reason)),
      'review',
    )
    const resolved = p.status !== 'pending'
    check(
      resolved === Boolean(p.reviewed_at) &&
        resolved === Boolean(p.reviewer) &&
        (!resolved || (validUtc(p.reviewed_at) && validPartitionId(p.reviewer))) &&
        (resolved || p.review_note === undefined),
      'review',
    )
    if (p.reopened_as_proposal_id !== undefined) {
      const succ = proposals.get(p.reopened_as_proposal_id)
      check(
        p.status === 'rejected' && succ?.origin === 'owner_reopen' && succ.reopened_from?.proposal_id === p.id,
        'reopen-link',
      )
    }
    if (p.status === 'approved') {
      check(text(p.resulting_record_id) && positive(p.resulting_rev), 'outcome')
      const r = rows.get(`${p.resulting_record_id}@${String(p.resulting_rev)}`)
      check(
        r !== undefined &&
          (p.change.action === 'withdraw'
            ? r.withdrawal_proposal_id === p.id && t !== undefined && refStr(t) === refStr(r)
            : r.proposal_id === p.id),
        'outcome',
      )
    } else {
      check(p.resulting_record_id === undefined && p.resulting_rev === undefined, 'outcome')
    }
  }

  // Validate records
  const activeConclusionKeys = new Set()
  const workingPlanIdsByKey = new Map()
  const workingPlanKeyById = new Map()
  const summary = {
    space,
    owner,
    partition_rev: isV015 ? state.partition_rev : null,
    current: [],
    historical: [],
    working_plans: [],
    pinned: isV015 && space === 'project' && state.pinned ? { id: state.pinned.id, rev: state.pinned.rev } : null,
    approved: [],
    pending: [],
    rejected: [],
    operations: Object.keys(state.operations).length,
    original_pending: originalPendingCount,
    owner_actions: isV015 ? Object.keys(state.owner_actions).length : 0,
    pin_events: isV015 && space === 'project' ? state.pin_history.length : 0,
  }

  for (const r of rows.values()) {
    check(hasOnlyKeys(r, ALLOWED_RECORD_KEYS), 'record-keys')
    validateConditions(r.conditions, schemaVersion, r.kind, space, r.migrated_from_schema)
    const origProposal = r.proposal_id !== undefined ? proposals.get(r.proposal_id) : undefined
    const isOwnerEditedRecord = Boolean(r.owner_edit)
    if (isOwnerEditedRecord) {
      check(isV015 && origProposal?.origin === 'owner_correct', 'owner-edit')
    }
    const baseRecForOwnerEdit =
      isOwnerEditedRecord && origProposal?.corrected_from ? rows.get(refStr(origProposal.corrected_from)) : undefined
    checkContributorsAndScope(r, r, isOwnerEditedRecord, baseRecForOwnerEdit?.contributors)

    check(RECORD_STATUSES.includes(r.status), 'status')
    const old = r.status === 'superseded'
    const gone = r.status === 'withdrawn'
    check(
      old === Boolean(r.superseded_by) && old === Boolean(r.superseded_at) && old === Boolean(r.supersede_reason),
      'successor',
    )
    if (old) {
      check(validRecordRef(r.superseded_by) && validUtc(r.superseded_at) && text(r.supersede_reason), 'successor')
      const next = rows.get(refStr(r.superseded_by))
      check(
        next !== undefined &&
          next.id === r.id &&
          next.rev === r.rev + 1 &&
          next.replaces?.id === r.id &&
          next.replaces.rev === r.rev &&
          (r.kind === 'working_plan') === (next.kind === 'working_plan'),
        'successor',
      )
    }
    check(
      gone === Boolean(r.withdrawn_at) && gone === Boolean(r.withdrawn_by) && gone === Boolean(r.withdrawn_reason),
      'withdrawal',
    )
    if (gone) {
      check(validUtc(r.withdrawn_at) && validPartitionId(r.withdrawn_by) && text(r.withdrawn_reason), 'withdrawal')
    }
    if (r.rev > 1 || r.replaces !== undefined) {
      check(
        validRecordRef(r.replaces) &&
          r.replaces.id === r.id &&
          r.replaces.rev === r.rev - 1 &&
          rows.get(refStr(r.replaces))?.status === 'superseded',
        'predecessor',
      )
    }

    if (r.kind === 'working_plan') {
      check(isV015 && space === 'project' && r.stage === 'general', 'working-plan-scope')
      check(r.status === 'normal' || r.status === 'superseded', 'working-plan-status')
      check(
        r.confirmed_at === undefined &&
          r.reviewer === undefined &&
          r.proposal_id === undefined &&
          r.withdrawal_proposal_id === undefined &&
          r.conclusion_category === undefined &&
          r.conclusion_key === undefined &&
          !r.owner_edit,
        'working-plan-formal-fields',
      )
      check(text(r.change_reason), 'working-plan-reason')
      check(Array.isArray(r.based_on) && r.based_on.length <= 8, 'working-plan-based-on')
      const seenDeps = new Set()
      for (const dep of r.based_on) {
        check(validRecordRef(dep), 'working-plan-based-on')
        const dk = refStr(dep)
        check(!seenDeps.has(dk), 'working-plan-duplicate-dep')
        seenDeps.add(dk)
        const targetDep = rows.get(dk)
        if (targetDep !== undefined) {
          check(targetDep.kind !== 'working_plan' && targetDep.kind !== 'preference', 'working-plan-based-on')
        }
      }
      if (r.plan_action !== undefined) {
        check(r.plan_action === 'conclude' || r.plan_action === 'resume', 'working-plan-action')
        check(r.rev > 1, 'working-plan-action-rev')
      }
      if (r.plan_closed !== undefined) check(typeof r.plan_closed === 'boolean', 'working-plan-closed')
      if (r.plan_action === 'conclude' || r.plan_closed === true) {
        check(r.plan_closed === true && r.valid_until === undefined, 'working-plan-conclude')
      } else {
        check(text(r.next_step), 'working-plan-next-step')
      }
      if (r.valid_until !== undefined) check(validUtc(r.valid_until), 'working-plan-valid-until')

      const wpKey = makeWorkingPlanKey(state.project_id, r.topic, r.conditions)
      if (r.working_plan_key !== undefined) {
        check(r.working_plan_key === wpKey, 'working-plan-key-mutated')
      }
      const existingChainId = workingPlanIdsByKey.get(wpKey)
      check(existingChainId === undefined || existingChainId === r.id, 'working-plan-fork')
      workingPlanIdsByKey.set(wpKey, r.id)
      const prevKeyForId = workingPlanKeyById.get(r.id)
      check(prevKeyForId === undefined || prevKeyForId === wpKey, 'working-plan-key-mutated')
      workingPlanKeyById.set(r.id, wpKey)
    } else {
      for (const wk of WORKING_PLAN_ONLY_KEYS) {
        check(r[wk] === undefined, 'unexpected-working-plan-field')
      }
      const category = deriveConclusionCategory(r.kind, r.stage)
      const formal = isFormalCategoryWrite(space, r.kind, r.stage)
      const expectedKey = formal
        ? makeConclusionKey(space, r.project_id, r.topic, r.conditions, category)
        : undefined
      check(
        r.conclusion_key === expectedKey &&
          ((r.conclusion_category === undefined && !formal) || r.conclusion_category === category),
        'conclusion-key',
      )
    }

    check(
      Boolean(r.confirmed_at) === Boolean(r.reviewer) &&
        (!r.confirmed_at || (validUtc(r.confirmed_at) && validPartitionId(r.reviewer))) &&
        (r.status !== 'confirmed' || Boolean(r.confirmed_at)) &&
        (r.status !== 'normal' || !r.confirmed_at),
      'confirmation',
    )

    if (r.status === 'confirmed' && r.conclusion_key) {
      check(!activeConclusionKeys.has(r.conclusion_key), 'duplicate-conclusion')
      activeConclusionKeys.add(r.conclusion_key)
    }

    if (r.proposal_id !== undefined) {
      const p = proposals.get(r.proposal_id)
      check(
        Boolean(r.confirmed_at) &&
          p !== undefined &&
          p.status === 'approved' &&
          !p.change.action &&
          p.actor_id === r.actor_id &&
          p.resulting_record_id === r.id &&
          p.resulting_rev === r.rev &&
          ['kind', 'stage', 'topic', 'text', 'basis'].every((k) => r[k] === p.change[k]) &&
          r.conclusion_key === p.conclusion_key,
        'approval',
      )
      const pOrigin = isV015 ? p.origin : 'agent_propose'
      if (pOrigin === 'agent_propose') {
        check(text(r.operation_id) && r.operation_id === p.operation_id, 'approval')
      } else {
        check(r.operation_id === undefined, 'forged-operation-id')
        check((pOrigin === 'owner_correct') === Boolean(r.owner_edit), 'owner-edit')
      }
    } else if (!r.confirmed_at || r.operation_id !== `seed:${refStr(r)}`) {
      check(text(r.operation_id), 'receipt')
      const x = state.operations[opKey(r)]?.result
      check(!r.confirmed_at && x?.status === 'recorded' && x.id === r.id && x.rev === r.rev, 'receipt')
    }

    if (r.withdrawal_proposal_id !== undefined) {
      const w = proposals.get(r.withdrawal_proposal_id)
      check(
        gone &&
          w !== undefined &&
          w.status === 'approved' &&
          w.change.action === 'withdraw' &&
          w.resulting_record_id === r.id &&
          w.resulting_rev === r.rev,
        'withdrawal',
      )
    }

    summary[old || gone ? 'historical' : 'current'].push(refStr(r))
    if (r.kind === 'working_plan' && r.status === 'normal') {
      const derived = deriveWorkingPlanInfo(r, rows, latestByRecordId, evalMs)
      summary.working_plans.push({
        ref: refStr(r),
        plan_state: derived.plan_state,
        ...(r.valid_until !== undefined ? { valid_until: r.valid_until } : {}),
        based_on: r.based_on.map(refStr),
      })
    }
  }

  for (const p of proposals.values()) {
    summary[p.status].push(p.id)
  }

  // Validate pinned & pin_history (v0.1.5 project partitions)
  if (isV015 && space === 'project') {
    for (const ev of state.pin_history) {
      check(
        obj(ev) &&
          hasOnlyKeys(ev, new Set(['action', 'id', 'rev', 'owner_action_id', 'reviewer', 'recorded_at', 'timestamp', 'reason'])),
        'pin-history',
      )
      check(PIN_ACTIONS.includes(ev.action) && text(ev.id) && positive(ev.rev) && text(ev.owner_action_id), 'pin-history')
      const target = rows.get(refStr(ev))
      check(
        target !== undefined && target.kind !== 'preference' && target.kind !== 'working_plan',
        'pin-target',
      )
      const oa = ownerActionsById.get(ev.owner_action_id)
      check(oa !== undefined, 'pin-owner-receipt')
      if (ev.reviewer !== undefined) check(validPartitionId(ev.reviewer) && ev.reviewer === oa.reviewer, 'pin-history')
      const evTs = ev.recorded_at ?? ev.timestamp
      if (evTs !== undefined) check(validUtc(evTs), 'pin-history-time')
      if (ev.action === 'pin') check(oa.action === 'pin', 'pin-owner-receipt')
      if (ev.action === 'unpin') check(oa.action === 'unpin', 'pin-owner-receipt')
      if (ev.action === 'auto_unpin_on_withdraw') {
        check(target.status === 'withdrawn' && ['withdraw', 'approve', 'batch'].includes(oa.action), 'pin-withdraw')
      }
      if (ev.action === 'auto_unpin_on_supersede') {
        check(target.status === 'superseded' && ['approve', 'batch'].includes(oa.action), 'pin-supersede')
      }
    }

    if (state.pinned !== null) {
      check(
        hasOnlyKeys(state.pinned, new Set(['id', 'rev', 'pinned_at', 'pinned_by', 'owner_action_id'])) &&
          text(state.pinned.id) &&
          positive(state.pinned.rev),
        'pinned',
      )
      if (state.pinned.pinned_at !== undefined) check(validUtc(state.pinned.pinned_at), 'pinned')
      if (state.pinned.pinned_by !== undefined) check(validPartitionId(state.pinned.pinned_by), 'pinned')
      if (state.pinned.owner_action_id !== undefined) {
        const oa = ownerActionsById.get(state.pinned.owner_action_id)
        check(oa !== undefined && oa.action === 'pin', 'pinned')
      }
      const pinTarget = rows.get(refStr(state.pinned))
      check(
        pinTarget !== undefined &&
          pinTarget.status === 'confirmed' &&
          pinTarget.kind !== 'preference' &&
          pinTarget.kind !== 'working_plan',
        'pinned-target',
      )
      if (state.pin_history.length > 0) {
        const lastEv = state.pin_history[state.pin_history.length - 1]
        check(lastEv.action === 'pin' && lastEv.id === state.pinned.id && lastEv.rev === state.pinned.rev, 'pin-history-sync')
      }
    } else if (state.pin_history.length > 0) {
      const lastEv = state.pin_history[state.pin_history.length - 1]
      check(lastEv.action !== 'pin', 'pin-history-sync')
    }
  }

  // Reconcile every owner_actions receipt and its stored result against historical facts (v0.1.5)
  if (isV015) {
    const pinEventsByActionId = new Map()
    if (space === 'project') {
      for (const ev of state.pin_history) {
        const list = pinEventsByActionId.get(ev.owner_action_id)
        if (list) list.push(ev)
        else pinEventsByActionId.set(ev.owner_action_id, [ev])
      }
    }

    const exactRef = (rawRef, id, rev) =>
      obj(rawRef) && rawRef.id === id && rawRef.rev === rev

    for (const oa of ownerActionsById.values()) {
      const res = oa.result ?? {}
      check(obj(res), 'owner-action-result')
      if (Object.hasOwn(res, 'ok') && res.ok !== undefined) check(res.ok === true, 'owner-action-result')
      if (Object.hasOwn(res, 'owner_action_id') && res.owner_action_id !== undefined) {
        check(res.owner_action_id === oa.owner_action_id, 'owner-action-result')
      }
      if (Object.hasOwn(res, 'action') && res.action !== undefined) {
        check(res.action === oa.action, 'owner-action-result')
      }

      const targetFromObj =
        oa.target && typeof oa.target.id === 'string' && typeof oa.target.rev === 'number'
          ? { id: oa.target.id, rev: oa.target.rev }
          : undefined
      if (oa.target_ref !== undefined && targetFromObj !== undefined) {
        check(oa.target_ref.id === targetFromObj.id && oa.target_ref.rev === targetFromObj.rev, 'owner-action-target')
      }
      const oaTargetRef = oa.target_ref ?? targetFromObj
      const pinEvs = pinEventsByActionId.get(oa.owner_action_id) ?? []

      const resolvePid = () => {
        if (res.proposal_id !== undefined) check(text(res.proposal_id), 'owner-action-result')
        if (oa.proposal_id !== undefined && res.proposal_id !== undefined) {
          check(oa.proposal_id === res.proposal_id, 'owner-action-result')
        }
        const pid = oa.proposal_id ?? res.proposal_id
        check(text(pid), 'owner-action-result')
        return pid
      }

      if (oa.action === 'approve') {
        const pid = resolvePid()
        const p = proposals.get(pid)
        check(
          p !== undefined &&
            p.status === 'approved' &&
            p.reviewer === oa.reviewer &&
            p.origin !== 'owner_withdraw' &&
            text(p.resulting_record_id) &&
            positive(p.resulting_rev) &&
            rows.has(`${p.resulting_record_id}@${String(p.resulting_rev)}`),
          'owner-action-result',
        )
        if (oaTargetRef !== undefined) {
          check(oaTargetRef.id === p.resulting_record_id && oaTargetRef.rev === p.resulting_rev, 'owner-action-target')
        }
        check(res.outcome === undefined || res.outcome === 'approved', 'owner-action-result')
        check(res.status === undefined || res.status === 'approved', 'owner-action-result')
        check(res.candidate_rev === undefined || res.candidate_rev === p.candidate_rev, 'owner-action-result')
        check(res.record_id === undefined || res.record_id === p.resulting_record_id, 'owner-action-result')
        check(res.record_rev === undefined || res.record_rev === p.resulting_rev, 'owner-action-result')
        if (res.resulting_ref !== undefined) {
          check(exactRef(res.resulting_ref, p.resulting_record_id, p.resulting_rev), 'owner-action-result')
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
            'owner-action-pin-sync',
          )
        }
      } else if (oa.action === 'reject') {
        const pid = resolvePid()
        const p = proposals.get(pid)
        check(
          p !== undefined &&
            p.status === 'rejected' &&
            p.reviewer === oa.reviewer &&
            oaTargetRef === undefined &&
            (res.outcome === undefined || res.outcome === 'rejected') &&
            (res.status === undefined || res.status === 'rejected') &&
            (res.candidate_rev === undefined || res.candidate_rev === p.candidate_rev) &&
            res.record_id === undefined &&
            res.record_rev === undefined &&
            res.resulting_ref === undefined &&
            pinEvs.length === 0,
          'owner-action-result',
        )
      } else if (oa.action === 'defer') {
        const pid = resolvePid()
        check(
          proposals.has(pid) &&
            (res.outcome === undefined || res.outcome === 'deferred') &&
            (res.status === undefined || res.status === 'deferred' || res.status === 'pending') &&
            res.record_id === undefined &&
            res.record_rev === undefined &&
            pinEvs.length === 0,
          'owner-action-result',
        )
      } else if (oa.action === 'reopen') {
        const pid = resolvePid()
        const p = proposals.get(pid)
        check(
          p !== undefined &&
            p.origin === 'owner_reopen' &&
            p.owner_action_id === oa.owner_action_id &&
            p.owner_initiated_by === oa.reviewer &&
            p.reopened_from !== undefined,
          'owner-action-result',
        )
        if (oa.target && oa.target.proposal_id !== undefined) {
          check(
            oa.target.proposal_id === p.reopened_from.proposal_id &&
              (oa.target.candidate_rev === undefined || oa.target.candidate_rev === p.reopened_from.candidate_rev),
            'owner-action-target',
          )
        }
        if (res.source_proposal_id !== undefined) {
          check(res.source_proposal_id === p.reopened_from.proposal_id, 'owner-action-result')
        }
        if (res.reopened_from !== undefined) {
          const okStr = typeof res.reopened_from === 'string' && res.reopened_from === p.reopened_from.proposal_id
          const okObj =
            obj(res.reopened_from) &&
            res.reopened_from.proposal_id === p.reopened_from.proposal_id &&
            res.reopened_from.candidate_rev === p.reopened_from.candidate_rev
          check(okStr || okObj, 'owner-action-result')
        }
        check(
          (res.candidate_rev === undefined || res.candidate_rev === 1) &&
            (res.status === undefined || res.status === 'pending') &&
            res.outcome === undefined &&
            res.record_id === undefined &&
            res.record_rev === undefined &&
            pinEvs.length === 0,
          'owner-action-result',
        )
      } else if (oa.action === 'correct') {
        const pid = resolvePid()
        const p = proposals.get(pid)
        check(
          p !== undefined &&
            p.origin === 'owner_correct' &&
            p.owner_action_id === oa.owner_action_id &&
            p.owner_initiated_by === oa.reviewer &&
            p.corrected_from !== undefined,
          'owner-action-result',
        )
        if (oaTargetRef !== undefined) {
          check(oaTargetRef.id === p.corrected_from.id && oaTargetRef.rev === p.corrected_from.rev, 'owner-action-target')
        }
        check(
          (res.target_id === undefined || res.target_id === p.corrected_from.id) &&
            (res.target_rev === undefined || res.target_rev === p.corrected_from.rev) &&
            (res.candidate_rev === undefined || res.candidate_rev === 1) &&
            (res.status === undefined || res.status === 'pending') &&
            res.outcome === undefined &&
            pinEvs.length === 0,
          'owner-action-result',
        )
      } else if (oa.action === 'withdraw') {
        const pid = resolvePid()
        const p = proposals.get(pid)
        check(
          p !== undefined &&
            p.origin === 'owner_withdraw' &&
            p.status === 'approved' &&
            p.owner_action_id === oa.owner_action_id &&
            p.owner_initiated_by === oa.reviewer &&
            p.reviewer === oa.reviewer &&
            text(p.resulting_record_id) &&
            positive(p.resulting_rev),
          'owner-action-result',
        )
        const rec = rows.get(`${p.resulting_record_id}@${String(p.resulting_rev)}`)
        check(rec !== undefined && rec.status === 'withdrawn' && rec.withdrawal_proposal_id === p.id, 'owner-action-result')
        if (oaTargetRef !== undefined) {
          check(oaTargetRef.id === rec.id && oaTargetRef.rev === rec.rev, 'owner-action-target')
        }
        check(
          pinEvs.length <= 1 &&
            (pinEvs.length === 0 ||
              (pinEvs[0].action === 'auto_unpin_on_withdraw' && pinEvs[0].id === rec.id && pinEvs[0].rev === rec.rev)),
          'owner-action-pin-sync',
        )
        check(
          (res.proposal_status === undefined || res.proposal_status === 'approved') &&
            (res.record_id === undefined || res.record_id === rec.id) &&
            (res.record_rev === undefined || res.record_rev === rec.rev) &&
            (res.record_status === undefined || res.record_status === 'withdrawn') &&
            (res.status === undefined || res.status === 'withdrawn') &&
            (res.pinned === undefined || res.pinned === null) &&
            (res.pin_cleared === undefined || res.pin_cleared === (pinEvs.length === 1)),
          'owner-action-result',
        )
      } else if (oa.action === 'pin') {
        check(
          space === 'project' &&
            pinEvs.length === 1 &&
            pinEvs[0].action === 'pin' &&
            oa.proposal_id === undefined &&
            res.proposal_id === undefined,
          'owner-action-pin-sync',
        )
        const ev = pinEvs[0]
        const rec = rows.get(refStr(ev))
        check(
          rec !== undefined &&
            Boolean(rec.confirmed_at) &&
            rec.kind !== 'preference' &&
            rec.kind !== 'working_plan',
          'owner-action-target',
        )
        if (oaTargetRef !== undefined) {
          check(oaTargetRef.id === ev.id && oaTargetRef.rev === ev.rev, 'owner-action-target')
        }
        if (Object.hasOwn(res, 'pinned') && res.pinned !== undefined) {
          check(exactRef(res.pinned, ev.id, ev.rev), 'owner-action-result')
        }
        if (res.target_ref !== undefined) {
          check(exactRef(res.target_ref, ev.id, ev.rev), 'owner-action-result')
        }
        check(
          (res.id === undefined || res.id === ev.id) &&
            (res.rev === undefined || res.rev === ev.rev) &&
            (res.record_id === undefined || res.record_id === ev.id) &&
            (res.record_rev === undefined || res.record_rev === ev.rev),
          'owner-action-result',
        )
      } else if (oa.action === 'unpin') {
        check(
          space === 'project' &&
            pinEvs.length === 1 &&
            pinEvs[0].action === 'unpin' &&
            oa.proposal_id === undefined &&
            res.proposal_id === undefined,
          'owner-action-pin-sync',
        )
        const ev = pinEvs[0]
        if (oaTargetRef !== undefined) {
          check(oaTargetRef.id === ev.id && oaTargetRef.rev === ev.rev, 'owner-action-target')
        }
        if (res.unpinned_ref !== undefined) {
          check(exactRef(res.unpinned_ref, ev.id, ev.rev), 'owner-action-result')
        }
        check(
          (res.pinned === undefined || res.pinned === null) &&
            (res.id === undefined || res.id === ev.id) &&
            (res.rev === undefined || res.rev === ev.rev),
          'owner-action-result',
        )
      } else if (oa.action === 'batch') {
        check(oa.proposal_id === undefined, 'owner-action-result')
        const expectedUnpins = new Set()
        if (res.results !== undefined) {
          check(Array.isArray(res.results) && res.results.length > 0, 'owner-action-result')
          for (const item of res.results) {
            check(obj(item) && text(item.proposal_id), 'owner-action-result')
            const p = proposals.get(item.proposal_id)
            check(p !== undefined, 'owner-action-result')
            check(item.candidate_rev === undefined || item.candidate_rev === p.candidate_rev, 'owner-action-result')
            if (item.outcome === 'approved') {
              check(
                item.ok !== false &&
                  p.status === 'approved' &&
                  p.reviewer === oa.reviewer &&
                  p.origin !== 'owner_withdraw' &&
                  text(p.resulting_record_id) &&
                  positive(p.resulting_rev) &&
                  item.record_id === p.resulting_record_id &&
                  item.record_rev === p.resulting_rev,
                'owner-action-result',
              )
              if (p.target_record_id !== undefined && p.target_expected_rev !== undefined) {
                const evAct =
                  p.change.action === 'withdraw' ? 'auto_unpin_on_withdraw' : 'auto_unpin_on_supersede'
                expectedUnpins.add(`${evAct}:${p.target_record_id}@${String(p.target_expected_rev)}`)
              }
            } else if (item.outcome === 'rejected') {
              check(
                item.ok !== false &&
                  p.status === 'rejected' &&
                  p.reviewer === oa.reviewer &&
                  item.record_id === undefined &&
                  item.record_rev === undefined,
                'owner-action-result',
              )
            } else if (item.outcome === 'deferred') {
              check(item.record_id === undefined && item.record_rev === undefined, 'owner-action-result')
            } else {
              fail('owner-action-result')
            }
          }
          for (const ev of pinEvs) {
            check(
              (ev.action === 'auto_unpin_on_supersede' || ev.action === 'auto_unpin_on_withdraw') &&
                expectedUnpins.has(`${ev.action}:${ev.id}@${String(ev.rev)}`),
              'owner-action-pin-sync',
            )
          }
        } else {
          for (const ev of pinEvs) {
            check(
              ev.action === 'auto_unpin_on_supersede' || ev.action === 'auto_unpin_on_withdraw',
              'owner-action-pin-sync',
            )
          }
        }
      }
    }
  }

  if (selection && selection[0] === space && selection[1] === owner) {
    const r = rows.get(`${selection[2]}@${selection[3]}`)
    check(r !== undefined, 'record')
    const review = r.proposal_id !== undefined ? proposals.get(r.proposal_id) ?? null : null
    const withdrawal = r.withdrawal_proposal_id !== undefined ? proposals.get(r.withdrawal_proposal_id) ?? null : null

    const reviewLineage = []
    const relatedProposalIds = new Set()
    if (review) {
      relatedProposalIds.add(review.id)
      let curReopen = review.reopened_from
      while (curReopen) {
        const prevProp = proposals.get(curReopen.proposal_id)
        if (!prevProp) break
        reviewLineage.push(prevProp)
        relatedProposalIds.add(prevProp.id)
        curReopen = prevProp.reopened_from
      }
      let curCorrect = review.corrected_from
      while (curCorrect) {
        const prevRec = rows.get(refStr(curCorrect))
        if (!prevRec) break
        const prevPid = curCorrect.proposal_id ?? prevRec.proposal_id
        const prevProp = prevPid ? proposals.get(prevPid) : undefined
        reviewLineage.push(prevProp ?? { record_ref: refStr(prevRec), status: prevRec.status })
        if (prevProp) relatedProposalIds.add(prevProp.id)
        curCorrect = prevProp?.corrected_from
      }
    }
    if (withdrawal) relatedProposalIds.add(withdrawal.id)

    let agentReceipt = r.operation_id !== undefined ? state.operations[opKey(r)] ?? null : null
    if (!agentReceipt) {
      for (const item of [review, ...reviewLineage]) {
        if (item && typeof item.operation_id === 'string') {
          agentReceipt = state.operations[opKey(item)] ?? null
          if (agentReceipt) break
        }
      }
    }

    const pinEvents =
      isV015 && space === 'project'
        ? state.pin_history.filter((ev) => ev.id === r.id && ev.rev === r.rev)
        : []
    const pinActionIds = new Set(pinEvents.map((ev) => ev.owner_action_id))

    const ownerReceipts = isV015
      ? Object.values(state.owner_actions).filter(
          (oa) =>
            pinActionIds.has(oa.owner_action_id) ||
            (oa.proposal_id !== undefined && relatedProposalIds.has(oa.proposal_id)) ||
            (review?.owner_action_id === oa.owner_action_id) ||
            (withdrawal?.owner_action_id === oa.owner_action_id) ||
            (oa.target?.id === r.id && oa.target?.rev === r.rev),
        )
      : []

    const derivedPlan = r.kind === 'working_plan' ? deriveWorkingPlanInfo(r, rows, latestByRecordId, evalMs) : null

    return {
      summary,
      detail: {
        record: r,
        derived_plan: derivedPlan,
        based_on_status: derivedPlan ? derivedPlan.based_on_status : null,
        review,
        review_lineage: reviewLineage,
        withdrawal,
        receipt: agentReceipt,
        owner_receipts: ownerReceipts,
        pin_events: pinEvents,
      },
    }
  }

  return { summary }
}

function validatePayloadBundle(bundle, evalNowStr, selection) {
  check(hasExactKeys(bundle, ['schema_version', 'exported_at', 'scopes', 'projects', 'partitions']), 'bundle-keys')
  check(bundle.schema_version === '0.1.5' || bundle.schema_version === '0.1', 'version')
  check(validUtc(bundle.exported_at), 'exported-at')
  const effectiveNow = evalNowStr ?? bundle.exported_at
  check(validUtc(effectiveNow), 'now')
  const evalMs = Date.parse(effectiveNow)

  const { scopes, partitions, projects } = bundle
  validateScopesObject(scopes)
  check(
    obj(partitions) &&
      hasOnlyKeys(partitions, new Set(['global', 'projects', 'personal'])) &&
      obj(partitions.projects) &&
      obj(partitions.personal) &&
      Array.isArray(projects),
    'scope',
  )
  check(scopes.global === Object.hasOwn(partitions, 'global'), 'scope')
  for (const projMeta of projects) {
    check(
      obj(projMeta) &&
        hasOnlyKeys(projMeta, new Set(['project_id', 'display_name'])) &&
        validPartitionId(projMeta.project_id) &&
        (projMeta.display_name === undefined || text(projMeta.display_name)),
      'projects',
    )
    scanTreeHygiene(projMeta, bundle.schema_version === '0.1', false)
  }
  checkIdSet(scopes.project_ids, Object.keys(partitions.projects))
  checkIdSet(
    scopes.project_ids,
    projects.map((p) => p.project_id),
  )
  checkIdSet(scopes.personal_actor_ids, Object.keys(partitions.personal))

  const entries = [
    ...(scopes.global ? [[partitions.global, 'global', '-']] : []),
    ...scopes.project_ids.map((id) => [partitions.projects[id], 'project', id]),
    ...scopes.personal_actor_ids.map((id) => [partitions.personal[id], 'personal', id]),
  ]
  check(entries.length > 0, 'empty-scope')

  const results = entries.map(([state, space, owner]) =>
    inspectPartition(state, space, owner, bundle.schema_version, evalMs, selection),
  )
  const detail = results.find((x) => x.detail)?.detail
  check(!selection || detail !== undefined, 'record')

  return {
    schema_version: bundle.schema_version,
    exported_at: bundle.exported_at,
    evaluated_at: effectiveNow,
    results,
    detail,
  }
}

function partitionKeyId(pk) {
  check(obj(pk) && typeof pk.space === 'string', 'manifest-partition-key')
  if (pk.space === 'global') {
    check(hasExactKeys(pk, ['space']), 'manifest-partition-key')
    return 'global:-'
  }
  if (pk.space === 'project') {
    check(hasExactKeys(pk, ['space', 'project_id']) && validPartitionId(pk.project_id), 'manifest-partition-key')
    return `project:${pk.project_id}`
  }
  if (pk.space === 'personal') {
    check(hasExactKeys(pk, ['space', 'actor_id']) && validPartitionId(pk.actor_id), 'manifest-partition-key')
    return `personal:${pk.actor_id}`
  }
  throw new BadBundle('manifest-partition-key')
}

function validateManifestAgainstPayload(manifest, payload, payloadRaw, payloadSha256) {
  scanTreeHygiene(manifest, false, false)
  check(
    hasExactKeys(manifest, [
      'schema_version', 'generator', 'exported_at', 'scopes', 'member',
      'partitions', 'missing', 'excluded', 'requires_rebinding',
    ]),
    'manifest-keys',
  )
  check(manifest.schema_version === '0.1.5' && payload.schema_version === '0.1.5', 'version')
  check(
    hasExactKeys(manifest.generator, ['name', 'version']) &&
      text(manifest.generator.name) &&
      text(manifest.generator.version),
    'manifest-generator',
  )
  check(validUtc(manifest.exported_at) && manifest.exported_at === payload.exported_at, 'manifest-exported-at')
  validateScopesObject(manifest.scopes)
  check(
    manifest.scopes.global === payload.scopes.global &&
      same(manifest.scopes.project_ids, payload.scopes.project_ids) &&
      same(manifest.scopes.personal_actor_ids, payload.scopes.personal_actor_ids),
    'manifest-scopes',
  )

  check(hasExactKeys(manifest.member, ['path', 'bytes', 'sha256']), 'manifest-member')
  check(manifest.member.path === 'payload.json', 'manifest-member-path')
  check(
    positive(manifest.member.bytes) && manifest.member.bytes === payloadRaw.byteLength,
    'manifest-member-bytes',
  )
  check(hex64(manifest.member.sha256) && manifest.member.sha256 === payloadSha256, 'manifest-member-digest')

  check(uniqueStrings(manifest.missing) && uniqueStrings(manifest.excluded), 'manifest-lists')
  check(typeof manifest.requires_rebinding === 'boolean', 'manifest-rebinding')

  check(Array.isArray(manifest.partitions) && manifest.partitions.length > 0, 'manifest-partitions')
  const expectedStates = new Map()
  if (payload.scopes.global) expectedStates.set('global:-', payload.partitions.global)
  for (const pid of payload.scopes.project_ids) {
    expectedStates.set(`project:${pid}`, payload.partitions.projects[pid])
  }
  for (const aid of payload.scopes.personal_actor_ids) {
    expectedStates.set(`personal:${aid}`, payload.partitions.personal[aid])
  }

  check(manifest.partitions.length === expectedStates.size, 'manifest-partitions-count')
  const seenPks = new Set()
  for (const mp of manifest.partitions) {
    check(
      hasExactKeys(mp, [
        'partition_key', 'partition_rev', 'record_versions', 'record_statuses',
        'proposal_statuses', 'operations', 'owner_actions', 'pin_events',
      ]),
      'manifest-partition-entry',
    )
    const pkId = partitionKeyId(mp.partition_key)
    check(!seenPks.has(pkId) && expectedStates.has(pkId), 'manifest-partition-key')
    seenPks.add(pkId)
    const state = expectedStates.get(pkId)

    check(positive(mp.partition_rev) && mp.partition_rev === state.partition_rev, 'manifest-count-rev')
    check(nonNegInt(mp.record_versions) && mp.record_versions === state.records.length, 'manifest-count-records')

    check(hasExactKeys(mp.record_statuses, RECORD_STATUSES), 'manifest-record-statuses')
    const actualRecStatuses = { normal: 0, confirmed: 0, superseded: 0, withdrawn: 0 }
    for (const r of state.records) actualRecStatuses[r.status] += 1
    for (const st of RECORD_STATUSES) {
      check(nonNegInt(mp.record_statuses[st]) && mp.record_statuses[st] === actualRecStatuses[st], 'manifest-count-record-status')
    }

    check(hasExactKeys(mp.proposal_statuses, PROPOSAL_STATUSES), 'manifest-proposal-statuses')
    const actualPropStatuses = { pending: 0, approved: 0, rejected: 0 }
    for (const p of state.proposals) actualPropStatuses[p.status] += 1
    for (const st of PROPOSAL_STATUSES) {
      check(
        nonNegInt(mp.proposal_statuses[st]) && mp.proposal_statuses[st] === actualPropStatuses[st],
        'manifest-count-proposal-status',
      )
    }

    check(nonNegInt(mp.operations) && mp.operations === Object.keys(state.operations).length, 'manifest-count-operations')
    check(
      nonNegInt(mp.owner_actions) && mp.owner_actions === Object.keys(state.owner_actions).length,
      'manifest-count-owner-actions',
    )
    const expectedPinEvents = mp.partition_key.space === 'project' ? state.pin_history.length : 0
    check(nonNegInt(mp.pin_events) && mp.pin_events === expectedPinEvents, 'manifest-count-pin-events')
  }
}

function parseCliArgs(argv) {
  let archiveDir
  let expectedSha256
  let evalNow
  let selection
  let i = 0
  while (i < argv.length) {
    const flag = argv[i]
    if (flag === '--dir') {
      check(archiveDir === undefined && i + 1 < argv.length && argv[i + 1].trim() !== '', 'usage')
      archiveDir = argv[i + 1]
      i += 2
    } else if (flag === '--sha256') {
      check(expectedSha256 === undefined && i + 1 < argv.length && hex64(argv[i + 1]), 'usage')
      expectedSha256 = argv[i + 1]
      i += 2
    } else if (flag === '--now') {
      check(evalNow === undefined && i + 1 < argv.length && validUtc(argv[i + 1]), 'usage')
      evalNow = argv[i + 1]
      i += 2
    } else if (flag === '--record') {
      check(selection === undefined && i + 4 < argv.length, 'usage')
      const space = argv[i + 1]
      const owner = argv[i + 2]
      const id = argv[i + 3]
      const rev = argv[i + 4]
      check(
        ['global', 'project', 'personal'].includes(space) &&
          (space === 'global' ? owner === '-' : validPartitionId(owner)) &&
          text(id) &&
          /^[1-9]\d*$/.test(rev),
        'usage',
      )
      selection = [space, owner, id, rev]
      i += 5
    } else {
      throw new BadBundle('usage')
    }
  }
  return { archiveDir, expectedSha256, evalNow, selection }
}

function main() {
  const { archiveDir, expectedSha256, evalNow, selection } = parseCliArgs(process.argv.slice(2))

  if (archiveDir !== undefined) {
    let dirStat
    try {
      dirStat = lstatSync(archiveDir)
    } catch {
      throw new BadBundle('archive-dir')
    }
    check(dirStat.isDirectory() && !dirStat.isSymbolicLink(), 'archive-dir')
    const entries = readdirSync(archiveDir).sort()
    check(entries.length === 2 && entries[0] === 'manifest.json' && entries[1] === 'payload.json', 'archive-members')

    const manifestPath = path.join(archiveDir, 'manifest.json')
    const payloadPath = path.join(archiveDir, 'payload.json')
    const mStat = lstatSync(manifestPath)
    const pStat = lstatSync(payloadPath)
    check(mStat.isFile() && !mStat.isSymbolicLink() && pStat.isFile() && !pStat.isSymbolicLink(), 'archive-members')

    const manifestRaw = readFileSync(manifestPath)
    const payloadRaw = readFileSync(payloadPath)
    const manifestSha256 = createHash('sha256').update(manifestRaw).digest('hex')
    const payloadSha256 = createHash('sha256').update(payloadRaw).digest('hex')
    check(!expectedSha256 || manifestSha256 === expectedSha256, 'digest')

    const manifest = parseStrictJsonBuffer(manifestRaw)
    const payload = parseStrictJsonBuffer(payloadRaw)
    const inspected = validatePayloadBundle(payload, evalNow, selection)
    validateManifestAgainstPayload(manifest, payload, payloadRaw, payloadSha256)

    return {
      mode: 'directory',
      schema_version: inspected.schema_version,
      exported_at: inspected.exported_at,
      evaluated_at: inspected.evaluated_at,
      manifest_sha256: manifestSha256,
      sha256: payloadSha256,
      payload_bytes: payloadRaw.byteLength,
      generator: manifest.generator,
      requires_rebinding: manifest.requires_rebinding,
      ...(selection ? inspected.detail : { partitions: inspected.results.map((x) => x.summary) }),
    }
  }

  const raw = readFileSync(0)
  const sha256 = createHash('sha256').update(raw).digest('hex')
  check(!expectedSha256 || sha256 === expectedSha256, 'digest')
  const payload = parseStrictJsonBuffer(raw)
  const inspected = validatePayloadBundle(payload, evalNow, selection)
  return {
    mode: 'stdin',
    schema_version: inspected.schema_version,
    exported_at: inspected.exported_at,
    evaluated_at: inspected.evaluated_at,
    sha256,
    ...(selection ? inspected.detail : { partitions: inspected.results.map((x) => x.summary) }),
  }
}

try {
  const out = main()
  process.stdout.write(`${JSON.stringify(out, (k, v) => (k === 'review_url' ? undefined : v), 2)}\n`)
} catch (err) {
  const code = err instanceof BadBundle ? err.code : 'encoding-or-structure'
  console.error(`archive refused (${code})`)
  process.exitCode = 2
}
