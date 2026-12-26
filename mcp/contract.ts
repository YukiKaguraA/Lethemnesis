/**
 * Lethemnesis v0.1.5 D2 MCP tool definitions & Layer-2 strict raw-argument validator.
 *
 * - `PUBLISHED_MCP_TOOLS` matches `D2/contracts/tools.list.json` verbatim:
 *   4 flat object-root schemas (`brief`, `search`, `get`, `propose`),
 *   `additionalProperties: false`, zero root combinators, zero `outputSchema`.
 * - `validateMcpToolArgs` validates raw JSON arguments BEFORE any coercion,
 *   stripping, or storage access, enforcing `D2/contracts/requests.schema.json`,
 *   real UTC calendar dates, `from < until`, and deep forbidden/prototype/credential
 *   field rejection, returning normal business `needs_input` payloads with
 *   `field_path` and synthetic `minimal_example` (never echoing caller secrets).
 */

import {
  FORBIDDEN_CALLER_FIELDS,
  KINDS,
  STAGES,
} from '../core/types.ts'
import type { ErrorResult, ProposeResult } from '../core/types.ts'
import {
  isPlainObject,
  isValidUtcTimestamp,
  parseUtcTimestampMs,
} from '../core/policy.ts'

export type McpToolName = 'brief' | 'search' | 'get' | 'propose'

export interface PublishedMcpTool {
  readonly name: McpToolName
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

const TARGET_JSON_SCHEMA = {
  type: 'object',
  properties: {
    space: {
      type: 'string',
      enum: ['global', 'project', 'personal'],
    },
    project_id: {
      type: 'string',
      pattern: '\\S',
    },
  },
  required: ['space'],
  additionalProperties: false,
} as const

const RECORD_REF_JSON_SCHEMA = {
  type: 'object',
  properties: {
    id: {
      type: 'string',
      pattern: '\\S',
    },
    rev: {
      type: 'integer',
      minimum: 1,
    },
  },
  required: ['id', 'rev'],
  additionalProperties: false,
} as const

/**
 * Exact MCP `tools/list` publication frozen in D2 `contracts/tools.list.json`.
 */
export const PUBLISHED_MCP_TOOLS: readonly PublishedMcpTool[] = [
  {
    name: 'brief',
    description: '已确认摘要。需要偏好或置顶时才调用，最多三行。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_JSON_SCHEMA,
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description:
      '接手先用 query={"mode":"handoff"}。其他模式 recent、scope_summary、filter，或传原字符串。mode 只放在 query 内。先看 coverage 和 stop_reason。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_JSON_SCHEMA,
        query: {
          anyOf: [
            {
              type: 'string',
              pattern: '\\S',
            },
            {
              type: 'object',
              properties: {
                mode: {
                  type: 'string',
                  enum: ['recent', 'handoff', 'scope_summary', 'filter'],
                },
                topic: {
                  type: 'string',
                  pattern: '\\S',
                },
                terms: {
                  type: 'string',
                  pattern: '\\S',
                },
                match: {
                  type: 'string',
                  enum: ['exact', 'cjk'],
                },
                kinds: {
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                },
                stages: {
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                },
                conditions: {
                  type: 'object',
                },
                from: {
                  type: 'string',
                  pattern: '\\S',
                },
                until: {
                  type: 'string',
                  pattern: '\\S',
                },
                limit: {
                  type: 'integer',
                  minimum: 1,
                  maximum: 12,
                },
                cursor: {
                  type: 'string',
                  pattern: '\\S',
                },
              },
              required: ['mode'],
              additionalProperties: false,
            },
          ],
        },
      },
      required: ['target', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'get',
    description:
      '同一 target 下，id 加可选 rev 或 refs 数组二选一。refs 只用已发现的 {id,rev}，不要猜号或用来源号。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_JSON_SCHEMA,
        id: {
          type: 'string',
          pattern: '\\S',
        },
        rev: {
          type: 'integer',
          minimum: 1,
        },
        refs: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          uniqueItems: true,
          items: RECORD_REF_JSON_SCHEMA,
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose',
    description:
      '只写 change，身份与裁决由服务端处理。工作方案须为已绑定项目的获准主会话，stage=general，带 conditions、based_on、change_reason、next_step，续写带 replaces。',
    inputSchema: {
      type: 'object',
      properties: {
        target: TARGET_JSON_SCHEMA,
        change: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: [
                'progress',
                'observation',
                'hypothesis',
                'experience',
                'episode',
                'decision',
                'preference',
                'deployment',
                'acceptance',
                'working_plan',
              ],
            },
            stage: {
              type: 'string',
              enum: ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted'],
            },
            topic: {
              type: 'string',
              pattern: '\\S',
            },
            text: {
              type: 'string',
              pattern: '\\S',
            },
            basis: {
              type: 'string',
              pattern: '\\S',
            },
            root_source_ids: {
              type: 'array',
              items: {
                type: 'string',
                pattern: '\\S',
              },
              minItems: 1,
            },
            conditions: {
              type: 'object',
              description: 'working_plan 必填，无条件填 {}。blocked 布尔值仅供 progress 写入。',
            },
            replaces: RECORD_REF_JSON_SCHEMA,
            next_step: {
              type: 'string',
              pattern: '\\S',
            },
            linked_event_id: {
              type: 'string',
              pattern: '\\S',
            },
            excerpt_of: RECORD_REF_JSON_SCHEMA,
            participants: {
              type: 'array',
              items: {
                type: 'string',
                pattern: '\\S',
              },
            },
            event_time: {
              type: 'string',
              pattern: '\\S',
            },
            firsthand: {
              type: 'boolean',
            },
            action: {
              type: 'string',
              enum: ['withdraw', 'conclude', 'resume'],
            },
            based_on: {
              type: 'array',
              minItems: 0,
              maxItems: 8,
              uniqueItems: true,
              items: RECORD_REF_JSON_SCHEMA,
            },
            change_reason: {
              type: 'string',
              pattern: '\\S',
            },
            valid_until: {
              type: 'string',
              pattern: '\\S',
            },
          },
          required: ['kind', 'stage', 'topic', 'text', 'basis', 'root_source_ids'],
          additionalProperties: false,
        },
        operation_id: {
          type: 'string',
          pattern: '\\S',
        },
      },
      required: ['target', 'change', 'operation_id'],
      additionalProperties: false,
    },
  },
] as const

