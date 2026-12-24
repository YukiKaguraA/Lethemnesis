import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCoreHttpServer, type CoreHttpServerHandle } from '../server/http.ts'
import type {
  BindingContext, BriefResult, ExportBundle, GetResult, ProposeResult, SearchResult,
} from '../core/types.ts'

// Use the production loader and HTTP boundary. No injected providers, old chat
// history, user credentials, real workspace or live human decisions.
const project = { space: 'project', project_id: 'demo-42' } as const

async function post<T>(server: CoreHttpServerHandle, route: string, body: object): Promise<T> {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (route.startsWith('review/')) {
    headers.set('Origin', server.baseUrl)
    headers.set('X-Lethemnesis-Token', server.getCsrfTokenForTest())
  } else {
    headers.set('Authorization', 'Bearer ' + server.apiToken)
  }
  const response = await fetch(server.baseUrl + '/api/' + route, {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })
  const raw = await response.text()
  assert.equal(response.status, 200, route + ': ' + raw.slice(0, 350))
  return JSON.parse(raw) as T
}

function tools(server: CoreHttpServerHandle, host: string, actor: string) {
  const binding: BindingContext = {
    actor_id: actor, host, instance: 'synthetic-1', producer: 'agent_direct',
    bound_project_id: project.project_id,
  }
  return {
    brief: () => post<BriefResult>(server, 'v1/mcp/brief', { binding, target: project }),
    search: (query: string | { mode: 'recent' }) =>
      post<SearchResult>(server, 'v1/mcp/search', { binding, target: project, query }),
    get: (id: string, rev?: number) =>
      post<GetResult>(server, 'v1/mcp/get', { binding, target: project, id, rev }),
    write: (operation_id: string, change: object) =>
      post<ProposeResult>(server, 'v1/mcp/propose', { binding, target: project, change, operation_id }),
  }
}

test('no overrides: three roles hand off separate decision and evidence, then restore offline', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lethemnesis-roundtrip-'))
  const oldDir = join(root, 'original')
  const newDir = join(root, 'restored')
  const oldProject = join(root, 'first', 'demo')
  const newProject = join(root, 'second', 'demo')
  const started = new Set<CoreHttpServerHandle>()
  t.after(async () => {
    for (const server of started) await server.close()
    await rm(root, { recursive: true, force: true })
  })
  for (const dir of [oldDir, newDir, oldProject, newProject]) await mkdir(dir, { recursive: true })
  async function start(dataDir: string) {
    const server = await createCoreHttpServer({ dataDir, storeOptions: { rejectRealDataDir: true } })
    started.add(server)
    const health = await fetch(server.baseUrl + '/health').then(r => r.json()) as {
      provisional_providers: Record<string, boolean>
    }
    assert.deepEqual(health.provisional_providers, { read: false, brief: false, transfer: false })
    return server
  }

  const original = await start(oldDir)
  await original.store.registerProject({ project_id: project.project_id, paths: [oldProject] })
  const origin = tools(original, 'codex', 'actor-a')
  const tester = tools(original, 'agy', 'actor-b')
  const reader = tools(original, 'dsh', 'actor-c')
  async function approve(proposal: ProposeResult, previous: number | null) {
    assert.equal(proposal.status, 'pending')
    const outcome = await post<{ result: { outcome: string, record_id: string, record_rev: number } }>(
      original, 'review/decide', {
        partition_key: project, proposal_id: proposal.id, action: 'approve',
        expected_candidate_rev: proposal.candidate_rev, expected_target_rev: previous,
        reviewer: 'synthetic-owner',
      },
    )
    assert.equal(outcome.result.outcome, 'approved')
    return { id: outcome.result.record_id, rev: outcome.result.record_rev }
  }
  const initial = {
    kind: 'decision', stage: 'planned', topic: 'format', text: '采用旧版 A',
    basis: 'Specification S-1', root_source_ids: ['S-1'],
  }
  const prior = await approve(await origin.write('first', initial), null)
  const proposed = await origin.write('change', {
    ...initial, replaces: prior, text: '采用新版 B', basis: 'Specification S-2', root_source_ids: ['S-2'],
  })
  const measured = {
    kind: 'observation', stage: 'tested', topic: 'format.test', text: '节点 B 在测试机通过 run_42.stage',
    conditions: { environment: 'test', build: '42' }, basis: 'Test report R-42',
    next_step: '核实生产状态', root_source_ids: ['R-42'],
  }
  const observation = await tester.write('tested', measured)
  assert.equal(observation.status, 'recorded')
  assert.match((await reader.brief()).text, /旧版 A/)
  const recent = (await reader.search({ mode: 'recent' })).items
  assert.equal(recent[0]?.stage, 'tested')
  assert.equal(recent[0]?.actor_id, 'actor-b')
  assert.equal(recent[0]?.next_step, measured.next_step)
  assert.equal((await reader.search('节点 run_42.stage')).items[0]?.id, observation.id)
  await approve(proposed, prior.rev)
  const approved = await reader.brief()
  assert.match(approved.text, /新版 B/)
  assert.doesNotMatch(approved.text, /旧版 A|run_42|deployed|accepted/)
  assert.deepEqual((await reader.get(prior.id, prior.rev)).item.root_source_ids, ['S-1'])

  const { bundle } = await post<{ bundle: ExportBundle }>(original, 'review/export', {
    project_id: project.project_id,
  })
  assert.deepEqual(bundle.scopes, { global: false, project_ids: [project.project_id], personal_actor_ids: [] })
  assert.equal(JSON.stringify(bundle).includes(original.baseUrl), false)
  const restored = await post<{ result: { ok: boolean, requires_rebinding: boolean } }>(
    original, 'review/restore', { target_data_dir: newDir, bundle },
  )
  assert.equal(restored.result.ok, true)
  assert.equal(restored.result.requires_rebinding, true)
  await original.close()
  started.delete(original)
  await rm(oldDir, { recursive: true })

  const reopened = await start(newDir)
  const newReader = tools(reopened, 'dsh', 'actor-c')
  assert.deepEqual(await newReader.brief().then(value => 'error' in value && value.error), 'unbound')
  await post(reopened, 'review/projects', { project_id: project.project_id, paths: [newProject] })
  assert.deepEqual(await newReader.brief(), approved)
  assert.deepEqual((await newReader.get(prior.id, prior.rev)).item.root_source_ids, ['S-1'])
  const retry = await tools(reopened, 'agy', 'actor-b').write('tested', measured)
  assert.equal(retry.id, observation.id)
  assert.equal((await newReader.search('run_42.stage')).items.length, 1)
})
