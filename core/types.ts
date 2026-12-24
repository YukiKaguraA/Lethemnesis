/**
 * Lethemnesis v0.1 shared domain types, constants, and cross-module contracts.
 *
 * All enumerations are defined as erasable `as const` tuples + union types
 * for Node.js native TypeScript execution (`erasableSyntaxOnly: true`).
 */

export const SCHEMA_VERSION = '0.1' as const

export const SPACES = ['global', 'project', 'personal'] as const
export type Space = (typeof SPACES)[number]

export const KINDS = [
  'progress',
  'observation',
  'hypothesis',
  'experience',
  'episode',
  'decision',
  'preference',
  'deployment',
  'acceptance',
] as const
export type RecordKind = (typeof KINDS)[number]

export const STAGES = [
  'general',
  'planned',
  'implemented',
  'tested',
  'deployed',
  'accepted',
] as const
export type RecordStage = (typeof STAGES)[number]

export const STATUSES = [
  'normal',
  'pending',
  'confirmed',
  'rejected',
  'superseded',
  'withdrawn',
] as const
export type RecordStatus = (typeof STATUSES)[number]

export const RECORD_LIFECYCLE_STATUSES = [
  'normal',
  'confirmed',
  'superseded',
  'withdrawn',
] as const
export type RecordLifecycleStatus = (typeof RECORD_LIFECYCLE_STATUSES)[number]

export const ACTIVE_STATUSES = ['normal', 'confirmed'] as const
export type ActiveRecordStatus = (typeof ACTIVE_STATUSES)[number]

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

export const RISK_REASONS = [
  'global_change',
  'decision_change',
  'long_term_preference',
  'prod_status',
  'formal_revision',
  'scope_upgrade',
] as const
export type RiskReason = (typeof RISK_REASONS)[number]

export const PROPOSE_STATUSES = [
  'recorded',
  'pending',
  'duplicate',
  'needs_input',
  'conflict',
] as const
export type ProposeStatus = (typeof PROPOSE_STATUSES)[number]

export const PRODUCERS = ['agent_direct'] as const
export type Producer = (typeof PRODUCERS)[number]

export const RESERVED_PRODUCERS = [
  'human',
  'sidecar_extractor',
  'dream',
] as const
export type ReservedProducer = (typeof RESERVED_PRODUCERS)[number]

export const RESERVED_KINDS = ['diary'] as const
export type ReservedKind = (typeof RESERVED_KINDS)[number]

export const RESERVED_STATUSES = ['archived'] as const
export type ReservedStatus = (typeof RESERVED_STATUSES)[number]

export const FORBIDDEN_CALLER_FIELDS = [
  'actor_id',
  'host',
  'instance',
  'producer',
  'approved',
  'reviewer',
  'source_cursor',
  'seed',
] as const
export type ForbiddenCallerField = (typeof FORBIDDEN_CALLER_FIELDS)[number]

export const CONFLICT_CODES = [
  'operation_payload_mismatch',
  'revision_mismatch',
  'not_author',
  'formal_conclusion_exists',
  'record_already_withdrawn',
  'stale_candidate_rev',
  'stale_target_rev',
  'proposal_already_resolved',
  'mutually_exclusive_batch',
] as const
export type ConflictCode = (typeof CONFLICT_CODES)[number]

export const CHANGE_ACTIONS = ['withdraw'] as const
export type ChangeAction = (typeof CHANGE_ACTIONS)[number]

export const REVIEW_ACTIONS = ['approve', 'reject', 'defer'] as const
export type ReviewAction = (typeof REVIEW_ACTIONS)[number]

export const REVIEW_OUTCOMES = [
  'approved',
  'rejected',
  'deferred',
  'conflict',
  'not_found',
] as const
export type ReviewOutcome = (typeof REVIEW_OUTCOMES)[number]

export const ERROR_CODES = [
  'unbound',
  'unavailable',
  'needs_input',
  'storage_error',
  'invalid_request',
] as const
export type ErrorCode = (typeof ERROR_CODES)[number]

/**
 * Allowed `(kind, stage)` combinations in v0.1.
 * Note: `episode` is additionally restricted to `space === 'personal'`.
 */
export const ALLOWED_STAGES_BY_KIND: Readonly<Record<RecordKind, readonly RecordStage[]>> = {
  deployment: ['deployed'],
  acceptance: ['accepted'],
  preference: ['general', 'planned'],
  progress: ['general', 'planned', 'implemented', 'tested'],
  hypothesis: ['general', 'planned', 'implemented', 'tested'],
  observation: ['general', 'implemented', 'tested', 'deployed', 'accepted'],
  experience: ['general', 'implemented', 'tested', 'deployed', 'accepted'],
  episode: ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted'],
  decision: ['general', 'planned', 'implemented', 'tested', 'deployed', 'accepted'],
} as const

