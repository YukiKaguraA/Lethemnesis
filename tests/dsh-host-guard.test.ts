import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../core/store.ts'
import {
  MAIN_SESSION_REQUIRED_CODE,
  MAIN_SESSION_REQUIRED_MESSAGE,
  WORKSPACE_BINDING_MISMATCH_CODE,
  WORKSPACE_BINDING_MISMATCH_MESSAGE,
  apply,
  classifyAgentSession,
  classifySessionHeader,
  evaluateToolCall,
  matchGuardedTool,
  parseServerConfig,
  preflightWorkspace,
  resolveHostGuardConfig,
  resolveToolPrefixes,
} from '../integrations/dsh/host-guard/index.js'
import {
  SESSION_ROLE_ENV_VAR,
  MAIN_SESSION_VERIFIED_ENV_VAR,
  IS_BACKGROUND_ENV_VAR,
  ALLOW_GLOBAL_FALLBACK_ENV_VAR,
  parseBindingConfigFromEnv,
  resolveEffectiveBinding,
} from '../mcp/stdio.ts'

const PREFIX = 'mcp__lethemnesis__'
const prefixes = [PREFIX]
const mainAgent = {
  id: 'session-main',
  options: {},
  session: { header: { version: 4, id: 'session-main', delegationDepth: 0, isSeeded: false, agentPreset: 'cordis' } },
}
const subagent = {
  id: 'session-child',
  options: { subagentDepth: 1 },
  session: { header: { version: 4, id: 'session-child', origin: 'subagent', parentSession: 'session-main', delegationDepth: 1, isSeeded: false } },
}

interface WorkspaceFixture {
  root: string
  dataDir: string
  dirA: string
  dirB: string
  dirOutside: string
  dirAChild: string
  dirMulti1: string
  dirMulti2: string
}

async function makeWorkspaceFixture(): Promise<WorkspaceFixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-dsh-workspace-'))
  const dataDir = path.join(root, 'data')
  const dirA = path.join(root, 'dir-a')
  const dirB = path.join(root, 'dir-b')
  const dirOutside = path.join(root, 'outside')
  const dirAChild = path.join(dirA, 'nested')
  const dirMulti1 = path.join(root, 'multi-1')
  const dirMulti2 = path.join(root, 'multi-2')
  for (const dir of [dataDir, dirA, dirB, dirOutside, dirAChild, dirMulti1, dirMulti2]) {
    await mkdir(dir, { recursive: true })
  }
  const stamp = '2026-12-27T00:00:00Z'
  const projects: Record<string, unknown> = {}
  for (const [projectId, paths] of [
    ['proj-a', [dirA]],
    ['proj-b', [dirB]],
    ['proj-multi', [dirMulti1, dirMulti2]],
  ] as const) {
    projects[projectId] = { project_id: projectId, paths: [...paths], created_at: stamp, updated_at: stamp }
  }
  await writeFile(path.join(dataDir, 'registry.json'), JSON.stringify({ schema_version: '0.1.5', projects }, null, 2))
  return { root, dataDir, dirA, dirB, dirOutside, dirAChild, dirMulti1, dirMulti2 }
}

interface HostAgentOptions {
  currentCwd?: string | null
  environment?: unknown
  host?: unknown
  projectionFailed?: boolean
}

/**
 * Attach the small Host-owned Session state a guard reads. Without an explicit
 * currentCwd override, both the workingDirectory projection and workingDirectory.get()
 * follow the live Session header (matching the previous test fixtures). New
 * tests override currentCwd to model the real header/current split.
 */
function withHostState(agent: any, options: HostAgentOptions = {}): any {
  const session: any = agent.session
  const state = {
    hasCurrentOverride: 'currentCwd' in options,
    currentOverride: options.currentCwd,
    hasEnvironment: 'environment' in options,
    environment: options.environment,
    host: options.host ?? null,
    projectionFailed: options.projectionFailed === true,
    current(): string | null {
      return state.hasCurrentOverride ? state.currentOverride ?? null : session.header?.cwd ?? null
    },
    setCurrent(cwd: string | null): void {
      state.hasCurrentOverride = true
      state.currentOverride = cwd
    },
  }
  session.__hostState = state
  session.readonlyView = () => ({
    getState(key: string) {
      if (key === 'workingDirectory') {
        const value = state.current()
        return { value: value ?? null, meta: { error: state.projectionFailed } }
      }
      if (key === 'environment') {
        if (!state.hasEnvironment) return undefined
        return { value: state.environment ?? null, meta: { error: state.projectionFailed } }
      }
      return undefined
    },
  })
  return agent
}

function makeEnvironmentRegistry(resourcesById: Record<string, string[]>) {
  return {
    environments: {
      get(id: string) {
        const resources = resourcesById[id]
        if (resources === undefined) return undefined
        return { resources: resources.map((dir) => ({ path: dir })) }
      },
    },
  }
}

