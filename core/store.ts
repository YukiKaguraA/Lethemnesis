import { AsyncLocalStorage } from 'node:async_hooks'
import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { SCHEMA_VERSION, SPACES } from './types.ts'
import type {
  OperationReceipt,
  PartitionKey,
  PartitionState,
  ProjectRegistry,
  ProjectRegistryEntry,
  ProposalEntry,
  RecordEntry,
  Space,
  StorePort,
} from './types.ts'

export const RESTORE_IN_PROGRESS_MARKER = '.restore-in-progress' as const
export const FORBIDDEN_REAL_DATA_DIR_DEFAULT = 'D:\\LethemnesisData' as const
export const DATA_DIR_ENV_VAR = 'LETHEMNESIS_DATA_DIR' as const
export const TEST_MODE_ENV_VAR = 'LETHEMNESIS_TEST_MODE' as const

export const STORE_ERROR_CODES = [
  'unsafe_data_dir',
  'invalid_id',
  'restore_in_progress',
  'corrupt_data',
  'invalid_state',
  'io_error',
] as const

export type StoreErrorCode = (typeof STORE_ERROR_CODES)[number]

export class StoreError extends Error {
  readonly code: StoreErrorCode

  constructor(code: StoreErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'StoreError'
    this.code = code
  }
}

export interface DataDirGuardOptions {
  readonly repoRoot?: string
  readonly rejectRealDataDir?: boolean
  readonly forbiddenRealDataDirs?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}

export interface ResolveDataDirOptions extends DataDirGuardOptions {
  readonly dataDir?: string
}

export interface WriteJsonAtomicOptions {
  readonly validateParsed?: (parsed: unknown) => void
  readonly beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly maxRenameRetries?: number
  readonly renameRetryDelayMs?: number
}

export interface StoreOptions extends DataDirGuardOptions {
  readonly dataDir: string
  readonly beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly maxRenameRetries?: number
  readonly renameRetryDelayMs?: number
}

export interface RegisterProjectInput {
  readonly project_id: string
  readonly display_name?: string
  readonly paths: readonly string[]
  readonly now?: string
}

export interface UpdateProjectAliasesInput {
  readonly paths?: readonly string[]
  readonly addPaths?: readonly string[]
  readonly removePaths?: readonly string[]
  readonly display_name?: string
  readonly now?: string
}

interface LockToken {
  active: boolean
}

const WINDOWS_FORBIDDEN_ID_CHARS = /[<>:"/\\|?*]/
const ASCII_CONTROL_CHARS = /[\x00-\x1f\x7f]/
const WINDOWS_ABSOLUTE_ROOT = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/
const WINDOWS_DEVICE_OR_EXTENDED_PREFIX = /^[\\/]{2}[?.](?:[\\/]|$)/
const FORBIDDEN_PROTOTYPE_IDS = new Set(['__proto__', 'constructor', 'prototype'])
const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])
const MAX_PARTITION_ID_LENGTH = 128
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_MAX_RENAME_RETRIES = 5
const DEFAULT_RENAME_RETRY_DELAY_MS = 20

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function stripTrailingSlashes(resolvedPath: string): string {
  const root = path.parse(resolvedPath).root
  let current = resolvedPath
  while (
    current.length > root.length &&
    (current.endsWith(path.sep) || current.endsWith('/'))
  ) {
    current = current.slice(0, -1)
  }
  return current
}

function stripWindowsExtendedPrefix(inputPath: string): string {
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(inputPath)) {
    return `\\\\${inputPath.slice(8)}`
  }
  if (/^[\\/]{2}\?[\\/]/.test(inputPath)) {
    return inputPath.slice(4)
  }
  return inputPath
}

function normalizeForComparison(inputPath: string, caseInsensitive: boolean): string {
  const unprefixed = stripWindowsExtendedPrefix(inputPath)
  const normalized = stripTrailingSlashes(path.resolve(unprefixed))
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

function isSameOrDescendantPath(
  candidate: string,
  parent: string,
  caseInsensitive = process.platform === 'win32',
): boolean {
  const normCandidate = normalizeForComparison(candidate, caseInsensitive)
  const normParent = normalizeForComparison(parent, caseInsensitive)
  if (normCandidate === normParent) {
    return true
  }
  const parentPrefix = normParent.endsWith(path.sep) ? normParent : `${normParent}${path.sep}`
  return normCandidate.startsWith(parentPrefix)
}

function resolveExistingAncestorRealpath(targetPath: string): string {
  const resolved = stripTrailingSlashes(path.resolve(targetPath))
  const trailingSegments: string[] = []
  let current = resolved

  while (true) {
    try {
      const realCurrent = stripTrailingSlashes(realpathSync(current))
      if (trailingSegments.length === 0) {
        return realCurrent
      }
      return stripTrailingSlashes(path.join(realCurrent, ...trailingSegments.reverse()))
    } catch (err) {
      const code = getErrorCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved
      }
      const parent = path.dirname(current)
      if (parent === current) {
        return resolved
      }
      trailingSegments.push(path.basename(current))
      current = parent
    }
  }
}

