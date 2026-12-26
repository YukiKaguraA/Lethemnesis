import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  canonicalizeJson,
  makeEquivalenceKey,
  normalizeConditions,
} from './policy.ts'
import {
  OWNER_ACTION_TYPES,
  PIN_AUDIT_ACTIONS,
  SCHEMA_VERSION,
  SPACES,
} from './types.ts'
import type {
  BoundTxAux,
  Conditions,
  EquivalenceLookupMatches,
  OperationReceipt,
  OwnerActionReceipt,
  PartitionKey,
  PartitionMutation,
  PartitionReadView,
  PartitionState,
  PartitionTxDecision,
  PartitionTxLookup,
  PinAuditEvent,
  ProjectRegistry,
  ProjectRegistryEntry,
  ProposalEntry,
  ProposalStatus,
  ReadSnapshot,
  RecordEntry,
  RecordRef,
  Space,
  StorePort,
  StorePortV2,
  Target,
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

export type WriteStage =
  | 'before_write'
  | 'before_sync'
  | 'before_reread'
  | 'before_replace'
  | 'after_replace'

export interface WriteStageInfo {
  readonly tmpPath: string
  readonly targetPath: string
}

export interface WriteJsonAtomicOptions {
  readonly validateParsed?: (parsed: unknown) => void
  readonly beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly onWriteStage?: (stage: WriteStage, info: WriteStageInfo) => Promise<void> | void
  readonly onReplaced?: (targetPath: string, serialized: string) => Promise<void> | void
  readonly maxRenameRetries?: number
  readonly renameRetryDelayMs?: number
}

export interface StoreOptions extends DataDirGuardOptions {
  readonly dataDir: string
  readonly beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly onWriteStage?: (stage: WriteStage, info: WriteStageInfo) => Promise<void> | void
  readonly maxRenameRetries?: number
  readonly renameRetryDelayMs?: number
  readonly maxCachedPartitions?: number
  readonly enableCache?: boolean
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
const DEFAULT_MAX_CACHED_PARTITIONS = 16
const SAME_TICK_VERIFY_WINDOW_MS = 100

const OWNER_ACTION_TYPE_SET: ReadonlySet<string> = new Set(OWNER_ACTION_TYPES)
const PIN_AUDIT_ACTION_SET: ReadonlySet<string> = new Set(PIN_AUDIT_ACTIONS)
const LEGACY_REVIEW_URL_RE = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/\?proposal=(P\d+)$/

const V015_ONLY_RECORD_FIELDS = [
  'working_plan_key',
  'based_on',
  'change_reason',
  'valid_until',
  'plan_closed',
  'plan_action',
  'owner_edit',
  'owner_action_id',
  'corrected_from',
  'owner_patch',
] as const

const V015_ONLY_PROPOSAL_FIELDS = [
  'origin',
  'owner_action_id',
  'owner_initiated_by',
  'owner_initiated_at',
  'owner_reason',
  'reopened_from',
  'reopened_as_proposal_id',
  'corrected_from',
  'owner_patch',
  'owner_edit',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hasForbiddenPrototypeOwnKeys(obj: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(obj, '__proto__') ||
    Object.hasOwn(obj, 'constructor') ||
    Object.hasOwn(obj, 'prototype')
  )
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

function tryRealpath(targetPath: string): string {
  try {
    return stripTrailingSlashes(realpathSync(targetPath))
  } catch {
    return ''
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
    (realRepoRoot.length > 0 &&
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
        (realForbidden.length > 0 &&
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

export function makeWorkingPlanKey(
  projectId: string,
  topic: string,
  conditions?: Conditions,
): string {
  return canonicalizeJson({
    space: 'project',
    project_id: projectId.trim(),
    topic: topic.trim(),
    conditions: normalizeConditions(conditions),
  })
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

  throw new StoreError(
    'invalid_state',
    `Unsupported partition space: ${String((key as { space?: unknown }).space)}`,
  )
}

function serializePartitionKey(key: PartitionKey): string {
  if (key.space === 'global') {
    return 'global'
  }
  if (key.space === 'project') {
    return `project:${assertValidPartitionId(key.project_id, 'project_id')}`
  }
  if (key.space === 'personal') {
    return `personal:${assertValidPartitionId(key.actor_id, 'actor_id')}`
  }
  throw new StoreError(
    'invalid_state',
    `Unsupported partition space: ${String((key as { space?: unknown }).space)}`,
  )
}

function normalizePartitionKey(key: PartitionKey): PartitionKey {
  if (key.space === 'global') {
    return { space: 'global' }
  }
  if (key.space === 'project') {
    return { space: 'project', project_id: assertValidPartitionId(key.project_id, 'project_id') }
  }
  if (key.space === 'personal') {
    return { space: 'personal', actor_id: assertValidPartitionId(key.actor_id, 'actor_id') }
  }
  throw new StoreError(
    'invalid_state',
    `Unsupported partition space: ${String((key as { space?: unknown }).space)}`,
  )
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
      partition_rev: 1,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
      owner_actions: {},
    }
  }

  if (key.space === 'project') {
    const projectId = assertValidPartitionId(key.project_id, 'project_id')
    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: projectId,
      partition_rev: 1,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
      owner_actions: {},
      pinned: null,
      pin_history: [],
    }
  }

  if (key.space === 'personal') {
    const actorId = assertValidPartitionId(key.actor_id, 'actor_id')
    return {
      schema_version: SCHEMA_VERSION,
      space: 'personal',
      owner_actor_id: actorId,
      partition_rev: 1,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
      owner_actions: {},
    }
  }

  throw new StoreError(
    'invalid_state',
    `Unsupported partition space: ${String((key as { space?: unknown }).space)}`,
  )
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
  if (!isPlainObject(value) || hasForbiddenPrototypeOwnKeys(value)) {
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
    typeof value.partition_rev !== 'number' ||
    !Number.isSafeInteger(value.partition_rev) ||
    value.partition_rev < 1
  ) {
    throw new StoreError(errorCode, 'Partition partition_rev must be a positive integer')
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
      hasForbiddenPrototypeOwnKeys(item) ||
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
      hasForbiddenPrototypeOwnKeys(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      typeof item.candidate_rev !== 'number' ||
      !Number.isSafeInteger(item.candidate_rev) ||
      item.candidate_rev < 1
    ) {
      throw new StoreError(errorCode, 'Partition proposals contain an invalid ProposalEntry')
    }
  }

  if (!isPlainObject(value.operations) || hasForbiddenPrototypeOwnKeys(value.operations)) {
    throw new StoreError(errorCode, 'Partition operations must be an object map')
  }
  for (const [opKey, receipt] of Object.entries(value.operations)) {
    if (
      !isPlainObject(receipt) ||
      hasForbiddenPrototypeOwnKeys(receipt) ||
      typeof receipt.operation_id !== 'string' ||
      receipt.operation_id.length === 0
    ) {
      throw new StoreError(errorCode, `Partition operation receipt '${opKey}' is invalid`)
    }
  }

  if (!isPlainObject(value.owner_actions) || hasForbiddenPrototypeOwnKeys(value.owner_actions)) {
    throw new StoreError(errorCode, 'Partition owner_actions must be an object map')
  }
  for (const [oaKey, receipt] of Object.entries(value.owner_actions)) {
    if (
      !isPlainObject(receipt) ||
      hasForbiddenPrototypeOwnKeys(receipt) ||
      typeof receipt.owner_action_id !== 'string' ||
      receipt.owner_action_id.length === 0 ||
      typeof receipt.reviewer !== 'string' ||
      receipt.reviewer.length === 0 ||
      typeof receipt.owner_operation_id !== 'string' ||
      receipt.owner_operation_id.length === 0 ||
      typeof receipt.action !== 'string' ||
      !OWNER_ACTION_TYPE_SET.has(receipt.action) ||
      typeof receipt.committed_partition_rev !== 'number' ||
      !Number.isSafeInteger(receipt.committed_partition_rev) ||
      receipt.committed_partition_rev < 1
    ) {
      throw new StoreError(errorCode, `Partition owner_action receipt '${oaKey}' is invalid`)
    }
  }

  if (space === 'project') {
    if (!Object.hasOwn(value, 'pinned')) {
      throw new StoreError(errorCode, 'Project partition requires explicit pinned field (RecordRef or null)')
    }
    const pinned = value.pinned
    if (pinned !== null) {
      if (
        !isPlainObject(pinned) ||
        hasForbiddenPrototypeOwnKeys(pinned) ||
        typeof pinned.id !== 'string' ||
        pinned.id.length === 0 ||
        typeof pinned.rev !== 'number' ||
        !Number.isSafeInteger(pinned.rev) ||
        pinned.rev < 1
      ) {
        throw new StoreError(errorCode, 'Project partition pinned must be null or a valid RecordRef')
      }
    }
    if (!Array.isArray(value.pin_history)) {
      throw new StoreError(errorCode, 'Project partition requires pin_history array')
    }
    for (const ev of value.pin_history) {
      if (
        !isPlainObject(ev) ||
        hasForbiddenPrototypeOwnKeys(ev) ||
        typeof ev.action !== 'string' ||
        !PIN_AUDIT_ACTION_SET.has(ev.action) ||
        typeof ev.id !== 'string' ||
        ev.id.length === 0 ||
        typeof ev.rev !== 'number' ||
        !Number.isSafeInteger(ev.rev) ||
        ev.rev < 1 ||
        typeof ev.owner_action_id !== 'string' ||
        ev.owner_action_id.length === 0
      ) {
        throw new StoreError(errorCode, 'Project partition pin_history contains an invalid PinAuditEvent')
      }
    }
  } else {
    if (Object.hasOwn(value, 'pinned') || value.pinned !== undefined) {
      throw new StoreError(errorCode, `${space} partition must not carry pinned`)
    }
    if (Object.hasOwn(value, 'pin_history') || value.pin_history !== undefined) {
      throw new StoreError(errorCode, `${space} partition must not carry pin_history`)
    }
  }

  return value as unknown as PartitionState
}

/**
 * Pure, non-mutating in-memory upgrade from a valid legacy `'0.1'` partition state
 * into a canonical `'0.1.5'` `PartitionState`.
 *
 * Strictly rejects `'0.1'` objects polluted with `'0.1.5'` fields (`partition_rev`,
 * `owner_actions`, `pinned`, `pin_history`, `working_plan`, `origin`, `owner_*`, etc.).
 */
export function upgradeLegacyV01PartitionState(
  raw: unknown,
  expectedKey?: PartitionKey,
): PartitionState {
  if (!isPlainObject(raw) || hasForbiddenPrototypeOwnKeys(raw)) {
    throw new StoreError('invalid_state', 'Legacy v0.1 partition state must be a JSON object')
  }
  if (raw.schema_version !== '0.1') {
    throw new StoreError(
      'invalid_state',
      `upgradeLegacyV01PartitionState requires schema_version "0.1", got "${String(raw.schema_version)}"`,
    )
  }
  if (typeof raw.space !== 'string' || !(SPACES as readonly string[]).includes(raw.space)) {
    throw new StoreError('invalid_state', `Invalid legacy partition space: ${String(raw.space)}`)
  }
  const space = raw.space as Space

  const allowedTopKeys = new Set<string>([
    'schema_version',
    'space',
    'next_record_seq',
    'next_proposal_seq',
    'records',
    'proposals',
    'operations',
    ...(space === 'project' ? ['project_id'] : []),
    ...(space === 'personal' ? ['owner_actor_id'] : []),
  ])
  for (const key of Object.keys(raw)) {
    if (!allowedTopKeys.has(key)) {
      throw new StoreError(
        'invalid_state',
        `Legacy v0.1 partition contains forbidden or polluted field "${key}"`,
      )
    }
  }

  if (!Array.isArray(raw.records)) {
    throw new StoreError('invalid_state', 'Legacy v0.1 partition records must be an array')
  }
  const upgradedRecords: RecordEntry[] = []
  for (const rec of raw.records) {
    if (!isPlainObject(rec) || hasForbiddenPrototypeOwnKeys(rec)) {
      throw new StoreError('invalid_state', 'Legacy v0.1 partition contains invalid record')
    }
    if (rec.kind === 'working_plan') {
      throw new StoreError('invalid_state', 'Legacy v0.1 partition must not contain working_plan records')
    }
    for (const field of V015_ONLY_RECORD_FIELDS) {
      if (Object.hasOwn(rec, field) && rec[field] !== undefined) {
        throw new StoreError(
          'invalid_state',
          `Legacy v0.1 record "${String(rec.id)}" contains v0.1.5 field "${field}"`,
        )
      }
    }
    const clonedRecord = structuredClone(rec) as Record<string, unknown>
    if (isPlainObject(clonedRecord.conditions) && Object.hasOwn(clonedRecord.conditions, 'blocked')) {
      clonedRecord.migrated_from_schema = '0.1'
    }
    upgradedRecords.push(clonedRecord as unknown as RecordEntry)
  }

  if (!Array.isArray(raw.proposals)) {
    throw new StoreError('invalid_state', 'Legacy v0.1 partition proposals must be an array')
  }
  const upgradedProposals: ProposalEntry[] = []
  for (const prop of raw.proposals) {
    if (!isPlainObject(prop) || hasForbiddenPrototypeOwnKeys(prop)) {
      throw new StoreError('invalid_state', 'Legacy v0.1 partition contains invalid proposal')
    }
    for (const field of V015_ONLY_PROPOSAL_FIELDS) {
      if (Object.hasOwn(prop, field) && prop[field] !== undefined) {
        throw new StoreError(
          'invalid_state',
          `Legacy v0.1 proposal "${String(prop.id)}" contains v0.1.5 field "${field}"`,
        )
      }
    }
    if (typeof prop.operation_id !== 'string' || prop.operation_id.trim().length === 0) {
      throw new StoreError(
        'invalid_state',
        `Legacy v0.1 proposal "${String(prop.id)}" requires agent operation_id`,
      )
    }
    if (isPlainObject(prop.change)) {
      if (prop.change.kind === 'working_plan') {
        throw new StoreError('invalid_state', 'Legacy v0.1 proposal must not target working_plan')
      }
      if (prop.change.action !== undefined && prop.change.action !== 'withdraw') {
        throw new StoreError('invalid_state', `Unsupported legacy proposal action "${String(prop.change.action)}"`)
      }
    }
    const cloned = structuredClone(prop) as Record<string, unknown>
    const hasLegacyBlocked =
      isPlainObject(cloned.change) &&
      isPlainObject(cloned.change.conditions) &&
      Object.hasOwn(cloned.change.conditions, 'blocked')
    const { id, ...rest } = cloned
    upgradedProposals.push({
      id,
      origin: 'agent_propose',
      ...rest,
      ...(hasLegacyBlocked ? { migrated_from_schema: '0.1' } : {}),
    } as unknown as ProposalEntry)
  }

  if (!isPlainObject(raw.operations) || hasForbiddenPrototypeOwnKeys(raw.operations)) {
    throw new StoreError('invalid_state', 'Legacy v0.1 partition operations must be an object map')
  }
  const upgradedOperations: Record<string, OperationReceipt> = {}
  for (const [opKey, receipt] of Object.entries(raw.operations)) {
    if (!isPlainObject(receipt) || hasForbiddenPrototypeOwnKeys(receipt)) {
      throw new StoreError('invalid_state', `Legacy v0.1 operation receipt '${opKey}' is invalid`)
    }
    const clonedReceipt = structuredClone(receipt) as Record<string, unknown>
    if (isPlainObject(clonedReceipt.result)) {
      const res = clonedReceipt.result
      if (Object.hasOwn(res, 'review_url') && res.review_url !== undefined) {
        if (typeof res.review_url !== 'string') {
          throw new StoreError('invalid_state', 'Invalid legacy review_url type')
        }
        const match = LEGACY_REVIEW_URL_RE.exec(res.review_url)
        if (
          !match ||
          Number(match[1]) > 65535 ||
          match[2] !== res.id ||
          typeof res.candidate_rev !== 'number' ||
          res.candidate_rev < 1 ||
          res.status === 'recorded'
        ) {
          throw new StoreError('invalid_state', 'Invalid legacy review_url in operation receipt')
        }
        delete res.review_url
      }
    }
    upgradedOperations[opKey] = clonedReceipt as unknown as OperationReceipt
  }

  const candidate: Record<string, unknown> = {
    schema_version: SCHEMA_VERSION,
    space,
    ...(space === 'project' ? { project_id: raw.project_id } : {}),
    ...(space === 'personal' ? { owner_actor_id: raw.owner_actor_id } : {}),
    partition_rev: 1,
    next_record_seq: raw.next_record_seq,
    next_proposal_seq: raw.next_proposal_seq,
    records: upgradedRecords,
    proposals: upgradedProposals,
    operations: upgradedOperations,
    owner_actions: {},
    ...(space === 'project' ? { pinned: null, pin_history: [] } : {}),
  }

  return validatePartitionState(candidate, expectedKey, 'invalid_state')
}

export function validateProjectRegistry(
  value: unknown,
  errorCode: 'corrupt_data' | 'invalid_state' = 'corrupt_data',
): ProjectRegistry {
  if (!isPlainObject(value) || hasForbiddenPrototypeOwnKeys(value)) {
    throw new StoreError(errorCode, 'Project registry must be a JSON object')
  }

  if (value.schema_version !== SCHEMA_VERSION) {
    throw new StoreError(
      errorCode,
      `Unsupported registry schema_version: ${String(value.schema_version)}`,
    )
  }

  if (!isPlainObject(value.projects) || hasForbiddenPrototypeOwnKeys(value.projects)) {
    throw new StoreError(errorCode, 'Project registry projects field must be an object map')
  }

  const seenPaths = new Map<string, string>()

  for (const [projectId, entry] of Object.entries(value.projects)) {
    assertValidPartitionId(projectId, 'project_id')
    if (!isPlainObject(entry) || hasForbiddenPrototypeOwnKeys(entry)) {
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
  const stageInfo: WriteStageInfo = { tmpPath, targetPath: resolvedTarget }

  const maxRetries = Math.max(0, options?.maxRenameRetries ?? DEFAULT_MAX_RENAME_RETRIES)
  const retryDelayMs = Math.max(1, options?.renameRetryDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS)

  let inHook = false
  let replaced = false

  const runStage = async (stage: WriteStage): Promise<void> => {
    if (options?.onWriteStage !== undefined) {
      inHook = true
      await options.onWriteStage(stage, stageInfo)
      inHook = false
    }
  }

  try {
    let fh: FileHandle | undefined
    try {
      fh = await open(tmpPath, 'wx', 0o600)
      await runStage('before_write')
      await fh.writeFile(serialized, 'utf8')
      await runStage('before_sync')
      await fh.sync()
    } finally {
      if (fh !== undefined) {
        await fh.close()
      }
    }

    await runStage('before_reread')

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

    await runStage('before_replace')

    if (options?.beforeReplace !== undefined) {
      inHook = true
      await options.beforeReplace(tmpPath, resolvedTarget)
      inHook = false
    }

    // Replace target atomically without ever unlinking the original target beforehand
    let attempt = 0
    while (true) {
      try {
        await rename(tmpPath, resolvedTarget)
        replaced = true
        break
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

    if (options?.onReplaced !== undefined) {
      await options.onReplaced(resolvedTarget, serialized)
    }

    await runStage('after_replace')
  } catch (err) {
    if (!replaced) {
      try {
        await unlink(tmpPath)
      } catch {
        // Best-effort cleanup of temp file
      }
    }

    if (inHook || err instanceof StoreError) {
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

interface EquivalenceBucket {
  readonly activeRecords: RecordEntry[]
  readonly pendingProposals: ProposalEntry[]
  readonly rejectedProposals: ProposalEntry[]
}

interface IndexedPartition {
  readonly key: PartitionKey
  readonly state: PartitionState
  readonly readView: PartitionReadView
  readonly txView: PartitionTxLookup
}

type CachedPartitionEntry =
  | {
      readonly existedOnDisk: false
      readonly indexed: IndexedPartition
    }
  | {
      readonly existedOnDisk: true
      readonly ino: bigint
      readonly size: bigint
      readonly mtimeNs: bigint
      readonly ctimeNs: bigint
      readonly sha256: string
      readonly cachedAtWallMs: number
      readonly indexed: IndexedPartition
    }

function targetForEntry(state: PartitionState, projectId?: string): Target {
  if (state.space === 'project') {
    return { space: 'project', project_id: state.project_id ?? '' }
  }
  if (state.space === 'personal') {
    return projectId !== undefined ? { space: 'personal', project_id: projectId } : { space: 'personal' }
  }
  return { space: 'global' }
}

function buildIndexedPartition(rawKey: PartitionKey, state: PartitionState): IndexedPartition {
  const key = normalizePartitionKey(rawKey)
  const recordsById = new Map<string, RecordEntry[]>()
  const recordsByRef = new Map<string, RecordEntry>()
  const visibleRecords: RecordEntry[] = []
  const activeByConclusionKey = new Map<string, RecordEntry[]>()
  const latestByWorkingPlanKey = new Map<string, RecordEntry>()
  const equivalenceMap = new Map<string, EquivalenceBucket>()

  const ensureEqBucket = (eqKey: string): EquivalenceBucket => {
    let bucket = equivalenceMap.get(eqKey)
    if (!bucket) {
      bucket = { activeRecords: [], pendingProposals: [], rejectedProposals: [] }
      equivalenceMap.set(eqKey, bucket)
    }
    return bucket
  }

  for (const rec of state.records) {
    recordsByRef.set(`${rec.id}@${rec.rev}`, rec)
    let list = recordsById.get(rec.id)
    if (!list) {
      list = []
      recordsById.set(rec.id, list)
    }
    list.push(rec)

    if (rec.status === 'normal' || rec.status === 'confirmed') {
      visibleRecords.push(rec)
    }
    if (rec.status === 'confirmed' && rec.conclusion_key !== undefined) {
      let activeList = activeByConclusionKey.get(rec.conclusion_key)
      if (!activeList) {
        activeList = []
        activeByConclusionKey.set(rec.conclusion_key, activeList)
      }
      activeList.push(rec)
    }
    if (rec.kind === 'working_plan' && state.space === 'project') {
      const wpKey =
        rec.working_plan_key ??
        makeWorkingPlanKey(state.project_id ?? rec.project_id ?? '', rec.topic, rec.conditions)
      const prev = latestByWorkingPlanKey.get(wpKey)
      if (!prev || rec.rev > prev.rev) {
        latestByWorkingPlanKey.set(wpKey, rec)
      }
    } else if (rec.status === 'normal' || rec.status === 'confirmed') {
      const eqKey = makeEquivalenceKey(targetForEntry(state, rec.project_id), {
        kind: rec.kind,
        stage: rec.stage,
        topic: rec.topic,
        conditions: rec.conditions,
        text: rec.text,
        next_step: rec.next_step,
        replaces: rec.replaces,
        action: undefined,
        linked_event_id: rec.linked_event_id,
      })
      ensureEqBucket(eqKey).activeRecords.push(rec)
    }
  }

  for (const list of recordsById.values()) {
    list.sort((a, b) => a.rev - b.rev)
  }

  const proposalsById = new Map<string, ProposalEntry>()
  const proposalsByStatus: Record<ProposalStatus, ProposalEntry[]> = {
    pending: [],
    approved: [],
    rejected: [],
  }
  const reopenedSuccessorBySourceId = new Map<string, ProposalEntry>()

  for (const prop of state.proposals) {
    proposalsById.set(prop.id, prop)
    proposalsByStatus[prop.status].push(prop)
    if (prop.reopened_from?.proposal_id !== undefined) {
      reopenedSuccessorBySourceId.set(prop.reopened_from.proposal_id, prop)
    }
    if (
      (prop.status === 'pending' || prop.status === 'rejected') &&
      isPlainObject(prop.change) &&
      typeof prop.change.topic === 'string' &&
      typeof prop.change.text === 'string'
    ) {
      const eqKey = makeEquivalenceKey(targetForEntry(state, prop.project_id), prop.change)
      const bucket = ensureEqBucket(eqKey)
      if (prop.status === 'pending') {
        bucket.pendingProposals.push(prop)
      } else {
        bucket.rejectedProposals.push(prop)
      }
    }
  }

  const pinnedVal: RecordRef | null | undefined =
    state.space === 'project' ? (state.pinned ?? null) : undefined
  const pinHistoryVal: readonly PinAuditEvent[] | undefined =
    state.space === 'project' ? (state.pin_history ?? []) : undefined

  const getRecordVersions = (id: string): readonly RecordEntry[] => recordsById.get(id) ?? []

  const getLatestRecord = (id: string): RecordEntry | undefined => {
    const versions = recordsById.get(id)
    if (!versions || versions.length === 0) return undefined
    return versions[versions.length - 1]
  }

  const getRecord = (id: string, rev?: number): RecordEntry | undefined => {
    if (rev !== undefined) {
      return recordsByRef.get(`${id}@${rev}`)
    }
    return getLatestRecord(id)
  }

  const listProposals = (status?: ProposalStatus): readonly ProposalEntry[] => {
    if (status === undefined) {
      return state.proposals
    }
    return proposalsByStatus[status] ?? []
  }

  const readView: PartitionReadView = {
    key,
    state,
    partition_rev: state.partition_rev,
    pinned: pinnedVal,
    getRecordVersions,
    getRecord,
    getRecordsByRefs(refs: readonly RecordRef[]): ReadonlyArray<RecordEntry | undefined> {
      return refs.map((ref) => recordsByRef.get(`${ref.id}@${ref.rev}`))
    },
    queryVisibleRecords(): readonly RecordEntry[] {
      return visibleRecords
    },
    listProposals,
  }

  const emptyEq: EquivalenceLookupMatches = {
    activeRecords: [],
    pendingProposals: [],
    rejectedProposals: [],
  }

  const txView: PartitionTxLookup = {
    key,
    state,
    partition_rev: state.partition_rev,
    next_record_seq: state.next_record_seq,
    next_proposal_seq: state.next_proposal_seq,
    pinned: pinnedVal,
    pin_history: pinHistoryVal,
    hasRecordId(id: string): boolean {
      return recordsById.has(id)
    },
    hasProposalId(id: string): boolean {
      return proposalsById.has(id)
    },
    getOperationReceipt(opKey: string): OperationReceipt | undefined {
      return Object.hasOwn(state.operations, opKey) ? state.operations[opKey] : undefined
    },
    getOwnerActionReceipt(ownerActionKey: string): OwnerActionReceipt | undefined {
      return Object.hasOwn(state.owner_actions, ownerActionKey)
        ? state.owner_actions[ownerActionKey]
        : undefined
    },
    getLatestRecord,
    getRecord(id: string, rev: number): RecordEntry | undefined {
      return recordsByRef.get(`${id}@${rev}`)
    },
    getRecordVersions,
    getProposal(id: string): ProposalEntry | undefined {
      return proposalsById.get(id)
    },
    listProposals,
    findReopenedSuccessor(proposalId: string): ProposalEntry | undefined {
      return reopenedSuccessorBySourceId.get(proposalId)
    },
    findActiveByConclusionKey(
      conclusionKey: string,
      excludeRecordId?: string,
    ): RecordEntry | undefined {
      const list = activeByConclusionKey.get(conclusionKey)
      if (!list) return undefined
      for (const rec of list) {
        if (excludeRecordId !== undefined && rec.id === excludeRecordId) continue
        return rec
      }
      return undefined
    },
    findLatestByWorkingPlanKey(workingPlanKey: string): RecordEntry | undefined {
      return latestByWorkingPlanKey.get(workingPlanKey)
    },
    findByEquivalenceKey(equivalenceKey: string): EquivalenceLookupMatches {
      return equivalenceMap.get(equivalenceKey) ?? emptyEq
    },
  }

  return {
    key,
    state,
    readView,
    txView,
  }
}

function applyPartitionMutation(
  base: PartitionState,
  mutation: PartitionMutation,
): PartitionState {
  const nextPartitionRev = base.partition_rev + 1

  if (mutation.replaceState !== undefined) {
    const replaced = mutation.replaceState
    if (replaced.space === 'project') {
      return {
        schema_version: SCHEMA_VERSION,
        space: 'project',
        project_id: replaced.project_id,
        partition_rev: nextPartitionRev,
        next_record_seq: mutation.next_record_seq ?? replaced.next_record_seq,
        next_proposal_seq: mutation.next_proposal_seq ?? replaced.next_proposal_seq,
        records: replaced.records,
        proposals: replaced.proposals,
        operations: replaced.operations,
        owner_actions: replaced.owner_actions,
        pinned:
          mutation.next_pinned !== undefined ? mutation.next_pinned : (replaced.pinned ?? null),
        pin_history:
          mutation.append_pin_events && mutation.append_pin_events.length > 0
            ? [...(replaced.pin_history ?? []), ...mutation.append_pin_events]
            : (replaced.pin_history ?? []),
      }
    }
    return {
      schema_version: SCHEMA_VERSION,
      space: replaced.space,
      ...(replaced.space === 'personal' ? { owner_actor_id: replaced.owner_actor_id } : {}),
      partition_rev: nextPartitionRev,
      next_record_seq: mutation.next_record_seq ?? replaced.next_record_seq,
      next_proposal_seq: mutation.next_proposal_seq ?? replaced.next_proposal_seq,
      records: replaced.records,
      proposals: replaced.proposals,
      operations: replaced.operations,
      owner_actions: replaced.owner_actions,
    }
  }

  let nextRecords: readonly RecordEntry[] = base.records
  if (mutation.upsert_records && mutation.upsert_records.length > 0) {
    const mutableRecords = [...base.records]
    const indexByRef = new Map<string, number>()
    for (let i = 0; i < mutableRecords.length; i += 1) {
      const r = mutableRecords[i]!
      indexByRef.set(`${r.id}@${r.rev}`, i)
    }
    for (const rec of mutation.upsert_records) {
      const refKey = `${rec.id}@${rec.rev}`
      const existingIdx = indexByRef.get(refKey)
      if (existingIdx !== undefined) {
        mutableRecords[existingIdx] = rec
      } else {
        indexByRef.set(refKey, mutableRecords.length)
        mutableRecords.push(rec)
      }
    }
    nextRecords = mutableRecords
  }

  let nextProposals: readonly ProposalEntry[] = base.proposals
  if (mutation.upsert_proposals && mutation.upsert_proposals.length > 0) {
    const mutableProposals = [...base.proposals]
    const indexById = new Map<string, number>()
    for (let i = 0; i < mutableProposals.length; i += 1) {
      indexById.set(mutableProposals[i]!.id, i)
    }
    for (const prop of mutation.upsert_proposals) {
      const existingIdx = indexById.get(prop.id)
      if (existingIdx !== undefined) {
        mutableProposals[existingIdx] = prop
      } else {
        indexById.set(prop.id, mutableProposals.length)
        mutableProposals.push(prop)
      }
    }
    nextProposals = mutableProposals
  }

  const nextOperations =
    mutation.put_operation !== undefined
      ? {
          ...base.operations,
          [mutation.put_operation.key]: mutation.put_operation.receipt,
        }
      : base.operations

  const nextOwnerActions =
    mutation.put_owner_action !== undefined
      ? {
          ...base.owner_actions,
          [mutation.put_owner_action.key]: mutation.put_owner_action.receipt,
        }
      : base.owner_actions

  const nextRecordSeq = mutation.next_record_seq ?? base.next_record_seq
  const nextProposalSeq = mutation.next_proposal_seq ?? base.next_proposal_seq

  if (base.space === 'project') {
    const nextPinned =
      mutation.next_pinned !== undefined ? mutation.next_pinned : (base.pinned ?? null)
    const nextPinHistory =
      mutation.append_pin_events && mutation.append_pin_events.length > 0
        ? [...(base.pin_history ?? []), ...mutation.append_pin_events]
        : (base.pin_history ?? [])

    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: base.project_id,
      partition_rev: nextPartitionRev,
      next_record_seq: nextRecordSeq,
      next_proposal_seq: nextProposalSeq,
      records: nextRecords,
      proposals: nextProposals,
      operations: nextOperations,
      owner_actions: nextOwnerActions,
      pinned: nextPinned,
      pin_history: nextPinHistory,
    }
  }

  if (
    mutation.next_pinned !== undefined ||
    (mutation.append_pin_events && mutation.append_pin_events.length > 0)
  ) {
    throw new StoreError(
      'invalid_state',
      `pinned and pin_history mutations are not allowed on ${base.space} partitions`,
    )
  }

  return {
    schema_version: SCHEMA_VERSION,
    space: base.space,
    ...(base.space === 'personal' ? { owner_actor_id: base.owner_actor_id } : {}),
    partition_rev: nextPartitionRev,
    next_record_seq: nextRecordSeq,
    next_proposal_seq: nextProposalSeq,
    records: nextRecords,
    proposals: nextProposals,
    operations: nextOperations,
    owner_actions: nextOwnerActions,
  }
}

export class JsonStore implements StorePortV2 {
  readonly dataDir: string
  readonly #beforeReplace?: (tmpPath: string, targetPath: string) => Promise<void> | void
  readonly #onWriteStage?: (stage: WriteStage, info: WriteStageInfo) => Promise<void> | void
  readonly #maxRenameRetries?: number
  readonly #renameRetryDelayMs?: number
  readonly #enableCache: boolean
  readonly #maxCachedPartitions: number
  readonly #partitionCache = new Map<string, CachedPartitionEntry>()
  readonly #lockContext = new AsyncLocalStorage<LockToken>()
  #tail: Promise<void> = Promise.resolve()

  constructor(options: string | StoreOptions) {
    const opts: StoreOptions = typeof options === 'string' ? { dataDir: options } : options
    this.dataDir = assertSafeDataDir(opts.dataDir, opts)
    this.#beforeReplace = opts.beforeReplace
    this.#onWriteStage = opts.onWriteStage
    this.#maxRenameRetries = opts.maxRenameRetries
    this.#renameRetryDelayMs = opts.renameRetryDelayMs
    const maxCap = opts.maxCachedPartitions ?? DEFAULT_MAX_CACHED_PARTITIONS
    this.#maxCachedPartitions = Math.max(0, Math.trunc(maxCap))
    this.#enableCache = opts.enableCache !== false && this.#maxCachedPartitions > 0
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

  #getCacheLru(cacheKey: string): CachedPartitionEntry | undefined {
    if (!this.#enableCache) return undefined
    const entry = this.#partitionCache.get(cacheKey)
    if (!entry) return undefined
    this.#partitionCache.delete(cacheKey)
    this.#partitionCache.set(cacheKey, entry)
    return entry
  }

  #setCacheLru(cacheKey: string, entry: CachedPartitionEntry): void {
    if (!this.#enableCache) return
    if (this.#partitionCache.has(cacheKey)) {
      this.#partitionCache.delete(cacheKey)
    }
    this.#partitionCache.set(cacheKey, entry)
    while (this.#partitionCache.size > this.#maxCachedPartitions) {
      const oldestKey = this.#partitionCache.keys().next().value
      if (oldestKey === undefined) break
      this.#partitionCache.delete(oldestKey)
    }
  }

  async #publishCommittedPartitionToCache(
    key: PartitionKey,
    state: PartitionState,
    targetPath: string,
    serialized: string,
  ): Promise<IndexedPartition> {
    const cacheKey = serializePartitionKey(key)
    const indexed = buildIndexedPartition(key, state)
    if (!this.#enableCache) {
      return indexed
    }
    try {
      const st = await lstat(targetPath, { bigint: true })
      const sha256 = createHash('sha256').update(serialized, 'utf8').digest('hex')
      this.#setCacheLru(cacheKey, {
        existedOnDisk: true,
        ino: st.ino,
        size: st.size,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        sha256,
        cachedAtWallMs: Date.now(),
        indexed,
      })
    } catch {
      this.#partitionCache.delete(cacheKey)
    }
    return indexed
  }

  async #loadIndexedPartitionInternal(key: PartitionKey): Promise<IndexedPartition> {
    const targetPath = getPartitionFilePath(this.dataDir, key)
    const cacheKey = serializePartitionKey(key)
    await assertNotRestoreInProgress(this.dataDir)

    let st
    try {
      st = await lstat(targetPath, { bigint: true })
    } catch (err) {
      const code = getErrorCode(err)
      if (code === 'ENOENT') {
        const cached = this.#getCacheLru(cacheKey)
        if (cached && !cached.existedOnDisk) {
          return cached.indexed
        }
        this.#partitionCache.delete(cacheKey)
        const empty = createEmptyPartitionState(key)
        const indexed = buildIndexedPartition(key, empty)
        this.#setCacheLru(cacheKey, { existedOnDisk: false, indexed })
        return indexed
      }
      throw new StoreError(
        'io_error',
        `Failed to stat partition ${targetPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    const cached = this.#getCacheLru(cacheKey)
    let rawBuf: Buffer | undefined

    if (
      cached &&
      cached.existedOnDisk &&
      cached.ino === st.ino &&
      cached.size === st.size &&
      cached.mtimeNs === st.mtimeNs &&
      cached.ctimeNs === st.ctimeNs
    ) {
      if (Date.now() - cached.cachedAtWallMs >= SAME_TICK_VERIFY_WINDOW_MS) {
        return cached.indexed
      }
      try {
        rawBuf = await readFile(targetPath)
      } catch (err) {
        const code = getErrorCode(err)
        this.#partitionCache.delete(cacheKey)
        if (code === 'ENOENT') {
          const empty = createEmptyPartitionState(key)
          const indexed = buildIndexedPartition(key, empty)
          this.#setCacheLru(cacheKey, { existedOnDisk: false, indexed })
          return indexed
        }
        throw new StoreError(
          'io_error',
          `Failed to read partition ${targetPath}: ${getErrorMessage(err)}`,
          { cause: err },
        )
      }
      const currentSha = createHash('sha256').update(rawBuf).digest('hex')
      if (currentSha === cached.sha256) {
        return cached.indexed
      }
    }

    if (!rawBuf) {
      try {
        rawBuf = await readFile(targetPath)
      } catch (err) {
        const code = getErrorCode(err)
        this.#partitionCache.delete(cacheKey)
        if (code === 'ENOENT') {
          const empty = createEmptyPartitionState(key)
          const indexed = buildIndexedPartition(key, empty)
          this.#setCacheLru(cacheKey, { existedOnDisk: false, indexed })
          return indexed
        }
        throw new StoreError(
          'io_error',
          `Failed to read partition ${targetPath}: ${getErrorMessage(err)}`,
          { cause: err },
        )
      }
    }

    const raw = rawBuf.toString('utf8')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      this.#partitionCache.delete(cacheKey)
      throw new StoreError(
        'corrupt_data',
        `Corrupt JSON in partition ${targetPath}: ${getErrorMessage(err)}`,
        { cause: err },
      )
    }

    let state: PartitionState
    try {
      state = validatePartitionState(parsed, key, 'corrupt_data')
    } catch (err) {
      this.#partitionCache.delete(cacheKey)
      throw err
    }

    const indexed = buildIndexedPartition(key, state)
    const sha256 = createHash('sha256').update(rawBuf).digest('hex')
    this.#setCacheLru(cacheKey, {
      existedOnDisk: true,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      sha256,
      cachedAtWallMs: Date.now(),
      indexed,
    })
    return indexed
  }

  async loadPartition(key: PartitionKey): Promise<PartitionState> {
    const indexed = await this.#loadIndexedPartitionInternal(key)
    return structuredClone(indexed.state)
  }

  async savePartition(key: PartitionKey, state: PartitionState): Promise<void> {
    const targetPath = getPartitionFilePath(this.dataDir, key)
    const validated = validatePartitionState(state, key, 'invalid_state')
    const detached = structuredClone(validated)

    await this.runExclusive(async () => {
      await assertNotRestoreInProgress(this.dataDir)
      await writeJsonAtomic(targetPath, detached, {
        validateParsed: (parsed) => {
          validatePartitionState(parsed, key, 'corrupt_data')
        },
        beforeReplace: this.#beforeReplace,
        onWriteStage: this.#onWriteStage,
        onReplaced: async (replacedTarget, serialized) => {
          await this.#publishCommittedPartitionToCache(key, detached, replacedTarget, serialized)
        },
        maxRenameRetries: this.#maxRenameRetries,
        renameRetryDelayMs: this.#renameRetryDelayMs,
      })
    })
  }

  async openReadSnapshot(
    keys: readonly PartitionKey[],
    options?: { readonly readAt?: string },
  ): Promise<ReadSnapshot> {
    const normalizedKeys: Array<{ readonly id: string; readonly key: PartitionKey }> = []
    const seen = new Set<string>()
    for (const k of keys) {
      const id = serializePartitionKey(k)
      if (!seen.has(id)) {
        seen.add(id)
        normalizedKeys.push({ id, key: normalizePartitionKey(k) })
      }
    }

    return await this.runExclusive(async () => {
      await assertNotRestoreInProgress(this.dataDir)
      const readAt = options?.readAt ?? new Date().toISOString()
      const registry = await this.loadRegistry()
      const views = new Map<string, PartitionReadView>()

      for (const item of normalizedKeys) {
        const indexed = await this.#loadIndexedPartitionInternal(item.key)
        views.set(item.id, indexed.readView)
      }

      let released = false

      return {
        readAt,
        registry,
        getPartition(lookupKey: PartitionKey): PartitionReadView | undefined {
          if (released) {
            throw new StoreError('invalid_state', 'Cannot read from a released ReadSnapshot')
          }
          const id = serializePartitionKey(lookupKey)
          return views.get(id)
        },
        release(): void {
          released = true
          views.clear()
        },
      }
    })
  }

  async transactPartition<T>(
    key: PartitionKey,
    decide: (
      view: PartitionTxLookup,
      aux: BoundTxAux,
    ) => Promise<PartitionTxDecision<T>> | PartitionTxDecision<T>,
    options?: { readonly preloadPersonalActorId?: string },
  ): Promise<T> {
    const targetPath = getPartitionFilePath(this.dataDir, key)
    const preloadActorId =
      options?.preloadPersonalActorId !== undefined
        ? assertValidPartitionId(options.preloadPersonalActorId, 'actor_id')
        : undefined

    return await this.runExclusive(async () => {
      await assertNotRestoreInProgress(this.dataDir)
      const registry = await this.loadRegistry()
      const indexed = await this.#loadIndexedPartitionInternal(key)

      const personalViews = new Map<string, PartitionReadView>()
      if (key.space === 'personal') {
        personalViews.set(key.actor_id, indexed.readView)
      }
      if (preloadActorId !== undefined && !personalViews.has(preloadActorId)) {
        const personalIndexed = await this.#loadIndexedPartitionInternal({
          space: 'personal',
          actor_id: preloadActorId,
        })
        personalViews.set(preloadActorId, personalIndexed.readView)
      }

      const aux: BoundTxAux = {
        registry,
        isProjectRegistered(projectId: string): boolean {
          return (
            typeof projectId === 'string' &&
            projectId.length > 0 &&
            Object.hasOwn(registry.projects, projectId)
          )
        },
        getPersonalView(actorId: string): PartitionReadView | undefined {
          return personalViews.get(actorId)
        },
      }

      const decision = await decide(indexed.txView, aux)
      if (!decision.commit) {
        return decision.value
      }

      const nextState = applyPartitionMutation(indexed.state, decision.mutation)
      validatePartitionState(nextState, key, 'invalid_state')

      await writeJsonAtomic(targetPath, nextState, {
        validateParsed: (parsed) => {
          validatePartitionState(parsed, key, 'corrupt_data')
        },
        beforeReplace: this.#beforeReplace,
        onWriteStage: this.#onWriteStage,
        onReplaced: async (replacedTarget, serialized) => {
          await this.#publishCommittedPartitionToCache(key, nextState, replacedTarget, serialized)
        },
        maxRenameRetries: this.#maxRenameRetries,
        renameRetryDelayMs: this.#renameRetryDelayMs,
      })

      return decision.value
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
        onWriteStage: this.#onWriteStage,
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
      if (code === 'ENOENT' || code !== undefined && code === 'ENOTDIR') {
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

export type { OperationReceipt, OwnerActionReceipt, ProposalEntry, RecordEntry }