const KIND_SET: ReadonlySet<string> = new Set(KINDS)
const NON_PLAN_KIND_SET: ReadonlySet<string> = new Set(KINDS.filter((k) => k !== 'working_plan'))
const STAGE_SET: ReadonlySet<string> = new Set(STAGES)
const FORBIDDEN_FIELD_SET: ReadonlySet<string> = new Set(FORBIDDEN_CALLER_FIELDS)
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])
const CREDENTIAL_KEY_RE =
  /(?:token|secret)$|^(?:password|api[_-]?key|authorization)$/i
const CURSOR_RE = /^[A-Za-z0-9_.-]{1,512}$/
const STRING_ONLY_CONDITION_KEYS: ReadonlySet<string> = new Set([
  'environment',
  'build',
  'version',
  'branch',
])

const NON_PLAN_CHANGE_KEYS: ReadonlySet<string> = new Set([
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

const WORK_PLAN_KEYS: ReadonlySet<string> = new Set([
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
  'valid_until',
])

const CLOSE_PLAN_KEYS: ReadonlySet<string> = new Set([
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
])

const RESUME_PLAN_KEYS: ReadonlySet<string> = new Set([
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

const FILTER_QUERY_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'terms',
  'match',
  'topic',
  'conditions',
  'kinds',
  'stages',
  'from',
  'until',
  'limit',
  'cursor',
])

const HANDOFF_QUERY_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'topic',
  'conditions',
  'limit',
  'cursor',
])

const SCOPE_SUMMARY_QUERY_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'limit',
  'cursor',
])

const EXAMPLES: Readonly<Record<McpToolName | 'get_batch' | 'search_handoff' | 'search_filter' | 'propose_plan', Readonly<Record<string, unknown>>>> = {
  brief: {
    target: { space: 'project', project_id: 'demo' },
  },
  search: {
    target: { space: 'project', project_id: 'demo' },
    query: { mode: 'handoff' },
  },
  search_handoff: {
    target: { space: 'project', project_id: 'demo' },
    query: { mode: 'handoff' },
  },
  search_filter: {
    target: { space: 'project', project_id: 'demo' },
    query: { mode: 'filter', terms: 'storage' },
  },
  get: {
    target: { space: 'project', project_id: 'demo' },
    id: 'R1',
  },
  get_batch: {
    target: { space: 'project', project_id: 'demo' },
    refs: [{ id: 'R1', rev: 1 }],
  },
  propose: {
    target: { space: 'project', project_id: 'demo' },
    operation_id: 'op-1',
    change: {
      kind: 'progress',
      stage: 'implemented',
      topic: 'module.feature',
      text: 'Implemented synthetic check',
      basis: 'Test run T-1',
      root_source_ids: ['T-1'],
    },
  },
  propose_plan: {
    target: { space: 'project', project_id: 'demo' },
    operation_id: 'plan-1',
    change: {
      kind: 'working_plan',
      stage: 'general',
      topic: 'storage.format',
      conditions: {},
      text: 'Try approach B on test branch',
      next_step: 'Run verification suite',
      basis: 'Spec S-1',
      root_source_ids: ['S-1'],
      based_on: [],
      change_reason: 'Initial trial plan',
    },
  },
}

function isNonEmptyText(v: unknown): v is string {
  return typeof v === 'string' && /\S/.test(v)
}

function isPositiveRev(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1
}

function ownKeys(obj: Record<string, unknown>): string[] {
  return Object.getOwnPropertyNames(obj)
}

