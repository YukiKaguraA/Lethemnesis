/**
 * DSH Host guard for a Lethemnesis main-session MCP entry.
 *
 * DSH gives every agent in a profile the same Host-global MCP server and process.
 * The Host nevertheless knows the real session lineage before a tool runs. This
 * guard lets reads through and permits writes only when that trusted session
 * header says this is a plain main session (valid Session header, no origin/parent,
 * effective delegation depth 0; runtime subagentDepth can only deepen it).
 *
 * When `server` is configured, this plugin also registers the MCP entry through
 * `ctx.mcpManager.register(...)`. The registration is owned by this plugin's
 * lifetime: disabling, unloading or replacing the guard removes the entry, so a
 * guard-less main-verified MCP server is never left behind.
 *
 * The guard belongs to the DSH Host, not to the model. Do not copy this rule into
 * an MCP schema, a prompt, or a model-visible argument.
 */

export const MAIN_SESSION_REQUIRED_MESSAGE =
  'MAIN_SESSION_REQUIRED: only a verified main session may write through this memory entry; subagents may read only.'
export const MAIN_SESSION_REQUIRED_CODE = 'MAIN_SESSION_REQUIRED'
export const MAIN_SESSION_REQUIRED_NAME = 'LethemnesisHostGuardError'

const DEFAULT_PREFIXES = ['mcp__lethemnesis__']
const READ_OPERATIONS = new Set(['brief', 'search', 'get'])
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const REQUIRED_SERVER_ENV = [
  'LETHEMNESIS_DATA_DIR',
  'LETHEMNESIS_ACTOR_ID',
  'LETHEMNESIS_INSTANCE',
]
const PIN_ENV = ['LETHEMNESIS_WORKSPACE_DIR', 'LETHEMNESIS_PROJECT_ID']

/**
 * Return a trusted classification from a DSH Session header.
 * Unknown/missing fields are never treated as main.
 *
 * The optional delegationDepth is present on Desktop root sessions but omitted
 * by headless root sessions. A valid Session header plus no origin/parent is
 * top-level per DSH's delegationDepthOf semantics; missing header/id/version
 * never becomes main. `allowMissingDepth` is used only after
 * classifyAgentSession has validated the Session identity.
 *
 * @param {unknown} header
 * @param {unknown} [runtimeDepth]
 * @param {boolean} [allowMissingDepth]
 * @returns {'main' | 'subagent' | 'side' | 'rewind' | 'unknown'}
 */
export function classifySessionHeader(header, runtimeDepth, allowMissingDepth = false) {
  if (header === null || typeof header !== 'object') return 'unknown'
  const headerDepth = header.delegationDepth
  if (headerDepth === undefined && !allowMissingDepth) return 'unknown'
  if (headerDepth !== undefined && (
    typeof headerDepth !== 'number' || !Number.isSafeInteger(headerDepth)
    || headerDepth < 0 || Object.is(headerDepth, -0)
  )) return 'unknown'
  if (runtimeDepth !== undefined && (
    typeof runtimeDepth !== 'number' || !Number.isSafeInteger(runtimeDepth)
    || runtimeDepth < 0 || Object.is(runtimeDepth, -0)
  )) return 'unknown'
  const depth = Math.max(headerDepth ?? 0, runtimeDepth ?? 0)
  if (header.origin === 'subagent') return 'subagent'
  if (header.origin === 'side') return 'side'
  if (header.origin === 'rewind') return 'rewind'
  if (header.origin !== undefined) return 'unknown'
  if (header.parentSession !== undefined) return 'unknown'
  if (header.isSeeded === true) return 'unknown'
  return depth === 0 ? 'main' : 'unknown'
}

/**
 * @param {unknown} agent
 * @returns {'main' | 'subagent' | 'side' | 'rewind' | 'unknown'}
 */
export function classifyAgentSession(agent) {
  if (agent === null || typeof agent !== 'object') return 'unknown'
  const session = agent.session
  if (session === null || typeof session !== 'object') return 'unknown'
  const header = session.header
  if (header === null || typeof header !== 'object') return 'unknown'
  if (typeof header.id !== 'string' || header.id.length === 0) return 'unknown'
  if (typeof header.version !== 'number' || !Number.isInteger(header.version)) return 'unknown'
  if (agent.id !== undefined && agent.id !== header.id) return 'unknown'
  return classifySessionHeader(header, agent.options?.subagentDepth, true)
}

/**
 * @param {unknown} config
 * @returns {string[]}
 */
export function resolveToolPrefixes(config) {
  if (config === null || typeof config !== 'object') return [...DEFAULT_PREFIXES]
  const configured = config.toolPrefixes
  if (configured === undefined) return [...DEFAULT_PREFIXES]
  if (!Array.isArray(configured) || configured.length === 0) {
    throw new TypeError('toolPrefixes must be a non-empty array of MCP tool prefixes')
  }
  const prefixes = []
  for (const value of configured) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new TypeError('each toolPrefixes entry must be a non-empty string')
    }
    if (!prefixes.includes(value)) prefixes.push(value)
  }
  return prefixes
}

/**
 * @param {string} toolName
 * @param {readonly string[]} prefixes
 * @returns {{ operation: string, prefix: string } | undefined}
 */
export function matchGuardedTool(toolName, prefixes) {
  for (const prefix of prefixes) {
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      return { operation: toolName.slice(prefix.length), prefix }
    }
  }
  return undefined
}

/**
 * @param {string} operation
 * @returns {'read' | 'write'}
 */
export function toolAccess(operation) {
  return READ_OPERATIONS.has(operation) ? 'read' : 'write'
}