function tryRealpath(targetPath: string): string | undefined {
  try {
    return stripTrailingSlashes(realpathSync(targetPath))
  } catch {
    return undefined
  }
}

function isStrictAbsolutePath(input: string): boolean {
  if (!path.isAbsolute(input)) {
    return false
  }
  if (process.platform === 'win32') {
    return WINDOWS_ABSOLUTE_ROOT.test(input)
  }
  return true
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export function getRepoRoot(): string {
  return stripTrailingSlashes(path.resolve(fileURLToPath(new URL('..', import.meta.url))))
}

export function assertSafeDataDir(
  dataDir: string | undefined | null,
  options?: DataDirGuardOptions,
): string {
  if (typeof dataDir !== 'string') {
    throw new StoreError(
      'unsafe_data_dir',
      `${DATA_DIR_ENV_VAR} is required and must be a non-empty absolute path`,
    )
  }

  const trimmed = dataDir.trim()
  if (trimmed.length === 0) {
    throw new StoreError(
      'unsafe_data_dir',
      `${DATA_DIR_ENV_VAR} cannot be empty or blank`,
    )
  }

  if (trimmed.includes('\0') || ASCII_CONTROL_CHARS.test(trimmed)) {
    throw new StoreError(
      'unsafe_data_dir',
      'Data directory path contains invalid control characters',
    )
  }

  if (WINDOWS_DEVICE_OR_EXTENDED_PREFIX.test(trimmed)) {
    throw new StoreError(
      'unsafe_data_dir',
      `Data directory must not use Windows device or extended-length path prefixes: ${trimmed}`,
    )
  }

  if (!isStrictAbsolutePath(trimmed)) {
    throw new StoreError(
      'unsafe_data_dir',
      `Data directory must be an absolute path: ${trimmed}`,
    )
  }

  const resolved = stripTrailingSlashes(path.resolve(trimmed))
  const realResolved = resolveExistingAncestorRealpath(resolved)

  const repoRoot = stripTrailingSlashes(path.resolve(options?.repoRoot ?? getRepoRoot()))
  const realRepoRoot = tryRealpath(repoRoot)

  const inRepoLogical = isSameOrDescendantPath(resolved, repoRoot)
  const inRepoReal =
    isSameOrDescendantPath(realResolved, repoRoot) ||
    (realRepoRoot !== undefined &&
      (isSameOrDescendantPath(resolved, realRepoRoot) ||
        isSameOrDescendantPath(realResolved, realRepoRoot)))

  if (inRepoLogical || inRepoReal) {
    throw new StoreError(
      'unsafe_data_dir',
      `Data directory must be outside the repository root (${repoRoot}): ${resolved}`,
    )
  }

  const env = options?.env ?? process.env
  const isTestOrGuarded =
    Boolean(env.NODE_TEST_CONTEXT) || env[TEST_MODE_ENV_VAR] === '1'
  const rejectRealDataDir = options?.rejectRealDataDir ?? isTestOrGuarded

  if (rejectRealDataDir) {
    const forbiddenDirs = [
      FORBIDDEN_REAL_DATA_DIR_DEFAULT,
      ...(options?.forbiddenRealDataDirs ?? []),
    ]
    for (const forbiddenRaw of forbiddenDirs) {
      const forbidden = stripTrailingSlashes(path.resolve(forbiddenRaw))
      const realForbidden = tryRealpath(forbidden)
      const matchesLogical = isSameOrDescendantPath(resolved, forbidden, true)
      const matchesReal =
        isSameOrDescendantPath(realResolved, forbidden, true) ||
        (realForbidden !== undefined &&
          (isSameOrDescendantPath(resolved, realForbidden, true) ||
            isSameOrDescendantPath(realResolved, realForbidden, true)))
      if (matchesLogical || matchesReal) {
        throw new StoreError(
          'unsafe_data_dir',
          `Refusing to use protected real data directory in test/guarded mode: ${resolved}`,
        )
      }
    }
  }

  return resolved
}

export function resolveDataDir(options?: ResolveDataDirOptions): string {
  const env = options?.env ?? process.env
  const candidate =
    options?.dataDir !== undefined ? options.dataDir : env[DATA_DIR_ENV_VAR]
  return assertSafeDataDir(candidate, { ...options, env })
}

export function assertValidPartitionId(
  id: string,
  kind: 'project_id' | 'actor_id' = 'project_id',
): string {
  if (typeof id !== 'string' || id.length === 0) {
    throw new StoreError('invalid_id', `${kind} must be a non-empty string`)
  }
  if (id !== id.trim()) {
    throw new StoreError('invalid_id', `${kind} must not have leading or trailing whitespace`)
  }
  if (id.length > MAX_PARTITION_ID_LENGTH) {
    throw new StoreError(
      'invalid_id',
      `${kind} exceeds maximum length of ${MAX_PARTITION_ID_LENGTH}`,
    )
  }
  if (id === '.' || id === '..' || id.includes('..')) {
    throw new StoreError('invalid_id', `${kind} must not contain path traversal segments: ${id}`)
  }
  if (id.includes('/') || id.includes('\\')) {
    throw new StoreError('invalid_id', `${kind} must not contain path separators: ${id}`)
  }
  if (ASCII_CONTROL_CHARS.test(id) || WINDOWS_FORBIDDEN_ID_CHARS.test(id)) {
    throw new StoreError('invalid_id', `${kind} contains forbidden characters: ${id}`)
  }
  if (id.endsWith('.') || id.endsWith(' ')) {
    throw new StoreError('invalid_id', `${kind} must not end with a dot or space: ${id}`)
  }

  if (FORBIDDEN_PROTOTYPE_IDS.has(id)) {
    throw new StoreError('invalid_id', `${kind} uses a forbidden prototype key: ${id}`)
  }

  const baseSegment = id.split('.')[0]?.toUpperCase() ?? ''
  if (WINDOWS_RESERVED_BASENAMES.has(baseSegment)) {
    throw new StoreError('invalid_id', `${kind} uses a Windows reserved device name: ${id}`)
  }

  return id
}

export function normalizeProjectPath(dirPath: string): string {
  if (typeof dirPath !== 'string') {
    throw new StoreError('invalid_state', 'Project directory path must be a string')
  }
  const trimmed = dirPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0') || ASCII_CONTROL_CHARS.test(trimmed)) {
    throw new StoreError('invalid_state', 'Project directory path must be a non-empty valid path')
  }
  return stripTrailingSlashes(path.resolve(trimmed))
}

