/**
 * Thin stdio MCP adapter for Lethemnesis v0.1.
 *
 * Design & security invariants:
 * - Startup is side-effect free (no record writes, no stdout logging, lazy daemon ensure).
 * - Exposes STRICTLY 4 tools: `brief`, `search`, `get`, `propose` (no approve tool).
 * - Host/actor/instance/producer binding comes strictly from startup env config.
 * - Rejects forbidden caller-supplied fields anywhere in tool args as a normal `needs_input` result.
 * - All contract outcomes (`recorded`, `pending`, `duplicate`, `needs_input`, `conflict`,
 *   `unbound`, `unavailable`, `lines/text`, `items`, `item`) return normal MCP tool results
 *   (`isError` NOT true, NO `outputSchema`) per `integrations/dsh.md`.
 * - Only genuine daemon/transport/storage failure sets `isError: true` with `saved: false`.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

import {
  FORBIDDEN_CALLER_FIELDS,
  PRODUCERS,
  RESERVED_PRODUCERS,
  SESSION_ROLES,
} from '../core/types.ts'
import type { BindingContext, Producer, SessionRole, StorePort } from '../core/types.ts'
import { isPlainObject } from '../core/policy.ts'
import {
  DATA_DIR_ENV_VAR,
  assertSafeDataDir,
  assertValidPartitionId,
  createStore,
} from '../core/store.ts'
import { ensureDaemon } from '../server/start.ts'
import type { DaemonConnection } from '../server/start.ts'

export const ACTOR_ID_ENV_VAR = 'LETHEMNESIS_ACTOR_ID' as const
export const HOST_ENV_VAR = 'LETHEMNESIS_HOST' as const
export const INSTANCE_ENV_VAR = 'LETHEMNESIS_INSTANCE' as const
export const PRODUCER_ENV_VAR = 'LETHEMNESIS_PRODUCER' as const
export const PROJECT_ID_ENV_VAR = 'LETHEMNESIS_PROJECT_ID' as const
export const WORKSPACE_DIR_ENV_VAR = 'LETHEMNESIS_WORKSPACE_DIR' as const
export const ALLOW_UNPINNED_PROJECTS_ENV_VAR = 'LETHEMNESIS_ALLOW_UNPINNED_PROJECTS' as const
export const SESSION_ROLE_ENV_VAR = 'LETHEMNESIS_SESSION_ROLE' as const
export const MAIN_SESSION_VERIFIED_ENV_VAR = 'LETHEMNESIS_MAIN_SESSION_VERIFIED' as const
export const IS_BACKGROUND_ENV_VAR = 'LETHEMNESIS_IS_BACKGROUND' as const
export const ALLOW_GLOBAL_FALLBACK_ENV_VAR = 'LETHEMNESIS_ALLOW_GLOBAL_FALLBACK' as const

export interface BindingEnvConfig {
  readonly dataDir: string
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly producer: Producer
  readonly project_id?: string
  readonly workspace_dir?: string
  readonly allow_unpinned_projects?: boolean
  readonly session_role?: SessionRole
  readonly main_session_verified?: boolean
  readonly is_background?: boolean
  readonly allow_global_fallback?: boolean
}

const ASCII_CONTROL_CHARS = /[\x00-\x1f\x7f]/
const PRODUCER_SET: ReadonlySet<string> = new Set(PRODUCERS)
const RESERVED_PRODUCER_SET: ReadonlySet<string> = new Set(RESERVED_PRODUCERS)
const SESSION_ROLE_SET: ReadonlySet<string> = new Set(SESSION_ROLES)
const FORBIDDEN_FIELD_SET: ReadonlySet<string> = new Set(FORBIDDEN_CALLER_FIELDS)

function requireNonEmptyEnvString(value: string | undefined, varName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${varName} is required and must be a non-empty string`)
  }
  if (ASCII_CONTROL_CHARS.test(value)) {
    throw new Error(`${varName} contains invalid control characters`)
  }
  return value.trim()
}

function parseOptionalStrictBooleanEnv(
  value: string | undefined,
  varName: string,
): boolean | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed === '1') return true
  if (trimmed === '0') return false
  throw new Error(`${varName} must be "1" or "0" when set`)
}

export function parseBindingConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): BindingEnvConfig {
  const dataDir = assertSafeDataDir(env[DATA_DIR_ENV_VAR], { env })
  const rawActorId = requireNonEmptyEnvString(env[ACTOR_ID_ENV_VAR], ACTOR_ID_ENV_VAR)
  const actorId = assertValidPartitionId(rawActorId, 'actor_id')
  const host = requireNonEmptyEnvString(env[HOST_ENV_VAR], HOST_ENV_VAR)
  const instance = requireNonEmptyEnvString(env[INSTANCE_ENV_VAR], INSTANCE_ENV_VAR)

  const rawProducer = env[PRODUCER_ENV_VAR]
  let producer: Producer = 'agent_direct'
  if (rawProducer !== undefined) {
    const trimmed = rawProducer.trim()
    if (RESERVED_PRODUCER_SET.has(trimmed)) {
      throw new Error(
        `Reserved ${PRODUCER_ENV_VAR} "${trimmed}" is not permitted on the v0.1 agent channel`,
      )
    }
    if (!PRODUCER_SET.has(trimmed)) {
      throw new Error(
        `Invalid ${PRODUCER_ENV_VAR} "${trimmed}"; v0.1 agent channel requires "agent_direct"`,
      )
    }
    producer = trimmed as Producer
  }

  let projectId: string | undefined
  const rawProjectId = env[PROJECT_ID_ENV_VAR]
  if (rawProjectId !== undefined && rawProjectId.trim().length > 0) {
    projectId = assertValidPartitionId(rawProjectId.trim(), 'project_id')
  }

  let workspaceDir: string | undefined
  const rawWorkspaceDir = env[WORKSPACE_DIR_ENV_VAR]
  if (rawWorkspaceDir !== undefined && rawWorkspaceDir.trim().length > 0) {
    if (ASCII_CONTROL_CHARS.test(rawWorkspaceDir) || rawWorkspaceDir.includes('\0')) {
      throw new Error(`${WORKSPACE_DIR_ENV_VAR} contains invalid control characters`)
    }
    workspaceDir = path.resolve(rawWorkspaceDir.trim())
  }

  const allowUnpinnedProjects = env[ALLOW_UNPINNED_PROJECTS_ENV_VAR]?.trim() === '1'

  let sessionRole: SessionRole | undefined
  const rawSessionRole = env[SESSION_ROLE_ENV_VAR]
  if (rawSessionRole !== undefined) {
    const trimmed = rawSessionRole.trim()
    if (!SESSION_ROLE_SET.has(trimmed)) {
      throw new Error(
        `${SESSION_ROLE_ENV_VAR} must be one of: ${SESSION_ROLES.join(', ')}`,
      )
    }
    sessionRole = trimmed as SessionRole
  }

  const mainSessionVerified = parseOptionalStrictBooleanEnv(
    env[MAIN_SESSION_VERIFIED_ENV_VAR],
    MAIN_SESSION_VERIFIED_ENV_VAR,
  )
  const isBackground = parseOptionalStrictBooleanEnv(
    env[IS_BACKGROUND_ENV_VAR],
    IS_BACKGROUND_ENV_VAR,
  )
  const allowGlobalFallback = parseOptionalStrictBooleanEnv(
    env[ALLOW_GLOBAL_FALLBACK_ENV_VAR],
    ALLOW_GLOBAL_FALLBACK_ENV_VAR,
  )

  return {
    dataDir,
    actor_id: actorId,
    host,
    instance,
    producer,
    ...(projectId !== undefined ? { project_id: projectId } : {}),
    ...(workspaceDir !== undefined ? { workspace_dir: workspaceDir } : {}),
    allow_unpinned_projects: allowUnpinnedProjects,
    ...(sessionRole !== undefined ? { session_role: sessionRole } : {}),
    ...(mainSessionVerified !== undefined ? { main_session_verified: mainSessionVerified } : {}),
    ...(isBackground !== undefined ? { is_background: isBackground } : {}),
    ...(allowGlobalFallback !== undefined ? { allow_global_fallback: allowGlobalFallback } : {}),
  }
}

export const parseBindingFromEnv = parseBindingConfigFromEnv

export async function resolveEffectiveBinding(
  config: BindingEnvConfig,
  store: Pick<StorePort, 'resolveProjectByPath' | 'hasProject'>,
): Promise<BindingContext> {
  let boundProjectId: string | null | undefined

  if (config.workspace_dir !== undefined) {
    const resolved = await store.resolveProjectByPath(config.workspace_dir)
    if (!resolved) {
      boundProjectId = null
    } else if (config.project_id !== undefined && resolved.project_id !== config.project_id) {
      boundProjectId = null
    } else {
      boundProjectId = resolved.project_id
    }
  } else if (config.project_id !== undefined) {
    const registered = await store.hasProject(config.project_id)
    boundProjectId = registered ? config.project_id : null
  } else if (config.allow_unpinned_projects === true) {
    boundProjectId = undefined
  } else {
    boundProjectId = null
  }

  return {
    actor_id: config.actor_id,
    host: config.host,
    instance: config.instance,
    producer: config.producer,
    ...(boundProjectId !== undefined ? { bound_project_id: boundProjectId } : {}),
    ...(config.session_role !== undefined ? { session_role: config.session_role } : {}),
    ...(config.main_session_verified !== undefined
      ? { main_session_verified: config.main_session_verified }
      : {}),
    ...(config.is_background !== undefined ? { is_background: config.is_background } : {}),
    ...(config.allow_global_fallback !== undefined
      ? { allow_global_fallback: config.allow_global_fallback }
      : {}),
  }
}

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

  for (const key of Object.keys(value)) {
    const v = value[key]
    if (v === undefined) continue
    const pathLabel = prefix.length > 0 ? `${prefix}.${key}` : key
    if (FORBIDDEN_FIELD_SET.has(key) || (rejectStatusOnRoot && key === 'status')) {
      found.push(pathLabel)
      continue
    }
    if (isPlainObject(v) || Array.isArray(v)) {
      found.push(...findForbiddenCallerFieldsDeep(v, false, pathLabel))
    }
  }
  return found
}

function normalToolResult(payload: unknown): {
  content: Array<{ type: 'text'; text: string }>
} {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
  }
}

function serviceErrorToolResult(message: string): {
  content: Array<{ type: 'text'; text: string }>
  isError: true
} {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: 'service_unavailable',
          saved: false,
          message,
        }),
      },
    ],
    isError: true,
  }
}

const targetInputSchema = z.looseObject({
  space: z.string().describe('Target space: "global", "project", or "personal".'),
  project_id: z
    .string()
    .optional()
    .describe('Registered project ID (required for space="project", optional for space="personal").'),
})

const recordRefInputSchema = z.looseObject({
  id: z.string(),
  rev: z.number(),
})

const changeInputSchema = z.looseObject({
  kind: z
    .string()
    .optional()
    .describe(
      'progress | observation | hypothesis | experience | episode | decision | preference | deployment | acceptance',
    ),
  stage: z
    .string()
    .optional()
    .describe('general | planned | implemented | tested | deployed | accepted'),
  topic: z.string().optional(),
  text: z.string().optional(),
  basis: z.string().optional(),
  root_source_ids: z.array(z.string()).optional(),
  conditions: z.record(z.string(), z.unknown()).optional(),
  replaces: recordRefInputSchema.optional(),
  next_step: z.string().optional(),
  linked_event_id: z.string().optional(),
  excerpt_of: recordRefInputSchema.optional(),
  action: z.string().optional(),
  participants: z.array(z.string()).optional(),
  event_time: z.string().optional(),
  firsthand: z.boolean().optional(),
})

export function createLethemnesisMcpServer(
  config: BindingEnvConfig,
  env: NodeJS.ProcessEnv = process.env,
): McpServer {
  const server = new McpServer({
    name: 'lethemnesis',
    version: '0.1.0',
  })

  const store = createStore({ dataDir: config.dataDir, env })
  let cachedDaemon: DaemonConnection | null = null

  const callDaemonEndpoint = async (
    endpointPath: string,
    body: Record<string, unknown>,
  ): Promise<
    | { readonly ok: true; readonly data: unknown }
    | { readonly ok: false; readonly message: string }
  > => {
    let conn: DaemonConnection
    if (cachedDaemon !== null) {
      conn = cachedDaemon
    } else {
      try {
        conn = await ensureDaemon(config.dataDir, { env })
        cachedDaemon = conn
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return { ok: false, message: `Memory daemon unavailable: ${msg}` }
      }
    }

    try {
      const resp = await fetch(`${conn.baseUrl}${endpointPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${conn.api_token}`,
        },
        body: JSON.stringify(body),
      })

      if (!resp.ok) {
        if (resp.status === 401 || resp.status >= 500) {
          cachedDaemon = null
        }
        let detail = `HTTP ${resp.status}`
        try {
          const errBody = (await resp.json()) as Record<string, unknown>
          if (typeof errBody['message'] === 'string') {
            detail = errBody['message']
          }
        } catch {
          // Ignore parse failure on error body.
        }
        return { ok: false, message: `Memory daemon error (${resp.status}): ${detail}` }
      }

      const data: unknown = await resp.json()
      return { ok: true, data }
    } catch (err) {
      // Clear stale daemon cache so subsequent retry reconnects cleanly.
      cachedDaemon = null
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        message: `Memory daemon connection failed (${msg}); retry to reconnect`,
      }
    }
  }

  const resolveBindingSafe = async (): Promise<
    | { readonly ok: true; readonly binding: BindingContext }
    | { readonly ok: false; readonly message: string }
  > => {
    try {
      const binding = await resolveEffectiveBinding(config, store)
      return { ok: true, binding }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { ok: false, message: `Failed to resolve project binding: ${msg}` }
    }
  }

  // Tool 1: brief
  server.registerTool(
    'brief',
    {
      description:
        'Return the L0 confirmed summary (at most 3 lines and 500 Unicode code points) for the specified target scope.',
      inputSchema: z.looseObject({
        target: targetInputSchema.optional(),
      }),
    },
    async (args) => {
      const forbidden = findForbiddenCallerFieldsDeep(args)
      if (forbidden.length > 0) {
        return normalToolResult({
          error: 'needs_input',
          message: `Forbidden caller-supplied field(s): ${forbidden.join(', ')}`,
        })
      }
      if (!args.target) {
        return normalToolResult({
          error: 'needs_input',
          message: 'target is required',
        })
      }
      const bindingRes = await resolveBindingSafe()
      if (!bindingRes.ok) {
        return serviceErrorToolResult(bindingRes.message)
      }
      const res = await callDaemonEndpoint('/api/v1/mcp/brief', {
        binding: bindingRes.binding,
        target: args.target,
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    },
  )

  // Tool 2: search
  server.registerTool(
    'search',
    {
      description:
        'Search active records in the specified target scope using a text query or { "mode": "recent" }. Returns at most 3 summaries.',
      inputSchema: z.looseObject({
        target: targetInputSchema.optional(),
        query: z
          .union([z.string(), z.looseObject({ mode: z.string() })])
          .optional()
          .describe('Non-empty search query string or { "mode": "recent" }.'),
      }),
    },
    async (args) => {
      const forbidden = findForbiddenCallerFieldsDeep(args)
      if (forbidden.length > 0) {
        return normalToolResult({
          error: 'needs_input',
          message: `Forbidden caller-supplied field(s): ${forbidden.join(', ')}`,
        })
      }
      if (!args.target || args.query === undefined) {
        return normalToolResult({
          error: 'needs_input',
          message: 'target and query are required',
        })
      }
      const bindingRes = await resolveBindingSafe()
      if (!bindingRes.ok) {
        return serviceErrorToolResult(bindingRes.message)
      }
      const res = await callDaemonEndpoint('/api/v1/mcp/search', {
        binding: bindingRes.binding,
        target: args.target,
        query: args.query,
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    },
  )

  // Tool 3: get
  server.registerTool(
    'get',
    {
      description:
        'Inspect a specific record and its sources/history (L2) in the specified target scope. Returns { "error": "unavailable" } for unauthorized, missing, pending, rejected, or withdrawn items.',
      inputSchema: z.looseObject({
        target: targetInputSchema.optional(),
        id: z.string().optional().describe('Record ID (e.g. "R1", "D1").'),
        rev: z.number().optional().describe('Optional historical revision number (>= 1).'),
      }),
    },
    async (args) => {
      const forbidden = findForbiddenCallerFieldsDeep(args)
      if (forbidden.length > 0) {
        return normalToolResult({
          error: 'needs_input',
          message: `Forbidden caller-supplied field(s): ${forbidden.join(', ')}`,
        })
      }
      if (!args.target || typeof args.id !== 'string' || args.id.trim().length === 0) {
        return normalToolResult({
          error: 'needs_input',
          message: 'target and non-empty id are required',
        })
      }
      const bindingRes = await resolveBindingSafe()
      if (!bindingRes.ok) {
        return serviceErrorToolResult(bindingRes.message)
      }
      const res = await callDaemonEndpoint('/api/v1/mcp/get', {
        binding: bindingRes.binding,
        target: args.target,
        id: args.id,
        ...(args.rev !== undefined ? { rev: args.rev } : {}),
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    },
  )

  // Tool 4: propose
  server.registerTool(
    'propose',
    {
      description:
        'Unified write entry point. Persists low-risk records immediately and routes high-risk changes to the owner review Inbox.',
      inputSchema: z.looseObject({
        target: targetInputSchema.optional(),
        change: changeInputSchema.optional(),
        operation_id: z
          .string()
          .optional()
          .describe('Caller-chosen idempotency key unique per distinct write intent.'),
      }),
    },
    async (args) => {
      const topForbidden = findForbiddenCallerFieldsDeep(args)
      const changeForbidden = isPlainObject(args.change)
        ? findForbiddenCallerFieldsDeep(args.change, true, 'change')
        : []
      const allForbidden = Array.from(new Set([...topForbidden, ...changeForbidden]))
      if (allForbidden.length > 0) {
        return normalToolResult({
          status: 'needs_input',
          reasons: [],
          message: `Forbidden caller-supplied field(s): ${allForbidden.join(', ')}`,
        })
      }
      if (!args.target || !args.change || typeof args.operation_id !== 'string') {
        const missing: string[] = []
        if (!args.target) missing.push('target')
        if (!args.change) missing.push('change')
        if (typeof args.operation_id !== 'string' || args.operation_id.trim().length === 0) {
          missing.push('operation_id')
        }
        return normalToolResult({
          status: 'needs_input',
          reasons: [],
          message: `Missing required field(s): ${missing.join(', ')}`,
          missing_fields: missing,
        })
      }
      const bindingRes = await resolveBindingSafe()
      if (!bindingRes.ok) {
        return serviceErrorToolResult(bindingRes.message)
      }
      const res = await callDaemonEndpoint('/api/v1/mcp/propose', {
        binding: bindingRes.binding,
        target: args.target,
        change: args.change,
        operation_id: args.operation_id,
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    },
  )

  return server
}

export async function runStdioMcpAdapter(
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpServer> {
  const config = parseBindingConfigFromEnv(env)
  const server = createLethemnesisMcpServer(config, env)
  const transport = new StdioServerTransport()
  await server.connect(transport)
  return server
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  void runStdioMcpAdapter(process.env).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`[lethemnesis-mcp] startup failed: ${msg}\n`)
    process.exit(1)
  })
}