/**
 * Pure decision function, exported for tests and auditing.
 *
 * @param {{ name: string, agent?: { session?: { header?: unknown } } }} execution
 * @param {readonly string[]} prefixes
 * @returns {{ allow: boolean, reason?: string, code?: string, name?: string, sessionKind: string } | undefined}
 */
export function evaluateToolCall(execution, prefixes) {
  const matched = matchGuardedTool(execution.name, prefixes)
  if (!matched) return undefined
  const sessionKind = classifyAgentSession(execution.agent)
  const access = toolAccess(matched.operation)
  if (access === 'read') return { allow: true, sessionKind }
  if (sessionKind === 'main') return { allow: true, sessionKind }
  return {
    allow: false,
    sessionKind,
    reason: MAIN_SESSION_REQUIRED_MESSAGE,
    code: MAIN_SESSION_REQUIRED_CODE,
    name: MAIN_SESSION_REQUIRED_NAME,
  }
}

/**
 * Validate the optional managed MCP entry configuration.
 *
 * @param {unknown} raw
 * @returns {{ serverName: string, prefix: string, options: { transport: 'stdio', command: string, args: string[], env: Record<string, string>, cwd?: string } }}
 */
export function parseServerConfig(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('server must be an object with serverName, command, args, and env')
  }
  const serverName = raw.serverName
  if (typeof serverName !== 'string' || !SERVER_NAME_PATTERN.test(serverName)) {
    throw new TypeError('server.serverName must match [A-Za-z0-9_-]{1,32}')
  }
  const command = raw.command
  if (typeof command !== 'string' || command.length === 0) {
    throw new TypeError('server.command must be a non-empty string')
  }
  const args = raw.args ?? []
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new TypeError('server.args must be an array of strings')
  }
  let cwd
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.length === 0) {
      throw new TypeError('server.cwd must be a non-empty string when set')
    }
    cwd = raw.cwd
  }
  const env = raw.env
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    throw new TypeError('server.env must be an object of string values')
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      throw new TypeError(`server.env.${key} must be a string`)
    }
  }
  for (const key of REQUIRED_SERVER_ENV) {
    if (typeof env[key] !== 'string' || env[key].length === 0) {
      throw new TypeError(`server.env.${key} is required`)
    }
  }
  if (!PIN_ENV.some((key) => typeof env[key] === 'string' && env[key].length > 0)) {
    throw new TypeError(
      'server.env must pin LETHEMNESIS_WORKSPACE_DIR or LETHEMNESIS_PROJECT_ID; the main entry is not intentionally unpinned',
    )
  }
  const forcedEnv = {
    ...env,
    LETHEMNESIS_HOST: 'dsh',
    LETHEMNESIS_PRODUCER: 'agent_direct',
    LETHEMNESIS_SESSION_ROLE: 'main',
    LETHEMNESIS_MAIN_SESSION_VERIFIED: '1',
  }
  /** @type {{ transport: 'stdio', command: string, args: string[], env: Record<string, string>, cwd?: string }} */
  const options = { transport: 'stdio', command, args: [...args], env: forcedEnv }
  if (cwd !== undefined) options.cwd = cwd
  return { serverName, prefix: `mcp__${serverName}__`, options }
}

/**
 * Resolve both guard prefixes and an optional managed MCP entry from plugin config.
 *
 * @param {unknown} config
 * @returns {{ prefixes: string[], server?: { serverName: string, prefix: string, options: { transport: 'stdio', command: string, args: string[], env: Record<string, string>, cwd?: string } } }}
 */
export function resolveHostGuardConfig(config) {
  const hasPrefixes = config && typeof config === 'object' && config.toolPrefixes !== undefined
  let prefixes = hasPrefixes ? resolveToolPrefixes(config) : []
  const server = config && typeof config === 'object' && config.server !== undefined
    ? parseServerConfig(config.server)
    : undefined
  if (server !== undefined) {
    if (!prefixes.includes(server.prefix)) prefixes = [server.prefix, ...prefixes]
  }
  if (prefixes.length === 0) prefixes = [...DEFAULT_PREFIXES]
  return { prefixes, ...(server !== undefined ? { server } : {}) }
}

/**
 * DSH Host plugin entry. `apply` guards the configured MCP tool prefixes. If
 * `server` is configured, it first registers the guard, then registers the
 * main-session-only MCP entry with the DSH mcpManager; registration lifetime is
 * the plugin's lifetime, so unloading the plugin also withdraws the entry.
 *
 * @param {any} ctx
 * @param {{ toolPrefixes?: string[], server?: unknown } | undefined} [config]
 */
export function apply(ctx, config) {
  const resolved = resolveHostGuardConfig(config)
  const prefixes = resolved.prefixes
  ctx.tools.guard((execution) => {
    let decision
    try {
      decision = evaluateToolCall(execution, prefixes)
    } catch {
      return {
        reason: 'MAIN_SESSION_REQUIRED: the Host guard could not verify this session.',
        info: { name: MAIN_SESSION_REQUIRED_NAME, code: MAIN_SESSION_REQUIRED_CODE },
      }
    }
    if (decision === undefined || decision.allow) return undefined
    return {
      reason: MAIN_SESSION_REQUIRED_MESSAGE,
      info: { name: MAIN_SESSION_REQUIRED_NAME, code: MAIN_SESSION_REQUIRED_CODE },
    }
  })
  if (resolved.server !== undefined) {
    if (typeof ctx.mcpManager?.register !== 'function') {
      throw new Error('DSH mcpManager service is required to register the managed main memory entry')
    }
    ctx.mcpManager.register(resolved.server.serverName, resolved.server.options)
  }
}

export const name = 'dsh-lethemnesis-host-guard'
export const inject = ['tools', 'mcpManager']