function toProjectPathMatchKey(dirPath: string): string {
  const normalized = normalizeProjectPath(dirPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function getRestoreMarkerPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), RESTORE_IN_PROGRESS_MARKER)
}

export function getRegistryFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'registry.json')
}

export function getPartitionFilePath(dataDir: string, key: PartitionKey): string {
  const resolvedBase = path.resolve(dataDir)
  const partitionsRoot = path.join(resolvedBase, 'partitions')

  if (key.space === 'global') {
    return path.join(partitionsRoot, 'global.json')
  }

  if (key.space === 'project') {
    const projectId = assertValidPartitionId(key.project_id, 'project_id')
    const projectsDir = path.join(partitionsRoot, 'projects')
    const filePath = path.join(projectsDir, `${projectId}.json`)
    if (
      path.dirname(path.resolve(filePath)) !== path.resolve(projectsDir) ||
      !isSameOrDescendantPath(filePath, resolvedBase)
    ) {
      throw new StoreError('invalid_id', `project_id escapes partitions directory: ${projectId}`)
    }
    return filePath
  }

  if (key.space === 'personal') {
    const actorId = assertValidPartitionId(key.actor_id, 'actor_id')
    const personalDir = path.join(partitionsRoot, 'personal')
    const filePath = path.join(personalDir, `${actorId}.json`)
    if (
      path.dirname(path.resolve(filePath)) !== path.resolve(personalDir) ||
      !isSameOrDescendantPath(filePath, resolvedBase)
    ) {
      throw new StoreError('invalid_id', `actor_id escapes partitions directory: ${actorId}`)
    }
    return filePath
  }

  throw new StoreError('invalid_state', `Unsupported partition space: ${String((key as { space?: unknown }).space)}`)
}

