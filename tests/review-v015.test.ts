import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

import type {
  BindingContext,
  PartitionKey,
  ProposeResult,
} from '../core/types.ts'
import { getPartitionFilePath } from '../core/store.ts'
import { createCoreHttpServer } from '../server/http.ts'
import type { CoreHttpServerHandle, ReviewStateSnapshot } from '../server/http.ts'

interface RawResp {
  readonly status: number
  readonly text: string
  json<T = Record<string, unknown>>(): T
}

async function rawReq(
  port: number,
  opts: {
    readonly method: string
    readonly path: string
    readonly headers?: Record<string, string>
    readonly body?: string
  },
): Promise<RawResp> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            text,
            json<T = Record<string, unknown>>(): T {
              return JSON.parse(text) as T
            },
          })
        })
      },
    )
    req.on('error', reject)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

async function withV015Server(
  fn: (ctx: {
    readonly server: CoreHttpServerHandle
    readonly dataDir: string
    readonly workDir: string
    readonly csrfToken: string
    readonly reviewPost: (
      route: string,
      body: unknown,
      headerOverrides?: Record<string, string | undefined>,
    ) => Promise<RawResp>
    readonly mcpPost: <T = Record<string, unknown>>(route: string, body: unknown) => Promise<T>
    readonly getState: () => Promise<ReviewStateSnapshot>
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-v015-rev-data-'))
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-v015-rev-work-'))
  let tick = 0
  const server = await createCoreHttpServer({
    dataDir,
    now: () => {
      tick += 1
      return `2026-12-26T10:${String(Math.floor(tick / 60)).padStart(2, '0')}:${String(tick % 60).padStart(2, '0')}.000Z`
    },
  })
  try {
    const csrfToken = server.getCsrfTokenForTest()
    const hostVal = `127.0.0.1:${server.port}`

    const reviewPost = async (
      route: string,
      body: unknown,
      headerOverrides?: Record<string, string | undefined>,
    ): Promise<RawResp> => {
      const headers: Record<string, string> = {
        Host: hostVal,
        Origin: `http://${hostVal}`,
        'X-Lethemnesis-Token': csrfToken,
        'Content-Type': 'application/json',
      }
      if (headerOverrides) {
        for (const [k, v] of Object.entries(headerOverrides)) {
          if (v === undefined) delete headers[k]
          else headers[k] = v
        }
      }
      return await rawReq(server.port, {
        method: 'POST',
        path: route,
        headers,
        body: typeof body === 'string' ? body : JSON.stringify(body),
      })
    }

    const mcpPost = async <T = Record<string, unknown>>(route: string, body: unknown): Promise<T> => {
      const res = await rawReq(server.port, {
        method: 'POST',
        path: route,
        headers: {
          Host: hostVal,
          Authorization: `Bearer ${server.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      assert.equal(res.status, 200, `${route} returned ${res.status}: ${res.text}`)
      return res.json<T>()
    }

    const getState = async (): Promise<ReviewStateSnapshot> => {
      const res = await rawReq(server.port, {
        method: 'GET',
        path: '/api/review/state',
        headers: { Host: hostVal },
      })
      assert.equal(res.status, 200)
      return res.json<ReviewStateSnapshot>()
    }

    await server.store.registerProject({
      project_id: 'demo-a',
      display_name: 'Synthetic Demo A',
      paths: [path.join(workDir, 'demo-a')],
      now: '2026-12-26T09:00:00Z',
    })

    await fn({ server, dataDir, workDir, csrfToken, reviewPost, mcpPost, getState })
  } finally {
    await server.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  }
}

function mainBinding(actorId = 'actor-a'): BindingContext {
  return {
    actor_id: actorId,
    host: 'codex',
    instance: 'v015-rev-inst',
    producer: 'agent_direct',
    bound_project_id: 'demo-a',
    session_role: 'main',
    main_session_verified: true,
  }
}

const DEMO_PK: PartitionKey = { space: 'project', project_id: 'demo-a' }

test('R04: 5 new /api/review/* routes enforce CSRF/Origin/Host/method and strict owner.schema.json (no spoofed reviewer)', async () => {
  await withV015Server(async ({ server, dataDir, reviewPost }) => {
    const routes = [
      '/api/review/impact',
      '/api/review/reopen',
      '/api/review/correct',
      '/api/review/withdraw',
      '/api/review/pin',
    ] as const
    const hostVal = `127.0.0.1:${server.port}`

    for (const route of routes) {
      // GET -> 405
      const getRes = await rawReq(server.port, {
        method: 'GET',
        path: route,
        headers: { Host: hostVal },
      })
      assert.equal(getRes.status, 405, `GET ${route} must return 405`)

      // apiToken used instead of webCsrfToken -> 403
      const apiTokenAsCsrf = await reviewPost(
        route,
        { partition_key: DEMO_PK },
        { 'X-Lethemnesis-Token': server.apiToken },
      )
      assert.equal(apiTokenAsCsrf.status, 403, `${route} must reject apiToken as CSRF token`)

      // Missing Origin -> 403
      const noOrigin = await reviewPost(route, { partition_key: DEMO_PK }, { Origin: undefined })
      assert.equal(noOrigin.status, 403, `${route} must reject missing Origin`)

      // Spoofed Host -> 403
      const badHost = await reviewPost(route, { partition_key: DEMO_PK }, { Host: 'evil.local:80' })
      assert.equal(badHost.status, 403, `${route} must reject spoofed Host`)
    }

    // Strict owner.schema.json additionalProperties:false rejects caller-supplied reviewer / approved!
    const spoofedImpact = await reviewPost('/api/review/impact', {
      partition_key: DEMO_PK,
      expected_partition_rev: 1,
      id: 'R1',
      rev: 1,
      intent: 'withdraw',
      reviewer: 'attacker',
    })
    assert.equal(spoofedImpact.status, 400)

    const spoofedReopen = await reviewPost('/api/review/reopen', {
      partition_key: DEMO_PK,
      expected_partition_rev: 1,
      owner_operation_id: 'op-r1',
      proposal_id: 'P1',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'test',
      approved: true,
    })
    assert.equal(spoofedReopen.status, 400)

    // /api/review/pin rejects non-project partition and null expected_pinned on unpin
    const globalPin = await reviewPost('/api/review/pin', {
      partition_key: { space: 'global' },
      expected_partition_rev: 1,
      owner_operation_id: 'op-gp',
      expected_pinned: null,
      action: 'pin',
      id: 'R1',
      rev: 1,
    })
    assert.equal(globalPin.status, 400)

    const nullUnpin = await reviewPost('/api/review/pin', {
      partition_key: DEMO_PK,
      expected_partition_rev: 1,
      owner_operation_id: 'op-nu',
      expected_pinned: null,
      action: 'unpin',
    })
    assert.equal(nullUnpin.status, 400)

    // Verify partition was never even written to disk
    const partPath = getPartitionFilePath(dataDir, DEMO_PK)
    await assert.rejects(() => readFile(partPath, 'utf8'))
  })
})

test('R01-R03 & L01 full HTTP lifecycle: reopen race + current_review, pin conflict, impact stale preview, controlled correct, Scheme A withdraw & restart invalidation', async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-v015-gov-data-'))
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'lethemnesis-v015-gov-work-'))
  let tick = 0
  const nextNow = () => {
    tick += 1
    return `2026-12-26T11:${String(Math.floor(tick / 60)).padStart(2, '0')}:${String(tick % 60).padStart(2, '0')}.000Z`
  }

  let server1: CoreHttpServerHandle | undefined
  let server2: CoreHttpServerHandle | undefined
  try {
    server1 = await createCoreHttpServer({ dataDir, now: nextNow })
    await server1.store.registerProject({
      project_id: 'demo-a',
      display_name: 'Gov Demo',
      paths: [path.join(workDir, 'demo-a')],
      now: '2026-12-26T10:00:00Z',
    })

    const host1 = `127.0.0.1:${server1.port}`
    const csrf1 = server1.getCsrfTokenForTest()
    const postRev = (route: string, body: unknown) =>
      rawReq(server1!.port, {
        method: 'POST',
        path: route,
        headers: {
          Host: host1,
          Origin: `http://${host1}`,
          'X-Lethemnesis-Token': csrf1,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    const postMcp = async <T = Record<string, unknown>>(route: string, body: unknown): Promise<T> => {
      const r = await rawReq(server1!.port, {
        method: 'POST',
        path: route,
        headers: {
          Host: host1,
          Authorization: `Bearer ${server1!.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      assert.equal(r.status, 200, `${route}: ${r.text}`)
      return r.json<T>()
    }
    const getState1 = async (): Promise<ReviewStateSnapshot> => {
      const r = await rawReq(server1!.port, {
        method: 'GET',
        path: '/api/review/state',
        headers: { Host: host1 },
      })
      assert.equal(r.status, 200)
      return r.json<ReviewStateSnapshot>()
    }

    // 1. Agent proposes decision P1 -> reject -> verify reopenable=true -> reopen to P2
    const decPayload = {
      binding: mainBinding('actor-a'),
      target: DEMO_PK,
      operation_id: 'op-gov-dec-1',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'storage.engine',
        text: 'Use append-safe JSON store with manifest',
        basis: 'Architecture RFC-1',
        root_source_ids: ['RFC-1'],
      },
    }
    const p1 = await postMcp<ProposeResult>('/api/v1/mcp/propose', decPayload)
    assert.equal(p1.status, 'pending')
    assert.equal(p1.id, 'P1')

    const rejectP1 = await postRev('/api/review/decide', {
      partition_key: DEMO_PK,
      proposal_id: 'P1',
      action: 'reject',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reviewer: 'owner',
      owner_operation_id: 'own-rej-p1',
      note: 'Accidental click',
    })
    assert.equal(rejectP1.status, 200)

    const stAfterReject = await getState1()
    const histP1 = stAfterReject.history.find((h) => h.proposal.id === 'P1')
    assert.ok(histP1)
    assert.equal(histP1.reopenable, true)
    const revBeforeReopen = stAfterReject.partition_revs['project:demo-a']!

    // Reopen P1 -> P2
    const reopenPayload = {
      partition_key: DEMO_PK,
      expected_partition_rev: revBeforeReopen,
      owner_operation_id: 'own-reopen-p1',
      proposal_id: 'P1',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reason: 'Misclicked reject',
    }
    const reop1 = await postRev('/api/review/reopen', reopenPayload)
    assert.equal(reop1.status, 200, reop1.text)
    const reop1Body = reop1.json<{ ok: boolean; replayed: boolean; result: { proposal_id: string } }>()
    assert.equal(reop1Body.ok, true)
    assert.equal(reop1Body.replayed, false)
    assert.equal(reop1Body.result.proposal_id, 'P2')

    // Exact replay returns replayed:true without creating P3
    const reopReplay = await postRev('/api/review/reopen', reopenPayload)
    assert.equal(reopReplay.status, 200)
    assert.equal(reopReplay.json<{ replayed: boolean }>().replayed, true)

    // Second tab with new owner_operation_id gets 409 reopen_already_pending pointing to P2
    const stAfterReopen = await getState1()
    const reopRace = await postRev('/api/review/reopen', {
      ...reopenPayload,
      expected_partition_rev: stAfterReopen.partition_revs['project:demo-a']!,
      owner_operation_id: 'own-reopen-p1-tab2',
    })
    assert.equal(reopRace.status, 409)
    const reopRaceBody = reopRace.json<{ conflict_code: string; existing_id: string }>()
    assert.equal(reopRaceBody.conflict_code, 'reopen_already_pending')
    assert.equal(reopRaceBody.existing_id, 'P2')

    // Replay original agent op-gov-dec-1: top-level review_url omitted, reopened_as shows live P2 review_url!
    const mcpReplayPending = await postMcp<ProposeResult>('/api/v1/mcp/propose', decPayload)
    assert.equal(mcpReplayPending.status, 'pending')
    assert.equal(mcpReplayPending.id, 'P1')
    assert.equal(mcpReplayPending.review_url, undefined)
    assert.equal(mcpReplayPending.current_review?.reopened_as?.proposal_id, 'P2')
    assert.ok(mcpReplayPending.current_review?.reopened_as?.review_url?.includes('proposal=P2'))

    // 2. Approve P2 -> R1@1 confirmed -> Pin R1@1 -> test pin_conflict
    const appP2 = await postRev('/api/review/decide', {
      partition_key: DEMO_PK,
      proposal_id: 'P2',
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: null,
      reviewer: 'owner',
      owner_operation_id: 'own-app-p2',
    })
    assert.equal(appP2.status, 200)
    const rId = appP2.json<{ result: { record_id: string } }>().result.record_id
    assert.equal(rId, 'R1')

    const stConfirmed = await getState1()
    assert.equal(stConfirmed.confirmed_records.length, 1)
    assert.equal(stConfirmed.confirmed_records[0]?.can_pin, true)
    assert.equal(stConfirmed.confirmed_records[0]?.is_pinned, false)

    const pin1 = await postRev('/api/review/pin', {
      partition_key: DEMO_PK,
      expected_partition_rev: stConfirmed.partition_revs['project:demo-a']!,
      owner_operation_id: 'own-pin-r1',
      expected_pinned: null,
      action: 'pin',
      id: 'R1',
      rev: 1,
    })
    assert.equal(pin1.status, 200, pin1.text)
    assert.equal(pin1.json<{ ok: boolean }>().ok, true)

    // Stale second tab sending expected_pinned: null -> 409 pin_conflict with current_pinned
    const stPinned = await getState1()
    assert.deepEqual(stPinned.pinned_by_partition['project:demo-a'], { id: 'R1', rev: 1 })
    const pinRace = await postRev('/api/review/pin', {
      partition_key: DEMO_PK,
      expected_partition_rev: stPinned.partition_revs['project:demo-a']!,
      owner_operation_id: 'own-pin-race',
      expected_pinned: null,
      action: 'pin',
      id: 'R1',
      rev: 1,
    })
    assert.equal(pinRace.status, 409)
    assert.equal(pinRace.json<{ conflict_code: string }>().conflict_code, 'pin_conflict')

    // 3. R03: Impact preview (correct) -> wrong-intent check on withdraw -> correct creates pending P3 while R1@1 stays confirmed -> approve -> R1@2 owner_edit=true & auto-unpinned!
    const impCorrectRes = await postRev('/api/review/impact', {
      partition_key: DEMO_PK,
      expected_partition_rev: stPinned.partition_revs['project:demo-a']!,
      id: 'R1',
      rev: 1,
      intent: 'correct',
    })
    assert.equal(impCorrectRes.status, 200)
    const impCorrect = impCorrectRes.json<{
      impact_id: string
      partition_rev: number
      pin_will_clear: boolean
    }>()
    assert.equal(impCorrect.pin_will_clear, true)
    assert.ok(impCorrect.impact_id.startsWith('imp_'))

    // Mismatched intent: trying to use 'correct' impact_id for /api/review/withdraw -> 409 stale_impact_preview!
    const wrongIntent = await postRev('/api/review/withdraw', {
      partition_key: DEMO_PK,
      expected_partition_rev: impCorrect.partition_rev,
      owner_operation_id: 'own-wrong-intent',
      id: 'R1',
      expected_target_rev: 1,
      impact_id: impCorrect.impact_id,
      reason: 'Wrong intent attempt',
    })
    assert.equal(wrongIntent.status, 409)
    assert.equal(wrongIntent.json<{ conflict_code: string }>().conflict_code, 'stale_impact_preview')

    const correctRes = await postRev('/api/review/correct', {
      partition_key: DEMO_PK,
      expected_partition_rev: impCorrect.partition_rev,
      owner_operation_id: 'own-corr-r1',
      id: 'R1',
      expected_target_rev: 1,
      impact_id: impCorrect.impact_id,
      reason: 'Add version clarification',
      patch: {
        text: 'Use append-safe JSON store with v0.1.5 manifest',
        basis: 'Owner audit note A-1',
        root_source_ids: ['AUDIT-1'],
      },
    })
    assert.equal(correctRes.status, 200, correctRes.text)
    const corrPropId = correctRes.json<{ result: { proposal_id: string } }>().result.proposal_id

    // Before approving correction, R1@1 remains active confirmed and pinned!
    const stBeforeCorrApprove = await getState1()
    assert.equal(stBeforeCorrApprove.confirmed_records[0]?.record.rev, 1)
    assert.deepEqual(stBeforeCorrApprove.pinned_by_partition['project:demo-a'], { id: 'R1', rev: 1 })

    const appCorr = await postRev('/api/review/decide', {
      partition_key: DEMO_PK,
      proposal_id: corrPropId,
      action: 'approve',
      expected_candidate_rev: 1,
      expected_target_rev: 1,
      reviewer: 'owner',
      owner_operation_id: 'own-app-corr',
    })
    assert.equal(appCorr.status, 200)
    const stAfterCorrApprove = await getState1()
    assert.equal(stAfterCorrApprove.confirmed_records[0]?.record.rev, 2)
    assert.equal(stAfterCorrApprove.confirmed_records[0]?.record.owner_edit, true)
    assert.equal(stAfterCorrApprove.confirmed_records[0]?.record.actor_id, 'actor-a')
    assert.equal(stAfterCorrApprove.pinned_by_partition['project:demo-a'], null)

    // 4. R02: Pin R1@2, attach dependent working_plan WP1, preview withdraw, add WP2 -> stale_impact_preview -> re-preview -> Scheme A withdraw!
    const pinR2 = await postRev('/api/review/pin', {
      partition_key: DEMO_PK,
      expected_partition_rev: stAfterCorrApprove.partition_revs['project:demo-a']!,
      owner_operation_id: 'own-pin-r1v2',
      expected_pinned: null,
      action: 'pin',
      id: 'R1',
      rev: 2,
    })
    assert.equal(pinR2.status, 200)

    const wp1 = await postMcp<ProposeResult>('/api/v1/mcp/propose', {
      binding: mainBinding('actor-a'),
      target: DEMO_PK,
      operation_id: 'op-wp-dep-1',
      change: {
        kind: 'working_plan',
        stage: 'general',
        topic: 'rollout.step1',
        conditions: {},
        text: 'Rollout plan A depending on R1@2',
        next_step: 'Verify plan A',
        basis: 'Plan doc WP-1',
        root_source_ids: ['WP-1'],
        based_on: [{ id: 'R1', rev: 2 }],
        change_reason: 'Initial rollout',
      },
    })
    assert.equal(wp1.status, 'recorded')

    const stBeforeImpW = await getState1()
    const staleImpWRes = await postRev('/api/review/impact', {
      partition_key: DEMO_PK,
      expected_partition_rev: stBeforeImpW.partition_revs['project:demo-a']!,
      id: 'R1',
      rev: 2,
      intent: 'withdraw',
    })
    assert.equal(staleImpWRes.status, 200)
    const staleImpW = staleImpWRes.json<{
      impact_id: string
      partition_rev: number
      affected_plans: unknown[]
      pin_will_clear: boolean
      prior_rev_will_not_reactivate: boolean
      prior_rev: number | null
    }>()
    assert.equal(staleImpW.affected_plans.length, 1)
    assert.equal(staleImpW.pin_will_clear, true)
    assert.equal(staleImpW.prior_rev_will_not_reactivate, true)
    assert.equal(staleImpW.prior_rev, 1)

    // Add second dependent working_plan WP2 before withdraw!
    const wp2 = await postMcp<ProposeResult>('/api/v1/mcp/propose', {
      binding: mainBinding('actor-b'),
      target: DEMO_PK,
      operation_id: 'op-wp-dep-2',
      change: {
        kind: 'working_plan',
        stage: 'general',
        topic: 'rollout.step2',
        conditions: {},
        text: 'Rollout plan B depending on R1@2',
        next_step: 'Verify plan B',
        basis: 'Plan doc WP-2',
        root_source_ids: ['WP-2'],
        based_on: [{ id: 'R1', rev: 2 }],
        change_reason: 'Second rollout',
      },
    })
    assert.equal(wp2.status, 'recorded')

    // Withdraw using stale impact_id -> 409 stale_impact_preview with 2 affected_plans!
    const staleWithdraw = await postRev('/api/review/withdraw', {
      partition_key: DEMO_PK,
      expected_partition_rev: staleImpW.partition_rev,
      owner_operation_id: 'own-w-stale',
      id: 'R1',
      expected_target_rev: 2,
      impact_id: staleImpW.impact_id,
      reason: 'Attempt with stale impact',
    })
    assert.equal(staleWithdraw.status, 409)
    const staleWithdrawBody = staleWithdraw.json<{
      conflict_code: string
      affected_plans: unknown[]
    }>()
    assert.equal(staleWithdrawBody.conflict_code, 'stale_impact_preview')
    assert.equal(staleWithdrawBody.affected_plans.length, 2)

    // Re-preview and execute Scheme A atomic withdraw!
    const stFreshW = await getState1()
    const freshImpW = (
      await postRev('/api/review/impact', {
        partition_key: DEMO_PK,
        expected_partition_rev: stFreshW.partition_revs['project:demo-a']!,
        id: 'R1',
        rev: 2,
        intent: 'withdraw',
      })
    ).json<{ impact_id: string; partition_rev: number; affected_plans: unknown[] }>()
    assert.equal(freshImpW.affected_plans.length, 2)

    const withdrawPayload = {
      partition_key: DEMO_PK,
      expected_partition_rev: freshImpW.partition_rev,
      owner_operation_id: 'own-w-final',
      id: 'R1',
      expected_target_rev: 2,
      impact_id: freshImpW.impact_id,
      reason: 'Retire after checking both rollout plans',
    }
    const okWithdraw = await postRev('/api/review/withdraw', withdrawPayload)
    assert.equal(okWithdraw.status, 200, okWithdraw.text)
    const okWithdrawBody = okWithdraw.json<{
      ok: boolean
      partition_rev: number
      replayed: boolean
      brief_preview?: { lines: string[]; text: string }
    }>()
    assert.equal(okWithdrawBody.ok, true)
    assert.equal(okWithdrawBody.replayed, false)
    assert.equal(okWithdrawBody.partition_rev, freshImpW.partition_rev + 1)
    assert.deepEqual(okWithdrawBody.brief_preview?.lines, [])

    // Exact retry on same server replays cleanly
    const retryWithdraw = await postRev('/api/review/withdraw', withdrawPayload)
    assert.equal(retryWithdraw.status, 200)
    assert.equal(retryWithdraw.json<{ replayed: boolean }>().replayed, true)

    // Verify R1@2 is withdrawn, R1@1 stays superseded (NOT reactivated!), pinned cleared
    const stAfterW = await getState1()
    assert.equal(stAfterW.confirmed_records.length, 0)
    assert.equal(stAfterW.pinned_by_partition['project:demo-a'], null)
    const partAfterW = await server1.store.loadPartition(DEMO_PK)
    assert.equal(partAfterW.records.find((r) => r.id === 'R1' && r.rev === 2)?.status, 'withdrawn')
    assert.equal(partAfterW.records.find((r) => r.id === 'R1' && r.rev === 1)?.status, 'superseded')

    // 5. Server restart invalidates previous in-memory impact_id!
    await server1.close()
    server1 = undefined
    server2 = await createCoreHttpServer({ dataDir, now: nextNow })
    const host2 = `127.0.0.1:${server2.port}`
    const csrf2 = server2.getCsrfTokenForTest()
    const postRestartWithdraw = await rawReq(server2.port, {
      method: 'POST',
      path: '/api/review/withdraw',
      headers: {
        Host: host2,
        Origin: `http://${host2}`,
        'X-Lethemnesis-Token': csrf2,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...withdrawPayload,
        owner_operation_id: 'own-w-after-restart',
      }),
    })
    assert.equal(postRestartWithdraw.status, 409)
    assert.equal(
      postRestartWithdraw.json<{ conflict_code: string }>().conflict_code,
      'stale_impact_preview',
    )
  } finally {
    await server1?.close()
    await server2?.close()
    await rm(dataDir, { recursive: true, force: true })
    await rm(workDir, { recursive: true, force: true })
  }
})

class UiMockEl {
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
  readonly attrs = new Map<string, string>()
  readonly children: UiMockEl[] = []
  readonly listeners = new Map<string, Array<(e: unknown) => void>>()
  readonly #onUnsafe: () => void
  readonly classList = {
    add: (...names: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) s.add(n)
      this.className = Array.from(s).join(' ')
    },
    remove: (...names: string[]) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const n of names) s.delete(n)
      this.className = Array.from(s).join(' ')
    },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean))
      const on = force !== undefined ? force : !s.has(name)
      if (on) s.add(name)
      else s.delete(name)
      this.className = Array.from(s).join(' ')
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  }

  constructor(tag: string, onUnsafe: () => void) {
    this.tagName = tag.toUpperCase()
    this.#onUnsafe = onUnsafe
  }
  get innerHTML(): string {
    this.#onUnsafe()
    return ''
  }
  set innerHTML(_v: string) {
    this.#onUnsafe()
  }
  setAttribute(k: string, v: string): void {
    this.attrs.set(k, v)
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null
  }
  append(...nodes: UiMockEl[]): void {
    this.children.push(...nodes)
  }
  appendChild(node: UiMockEl): UiMockEl {
    this.children.push(node)
    return node
  }
  replaceChildren(...nodes: UiMockEl[]): void {
    this.children.length = 0
    this.children.push(...nodes)
  }
  addEventListener(t: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(t) ?? []
    arr.push(fn)
    this.listeners.set(t, arr)
  }
  dispatchEvent(t: string, ev: unknown = { preventDefault() {} }): void {
    for (const fn of this.listeners.get(t) ?? []) fn(ev)
  }
  findAll(pred: (n: UiMockEl) => boolean): UiMockEl[] {
    const out: UiMockEl[] = []
    const walk = (n: UiMockEl) => {
      if (pred(n)) out.push(n)
      for (const c of n.children) walk(c)
    }
    walk(this)
    return out
  }
  querySelector(sel: string): UiMockEl | null {
    return this.findAll((n) => (sel.startsWith('.') ? n.classList.contains(sel.slice(1)) : n.id === sel.slice(1)))[0] ?? null
  }
  querySelectorAll(sel: string): UiMockEl[] {
    return this.findAll((n) => (sel.startsWith('.') ? n.classList.contains(sel.slice(1)) : n.id === sel.slice(1)))
  }
  scrollIntoView(): void {}
  remove(): void {}
  click(): void {}
}

