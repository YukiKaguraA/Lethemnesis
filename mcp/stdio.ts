/**
 * Thin stdio MCP adapter for Lethemnesis v0.1.5.
 *
 * Design & security invariants:
 * - Startup is side-effect free (no record writes, no stdout logging, lazy daemon ensure).
 * - Uses the low-level MCP `Server` with `ListToolsRequestSchema` and `CallToolRequestSchema`
 *   so `tools/list` publishes the exact D2 `contracts/tools.list.json` 4 flat object-root schemas
 *   (no `outputSchema`, no root combinators) while `tools/call` routes raw JSON arguments directly
 *   through Layer-2 strict validation (`validateMcpToolArgs`) BEFORE any coercion, stripping,
 *   or storage/daemon access.
 * - Host/actor/instance/producer/session-authority binding comes strictly from trusted startup env config;
 *   `LETHEMNESIS_PRODUCER=agent_direct` never implies `main_session_verified: true`.
 * - All contract outcomes (`recorded`, `pending`, `duplicate`, `needs_input`, `conflict`,
 *   `unbound`, `unavailable`, `stale_cursor`, `item_too_large`, `lines/text`, `items`, `item`)
 *   return normal MCP tool results (`isError` NOT true).
 * - Only genuine daemon/transport/storage failure sets `isError: true` with `saved: false`.
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import {
  PRODUCERS,
  RESERVED_PRODUCERS,
  SCHEMA_VERSION,
  SESSION_ROLES,
} from '../core/types.ts'
import type { BindingContext, Producer, SessionRole, StorePort } from '../core/types.ts'
import {
  DATA_DIR_ENV_VAR,
  assertSafeDataDir,
  assertValidPartitionId,
  createStore,
} from '../core/store.ts'
import { ensureDaemon } from '../server/start.ts'
import type { DaemonConnection } from '../server/start.ts'
import {
  PUBLISHED_MCP_TOOLS,
  findForbiddenCallerFieldsDeep,
  validateMcpToolArgs,
} from './contract.ts'

export { PUBLISHED_MCP_TOOLS, findForbiddenCallerFieldsDeep, validateMcpToolArgs }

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
export const BRIDGE_PARENT_CONTEXT_ENV_VAR = 'AGENT_BRIDGE_PARENT_CONTEXT' as const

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
        `Reserved ${PRODUCER_ENV_VAR} "${trimmed}" is not permitted on the v0.1.5 agent channel`,
      )
    }
    if (!PRODUCER_SET.has(trimmed)) {
      throw new Error(
        `Invalid ${PRODUCER_ENV_VAR} "${trimmed}"; v0.1.5 agent channel requires "agent_direct"`,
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
    const trimmedRole = rawSessionRole.trim()
    if (!SESSION_ROLE_SET.has(trimmedRole)) {
      throw new Error(
        `${SESSION_ROLE_ENV_VAR} must be one of: ${SESSION_ROLES.join(', ')}`,
      )
    }
    sessionRole = trimmedRole as SessionRole
  }

  const backgroundFlag = parseOptionalStrictBooleanEnv(
    env[IS_BACKGROUND_ENV_VAR],
    IS_BACKGROUND_ENV_VAR,
  )
  const mainFlag = parseOptionalStrictBooleanEnv(
    env[MAIN_SESSION_VERIFIED_ENV_VAR],
    MAIN_SESSION_VERIFIED_ENV_VAR,
  )
  const allowGlobalFallback = parseOptionalStrictBooleanEnv(
    env[ALLOW_GLOBAL_FALLBACK_ENV_VAR],
    ALLOW_GLOBAL_FALLBACK_ENV_VAR,
  )
  // AGENT_BRIDGE_PARENT_CONTEXT=worker is strictly a write-denial signal; its
  // absence never proves that the current session is a trusted main session.
  const bridgeWorker =
    env[BRIDGE_PARENT_CONTEXT_ENV_VAR]?.trim().toLowerCase() === 'worker'
  const isBackground = bridgeWorker ? true : backgroundFlag
  const mainSessionVerified =
    mainFlag === undefined
      ? undefined
      : mainFlag && isBackground !== true && sessionRole === 'main'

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

  const isBackground = config.is_background === true
  const verifiedMain =
    !isBackground &&
    config.session_role === 'main' &&
    config.main_session_verified === true

  return {
    actor_id: config.actor_id,
    host: config.host,
    instance: config.instance,
    producer: config.producer,
    ...(boundProjectId !== undefined ? { bound_project_id: boundProjectId } : {}),
    ...(config.session_role !== undefined ? { session_role: config.session_role } : {}),
    ...(config.main_session_verified !== undefined
      ? { main_session_verified: verifiedMain }
      : {}),
    ...(config.is_background !== undefined ? { is_background: isBackground } : {}),
    ...(config.allow_global_fallback !== undefined
      ? { allow_global_fallback: config.allow_global_fallback }
      : {}),
  }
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

export function createLethemnesisMcpServer(
  config: BindingEnvConfig,
  env: NodeJS.ProcessEnv = process.env,
): Server {
  const server = new Server(
    {
      name: 'lethemnesis',
      version: SCHEMA_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    },
  )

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

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: PUBLISHED_MCP_TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as { type: 'object'; [key: string]: unknown },
    })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name
    const rawArgs: unknown = request.params.arguments ?? {}

    // Layer-2 strict raw-argument validation BEFORE any storage or daemon access.
    const checked = validateMcpToolArgs(toolName, rawArgs)
    if (!checked.ok) {
      return normalToolResult(checked.response)
    }

    const args = rawArgs as Record<string, unknown>
    const bindingRes = await resolveBindingSafe()
    if (!bindingRes.ok) {
      return serviceErrorToolResult(bindingRes.message)
    }

    if (toolName === 'brief') {
      const res = await callDaemonEndpoint('/api/v1/mcp/brief', {
        binding: bindingRes.binding,
        target: args['target'],
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    }

    if (toolName === 'search') {
      const res = await callDaemonEndpoint('/api/v1/mcp/search', {
        binding: bindingRes.binding,
        target: args['target'],
        query: args['query'],
      })
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    }

    if (toolName === 'get') {
      const payload: Record<string, unknown> = {
        binding: bindingRes.binding,
        target: args['target'],
      }
      if (args['refs'] !== undefined) {
        payload['refs'] = args['refs']
      } else {
        payload['id'] = args['id']
        if (args['rev'] !== undefined) {
          payload['rev'] = args['rev']
        }
      }
      const res = await callDaemonEndpoint('/api/v1/mcp/get', payload)
      return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
    }

    // toolName === 'propose'
    const res = await callDaemonEndpoint('/api/v1/mcp/propose', {
      binding: bindingRes.binding,
      target: args['target'],
      change: args['change'],
      operation_id: args['operation_id'],
    })
    return res.ok ? normalToolResult(res.data) : serviceErrorToolResult(res.message)
  })

  return server
}

export async function runStdioMcpAdapter(
  env: NodeJS.ProcessEnv = process.env,
): Promise<Server> {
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