export async function assertNotRestoreInProgress(dataDir: string): Promise<void> {
  const markerPath = getRestoreMarkerPath(dataDir)
  try {
    await lstat(markerPath)
  } catch (err) {
    const code = getErrorCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return
    }
    throw new StoreError(
      'io_error',
      `Failed to inspect restore marker at ${markerPath}: ${getErrorMessage(err)}`,
      { cause: err },
    )
  }

  throw new StoreError(
    'restore_in_progress',
    `Data directory contains ${RESTORE_IN_PROGRESS_MARKER}; refusing to access half-restored state in ${dataDir}`,
  )
}

export function createEmptyPartitionState(key: PartitionKey): PartitionState {
  if (key.space === 'global') {
    return {
      schema_version: SCHEMA_VERSION,
      space: 'global',
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
    }
  }

  if (key.space === 'project') {
    const projectId = assertValidPartitionId(key.project_id, 'project_id')
    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: projectId,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
    }
  }

  if (key.space === 'personal') {
    const actorId = assertValidPartitionId(key.actor_id, 'actor_id')
    return {
      schema_version: SCHEMA_VERSION,
      space: 'personal',
      owner_actor_id: actorId,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
    }
  }

  throw new StoreError('invalid_state', `Unsupported partition space: ${String((key as { space?: unknown }).space)}`)
}

export function createEmptyProjectRegistry(): ProjectRegistry {
  return {
    schema_version: SCHEMA_VERSION,
    projects: {},
  }
}

