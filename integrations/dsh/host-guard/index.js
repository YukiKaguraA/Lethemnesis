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

import fs from 'node:fs'
import path from 'node:path'

export const MAIN_SESSION_REQUIRED_MESSAGE =
  'MAIN_SESSION_REQUIRED: only a verified main session may write through this memory entry; subagents may read only.'
export const MAIN_SESSION_REQUIRED_CODE = 'MAIN_SESSION_REQUIRED'
export const MAIN_SESSION_REQUIRED_NAME = 'LethemnesisHostGuardError'
export const WORKSPACE_BINDING_MISMATCH_CODE = 'WORKSPACE_BINDING_MISMATCH'
export const WORKSPACE_BINDING_MISMATCH_NAME = 'LethemnesisWorkspaceGuardError'
export const WORKSPACE_BINDING_MISMATCH_MESSAGE =
  'WORKSPACE_BINDING_MISMATCH: the session working directory does not match the trusted project binding for this memory entry.'

const DEFAULT_PREFIXES = ['mcp__lethemnesis__']
const READ_OPERATIONS = new Set(['brief', 'search', 'get'])
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/
const REQUIRED_SERVER_ENV = [
  'LETHEMNESIS_DATA_DIR',
  'LETHEMNESIS_ACTOR_ID',
  'LETHEMNESIS_INSTANCE',
]
const PIN_ENV = ['LETHEMNESIS_WORKSPACE_DIR', 'LETHEMNESIS_PROJECT_ID']
const PATH_CONTROL_CHARS = /[\x00-\x1f\x7f]/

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
  if (agent.id !== header.id) return 'unknown'
  return classifySessionHeader(header, agent.options?.subagentDepth, true)
}

function stripWindowsExtendedPrefix(value) {
  if (process.platform !== 'win32') return value
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8)
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

/**
 * Resolve an existing path the same way the host file system sees it. A
 * missing, relative or otherwise unresolvable path is never evidence.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
function canonicalExistingPath(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || PATH_CONTROL_CHARS.test(trimmed)) return null
  if (!path.isAbsolute(trimmed)) return null
  try {
    const real = fs.realpathSync.native(trimmed)
    const normalized = stripWindowsExtendedPrefix(real)
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized
  } catch {
    return null
  }
}

/**
 * Read the trusted project registry at call time, so an alias edit or a
 * missing/corrupt registry can never be hidden behind a stale cache.
 *
 * @param {unknown} dataDir
 * @returns {{ projectId: string, paths: string[] }[] | null}
 */
function readProjectRegistry(dataDir) {
  if (typeof dataDir !== 'string') return null
  const trimmed = dataDir.trim()
  if (trimmed.length === 0 || !path.isAbsolute(trimmed)) return null
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(trimmed, 'registry.json'), 'utf8'))
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rawProjects = parsed.projects
  if (rawProjects === null || typeof rawProjects !== 'object' || Array.isArray(rawProjects)) return null
  const projects = []
  for (const [projectId, entry] of Object.entries(rawProjects)) {
    if (projectId.length === 0 || entry === null || typeof entry !== 'object' || Array.isArray(entry)) return null
    if (!Array.isArray(entry.paths)) return null
    // Clearing the last alias unbinds just this project.
    if (entry.paths.length === 0) continue
    const paths = []
    for (const alias of entry.paths) {
      if (typeof alias !== 'string' || alias.trim().length === 0) return null
      paths.push(alias)
    }
    projects.push({ projectId, paths })
  }
  return projects
}

/**
 * Map a working directory to exactly one registered project. Matching is by
 * canonical real path against registered aliases only: no prefix, ancestor or
 * basename inference is accepted. Multiple registered paths for the same
 * project are aliases of that one project; paths belonging to different
 * projects make the mapping ambiguous and therefore untrusted.
 *
 * @param {{ projectId: string, paths: string[] }[]} projects
 * @param {unknown} rawPath
 * @returns {string | null}
 */
