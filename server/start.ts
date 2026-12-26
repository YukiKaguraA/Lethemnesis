/**
 * Single-instance daemon discovery, atomic startup locking, and Windows-hidden spawning.
 *
 * Guarantees at most one writer daemon per `LETHEMNESIS_DATA_DIR`:
 * - Probes `/health` verifying BOTH `instance_id` AND normalized `data_dir` (never PID alone).
 * - Uses atomic `startup.lock` (`wx`) to serialize concurrent cold-starters.
 * - Cleans up stale locks / metadata ONLY when the recorded PID is provably dead (`ESRCH`)
 *   and `/health` fails; refuses to spawn a second writer when state is undecidable.
 * - Never puts secrets or `api_token` on process `argv`.
 */

import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { LEGACY_SCHEMA_VERSIONS, SCHEMA_VERSION } from '../core/types.ts'
import type { SupportedSchemaVersion } from '../core/types.ts'
import { isPlainObject } from '../core/policy.ts'
import {
  DATA_DIR_ENV_VAR,
  TEST_MODE_ENV_VAR,
  assertNotRestoreInProgress,
  assertSafeDataDir,
  resolveDataDir,
  writeJsonAtomic,
} from '../core/store.ts'
import type { DataDirGuardOptions } from '../core/store.ts'
import { createCoreHttpServer } from './http.ts'
import type { CoreHttpServerHandle, CoreHttpServerOptions } from './http.ts'

export interface RuntimePaths {
  readonly runtimeDir: string
  readonly lockFile: string
  readonly daemonLockFile: string
  readonly daemonFile: string
}

export interface DaemonMetadata {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly pid: number
  readonly port: number
  readonly host: '127.0.0.1'
  readonly instance_id: string
  readonly api_token: string
  readonly data_dir: string
  readonly started_at: string
}

export interface DaemonConnection extends DaemonMetadata {
  readonly baseUrl: string
}

export interface ProbeDaemonOptions extends DataDirGuardOptions {
  readonly timeoutMs?: number
}

export interface EnsureDaemonOptions extends DataDirGuardOptions {
  readonly timeoutMs?: number
  readonly pollIntervalMs?: number
  readonly probeTimeoutMs?: number
}

export interface StopDaemonOptions extends DataDirGuardOptions {
  readonly timeoutMs?: number
  readonly forceKillOnTimeout?: boolean
}

export interface StartDaemonForegroundOptions
  extends Omit<CoreHttpServerOptions, 'dataDir'> {
  readonly dataDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly installSignalHandlers?: boolean
  readonly startupTimeoutMs?: number
  readonly pollIntervalMs?: number
  readonly probeTimeoutMs?: number
}

export type StartDaemonForegroundResult =
  | {
      readonly started: true
      readonly server: CoreHttpServerHandle
      readonly metadata: DaemonMetadata
      readonly shutdown: () => Promise<void>
    }
  | {
      readonly started: false
      readonly existing: DaemonConnection
    }

interface StartupLockPayload {
  readonly pid: number
  readonly token: string
  readonly started_at: string
}

interface DaemonLockPayload {
  readonly pid: number
  readonly instance_id: string
  readonly data_dir: string
  readonly started_at: string
}

