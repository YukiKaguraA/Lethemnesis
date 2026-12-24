import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import { SCHEMA_VERSION } from '../core/types.ts'
import type {
  BindingContext,
  BriefResult,
  ExportBundle,
  PartitionKey,
  ProposeResult,
  RestoreResult,
  ReviewDecisionResult,
} from '../core/types.ts'
import { createEmptyPartitionState, seedConfirmedRecordForTest } from '../core/reduce.ts'
import {
  FORBIDDEN_REAL_DATA_DIR_DEFAULT,
  getPartitionFilePath,
  getRepoRoot,
} from '../core/store.ts'
import { createCoreHttpServer } from '../server/http.ts'
import type { CoreHttpServerHandle, ReviewStateSnapshot } from '../server/http.ts'

interface RawHttpResponse {
  readonly status: number
  readonly headers: http.IncomingHttpHeaders
  readonly text: string
  json<T = unknown>(): T
}

async function rawRequest(
  port: number,
  options: {
    readonly method: string
    readonly path: string
    readonly headers?: Record<string, string>
    readonly body?: string
  },
): Promise<RawHttpResponse> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text,
            json<T = unknown>(): T {
              return JSON.parse(text) as T
            },
          })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) {
      req.write(options.body)
    }
    req.end()
  })
}

async function withServer(
  fn: (ctx: {
    readonly server: CoreHttpServerHandle
    readonly dataDir: string
    readonly workDir: string
    readonly csrfToken: string
    readonly reviewPost: (
      routePath: string,
      body: unknown,
      headerOverrides?: Record<string, string | undefined>,
    ) => Promise<RawHttpResponse>
    readonly mcpPost: <T = unknown>(routePath: string, body: unknown) => Promise<T>
    readonly getState: () => Promise<ReviewStateSnapshot>
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-review-data-'))
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-review-work-'))
  let tick = 0
  const server = await createCoreHttpServer({
    dataDir,
    now: () => {
      tick += 1
      return `2026-12-23T12:${String(Math.floor(tick / 60)).padStart(2, '0')}:${String(tick % 60).padStart(2, '0')}.000Z`
    },
  })

  try {
    const htmlRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(htmlRes.status, 200)
    const match = htmlRes.text.match(
      /<meta\s+name="lethemnesis-csrf"\s+content="([a-f0-9]+)"\s*\/?>/i,
    )
    assert.ok(match && match[1], 'GET / must embed lethemnesis-csrf meta tag')
    const csrfToken = match[1]

    const reviewPost = async (
      routePath: string,
      body: unknown,
      headerOverrides?: Record<string, string | undefined>,
    ): Promise<RawHttpResponse> => {
      const hostValue = `127.0.0.1:${server.port}`
      const headers: Record<string, string> = {
        Host: hostValue,
        Origin: `http://${hostValue}`,
        'X-Lethemnesis-Token': csrfToken,
        'Content-Type': 'application/json',
      }
      if (headerOverrides) {
        for (const [k, v] of Object.entries(headerOverrides)) {
          if (v === undefined) {
            delete headers[k]
          } else {
            headers[k] = v
          }
        }
      }
      const rawBody = typeof body === 'string' ? body : JSON.stringify(body)
      return await rawRequest(server.port, {
        method: 'POST',
        path: routePath,
        headers,
        body: rawBody,
      })
    }

    const mcpPost = async <T = unknown>(routePath: string, body: unknown): Promise<T> => {
      const res = await rawRequest(server.port, {
        method: 'POST',
        path: routePath,
        headers: {
          Host: `127.0.0.1:${server.port}`,
          Authorization: `Bearer ${server.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      assert.equal(res.status, 200, `MCP route ${routePath} returned ${res.status}: ${res.text}`)
      return res.json<T>()
    }

    const getState = async (): Promise<ReviewStateSnapshot> => {
      const res = await rawRequest(server.port, {
        method: 'GET',
        path: '/api/review/state',
        headers: { Host: `127.0.0.1:${server.port}` },
      })
      assert.equal(res.status, 200)
      return res.json<ReviewStateSnapshot>()
    }

    await fn({ server, dataDir, workDir, csrfToken, reviewPost, mcpPost, getState })
  } finally {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  }
}

function makeBinding(actorId: string, host = 'codex', boundProjectId?: string): BindingContext {
  return {
    actor_id: actorId,
    host,
    instance: 'review-test-1',
    producer: 'agent_direct',
    ...(boundProjectId !== undefined ? { bound_project_id: boundProjectId } : {}),
  }
}

async function seedDemoProject(
  server: CoreHttpServerHandle,
  workDir: string,
  projectId = 'demo-a',
): Promise<PartitionKey> {
  await server.store.registerProject({
    project_id: projectId,
    display_name: `Synthetic ${projectId}`,
    paths: [path.join(workDir, projectId)],
    now: '2026-12-23T10:00:00.000Z',
  })
  const key: PartitionKey = { space: 'project', project_id: projectId }
  const seeded = seedConfirmedRecordForTest(
    createEmptyPartitionState(key),
    {
      id: 'D1',
      rev: 1,
      kind: 'decision',
      stage: 'planned',
      topic: 'import.default',
      text: 'Choose A for legacy format compatibility',
      basis: 'Requirement req-01',
      root_source_ids: ['req-01'],
      actor_id: 'actor-a',
      host: 'codex',
      instance: 'seed-1',
      reviewer: 'owner',
    },
    '2026-12-23T10:01:00.000Z',
  )
  await server.store.savePartition(key, seeded)
  return key
}

class MockDomElement {
  readonly tagName: string
  id = ''
  className = ''
  textContent = ''
  value = ''
  type = ''
  checked = false
  disabled = false
  hidden = false
  maxLength = 0
  readonly dataset: Record<string, string> = {}
  readonly attributes = new Map<string, string>()
  readonly children: MockDomElement[] = []
  readonly listeners = new Map<string, Array<(e: unknown) => void>>()
  readonly #onUnsafeSink: () => void
  readonly classList = {
    add: (...names: string[]) => {
      const cur = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) cur.add(n)
      this.className = Array.from(cur).join(' ')
    },
    remove: (...names: string[]) => {
      const cur = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) cur.delete(n)
      this.className = Array.from(cur).join(' ')
    },
    toggle: (name: string, force?: boolean) => {
      const cur = new Set(this.className.split(/\s+/).filter(Boolean))
      const shouldHave = force !== undefined ? force : !cur.has(name)
      if (shouldHave) cur.add(name)
      else cur.delete(name)
      this.className = Array.from(cur).join(' ')
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  }

  constructor(tag: string, onUnsafeSink: () => void) {
    this.tagName = tag.toUpperCase()
    this.#onUnsafeSink = onUnsafeSink
  }

  get innerHTML(): string {
    this.#onUnsafeSink()
    return ''
  }
  set innerHTML(_v: string) {
    this.#onUnsafeSink()
  }
  get outerHTML(): string {
    this.#onUnsafeSink()
    return ''
  }
  set outerHTML(_v: string) {
    this.#onUnsafeSink()
  }
  insertAdjacentHTML(): void {
    this.#onUnsafeSink()
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, val)
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  append(...nodes: MockDomElement[]): void {
    this.children.push(...nodes)
  }
  appendChild(node: MockDomElement): MockDomElement {
    this.children.push(node)
    return node
  }
  replaceChildren(...nodes: MockDomElement[]): void {
    this.children.length = 0
    this.children.push(...nodes)
  }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(fn)
    this.listeners.set(type, list)
  }
  dispatchEvent(type: string, eventObj: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(eventObj)
    }
  }
  findAll(predicate: (node: MockDomElement) => boolean): MockDomElement[] {
    const out: MockDomElement[] = []
    const walk = (node: MockDomElement) => {
      if (predicate(node)) out.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return out
  }
  querySelector(selector: string): MockDomElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector: string): MockDomElement[] {
    if (selector.startsWith('.')) {
      const cls = selector.slice(1)
      return this.findAll((n) => n.classList.contains(cls))
    }
    if (selector.startsWith('#')) {
      const id = selector.slice(1)
      return this.findAll((n) => n.id === id)
    }
    return []
  }
  scrollIntoView(): void {}
  remove(): void {}
  click(): void {}
  focus(): void {}
  select(): void {}
}

interface MockFetchRecord {
  readonly method: string
  readonly path: string
  readonly body?: unknown
  readonly status: number
  readonly responseBody?: unknown
}

async function runReviewUiInMockDom(options: {
  readonly jsSource: string
  readonly host: string
  readonly search: string
  readonly csrfToken: string
  readonly state?: ReviewStateSnapshot
  readonly port?: number
}): Promise<{
  readonly getById: (id: string) => MockDomElement
  readonly getUnsafeSinkCalled: () => boolean
  readonly getFetchMutatingCalls: () => number
  readonly fetchLog: MockFetchRecord[]
  readonly replaceStateCalls: string[]
  readonly getLocationSearch: () => string
  readonly flush: () => Promise<void>
}> {
  let unsafeSinkCalled = false
  let fetchMutatingCalls = 0
  const fetchLog: MockFetchRecord[] = []
  const replaceStateCalls: string[] = []
  const pendingPromises = new Set<Promise<unknown>>()
  const markUnsafe = () => {
    unsafeSinkCalled = true
  }

  const elementsById = new Map<string, MockDomElement>()
  const getById = (id: string): MockDomElement => {
    let node = elementsById.get(id)
    if (!node) {
      node = new MockDomElement('div', markUnsafe)
      node.id = id
      if (id === 'reviewer-input') node.value = 'owner'
      if (id === 'pending-scope-filter' || id === 'history-scope-filter' || id === 'history-status-filter') {
        node.value = 'all'
      }
      elementsById.set(id, node)
    }
    return node
  }

  const csrfMeta = new MockDomElement('meta', markUnsafe)
  csrfMeta.setAttribute('name', 'lethemnesis-csrf')
  csrfMeta.setAttribute('content', options.csrfToken)

  const bodyNode = new MockDomElement('body', markUnsafe)
  const mockDocument = {
    readyState: 'complete',
    body: bodyNode,
    getElementById: getById,
    createElement: (tag: string) => new MockDomElement(tag, markUnsafe),
    querySelector: (sel: string) => (sel === 'meta[name="lethemnesis-csrf"]' ? csrfMeta : null),
    addEventListener: () => {},
    write: markUnsafe,
  }

  const locationState = {
    host: options.host,
    pathname: '/',
    search: options.search,
  }

  const mockWindow = {
    location: locationState,
    history: {
      replaceState: (_state: unknown, _title: string, url?: string | URL | null) => {
        const next = url ? String(url) : ''
        replaceStateCalls.push(next)
        const qIdx = next.indexOf('?')
        if (qIdx >= 0) {
          locationState.search = next.slice(qIdx)
        } else if (next) {
          locationState.search = ''
        }
      },
    },
    addEventListener: () => {},
  }

  const trackPromise = <T>(p: Promise<T>): Promise<T> => {
    pendingPromises.add(p)
    p.finally(() => {
      pendingPromises.delete(p)
    })
    return p
  }

  const mockFetch = (
    urlPath: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ) =>
    trackPromise(
      (async () => {
        const m = (init?.method ?? 'GET').toUpperCase()
        if (m !== 'GET') fetchMutatingCalls += 1
        const parsedReqBody =
          typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined

        if (options.port !== undefined) {
          const reqHeaders: Record<string, string> = {
            Host: options.host,
            ...(m !== 'GET' ? { Origin: `http://${options.host}` } : {}),
            ...(init?.headers ?? {}),
          }
          const res = await rawRequest(options.port, {
            method: m,
            path: urlPath,
            headers: reqHeaders,
            body: init?.body,
          })
          let parsedResBody: unknown = undefined
          try {
            parsedResBody = res.text ? JSON.parse(res.text) : undefined
          } catch {
            parsedResBody = res.text
          }
          fetchLog.push({
            method: m,
            path: urlPath,
            body: parsedReqBody,
            status: res.status,
            responseBody: parsedResBody,
          })
          return {
            status: res.status,
            ok: res.status >= 200 && res.status < 300,
            text: async () => res.text,
          }
        }

        assert.equal(urlPath, '/api/review/state')
        const bodyStr = JSON.stringify(options.state)
        fetchLog.push({
          method: m,
          path: urlPath,
          body: parsedReqBody,
          status: 200,
          responseBody: options.state,
        })
        return {
          status: 200,
          ok: true,
          text: async () => bodyStr,
        }
      })(),
    )

  const sandbox = vm.createContext({
    document: mockDocument,
    window: mockWindow,
    fetch: mockFetch,
    URLSearchParams,
    URL,
    Blob,
    navigator: {},
    FileReader: class {},
    setTimeout,
    clearTimeout,
    console,
  })

  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      if (pendingPromises.size > 0) {
        await Promise.allSettled(Array.from(pendingPromises))
      }
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (pendingPromises.size === 0) break
    }
  }

  vm.runInContext(options.jsSource, sandbox)
  await flush()

  return {
    getById,
    getUnsafeSinkCalled: () => unsafeSinkCalled,
    getFetchMutatingCalls: () => fetchMutatingCalls,
    fetchLog,
    replaceStateCalls,
    getLocationSearch: () => locationState.search,
    flush,
  }
}