export function validatePartitionState(
  value: unknown,
  expectedKey?: PartitionKey,
  errorCode: 'corrupt_data' | 'invalid_state' = 'corrupt_data',
): PartitionState {
  if (!isPlainObject(value)) {
    throw new StoreError(errorCode, 'Partition state must be a JSON object')
  }

  if (value.schema_version !== SCHEMA_VERSION) {
    throw new StoreError(
      errorCode,
      `Unsupported partition schema_version: ${String(value.schema_version)}`,
    )
  }

  if (typeof value.space !== 'string' || !(SPACES as readonly string[]).includes(value.space)) {
    throw new StoreError(errorCode, `Invalid partition space: ${String(value.space)}`)
  }
  const space = value.space as Space

  if (expectedKey !== undefined && space !== expectedKey.space) {
    throw new StoreError(
      errorCode,
      `Partition space mismatch: expected ${expectedKey.space}, got ${space}`,
    )
  }

  if (space === 'global') {
    if (value.project_id !== undefined || value.owner_actor_id !== undefined) {
      throw new StoreError(errorCode, 'Global partition must not carry project_id or owner_actor_id')
    }
  } else if (space === 'project') {
    if (typeof value.project_id !== 'string') {
      throw new StoreError(errorCode, 'Project partition requires string project_id')
    }
    assertValidPartitionId(value.project_id, 'project_id')
    if (value.owner_actor_id !== undefined) {
      throw new StoreError(errorCode, 'Project partition must not carry owner_actor_id')
    }
    if (expectedKey?.space === 'project' && value.project_id !== expectedKey.project_id) {
      throw new StoreError(
        errorCode,
        `Project partition project_id mismatch: expected ${expectedKey.project_id}, got ${value.project_id}`,
      )
    }
  } else if (space === 'personal') {
    if (typeof value.owner_actor_id !== 'string') {
      throw new StoreError(errorCode, 'Personal partition requires string owner_actor_id')
    }
    assertValidPartitionId(value.owner_actor_id, 'actor_id')
    if (value.project_id !== undefined) {
      throw new StoreError(errorCode, 'Personal partition must not carry top-level project_id')
    }
    if (expectedKey?.space === 'personal' && value.owner_actor_id !== expectedKey.actor_id) {
      throw new StoreError(
        errorCode,
        `Personal partition owner_actor_id mismatch: expected ${expectedKey.actor_id}, got ${value.owner_actor_id}`,
      )
    }
  }

  if (
    typeof value.next_record_seq !== 'number' ||
    !Number.isSafeInteger(value.next_record_seq) ||
    value.next_record_seq < 0
  ) {
    throw new StoreError(errorCode, 'Partition next_record_seq must be a non-negative integer')
  }

  if (
    typeof value.next_proposal_seq !== 'number' ||
    !Number.isSafeInteger(value.next_proposal_seq) ||
    value.next_proposal_seq < 0
  ) {
    throw new StoreError(errorCode, 'Partition next_proposal_seq must be a non-negative integer')
  }

  if (!Array.isArray(value.records)) {
    throw new StoreError(errorCode, 'Partition records must be an array')
  }
  for (const item of value.records) {
    if (
      !isPlainObject(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      typeof item.rev !== 'number' ||
      !Number.isSafeInteger(item.rev) ||
      item.rev < 1
    ) {
      throw new StoreError(errorCode, 'Partition records contain an invalid RecordEntry')
    }
  }

  if (!Array.isArray(value.proposals)) {
    throw new StoreError(errorCode, 'Partition proposals must be an array')
  }
  for (const item of value.proposals) {
    if (
      !isPlainObject(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      typeof item.candidate_rev !== 'number' ||
      !Number.isSafeInteger(item.candidate_rev) ||
      item.candidate_rev < 1
    ) {
      throw new StoreError(errorCode, 'Partition proposals contain an invalid ProposalEntry')
    }
  }

  if (!isPlainObject(value.operations)) {
    throw new StoreError(errorCode, 'Partition operations must be an object map')
  }
  for (const [opKey, receipt] of Object.entries(value.operations)) {
    if (
      !isPlainObject(receipt) ||
      typeof receipt.operation_id !== 'string' ||
      receipt.operation_id.length === 0
    ) {
      throw new StoreError(errorCode, `Partition operation receipt '${opKey}' is invalid`)
    }
  }

  return value as unknown as PartitionState
}

export function validateProjectRegistry(
  value: unknown,
  errorCode: 'corrupt_data' | 'invalid_state' = 'corrupt_data',
): ProjectRegistry {
  if (!isPlainObject(value)) {
    throw new StoreError(errorCode, 'Project registry must be a JSON object')
  }

  if (value.schema_version !== SCHEMA_VERSION) {
    throw new StoreError(
      errorCode,
      `Unsupported registry schema_version: ${String(value.schema_version)}`,
    )
  }

  if (!isPlainObject(value.projects)) {
    throw new StoreError(errorCode, 'Project registry projects field must be an object map')
  }

  const seenPaths = new Map<string, string>()

  for (const [projectId, entry] of Object.entries(value.projects)) {
    assertValidPartitionId(projectId, 'project_id')
    if (!isPlainObject(entry)) {
      throw new StoreError(errorCode, `Registry entry for '${projectId}' must be an object`)
    }
    if (entry.project_id !== projectId) {
      throw new StoreError(
        errorCode,
        `Registry entry project_id mismatch for key '${projectId}': got '${String(entry.project_id)}'`,
      )
    }
    if (entry.display_name !== undefined && typeof entry.display_name !== 'string') {
      throw new StoreError(errorCode, `Registry entry display_name for '${projectId}' must be a string`)
    }
    if (!Array.isArray(entry.paths)) {
      throw new StoreError(errorCode, `Registry entry paths for '${projectId}' must be an array`)
    }
    for (const rawPath of entry.paths) {
      if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
        throw new StoreError(errorCode, `Registry entry for '${projectId}' contains an invalid path`)
      }
      const key = toProjectPathMatchKey(rawPath)
      const owner = seenPaths.get(key)
      if (owner !== undefined && owner !== projectId) {
        throw new StoreError(
          errorCode,
          `Registry path collision: '${rawPath}' is bound to both '${owner}' and '${projectId}'`,
        )
      }
      seenPaths.set(key, projectId)
    }
    if (typeof entry.created_at !== 'string' || typeof entry.updated_at !== 'string') {
      throw new StoreError(
        errorCode,
        `Registry entry for '${projectId}' requires created_at and updated_at strings`,
      )
    }
  }

  return value as unknown as ProjectRegistry
}

export async function writeJsonAtomic(
  targetPath: string,
  data: unknown,
  options?: WriteJsonAtomicOptions,
): Promise<void> {
  if (data === undefined) {
    throw new StoreError('invalid_state', `Cannot serialize undefined JSON for ${targetPath}`)
  }

  const serialized = `${JSON.stringify(data, null, 2)}\n`
  const resolvedTarget = path.resolve(targetPath)
  const parentDir = path.dirname(resolvedTarget)
  await mkdir(parentDir, { recursive: true })

  const rand = randomBytes(8).toString('hex')
  const tmpPath = `${resolvedTarget}.${process.pid}.${rand}.tmp`

  const maxRetries = Math.max(0, options?.maxRenameRetries ?? DEFAULT_MAX_RENAME_RETRIES)
  const retryDelayMs = Math.max(1, options?.renameRetryDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS)

  let inBeforeReplace = false

  try {
    let fh: FileHandle | undefined
    try {
      fh = await open(tmpPath, 'wx', 0o600)
      await fh.writeFile(serialized, 'utf8')
      await fh.sync()
    } finally {
      if (fh !== undefined) {
        await fh.close()
      }
    }

    // Re-read, parse, and validate temp file BEFORE replacing target
    const reread = await readFile(tmpPath, 'utf8')
    if (reread !== serialized) {
      throw new StoreError(
        'io_error',
        `Atomic write verification failed: content mismatch in ${tmpPath}`,
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(reread)
    } catch (err) {
      throw new StoreError(
        'corrupt_data',
        `Atomic write verification failed: unreadable JSON in ${tmpPath}`,
        { cause: err },
      )
    }

    if (options?.validateParsed !== undefined) {
      options.validateParsed(parsed)
    }

    if (options?.beforeReplace !== undefined) {
      inBeforeReplace = true
      await options.beforeReplace(tmpPath, resolvedTarget)
      inBeforeReplace = false
    }

    // Replace target atomically without ever unlinking the original target beforehand
    let attempt = 0
    while (true) {
      try {
        await rename(tmpPath, resolvedTarget)
        return
      } catch (err) {
        const code = getErrorCode(err)
        if (code !== undefined && RETRYABLE_RENAME_CODES.has(code) && attempt < maxRetries) {
          attempt += 1
          await sleep(retryDelayMs * attempt)
          continue
        }
        throw err
      }
    }
  } catch (err) {
    try {
      await unlink(tmpPath)
    } catch {
      // Best-effort cleanup of temp file
    }

    if (inBeforeReplace || err instanceof StoreError) {
      throw err
    }

    throw new StoreError(
      'io_error',
      `Atomic write failed for ${resolvedTarget}: ${getErrorMessage(err)}`,
      { cause: err },
    )
  }
}

function normalizeUniquePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of paths) {
    const normalized = normalizeProjectPath(raw)
    const matchKey = toProjectPathMatchKey(normalized)
    if (!seen.has(matchKey)) {
      seen.add(matchKey)
      result.push(normalized)
    }
  }
  return result
}