function isForbiddenKeyName(key: string): boolean {
  const lowered = key.toLowerCase()
  return (
    FORBIDDEN_FIELD_SET.has(key) ||
    FORBIDDEN_FIELD_SET.has(lowered) ||
    PROTOTYPE_KEYS.has(key) ||
    PROTOTYPE_KEYS.has(lowered) ||
    CREDENTIAL_KEY_RE.test(key)
  )
}

/**
 * Recursively scans raw JSON input for forbidden caller/owner/prototype/credential fields.
 * Uses `Object.getOwnPropertyNames` so own `__proto__` keys from `JSON.parse` are never missed.
 */
export function findForbiddenCallerFieldsDeep(
  value: unknown,
  rejectStatusOnRoot = false,
  prefix = '',
): string[] {
  const found: string[] = []
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      found.push(...findForbiddenCallerFieldsDeep(value[i], false, `${prefix}[${i}]`))
    }
    return found
  }
  if (!isPlainObject(value)) return found

  for (const key of ownKeys(value)) {
    const v = value[key]
    if (v === undefined) continue
    const pathLabel = prefix.length > 0 ? `${prefix}.${key}` : key
    if (
      isForbiddenKeyName(key) ||
      ((rejectStatusOnRoot || prefix === 'change' || prefix.endsWith('.conditions')) && key === 'status')
    ) {
      found.push(pathLabel)
      continue
    }
    if (isPlainObject(v) || Array.isArray(v)) {
      found.push(...findForbiddenCallerFieldsDeep(v, false, pathLabel))
    }
  }
  return found
}

export type McpValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly response: ErrorResult<'needs_input'> | ProposeResult }

function failRead(
  fieldPath: string,
  message: string,
  exampleKey: keyof typeof EXAMPLES,
): McpValidationResult {
  return {
    ok: false,
    response: {
      error: 'needs_input',
      field_path: fieldPath,
      message,
      minimal_example: EXAMPLES[exampleKey],
    },
  }
}

function failPropose(
  fieldPath: string,
  message: string,
  exampleKey: 'propose' | 'propose_plan' = 'propose',
  missingFields?: readonly string[],
): McpValidationResult {
  return {
    ok: false,
    response: {
      status: 'needs_input',
      reasons: [],
      field_path: fieldPath,
      message,
      minimal_example: EXAMPLES[exampleKey],
      ...(missingFields !== undefined && missingFields.length > 0
        ? { missing_fields: missingFields }
        : {}),
    },
  }
}

function validateStrictTarget(
  raw: unknown,
  makeFail: (fieldPath: string, message: string) => McpValidationResult,
): { readonly ok: true; readonly space: 'global' | 'project' | 'personal' } | { readonly ok: false; readonly failure: McpValidationResult } {
  if (!isPlainObject(raw)) {
    return { ok: false, failure: makeFail('target', 'target must be an object with space') }
  }
  const space = raw['space']
  if (space !== 'global' && space !== 'project' && space !== 'personal') {
    return {
      ok: false,
      failure: makeFail('target.space', 'target.space must be "global", "project", or "personal"'),
    }
  }
  const keys = ownKeys(raw).filter((k) => raw[k] !== undefined)
  if (space === 'global') {
    for (const k of keys) {
      if (k !== 'space') {
        return {
          ok: false,
          failure: makeFail(`target.${k}`, `Unexpected property "${k}" on global target`),
        }
      }
    }
    return { ok: true, space }
  }
  if (space === 'project') {
    for (const k of keys) {
      if (k !== 'space' && k !== 'project_id') {
        return {
          ok: false,
          failure: makeFail(`target.${k}`, `Unexpected property "${k}" on project target`),
        }
      }
    }
    if (!isNonEmptyText(raw['project_id'])) {
      return {
        ok: false,
        failure: makeFail('target.project_id', 'project target requires a non-empty project_id string'),
      }
    }
    return { ok: true, space }
  }
  // personal
  for (const k of keys) {
    if (k !== 'space' && k !== 'project_id') {
      return {
        ok: false,
        failure: makeFail(`target.${k}`, `Unexpected property "${k}" on personal target`),
      }
    }
  }
  if (raw['project_id'] !== undefined && !isNonEmptyText(raw['project_id'])) {
    return {
      ok: false,
      failure: makeFail('target.project_id', 'personal target.project_id must be a non-empty string when provided'),
    }
  }
  return { ok: true, space }
}

function validateStrictRef(
  raw: unknown,
  pathPrefix: string,
  makeFail: (fieldPath: string, message: string) => McpValidationResult,
): { readonly ok: true; readonly id: string; readonly rev: number } | { readonly ok: false; readonly failure: McpValidationResult } {
  if (!isPlainObject(raw)) {
    return { ok: false, failure: makeFail(pathPrefix, `${pathPrefix} must be an object { id, rev }`) }
  }
  for (const k of ownKeys(raw)) {
    if (raw[k] === undefined) continue
    if (k !== 'id' && k !== 'rev') {
      return {
        ok: false,
        failure: makeFail(`${pathPrefix}.${k}`, `Unexpected property "${k}" in ${pathPrefix}`),
      }
    }
  }
  if (!isNonEmptyText(raw['id'])) {
    return { ok: false, failure: makeFail(`${pathPrefix}.id`, `${pathPrefix}.id must be a non-empty string`) }
  }
  if (!isPositiveRev(raw['rev'])) {
    return { ok: false, failure: makeFail(`${pathPrefix}.rev`, `${pathPrefix}.rev must be a positive integer`) }
  }
  return { ok: true, id: raw['id'], rev: raw['rev'] }
}