test('1. Static assets, strict CSP, CSRF meta injection, and XSS plain-text rendering hygiene', async () => {
  await withServer(async ({ server, workDir, csrfToken, mcpPost, getState }) => {
    await seedDemoProject(server, workDir, 'demo-a')

    // Verify GET / headers, strict CSP, and zero inline scripts/styles/handlers
    const indexRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(indexRes.status, 200)
    assert.match(String(indexRes.headers['content-type']), /^text\/html\b/i)
    assert.equal(indexRes.headers['cache-control'], 'no-store')
    assert.equal(indexRes.headers['x-content-type-options'], 'nosniff')

    const csp = String(indexRes.headers['content-security-policy'] ?? '')
    assert.ok(csp.includes("default-src 'self'"))
    assert.ok(csp.includes("script-src 'self'"))
    assert.ok(csp.includes("style-src 'self'"))
    assert.ok(csp.includes("object-src 'none'"))
    assert.ok(csp.includes("base-uri 'none'"))
    assert.ok(csp.includes("frame-ancestors 'none'"))

    // CSRF token embedded in meta tag must equal server webCsrfToken and differ from apiToken
    assert.equal(csrfToken, server.getCsrfTokenForTest())
    assert.notEqual(csrfToken, server.apiToken)
    assert.equal(indexRes.text.includes('<!--CSRF_META-->'), false)
    assert.equal(indexRes.text.includes(server.apiToken), false)

    // Zero inline scripts, inline styles, style= attributes, or on*= event handlers
    assert.equal(/<script(?![^>]*\bsrc=)/i.test(indexRes.text), false)
    assert.equal(/<style\b/i.test(indexRes.text), false)
    assert.equal(/\sstyle\s*=/i.test(indexRes.text), false)
    assert.equal(/\son[a-z]+\s*=/i.test(indexRes.text), false)
    assert.equal(/https?:\/\//i.test(indexRes.text), false)

    // Verify GET /review.js and GET /style.css
    const jsRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/review.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(jsRes.status, 200)
    assert.match(String(jsRes.headers['content-type']), /^text\/javascript\b/i)
    assert.equal(jsRes.headers['cache-control'], 'no-store')
    assert.equal(
      /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval|Function)\b/.test(jsRes.text),
      false,
      'web/review.js must never contain unsafe HTML injection sinks',
    )
    assert.equal(
      /\.style\b|setAttribute\(\s*['"]style['"]/i.test(jsRes.text),
      false,
      'web/review.js must not inject inline styles under strict style-src CSP',
    )

    const cssRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/style.css',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(cssRes.status, 200)
    assert.match(String(cssRes.headers['content-type']), /^text\/css\b/i)
    assert.equal(cssRes.headers['cache-control'], 'no-store')
    assert.equal(/https?:\/\//i.test(cssRes.text), false)

    // Verify /health leaks zero tokens
    const healthRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/health',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(healthRes.status, 200)
    assert.equal(healthRes.text.includes(csrfToken), false)
    assert.equal(healthRes.text.includes(server.apiToken), false)

    // Submit proposal containing raw XSS payload in text, basis, and next_step
    const xssPayload = '<img src=x onerror=alert(1)><script>window.__xss=1</script>'
    const propRes = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'security.escaping',
        text: `Literal payload: ${xssPayload}`,
        basis: `Proof ${xssPayload}`,
        root_source_ids: ['sec-01'],
        next_step: `Inspect ${xssPayload}`,
      },
      operation_id: 'op-xss-1',
    })
    assert.equal(propRes.status, 'pending')
    assert.ok(propRes.review_url)
    assert.equal(propRes.review_url.includes(csrfToken), false)
    assert.equal(propRes.review_url.includes(server.apiToken), false)

    // GET / must never interpolate user record text into raw HTML
    const indexAfter = await rawRequest(server.port, {
      method: 'GET',
      path: `/?proposal=${encodeURIComponent(propRes.id ?? '')}`,
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(indexAfter.status, 200)
    assert.equal(indexAfter.text.includes(xssPayload), false)

    // GET /api/review/state delivers the payload safely as JSON
    const state = await getState()
    assert.equal(state.pending.length, 1)
    assert.ok(state.pending[0]?.proposal.change.text.includes(xssPayload))

    // Execute real web/review.js in an isolated plain-text mock DOM against the live state snapshot
    // to confirm XSS payload lands strictly in textContent, never in any HTML sink,
    // checkboxes default unchecked, and ?proposal=<id> highlights the target card read-only.
    const ui = await runReviewUiInMockDom({
      jsSource: jsRes.text,
      host: `127.0.0.1:${server.port}`,
      search: `?proposal=${encodeURIComponent(propRes.id ?? '')}&action=approve`,
      csrfToken,
      state,
    })

    assert.equal(ui.getUnsafeSinkCalled(), false, 'review.js must never invoke any HTML injection sink')
    assert.equal(
      ui.getFetchMutatingCalls(),
      0,
      'Opening review page with ?proposal=...&action=approve must never trigger POST',
    )

    // Verify XSS payload was rendered strictly into textContent
    const pendingList = ui.getById('pending-list')
    const textMatch = pendingList.findAll(
      (n) => n.tagName === 'P' && n.textContent.includes(xssPayload),
    )
    assert.ok(textMatch.length > 0, 'XSS payload must be rendered verbatim via textContent')

    // Verify the proposal card was highlighted and checkbox defaults to unchecked
    const highlighted = pendingList.querySelector('.is-highlighted')
    assert.ok(highlighted, 'URL ?proposal=<id> must highlight the matching proposal card')
    const checkboxes = pendingList.findAll((n) => n.tagName === 'INPUT' && n.type === 'checkbox')
    assert.ok(checkboxes.length > 0)
    assert.equal(
      checkboxes.every((cb) => cb.checked === false),
      true,
      'All batch checkboxes must default to unchecked',
    )
  })
})

test('2. Read-only GET invariant: viewing or refreshing URLs never mutates state; wrong HTTP methods return 405', async () => {
  await withServer(async ({ server, dataDir, workDir, mcpPost, getState }) => {
    const projectKey = await seedDemoProject(server, workDir, 'demo-a')
    const propRes = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch to B after retiring legacy format',
        basis: 'Requirement req-17',
        root_source_ids: ['req-17'],
        replaces: { id: 'D1', rev: 1 },
      },
      operation_id: 'op-readonly-1',
    })
    assert.equal(propRes.status, 'pending')
    const proposalId = propRes.id!

    const partFile = getPartitionFilePath(dataDir, projectKey)
    const beforeBytes = await readFile(partFile, 'utf8')
    const beforeState = await getState()
    assert.equal(beforeState.stats.pending_count, 1)
    assert.equal(beforeState.stats.history_count, 0)

    const hostHeader = `127.0.0.1:${server.port}`
    const readOnlyPaths = [
      '/',
      `/?proposal=${encodeURIComponent(proposalId)}`,
      `/?proposal=${encodeURIComponent(proposalId)}&action=approve`,
      `/?proposal=${encodeURIComponent(proposalId)}&action=reject&confirm=true`,
      '/api/review/state',
      `/api/review/state?proposal=${encodeURIComponent(proposalId)}&action=approve`,
      '/review.js',
      '/style.css',
      '/health',
    ]

    for (const reqPath of readOnlyPaths) {
      const res = await rawRequest(server.port, {
        method: 'GET',
        path: reqPath,
        headers: { Host: hostHeader },
      })
      assert.equal(res.status, 200, `GET ${reqPath} must return 200`)
    }

    // Wrong HTTP methods must be rejected with 405
    for (const [method, reqPath] of [
      ['POST', '/'],
      ['POST', '/api/review/state'],
      ['DELETE', '/api/review/state'],
      ['GET', '/api/review/decide'],
      ['GET', '/api/review/batch'],
      ['GET', '/api/review/export'],
      ['GET', '/api/review/restore'],
      ['GET', '/api/review/projects'],
    ] as const) {
      const res = await rawRequest(server.port, {
        method,
        path: reqPath,
        headers: { Host: hostHeader },
      })
      assert.equal(res.status, 405, `${method} ${reqPath} must return 405`)
    }

    const afterBytes = await readFile(partFile, 'utf8')
    assert.equal(afterBytes, beforeBytes, 'GET and invalid method calls must leave partition bytes unchanged')

    const afterState = await getState()
    assert.equal(afterState.stats.pending_count, 1)
    assert.equal(afterState.stats.history_count, 0)

    const brief = await mcpPost<BriefResult>('/api/v1/mcp/brief', {
      binding: makeBinding('actor-c', 'dsh', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
    })
    assert.ok(brief.text.includes('Choose A'), 'Original confirmed decision A must remain active')
    assert.equal(brief.text.includes('Switch to B'), false)
  })
})