function assertNoCrossProjectPathCollision(
  registry: ProjectRegistry,
  projectId: string,
  candidatePaths: readonly string[],
): void {
  const candidateKeys = new Map<string, string>()
  for (const candidate of candidatePaths) {
    candidateKeys.set(toProjectPathMatchKey(candidate), candidate)
  }

  for (const [otherId, entry] of Object.entries(registry.projects)) {
    if (otherId === projectId) {
      continue
    }
    for (const existingPath of entry.paths) {
      const existingKey = toProjectPathMatchKey(existingPath)
      const colliding = candidateKeys.get(existingKey)
      if (colliding !== undefined) {
        throw new StoreError(
          'invalid_state',
          `Directory path '${colliding}' is already registered to project '${otherId}'`,
        )
      }
    }
  }
}

export async function registerProject(
  store: StorePort,
  input: RegisterProjectInput,
): Promise<ProjectRegistryEntry> {
  const projectId = assertValidPartitionId(input.project_id, 'project_id')
  const normalizedPaths = normalizeUniquePaths(input.paths)
  const timestamp = input.now ?? new Date().toISOString()

  return await store.runExclusive(async () => {
    const registry = await store.loadRegistry()
    if (Object.hasOwn(registry.projects, projectId)) {
      throw new StoreError('invalid_state', `Project '${projectId}' is already registered`)
    }

    assertNoCrossProjectPathCollision(registry, projectId, normalizedPaths)

    const entry: ProjectRegistryEntry =
      input.display_name !== undefined
        ? {
            project_id: projectId,
            display_name: input.display_name,
            paths: normalizedPaths,
            created_at: timestamp,
            updated_at: timestamp,
          }
        : {
            project_id: projectId,
            paths: normalizedPaths,
            created_at: timestamp,
            updated_at: timestamp,
          }

    const nextRegistry: ProjectRegistry = {
      schema_version: SCHEMA_VERSION,
      projects: {
        ...registry.projects,
        [projectId]: entry,
      },
    }

    await store.saveRegistry(nextRegistry)
    return entry
  })
}

function isReadonlyStringArray(
  value: readonly string[] | UpdateProjectAliasesInput,
): value is readonly string[] {
  return Array.isArray(value)
}