function makeHostContext(options: { registry?: any, defaultCwd?: string } = {}) {
  let guardFn: any
  let registry = options.registry
  const listeners = new Map<string, any[]>()
  const ctx: any = {
    tools: {
      guard(fn: any) {
        guardFn = fn
        return () => {}
      },
    },
    mcpManager: { register: () => () => {} },
    workingDirectory: {
      get(session: any) {
        const state = session?.__hostState
        const current = state?.current?.()
        return current ?? options.defaultCwd ?? '/__dsH_default__'
      },
      host(session: any) {
        return session?.__hostState?.host ?? null
      },
    },
    on(event: string, fn: any) {
      const current = listeners.get(event) ?? []
      current.push(fn)
      listeners.set(event, current)
    },
    get(name: string) {
      if (name === 'workspaceRegistry') return registry
      return undefined
    },
  }
  return {
    ctx,
    hook: (execution: any) => guardFn(execution),
    setRegistry(next: any) {
      registry = next
    },
    async emitCreated(agent: any) {
      for (const listener of listeners.get('agent/created') ?? []) {
        await listener({ agent, signal: new AbortController().signal })
      }
    },
    async emitPreStep(agent: any, turn: any, step: any) {
      for (const listener of listeners.get('agent/pre-step') ?? []) {
        await listener({ agent, turn, step, signal: new AbortController().signal }, async () => {})
      }
    },
  }
}

test('DSH host guard classifies only a valid plain main session as trusted', () => {
  assert.equal(classifySessionHeader(undefined), 'unknown')
  assert.equal(classifySessionHeader({}), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: 0 }), 'main')
  assert.equal(classifySessionHeader({ delegationDepth: 0, origin: 'subagent' }), 'subagent')
  assert.equal(classifySessionHeader({ delegationDepth: 0, origin: 'side' }), 'side')
  assert.equal(classifySessionHeader({ delegationDepth: 0, origin: 'rewind' }), 'rewind')
  assert.equal(classifySessionHeader({ delegationDepth: 0, origin: 'something-else' }), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: 0, parentSession: 's-main' }), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: 0, isSeeded: true }), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: 1 }), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: '0' }), 'unknown')
  assert.equal(classifySessionHeader({ delegationDepth: -1 }), 'unknown')
  assert.equal(classifyAgentSession(undefined), 'unknown')
  assert.equal(classifyAgentSession({}), 'unknown')
  assert.equal(classifyAgentSession(mainAgent), 'main')
  assert.equal(classifyAgentSession(subagent), 'subagent')

  // Headless root headers omit the optional delegationDepth; DSH's own
  // delegationDepthOf semantics treat a valid root header as depth 0.
  const headlessMain = {
    id: 'session-headless',
    options: {},
    session: { header: { version: 4, id: 'session-headless', cwd: 'C:\\work', isSeeded: false } },
  }
  assert.equal(classifyAgentSession(headlessMain), 'main')
  assert.equal(classifyAgentSession({
    id: 'other',
    session: { header: { version: 4, id: 'session-headless', delegationDepth: 0 } },
  }), 'unknown')
  assert.equal(classifyAgentSession({
    id: 'session-headless',
    options: { subagentDepth: 1 },
    session: { header: { version: 4, id: 'session-headless', isSeeded: false } },
  }), 'unknown')
  assert.equal(classifyAgentSession({
    id: 'x',
    session: { header: { version: 4, id: 'x', delegationDepth: 0 } },
  }), 'main')
  assert.equal(classifyAgentSession({
    id: 'x',
    session: { header: { version: 4, id: 'x', origin: 'subagent', delegationDepth: 0 } },
  }), 'subagent')
})