test('3. CSRF, Origin, Host, Content-Type, and separate apiToken/webCsrfToken enforcement', async () => {
  await withServer(async ({ server, dataDir, workDir, csrfToken, reviewPost, mcpPost }) => {
    const projectKey = await seedDemoProject(server, workDir, 'demo-a')
    const propRes = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch to B',
        basis: 'Requirement req-17',
        root_source_ids: ['req-17'],
        replaces: { id: 'D1', rev: 1 },
      },
      operation_id: 'op-csrf-1',
    })
    assert.equal(propRes.status, 'pending')

    const partFile = getPartitionFilePath(dataDir, projectKey)
    const beforeBytes = await readFile(partFile, 'utf8')

    const decidePayload = {
      partition_key: projectKey,
      proposal_id: propRes.id!,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
    }

    const attackVectors: Array<{
      readonly name: string
      readonly route: string
      readonly body: unknown
      readonly headers: Record<string, string | undefined>
    }> = [
      {
        name: 'missing Origin header',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { Origin: undefined },
      },
      {
        name: 'cross-origin http://evil.example',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { Origin: 'http://evil.example' },
      },
      {
        name: 'mismatched loopback port Origin',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { Origin: 'http://127.0.0.1:1' },
      },
      {
        name: 'bad Host header (DNS rebinding)',
        route: '/api/review/decide',
        body: decidePayload,
        headers: {
          Host: 'evil.example:8080',
          Origin: 'http://evil.example:8080',
        },
      },
      {
        name: 'missing X-Lethemnesis-Token',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { 'X-Lethemnesis-Token': undefined },
      },
      {
        name: 'wrong X-Lethemnesis-Token',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { 'X-Lethemnesis-Token': '0'.repeat(64) },
      },
      {
        name: 'passing MCP apiToken as X-Lethemnesis-Token',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { 'X-Lethemnesis-Token': server.apiToken },
      },
      {
        name: 'non-JSON Content-Type text/plain',
        route: '/api/review/decide',
        body: decidePayload,
        headers: { 'Content-Type': 'text/plain' },
      },
      {
        name: 'cross-origin on /api/review/batch',
        route: '/api/review/batch',
        body: { items: [decidePayload] },
        headers: { Origin: 'http://evil.example' },
      },
      {
        name: 'apiToken on /api/review/export',
        route: '/api/review/export',
        body: { project_id: 'demo-a' },
        headers: { 'X-Lethemnesis-Token': server.apiToken },
      },
      {
        name: 'missing token on /api/review/restore',
        route: '/api/review/restore',
        body: { target_data_dir: path.join(workDir, 'nope'), bundle: {} },
        headers: { 'X-Lethemnesis-Token': undefined },
      },
      {
        name: 'cross-origin on /api/review/projects',
        route: '/api/review/projects',
        body: { project_id: 'evil-proj', paths: [path.join(workDir, 'evil')] },
        headers: { Origin: 'http://evil.example' },
      },
    ]

    for (const attack of attackVectors) {
      const res = await reviewPost(attack.route, attack.body, attack.headers)
      assert.equal(res.status, 403, `Attack "${attack.name}" must return 403, got ${res.status}: ${res.text}`)
    }

    // Bad Host header on GET / and GET /api/review/state must also return 403
    for (const readPath of ['/', '/api/review/state']) {
      const badHostRes = await rawRequest(server.port, {
        method: 'GET',
        path: readPath,
        headers: { Host: 'evil.example:9999' },
      })
      assert.equal(badHostRes.status, 403, `GET ${readPath} with bad Host must return 403`)
    }

    // Passing webCsrfToken as Bearer token on MCP endpoints must return 401
    const mcpWithCsrfRes = await rawRequest(server.port, {
      method: 'POST',
      path: '/api/v1/mcp/brief',
      headers: {
        Host: `127.0.0.1:${server.port}`,
        Authorization: `Bearer ${csrfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        binding: makeBinding('actor-a', 'codex', 'demo-a'),
        target: { space: 'project', project_id: 'demo-a' },
      }),
    })
    assert.equal(mcpWithCsrfRes.status, 401, 'webCsrfToken must never authorize MCP endpoints')

    // Verify ZERO state mutation after all attacks
    const afterBytes = await readFile(partFile, 'utf8')
    assert.equal(afterBytes, beforeBytes)
  })
})

test('4. Two-window concurrent review: defer, approve -> brief updates, stale Tab B 409, candidate/target rev conflicts, and withdrawal', async () => {
  await withServer(async ({ server, dataDir, workDir, reviewPost, mcpPost, getState }) => {
    const projectKey = await seedDemoProject(server, workDir, 'demo-a')
    const partFile = getPartitionFilePath(dataDir, projectKey)

    // Submit proposal P1 replacing D1@1 -> B, plus low-risk observation op-3
    const p1Res = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch default to B, legacy format retired',
        basis: 'Requirement req-17',
        root_source_ids: ['req-17'],
        replaces: { id: 'D1', rev: 1 },
      },
      operation_id: 'op-2',
    })
    assert.equal(p1Res.status, 'pending')

    const obsRes = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'observation',
        stage: 'tested',
        topic: 'import.test',
        conditions: { environment: 'test', build: '42' },
        text: 'B passed on test machine build 42',
        basis: 'Report R-42, test build 42',
        root_source_ids: ['R-42'],
        next_step: 'Verify production status and acceptance evidence',
      },
      operation_id: 'op-3',
    })
    assert.equal(obsRes.status, 'recorded')

    // Tab A and Tab B both snapshot GET /api/review/state
    const tabASnapshot = await getState()
    const tabBSnapshot = await getState()
    assert.equal(tabASnapshot.stats.pending_count, 1)
    assert.equal(tabBSnapshot.stats.pending_count, 1)
    const tabAP1 = tabASnapshot.pending[0]!
    const tabBP1 = tabBSnapshot.pending[0]!
    assert.equal(tabAP1.proposal.id, p1Res.id)
    assert.equal(tabAP1.current_record?.id, 'D1')
    assert.equal(tabAP1.current_record?.rev, 1)

    // Defer keeps proposal pending with ZERO disk mutation
    const beforeDeferBytes = await readFile(partFile, 'utf8')
    const deferRes = await reviewPost('/api/review/decide', {
      partition_key: tabAP1.partition_key,
      proposal_id: tabAP1.proposal.id,
      action: 'defer',
      expected_candidate_rev: tabAP1.proposal.candidate_rev,
      expected_target_rev: tabAP1.current_record?.rev,
      reviewer: 'owner',
    })
    assert.equal(deferRes.status, 200)
    const deferBody = deferRes.json<{ ok: boolean; result: ReviewDecisionResult }>()
    assert.equal(deferBody.ok, true)
    assert.equal(deferBody.result.outcome, 'deferred')
    assert.equal(await readFile(partFile, 'utf8'), beforeDeferBytes)

    // Tab A approves P1 -> 200, brief immediately reflects B
    const approveARes = await reviewPost('/api/review/decide', {
      partition_key: tabAP1.partition_key,
      proposal_id: tabAP1.proposal.id,
      action: 'approve',
      expected_candidate_rev: tabAP1.proposal.candidate_rev,
      expected_target_rev: tabAP1.current_record?.rev,
      reviewer: 'owner',
      note: 'Approved B after reviewing req-17',
    })
    assert.equal(approveARes.status, 200)
    const approveABody = approveARes.json<{
      ok: boolean
      result: ReviewDecisionResult
      brief_preview?: BriefResult
    }>()
    assert.equal(approveABody.ok, true)
    assert.equal(approveABody.result.outcome, 'approved')
    assert.equal(approveABody.result.record_id, 'D1')
    assert.equal(approveABody.result.record_rev, 2)
    assert.ok(approveABody.brief_preview)
    assert.ok(approveABody.brief_preview.text.includes('Switch default to B'))

    const liveBrief = await mcpPost<BriefResult>('/api/v1/mcp/brief', {
      binding: makeBinding('actor-c', 'dsh', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
    })
    assert.ok(liveBrief.text.includes('Switch default to B'))
    assert.equal(liveBrief.text.includes('Choose A'), false)

    // Snapshot bytes after Tab A approval
    const afterApproveABytes = await readFile(partFile, 'utf8')

    // Tab B submits stale approve using its old snapshot -> 409 conflict, zero state change
    const staleBApprove = await reviewPost('/api/review/decide', {
      partition_key: tabBP1.partition_key,
      proposal_id: tabBP1.proposal.id,
      action: 'approve',
      expected_candidate_rev: tabBP1.proposal.candidate_rev,
      expected_target_rev: tabBP1.current_record?.rev,
      reviewer: 'owner-tab-b',
    })
    assert.equal(staleBApprove.status, 409)
    const staleBBody = staleBApprove.json<{ ok: boolean; result: ReviewDecisionResult }>()
    assert.equal(staleBBody.ok, false)
    assert.equal(staleBBody.result.conflict_code, 'proposal_already_resolved')
    assert.equal(await readFile(partFile, 'utf8'), afterApproveABytes)

    // Duplicate reject submit on already-approved P1 -> 409, zero state change
    const dupReject = await reviewPost('/api/review/decide', {
      partition_key: tabBP1.partition_key,
      proposal_id: tabBP1.proposal.id,
      action: 'reject',
      expected_candidate_rev: tabBP1.proposal.candidate_rev,
      reviewer: 'owner-tab-b',
    })
    assert.equal(dupReject.status, 409)
    assert.equal(await readFile(partFile, 'utf8'), afterApproveABytes)

    // Verify History records approval metadata cleanly
    const midState = await getState()
    assert.equal(midState.stats.pending_count, 0)
    assert.equal(midState.stats.history_count, 1)
    assert.equal(midState.history[0]?.proposal.status, 'approved')
    assert.equal(midState.history[0]?.proposal.reviewer, 'owner')
    assert.equal(midState.history[0]?.proposal.review_note, 'Approved B after reviewing req-17')
    assert.equal(midState.history[0]?.proposal.resulting_record_id, 'D1')
    assert.equal(midState.history[0]?.proposal.resulting_rev, 2)

    // Test stale_candidate_rev and stale_target_rev with two competing revisions to D1@2
    const p2Res = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch default to C1',
        basis: 'Requirement req-21',
        root_source_ids: ['req-21'],
        replaces: { id: 'D1', rev: 2 },
      },
      operation_id: 'op-comp-c1',
    })
    assert.equal(p2Res.status, 'pending')

    const p3Res = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch default to C2',
        basis: 'Requirement req-22',
        root_source_ids: ['req-22'],
        replaces: { id: 'D1', rev: 2 },
      },
      operation_id: 'op-comp-c2',
    })
    assert.equal(p3Res.status, 'pending')

    // Corroborate P2 with a second root_source_id -> increments P2.candidate_rev from 1 to 2
    const dupCorroborate = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-c', 'dsh', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        text: 'Switch default to C1',
        basis: 'Corroborating note req-21b',
        root_source_ids: ['req-21b'],
        replaces: { id: 'D1', rev: 2 },
      },
      operation_id: 'op-comp-c1-corroborate',
    })
    assert.equal(dupCorroborate.status, 'duplicate')
    assert.equal(dupCorroborate.candidate_rev, 2)

    // Submitting P2 with stale candidate_rev: 1 fails 409 stale_candidate_rev
    const staleCandRes = await reviewPost('/api/review/decide', {
      partition_key: projectKey,
      proposal_id: p2Res.id!,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 2,
      reviewer: 'owner',
    })
    assert.equal(staleCandRes.status, 409)
    assert.equal(
      staleCandRes.json<{ result: ReviewDecisionResult }>().result.conflict_code,
      'stale_candidate_rev',
    )

    // Approve P2 with current candidate_rev: 2 and expected_target_rev: 2 -> D1@3
    const approveP2Res = await reviewPost('/api/review/decide', {
      partition_key: projectKey,
      proposal_id: p2Res.id!,
      action: 'approve',
      expected_candidate_rev: 2,
      expected_target_rev: 2,
      reviewer: 'owner',
    })
    assert.equal(approveP2Res.status, 200)
    assert.equal(approveP2Res.json<{ result: ReviewDecisionResult }>().result.record_rev, 3)

    // Now approving P3 (which targeted D1@2) fails with 409 stale_target_rev
    const bytesAtD1Rev3 = await readFile(partFile, 'utf8')
    const staleTargetRes = await reviewPost('/api/review/decide', {
      partition_key: projectKey,
      proposal_id: p3Res.id!,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 2,
      reviewer: 'owner',
    })
    assert.equal(staleTargetRes.status, 409)
    assert.equal(
      staleTargetRes.json<{ result: ReviewDecisionResult }>().result.conflict_code,
      'stale_target_rev',
    )
    assert.equal(await readFile(partFile, 'utf8'), bytesAtD1Rev3)

    // Propose withdrawal of D1@3 and approve it -> brief becomes empty (never resurrects A or B!)
    const withdrawProp = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'import.default',
        action: 'withdraw',
        text: 'Withdraw default import decision pending new benchmark',
        basis: 'Review note W-1',
        root_source_ids: ['W-1'],
        replaces: { id: 'D1', rev: 3 },
      },
      operation_id: 'op-withdraw-d1',
    })
    assert.equal(withdrawProp.status, 'pending')

    const approveWithdraw = await reviewPost('/api/review/decide', {
      partition_key: projectKey,
      proposal_id: withdrawProp.id!,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 3,
      reviewer: 'owner',
    })
    assert.equal(approveWithdraw.status, 200)
    const briefAfterWithdraw = await mcpPost<BriefResult>('/api/v1/mcp/brief', {
      binding: makeBinding('actor-c', 'dsh', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
    })
    assert.deepEqual(briefAfterWithdraw.lines, [])
    assert.equal(briefAfterWithdraw.text, '')
  })
})

test('5. Mutually exclusive batch approve rejected with 409 & zero mutation; non-conflicting batch reports per-item outcomes', async () => {
  await withServer(async ({ server, dataDir, workDir, reviewPost, mcpPost, getState }) => {
    const projectKey = await seedDemoProject(server, workDir, 'demo-a')
    const partFile = getPartitionFilePath(dataDir, projectKey)

    // Create two mutually exclusive proposals on topic 'cache.backend' + one unrelated proposal on 'lint.rule'
    const pA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'cache.backend',
        text: 'Use local file cache backend',
        basis: 'Design doc C-1',
        root_source_ids: ['C-1'],
      },
      operation_id: 'op-batch-a',
    })
    const pB = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'cache.backend',
        text: 'Use in-memory LRU cache backend',
        basis: 'Design doc C-2',
        root_source_ids: ['C-2'],
      },
      operation_id: 'op-batch-b',
    })
    const pC = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-c', 'dsh', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'lint.rule',
        text: 'Require explicit return types on exported functions',
        basis: 'Team convention L-1',
        root_source_ids: ['L-1'],
      },
      operation_id: 'op-batch-c',
    })

    assert.equal(pA.status, 'pending')
    assert.equal(pB.status, 'pending')
    assert.equal(pC.status, 'pending')

    // Verify GET /api/review/state detects conflict_group_key and mutually_exclusive_ids
    const snap = await getState()
    const itemA = snap.pending.find((i) => i.proposal.id === pA.id)!
    const itemB = snap.pending.find((i) => i.proposal.id === pB.id)!
    const itemC = snap.pending.find((i) => i.proposal.id === pC.id)!
    assert.ok(itemA.conflict_group_key)
    assert.equal(itemA.conflict_group_key, itemB.conflict_group_key)
    assert.deepEqual(itemA.mutually_exclusive_ids, [pB.id])
    assert.deepEqual(itemB.mutually_exclusive_ids, [pA.id])
    assert.deepEqual(itemC.mutually_exclusive_ids, [])

    // Verify real web/review.js renders pA & pB inside a side-by-side .conflict-group/.conflict-grid,
    // keeps all checkboxes unchecked by default, and disables pB's checkbox once pA is selected.
    const jsRes = await rawRequest(server.port, {
      method: 'GET',
      path: '/review.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(jsRes.status, 200)
    const ui = await runReviewUiInMockDom({
      jsSource: jsRes.text,
      host: `127.0.0.1:${server.port}`,
      search: '',
      csrfToken: server.getCsrfTokenForTest(),
      state: snap,
    })
    const pendingList = ui.getById('pending-list')
    const conflictGrid = pendingList.querySelector('.conflict-grid')
    assert.ok(conflictGrid, 'Mutually exclusive proposals must render inside .conflict-grid side-by-side')
    const conflictCards = conflictGrid.findAll((n) => n.classList.contains('proposal-card'))
    assert.equal(conflictCards.length, 2)

    const findCardCheckbox = (proposalId: string): MockDomElement => {
      const card = pendingList.findAll(
        (n) => n.classList.contains('proposal-card') && n.dataset['proposalId'] === proposalId,
      )[0]
      assert.ok(card, `Card for ${proposalId} must exist`)
      const cb = card.findAll((n) => n.tagName === 'INPUT' && n.type === 'checkbox')[0]
      assert.ok(cb, `Checkbox for ${proposalId} must exist`)
      return cb
    }

    const cbA = findCardCheckbox(pA.id!)
    const cbB = findCardCheckbox(pB.id!)
    const cbC = findCardCheckbox(pC.id!)
    assert.equal(cbA.checked, false)
    assert.equal(cbB.checked, false)
    assert.equal(cbC.checked, false)
    assert.equal(ui.getById('batch-approve-btn').disabled, true)

    // Select pA -> pB's checkbox must immediately become disabled while unrelated pC stays selectable
    cbA.checked = true
    cbA.dispatchEvent('change')
    const cbBAfter = findCardCheckbox(pB.id!)
    const cbCAfter = findCardCheckbox(pC.id!)
    assert.equal(cbBAfter.disabled, true, 'Conflicting peer checkbox must be disabled when pA is checked')
    assert.equal(cbCAfter.disabled, false, 'Unrelated proposal checkbox must remain selectable')
    assert.equal(ui.getById('batch-approve-btn').disabled, false)

    // Attempt batch-approving both mutually exclusive pA and pB (+ unrelated pC) -> 409, ZERO mutation
    const beforeBytes = await readFile(partFile, 'utf8')
    const conflictBatchRes = await reviewPost('/api/review/batch', {
      items: [
        {
          partition_key: projectKey,
          proposal_id: pA.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: projectKey,
          proposal_id: pB.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: projectKey,
          proposal_id: pC.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
      ],
    })
    assert.equal(conflictBatchRes.status, 409)
    const conflictBody = conflictBatchRes.json<{
      ok: boolean
      conflict_code?: string
      results: ReviewDecisionResult[]
    }>()
    assert.equal(conflictBody.ok, false)
    assert.equal(conflictBody.conflict_code, 'mutually_exclusive_batch')
    assert.equal(conflictBody.results.length, 3)
    assert.equal(conflictBody.results[0]?.conflict_code, 'mutually_exclusive_batch')
    assert.equal(conflictBody.results[1]?.conflict_code, 'mutually_exclusive_batch')
    assert.equal(conflictBody.results[2]?.outcome, 'deferred')
    assert.equal(await readFile(partFile, 'utf8'), beforeBytes, 'Mutually exclusive batch must leave disk untouched')

    // Non-conflicting batch: approve winner pA, reject competing loser pB, approve unrelated pC -> 200
    const goodBatchRes = await reviewPost('/api/review/batch', {
      items: [
        {
          partition_key: projectKey,
          proposal_id: pA.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
          note: 'Picked local file cache',
        },
        {
          partition_key: projectKey,
          proposal_id: pB.id!,
          action: 'reject',
          expected_candidate_rev: 1,
          reviewer: 'owner',
          note: 'Rejected in favor of file cache',
        },
        {
          partition_key: projectKey,
          proposal_id: pC.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
      ],
    })
    assert.equal(goodBatchRes.status, 200)
    const goodBody = goodBatchRes.json<{ ok: boolean; results: ReviewDecisionResult[] }>()
    assert.equal(goodBody.ok, true)
    assert.deepEqual(
      goodBody.results.map((r) => r.outcome),
      ['approved', 'rejected', 'approved'],
    )

    // Mixed success + stale conflict batch on two new unrelated items
    const pD = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'logging.format',
        text: 'Use structured JSON logs',
        basis: 'Spec LOG-1',
        root_source_ids: ['LOG-1'],
      },
      operation_id: 'op-batch-d',
    })
    const pE = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'metrics.prefix',
        text: 'Use app_ prefix for metrics',
        basis: 'Spec MET-1',
        root_source_ids: ['MET-1'],
      },
      operation_id: 'op-batch-e',
    })

    const partialRes = await reviewPost('/api/review/batch', {
      items: [
        {
          partition_key: projectKey,
          proposal_id: pD.id!,
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        },
        {
          partition_key: projectKey,
          proposal_id: pE.id!,
          action: 'approve',
          expected_candidate_rev: 99,
          expected_target_rev: null,
          reviewer: 'owner',
        },
      ],
    })
    assert.equal(partialRes.status, 409)
    const partialBody = partialRes.json<{ ok: boolean; results: ReviewDecisionResult[] }>()
    assert.equal(partialBody.ok, false)
    assert.equal(partialBody.results[0]?.ok, true)
    assert.equal(partialBody.results[0]?.outcome, 'approved')
    assert.equal(partialBody.results[1]?.ok, false)
    assert.equal(partialBody.results[1]?.outcome, 'conflict')
    assert.equal(partialBody.results[1]?.conflict_code, 'stale_candidate_rev')
  })
})

test('6. Export (project-only default, explicit global/personal opt-in, zero secrets/machine paths) & empty-dir restore', async () => {
  const restoreEmptyDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-restore-empty-'))
  const restoreNonEmptyDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-restore-nonempty-'))
  const restoreRejectDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-restore-reject-'))
  let restoredServer: CoreHttpServerHandle | undefined

  try {
    await withServer(async ({ server, workDir, csrfToken, reviewPost, mcpPost }) => {
      // Register demo-a and demo-b with distinct synthetic machine paths
      const demoAPath = path.join(workDir, 'machine-local-alpha', 'demo-a')
      const demoBPath = path.join(workDir, 'machine-local-beta', 'demo-b')
      await seedDemoProject(server, workDir, 'demo-a')
      await server.store.updateProjectAliases('demo-a', [demoAPath], '2026-12-23T10:02:00.000Z')
      await server.store.registerProject({
        project_id: 'demo-b',
        display_name: 'Synthetic demo-b',
        paths: [demoBPath],
        now: '2026-12-23T10:02:00.000Z',
      })

      // Add global preference (approved), demo-a pending + rejected + observation, demo-b record, personal actor-a & actor-b
      const globalProp = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-a', 'codex'),
        target: { space: 'global' },
        change: {
          kind: 'preference',
          stage: 'general',
          topic: 'handoff.style',
          text: 'Always separate tested facts from production status',
          basis: 'Global convention G-1',
          root_source_ids: ['G-1'],
        },
        operation_id: 'op-exp-global',
      })
      assert.equal(globalProp.status, 'pending')
      const approveGlobal = await reviewPost('/api/review/decide', {
        partition_key: { space: 'global' },
        proposal_id: globalProp.id!,
        action: 'approve',
        expected_candidate_rev: 1,
        expected_target_rev: null,
        reviewer: 'owner',
      })
      assert.equal(approveGlobal.status, 200)

      const pendingDemoA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-a', 'codex', 'demo-a'),
        target: { space: 'project', project_id: 'demo-a' },
        change: {
          kind: 'decision',
          stage: 'planned',
          topic: 'import.default',
          text: 'Pending switch to B',
          basis: 'Requirement req-17',
          root_source_ids: ['req-17'],
          replaces: { id: 'D1', rev: 1 },
        },
        operation_id: 'op-exp-pa',
      })
      assert.equal(pendingDemoA.status, 'pending')

      const rejectedDemoA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-b', 'agy', 'demo-a'),
        target: { space: 'project', project_id: 'demo-a' },
        change: {
          kind: 'preference',
          stage: 'general',
          topic: 'format.tabs',
          text: 'Use hard tabs everywhere',
          basis: 'Suggestion S-9',
          root_source_ids: ['S-9'],
        },
        operation_id: 'op-exp-rej',
      })
      assert.equal(rejectedDemoA.status, 'pending')
      const rejectRes = await reviewPost('/api/review/decide', {
        partition_key: { space: 'project', project_id: 'demo-a' },
        proposal_id: rejectedDemoA.id!,
        action: 'reject',
        expected_candidate_rev: 1,
        reviewer: 'owner',
        note: 'Keep spaces',
      })
      assert.equal(rejectRes.status, 200)

      await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-b', 'agy', 'demo-b'),
        target: { space: 'project', project_id: 'demo-b' },
        change: {
          kind: 'observation',
          stage: 'tested',
          topic: 'demo-b.smoke',
          conditions: { environment: 'test', build: '9' },
          text: 'demo-b isolated observation',
          basis: 'Report B-9',
          root_source_ids: ['B-9'],
        },
        operation_id: 'op-exp-b',
      })

      await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-a', 'codex'),
        target: { space: 'personal' },
        change: {
          kind: 'episode',
          stage: 'general',
          topic: 'personal.note-a',
          text: 'Private note owned by actor-a',
          basis: 'Personal log A-1',
          root_source_ids: ['A-1'],
        },
        operation_id: 'op-exp-pers-a',
      })

      await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
        binding: makeBinding('actor-b', 'agy'),
        target: { space: 'personal' },
        change: {
          kind: 'episode',
          stage: 'general',
          topic: 'personal.note-b',
          text: 'Private note owned by actor-b',
          basis: 'Personal log B-1',
          root_source_ids: ['B-1'],
        },
        operation_id: 'op-exp-pers-b',
      })

      // (a) Default export: selected project demo-a ONLY (no global, no personal, no demo-b, no secrets/paths)
      const exportDefaultRes = await reviewPost('/api/review/export', {
        project_id: 'demo-a',
      })
      assert.equal(exportDefaultRes.status, 200)
      const defaultBundle = exportDefaultRes.json<{ ok: boolean; bundle: ExportBundle }>().bundle
      assert.equal(defaultBundle.schema_version, SCHEMA_VERSION)
      assert.equal(defaultBundle.scopes.global, false)
      assert.deepEqual(defaultBundle.scopes.project_ids, ['demo-a'])
      assert.deepEqual(defaultBundle.scopes.personal_actor_ids, [])
      assert.equal(defaultBundle.partitions.global, undefined)
      assert.ok(defaultBundle.partitions.projects['demo-a'])
      assert.equal(defaultBundle.partitions.projects['demo-b'], undefined)
      assert.deepEqual(Object.keys(defaultBundle.partitions.personal), [])

      const serializedDefault = JSON.stringify(defaultBundle)
      assert.equal(serializedDefault.includes(server.apiToken), false)
      assert.equal(serializedDefault.includes(csrfToken), false)
      assert.equal(serializedDefault.includes(demoAPath), false)
      assert.equal(serializedDefault.includes('machine-local-alpha'), false)
      assert.equal(serializedDefault.includes('Private note owned by actor-a'), false)
      assert.equal(serializedDefault.includes('Private note owned by actor-b'), false)
      assert.equal(serializedDefault.includes('demo-b isolated observation'), false)

      // (b) Opt-in export: demo-a + global + actor-a personal (still excludes demo-b and actor-b!)
      const exportOptInRes = await reviewPost('/api/review/export', {
        project_id: 'demo-a',
        include_global: true,
        include_personal_actor_id: 'actor-a',
      })
      assert.equal(exportOptInRes.status, 200)
      const optInBundle = exportOptInRes.json<{ ok: boolean; bundle: ExportBundle }>().bundle
      assert.equal(optInBundle.scopes.global, true)
      assert.deepEqual(optInBundle.scopes.project_ids, ['demo-a'])
      assert.deepEqual(optInBundle.scopes.personal_actor_ids, ['actor-a'])
      assert.ok(optInBundle.partitions.global)
      assert.ok(optInBundle.partitions.personal['actor-a'])
      assert.equal(optInBundle.partitions.personal['actor-b'], undefined)
      assert.equal(optInBundle.partitions.projects['demo-b'], undefined)

      // (c) Restore into a fresh empty temp dir succeeds (requires_rebinding: true when no bindings passed)
      const restoreOkRes = await reviewPost('/api/review/restore', {
        target_data_dir: restoreEmptyDir,
        bundle: optInBundle,
      })
      assert.equal(restoreOkRes.status, 200, `Restore failed: ${restoreOkRes.text}`)
      const restoreOkBody = restoreOkRes.json<{ ok: boolean; result: RestoreResult }>()
      assert.equal(restoreOkBody.ok, true)
      assert.equal(restoreOkBody.result.ok, true)
      assert.equal(restoreOkBody.result.requires_rebinding, true)
      assert.deepEqual(restoreOkBody.result.project_ids, ['demo-a'])

      // Start an independent CoreHttpServer on the restored directory and verify parity & rebinding
      restoredServer = await createCoreHttpServer({ dataDir: restoreEmptyDir })
      const restoredBriefBeforeBind = await rawRequest(restoredServer.port, {
        method: 'POST',
        path: '/api/v1/mcp/brief',
        headers: {
          Host: `127.0.0.1:${restoredServer.port}`,
          Authorization: `Bearer ${restoredServer.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          binding: makeBinding('actor-c', 'dsh', 'demo-a'),
          target: { space: 'project', project_id: 'demo-a' },
        }),
      })
      assert.equal(restoredBriefBeforeBind.status, 200)
      assert.equal(
        restoredBriefBeforeBind.json<{ error?: string }>().error,
        'unbound',
        'Restored project must require explicit path/project rebinding before reads succeed',
      )

      // Rebind demo-a on the restored server via POST /api/review/projects
      const restoredCsrf = restoredServer.getCsrfTokenForTest()
      const rebindRes = await rawRequest(restoredServer.port, {
        method: 'POST',
        path: '/api/review/projects',
        headers: {
          Host: `127.0.0.1:${restoredServer.port}`,
          Origin: `http://127.0.0.1:${restoredServer.port}`,
          'X-Lethemnesis-Token': restoredCsrf,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          project_id: 'demo-a',
          display_name: 'Rebound Demo A',
          paths: [path.join(workDir, 'new-worktree', 'demo-a')],
        }),
      })
      assert.equal(rebindRes.status, 200)

      // Verify restored brief, pending proposal, and rejected history match original
      const restoredBriefAfterBind = await rawRequest(restoredServer.port, {
        method: 'POST',
        path: '/api/v1/mcp/brief',
        headers: {
          Host: `127.0.0.1:${restoredServer.port}`,
          Authorization: `Bearer ${restoredServer.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          binding: makeBinding('actor-c', 'dsh', 'demo-a'),
          target: { space: 'project', project_id: 'demo-a' },
        }),
      })
      assert.equal(restoredBriefAfterBind.status, 200)
      const briefText = restoredBriefAfterBind.json<BriefResult>().text
      assert.ok(briefText.includes('Choose A'))
      assert.ok(briefText.includes('Always separate tested facts'))

      const restoredStateRes = await rawRequest(restoredServer.port, {
        method: 'GET',
        path: '/api/review/state',
        headers: { Host: `127.0.0.1:${restoredServer.port}` },
      })
      assert.equal(restoredStateRes.status, 200)
      const restoredState = restoredStateRes.json<ReviewStateSnapshot>()
      assert.equal(restoredState.stats.pending_count, 1)
      assert.equal(restoredState.pending[0]?.proposal.id, pendingDemoA.id)
      assert.ok(
        restoredState.history.some(
          (h) => h.proposal.id === rejectedDemoA.id && h.proposal.status === 'rejected',
        ),
      )

      // (d) Reject non-empty target directory without overwriting existing contents
      const existingFile = path.join(restoreNonEmptyDir, 'existing.txt')
      await writeFile(existingFile, 'do-not-overwrite', 'utf8')
      const nonEmptyRes = await reviewPost('/api/review/restore', {
        target_data_dir: restoreNonEmptyDir,
        bundle: defaultBundle,
      })
      assert.equal(nonEmptyRes.status, 409)
      assert.equal(nonEmptyRes.json<{ ok: boolean }>().ok, false)
      assert.equal(await readFile(existingFile, 'utf8'), 'do-not-overwrite')

      // (e) Reject unknown schema_version and invalid bundle structure while keeping target dir empty
      const badVersionRes = await reviewPost('/api/review/restore', {
        target_data_dir: restoreRejectDir,
        bundle: { ...defaultBundle, schema_version: '9.9' },
      })
      assert.equal(badVersionRes.status, 400)
      assert.equal(badVersionRes.json<{ ok: boolean }>().ok, false)
      assert.deepEqual(await readdir(restoreRejectDir), [])

      const badBundleRes = await reviewPost('/api/review/restore', {
        target_data_dir: restoreRejectDir,
        bundle: { schema_version: '0.1', broken: true },
      })
      assert.equal(badBundleRes.status, 400)
      assert.equal(badBundleRes.json<{ ok: boolean }>().ok, false)
      assert.deepEqual(await readdir(restoreRejectDir), [])

      const badJsonRes = await reviewPost('/api/review/restore', '{not valid json')
      assert.equal(badJsonRes.status, 400)

      // (f) Reject unsafe repository path and protected real data dir (D:\LethemnesisData)
      const inRepoRes = await reviewPost('/api/review/restore', {
        target_data_dir: path.join(getRepoRoot(), '.forbidden-restore-dir'),
        bundle: defaultBundle,
      })
      assert.equal(inRepoRes.status, 400)
      assert.equal(existsSync(path.join(getRepoRoot(), '.forbidden-restore-dir')), false)

      const realDataRes = await reviewPost('/api/review/restore', {
        target_data_dir: FORBIDDEN_REAL_DATA_DIR_DEFAULT,
        bundle: defaultBundle,
      })
      assert.equal(realDataRes.status, 400)
      assert.equal(existsSync(FORBIDDEN_REAL_DATA_DIR_DEFAULT), false)
    })
  } finally {
    if (restoredServer) {
      await restoredServer.close()
    }
    await rm(restoreEmptyDir, { recursive: true, force: true })
    await rm(restoreNonEmptyDir, { recursive: true, force: true })
    await rm(restoreRejectDir, { recursive: true, force: true })
  }
})

async function registerTwoDemoProjects(
  server: CoreHttpServerHandle,
  workDir: string,
): Promise<{ readonly keyA: PartitionKey; readonly keyB: PartitionKey }> {
  await server.store.registerProject({
    project_id: 'demo-a',
    display_name: 'Synthetic Demo A',
    paths: [path.join(workDir, 'demo-a')],
    now: '2026-12-23T10:00:00.000Z',
  })
  await server.store.registerProject({
    project_id: 'demo-b',
    display_name: 'Synthetic Demo B',
    paths: [path.join(workDir, 'demo-b')],
    now: '2026-12-23T10:00:00.000Z',
  })
  return {
    keyA: { space: 'project', project_id: 'demo-a' },
    keyB: { space: 'project', project_id: 'demo-b' },
  }
}

async function fetchReviewJs(port: number): Promise<string> {
  const jsRes = await rawRequest(port, {
    method: 'GET',
    path: '/review.js',
    headers: { Host: `127.0.0.1:${port}` },
  })
  assert.equal(jsRes.status, 200)
  return jsRes.text
}

function findCardCheckboxByItemKey(pendingList: MockDomElement, itemKey: string): MockDomElement {
  const card = pendingList.findAll(
    (n) => n.classList.contains('proposal-card') && n.dataset['itemKey'] === itemKey,
  )[0]
  assert.ok(card, `Card for ${itemKey} must exist in pending-list`)
  const cb = card.findAll((n) => n.tagName === 'INPUT' && n.type === 'checkbox')[0]
  assert.ok(cb, `Checkbox for ${itemKey} must exist`)
  return cb
}

test('7. Wave 2.1 Blocker #2: hidden items (project filter & search filter) are pruned and never mutated by batch operations', async () => {
  await withServer(async ({ server, workDir, csrfToken, mcpPost, getState }) => {
    await registerTwoDemoProjects(server, workDir)

    const pA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'alpha.policy',
        text: 'Alpha unique decision text',
        basis: 'Spec ALPHA-1',
        root_source_ids: ['ALPHA-1'],
      },
      operation_id: 'op-w21-hide-a',
    })
    const pB = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-b'),
      target: { space: 'project', project_id: 'demo-b' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'beta.policy',
        text: 'Beta unique decision text',
        basis: 'Spec BETA-1',
        root_source_ids: ['BETA-1'],
      },
      operation_id: 'op-w21-hide-b',
    })
    assert.equal(pA.status, 'pending')
    assert.equal(pB.status, 'pending')
    assert.equal(pA.id, 'P1')
    assert.equal(pB.id, 'P1')

    const jsSource = await fetchReviewJs(server.port)
    const ui = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: '',
      csrfToken,
      port: server.port,
    })

    const pendingList = ui.getById('pending-list')
    const scopeFilter = ui.getById('pending-scope-filter')
    const searchInput = ui.getById('pending-search-input')
    const batchLabel = ui.getById('batch-selected-label')
    const batchApproveBtn = ui.getById('batch-approve-btn')
    const batchRejectBtn = ui.getById('batch-reject-btn')
    const batchClearBtn = ui.getById('batch-clear-btn')
    const batchWarning = ui.getById('batch-warning')

    // (1) Project/scope filter hides demo-a after selecting demo-a P1
    const cbA = findCardCheckboxByItemKey(pendingList, 'project:demo-a::P1')
    cbA.checked = true
    cbA.dispatchEvent('change')
    assert.ok(
      batchLabel.textContent.includes('已选 1 项') && batchLabel.textContent.includes('project:demo-a'),
      `Selection summary must show count and scope before submit, got: ${batchLabel.textContent}`,
    )
    assert.equal(batchApproveBtn.disabled, false)
    assert.equal(batchRejectBtn.disabled, false)

    // Switch project filter to demo-b -> demo-a is hidden and pruned
    scopeFilter.value = 'project:demo-b'
    scopeFilter.dispatchEvent('change')
    const visibleCardsAfterProjectFilter = pendingList.querySelectorAll('.proposal-card')
    assert.equal(visibleCardsAfterProjectFilter.length, 1)
    assert.equal(visibleCardsAfterProjectFilter[0]?.dataset['itemKey'], 'project:demo-b::P1')
    assert.equal(findCardCheckboxByItemKey(pendingList, 'project:demo-b::P1').checked, false)
    assert.ok(batchLabel.textContent.includes('已选 0 项'))
    assert.equal(batchApproveBtn.disabled, true)
    assert.equal(batchRejectBtn.disabled, true)
    assert.equal(batchClearBtn.disabled, true)

    // Attempting batch reject (even via direct click dispatch) must abort and send ZERO POSTs
    batchRejectBtn.dispatchEvent('click')
    await ui.flush()
    assert.equal(ui.getFetchMutatingCalls(), 0, 'Batch reject with 0 visible selections must NOT send POST')
    assert.equal(batchWarning.hidden, false)

    const stateAfterProjectFilter = await getState()
    assert.equal(stateAfterProjectFilter.stats.pending_count, 2)
    assert.equal(stateAfterProjectFilter.stats.history_count, 0)
    assert.ok(
      stateAfterProjectFilter.pending.some(
        (i) => i.partition_key.space === 'project' && i.partition_key.project_id === 'demo-a' && i.proposal.id === 'P1',
      ),
      'Hidden demo-a P1 must remain pending after switching project filter',
    )

    // (2) Search filter hides demo-a after selecting demo-a P1
    scopeFilter.value = 'all'
    scopeFilter.dispatchEvent('change')
    const cbA2 = findCardCheckboxByItemKey(pendingList, 'project:demo-a::P1')
    assert.equal(cbA2.checked, false, 'Pruned selection must stay unchecked when switching filter back to all')
    cbA2.checked = true
    cbA2.dispatchEvent('change')
    assert.ok(
      batchLabel.textContent.includes('已选 1 项') && batchLabel.textContent.includes('project:demo-a'),
    )
    assert.equal(batchRejectBtn.disabled, false)

    searchInput.value = 'beta.policy'
    searchInput.dispatchEvent('input')
    const visibleCardsAfterSearch = pendingList.querySelectorAll('.proposal-card')
    assert.equal(visibleCardsAfterSearch.length, 1)
    assert.equal(visibleCardsAfterSearch[0]?.dataset['itemKey'], 'project:demo-b::P1')
    assert.equal(findCardCheckboxByItemKey(pendingList, 'project:demo-b::P1').checked, false)
    assert.ok(batchLabel.textContent.includes('已选 0 项'))
    assert.equal(batchApproveBtn.disabled, true)
    assert.equal(batchRejectBtn.disabled, true)

    // Attempting batch reject with 0 visible selections after search filter must NOT mutate demo-a
    batchRejectBtn.dispatchEvent('click')
    await ui.flush()
    assert.equal(ui.getFetchMutatingCalls(), 0)
    assert.equal(batchWarning.hidden, false)

    const stateAfterSearchFilter = await getState()
    assert.equal(stateAfterSearchFilter.stats.pending_count, 2)
    assert.equal(stateAfterSearchFilter.stats.history_count, 0)
    assert.equal(ui.getUnsafeSinkCalled(), false)
  })
})

test('8. Wave 2.1 Blocker #3: partition-aware scoped review URLs highlight strictly 1 partition and transition to history without cross-project fallback', async () => {
  await withServer(async ({ server, workDir, csrfToken, reviewPost, mcpPost }) => {
    const { keyA } = await registerTwoDemoProjects(server, workDir)

    const pA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'scope.alpha',
        text: 'Adopt protocol Alpha',
        basis: 'Doc A-1',
        root_source_ids: ['A-1'],
      },
      operation_id: 'op-w21-link-a',
    })
    const pB = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-b'),
      target: { space: 'project', project_id: 'demo-b' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'scope.beta',
        text: 'Adopt protocol Beta',
        basis: 'Doc B-1',
        root_source_ids: ['B-1'],
      },
      operation_id: 'op-w21-link-b',
    })
    const pGlobal = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex'),
      target: { space: 'global' },
      change: {
        kind: 'preference',
        stage: 'general',
        topic: 'scope.global',
        text: 'Prefer terse structured summaries',
        basis: 'Global G-1',
        root_source_ids: ['G-1'],
      },
      operation_id: 'op-w21-link-global',
    })

    assert.equal(pA.id, 'P1')
    assert.equal(pB.id, 'P1')
    assert.equal(pGlobal.id, 'P1')
    assert.ok(pA.review_url && pB.review_url && pGlobal.review_url)
    assert.notEqual(pA.review_url, pB.review_url)
    assert.notEqual(pA.review_url, pGlobal.review_url)

    const urlA = new URL(pA.review_url)
    assert.equal(urlA.searchParams.get('space'), 'project')
    assert.equal(urlA.searchParams.get('project_id'), 'demo-a')
    assert.equal(urlA.searchParams.get('proposal'), 'P1')

    const urlGlobal = new URL(pGlobal.review_url)
    assert.equal(urlGlobal.searchParams.get('space'), 'global')
    assert.equal(urlGlobal.searchParams.get('proposal'), 'P1')

    const jsSource = await fetchReviewJs(server.port)

    // (1) Open demo-a's scoped URL while both demo-a & demo-b & global have pending P1
    const uiA = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: urlA.search,
      csrfToken,
      port: server.port,
    })
    assert.equal(uiA.getFetchMutatingCalls(), 0)
    const pendingHighlightsA = uiA.getById('pending-list').querySelectorAll('.is-highlighted')
    const historyHighlightsA = uiA.getById('history-list').querySelectorAll('.is-highlighted')
    assert.equal(pendingHighlightsA.length, 1, 'Scoped demo-a URL must highlight strictly 1 pending card')
    assert.equal(historyHighlightsA.length, 0)
    assert.equal(pendingHighlightsA[0]?.dataset['partitionKey'], 'project:demo-a')
    assert.equal(pendingHighlightsA[0]?.dataset['proposalId'], 'P1')
    const badgeMatchesA = uiA
      .getById('pending-list')
      .findAll((n) => n.classList.contains('badge-highlight') && n.textContent === '当前链接定位')
    assert.equal(badgeMatchesA.length, 1)

    // (2) Open global scoped URL -> strictly 1 highlight on global P1 only
    const uiGlobal = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: urlGlobal.search,
      csrfToken,
      port: server.port,
    })
    const globalHighlights = uiGlobal.getById('pending-list').querySelectorAll('.is-highlighted')
    assert.equal(globalHighlights.length, 1)
    assert.equal(globalHighlights[0]?.dataset['partitionKey'], 'global')

    // (3) Approve demo-a P1; demo-b P1 stays pending. Reopen demo-a's scoped URL:
    //     must auto-switch to history tab and highlight ONLY demo-a P1 (NEVER demo-b pending P1!).
    const approveA = await reviewPost('/api/review/decide', {
      partition_key: keyA,
      proposal_id: 'P1',
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reviewer: 'owner',
    })
    assert.equal(approveA.status, 200)

    const uiAAfter = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: urlA.search,
      csrfToken,
      port: server.port,
    })
    assert.equal(uiAAfter.getFetchMutatingCalls(), 0)
    assert.equal(uiAAfter.getById('panel-history').hidden, false, 'Resolved scoped URL must switch to history tab')
    assert.equal(uiAAfter.getById('panel-pending').hidden, true)
    assert.equal(uiAAfter.getById('tab-btn-history').classList.contains('is-active'), true)
    assert.equal(
      uiAAfter.getById('pending-list').querySelectorAll('.is-highlighted').length,
      0,
      'Must NEVER fall back to highlighting demo-b pending P1',
    )
    const historyHighlightsAfter = uiAAfter.getById('history-list').querySelectorAll('.is-highlighted')
    assert.equal(historyHighlightsAfter.length, 1)
    assert.equal(historyHighlightsAfter[0]?.dataset['partitionKey'], 'project:demo-a')
    assert.equal(historyHighlightsAfter[0]?.dataset['proposalId'], 'P1')
    assert.equal(
      historyHighlightsAfter[0]?.findAll(
        (n) => n.classList.contains('badge-highlight') && n.textContent === '当前链接定位',
      ).length,
      1,
    )

    // (3b) Reject demo-b P1; global P1 stays pending. Reopen demo-b's scoped URL:
    //      must auto-switch to history tab and highlight ONLY demo-b P1 (rejected), never global pending P1 or demo-a history P1!
    const rejectB = await reviewPost('/api/review/decide', {
      partition_key: { space: 'project', project_id: 'demo-b' },
      proposal_id: 'P1',
      action: 'reject',
      expected_candidate_rev: 1,
      reviewer: 'owner',
      note: 'Rejected in favor of Alpha',
    })
    assert.equal(rejectB.status, 200)

    const urlB = new URL(pB.review_url)
    const uiBAfter = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: urlB.search,
      csrfToken,
      port: server.port,
    })
    assert.equal(uiBAfter.getFetchMutatingCalls(), 0)
    assert.equal(uiBAfter.getById('panel-history').hidden, false)
    assert.equal(uiBAfter.getById('pending-list').querySelectorAll('.is-highlighted').length, 0)
    const historyHighlightsB = uiBAfter.getById('history-list').querySelectorAll('.is-highlighted')
    assert.equal(historyHighlightsB.length, 1)
    assert.equal(historyHighlightsB[0]?.dataset['partitionKey'], 'project:demo-b')
    assert.equal(historyHighlightsB[0]?.dataset['proposalId'], 'P1')

    // (4) Missing proposal in scoped partition shows clear non-mutating invalid banner
    const uiMissing = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: '?space=project&project_id=demo-a&proposal=P99',
      csrfToken,
      port: server.port,
    })
    assert.equal(uiMissing.getFetchMutatingCalls(), 0)
    assert.equal(uiMissing.getById('pending-list').querySelectorAll('.is-highlighted').length, 0)
    assert.equal(uiMissing.getById('history-list').querySelectorAll('.is-highlighted').length, 0)
    const noticeMissing = uiMissing.getById('highlight-notice')
    assert.equal(noticeMissing.hidden, false)
    const noticeText = noticeMissing.findAll(() => true).map((n) => n.textContent).join(' ')
    assert.ok(noticeText.includes('链接定位失效'))
    assert.ok(noticeText.includes('project:demo-a'))
    assert.ok(noticeText.includes('P99'))
    assert.equal(uiA.getUnsafeSinkCalled(), false)
    assert.equal(uiAAfter.getUnsafeSinkCalled(), false)
    assert.equal(uiMissing.getUnsafeSinkCalled(), false)
  })
})

test('9. Wave 2.1 Blocker #3 (Case B): legacy unscoped ?proposal=P1 renders 0 simultaneous highlights and disambiguates cleanly', async () => {
  await withServer(async ({ server, workDir, csrfToken, reviewPost, mcpPost }) => {
    const { keyA } = await registerTwoDemoProjects(server, workDir)

    await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'legacy.alpha',
        text: 'Legacy Alpha decision',
        basis: 'Doc LA-1',
        root_source_ids: ['LA-1'],
      },
      operation_id: 'op-w21-legacy-a',
    })
    await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-b'),
      target: { space: 'project', project_id: 'demo-b' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'legacy.beta',
        text: 'Legacy Beta decision',
        basis: 'Doc LB-1',
        root_source_ids: ['LB-1'],
      },
      operation_id: 'op-w21-legacy-b',
    })

    const jsSource = await fetchReviewJs(server.port)

    // (1) Ambiguous legacy link with 2 pending matches across projects -> 0 simultaneous highlights
    const ui = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: '?proposal=P1',
      csrfToken,
      port: server.port,
    })

    assert.equal(ui.getFetchMutatingCalls(), 0)
    assert.equal(
      ui.getById('pending-list').querySelectorAll('.is-highlighted').length,
      0,
      'Ambiguous legacy link must NOT highlight multiple cards simultaneously',
    )
    assert.equal(ui.getById('history-list').querySelectorAll('.is-highlighted').length, 0)
    assert.equal(ui.getById('pending-list').querySelectorAll('.badge-highlight').length, 0)

    const notice = ui.getById('highlight-notice')
    assert.equal(notice.hidden, false)
    assert.equal(notice.classList.contains('highlight-notice-disambig'), true)

    const disambigRows = notice.querySelectorAll('.disambig-item')
    assert.equal(disambigRows.length, 2)
    const noticeFullText = disambigRows.map((r) => r.findAll(() => true).map((n) => n.textContent).join(' ')).join('\n')
    assert.ok(noticeFullText.includes('project:demo-a') && noticeFullText.includes('legacy.alpha'))
    assert.ok(noticeFullText.includes('project:demo-b') && noticeFullText.includes('legacy.beta'))

    // Click disambiguation button for demo-b -> updates URL via replaceState and focuses ONLY demo-b
    const demoBPickBtn = notice.findAll(
      (n) => n.tagName === 'BUTTON' && n.textContent === '定位此分区' && n.dataset['scopeKey'] === 'project:demo-b',
    )[0]
    assert.ok(demoBPickBtn, 'Disambiguation button for project:demo-b must exist')
    demoBPickBtn.dispatchEvent('click')

    assert.equal(ui.replaceStateCalls.length, 1)
    const replacedUrl = new URL(`http://127.0.0.1:${server.port}${ui.replaceStateCalls[0]}`)
    assert.equal(replacedUrl.searchParams.get('space'), 'project')
    assert.equal(replacedUrl.searchParams.get('project_id'), 'demo-b')
    assert.equal(replacedUrl.searchParams.get('proposal'), 'P1')

    const highlightsAfterPick = ui.getById('pending-list').querySelectorAll('.is-highlighted')
    assert.equal(highlightsAfterPick.length, 1)
    assert.equal(highlightsAfterPick[0]?.dataset['partitionKey'], 'project:demo-b')
    assert.equal(highlightsAfterPick[0]?.dataset['proposalId'], 'P1')
    assert.equal(notice.hidden, true)
    assert.equal(ui.getFetchMutatingCalls(), 0)

    // (2) After approving demo-a P1, legacy ?proposal=P1 still has 2 matches (1 history + 1 pending)
    const approveA = await reviewPost('/api/review/decide', {
      partition_key: keyA,
      proposal_id: 'P1',
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reviewer: 'owner',
    })
    assert.equal(approveA.status, 200)

    const uiMixed = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: '?proposal=P1',
      csrfToken,
      port: server.port,
    })
    assert.equal(uiMixed.getById('pending-list').querySelectorAll('.is-highlighted').length, 0)
    assert.equal(uiMixed.getById('history-list').querySelectorAll('.is-highlighted').length, 0)
    const demoAPickBtn = uiMixed
      .getById('highlight-notice')
      .findAll(
        (n) => n.tagName === 'BUTTON' && n.textContent === '定位此分区' && n.dataset['scopeKey'] === 'project:demo-a',
      )[0]
    assert.ok(demoAPickBtn, 'Disambiguation button for approved project:demo-a must exist')
    demoAPickBtn.dispatchEvent('click')

    assert.equal(uiMixed.getById('panel-history').hidden, false)
    assert.equal(uiMixed.getById('pending-list').querySelectorAll('.is-highlighted').length, 0)
    const histHighlighted = uiMixed.getById('history-list').querySelectorAll('.is-highlighted')
    assert.equal(histHighlighted.length, 1)
    assert.equal(histHighlighted[0]?.dataset['partitionKey'], 'project:demo-a')
    assert.equal(ui.getUnsafeSinkCalled(), false)
    assert.equal(uiMixed.getUnsafeSinkCalled(), false)
  })
})