export const CONCLUSION_CATEGORIES = [
  'decision',
  'preference',
  'deployment',
  'acceptance',
  'formal_other',
] as const

/**
 * Formal conclusion category used in conclusion identity keys:
 * `(space, project_id?, topic, conditions, conclusion_category)`.
 *
 * Derivation rules (checked in exact priority order):
 * 1. `kind === 'decision'` -> `'decision'`
 * 2. `kind === 'preference'` -> `'preference'`
 * 3. `kind === 'deployment' || stage === 'deployed'` -> `'deployment'`
 * 4. `kind === 'acceptance' || stage === 'accepted'` -> `'acceptance'`
 * 5. Otherwise -> `'formal_other'`
 */
export type ConclusionCategory = (typeof CONCLUSION_CATEGORIES)[number]

export function deriveConclusionCategory(
  kind: RecordKind,
  stage: RecordStage,
): ConclusionCategory {
  if (kind === 'decision') return 'decision'
  if (kind === 'preference') return 'preference'
  if (kind === 'deployment' || stage === 'deployed') return 'deployment'
  if (kind === 'acceptance' || stage === 'accepted') return 'acceptance'
  return 'formal_other'
}

/**
 * Entry-bound actor/host context injected by the host adapter (never caller-supplied).
 *
 * `bound_project_id`:
 * - `string`: entry is bound to this registered project ID; mismatched project targets fail with `unbound`.
 * - `null`: workspace is explicitly unbound; project targets fail with `unbound` while `global`/`personal` remain usable.
 * - `undefined`: no entry-level project restriction applied at this layer.
 */
export interface BindingContext {
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly producer: Producer
  readonly bound_project_id?: string | null
}

export interface GlobalTarget {
  readonly space: 'global'
}

export interface ProjectTarget {
  readonly space: 'project'
  readonly project_id: string
}

export interface PersonalTarget {
  readonly space: 'personal'
  readonly project_id?: string
}

export type Target = GlobalTarget | ProjectTarget | PersonalTarget

export type ConditionValue = string | number | boolean

export interface Conditions {
  readonly environment?: string
  readonly build?: string
  readonly branch?: string
  readonly version?: string
  readonly [key: string]: ConditionValue | undefined
}

export interface RecordRef {
  readonly id: string
  readonly rev: number
}

export interface ChangeInput {
  readonly kind: RecordKind
  readonly stage: RecordStage
  readonly topic: string
  readonly text: string
  readonly basis: string
  readonly root_source_ids: readonly string[]
  readonly conditions?: Conditions
  readonly replaces?: RecordRef
  readonly next_step?: string
  readonly linked_event_id?: string
  readonly excerpt_of?: RecordRef
  readonly action?: ChangeAction
  readonly participants?: readonly string[]
  readonly event_time?: string
  readonly firsthand?: boolean
}

/**
 * Persisted proposal change payload with private `excerpt_of` locator stripped.
 * Shared records and proposals must never store or expose personal record IDs or locators.
 */
export type SanitizedChange = Omit<ChangeInput, 'excerpt_of'>

export interface ContributorEntry {
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly producer: Producer
  readonly basis: string
  readonly root_source_ids: readonly string[]
  readonly timestamp: string
}

export interface RecordEntry {
  readonly id: string
  readonly rev: number
  readonly space: Space
  readonly project_id?: string
  readonly owner_actor_id?: string
  readonly kind: RecordKind
  readonly stage: RecordStage
  readonly status: RecordLifecycleStatus
  readonly topic: string
  readonly conditions: Conditions
  readonly conclusion_category?: ConclusionCategory
  readonly conclusion_key?: string
  readonly text: string
  readonly basis: string
  readonly supporting_bases: readonly string[]
  readonly root_source_ids: readonly string[]
  readonly next_step?: string
  readonly linked_event_id?: string
  readonly replaces?: RecordRef
  readonly scope_upgraded?: boolean
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly producer: Producer
  readonly created_at: string
  readonly updated_at: string
  readonly contributors: readonly ContributorEntry[]
  readonly participants?: readonly string[]
  readonly event_time?: string
  readonly firsthand?: boolean
  readonly operation_id: string
  readonly proposal_id?: string
  readonly confirmed_at?: string
  readonly reviewer?: string
  readonly review_note?: string
  readonly superseded_by?: RecordRef
  readonly superseded_at?: string
  readonly supersede_reason?: string
  readonly withdrawn_at?: string
  readonly withdrawn_by?: string
  readonly withdrawn_reason?: string
  readonly withdrawal_proposal_id?: string
}