function validateStrictConditions(
  raw: unknown,
  pathPrefix: string,
  allowBlocked: boolean,
  makeFail: (fieldPath: string, message: string) => McpValidationResult,
): McpValidationResult | undefined {
  if (!isPlainObject(raw)) {
    return makeFail(pathPrefix, `${pathPrefix} must be a plain object`)
  }
  for (const key of ownKeys(raw)) {
    const val = raw[key]
    if (val === undefined) continue
    const fullPath = `${pathPrefix}.${key}`
    if (!/\S/.test(key)) {
      return makeFail(pathPrefix, 'Condition key must be non-empty')
    }
    if (isForbiddenKeyName(key) || key === 'status') {
      return makeFail(fullPath, `Forbidden condition key "${key}"`)
    }
    if (key === 'blocked') {
      if (!allowBlocked) {
        return makeFail(fullPath, 'conditions.blocked is not allowed in this context')
      }
      if (typeof val !== 'boolean') {
        return makeFail(fullPath, 'conditions.blocked must be a boolean')
      }
      continue
    }
    if (STRING_ONLY_CONDITION_KEYS.has(key)) {
      if (!isNonEmptyText(val)) {
        return makeFail(fullPath, `conditions.${key} must be a non-empty string`)
      }
      continue
    }
    if (typeof val === 'string') {
      if (!/\S/.test(val)) {
        return makeFail(fullPath, `${fullPath} must be a non-empty string`)
      }
    } else if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        return makeFail(fullPath, `${fullPath} must be a finite number`)
      }
    } else if (typeof val !== 'boolean') {
      return makeFail(fullPath, `${fullPath} must be a non-empty string, finite number, or boolean`)
    }
  }
  return undefined
}

function validatePaginationFields(
  query: Record<string, unknown>,
  exampleKey: keyof typeof EXAMPLES,
): McpValidationResult | undefined {
  if (query['limit'] !== undefined) {
    const lim = query['limit']
    if (typeof lim !== 'number' || !Number.isSafeInteger(lim) || lim < 1 || lim > 12) {
      return failRead('query.limit', 'query.limit must be an integer between 1 and 12', exampleKey)
    }
  }
  if (query['cursor'] !== undefined) {
    const cur = query['cursor']
    if (typeof cur !== 'string' || !CURSOR_RE.test(cur)) {
      return failRead(
        'query.cursor',
        'query.cursor must be a non-empty opaque token (1..512 chars matching [A-Za-z0-9_.-])',
        exampleKey,
      )
    }
  }
  return undefined
}

/**
 * Validates raw MCP tool arguments against D2 `requests.schema.json` and domain shape rules
 * BEFORE any coercion, stripping, or storage access.
 */