function findUniqueProjectForPath(projects, rawPath) {
  const actual = canonicalExistingPath(rawPath)
  if (actual === null) return null
  const ids = new Set()
  for (const project of projects) {
    for (const alias of project.paths) {
      const registered = canonicalExistingPath(alias)
      if (registered !== null && registered === actual) ids.add(project.projectId)
    }
  }
  if (ids.size !== 1) return null
  return [...ids][0]
}

/**
 * @param {{ projectId: string, paths: string[] }[]} projects
 * @param {{ workspaceDir?: unknown, projectId?: unknown }} policy
 * @returns {string | null}
 */
function resolveFixedProjectId(projects, policy) {
  const hasWorkspace = policy.workspaceDir !== undefined
  const hasProject = policy.projectId !== undefined
  if (!hasWorkspace && !hasProject) return null
  if (hasWorkspace) {
    const mapped = findUniqueProjectForPath(projects, policy.workspaceDir)
    if (mapped === null) return null
    if (hasProject && policy.projectId !== mapped) return null
    return mapped
  }
  if (typeof policy.projectId !== 'string' || policy.projectId.length === 0) return null
  return projects.some((project) => project.projectId === policy.projectId)
    ? policy.projectId
    : null
}

/**
 * Extract the trusted workspace binding carried by the managed MCP entry.
 *
 * @param {Record<string, string> | undefined} env
 * @returns {{ dataDir: string | undefined, workspaceDir?: string, projectId?: string } | undefined}
 */
export function resolveWorkspacePolicy(env) {
  if (env === null || typeof env !== 'object') return undefined
  return {
    dataDir: env.LETHEMNESIS_DATA_DIR,
    ...(typeof env.LETHEMNESIS_WORKSPACE_DIR === 'string'
      ? { workspaceDir: env.LETHEMNESIS_WORKSPACE_DIR }
      : {}),
    ...(typeof env.LETHEMNESIS_PROJECT_ID === 'string'
      ? { projectId: env.LETHEMNESIS_PROJECT_ID }
      : {}),
  }
}

/**
 * Preflight and per-call workspace check against the trusted project registry.
 *
 * - fixed workspace path: canonical real path must map (via the registry) to
 *   the fixed project; an optional explicit projectId must agree with it;
 * - explicit projectId only: the session directory must map to that project;
 * - the session directory must map to exactly one registered project and equal
 *   the fixed (and optional expected) project;
 * - missing, relative, nonexistent or ambiguous paths, a missing/corrupt
 *   registry, a changed directory, prefix-only matches and unregistered paths
 *   all fail closed.
 *
 * @param {{ dataDir?: unknown, workspaceDir?: unknown, projectId?: unknown, sessionCwd?: unknown, additionalCwds?: unknown[], expectedProjectId?: string }} input
 * @returns {{ ok: true, actualProjectId: string, fixedProjectId: string, expectedProjectId?: string }
 *   | { ok: false, code: string, message: string, detail: string }}
 */
export function preflightWorkspace(input) {
  const fail = (detail) => ({
    ok: false,
    code: WORKSPACE_BINDING_MISMATCH_CODE,
    message: WORKSPACE_BINDING_MISMATCH_MESSAGE,
    detail,
  })
  if (input === null || typeof input !== 'object') return fail('invalid workspace preflight input')
  const projects = readProjectRegistry(input.dataDir)
  if (projects === null) return fail('trusted project registry is unavailable')
  const fixedProjectId = resolveFixedProjectId(projects, input)
  if (fixedProjectId === null) return fail('fixed workspace/project binding cannot be resolved')
  const actualProjectId = findUniqueProjectForPath(projects, input.sessionCwd)
  if (actualProjectId === null) return fail('session working directory cannot be mapped to one registered project')
  if (actualProjectId !== fixedProjectId) return fail('session working directory maps to a different project than the fixed binding')
  const additionalCwds = input.additionalCwds === undefined ? [] : input.additionalCwds
  if (!Array.isArray(additionalCwds)) return fail('additional session workspace paths must be an array')
  for (const additionalCwd of additionalCwds) {
    const additionalProjectId = findUniqueProjectForPath(projects, additionalCwd)
    if (additionalProjectId === null) return fail('an additional session workspace path cannot be mapped to one registered project')
    if (additionalProjectId !== fixedProjectId) return fail('an additional session workspace path maps to a different project than the fixed binding')
  }
  if (input.expectedProjectId !== undefined && input.expectedProjectId !== actualProjectId) {
    return fail('session working directory maps to a different project than the expected project')
  }
  return {
    ok: true,
    actualProjectId,
    fixedProjectId,
    ...(input.expectedProjectId !== undefined ? { expectedProjectId: input.expectedProjectId } : {}),
  }
}