test('DSH managed write requires Agent and Session IDs to match for both root header shapes', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    for (const serverName of ['lethemnesis', 'lethemnesis_alias']) {
      let hook: any
      const host = makeHostContext()
      apply(host.ctx, {
        server: {
          serverName,
          command: 'node',
          env: {
            LETHEMNESIS_DATA_DIR: fixture.dataDir,
            LETHEMNESIS_ACTOR_ID: 'fixture-actor',
            LETHEMNESIS_INSTANCE: 'fixture-instance',
            LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
          },
        },
      })
      hook = host.hook
      for (const shape of [{}, { delegationDepth: 0 }]) {
        const header = { version: 4, id: 'fixture-session', cwd: fixture.dirA, isSeeded: false, ...shape }
        const partial = withHostState({ session: { header }, options: {} })
        const complete = withHostState({ ...partial, id: header.id })
        const name = `mcp__${serverName}__propose`
        assert.equal(classifyAgentSession(partial), 'unknown')
        assert.equal(hook({ name, agent: partial })?.info?.code, MAIN_SESSION_REQUIRED_CODE)
        assert.equal(hook({ name, agent: complete }), undefined)
        assert.equal(hook({ name: `mcp__${serverName}__get`, agent: partial }), undefined)
      }
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('DSH host guard allows reads for all sessions and only allows writes from trusted main', () => {
  const proposal = { name: `${PREFIX}propose`, agent: subagent }
  const denied = evaluateToolCall(proposal, prefixes)
  assert.ok(denied !== undefined)
  assert.equal(denied!.allow, false)
  assert.equal(denied!.code, MAIN_SESSION_REQUIRED_CODE)
  assert.equal(denied!.sessionKind, 'subagent')

  const mainWrite = evaluateToolCall({ name: `${PREFIX}propose`, agent: mainAgent }, prefixes)
  assert.equal(mainWrite?.allow, true)

  for (const name of ['brief', 'search', 'get']) {
    assert.equal(evaluateToolCall({ name: `${PREFIX}${name}`, agent: subagent }, prefixes)?.allow, true)
  }
  assert.equal(evaluateToolCall({ name: `${PREFIX}propose`, agent: { session: { header: {} } } }, prefixes)?.allow, false)
  assert.equal(evaluateToolCall({ name: `${PREFIX}propose`, agent: { session: { header: { delegationDepth: 1 } } } }, prefixes)?.allow, false)
  assert.equal(evaluateToolCall({ name: `${PREFIX}propose`, agent: undefined }, prefixes)?.allow, false)
  assert.equal(evaluateToolCall({ name: 'mcp__other__propose', agent: subagent }, prefixes), undefined)
  assert.equal(evaluateToolCall({ name: `${PREFIX}unknown`, agent: subagent }, prefixes)?.allow, false)
  assert.equal(evaluateToolCall({ name: `${PREFIX}unknown`, agent: mainAgent }, prefixes)?.allow, true)
  assert.equal(evaluateToolCall({ name: `${PREFIX}unknown`, agent: mainAgent }, prefixes)?.code, undefined)

  const aliases = ['mcp__lethemnesis_main__', 'mcp__lethemnesis_alias__']
  assert.deepEqual(resolveToolPrefixes({ toolPrefixes: aliases }), aliases)
  assert.equal(evaluateToolCall({ name: 'mcp__lethemnesis_alias__propose', agent: subagent }, aliases)?.allow, false)
  assert.equal(evaluateToolCall({ name: 'mcp__lethemnesis_alias__propose', agent: mainAgent }, aliases)?.allow, true)
  assert.equal(matchGuardedTool('mcp__lethemnesis_alias__get', aliases)?.operation, 'get')
})

test('MCP adapter carries host-provided session binding from explicit env only', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-dsh-guard-'))
  try {
    const baseEnv: NodeJS.ProcessEnv = {
      LETHEMNESIS_TEST_MODE: '1',
      LETHEMNESIS_DATA_DIR: dataDir,
      LETHEMNESIS_ACTOR_ID: 'actor-test',
      LETHEMNESIS_HOST: 'dsh',
      LETHEMNESIS_INSTANCE: 'desktop-test-1',
      LETHEMNESIS_PRODUCER: 'agent_direct',
    }
    const parsed = parseBindingConfigFromEnv({
      ...baseEnv,
      [SESSION_ROLE_ENV_VAR]: 'main',
      [MAIN_SESSION_VERIFIED_ENV_VAR]: '1',
      [IS_BACKGROUND_ENV_VAR]: '0',
      [ALLOW_GLOBAL_FALLBACK_ENV_VAR]: '0',
    })
    assert.equal(parsed.session_role, 'main')
    assert.equal(parsed.main_session_verified, true)
    assert.equal(parsed.is_background, false)
    assert.equal(parsed.allow_global_fallback, false)

    const store = {
      resolveProjectByPath: async () => undefined,
      hasProject: async () => true,
    }
    const binding = await resolveEffectiveBinding(parsed, store)
    assert.equal(binding.session_role, 'main')
    assert.equal(binding.main_session_verified, true)
    assert.equal(binding.is_background, false)

    const defaults = parseBindingConfigFromEnv(baseEnv)
    assert.equal(defaults.session_role, undefined)
    assert.equal(defaults.main_session_verified, undefined)
    assert.equal(defaults.is_background, undefined)
    const defaultBinding = await resolveEffectiveBinding(defaults, store)
    assert.equal(defaultBinding.main_session_verified, undefined)
    assert.equal(defaultBinding.session_role, undefined)

    assert.throws(() => parseBindingConfigFromEnv({ ...baseEnv, [SESSION_ROLE_ENV_VAR]: 'root' }))
    assert.throws(() => parseBindingConfigFromEnv({ ...baseEnv, [MAIN_SESSION_VERIFIED_ENV_VAR]: 'true' }))
    assert.throws(() => parseBindingConfigFromEnv({ ...baseEnv, [IS_BACKGROUND_ENV_VAR]: 'yes' }))
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('host guard can own its managed main entry: forced binding env and derived alias prefix', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const server = parseServerConfig({
      serverName: 'lethemnesis_alias',
      command: 'node',
      args: ['stdio.ts'],
      cwd: 'C:\\\\repo',
      env: {
        LETHEMNESIS_DATA_DIR: fixture.dataDir,
        LETHEMNESIS_ACTOR_ID: 'actor-test',
        LETHEMNESIS_INSTANCE: 'desktop-test-1',
        LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
      },
    })
    assert.equal(server.serverName, 'lethemnesis_alias')
    assert.equal(server.prefix, 'mcp__lethemnesis_alias__')
    assert.equal(server.options.env.LETHEMNESIS_SESSION_ROLE, 'main')
    assert.equal(server.options.env.LETHEMNESIS_MAIN_SESSION_VERIFIED, '1')
    assert.equal(server.options.env.LETHEMNESIS_HOST, 'dsh')
    assert.equal(server.options.env.LETHEMNESIS_PRODUCER, 'agent_direct')

    const resolved = resolveHostGuardConfig({
      server: {
        serverName: 'lethemnesis_alias',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'actor-test',
          LETHEMNESIS_INSTANCE: 'desktop-test-1',
          LETHEMNESIS_PROJECT_ID: 'proj-a',
        },
      },
    })
    assert.deepEqual(resolved.prefixes, ['mcp__lethemnesis_alias__'])
    assert.equal(resolved.server?.options.env.LETHEMNESIS_WORKSPACE_DIR, undefined)
    assert.equal(resolved.workspacePolicy?.projectId, 'proj-a')

    assert.throws(() => parseServerConfig({
      serverName: 'bad name',
      command: 'node',
      env: {
        LETHEMNESIS_DATA_DIR: 'x', LETHEMNESIS_ACTOR_ID: 'a', LETHEMNESIS_INSTANCE: 'i',
        LETHEMNESIS_WORKSPACE_DIR: 'w',
      },
    }))
    assert.throws(() => parseServerConfig({
      serverName: 'ok',
      command: 'node',
      env: {
        LETHEMNESIS_DATA_DIR: 'x', LETHEMNESIS_ACTOR_ID: 'a', LETHEMNESIS_INSTANCE: 'i',
      },
    }))

    let guardFn: any
    const registrations: any[] = []
    const host = makeHostContext()
    const originalRegister = host.ctx.mcpManager.register
    host.ctx.mcpManager.register = (name: string, options: any) => {
      registrations.push({ name, options })
      return originalRegister()
    }
    apply(host.ctx, {
      server: {
        serverName: 'lethemnesis_alias',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'actor-test',
          LETHEMNESIS_INSTANCE: 'desktop-test-1',
          LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
        },
      },
    })
    guardFn = host.hook
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].name, 'lethemnesis_alias')
    assert.equal(registrations[0].options.transport, 'stdio')
    assert.equal(registrations[0].options.env.LETHEMNESIS_MAIN_SESSION_VERIFIED, '1')
    const mainAtA = withHostState({
      ...mainAgent,
      session: { header: { ...mainAgent.session.header, cwd: fixture.dirA } },
    })
    const subagentAtA = withHostState({
      ...subagent,
      session: { header: { ...subagent.session.header, cwd: fixture.dirA } },
    })
    assert.equal(guardFn({ name: 'mcp__lethemnesis_alias__propose', agent: mainAtA }), undefined)
    const denied = guardFn({ name: 'mcp__lethemnesis_alias__propose', agent: subagentAtA })
    assert.equal(denied?.reason, MAIN_SESSION_REQUIRED_MESSAGE)
    assert.equal(denied?.info?.code, MAIN_SESSION_REQUIRED_CODE)
    assert.equal(guardFn({ name: 'mcp__lethemnesis_alias__search', agent: subagentAtA }), undefined)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('workspace preflight maps only registered real paths and fails closed', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const check = (overrides: Record<string, unknown> = {}) => preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirA,
      sessionCwd: fixture.dirA,
      ...overrides,
    })
    assert.deepEqual(check(), {
      ok: true,
      actualProjectId: 'proj-a',
      fixedProjectId: 'proj-a',
    })
    assert.equal(check({ sessionCwd: fixture.dirB }).ok, false)
    assert.equal(check({ sessionCwd: fixture.dirOutside }).ok, false)
    assert.equal(check({ sessionCwd: fixture.dirAChild }).ok, false)
    const relativeInput = path.join('relative-workspace-input')
    assert.equal(path.isAbsolute(relativeInput), false, 'relative fixture must stay relative across Windows drives')
    assert.equal(check({ sessionCwd: relativeInput }).ok, false)
    assert.equal(check({ sessionCwd: undefined }).ok, false)
    assert.equal(check({ sessionCwd: '' }).ok, false)
    assert.equal(check({ workspaceDir: fixture.dirOutside }).ok, false)
    assert.equal(check({ workspaceDir: fixture.dirA, projectId: 'proj-b' }).ok, false)

    const mismatch = check({ sessionCwd: fixture.dirB })
    assert.equal(mismatch.code, WORKSPACE_BINDING_MISMATCH_CODE)
    assert.equal(mismatch.message, WORKSPACE_BINDING_MISMATCH_MESSAGE)

    // A project-id-only entry resolves the session directory through the same registry.
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      projectId: 'proj-a',
      sessionCwd: fixture.dirA,
    }).ok, true)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      projectId: 'proj-a',
      sessionCwd: fixture.dirB,
    }).ok, false)

    // Both registered paths of one project are aliases of that trusted project.
    for (const sessionCwd of [fixture.dirMulti1, fixture.dirMulti2]) {
      assert.deepEqual(preflightWorkspace({
        dataDir: fixture.dataDir,
        projectId: 'proj-multi',
        sessionCwd,
      }), { ok: true, actualProjectId: 'proj-multi', fixedProjectId: 'proj-multi' })
      assert.deepEqual(preflightWorkspace({
        dataDir: fixture.dataDir,
        workspaceDir: fixture.dirMulti1,
        sessionCwd,
      }), { ok: true, actualProjectId: 'proj-multi', fixedProjectId: 'proj-multi' })
    }

    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      projectId: 'proj-a',
      sessionCwd: fixture.dirA,
      expectedProjectId: 'proj-b',
    }).ok, false)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      projectId: 'proj-a',
      sessionCwd: fixture.dirA,
      expectedProjectId: 'proj-a',
    }).ok, true)

    // A session can carry extra effective directories (for example a 0.4
    // environment); every one must map uniquely to the same fixed project.
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirMulti1,
      sessionCwd: fixture.dirMulti1,
      additionalCwds: [fixture.dirMulti2],
    }).ok, true)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirMulti1,
      sessionCwd: fixture.dirMulti1,
      additionalCwds: [fixture.dirB],
    }).ok, false)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirMulti1,
      sessionCwd: fixture.dirMulti1,
      additionalCwds: [fixture.dirOutside],
    }).ok, false)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirMulti1,
      sessionCwd: fixture.dirMulti1,
      additionalCwds: [fixture.dirMulti2, fixture.dirB],
    }).ok, false)
    assert.equal(preflightWorkspace({
      dataDir: fixture.dataDir,
      workspaceDir: fixture.dirMulti1,
      sessionCwd: fixture.dirMulti1,
      additionalCwds: ['not-an-array' as any],
    }).ok, false)

    // An additional path claimed by two projects is ambiguous, not a first-match win.
    const duplicateData = path.join(fixture.root, 'duplicate-data')
    await mkdir(duplicateData)
    await writeFile(path.join(duplicateData, 'registry.json'), JSON.stringify({
      schema_version: '0.1.5',
      projects: {
        'proj-multi': { project_id: 'proj-multi', paths: [fixture.dirMulti1, fixture.dirMulti2], created_at: '2026-12-27T00:00:00Z', updated_at: '2026-12-27T00:00:00Z' },
        'proj-dup': { project_id: 'proj-dup', paths: [fixture.dirMulti2], created_at: '2026-12-27T00:00:00Z', updated_at: '2026-12-27T00:00:00Z' },
      },
    }))
    assert.equal(preflightWorkspace({
      dataDir: duplicateData,
      projectId: 'proj-multi',
      sessionCwd: fixture.dirMulti1,
      additionalCwds: [fixture.dirMulti2],
    }).ok, false)

    const corruptData = path.join(fixture.root, 'corrupt-data')
    await mkdir(corruptData)
    await writeFile(path.join(corruptData, 'registry.json'), '{not json')
    assert.equal(preflightWorkspace({
      dataDir: corruptData,
      workspaceDir: fixture.dirA,
      sessionCwd: fixture.dirA,
    }).ok, false)
    assert.equal(preflightWorkspace({
      dataDir: path.join(fixture.root, 'missing-data'),
      workspaceDir: fixture.dirA,
      sessionCwd: fixture.dirA,
    }).ok, false)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('unbinding B does not disable the managed entry for A', async () => {
  const { root, dataDir, dirA, dirB } = await makeWorkspaceFixture()
  try {
    const store = createStore({ dataDir })
    const check = (cwd: string, projectId: string, allow: boolean) => {
      const agent = { ...mainAgent, session: { header: { ...mainAgent.session.header, cwd } } }
      const workspaceView = { ok: true as const, currentCwd: cwd, environmentCwds: [], host: null }
      for (const policy of [{ dataDir, workspaceDir: cwd }, { dataDir, projectId }]) {
        assert.equal(preflightWorkspace({ ...policy, sessionCwd: cwd }).ok, allow)
        for (const operation of ['brief', 'search', 'get', 'propose']) {
          const decision = evaluateToolCall({ name: PREFIX + operation, agent }, prefixes, policy, workspaceView)
          assert.equal(decision?.allow, allow)
          if (!allow) assert.equal(decision?.code, WORKSPACE_BINDING_MISMATCH_CODE)
        }
      }
    }
    check(dirA, 'proj-a', true)
    check(dirB, 'proj-b', true)
    await store.updateProjectAliases('proj-b', { paths: [] })
    check(dirB, 'proj-b', false)
    check(dirA, 'proj-a', true)
    await store.updateProjectAliases('proj-b', { paths: [dirB] })
    check(dirB, 'proj-b', true)
    check(dirA, 'proj-a', true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DSH host guard rechecks actual session cwd before MCP for direct and alias names', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    for (const serverName of ['lethemnesis', 'lethemnesis_alias']) {
      let hook: any
      const host = makeHostContext()
      apply(host.ctx, {
        server: {
          serverName,
          command: 'node',
          env: {
            LETHEMNESIS_DATA_DIR: fixture.dataDir,
            LETHEMNESIS_ACTOR_ID: 'fixture-actor',
            LETHEMNESIS_INSTANCE: 'fixture-instance',
            LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
          },
        },
      })
      hook = host.hook
      const prefix = `mcp__${serverName}__`
      const makeAgent = (cwd: string | undefined) => withHostState({
        id: 'fixture-session',
        options: {},
        session: {
          header: {
            version: 4,
            id: 'fixture-session',
            delegationDepth: 0,
            isSeeded: false,
            ...(cwd === undefined ? {} : { cwd }),
          },
        },
      })
      for (const operation of ['propose', 'get', 'search', 'brief']) {
        const denied = hook({ name: `${prefix}${operation}`, agent: makeAgent(fixture.dirB) })
        assert.equal(denied?.info?.code, WORKSPACE_BINDING_MISMATCH_CODE)
        assert.equal(denied?.reason, WORKSPACE_BINDING_MISMATCH_MESSAGE)
      }
      assert.equal(hook({ name: `${prefix}propose`, agent: makeAgent(fixture.dirA) }), undefined)
      assert.equal(hook({ name: `${prefix}get`, agent: makeAgent(fixture.dirA) }), undefined)

      for (const operation of ['propose', 'get']) {
        assert.equal(
          hook({ name: `${prefix}${operation}`, agent: makeAgent(fixture.dirOutside) })?.info?.code,
          WORKSPACE_BINDING_MISMATCH_CODE,
        )
        assert.equal(
          hook({ name: `${prefix}${operation}`, agent: makeAgent(undefined) })?.info?.code,
          WORKSPACE_BINDING_MISMATCH_CODE,
        )
      }

      // The same live Session can be checked again after its cwd changes.
      const changing = makeAgent(fixture.dirA)
      assert.equal(hook({ name: `${prefix}propose`, agent: changing }), undefined)
      changing.session.header.cwd = fixture.dirB
      assert.equal(
        hook({ name: `${prefix}propose`, agent: changing })?.info?.code,
        WORKSPACE_BINDING_MISMATCH_CODE,
      )

      const childAtA = withHostState({
        id: 'fixture-child',
        options: { subagentDepth: 1 },
        session: {
          header: {
            version: 4,
            id: 'fixture-child',
            origin: 'subagent',
            parentSession: 'fixture-session',
            delegationDepth: 1,
            isSeeded: false,
            cwd: fixture.dirA,
          },
        },
      })
      assert.equal(hook({ name: `${prefix}propose`, agent: childAtA })?.info?.code, MAIN_SESSION_REQUIRED_CODE)
      assert.equal(hook({ name: `${prefix}get`, agent: childAtA }), undefined)
    }

    // A project-id-only entry uses the same registry mapping instead of a fixed path.
    let projectOnlyHook: any
    const projectOnlyHost = makeHostContext()
    apply(projectOnlyHost.ctx, {
      server: {
        serverName: 'lethemnesis_pid',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'fixture-actor',
          LETHEMNESIS_INSTANCE: 'fixture-instance',
          LETHEMNESIS_PROJECT_ID: 'proj-a',
        },
      },
    })
    projectOnlyHook = projectOnlyHost.hook
    const projectAgent = (cwd: string) => withHostState({
      id: 'fixture-session',
      options: {},
      session: { header: { version: 4, id: 'fixture-session', delegationDepth: 0, isSeeded: false, cwd } },
    })
    assert.equal(projectOnlyHook({ name: 'mcp__lethemnesis_pid__propose', agent: projectAgent(fixture.dirA) }), undefined)
    assert.equal(
      projectOnlyHook({ name: 'mcp__lethemnesis_pid__propose', agent: projectAgent(fixture.dirB) })?.info?.code,
      WORKSPACE_BINDING_MISMATCH_CODE,
    )
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B1: current working-directory projection, not header/default fallback, authorizes the fixed project', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const host = makeHostContext({ defaultCwd: fixture.dirA })
    apply(host.ctx, {
      toolPrefixes: [PREFIX, 'mcp__lethemnesis_alias__'],
      server: {
        serverName: 'lethemnesis',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'fixture-actor',
          LETHEMNESIS_INSTANCE: 'fixture-instance',
          LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
        },
      },
    })
    const names = [PREFIX, 'mcp__lethemnesis_alias__']
    const makeAgent = (headerCwd: string | undefined, options: HostAgentOptions = {}) => withHostState({
      id: 'fixture-session',
      options: {},
      session: {
        header: {
          version: 4,
          id: 'fixture-session',
          delegationDepth: 0,
          isSeeded: false,
          ...(headerCwd === undefined ? {} : { cwd: headerCwd }),
        },
      },
    }, options)
    const expectDenied = (agent: any) => {
      for (const prefix of names) {
        for (const operation of ['brief', 'search', 'get', 'propose']) {
          const denied = host.hook({ name: `${prefix}${operation}`, agent })
          assert.equal(denied?.info?.code, WORKSPACE_BINDING_MISMATCH_CODE, `${prefix}${operation}`)
          assert.equal(denied?.reason, WORKSPACE_BINDING_MISMATCH_MESSAGE, `${prefix}${operation}`)
        }
      }
    }

    // A1 -> A1 (control), then A1 -> B -> A1 on the same Session.
    const moving = makeAgent(fixture.dirA)
    for (const prefix of names) {
      assert.equal(host.hook({ name: `${prefix}propose`, agent: moving }), undefined)
      assert.equal(host.hook({ name: `${prefix}get`, agent: moving }), undefined)
    }
    moving.session.__hostState.setCurrent(fixture.dirB)
    assert.equal(moving.session.header.cwd, fixture.dirA)
    expectDenied(moving)
    moving.session.__hostState.setCurrent(fixture.dirA)
    for (const prefix of names) {
      assert.equal(host.hook({ name: `${prefix}propose`, agent: moving }), undefined)
      assert.equal(host.hook({ name: `${prefix}get`, agent: moving }), undefined)
    }

    // The original header remains a startup constraint: header B / current A1 is refused.
    expectDenied(makeAgent(fixture.dirB, { currentCwd: fixture.dirA }))
    // A current directory or default fallback cannot substitute for a recorded projection.
    expectDenied(makeAgent(fixture.dirA, { currentCwd: null }))
    expectDenied(makeAgent(fixture.dirA, { currentCwd: fixture.dirA, projectionFailed: true }))
    expectDenied(makeAgent(undefined, { currentCwd: fixture.dirA }))
    expectDenied(makeAgent(fixture.dirA, { currentCwd: fixture.dirB }))
    expectDenied(makeAgent(fixture.dirA, { currentCwd: fixture.dirOutside }))
    expectDenied(makeAgent(fixture.dirA, { currentCwd: fixture.dirAChild }))
    // A non-local working-directory host cannot be verified as this Host.
    expectDenied(makeAgent(fixture.dirA, { currentCwd: fixture.dirA, host: { id: 'remote-host' } }))

    // A non-main write keeps MAIN_SESSION_REQUIRED even when its current directory is B.
    const child = withHostState({
      id: 'fixture-child',
      options: { subagentDepth: 1 },
      session: {
        header: {
          version: 4, id: 'fixture-child', origin: 'subagent', parentSession: 'fixture-session',
          delegationDepth: 1, isSeeded: false, cwd: fixture.dirA,
        },
      },
    }, { currentCwd: fixture.dirB })
    assert.equal(host.hook({ name: `${PREFIX}propose`, agent: child })?.info?.code, MAIN_SESSION_REQUIRED_CODE)
    assert.equal(host.hook({ name: `${PREFIX}get`, agent: child })?.info?.code, WORKSPACE_BINDING_MISMATCH_CODE)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B1/B2: environment membership follows the turn boundary; per-call checks remain live', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const resources: Record<string, string[]> = { env: [fixture.dirMulti1, fixture.dirMulti2] }
    const host = makeHostContext()
    apply(host.ctx, {
      toolPrefixes: [PREFIX, 'mcp__lethemnesis_alias__'],
      server: {
        serverName: 'lethemnesis',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'fixture-actor',
          LETHEMNESIS_INSTANCE: 'fixture-instance',
          LETHEMNESIS_WORKSPACE_DIR: fixture.dirMulti1,
        },
      },
    })
    // workspaceRegistry is not read at plugin apply time; it appears before pre-step.
    host.setRegistry(makeEnvironmentRegistry(resources))
    const names = [PREFIX, 'mcp__lethemnesis_alias__']
    const makeAgent = (options: HostAgentOptions) => withHostState({
      id: 'fixture-session',
      options: {},
      session: {
        header: {
          version: 4, id: 'fixture-session', delegationDepth: 0, isSeeded: false, cwd: fixture.dirMulti1,
        },
      },
    }, options)
    const agent = makeAgent({ environment: { id: 'env' } })
    const expectFor = (target: any, allow: boolean) => {
      for (const prefix of names) {
        for (const operation of ['brief', 'search', 'get', 'propose']) {
          const result = host.hook({ name: `${prefix}${operation}`, agent: target })
          if (allow) assert.equal(result, undefined, `${prefix}${operation}`)
          else assert.equal(result?.info?.code, WORKSPACE_BINDING_MISMATCH_CODE, `${prefix}${operation}`)
        }
      }
    }
    const expectAll = (allow: boolean) => expectFor(agent, allow)

    // Turn 1 step 1: same project, two registered aliases -> allowed.
    await host.emitPreStep(agent, 1, 1)
    expectAll(true)

    // Turn 1 step 2: current directory is still checked per call, while the
    // turn-1 environment member list stays [A1,A2].
    agent.session.__hostState.setCurrent(fixture.dirMulti2)
    await host.emitPreStep(agent, 1, 2)
    expectAll(true)
    agent.session.__hostState.setCurrent(fixture.dirB)
    expectAll(false)
    agent.session.__hostState.setCurrent(fixture.dirMulti1)
    expectAll(true)
    agent.session.__hostState.setCurrent(fixture.dirMulti1)

    // Add another project and an unregistered directory -> refused.
    resources.env = [fixture.dirMulti1, fixture.dirB]
    await host.emitPreStep(agent, 2, 1)
    expectAll(false)
    resources.env = [fixture.dirMulti1, fixture.dirOutside]
    await host.emitPreStep(agent, 3, 1)
    expectAll(false)

    // Reorder within the same project -> allowed.
    resources.env = [fixture.dirMulti2, fixture.dirMulti1]
    await host.emitPreStep(agent, 4, 1)
    expectAll(true)

    // In-turn removal: the registry changes to [A1,A2] after turn 5 step 1;
    // turn 5 step 2 still uses the turn-start [A1,B] list. Turn 6 step 1 sees A only.
    resources.env = [fixture.dirMulti1, fixture.dirB]
    await host.emitPreStep(agent, 5, 1)
    expectAll(false)
    resources.env = [fixture.dirMulti1, fixture.dirMulti2]
    await host.emitPreStep(agent, 5, 2)
    expectAll(false)
    await host.emitPreStep(agent, 6, 1)
    expectAll(true)

    // In-turn addition: B added after turn 7 step 1 is not effective in step 2;
    // turn 8 step 1 uses [A1,A2,B] and is refused.
    resources.env = [fixture.dirMulti1, fixture.dirMulti2]
    await host.emitPreStep(agent, 7, 1)
    expectAll(true)
    resources.env = [fixture.dirMulti1, fixture.dirMulti2, fixture.dirB]
    await host.emitPreStep(agent, 7, 2)
    expectAll(true)
    await host.emitPreStep(agent, 8, 1)
    expectAll(false)

    // A later step with no valid first step / a stale previous-turn snapshot
    // must not fall back to the live registry or to the old member list.
    resources.env = [fixture.dirMulti1, fixture.dirMulti2]
    await host.emitPreStep(agent, 9, 2)
    expectAll(false)
    // Rebuild of the Agent clears the old turn snapshot; no snapshot + an
    // environment id is not evidence, then turn 10 step 1 captures fresh.
    await host.emitCreated(agent)
    expectAll(false)
    await host.emitPreStep(agent, 10, 1)
    expectAll(true)
    // The same turn snapshot must match the current environment projection id.
    agent.session.__hostState.environment = { id: 'other-environment' }
    expectAll(false)
    agent.session.__hostState.environment = { id: 'env' }
    expectAll(true)

    // Environment id with no readable workspaceRegistry cannot be verified.
    host.setRegistry(undefined)
    await host.emitPreStep(agent, 11, 1)
    expectAll(false)
    // A nullable/absent environment projection means no extra directories (0.3 / headless without workspace).
    host.setRegistry(makeEnvironmentRegistry(resources))
    const noEnvironment = makeAgent({ environment: null })
    await host.emitPreStep(noEnvironment, 1, 1)
    assert.equal(host.hook({ name: `${PREFIX}brief`, agent: noEnvironment }), undefined)
    const oldHost = makeAgent({})
    await host.emitPreStep(oldHost, 1, 1)
    assert.equal(host.hook({ name: `${PREFIX}brief`, agent: oldHost }), undefined)

    // Missing first step for an environment-following Agent fails closed (no live capture).
    const missingFirst = makeAgent({ environment: { id: 'env' } })
    await host.emitPreStep(missingFirst, 12, 2)
    expectFor(missingFirst, false)
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('B2 P2: malformed turn/step metadata fails closed and is never defaulted', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const resources = { env: [fixture.dirMulti1, fixture.dirMulti2] }
    const host = makeHostContext()
    apply(host.ctx, {
      toolPrefixes: [PREFIX, 'mcp__lethemnesis_alias__'],
      server: {
        serverName: 'lethemnesis',
        command: 'node',
        env: {
          LETHEMNESIS_DATA_DIR: fixture.dataDir,
          LETHEMNESIS_ACTOR_ID: 'fixture-actor',
          LETHEMNESIS_INSTANCE: 'fixture-instance',
          LETHEMNESIS_WORKSPACE_DIR: fixture.dirMulti1,
        },
      },
    })
    host.setRegistry(makeEnvironmentRegistry(resources))
    const names = [PREFIX, 'mcp__lethemnesis_alias__']
    const cases: [string, any, any, boolean, boolean][] = [
      ['valid first step', 1, 1, false, false],
      ['valid subsequent step', 1, 2, true, false],
      ['missing first step', 1, 2, false, true],
      ['wrong turn for subsequent step', 2, 2, true, true],
      ['missing turn at first step', undefined, 1, false, true],
      ['nonintegral turn at first step', 1.5, 1, false, true],
      ['turn zero at first step', 0, 1, false, true],
      ['negative turn at first step', -1, 1, false, true],
      ['step zero after valid first step', 1, 0, true, true],
      ['negative step after valid first step', 1, -1, true, true],
      ['missing step after valid first step', 1, undefined, true, true],
      ['nonintegral step after valid first step', 1, 1.5, true, true],
    ]
    for (const [label, turn, step, prior, blocked] of cases) {
      const agent = withHostState({
        id: 'fixture-session',
        options: {},
        session: {
          header: {
            version: 4, id: 'fixture-session', delegationDepth: 0, isSeeded: false, cwd: fixture.dirMulti1,
          },
        },
      }, { environment: { id: 'env' } })
      if (prior) await host.emitPreStep(agent, 1, 1)
      // Pass turn/step explicitly, including undefined: the fixture must not
      // default a missing metadata field to 1.
      await host.emitPreStep(agent, turn, step)
      for (const prefix of names) {
        for (const operation of ['brief', 'search', 'get', 'propose']) {
          const result = host.hook({ name: `${prefix}${operation}`, agent })
          if (blocked) assert.equal(result?.info?.code, WORKSPACE_BINDING_MISMATCH_CODE, `${label}: ${prefix}${operation}`)
          else assert.equal(result, undefined, `${label}: ${prefix}${operation}`)
        }
      }
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('main-session identity classification remains unchanged under an aligned workspace', async () => {
  const fixture = await makeWorkspaceFixture()
  try {
    const root = { version: 4, id: 'fixture-session', cwd: fixture.dirA, isSeeded: false }
    const main = { id: root.id, options: {}, session: { header: root } }
    const desktop = { ...main, session: { header: { ...root, delegationDepth: 0 } } }
    const withHeader = (patch: Record<string, unknown>) => ({
      ...main,
      session: { header: { ...root, ...patch } },
    })
    const cases: [string, unknown, boolean][] = [
      ['main with omitted depth', main, true],
      ['main with explicit depth 0', desktop, true],
      ['no agent', undefined, false],
      ['no header', { id: root.id, session: {} }, false],
      ['no header id', withHeader({ id: undefined }), false],
      ['no header version', withHeader({ version: undefined }), false],
      ['agent ID mismatch', { ...main, id: 'different' }, false],
      ['absent agent ID, omitted depth', { session: main.session, options: {} }, false],
      ['absent agent ID, explicit depth 0', { session: desktop.session, options: {} }, false],
      ['subagent', withHeader({ origin: 'subagent', parentSession: 'parent', delegationDepth: 1 }), false],
      ['runtime depth 1', { ...main, options: { subagentDepth: 1 } }, false],
      ['seeded', withHeader({ isSeeded: true }), false],
      ['parent only', withHeader({ parentSession: 'parent' }), false],
      ['unknown origin', withHeader({ origin: 'unknown' }), false],
    ]
    const hostedCases = cases.map(([label, agent, trusted]) => [
      label,
      agent === undefined ? undefined : withHostState(agent as any),
      trusted,
    ] as [string, any, boolean])
    for (const serverName of ['lethemnesis', 'lethemnesis_alias_final']) {
      let hook: any
      const host = makeHostContext()
      apply(host.ctx, {
        server: {
          serverName,
          command: 'node',
          env: {
            LETHEMNESIS_DATA_DIR: fixture.dataDir,
            LETHEMNESIS_ACTOR_ID: 'fixture-actor',
            LETHEMNESIS_INSTANCE: 'fixture-instance',
            LETHEMNESIS_WORKSPACE_DIR: fixture.dirA,
          },
        },
      })
      hook = host.hook
      const prefix = `mcp__${serverName}__`
      for (const [label, agent, trusted] of hostedCases) {
        assert.equal(classifyAgentSession(agent) === 'main', trusted, label)
        const result = hook({ name: `${prefix}propose`, agent })
        if (trusted) assert.equal(result, undefined, label)
        else assert.equal(result?.info?.code, MAIN_SESSION_REQUIRED_CODE, label)
      }
    }
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})