interface HealthResponse {
  readonly ok: boolean
  readonly instance_id: string
  readonly pid: number
  readonly schema_version: string
  readonly data_dir: string
}

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000
const DEFAULT_POLL_INTERVAL_MS = 60
const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const DEFAULT_STOP_TIMEOUT_MS = 5_000

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function normalizeDirMatch(dirPath: string): string {
  const resolved = path.resolve(dirPath)
  const root = path.parse(resolved).root
  let trimmed = resolved
  while (trimmed.length > root.length && (trimmed.endsWith(path.sep) || trimmed.endsWith('/'))) {
    trimmed = trimmed.slice(0, -1)
  }
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function checkPidStatus(pid: number): 'alive' | 'dead' | 'unknown' {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (err) {
    const code = getErrorCode(err)
    if (code === 'ESRCH') return 'dead'
    if (code === 'EPERM') return 'alive'
    return 'unknown'
  }
}

export function getRuntimePaths(
  dataDir: string,
  options?: DataDirGuardOptions,
): RuntimePaths {
  const safeDir = assertSafeDataDir(dataDir, options)
  const runtimeDir = path.join(safeDir, '.runtime')
  return {
    runtimeDir,
    lockFile: path.join(runtimeDir, 'startup.lock'),
    daemonLockFile: path.join(runtimeDir, 'daemon.lock'),
    daemonFile: path.join(runtimeDir, 'daemon.json'),
  }
}

interface ParsedDaemonMetadataFile {
  readonly file_schema_version: SupportedSchemaVersion
  readonly meta: DaemonMetadata
}

function parseDaemonMetadata(raw: unknown): ParsedDaemonMetadataFile | null {
  if (!isPlainObject(raw)) return null
  const rawVersion = raw['schema_version']
  if (
    rawVersion !== SCHEMA_VERSION &&
    !(LEGACY_SCHEMA_VERSIONS as readonly string[]).includes(String(rawVersion))
  ) {
    return null
  }
  if (raw['host'] !== '127.0.0.1') return null
  if (typeof raw['pid'] !== 'number' || !Number.isInteger(raw['pid']) || raw['pid'] <= 0) {
    return null
  }
  if (
    typeof raw['port'] !== 'number' ||
    !Number.isInteger(raw['port']) ||
    raw['port'] < 1 ||
    raw['port'] > 65535
  ) {
    return null
  }
  if (typeof raw['instance_id'] !== 'string' || raw['instance_id'].length === 0) return null
  if (typeof raw['api_token'] !== 'string' || raw['api_token'].length === 0) return null
  if (typeof raw['data_dir'] !== 'string' || raw['data_dir'].length === 0) return null
  if (typeof raw['started_at'] !== 'string' || raw['started_at'].length === 0) return null

  return {
    file_schema_version: rawVersion as SupportedSchemaVersion,
    meta: {
      schema_version: SCHEMA_VERSION,
      pid: raw['pid'],
      port: raw['port'],
      host: '127.0.0.1',
      instance_id: raw['instance_id'],
      api_token: raw['api_token'],
      data_dir: raw['data_dir'],
      started_at: raw['started_at'],
    },
  }
}

async function readDaemonMetadataFile(
  daemonFile: string,
): Promise<
  | { readonly status: 'missing' }
  | {
      readonly status: 'valid'
      readonly fileSchemaVersion: SupportedSchemaVersion
      readonly meta: DaemonMetadata
    }
  | { readonly status: 'invalid' }
> {
  let raw: string
  try {
    raw = await readFile(daemonFile, 'utf8')
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') return { status: 'missing' }
    return { status: 'invalid' }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const result = parseDaemonMetadata(parsed)
    return result
      ? {
          status: 'valid',
          fileSchemaVersion: result.file_schema_version,
          meta: result.meta,
        }
      : { status: 'invalid' }
  } catch {
    return { status: 'invalid' }
  }
}

async function fetchHealth(
  host: '127.0.0.1',
  port: number,
  timeoutMs: number,
): Promise<HealthResponse | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(`http://${host}:${port}/health`, {
      method: 'GET',
      signal: controller.signal,
    })
    if (!resp.ok) return null
    const data: unknown = await resp.json()
    if (!isPlainObject(data)) return null
    if (
      data['ok'] !== true ||
      typeof data['instance_id'] !== 'string' ||
      typeof data['pid'] !== 'number' ||
      typeof data['schema_version'] !== 'string' ||
      typeof data['data_dir'] !== 'string'
    ) {
      return null
    }
    return {
      ok: true,
      instance_id: data['instance_id'],
      pid: data['pid'],
      schema_version: data['schema_version'],
      data_dir: data['data_dir'],
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export async function probeDaemon(
  dataDir: string,
  options?: ProbeDaemonOptions,
): Promise<DaemonConnection | null> {
  const safeDir = assertSafeDataDir(dataDir, options)
  const paths = getRuntimePaths(safeDir, options)
  const fileState = await readDaemonMetadataFile(paths.daemonFile)
  if (fileState.status !== 'valid') return null
  if (fileState.fileSchemaVersion !== SCHEMA_VERSION) return null

  const meta = fileState.meta
  if (normalizeDirMatch(meta.data_dir) !== normalizeDirMatch(safeDir)) {
    return null
  }

  const health = await fetchHealth(
    meta.host,
    meta.port,
    options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
  )
  if (!health) return null

  // Verify instance_id, pid, exact live schema_version, AND normalized data_dir (never PID alone).
  if (
    health.schema_version !== SCHEMA_VERSION ||
    health.instance_id !== meta.instance_id ||
    health.pid !== meta.pid ||
    normalizeDirMatch(health.data_dir) !== normalizeDirMatch(safeDir)
  ) {
    return null
  }

  return {
    ...meta,
    baseUrl: `http://${meta.host}:${meta.port}`,
  }
}

async function readStartupLock(lockFile: string): Promise<
  | { readonly status: 'missing' }
  | { readonly status: 'valid'; readonly payload: StartupLockPayload }
  | { readonly status: 'unreadable'; readonly ageMs: number }
> {
  let raw: string
  let ageMs = 0
  try {
    const st = await stat(lockFile)
    ageMs = Math.max(0, Date.now() - st.mtimeMs)
    raw = await readFile(lockFile, 'utf8')
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') return { status: 'missing' }
    return { status: 'unreadable', ageMs: 0 }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      isPlainObject(parsed) &&
      typeof parsed['pid'] === 'number' &&
      Number.isInteger(parsed['pid']) &&
      parsed['pid'] > 0 &&
      typeof parsed['started_at'] === 'string'
    ) {
      return {
        status: 'valid',
        payload: {
          pid: parsed['pid'],
          token: typeof parsed['token'] === 'string' ? parsed['token'] : '',
          started_at: parsed['started_at'],
        },
      }
    }
    return { status: 'unreadable', ageMs }
  } catch {
    return { status: 'unreadable', ageMs }
  }
}

async function releaseOwnedLock(lockFile: string, token: string): Promise<void> {
  try {
    const raw = await readFile(lockFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isPlainObject(parsed) && parsed['token'] === token) {
      await unlink(lockFile)
    }
  } catch {
    // Best-effort cleanup only for our own lock.
  }
}

async function readDaemonLock(daemonLockFile: string): Promise<
  | { readonly status: 'missing' }
  | { readonly status: 'valid'; readonly payload: DaemonLockPayload }
  | { readonly status: 'unreadable'; readonly ageMs: number }
> {
  let raw: string
  let ageMs = 0
  try {
    const st = await stat(daemonLockFile)
    ageMs = Math.max(0, Date.now() - st.mtimeMs)
    raw = await readFile(daemonLockFile, 'utf8')
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') return { status: 'missing' }
    return { status: 'unreadable', ageMs: 0 }
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (
      isPlainObject(parsed) &&
      typeof parsed['pid'] === 'number' &&
      Number.isInteger(parsed['pid']) &&
      parsed['pid'] > 0 &&
      typeof parsed['instance_id'] === 'string' &&
      parsed['instance_id'].length > 0 &&
      typeof parsed['data_dir'] === 'string' &&
      parsed['data_dir'].length > 0 &&
      typeof parsed['started_at'] === 'string' &&
      parsed['started_at'].length > 0
    ) {
      return {
        status: 'valid',
        payload: {
          pid: parsed['pid'],
          instance_id: parsed['instance_id'],
          data_dir: parsed['data_dir'],
          started_at: parsed['started_at'],
        },
      }
    }
    return { status: 'unreadable', ageMs }
  } catch {
    return { status: 'unreadable', ageMs }
  }
}

async function removeDaemonLockIfMatches(
  daemonLockFile: string,
  expectedInstanceId: string,
  expectedPid?: number,
): Promise<void> {
  try {
    const current = await readDaemonLock(daemonLockFile)
    if (
      current.status === 'valid' &&
      current.payload.instance_id === expectedInstanceId &&
      (expectedPid === undefined || current.payload.pid === expectedPid)
    ) {
      await unlink(daemonLockFile)
    }
  } catch {
    // Best-effort cleanup only for matching lock.
  }
}

async function reclaimDeadDaemonLock(
  paths: RuntimePaths,
  deadPayload: DaemonLockPayload,
  safeDir: string,
  probeOptions: ProbeDaemonOptions,
): Promise<boolean> {
  const reclaimLockFile = path.join(paths.runtimeDir, 'daemon.lock.reclaim')
  const reclaimToken = randomBytes(8).toString('hex')
  let acquiredReclaim = false

  try {
    const fh = await open(reclaimLockFile, 'wx', 0o600)
    try {
      await fh.writeFile(
        `${JSON.stringify({
          pid: process.pid,
          token: reclaimToken,
          started_at: new Date().toISOString(),
        })}\n`,
        'utf8',
      )
      await fh.sync()
    } finally {
      await fh.close()
    }
    acquiredReclaim = true
  } catch (err) {
    if (getErrorCode(err) !== 'EEXIST') {
      return false
    }
    const existingReclaim = await readStartupLock(reclaimLockFile)
    if (
      existingReclaim.status === 'valid' &&
      checkPidStatus(existingReclaim.payload.pid) === 'dead'
    ) {
      try {
        await unlink(reclaimLockFile)
      } catch {
        // Ignore cleanup race.
      }
    }
    return false
  }

  try {
    const healthy = await probeDaemon(safeDir, probeOptions)
    if (healthy) return false

    const latest = await readDaemonLock(paths.daemonLockFile)
    if (
      latest.status !== 'valid' ||
      latest.payload.pid !== deadPayload.pid ||
      latest.payload.instance_id !== deadPayload.instance_id
    ) {
      return false
    }
    if (checkPidStatus(latest.payload.pid) !== 'dead') {
      return false
    }
    try {
      await unlink(paths.daemonLockFile)
      return true
    } catch (err) {
      return getErrorCode(err) === 'ENOENT'
    }
  } finally {
    if (acquiredReclaim) {
      await releaseOwnedLock(reclaimLockFile, reclaimToken)
    }
  }
}

async function removeDaemonFileIfMatches(
  daemonFile: string,
  expectedInstanceId: string,
): Promise<void> {
  try {
    const current = await readDaemonMetadataFile(daemonFile)
    if (current.status === 'valid' && current.meta.instance_id === expectedInstanceId) {
      await unlink(daemonFile)
    }
  } catch {
    // Best-effort cleanup.
  }
}

export async function ensureDaemon(
  dataDir: string,
  options?: EnsureDaemonOptions,
): Promise<DaemonConnection> {
  const safeDir = assertSafeDataDir(dataDir, options)
  await assertNotRestoreInProgress(safeDir)

  const timeoutMs = options?.timeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  const existingHealthy = await probeDaemon(safeDir, { ...options, timeoutMs: probeTimeoutMs })
  if (existingHealthy) {
    return existingHealthy
  }

  const paths = getRuntimePaths(safeDir, options)
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    await mkdir(paths.runtimeDir, { recursive: true })

    // Try to acquire exclusive startup lock.
    const lockToken = randomBytes(8).toString('hex')
    let acquired = false
    try {
      const fh = await open(paths.lockFile, 'wx', 0o600)
      try {
        const lockPayload: StartupLockPayload = {
          pid: process.pid,
          token: lockToken,
          started_at: new Date().toISOString(),
        }
        await fh.writeFile(`${JSON.stringify(lockPayload)}\n`, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      acquired = true
    } catch (err) {
      if (getErrorCode(err) !== 'EEXIST') {
        throw err
      }
    }

    if (acquired) {
      try {
        // Re-probe inside lock in case another starter just finished.
        const healthyAfterLock = await probeDaemon(safeDir, {
          ...options,
          timeoutMs: probeTimeoutMs,
        })
        if (healthyAfterLock) {
          return healthyAfterLock
        }

        // Inspect persistent daemon.lock before spawning: if another daemon is already
        // booting or running directly, wait for its /health rather than spawning a second writer.
        const probeOpts: ProbeDaemonOptions = { ...options, timeoutMs: probeTimeoutMs }
        let daemonLockState = await readDaemonLock(paths.daemonLockFile)
        while (daemonLockState.status !== 'missing') {
          if (daemonLockState.status === 'valid') {
            const lockPidState = checkPidStatus(daemonLockState.payload.pid)
            if (lockPidState === 'dead') {
              await reclaimDeadDaemonLock(paths, daemonLockState.payload, safeDir, probeOpts)
            } else {
              if (Date.now() >= deadline) {
                throw new Error(
                  `Refusing to spawn a second daemon for ${safeDir}: existing daemon.lock PID ${daemonLockState.payload.pid} is ${lockPidState} but failed /health`,
                )
              }
              await sleep(pollIntervalMs)
              const liveProbe = await probeDaemon(safeDir, probeOpts)
              if (liveProbe) return liveProbe
            }
          } else {
            // Unreadable lock may be mid-write by a concurrent direct --daemon; wait up to deadline.
            if (Date.now() >= deadline) {
              throw new Error(
                `Refusing to spawn daemon for ${safeDir}: existing daemon.lock is invalid/undecidable`,
              )
            }
            await sleep(pollIntervalMs)
            const liveProbe = await probeDaemon(safeDir, probeOpts)
            if (liveProbe) return liveProbe
          }
          daemonLockState = await readDaemonLock(paths.daemonLockFile)
        }

        // Inspect existing daemon.json before spawning.
        const metaState = await readDaemonMetadataFile(paths.daemonFile)
        if (metaState.status === 'valid') {
          const pidState = checkPidStatus(metaState.meta.pid)
          if (pidState === 'dead') {
            try {
              await unlink(paths.daemonFile)
            } catch (err) {
              if (getErrorCode(err) !== 'ENOENT') throw err
            }
          } else {
            // PID is alive or undecidable: re-probe briefly; never spawn a second writer!
            await sleep(pollIntervalMs)
            const retryProbe = await probeDaemon(safeDir, {
              ...options,
              timeoutMs: probeTimeoutMs,
            })
            if (retryProbe) return retryProbe
            throw new Error(
              `Refusing to spawn a second daemon for ${safeDir}: existing daemon.json PID ${metaState.meta.pid} is ${pidState} but failed /health`,
            )
          }
        } else if (metaState.status === 'invalid') {
          // Undecidable metadata file: refuse to blindly overwrite unless removed externally.
          throw new Error(
            `Refusing to spawn daemon for ${safeDir}: existing daemon.json is invalid/undecidable`,
          )
        }

        // Spawn detached hidden daemon process (ZERO secrets on argv).
        const startScriptPath = fileURLToPath(import.meta.url)
        const baseEnv = options?.env ?? process.env
        const childEnv: NodeJS.ProcessEnv = {
          ...baseEnv,
          [DATA_DIR_ENV_VAR]: safeDir,
        }
        if (baseEnv['NODE_TEST_CONTEXT'] || baseEnv[TEST_MODE_ENV_VAR] === '1') {
          childEnv[TEST_MODE_ENV_VAR] = '1'
        }

        const child = spawn(process.execPath, [startScriptPath, '--daemon'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          env: childEnv,
        })

        let childExitedCode: number | null = null
        let childSpawnError: Error | undefined
        child.once('error', (err) => {
          childSpawnError = err
        })
        child.once('exit', (code) => {
          childExitedCode = code ?? 1
        })
        child.unref()

        while (Date.now() < deadline) {
          if (childSpawnError) {
            throw new Error(`Failed to spawn daemon process: ${childSpawnError.message}`)
          }
          const probed = await probeDaemon(safeDir, { ...options, timeoutMs: probeTimeoutMs })
          if (probed) {
            return probed
          }
          if (childExitedCode !== null) {
            // Child may have exited 0 after noticing a concurrent direct --daemon became healthy.
            const postExitProbe = await probeDaemon(safeDir, {
              ...options,
              timeoutMs: probeTimeoutMs,
            })
            if (postExitProbe) {
              return postExitProbe
            }
            throw new Error(
              `Daemon process exited prematurely (code ${childExitedCode}) for ${safeDir}`,
            )
          }
          await sleep(pollIntervalMs)
        }

        const lastChanceProbe = await probeDaemon(safeDir, {
          ...options,
          timeoutMs: probeTimeoutMs,
        })
        if (lastChanceProbe) {
          return lastChanceProbe
        }
        if (childExitedCode === null && child.pid !== undefined) {
          try {
            process.kill(child.pid)
          } catch {
            // Best-effort cleanup of half-started child on timeout.
          }
        }
        throw new Error(`Timed out waiting for daemon startup in ${safeDir}`)
      } finally {
        await releaseOwnedLock(paths.lockFile, lockToken)
      }
    }

    // Another starter holds startup.lock: wait & poll for healthy daemon or provably dead lock.
    const probed = await probeDaemon(safeDir, { ...options, timeoutMs: probeTimeoutMs })
    if (probed) {
      return probed
    }

    const lockState = await readStartupLock(paths.lockFile)
    if (lockState.status === 'valid') {
      const pidStatus = checkPidStatus(lockState.payload.pid)
      if (pidStatus === 'dead') {
        // Confirm daemon is not already healthy before cleaning dead lock.
        const secondProbe = await probeDaemon(safeDir, { ...options, timeoutMs: probeTimeoutMs })
        if (secondProbe) return secondProbe
        try {
          // Verify lock still belongs to the same dead PID before unlinking.
          const latestLock = await readStartupLock(paths.lockFile)
          if (
            latestLock.status === 'valid' &&
            latestLock.payload.pid === lockState.payload.pid &&
            latestLock.payload.token === lockState.payload.token
          ) {
            await unlink(paths.lockFile)
          }
        } catch {
          // Another process raced and cleaned it; continue loop.
        }
        continue
      }
    }

    await sleep(pollIntervalMs)
  }

  // Final probe before declaring unavailable.
  const finalProbe = await probeDaemon(safeDir, { ...options, timeoutMs: probeTimeoutMs })
  if (finalProbe) {
    return finalProbe
  }
  throw new Error(
    `Daemon unavailable for ${safeDir}: startup lock or health verification did not complete within ${timeoutMs}ms`,
  )
}

export async function stopDaemon(
  dataDir: string,
  options?: StopDaemonOptions,
): Promise<boolean> {
  const safeDir = assertSafeDataDir(dataDir, options)
  const paths = getRuntimePaths(safeDir, options)
  const timeoutMs = options?.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS
  const forceKillOnTimeout = options?.forceKillOnTimeout !== false

  const conn = await probeDaemon(safeDir, options)
  if (!conn) {
    // Clean up provably stale daemon.json / daemon.lock if their PID is dead.
    const metaState = await readDaemonMetadataFile(paths.daemonFile)
    if (metaState.status === 'valid' && checkPidStatus(metaState.meta.pid) === 'dead') {
      await removeDaemonFileIfMatches(paths.daemonFile, metaState.meta.instance_id)
    }
    const lockState = await readDaemonLock(paths.daemonLockFile)
    if (lockState.status === 'valid' && checkPidStatus(lockState.payload.pid) === 'dead') {
      await reclaimDeadDaemonLock(paths, lockState.payload, safeDir, {
        ...options,
        timeoutMs: DEFAULT_PROBE_TIMEOUT_MS,
      })
    }
    return false
  }

  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    try {
      await fetch(`${conn.baseUrl}/api/v1/internal/shutdown`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${conn.api_token}`,
        },
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Daemon may have closed the connection immediately while exiting.
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (checkPidStatus(conn.pid) === 'dead') {
      await removeDaemonFileIfMatches(paths.daemonFile, conn.instance_id)
      await removeDaemonLockIfMatches(paths.daemonLockFile, conn.instance_id, conn.pid)
      return true
    }
    await sleep(50)
  }

  if (forceKillOnTimeout) {
    try {
      process.kill(conn.pid, 'SIGTERM')
    } catch {
      // Ignore if already dead.
    }
    const killDeadline = Date.now() + 2000
    while (Date.now() < killDeadline) {
      if (checkPidStatus(conn.pid) === 'dead') {
        await removeDaemonFileIfMatches(paths.daemonFile, conn.instance_id)
        await removeDaemonLockIfMatches(paths.daemonLockFile, conn.instance_id, conn.pid)
        return true
      }
      await sleep(50)
    }
    try {
      process.kill(conn.pid, 'SIGKILL')
    } catch {
      // Ignore if already dead.
    }
  }

  if (checkPidStatus(conn.pid) === 'dead') {
    await removeDaemonFileIfMatches(paths.daemonFile, conn.instance_id)
    await removeDaemonLockIfMatches(paths.daemonLockFile, conn.instance_id, conn.pid)
  }
  return true
}

export async function startDaemonForeground(
  options?: StartDaemonForegroundOptions,
): Promise<StartDaemonForegroundResult> {
  const safeDir = resolveDataDir({
    dataDir: options?.dataDir,
    env: options?.env,
    ...options?.storeOptions,
  })
  await assertNotRestoreInProgress(safeDir)
  const paths = getRuntimePaths(safeDir, { env: options?.env, ...options?.storeOptions })

  const timeoutMs = options?.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
  const probeOpts: ProbeDaemonOptions = {
    env: options?.env,
    ...options?.storeOptions,
    timeoutMs: probeTimeoutMs,
  }

  // Fast path: if a healthy daemon for this dataDir is already active, do not bind a second server.
  const alreadyHealthy = await probeDaemon(safeDir, probeOpts)
  if (alreadyHealthy) {
    return { started: false, existing: alreadyHealthy }
  }

  const instanceId = options?.instanceId ?? randomUUID()
  const deadline = Date.now() + timeoutMs
  let daemonLockHandle: FileHandle | undefined

  // Acquire exclusive persistent `.runtime/daemon.lock` (separate from parent-spawner `startup.lock`
  // so `ensureDaemon` and `--daemon` never deadlock, while direct `--daemon` launches serialize cleanly).
  while (Date.now() < deadline) {
    await mkdir(paths.runtimeDir, { recursive: true })

    const healthy = await probeDaemon(safeDir, probeOpts)
    if (healthy) {
      return { started: false, existing: healthy }
    }

    try {
      const fh = await open(paths.daemonLockFile, 'wx', 0o600)
      try {
        const lockPayload: DaemonLockPayload = {
          pid: process.pid,
          instance_id: instanceId,
          data_dir: safeDir,
          started_at: new Date().toISOString(),
        }
        await fh.writeFile(`${JSON.stringify(lockPayload)}\n`, 'utf8')
        await fh.sync()
        daemonLockHandle = fh
        break
      } catch (writeErr) {
        await fh.close().catch(() => {})
        await unlink(paths.daemonLockFile).catch(() => {})
        throw writeErr
      }
    } catch (err) {
      const code = getErrorCode(err)
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') {
        throw err
      }
    }

    const healthyAfterContention = await probeDaemon(safeDir, probeOpts)
    if (healthyAfterContention) {
      return { started: false, existing: healthyAfterContention }
    }

    const lockState = await readDaemonLock(paths.daemonLockFile)
    if (lockState.status === 'valid' && checkPidStatus(lockState.payload.pid) === 'dead') {
      const reclaimed = await reclaimDeadDaemonLock(
        paths,
        lockState.payload,
        safeDir,
        probeOpts,
      )
      if (reclaimed) {
        continue
      }
    }

    await sleep(pollIntervalMs)
  }

  if (!daemonLockHandle) {
    const finalHealthy = await probeDaemon(safeDir, probeOpts)
    if (finalHealthy) {
      return { started: false, existing: finalHealthy }
    }
    const finalLock = await readDaemonLock(paths.daemonLockFile)
    const detail =
      finalLock.status === 'valid'
        ? `owned by PID ${finalLock.payload.pid} (${checkPidStatus(finalLock.payload.pid)})`
        : `status=${finalLock.status}`
    throw new Error(
      `Refusing to start a second daemon for ${safeDir}: daemon.lock (${detail}) remained held and /health did not succeed within ${timeoutMs}ms`,
    )
  }

  let shuttingDown = false
  let handleRef: CoreHttpServerHandle | undefined

  const releaseDaemonLock = async (): Promise<void> => {
    const fh = daemonLockHandle
    daemonLockHandle = undefined
    if (fh) {
      try {
        await fh.close()
      } catch {
        // Best-effort close.
      }
    }
    await removeDaemonLockIfMatches(paths.daemonLockFile, instanceId, process.pid)
  }

  const cleanupAndClose = async (): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      if (handleRef) {
        await removeDaemonFileIfMatches(paths.daemonFile, handleRef.instanceId)
        await handleRef.close()
      }
    } finally {
      await releaseDaemonLock()
    }
  }

  try {
    // Re-probe after claiming daemon.lock in case a healthy daemon without daemon.lock is active.
    const healthyUnderLock = await probeDaemon(safeDir, probeOpts)
    if (healthyUnderLock) {
      await releaseDaemonLock()
      return { started: false, existing: healthyUnderLock }
    }

    // Inspect existing daemon.json before binding HTTP.
    const metaState = await readDaemonMetadataFile(paths.daemonFile)
    if (metaState.status === 'valid') {
      const pidState = checkPidStatus(metaState.meta.pid)
      if (pidState === 'dead') {
        try {
          await unlink(paths.daemonFile)
        } catch (err) {
          if (getErrorCode(err) !== 'ENOENT') throw err
        }
      } else {
        await sleep(pollIntervalMs)
        const retryProbe = await probeDaemon(safeDir, probeOpts)
        if (retryProbe) {
          await releaseDaemonLock()
          return { started: false, existing: retryProbe }
        }
        throw new Error(
          `Refusing to start a second daemon for ${safeDir}: existing daemon.json PID ${metaState.meta.pid} is ${pidState} but failed /health`,
        )
      }
    } else if (metaState.status === 'invalid') {
      throw new Error(
        `Refusing to start daemon for ${safeDir}: existing daemon.json is invalid/undecidable`,
      )
    }

    const handle = await createCoreHttpServer({
      ...options,
      instanceId,
      dataDir: safeDir,
      autoStart: true,
      onShutdown: async () => {
        await options?.onShutdown?.()
        await cleanupAndClose()
      },
    })
    handleRef = handle

    const metadata: DaemonMetadata = {
      schema_version: SCHEMA_VERSION,
      pid: process.pid,
      port: handle.port,
      host: handle.host,
      instance_id: handle.instanceId,
      api_token: handle.apiToken,
      data_dir: handle.dataDir,
      started_at: new Date().toISOString(),
    }

    await mkdir(paths.runtimeDir, { recursive: true })
    await writeJsonAtomic(paths.daemonFile, metadata)

    if (options?.installSignalHandlers !== false) {
      const onSignal = () => {
        void cleanupAndClose().finally(() => {
          process.exit(0)
        })
      }
      process.once('SIGINT', onSignal)
      process.once('SIGTERM', onSignal)
    }

    return {
      started: true,
      server: handle,
      metadata,
      shutdown: cleanupAndClose,
    }
  } catch (err) {
    await cleanupAndClose()
    throw err
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule && process.argv.includes('--daemon')) {
  void startDaemonForeground()
    .then((result) => {
      if (!result.started) {
        process.stderr.write(
          `[lethemnesis-daemon] healthy daemon already active for ${result.existing.data_dir} (pid=${result.existing.pid}, instance=${result.existing.instance_id}); exiting cleanly\n`,
        )
        process.exit(0)
      }
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[lethemnesis-daemon] fatal startup error: ${msg}\n`)
      process.exit(1)
    })
}