export interface ProposalEntry {
  readonly id: string
  readonly candidate_rev: number
  readonly status: ProposalStatus
  readonly space: Space
  readonly project_id?: string
  readonly owner_actor_id?: string
  readonly target_record_id?: string
  readonly target_expected_rev?: number
  readonly conclusion_category: ConclusionCategory
  readonly conclusion_key?: string
  readonly change: SanitizedChange
  readonly scope_upgraded: boolean
  readonly reasons: readonly RiskReason[]
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly producer: Producer
  readonly operation_id: string
  readonly created_at: string
  readonly updated_at: string
  readonly supporting_bases: readonly string[]
  readonly contributors: readonly ContributorEntry[]
  readonly reviewed_at?: string
  readonly reviewer?: string
  readonly review_note?: string
  readonly resulting_record_id?: string
  readonly resulting_rev?: number
}

export interface ProposeResult {
  readonly status: ProposeStatus
  readonly id?: string
  readonly rev?: number
  readonly candidate_rev?: number
  readonly reasons: readonly RiskReason[]
  readonly review_url?: string
  readonly message?: string
  readonly conflict_code?: ConflictCode
  readonly existing_id?: string
  readonly expected_rev?: number
  readonly current_rev?: number
  readonly missing_fields?: readonly string[]
}

export interface ErrorResult<C extends ErrorCode = ErrorCode> {
  readonly error: C
  readonly message?: string
}

export interface OperationReceipt {
  readonly operation_id: string
  readonly actor_id: string
  readonly host: string
  readonly instance: string
  readonly payload_hash: string
  readonly result: ProposeResult
  readonly recorded_at: string
}

export interface PartitionState {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly space: Space
  readonly project_id?: string
  readonly owner_actor_id?: string
  readonly next_record_seq: number
  readonly next_proposal_seq: number
  readonly records: readonly RecordEntry[]
  readonly proposals: readonly ProposalEntry[]
  readonly operations: Readonly<Record<string, OperationReceipt>>
}

export type PartitionKey =
  | { readonly space: 'global' }
  | { readonly space: 'project'; readonly project_id: string }
  | { readonly space: 'personal'; readonly actor_id: string }

export interface RiskInput {
  readonly kind: string
  readonly stage: string
  readonly space: string
  readonly mutatesFormal: boolean
  readonly widensScope: boolean
}

export interface PersonalRecordLookupResult {
  readonly record: RecordEntry
}

export type PersonalRecordLookup = (
  ref: RecordRef,
  actorId: string,
) => PersonalRecordLookupResult | undefined

export interface ProposeOptions {
  readonly now: string
  readonly reviewBaseUrl?: string
  readonly lookupPersonalRecord?: PersonalRecordLookup
  readonly projectRegistered?: boolean
}

export interface ProposeTransition {
  readonly state: PartitionState
  readonly result: ProposeResult | ErrorResult<'unbound'>
  readonly mutated: boolean
}

export interface ReviewDecisionInput {
  readonly proposal_id: string
  readonly action: ReviewAction
  readonly expected_candidate_rev: number
  readonly expected_target_rev?: number | null
  readonly reviewer: string
  readonly note?: string
}

export interface ReviewDecisionResult {
  readonly ok: boolean
  readonly outcome: ReviewOutcome
  readonly proposal_id: string
  readonly partition_key?: PartitionKey
  readonly space?: Space
  readonly project_id?: string
  readonly topic?: string
  readonly candidate_rev?: number
  readonly record_id?: string
  readonly record_rev?: number
  readonly conflict_code?: ConflictCode
  readonly existing_id?: string
  readonly expected_rev?: number
  readonly current_rev?: number
  readonly message?: string
}

export interface ReviewTransition {
  readonly state: PartitionState
  readonly result: ReviewDecisionResult
  readonly mutated: boolean
}

export interface BatchReviewResult {
  readonly ok: boolean
  readonly results: readonly ReviewDecisionResult[]
  readonly conflict_code?: ConflictCode
  readonly message?: string
}

export interface BatchReviewTransition {
  readonly state: PartitionState
  readonly result: BatchReviewResult
  readonly mutated: boolean
}

export interface SeedRecordInput {
  readonly id: string
  readonly rev?: number
  readonly kind: RecordKind
  readonly stage: RecordStage
  readonly topic: string
  readonly text: string
  readonly basis: string
  readonly root_source_ids: readonly string[]
  readonly conditions?: Conditions
  readonly next_step?: string
  readonly actor_id?: string
  readonly host?: string
  readonly instance?: string
  readonly reviewer?: string
  readonly confirmed_at?: string
}

export interface RecordSummary {
  readonly id: string
  readonly rev: number
  readonly space: Space
  readonly project_id?: string
  readonly kind: RecordKind
  readonly stage: RecordStage
  readonly status: RecordLifecycleStatus
  readonly topic: string
  readonly conditions: Conditions
  readonly conclusion_category?: ConclusionCategory
  readonly text: string
  readonly next_step?: string
  readonly timestamp: string
  readonly actor_id: string
  readonly producer: Producer
  readonly basis: string
  readonly supporting_bases?: readonly string[]
  readonly root_source_ids: readonly string[]
  readonly uncertain: boolean
  readonly contradiction_hint?: string
}