/**
 * Read one Host-only Session projection. Absent entries are distinct from a
 * present `null` value; unreadable state is never evidence.
 *
 * @param {unknown} session
 * @param {string} key
 * @returns {{ present: boolean, readable: boolean, value?: unknown, error?: string | null }}
 */
function readSessionState(session, key) {
  try {
    const view = session !== null && typeof session === 'object' && typeof session.readonlyView === 'function'
      ? session.readonlyView()
      : undefined
    if (view === null || typeof view !== 'object' || typeof view.getState !== 'function') {
      return { present: false, readable: false }
    }
    const entry = view.getState(key)
    if (entry === undefined) return { present: false, readable: true }
    if (entry === null || typeof entry !== 'object') return { present: true, readable: false }
    const failed = entry.meta?.error === true
    return {
      present: true,
      readable: !failed,
      value: entry.value ?? null,
      error: failed ? 'session projection failed' : null,
    }
  } catch (error) {
    return { present: false, readable: false, error: String(error) }
  }
}

/**
 * Capture the directories of the environment this Session follows for one
 * turn. The session-environment plugin chooses the usable environment list at
 * the first step of a turn and reuses that list in later steps; the Host guard
 * snapshots it once at the same turn boundary. Later pre-steps of the same
 * turn keep the turn snapshot, so a registry change mid-turn cannot change the
 * effective set until the next turn's first step. Existing/usable paths are
 * still re-inspected on every call by the normal per-call real-path checks.
 *
 * 0.3 has no session-environment projection (no multi-directory feature) and
 * yields an empty additional-directory list. The 0.4 default headless
 * composition has the projection but no workspaceRegistry; an explicit
 * environment id without a readable registry is not evidence and fails closed.
 *
 * @param {any} ctx
 * @param {any} agent
 * @returns {{ ok: boolean, paths: string[], environmentPresent: boolean, environmentId: string | null }}
 */
function captureEnvironmentSnapshot(ctx, agent) {
  const session = agent?.session
  const failed = { ok: false, paths: [], environmentPresent: false, environmentId: null }
  if (session === null || typeof session !== 'object') return failed
  const state = readSessionState(session, 'environment')
  if (!state.readable || state.error) return failed
  if (!state.present) return { ok: true, paths: [], environmentPresent: false, environmentId: null }
  if (state.value === null || state.value === undefined) {
    return { ok: true, paths: [], environmentPresent: false, environmentId: null }
  }
  if (typeof state.value !== 'object' || typeof state.value.id !== 'string' || state.value.id.length === 0) {
    return failed
  }
  const environmentId = state.value.id
  const registry = ctx.get?.('workspaceRegistry')
  if (registry === null || typeof registry !== 'object' || typeof registry.environments?.get !== 'function') {
    return failed
  }
  let environment
  try {
    environment = registry.environments.get(environmentId)
  } catch {
    return failed
  }
  if (environment === null || typeof environment !== 'object' || !Array.isArray(environment.resources)) {
    return failed
  }
  const paths = []
  for (const resource of environment.resources) {
    if (resource === null || typeof resource !== 'object' || typeof resource.path !== 'string' || resource.path.length === 0) {
      return failed
    }
    paths.push(resource.path)
  }
  return { ok: true, paths, environmentPresent: true, environmentId }
}

