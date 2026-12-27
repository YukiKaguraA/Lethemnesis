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
      apply({
        tools: { guard(fn: any) { hook = fn } },
        mcpManager: { register() {} },
      }, {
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
      for (const shape of [{}, { delegationDepth: 0 }]) {
        const header = { version: 4, id: 'fixture-session', cwd: fixture.dirA, isSeeded: false, ...shape }
        const partial = { session: { header }, options: {} }
        const complete = { ...partial, id: header.id }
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
    apply({
      tools: { guard: (fn: any) => { guardFn = fn; return () => {} } },
      mcpManager: { register: (name: string, options: any) => { registrations.push({ name, options }); return () => {} } },
    }, {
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
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].name, 'lethemnesis_alias')
    assert.equal(registrations[0].options.transport, 'stdio')
    assert.equal(registrations[0].options.env.LETHEMNESIS_MAIN_SESSION_VERIFIED, '1')
    const mainAtA = {
      ...mainAgent,
      session: { header: { ...mainAgent.session.header, cwd: fixture.dirA } },
    }
    const subagentAtA = {
      ...subagent,
      session: { header: { ...subagent.session.header, cwd: fixture.dirA } },
    }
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
    assert.equal(check({ sessionCwd: path.relative(process.cwd(), fixture.dirA) }).ok, false)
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
      for (const policy of [{ dataDir, workspaceDir: cwd }, { dataDir, projectId }]) {
        assert.equal(preflightWorkspace({ ...policy, sessionCwd: cwd }).ok, allow)
        for (const operation of ['brief', 'search', 'get', 'propose']) {
          const decision = evaluateToolCall({ name: PREFIX + operation, agent }, prefixes, policy)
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
      apply({
        tools: { guard(fn: any) { hook = fn } },
        mcpManager: { register() {} },
      }, {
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
      const prefix = `mcp__${serverName}__`
      const makeAgent = (cwd: string | undefined) => ({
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

      const childAtA = {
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
      }
      assert.equal(hook({ name: `${prefix}propose`, agent: childAtA })?.info?.code, MAIN_SESSION_REQUIRED_CODE)
      assert.equal(hook({ name: `${prefix}get`, agent: childAtA }), undefined)
    }

    // A project-id-only entry uses the same registry mapping instead of a fixed path.
    let projectOnlyHook: any
    apply({
      tools: { guard(fn: any) { projectOnlyHook = fn } },
      mcpManager: { register() {} },
    }, {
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
    const projectAgent = (cwd: string) => ({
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
    for (const serverName of ['lethemnesis', 'lethemnesis_alias_final']) {
      let hook: any
      apply({
        tools: { guard(fn: any) { hook = fn } },
        mcpManager: { register() {} },
      }, {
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
      const prefix = `mcp__${serverName}__`
      for (const [label, agent, trusted] of cases) {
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
