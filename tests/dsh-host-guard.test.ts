import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  MAIN_SESSION_REQUIRED_CODE,
  MAIN_SESSION_REQUIRED_MESSAGE,
  apply,
  classifyAgentSession,
  classifySessionHeader,
  evaluateToolCall,
  matchGuardedTool,
  parseServerConfig,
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

test('DSH managed write requires Agent and Session IDs to match for both root header shapes', () => {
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
          LETHEMNESIS_DATA_DIR: 'fixture-data',
          LETHEMNESIS_ACTOR_ID: 'fixture-actor',
          LETHEMNESIS_INSTANCE: 'fixture-instance',
          LETHEMNESIS_PROJECT_ID: 'demo',
        },
      },
    })
    for (const shape of [{}, { delegationDepth: 0 }]) {
      const header = { version: 4, id: 'fixture-session', isSeeded: false, ...shape }
      const partial = { session: { header }, options: {} }
      const complete = { ...partial, id: header.id }
      const name = `mcp__${serverName}__propose`
      assert.equal(classifyAgentSession(partial), 'unknown')
      assert.equal(hook({ name, agent: partial })?.info?.code, MAIN_SESSION_REQUIRED_CODE)
      assert.equal(hook({ name, agent: complete }), undefined)
      assert.equal(hook({ name: `mcp__${serverName}__get`, agent: partial }), undefined)
    }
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

test('host guard can own its managed main entry: forced binding env and derived alias prefix', () => {
  const server = parseServerConfig({
    serverName: 'lethemnesis_alias',
    command: 'node',
    args: ['stdio.ts'],
    cwd: 'C:\\\\repo',
    env: {
      LETHEMNESIS_DATA_DIR: 'C:\\\\temp-data',
      LETHEMNESIS_ACTOR_ID: 'actor-test',
      LETHEMNESIS_INSTANCE: 'desktop-test-1',
      LETHEMNESIS_WORKSPACE_DIR: 'C:\\\\workspace',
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
        LETHEMNESIS_DATA_DIR: 'C:\\\\temp-data',
        LETHEMNESIS_ACTOR_ID: 'actor-test',
        LETHEMNESIS_INSTANCE: 'desktop-test-1',
        LETHEMNESIS_PROJECT_ID: 'demo-a',
      },
    },
  })
  assert.deepEqual(resolved.prefixes, ['mcp__lethemnesis_alias__'])
  assert.equal(resolved.server?.options.env.LETHEMNESIS_WORKSPACE_DIR, undefined)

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
        LETHEMNESIS_DATA_DIR: 'C:\\\\temp-data',
        LETHEMNESIS_ACTOR_ID: 'actor-test',
        LETHEMNESIS_INSTANCE: 'desktop-test-1',
        LETHEMNESIS_WORKSPACE_DIR: 'C:\\\\workspace',
      },
    },
  })
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].name, 'lethemnesis_alias')
  assert.equal(registrations[0].options.transport, 'stdio')
  assert.equal(registrations[0].options.env.LETHEMNESIS_MAIN_SESSION_VERIFIED, '1')
  assert.equal(guardFn({ name: 'mcp__lethemnesis_alias__propose', agent: mainAgent }), undefined)
  const denied = guardFn({ name: 'mcp__lethemnesis_alias__propose', agent: subagent })
  assert.equal(denied?.reason, MAIN_SESSION_REQUIRED_MESSAGE)
  assert.equal(denied?.info?.code, MAIN_SESSION_REQUIRED_CODE)
  assert.equal(guardFn({ name: 'mcp__lethemnesis_alias__search', agent: subagent }), undefined)
})