test('10. Wave 2.1 Important #4: mixed cross-project batch renders per-row scope/topic/proposal/outcome and failed-only retry never resubmits succeeded items', async () => {
  await withServer(async ({ server, workDir, csrfToken, mcpPost, getState }) => {
    await registerTwoDemoProjects(server, workDir)

    const pA = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-a', 'codex', 'demo-a'),
      target: { space: 'project', project_id: 'demo-a' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'alpha.deploy',
        text: 'Enable canary pipeline in demo-a',
        basis: 'Design DA-1',
        root_source_ids: ['DA-1'],
      },
      operation_id: 'op-w21-mix-a',
    })
    const pB = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-b', 'agy', 'demo-b'),
      target: { space: 'project', project_id: 'demo-b' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'beta.cache',
        text: 'Use disk-backed cache in demo-b',
        basis: 'Design DB-1',
        root_source_ids: ['DB-1'],
      },
      operation_id: 'op-w21-mix-b',
    })
    assert.equal(pA.id, 'P1')
    assert.equal(pB.id, 'P1')

    const jsSource = await fetchReviewJs(server.port)
    const ui = await runReviewUiInMockDom({
      jsSource,
      host: `127.0.0.1:${server.port}`,
      search: '',
      csrfToken,
      port: server.port,
    })

    // Corroborate demo-b P1 on server AFTER UI loaded -> bumps demo-b candidate_rev to 2 so UI's rev 1 is stale
    const corroborateB = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: makeBinding('actor-c', 'dsh', 'demo-b'),
      target: { space: 'project', project_id: 'demo-b' },
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'beta.cache',
        text: 'Use disk-backed cache in demo-b',
        basis: 'Second benchmark DB-2',
        root_source_ids: ['DB-2'],
      },
      operation_id: 'op-w21-mix-b-corrob',
    })
    assert.equal(corroborateB.status, 'duplicate')
    assert.equal(corroborateB.candidate_rev, 2)

    // Select both demo-a P1 (rev 1, fresh) and demo-b P1 (rev 1, stale!) in the UI
    const pendingList = ui.getById('pending-list')
    const cbA = findCardCheckboxByItemKey(pendingList, 'project:demo-a::P1')
    cbA.checked = true
    cbA.dispatchEvent('change')
    const cbB = findCardCheckboxByItemKey(pendingList, 'project:demo-b::P1')
    cbB.checked = true
    cbB.dispatchEvent('change')

    const batchLabel = ui.getById('batch-selected-label')
    assert.ok(batchLabel.textContent.includes('已选 2 项'))
    assert.ok(batchLabel.textContent.includes('project:demo-a'))
    assert.ok(batchLabel.textContent.includes('project:demo-b'))

    // Submit mixed batch approve -> demo-a succeeds (approved), demo-b conflicts (stale_candidate_rev)
    ui.getById('batch-approve-btn').dispatchEvent('click')
    await ui.flush()

    const batchPosts = ui.fetchLog.filter((entry) => entry.method === 'POST' && entry.path === '/api/review/batch')
    assert.equal(batchPosts.length, 1)
    assert.equal(batchPosts[0]?.status, 409)

    // Verify API enriched rows with partition_key/space/project_id/topic in exact input order
    const firstResp = batchPosts[0]?.responseBody as {
      ok: boolean
      results: Array<
        ReviewDecisionResult & {
          partition_key?: PartitionKey
          space?: string
          project_id?: string
          topic?: string
        }
      >
    }
    assert.equal(firstResp.ok, false)
    assert.equal(firstResp.results.length, 2)
    assert.equal(firstResp.results[0]?.project_id, 'demo-a')
    assert.equal(firstResp.results[0]?.topic, 'alpha.deploy')
    assert.equal(firstResp.results[0]?.outcome, 'approved')
    assert.equal(firstResp.results[1]?.project_id, 'demo-b')
    assert.equal(firstResp.results[1]?.topic, 'beta.cache')
    assert.equal(firstResp.results[1]?.outcome, 'conflict')
    assert.equal(firstResp.results[1]?.conflict_code, 'stale_candidate_rev')

    // Verify UI rendered each row in exact order with scope, topic, proposal ID, and outcome
    const batchResultsEl = ui.getById('batch-results')
    assert.equal(batchResultsEl.hidden, false)
    const rows = batchResultsEl.querySelectorAll('.batch-result-item')
    assert.equal(rows.length, 2)

    const row0Text = rows[0]!.findAll(() => true).map((n) => n.textContent).join(' ')
    const row1Text = rows[1]!.findAll(() => true).map((n) => n.textContent).join(' ')
    assert.ok(row0Text.includes('project:demo-a'), `Row 0 must show project:demo-a, got: ${row0Text}`)
    assert.ok(row0Text.includes('alpha.deploy'), `Row 0 must show alpha.deploy, got: ${row0Text}`)
    assert.ok(row0Text.includes('P1') && row0Text.includes('通过'), `Row 0 must show P1 + 通过, got: ${row0Text}`)

    assert.ok(row1Text.includes('project:demo-b'), `Row 1 must show project:demo-b, got: ${row1Text}`)
    assert.ok(row1Text.includes('beta.cache'), `Row 1 must show beta.cache, got: ${row1Text}`)
    assert.ok(
      row1Text.includes('P1') && row1Text.includes('冲突') && row1Text.includes('stale_candidate_rev'),
      `Row 1 must show P1 + 冲突 + stale_candidate_rev, got: ${row1Text}`,
    )

    // Verify "刷新定位失败项" re-selects ONLY still-pending demo-b P1
    const focusFailedBtn = batchResultsEl.querySelector('#batch-focus-failed-btn')
    assert.ok(focusFailedBtn, 'Focus failed items button must be rendered')
    assert.equal(focusFailedBtn.disabled, false)
    focusFailedBtn.dispatchEvent('click')
    assert.ok(batchLabel.textContent.includes('已选 1 项') && batchLabel.textContent.includes('project:demo-b'))
    assert.equal(batchLabel.textContent.includes('project:demo-a'), false)

    // Verify "仅重试失败项" retries ONLY demo-b P1 with refreshed candidate_rev=2 and NEVER resubmits demo-a
    const retryFailedBtn = batchResultsEl.querySelector('#batch-retry-failed-btn')
    assert.ok(retryFailedBtn, 'Retry failed-only button must be rendered')
    assert.equal(retryFailedBtn.disabled, false)
    retryFailedBtn.dispatchEvent('click')
    await ui.flush()

    const batchPostsAfterRetry = ui.fetchLog.filter(
      (entry) => entry.method === 'POST' && entry.path === '/api/review/batch',
    )
    assert.equal(batchPostsAfterRetry.length, 2)
    assert.equal(batchPostsAfterRetry[1]?.status, 200)
    const retryPayload = batchPostsAfterRetry[1]?.body as {
      items: Array<{ partition_key: PartitionKey; proposal_id: string; expected_candidate_rev: number }>
    }
    assert.equal(retryPayload.items.length, 1, 'Failed-only retry must NEVER resubmit already-succeeded demo-a')
    assert.deepEqual(retryPayload.items[0]?.partition_key, { space: 'project', project_id: 'demo-b' })
    assert.equal(retryPayload.items[0]?.proposal_id, 'P1')
    assert.equal(retryPayload.items[0]?.expected_candidate_rev, 2)

    const finalState = await getState()
    assert.equal(finalState.stats.pending_count, 0)
    assert.equal(finalState.stats.history_count, 2)
    assert.equal(
      finalState.history.every((h) => h.proposal.status === 'approved'),
      true,
    )
    assert.equal(ui.getUnsafeSinkCalled(), false)
  })
})