export function validateMcpToolArgs(
  tool: string,
  rawArgs: unknown,
): McpValidationResult {
  if (tool !== 'brief' && tool !== 'search' && tool !== 'get' && tool !== 'propose') {
    return failRead('tool', `Unknown tool "${tool}"; expected brief, search, get, or propose`, 'brief')
  }

  const isWrite = tool === 'propose'
  if (!isPlainObject(rawArgs)) {
    return isWrite
      ? failPropose('', 'Tool arguments must be a JSON object', 'propose')
      : failRead('', 'Tool arguments must be a JSON object', tool)
  }

  // 1. Deep forbidden/prototype/credential key scan FIRST across all nesting levels
  const forbidden = findForbiddenCallerFieldsDeep(rawArgs, false)
  if (forbidden.length > 0) {
    const first = forbidden[0]!
    const msg = `Forbidden caller-supplied field "${first}"`
    return isWrite
      ? failPropose(first, msg, 'propose')
      : failRead(first, msg, tool)
  }

  // 2. Per-tool strict validation
  if (tool === 'brief') {
    const keys = ownKeys(rawArgs).filter((k) => rawArgs[k] !== undefined)
    for (const k of keys) {
      if (k !== 'target') {
        return failRead(k, `Unexpected top-level field "${k}" on brief`, 'brief')
      }
    }
    if (rawArgs['target'] === undefined) {
      return failRead('target', 'target is required', 'brief')
    }
    const targetRes = validateStrictTarget(rawArgs['target'], (fp, m) => failRead(fp, m, 'brief'))
    if (!targetRes.ok) return targetRes.failure
    return { ok: true }
  }

  if (tool === 'search') {
    // Special D2 guidance when caller places `mode` at root instead of inside `query`
    if (Object.hasOwn(rawArgs, 'mode') && rawArgs['mode'] !== undefined) {
      return failRead(
        'query.mode',
        'mode 放在 query 内 (place mode inside query object, e.g. query: { mode: "handoff" })',
        'search_handoff',
      )
    }
    const keys = ownKeys(rawArgs).filter((k) => rawArgs[k] !== undefined)
    for (const k of keys) {
      if (k !== 'target' && k !== 'query') {
        return failRead(k, `Unexpected top-level field "${k}" on search`, 'search_handoff')
      }
    }
    if (rawArgs['target'] === undefined) {
      return failRead('target', 'target is required', 'search_handoff')
    }
    const targetRes = validateStrictTarget(rawArgs['target'], (fp, m) =>
      failRead(fp, m, 'search_handoff'),
    )
    if (!targetRes.ok) return targetRes.failure

    const q = rawArgs['query']
    if (q === undefined) {
      return failRead('query', 'query is required', 'search_handoff')
    }
    if (typeof q === 'string') {
      if (!/\S/.test(q)) {
        return failRead('query', 'String query must be non-empty', 'search_filter')
      }
      return { ok: true }
    }
    if (!isPlainObject(q)) {
      return failRead(
        'query',
        'query must be a non-empty string or mode object (handoff, scope_summary, filter, recent)',
        'search_handoff',
      )
    }

    const mode = q['mode']
    if (
      mode !== 'recent' &&
      mode !== 'handoff' &&
      mode !== 'scope_summary' &&
      mode !== 'filter'
    ) {
      return failRead(
        'query.mode',
        'query.mode must be "handoff", "scope_summary", "filter", or "recent"',
        'search_handoff',
      )
    }

    const qKeys = ownKeys(q).filter((k) => q[k] !== undefined)
    if (mode === 'recent') {
      for (const k of qKeys) {
        if (k !== 'mode') {
          return failRead(`query.${k}`, `Unexpected property "${k}" for recent query`, 'search')
        }
      }
      return { ok: true }
    }

    if (mode === 'scope_summary') {
      for (const k of qKeys) {
        if (!SCOPE_SUMMARY_QUERY_KEYS.has(k)) {
          return failRead(
            `query.${k}`,
            `Unexpected property "${k}" for scope_summary query`,
            'search',
          )
        }
      }
      const pagErr = validatePaginationFields(q, 'search')
      if (pagErr) return pagErr
      return { ok: true }
    }

    if (mode === 'handoff') {
      if (targetRes.space !== 'project') {
        return failRead(
          'target.space',
          'handoff mode is only supported for project targets',
          'search_handoff',
        )
      }
      for (const k of qKeys) {
        if (!HANDOFF_QUERY_KEYS.has(k)) {
          return failRead(
            `query.${k}`,
            `Unexpected property "${k}" for handoff query`,
            'search_handoff',
          )
        }
      }
      if (q['topic'] !== undefined && !isNonEmptyText(q['topic'])) {
        return failRead('query.topic', 'query.topic must be a non-empty string', 'search_handoff')
      }
      if (q['conditions'] !== undefined) {
        const condErr = validateStrictConditions(q['conditions'], 'query.conditions', false, (fp, m) =>
          failRead(fp, m, 'search_handoff'),
        )
        if (condErr) return condErr
      }
      const pagErr = validatePaginationFields(q, 'search_handoff')
      if (pagErr) return pagErr
      return { ok: true }
    }

    // mode === 'filter'
    for (const k of qKeys) {
      if (!FILTER_QUERY_KEYS.has(k)) {
        return failRead(`query.${k}`, `Unexpected property "${k}" for filter query`, 'search_filter')
      }
    }
    if (q['terms'] !== undefined && !isNonEmptyText(q['terms'])) {
      return failRead('query.terms', 'query.terms must be a non-empty string', 'search_filter')
    }
    if (q['match'] !== undefined) {
      if (q['match'] !== 'exact' && q['match'] !== 'cjk') {
        return failRead('query.match', 'query.match must be "exact" or "cjk"', 'search_filter')
      }
      if (q['terms'] === undefined) {
        return failRead('query.terms', 'query.match requires non-empty query.terms', 'search_filter')
      }
    }
    if (q['topic'] !== undefined && !isNonEmptyText(q['topic'])) {
      return failRead('query.topic', 'query.topic must be a non-empty string', 'search_filter')
    }
    if (q['conditions'] !== undefined) {
      const condErr = validateStrictConditions(q['conditions'], 'query.conditions', true, (fp, m) =>
        failRead(fp, m, 'search_filter'),
      )
      if (condErr) return condErr
    }
    if (q['kinds'] !== undefined) {
      if (!Array.isArray(q['kinds']) || q['kinds'].length === 0) {
        return failRead('query.kinds', 'query.kinds must be a non-empty array of valid kinds', 'search_filter')
      }
      const seenKinds = new Set<string>()
      for (let i = 0; i < q['kinds'].length; i++) {
        const k = q['kinds'][i]
        if (typeof k !== 'string' || !KIND_SET.has(k)) {
          return failRead(`query.kinds[${i}]`, `Invalid record kind "${String(k)}"`, 'search_filter')
        }
        if (seenKinds.has(k)) {
          return failRead(`query.kinds[${i}]`, `Duplicate kind "${k}" in query.kinds`, 'search_filter')
        }
        seenKinds.add(k)
      }
    }
    if (q['stages'] !== undefined) {
      if (!Array.isArray(q['stages']) || q['stages'].length === 0) {
        return failRead('query.stages', 'query.stages must be a non-empty array of valid stages', 'search_filter')
      }
      const seenStages = new Set<string>()
      for (let i = 0; i < q['stages'].length; i++) {
        const s = q['stages'][i]
        if (typeof s !== 'string' || !STAGE_SET.has(s)) {
          return failRead(`query.stages[${i}]`, `Invalid record stage "${String(s)}"`, 'search_filter')
        }
        if (seenStages.has(s)) {
          return failRead(`query.stages[${i}]`, `Duplicate stage "${s}" in query.stages`, 'search_filter')
        }
        seenStages.add(s)
      }
    }
    let fromMs: number | undefined
    let untilMs: number | undefined
    if (q['from'] !== undefined) {
      if (typeof q['from'] !== 'string' || !isValidUtcTimestamp(q['from'])) {
        return failRead('query.from', 'query.from must be a valid UTC ISO-8601 timestamp', 'search_filter')
      }
      fromMs = parseUtcTimestampMs(q['from'])
    }
    if (q['until'] !== undefined) {
      if (typeof q['until'] !== 'string' || !isValidUtcTimestamp(q['until'])) {
        return failRead('query.until', 'query.until must be a valid UTC ISO-8601 timestamp', 'search_filter')
      }
      untilMs = parseUtcTimestampMs(q['until'])
    }
    if (fromMs !== undefined && untilMs !== undefined && fromMs >= untilMs) {
      return failRead('query.until', 'query.from must be strictly earlier than query.until', 'search_filter')
    }
    const pagErr = validatePaginationFields(q, 'search_filter')
    if (pagErr) return pagErr
    return { ok: true }
  }

  if (tool === 'get') {
    const keys = ownKeys(rawArgs).filter((k) => rawArgs[k] !== undefined)
    for (const k of keys) {
      if (k !== 'target' && k !== 'id' && k !== 'rev' && k !== 'refs') {
        return failRead(k, `Unexpected top-level field "${k}" on get`, 'get')
      }
    }
    if (rawArgs['target'] === undefined) {
      return failRead('target', 'target is required', 'get')
    }
    const targetRes = validateStrictTarget(rawArgs['target'], (fp, m) => failRead(fp, m, 'get'))
    if (!targetRes.ok) return targetRes.failure

    const hasId = rawArgs['id'] !== undefined
    const hasRev = rawArgs['rev'] !== undefined
    const hasRefs = rawArgs['refs'] !== undefined

    if (hasRefs && (hasId || hasRev)) {
      return failRead('refs', 'Specify either id (with optional rev) OR refs, never both', 'get')
    }
    if (!hasRefs && !hasId) {
      return failRead('id', 'Specify either non-empty id or non-empty refs array', 'get')
    }

    if (hasId) {
      if (!isNonEmptyText(rawArgs['id'])) {
        return failRead('id', 'id must be a non-empty string', 'get')
      }
      if (hasRev && !isPositiveRev(rawArgs['rev'])) {
        return failRead('rev', 'rev must be a positive integer', 'get')
      }
      return { ok: true }
    }

    // Batch refs mode
    const refs = rawArgs['refs']
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 8) {
      return failRead('refs', 'refs must be an array of 1 to 8 unique { id, rev } items', 'get_batch')
    }
    const seen = new Set<string>()
    for (let i = 0; i < refs.length; i++) {
      const checked = validateStrictRef(refs[i], `refs[${i}]`, (fp, m) =>
        failRead(fp, m, 'get_batch'),
      )
      if (!checked.ok) return checked.failure
      const dedupeKey = `${checked.id.trim()}@${checked.rev}`
      if (seen.has(dedupeKey)) {
        return failRead(`refs[${i}]`, `Duplicate reference ${dedupeKey} in refs`, 'get_batch')
      }
      seen.add(dedupeKey)
    }
    return { ok: true }
  }

  // tool === 'propose'
  const keys = ownKeys(rawArgs).filter((k) => rawArgs[k] !== undefined)
  for (const k of keys) {
    if (k !== 'target' && k !== 'change' && k !== 'operation_id') {
      return failPropose(k, `Unexpected top-level field "${k}" on propose`, 'propose')
    }
  }

  const missingTop: string[] = []
  if (rawArgs['target'] === undefined) missingTop.push('target')
  if (rawArgs['change'] === undefined) missingTop.push('change')
  if (rawArgs['operation_id'] === undefined) missingTop.push('operation_id')
  if (missingTop.length > 0) {
    return failPropose(
      missingTop[0]!,
      `Missing required field(s): ${missingTop.join(', ')}`,
      'propose',
      missingTop,
    )
  }

  const targetRes = validateStrictTarget(rawArgs['target'], (fp, m) => failPropose(fp, m, 'propose'))
  if (!targetRes.ok) return targetRes.failure

  if (!isNonEmptyText(rawArgs['operation_id'])) {
    return failPropose('operation_id', 'operation_id must be a non-empty string', 'propose')
  }

  const ch = rawArgs['change']
  if (!isPlainObject(ch)) {
    return failPropose('change', 'change must be an object', 'propose')
  }

  const kind = ch['kind']
  const isPlan = kind === 'working_plan'
  const exKey: 'propose' | 'propose_plan' = isPlan ? 'propose_plan' : 'propose'

  if (typeof kind !== 'string' || !KIND_SET.has(kind)) {
    return failPropose('change.kind', `Invalid or reserved change.kind "${String(kind)}"`, 'propose')
  }

  const chKeys = ownKeys(ch).filter((k) => ch[k] !== undefined)
  if (isPlan) {
    if (targetRes.space !== 'project') {
      return failPropose('target.space', 'working_plan is only allowed in project space', 'propose_plan')
    }
    const action = ch['action']
    if (action !== undefined && action !== 'conclude' && action !== 'resume') {
      return failPropose(
        'change.action',
        'working_plan action must be omitted, "conclude", or "resume"',
        'propose_plan',
      )
    }
    const allowedSet =
      action === 'conclude'
        ? CLOSE_PLAN_KEYS
        : action === 'resume'
          ? RESUME_PLAN_KEYS
          : WORK_PLAN_KEYS
    for (const k of chKeys) {
      if (!allowedSet.has(k)) {
        return failPropose(
          `change.${k}`,
          `Unexpected field "${k}" on working_plan change`,
          'propose_plan',
        )
      }
    }
    if (ch['stage'] !== 'general') {
      return failPropose('change.stage', 'working_plan requires stage="general"', 'propose_plan')
    }
    for (const reqField of ['topic', 'text', 'basis', 'change_reason'] as const) {
      if (!isNonEmptyText(ch[reqField])) {
        return failPropose(
          `change.${reqField}`,
          `working_plan requires non-empty change.${reqField}`,
          'propose_plan',
        )
      }
    }
    if (action !== 'conclude' && !isNonEmptyText(ch['next_step'])) {
      return failPropose(
        'change.next_step',
        'working_plan requires non-empty change.next_step unless concluding',
        'propose_plan',
      )
    }
    if (action === 'conclude' && ch['next_step'] !== undefined && !isNonEmptyText(ch['next_step'])) {
      return failPropose(
        'change.next_step',
        'change.next_step must be a non-empty string when provided',
        'propose_plan',
      )
    }
    if (!Array.isArray(ch['root_source_ids']) || ch['root_source_ids'].length === 0) {
      return failPropose(
        'change.root_source_ids',
        'change.root_source_ids must be a non-empty array of strings',
        'propose_plan',
      )
    }
    for (let i = 0; i < ch['root_source_ids'].length; i++) {
      if (!isNonEmptyText(ch['root_source_ids'][i])) {
        return failPropose(
          `change.root_source_ids[${i}]`,
          'Each root_source_id must be a non-empty string',
          'propose_plan',
        )
      }
    }
    if (ch['conditions'] === undefined) {
      return failPropose(
        'change.conditions',
        'working_plan requires explicit conditions object (use {} when unconditional)',
        'propose_plan',
      )
    }
    const condErr = validateStrictConditions(ch['conditions'], 'change.conditions', false, (fp, m) =>
      failPropose(fp, m, 'propose_plan'),
    )
    if (condErr) return condErr

    const basedOn = ch['based_on']
    if (!Array.isArray(basedOn) || basedOn.length > 8) {
      return failPropose(
        'change.based_on',
        'working_plan requires based_on array with 0 to 8 unique { id, rev } references',
        'propose_plan',
      )
    }
    const seenDeps = new Set<string>()
    for (let i = 0; i < basedOn.length; i++) {
      const checked = validateStrictRef(basedOn[i], `change.based_on[${i}]`, (fp, m) =>
        failPropose(fp, m, 'propose_plan'),
      )
      if (!checked.ok) return checked.failure
      const depKey = `${checked.id.trim()}@${checked.rev}`
      if (seenDeps.has(depKey)) {
        return failPropose(
          `change.based_on[${i}]`,
          `Duplicate dependency reference ${depKey} in based_on`,
          'propose_plan',
        )
      }
      seenDeps.add(depKey)
    }
    if ((action === 'conclude' || action === 'resume') && ch['replaces'] === undefined) {
      return failPropose(
        'change.replaces',
        `working_plan action="${action}" requires replaces { id, rev }`,
        'propose_plan',
      )
    }
    if (ch['replaces'] !== undefined) {
      const repCheck = validateStrictRef(ch['replaces'], 'change.replaces', (fp, m) =>
        failPropose(fp, m, 'propose_plan'),
      )
      if (!repCheck.ok) return repCheck.failure
    }
    if (ch['valid_until'] !== undefined) {
      if (typeof ch['valid_until'] !== 'string' || !isValidUtcTimestamp(ch['valid_until'])) {
        return failPropose(
          'change.valid_until',
          'change.valid_until must be a valid UTC ISO-8601 timestamp',
          'propose_plan',
        )
      }
    }
    return { ok: true }
  }

  // Non-working_plan change
  if (!NON_PLAN_KIND_SET.has(kind)) {
    return failPropose('change.kind', `Invalid change.kind "${kind}"`, exKey)
  }
  for (const k of chKeys) {
    if (!NON_PLAN_CHANGE_KEYS.has(k)) {
      return failPropose(`change.${k}`, `Unexpected property "${k}" on change`, exKey)
    }
  }
  const stage = ch['stage']
  if (typeof stage !== 'string' || !STAGE_SET.has(stage)) {
    return failPropose('change.stage', `Invalid change.stage "${String(stage)}"`, exKey)
  }
  for (const reqField of ['topic', 'text', 'basis'] as const) {
    if (!isNonEmptyText(ch[reqField])) {
      return failPropose(`change.${reqField}`, `change.${reqField} must be a non-empty string`, exKey)
    }
  }
  if (!Array.isArray(ch['root_source_ids']) || ch['root_source_ids'].length === 0) {
    return failPropose(
      'change.root_source_ids',
      'change.root_source_ids must be a non-empty array of strings',
      exKey,
    )
  }
  for (let i = 0; i < ch['root_source_ids'].length; i++) {
    if (!isNonEmptyText(ch['root_source_ids'][i])) {
      return failPropose(
        `change.root_source_ids[${i}]`,
        'Each root_source_id must be a non-empty string',
        exKey,
      )
    }
  }
  if (ch['action'] !== undefined) {
    if (ch['action'] !== 'withdraw') {
      return failPropose('change.action', 'Non-working_plan change.action only supports "withdraw"', exKey)
    }
    if (ch['replaces'] === undefined) {
      return failPropose('change.replaces', 'action="withdraw" requires replaces { id, rev }', exKey)
    }
  }
  if (ch['replaces'] !== undefined) {
    const repCheck = validateStrictRef(ch['replaces'], 'change.replaces', (fp, m) =>
      failPropose(fp, m, exKey),
    )
    if (!repCheck.ok) return repCheck.failure
  }
  if (ch['excerpt_of'] !== undefined) {
    const exCheck = validateStrictRef(ch['excerpt_of'], 'change.excerpt_of', (fp, m) =>
      failPropose(fp, m, exKey),
    )
    if (!exCheck.ok) return exCheck.failure
  }
  if (ch['conditions'] !== undefined) {
    const allowBlocked = targetRes.space === 'project' && kind === 'progress'
    const condErr = validateStrictConditions(ch['conditions'], 'change.conditions', allowBlocked, (fp, m) =>
      failPropose(fp, m, exKey),
    )
    if (condErr) return condErr
  }
  if (kind === 'observation' && stage === 'tested') {
    if (!isPlainObject(ch['conditions']) || ownKeys(ch['conditions']).filter((k) => (ch['conditions'] as Record<string, unknown>)[k] !== undefined).length === 0) {
      return failPropose(
        'change.conditions',
        'tested observation requires non-empty conditions (e.g. environment, build)',
        exKey,
      )
    }
  }
  if (ch['next_step'] !== undefined && !isNonEmptyText(ch['next_step'])) {
    return failPropose('change.next_step', 'change.next_step must be a non-empty string', exKey)
  }
  if (ch['linked_event_id'] !== undefined && !isNonEmptyText(ch['linked_event_id'])) {
    return failPropose('change.linked_event_id', 'change.linked_event_id must be a non-empty string', exKey)
  }
  if (ch['event_time'] !== undefined && !isNonEmptyText(ch['event_time'])) {
    return failPropose('change.event_time', 'change.event_time must be a non-empty string', exKey)
  }
  if (ch['firsthand'] !== undefined && typeof ch['firsthand'] !== 'boolean') {
    return failPropose('change.firsthand', 'change.firsthand must be a boolean', exKey)
  }
  if (ch['participants'] !== undefined) {
    if (!Array.isArray(ch['participants'])) {
      return failPropose('change.participants', 'change.participants must be an array of strings', exKey)
    }
    for (let i = 0; i < ch['participants'].length; i++) {
      if (!isNonEmptyText(ch['participants'][i])) {
        return failPropose(
          `change.participants[${i}]`,
          'Each participant must be a non-empty string',
          exKey,
        )
      }
    }
  }

  return { ok: true }
}