export interface RecordDetail extends RecordSummary {
  readonly host: string
  readonly instance: string
  readonly created_at: string
  readonly updated_at: string
  readonly replaces?: RecordRef
  readonly superseded_by?: RecordRef
  readonly superseded_at?: string
  readonly supersede_reason?: string
  readonly confirmed_at?: string
  readonly reviewer?: string
  readonly review_note?: string
  readonly linked_event_id?: string
  readonly scope_upgraded?: boolean
  readonly contributors: readonly ContributorEntry[]
  readonly participants?: readonly string[]
  readonly event_time?: string
  readonly firsthand?: boolean
  readonly source_status: 'available' | 'unverifiable'
  readonly source_warning?: string
  readonly available_revs?: readonly number[]
}

export interface BriefResult {
  readonly lines: readonly string[]
  readonly text: string
}

export interface RecentSearchQuery {
  readonly mode: 'recent'
}

export type SearchQuery = string | RecentSearchQuery

export interface SearchResult {
  readonly items: readonly RecordSummary[]
}

export interface GetResult {
  readonly item: RecordDetail
}

export interface ProjectRegistryEntry {
  readonly project_id: string
  readonly display_name?: string
  readonly paths: readonly string[]
  readonly created_at: string
  readonly updated_at: string
}

export interface ProjectRegistry {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly projects: Readonly<Record<string, ProjectRegistryEntry>>
}

export interface ExportScopeSelection {
  readonly project_id?: string
  readonly include_global?: boolean
  readonly include_personal_actor_id?: string
}

export interface ExportedProjectMeta {
  readonly project_id: string
  readonly display_name?: string
}

export interface ExportBundle {
  readonly schema_version: typeof SCHEMA_VERSION
  readonly exported_at: string
  readonly scopes: {
    readonly global: boolean
    readonly project_ids: readonly string[]
    readonly personal_actor_ids: readonly string[]
  }
  readonly projects: readonly ExportedProjectMeta[]
  readonly partitions: {
    readonly global?: PartitionState
    readonly projects: Readonly<Record<string, PartitionState>>
    readonly personal: Readonly<Record<string, PartitionState>>
  }
}

export interface RestoreBindingInput {
  readonly project_paths?: Readonly<Record<string, readonly string[]>>
}

export interface RestoreResult {
  readonly ok: boolean
  readonly restored_partitions: readonly PartitionKey[]
  readonly project_ids: readonly string[]
  readonly requires_rebinding: boolean
  readonly message?: string
}

export interface StorePort {
  readonly dataDir: string
  loadPartition(key: PartitionKey): Promise<PartitionState>
  savePartition(key: PartitionKey, state: PartitionState): Promise<void>
  listPartitions(): Promise<readonly PartitionKey[]>
  loadRegistry(): Promise<ProjectRegistry>
  saveRegistry(registry: ProjectRegistry): Promise<void>
  resolveProjectByPath(dirPath: string): Promise<ProjectRegistryEntry | undefined>
  hasProject(projectId: string): Promise<boolean>
  runExclusive<T>(fn: () => Promise<T>): Promise<T>
}

export interface SourceVerificationResult {
  readonly verifiable: boolean
  readonly warning?: string
}

export type SourceVerifier = (
  basis: string,
  rootSourceIds: readonly string[],
) => SourceVerificationResult

export interface ReadContext {
  readonly binding: BindingContext
  readonly globalState: PartitionState
  readonly projectState?: PartitionState
  readonly personalState?: PartitionState
  readonly projectRegistered?: boolean
  readonly sourceVerifier?: SourceVerifier
}

export interface ReadModule {
  search(
    ctx: ReadContext,
    target: Target,
    query: SearchQuery,
  ): SearchResult | ErrorResult<'unbound' | 'needs_input'>
  get(
    ctx: ReadContext,
    target: Target,
    id: string,
    rev?: number,
  ): GetResult | ErrorResult<'unavailable' | 'unbound'>
}

export interface BriefModule {
  brief(
    ctx: ReadContext,
    target: Target,
  ): BriefResult | ErrorResult<'unbound'>
}

export type BundleValidationResult =
  | { readonly ok: true; readonly bundle: ExportBundle }
  | { readonly ok: false; readonly message: string }

export interface TransferModule {
  exportBundle(
    store: StorePort,
    selection: ExportScopeSelection,
    now: string,
  ): Promise<ExportBundle>
  validateBundle(bundle: unknown): BundleValidationResult
  restoreBundle(
    targetDataDir: string,
    bundle: unknown,
    options?: {
      readonly bindings?: RestoreBindingInput
      readonly now?: string
    },
  ): Promise<RestoreResult>
}