export async function updateProjectAliases(
  store: StorePort,
  projectId: string,
  update: readonly string[] | UpdateProjectAliasesInput,
  now?: string,
): Promise<ProjectRegistryEntry> {
  const validProjectId = assertValidPartitionId(projectId, 'project_id')
  const normalizedUpdate: UpdateProjectAliasesInput = isReadonlyStringArray(update)
    ? { paths: update, now }
    : update

  if (
    normalizedUpdate.paths !== undefined &&
    (normalizedUpdate.addPaths !== undefined || normalizedUpdate.removePaths !== undefined)
  ) {
    throw new StoreError(
      'invalid_state',
      'updateProjectAliases cannot combine paths replacement with addPaths/removePaths',
    )
  }

  const timestamp = normalizedUpdate.now ?? now ?? new Date().toISOString()

  return await store.runExclusive(async () => {
    const registry = await store.loadRegistry()
    if (!Object.hasOwn(registry.projects, validProjectId)) {
      throw new StoreError('invalid_state', `Project '${validProjectId}' is not registered`)
    }
    const existing = registry.projects[validProjectId]
    if (existing === undefined) {
      throw new StoreError('invalid_state', `Project '${validProjectId}' is not registered`)
    }

    let nextPaths: string[]
    if (normalizedUpdate.paths !== undefined) {
      nextPaths = normalizeUniquePaths(normalizedUpdate.paths)
    } else {
      const removeKeys = new Set(
        (normalizedUpdate.removePaths ?? []).map((p) => toProjectPathMatchKey(p)),
      )
      const kept = existing.paths.filter((p) => !removeKeys.has(toProjectPathMatchKey(p)))
      const combined = [...kept, ...(normalizedUpdate.addPaths ?? [])]
      nextPaths = normalizeUniquePaths(combined)
    }

    assertNoCrossProjectPathCollision(registry, validProjectId, nextPaths)

    const displayName =
      normalizedUpdate.display_name !== undefined
        ? normalizedUpdate.display_name
        : existing.display_name

    const updatedEntry: ProjectRegistryEntry =
      displayName !== undefined
        ? {
            project_id: validProjectId,
            display_name: displayName,
            paths: nextPaths,
            created_at: existing.created_at,
            updated_at: timestamp,
          }
        : {
            project_id: validProjectId,
            paths: nextPaths,
            created_at: existing.created_at,
            updated_at: timestamp,
          }

    const nextRegistry: ProjectRegistry = {
      schema_version: SCHEMA_VERSION,
      projects: {
        ...registry.projects,
        [validProjectId]: updatedEntry,
      },
    }

    await store.saveRegistry(nextRegistry)
    return updatedEntry
  })
}

export class JsonStore implements StorePort {
  readonly dataDir: string
  readonly #beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly #maxRenameRetries?: number
  readonly #renameRetryDelayMs?: number
  readonly #lockContext = new AsyncLocalStorage<LockToken>()
  #tail: Promise<void> = Promise.resolve()

  constructor(options: string | StoreOptions) {
    const opts: StoreOptions = typeof options === 'string' ? { dataDir: options } : options
    this.dataDir = assertSafeDataDir(opts.dataDir, opts)
    this.#beforeReplace = opts.beforeReplace
    this.#maxRenameRetries = opts.maxRenameRetries
    this.#renameRetryDelayMs = opts.renameRetryDelayMs
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const activeToken = this.#lockContext.getStore()
    if (activeToken !== undefined && activeToken.active) {
      return await fn()
    }

    let release!: () => void
    const next = new Promise<void>((resolve) => {
      release = resolve
    })
    const previous = this.#tail
    this.#tail = next

    await previous

    const token: LockToken = { active: true }
    try {
      return await this.#lockContext.run(token, fn)
    } finally {
      token.active = false
      release()
    }
  }

  async loadPartition(key: PartitionKey): Promise<PartitionState> {
    const targetPath = getPartitionFilePath(this.dataDir, key)
    await assertNotRestoreInProgress(this.dataDir)

    let raw: string
    try {
      raw = await readFile(targetPath, 'utf8')
    } catch (err) {
      const code = getErrorCode(err)
      if (code === 'ENOENT') {
        return createEmptyPartitionState(key)
      }
      throw new StoreError(
        'io_error',
        `Failed to read partition ${targetPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new StoreError(
        'corrupt_data',
        `Corrupt JSON in partition ${targetPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    return validatePartitionState(parsed, key, 'corrupt_data')
  }

  async savePartition(key: PartitionKey, state: PartitionState): Promise<void> {
    const targetPath = getPartitionFilePath(this.dataDir, key)
    validatePartitionState(state, key, 'invalid_state')

    await this.runExclusive(async () => {
      await assertNotRestoreInProgress(this.dataDir)
      await writeJsonAtomic(targetPath, state, {
        validateParsed: (parsed) => {
          validatePartitionState(parsed, key, 'corrupt_data')
        },
        beforeReplace: this.#beforeReplace,
        maxRenameRetries: this.#maxRenameRetries,
        renameRetryDelayMs: this.#renameRetryDelayMs,
      })
    })
  }

  async listPartitions(): Promise<readonly PartitionKey[]> {
    await assertNotRestoreInProgress(this.dataDir)

    const result: PartitionKey[] = []
    const globalPath = getPartitionFilePath(this.dataDir, { space: 'global' })
    try {
      const stat = await lstat(globalPath)
      if (stat.isFile()) {
        result.push({ space: 'global' })
      }
    } catch (err) {
      const code = getErrorCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new StoreError(
          'io_error',
          `Failed to inspect global partition: ${getErrorMessage(err)}`,
          { cause: err },
        )
      }
    }

    const projectIds = await this.#listPartitionIdsInDir(
      path.join(this.dataDir, 'partitions', 'projects'),
      'project_id',
    )
    for (const projectId of projectIds) {
      result.push({ space: 'project', project_id: projectId })
    }

    const actorIds = await this.#listPartitionIdsInDir(
      path.join(this.dataDir, 'partitions', 'personal'),
      'actor_id',
    )
    for (const actorId of actorIds) {
      result.push({ space: 'personal', actor_id: actorId })
    }

    return result
  }