/**
 * Read the live, verifiable view of one Agent's workspace from the Host
 * services. The Session header, the current working-directory projection (not
 * the service's default-directory fallback), the turn-snapshotted environment
 * directories and the local-host selection are all required.
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {WeakMap<object, { ok: boolean, paths: string[], environmentPresent: boolean, environmentId: string | null, turn: number | null, step: number | null }>} environmentSnapshots
 * @returns {{ ok: true, currentCwd: string, environmentCwds: string[], host: null } | { ok: false }}
 */
function readWorkspaceView(ctx, agent, environmentSnapshots) {
  const session = agent?.session
  const workingDirectory = ctx.workingDirectory
  if (session === null || typeof session !== 'object' || workingDirectory === null
    || typeof workingDirectory !== 'object' || typeof workingDirectory.get !== 'function') {
    return { ok: false }
  }
  const state = readSessionState(session, 'workingDirectory')
  if (!state.readable || state.error || !state.present || typeof state.value !== 'string' || state.value.length === 0) {
    return { ok: false }
  }
  let current
  try {
    current = workingDirectory.get(session)
  } catch {
    return { ok: false }
  }
  if (current !== state.value) return { ok: false }
  let host
  try {
    host = typeof workingDirectory.host === 'function' ? workingDirectory.host(session) : 'UNVERIFIED_HOST'
  } catch {
    return { ok: false }
  }
  if (host !== null && host !== undefined) return { ok: false }
  const environmentState = readSessionState(session, 'environment')
  if (!environmentState.readable || environmentState.error) return { ok: false }
  let environmentPresent = false
  let environmentId = null
  if (environmentState.present && environmentState.value !== null && environmentState.value !== undefined) {
    if (typeof environmentState.value !== 'object' || typeof environmentState.value.id !== 'string' || environmentState.value.id.length === 0) {
      return { ok: false }
    }
    environmentPresent = true
    environmentId = environmentState.value.id
  }
  const environment = environmentSnapshots.get(session)
  // A Session following an environment needs a turn-start snapshot. Never
  // rebuild the environment member list from the live registry at call time.
  if (environment === undefined) {
    if (!environmentPresent) return { ok: true, currentCwd: current, environmentCwds: [], host: null }
    return { ok: false }
  }
  if (environment === null || typeof environment !== 'object' || environment.ok !== true || !Array.isArray(environment.paths)
    || environment.environmentPresent !== environmentPresent || environment.environmentId !== environmentId) {
    return { ok: false }
  }
  return { ok: true, currentCwd: current, environmentCwds: environment.paths.slice(), host: null }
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
 * @param {{ dataDir?: string, workspaceDir?: string, projectId?: string }} [workspacePolicy]
 * @param {{ ok: true, currentCwd: string, environmentCwds: string[], host: null } | { ok: false }} [workspaceView]
 * @returns {{ allow: boolean, reason?: string, code?: string, name?: string, sessionKind: string } | undefined}
 */
export function evaluateToolCall(execution, prefixes, workspacePolicy, workspaceView) {
  const matched = matchGuardedTool(execution.name, prefixes)
  if (!matched) return undefined
  const sessionKind = classifyAgentSession(execution.agent)
  const access = toolAccess(matched.operation)
  if (access === 'write' && sessionKind !== 'main') {
    return {
      allow: false,
      sessionKind,
      reason: MAIN_SESSION_REQUIRED_MESSAGE,
      code: MAIN_SESSION_REQUIRED_CODE,
      name: MAIN_SESSION_REQUIRED_NAME,
    }
  }
  if (workspacePolicy !== undefined) {
    const workspaceDenied = {
      allow: false,
      sessionKind,
      reason: WORKSPACE_BINDING_MISMATCH_MESSAGE,
      code: WORKSPACE_BINDING_MISMATCH_CODE,
      name: WORKSPACE_BINDING_MISMATCH_NAME,
    }
    if (workspaceView === null || typeof workspaceView !== 'object' || workspaceView.ok !== true
      || typeof workspaceView.currentCwd !== 'string' || workspaceView.currentCwd.length === 0
      || !Array.isArray(workspaceView.environmentCwds) || workspaceView.host !== null) {
      return workspaceDenied
    }
    const header = execution.agent?.session?.header
    const headerObject = header !== null && typeof header === 'object' ? header : {}
    const checked = preflightWorkspace({
      ...workspacePolicy,
      sessionCwd: workspaceView.currentCwd,
      additionalCwds: [headerObject.cwd, ...workspaceView.environmentCwds],
    })
    if (!checked.ok) {
      return workspaceDenied
    }
  }
  return { allow: true, sessionKind }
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
 * @returns {{ prefixes: string[], server?: { serverName: string, prefix: string, options: { transport: 'stdio', command: string, args: string[], env: Record<string, string>, cwd?: string } }, workspacePolicy?: { dataDir?: string, workspaceDir?: string, projectId?: string } }}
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
  const workspacePolicy = server !== undefined ? resolveWorkspacePolicy(server.options.env) : undefined
  return {
    prefixes,
    ...(server !== undefined ? { server } : {}),
    ...(workspacePolicy !== undefined ? { workspacePolicy } : {}),
  }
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
  const workspacePolicy = resolved.workspacePolicy
  const environmentSnapshots = new WeakMap()
  if (typeof ctx.on === 'function') {
    ctx.on('agent/created', ({ agent }) => {
      const session = agent?.session
      if (session !== null && typeof session === 'object') environmentSnapshots.delete(session)
    })
    ctx.on('agent/pre-step', async (payload, next) => {
      const agent = payload?.agent
      const session = agent?.session
      if (session !== null && typeof session === 'object') {
        const turn = Number.isSafeInteger(payload?.turn) && payload.turn > 0 ? payload.turn : null
        const step = Number.isSafeInteger(payload?.step) && payload.step > 0 ? payload.step : null
        const existing = environmentSnapshots.get(session)
        if (turn !== null && step === 1) {
          // First step of a turn is the one Host boundary where the followed
          // environment's member list is selected. Snapshot it once.
          try {
            environmentSnapshots.set(session, { ...captureEnvironmentSnapshot(ctx, agent), turn, step })
          } catch {
            environmentSnapshots.set(session, {
              ok: false, paths: [], environmentPresent: false, environmentId: null, turn, step,
            })
          }
        } else if (step !== null && turn !== null && existing !== undefined && existing.turn === turn && existing.ok === true) {
          // Same turn, later step: keep the turn-start member list. Do not
          // read registry resource membership again at this boundary.
        } else {
          // Missing first step, malformed turn/step, stale previous-turn
          // snapshot, or a failed first step: fail closed for this combination.
          environmentSnapshots.set(session, {
            ok: false, paths: [], environmentPresent: false, environmentId: null, turn, step,
          })
        }
      }
      return next()
    })
  }
  ctx.tools.guard((execution) => {
    let decision
    try {
      let workspaceView
      if (workspacePolicy !== undefined) {
        try {
          workspaceView = readWorkspaceView(ctx, execution.agent, environmentSnapshots)
        } catch {
          workspaceView = { ok: false }
        }
      }
      decision = evaluateToolCall(execution, prefixes, workspacePolicy, workspaceView)
    } catch {
      return {
        reason: 'MAIN_SESSION_REQUIRED: the Host guard could not verify this session.',
        info: { name: MAIN_SESSION_REQUIRED_NAME, code: MAIN_SESSION_REQUIRED_CODE },
      }
    }
    if (decision === undefined) return undefined
    if (decision.allow) return undefined
    return {
      reason: decision.reason ?? MAIN_SESSION_REQUIRED_MESSAGE,
      info: {
        name: decision.name ?? MAIN_SESSION_REQUIRED_NAME,
        code: decision.code ?? MAIN_SESSION_REQUIRED_CODE,
      },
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
export const inject = ['tools', 'mcpManager', 'workingDirectory']