test('Web UI v0.1.5 flows in Mock DOM: Reopen from History, Pin/Unpin, Impact Preview -> Correct & Scheme A Withdraw with zero unsafe HTML sinks', async () => {
  await withV015Server(async ({ server, csrfToken, mcpPost, reviewPost, getState }) => {
    // Seed: P1 (rejected -> reopenable), plus confirmed R1@1 via P2 approval
    await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: mainBinding('actor-a'),
      target: DEMO_PK,
      operation_id: 'op-ui-p1',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'ui.reopen.topic',
        text: 'Initial rejected candidate',
        basis: 'Spec UI-1',
        root_source_ids: ['UI-1'],
      },
    })
    assert.equal(
      (
        await reviewPost('/api/review/decide', {
          partition_key: DEMO_PK,
          proposal_id: 'P1',
          action: 'reject',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        })
      ).status,
      200,
    )

    await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: mainBinding('actor-a'),
      target: DEMO_PK,
      operation_id: 'op-ui-p2',
      change: {
        kind: 'decision',
        stage: 'planned',
        topic: 'ui.confirmed.topic',
        text: 'Confirmed conclusion for pin and withdraw UI flow',
        basis: 'Spec UI-2',
        root_source_ids: ['UI-2'],
      },
    })
    assert.equal(
      (
        await reviewPost('/api/review/decide', {
          partition_key: DEMO_PK,
          proposal_id: 'P2',
          action: 'approve',
          expected_candidate_rev: 1,
          expected_target_rev: null,
          reviewer: 'owner',
        })
      ).status,
      200,
    )

    const jsRes = await rawReq(server.port, {
      method: 'GET',
      path: '/review.js',
      headers: { Host: `127.0.0.1:${server.port}` },
    })
    assert.equal(jsRes.status, 200)

    let unsafeSink = false
    const markUnsafe = () => {
      unsafeSink = true
    }
    const byId = new Map<string, UiMockEl>()
    const getById = (id: string): UiMockEl => {
      let node = byId.get(id)
      if (!node) {
        node = new UiMockEl('div', markUnsafe)
        node.id = id
        if (id === 'reviewer-input') node.value = 'owner'
        if (id.endsWith('-filter')) node.value = 'all'
        byId.set(id, node)
      }
      return node
    }
    const csrfMeta = new UiMockEl('meta', markUnsafe)
    csrfMeta.setAttribute('name', 'lethemnesis-csrf')
    csrfMeta.setAttribute('content', csrfToken)

    const hostVal = `127.0.0.1:${server.port}`
    const pendingPromises = new Set<Promise<unknown>>()
    const postPaths: string[] = []
    const flush = async () => {
      for (let i = 0; i < 12; i++) {
        if (pendingPromises.size > 0) await Promise.allSettled(Array.from(pendingPromises))
        await new Promise((r) => setTimeout(r, 15))
        if (pendingPromises.size === 0) break
      }
    }

    const sandbox = vm.createContext({
      document: {
        readyState: 'complete',
        body: new UiMockEl('body', markUnsafe),
        getElementById: getById,
        createElement: (tag: string) => new UiMockEl(tag, markUnsafe),
        querySelector: (sel: string) => (sel === 'meta[name="lethemnesis-csrf"]' ? csrfMeta : null),
        addEventListener: () => {},
        write: markUnsafe,
      },
      window: {
        location: { host: hostVal, pathname: '/', search: '' },
        history: { replaceState: () => {} },
        addEventListener: () => {},
      },
      fetch: (urlPath: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        const p = (async () => {
          const m = (init?.method ?? 'GET').toUpperCase()
          if (m === 'POST') postPaths.push(urlPath)
          const res = await rawReq(server.port, {
            method: m,
            path: urlPath,
            headers: {
              Host: hostVal,
              ...(m !== 'GET' ? { Origin: `http://${hostVal}` } : {}),
              ...(init?.headers ?? {}),
            },
            body: init?.body,
          })
          return {
            status: res.status,
            ok: res.status >= 200 && res.status < 300,
            text: async () => res.text,
          }
        })()
        pendingPromises.add(p)
        p.finally(() => pendingPromises.delete(p))
        return p
      },
      URLSearchParams,
      URL,
      Blob,
      navigator: {},
      FileReader: class {},
      setTimeout,
      clearTimeout,
      console,
    })

    vm.runInContext(jsRes.text, sandbox)
    await flush()

    // 1. Reopen P1 from History UI
    const histList = getById('history-list')
    const reopenInput = histList.findAll((n) => n.classList.contains('reopen-reason-input'))[0]
    const reopenBtn = histList.findAll((n) => n.dataset['action'] === 'reopen')[0]
    assert.ok(reopenInput && reopenBtn, 'Reopen input & button must render for terminal rejected P1')
    reopenInput.value = 'UI误点驳回，重新送审'
    reopenInput.dispatchEvent('input')
    reopenBtn.dispatchEvent('click')
    await flush()
    assert.ok(postPaths.includes('/api/review/reopen'))
    assert.equal((await getState()).stats.pending_count, 1)

    // 2. Pin R1@1 from Confirmed tab UI
    const confList = getById('confirmed-list')
    const pinBtn = confList.findAll((n) => n.dataset['action'] === 'pin')[0]
    assert.ok(pinBtn, 'Pin button must render on eligible confirmed project record')
    pinBtn.dispatchEvent('click')
    await flush()
    assert.ok(postPaths.includes('/api/review/pin'))
    assert.deepEqual((await getState()).pinned_by_partition['project:demo-a'], { id: 'R1', rev: 1 })

    // 3. Open Impact Preview -> Controlled Correct from Confirmed tab UI
    const correctBtn = confList.findAll((n) => n.dataset['action'] === 'correct')[0]
    assert.ok(correctBtn)
    correctBtn.dispatchEvent('click')
    await flush()
    assert.ok(postPaths.includes('/api/review/impact'))
    assert.equal(getById('governance-drawer').hidden, false)
    getById('governance-patch-text').value = 'Corrected text via UI'
    getById('governance-patch-basis').value = 'UI audit basis'
    getById('governance-patch-roots').value = 'UI-AUDIT-1'
    getById('governance-reason').value = 'Clarify wording via UI'
    // In-place re-preview for controlled correction must preserve all typed correction inputs
    getById('governance-repreview-btn').dispatchEvent('click')
    await flush()
    assert.equal(getById('governance-patch-text').value, 'Corrected text via UI')
    assert.equal(getById('governance-patch-basis').value, 'UI audit basis')
    assert.equal(getById('governance-patch-roots').value, 'UI-AUDIT-1')
    assert.equal(getById('governance-reason').value, 'Clarify wording via UI')
    getById('governance-form').dispatchEvent('submit', { preventDefault() {} })
    await flush()
    assert.ok(postPaths.includes('/api/review/correct'))
    assert.equal((await getState()).stats.pending_count, 2)

    // 4. Open Impact Preview -> Scheme A Withdraw from Confirmed tab UI
    const withdrawBtn = confList.findAll((n) => n.dataset['action'] === 'withdraw')[0]
    assert.ok(withdrawBtn)
    withdrawBtn.dispatchEvent('click')
    await flush()
    assert.equal(getById('governance-drawer').hidden, false)
    getById('governance-withdraw-confirm').checked = true
    getById('governance-reason').value = 'Withdraw via UI Scheme A'

    // R02: a new dependent working_plan arrives after preview; stale submit must 409,
    // and in-place re-preview must preserve the reason while resetting the checkbox
    // so unconfirmed submits send zero withdrawal requests.
    const added = await mcpPost<ProposeResult>('/api/v1/mcp/propose', {
      binding: mainBinding('actor-b'),
      target: DEMO_PK,
      operation_id: 'op-ui-dependency',
      change: {
        kind: 'working_plan',
        topic: 'ui.added.dependency',
        stage: 'general',
        conditions: {},
        text: 'Check the revised layout',
        basis: 'A new dependency arrived after preview',
        next_step: 'Recheck margins',
        change_reason: 'New dependency',
        based_on: [{ id: 'R1', rev: 1 }],
        root_source_ids: ['UI-DEPENDENCY'],
      },
    })
    assert.equal(added.status, 'recorded')
    const beforeConflict = await getState()
    const submitGovernance = async () => {
      getById('governance-form').dispatchEvent('submit', { preventDefault() {} })
      await flush()
    }
    const withdrawalCount = () => postPaths.filter((p) => p === '/api/review/withdraw').length

    // Original 409 protection on stale impact preview
    await submitGovernance()
    assert.equal(withdrawalCount(), 1)
    assert.match(getById('governance-error').textContent, /409/)
    assert.deepEqual(await getState(), beforeConflict)

    // In-place re-preview updates affected plans, keeps reason, and resets explicit confirmation
    getById('governance-repreview-btn').dispatchEvent('click')
    await flush()
    assert.ok(
      getById('governance-affected-list').children.some((li) =>
        li.textContent.includes('ui.added.dependency'),
      ),
    )
    assert.equal(getById('governance-reason').value, 'Withdraw via UI Scheme A')
    assert.equal(
      getById('governance-withdraw-confirm').checked,
      false,
      'In-place re-preview must reset explicit withdrawal confirmation',
    )

    // Submitting without re-checking must send zero new withdrawal POSTs and keep state unchanged
    await submitGovernance()
    assert.equal(
      withdrawalCount(),
      1,
      'Must not post withdrawal until the new impact preview is explicitly re-confirmed',
    )
    assert.match(getById('governance-error').textContent, /勾选/)
    assert.deepEqual(await getState(), beforeConflict)

    // Re-checking confirmation on the fresh preview executes atomic withdrawal once
    getById('governance-withdraw-confirm').checked = true
    await submitGovernance()
    assert.equal(withdrawalCount(), 2)

    const finalState = await getState()
    assert.equal(finalState.stats.confirmed_count, 0)
    assert.equal(finalState.pinned_by_partition['project:demo-a'], null)
    assert.equal(unsafeSink, false)
  })
})