  async loadRegistry(): Promise<ProjectRegistry> {
    await assertNotRestoreInProgress(this.dataDir)
    const registryPath = getRegistryFilePath(this.dataDir)

    let raw: string
    try {
      raw = await readFile(registryPath, 'utf8')
    } catch (err) {
      const code = getErrorCode(err)
      if (code === 'ENOENT') {
        return createEmptyProjectRegistry()
      }
      throw new StoreError(
        'io_error',
        `Failed to read project registry ${registryPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new StoreError(
        'corrupt_data',
        `Corrupt JSON in project registry ${registryPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    return validateProjectRegistry(parsed, 'corrupt_data')
  }

  async saveRegistry(registry: ProjectRegistry): Promise<void> {
    validateProjectRegistry(registry, 'invalid_state')
    const registryPath = getRegistryFilePath(this.dataDir)

    await this.runExclusive(async () => {
      await assertNotRestoreInProgress(this.dataDir)
      await writeJsonAtomic(registryPath, registry, {
        validateParsed: (parsed) => {
          validateProjectRegistry(parsed, 'corrupt_data')
        },
        beforeReplace: this.#beforeReplace,
        maxRenameRetries: this.#maxRenameRetries,
        renameRetryDelayMs: this.#renameRetryDelayMs,
      })
    })
  }

  async resolveProjectByPath(dirPath: string): Promise<ProjectRegistryEntry | undefined> {
    await assertNotRestoreInProgress(this.dataDir)
    if (
      typeof dirPath !== 'string' ||
      dirPath.trim().length === 0 ||
      dirPath.includes('\0') ||
      ASCII_CONTROL_CHARS.test(dirPath)
    ) {
      return undefined
    }
    const targetKey = toProjectPathMatchKey(dirPath)
    const registry = await this.loadRegistry()

    for (const entry of Object.values(registry.projects)) {
      for (const alias of entry.paths) {
        if (toProjectPathMatchKey(alias) === targetKey) {
          return entry
        }
      }
    }

    return undefined
  }

  async hasProject(projectId: string): Promise<boolean> {
    await assertNotRestoreInProgress(this.dataDir)
    if (typeof projectId !== 'string' || projectId.length === 0) {
      return false
    }
    const registry = await this.loadRegistry()
    return Object.hasOwn(registry.projects, projectId)
  }

  async registerProject(input: RegisterProjectInput): Promise<ProjectRegistryEntry> {
    return await registerProject(this, input)
  }

  async updateProjectAliases(
    projectId: string,
    update: readonly string[] | UpdateProjectAliasesInput,
    now?: string,
  ): Promise<ProjectRegistryEntry> {
    return await updateProjectAliases(this, projectId, update, now)
  }

  async #listPartitionIdsInDir(
    dirPath: string,
    kind: 'project_id' | 'actor_id',
  ): Promise<string[]> {
    let entries
    try {
      entries = await readdir(dirPath, { withFileTypes: true })
    } catch (err) {
      const code = getErrorCode(err)
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return []
      }
      throw new StoreError(
        'io_error',
        `Failed to list partitions in ${dirPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    const ids: string[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) {
        continue
      }
      const id = entry.name.slice(0, -'.json'.length)
      assertValidPartitionId(id, kind)
      ids.push(id)
    }

    ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    return ids
  }
}

export function createStore(options: string | StoreOptions): JsonStore {
  return new JsonStore(options)
}

export type { OperationReceipt, ProposalEntry, RecordEntry }
