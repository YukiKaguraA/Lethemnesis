import { createHash } from 'node:crypto'
import {
  SCHEMA_VERSION,
  deriveConclusionCategory,
} from './types.ts'
import type {
  AffectedWorkingPlanSummary,
  BatchReviewOptions,
  BatchReviewTransition,
  BindingContext,
  ChangeInput,
  CompetingProposalSummary,
  ContributorEntry,
  CorrectedFromRef,
  CurrentReviewStatus,
  OperationReceipt,
  OwnerActionReceipt,
  OwnerActionType,
  OwnerCorrectInput,
  OwnerGovernanceTransition,
  OwnerImpactInput,
  OwnerImpactPreview,
  OwnerImpactResult,
  OwnerPatch,
  OwnerPinInput,
  OwnerReopenInput,
  OwnerWithdrawInput,
  PartitionKey,
  PartitionState,
  PinAuditEvent,
  ProposalEntry,
  ProposeOptions,
  ProposeResult,
  ProposeTransition,
  RecordEntry,
  ReopenedReviewStatus,
  ReviewDecisionInput,
  ReviewDecisionResult,
  ReviewTransition,
  SeedRecordInput,
  Space,
  Target,
} from './types.ts'
import {
  MINIMAL_PROPOSE_EXAMPLE,
  MINIMAL_WORKING_PLAN_CONCLUDE_EXAMPLE,
  MINIMAL_WORKING_PLAN_EXAMPLE,
  MINIMAL_WORKING_PLAN_RESUME_EXAMPLE,
  canonicalizeJson,
  deduplicateStrings,
  deriveWorkingPlanState,
  detectRejectedContent,
  hashOperationPayload,
  isExplicitBlockerEventRecord,
  isFormalCategoryWrite,
  isValidUtcTimestamp,
  isVerifiedMainSession,
  isWriteBlockedSession,
  makeBlockerGroupKey,
  makeConclusionKey,
  makeEquivalenceKey,
  makeOperationKey,
  makeWorkingPlanKey,
  makeWriteNeedsInput,
  normalizeConditions,
  normalizeLineEndings,
  parseUtcTimestampMs,
  reasons,
  validateBinding,
  validateChangeInput,
  validateTarget,
} from './policy.ts'

export { deriveWorkingPlanState }

export function createEmptyPartitionState(key: PartitionKey): PartitionState {
  if (key.space === 'project') {
    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: key.project_id,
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
    return {
      schema_version: SCHEMA_VERSION,
      space: 'personal',
      owner_actor_id: key.actor_id,
      partition_rev: 1,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
      owner_actions: {},
    }
  }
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

function targetFromPartitionState(state: PartitionState, projectIdOverride?: string): Target {
  if (state.space === 'project') {
    return { space: 'project', project_id: state.project_id ?? '' }
  }
  if (state.space === 'personal') {
    return projectIdOverride !== undefined
      ? { space: 'personal', project_id: projectIdOverride }
      : { space: 'personal' }
  }
  return { space: 'global' }
}

/**
 * Test-only helper simulating an owner-confirmed seed record (e.g., `examples/handoff.json`).
 * Never exposed to MCP tools or callable via `propose`.
 */
export function seedConfirmedRecordForTest(
  state: PartitionState,
  seed: SeedRecordInput,
  now: string,
): PartitionState {
  const id = seed.id.trim()
  const rev = seed.rev ?? 1
  if (id.length === 0 || !Number.isInteger(rev) || rev < 1) {
    throw new Error('Invalid seed id or rev')
  }
  if (state.records.some((r) => r.id === id && r.rev === rev)) {
    throw new Error(`Duplicate seeded record ${id}@${rev}`)
  }

  const conditions = normalizeConditions(seed.conditions)
  const category = deriveConclusionCategory(seed.kind, seed.stage)
  const target = targetFromPartitionState(state)
  const isFormalSeed = isFormalCategoryWrite(state.space, seed.kind, seed.stage)
  const conclusionKey = isFormalSeed
    ? makeConclusionKey(target, seed.topic, conditions, category)
    : undefined
  const roots = deduplicateStrings(seed.root_source_ids)
  if (roots.length === 0) {
    throw new Error('Seed record requires non-empty root_source_ids')
  }

  const actorId = seed.actor_id?.trim() || 'seed-actor'
  const host = seed.host?.trim() || 'test-harness'
  const instance = seed.instance?.trim() || 'seed'
  const basis = normalizeLineEndings(seed.basis).trim()
  const confirmedAt = seed.confirmed_at ?? now

  const entry: RecordEntry = {
    id,
    rev,
    space: state.space,
    ...(state.project_id !== undefined ? { project_id: state.project_id } : {}),
    ...(state.owner_actor_id !== undefined ? { owner_actor_id: state.owner_actor_id } : {}),
    kind: seed.kind,
    stage: seed.stage,
    status: 'confirmed',
    topic: seed.topic.trim(),
    conditions,
    conclusion_category: category,
    ...(conclusionKey !== undefined ? { conclusion_key: conclusionKey } : {}),
    text: normalizeLineEndings(seed.text).trim(),
    basis,
    supporting_bases: [],
    root_source_ids: roots,
    ...(seed.next_step ? { next_step: normalizeLineEndings(seed.next_step).trim() } : {}),
    actor_id: actorId,
    host,
    instance,
    producer: 'agent_direct',
    created_at: now,
    updated_at: now,
    contributors: [
      {
        actor_id: actorId,
        host,
        instance,
        producer: 'agent_direct',
        basis,
        root_source_ids: roots,
        timestamp: now,
      },
    ],
    operation_id: `seed:${id}@${rev}`,
    confirmed_at: confirmedAt,
    reviewer: seed.reviewer?.trim() || 'test-owner',
  }

  return {
    ...state,
    records: [...state.records, entry],
  }
}

function findLatestRevision(records: readonly RecordEntry[], id: string): RecordEntry | undefined {
  let latest: RecordEntry | undefined
  for (const rec of records) {
    if (rec.id !== id) continue
    if (!latest || rec.rev > latest.rev) {
      latest = rec
    }
  }
  return latest
}

function findLatestWorkingPlanByKey(
  records: readonly RecordEntry[],
  projectId: string,
  workingPlanKey: string,
): RecordEntry | undefined {
  let latest: RecordEntry | undefined
  for (const rec of records) {
    if (rec.kind !== 'working_plan') continue
    const recKey =
      rec.working_plan_key ?? makeWorkingPlanKey(projectId, rec.topic, rec.conditions)
    if (recKey !== workingPlanKey) continue
    if (!latest || rec.rev > latest.rev) {
      latest = rec
    }
  }
  return latest
}

function findActiveConfirmedByConclusionKey(
  records: readonly RecordEntry[],
  conclusionKey: string,
  excludeRecordId?: string,
): RecordEntry | undefined {
  for (const rec of records) {
    if (rec.status !== 'confirmed') continue
    if (excludeRecordId !== undefined && rec.id === excludeRecordId) continue
    if (rec.conclusion_key === conclusionKey) return rec
  }
  return undefined
}

function allocateRecordId(state: PartitionState): { readonly id: string; readonly nextSeq: number } {
  const used = new Set(state.records.map((r) => r.id))
  let seq = state.next_record_seq
  while (used.has(`R${seq}`)) {
    seq++
  }
  return { id: `R${seq}`, nextSeq: seq + 1 }
}

function allocateProposalId(state: PartitionState): { readonly id: string; readonly nextSeq: number } {
  const used = new Set(state.proposals.map((p) => p.id))
  let seq = state.next_proposal_seq
  while (used.has(`P${seq}`)) {
    seq++
  }
  return { id: `P${seq}`, nextSeq: seq + 1 }
}

function allocateOwnerActionId(state: PartitionState): string {
  const used = new Set(Object.values(state.owner_actions).map((oa) => oa.owner_action_id))
  let seq = used.size + 1
  while (used.has(`W${seq}`)) {
    seq++
  }
  return `W${seq}`
}

export function makeOwnerActionKey(reviewer: string, ownerOperationId: string): string {
  return JSON.stringify([reviewer.trim(), ownerOperationId.trim()])
}

export function hashOwnerActionPayload(action: OwnerActionType, payload: unknown): string {
  const canonical = canonicalizeJson({ action, payload })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export interface ProposalReviewUrlPartition {
  readonly space: Space
  readonly project_id?: string
  readonly owner_actor_id?: string
}

export function buildProposalReviewUrl(
  reviewBaseUrl: string | undefined,
  partition: ProposalReviewUrlPartition,
  proposalId: string,
): string | undefined {
  if (!reviewBaseUrl) return undefined
  const base = reviewBaseUrl.trim().replace(/\/+$/, '')
  if (base.length === 0) return undefined
  const encodedProposal = encodeURIComponent(proposalId)
  if (partition.space === 'project') {
    if (!partition.project_id) return undefined
    return `${base}/?space=project&project_id=${encodeURIComponent(partition.project_id)}&proposal=${encodedProposal}`
  }
  if (partition.space === 'personal') {
    if (!partition.owner_actor_id) return undefined
    return `${base}/?space=personal&actor_id=${encodeURIComponent(partition.owner_actor_id)}&proposal=${encodedProposal}`
  }
  return `${base}/?space=global&proposal=${encodedProposal}`
}

function stripEphemeralProposeFields(result: ProposeResult): ProposeResult {
  if (result.review_url === undefined && result.current_review === undefined) {
    return result
  }
  const { review_url: _ephemeralUrl, current_review: _ephemeralReview, ...portable } = result
  return portable
}

function findDirectReopenedSuccessor(
  proposals: readonly ProposalEntry[],
  sourceProposalId: string,
): ProposalEntry | undefined {
  return proposals.find((p) => p.reopened_from?.proposal_id === sourceProposalId)
}

function findTerminalReopenedSuccessor(
  proposals: readonly ProposalEntry[],
  sourceProposalId: string,
): ProposalEntry | undefined {
  const visited = new Set<string>([sourceProposalId])
  let cur = findDirectReopenedSuccessor(proposals, sourceProposalId)
  let terminal: ProposalEntry | undefined
  while (cur !== undefined && !visited.has(cur.id)) {
    visited.add(cur.id)
    terminal = cur
    cur = findDirectReopenedSuccessor(proposals, cur.id)
  }
  return terminal
}

function buildCurrentReviewStatus(
  state: PartitionState,
  proposal: ProposalEntry,
  reviewBaseUrl: string | undefined,
  partitionInfo: ProposalReviewUrlPartition,
): CurrentReviewStatus {
  const findResultingRec = (p: ProposalEntry): RecordEntry | undefined => {
    if (p.resulting_record_id === undefined || p.resulting_rev === undefined) return undefined
    return state.records.find(
      (r) => r.id === p.resulting_record_id && r.rev === p.resulting_rev,
    )
  }

  const origResulting = proposal.status === 'approved' ? findResultingRec(proposal) : undefined
  const terminalReopened = findTerminalReopenedSuccessor(state.proposals, proposal.id)

  let reopenedAs: ReopenedReviewStatus | undefined
  if (terminalReopened) {
    const termResulting =
      terminalReopened.status === 'approved' ? findResultingRec(terminalReopened) : undefined
    const termReviewUrl =
      terminalReopened.status === 'pending'
        ? buildProposalReviewUrl(reviewBaseUrl, partitionInfo, terminalReopened.id)
        : undefined
    reopenedAs = {
      proposal_id: terminalReopened.id,
      candidate_rev: terminalReopened.candidate_rev,
      status: terminalReopened.status,
      ...(terminalReopened.reviewed_at ? { reviewed_at: terminalReopened.reviewed_at } : {}),
      ...(terminalReopened.status === 'approved' &&
      terminalReopened.resulting_record_id !== undefined &&
      terminalReopened.resulting_rev !== undefined
        ? {
            resulting_ref: {
              id: terminalReopened.resulting_record_id,
              rev: terminalReopened.resulting_rev,
            },
            ...(termResulting ? { resulting_status: termResulting.status } : {}),
          }
        : {}),
      ...(termReviewUrl ? { review_url: termReviewUrl } : {}),
    }
  }

  return {
    proposal_id: proposal.id,
    candidate_rev: proposal.candidate_rev,
    status: proposal.status,
    ...(proposal.reviewed_at ? { reviewed_at: proposal.reviewed_at } : {}),
    ...(proposal.status === 'approved' &&
    proposal.resulting_record_id !== undefined &&
    proposal.resulting_rev !== undefined
      ? {
          resulting_ref: {
            id: proposal.resulting_record_id,
            rev: proposal.resulting_rev,
          },
          ...(origResulting ? { resulting_status: origResulting.status } : {}),
        }
      : {}),
    ...(reopenedAs ? { reopened_as: reopenedAs } : {}),
  }
}

function mergeSourcesAndBases(
  existingRoots: readonly string[],
  existingBasis: string,
  existingSupportingBases: readonly string[],
  existingContributors: readonly ContributorEntry[],
  incomingRoots: readonly string[],
  incomingBasis: string,
  incomingContributor: ContributorEntry,
): {
  readonly root_source_ids: readonly string[]
  readonly supporting_bases: readonly string[]
  readonly contributors: readonly ContributorEntry[]
  readonly evidenceChanged: boolean
  readonly contributorAdded: boolean
} {
  const rootSet = new Set(existingRoots)
  const mergedRoots = [...existingRoots]
  let evidenceChanged = false

  for (const root of incomingRoots) {
    if (!rootSet.has(root)) {
      rootSet.add(root)
      mergedRoots.push(root)
      evidenceChanged = true
    }
  }

  const mergedSupporting = [...existingSupportingBases]
  if (incomingBasis !== existingBasis && !existingSupportingBases.includes(incomingBasis)) {
    mergedSupporting.push(incomingBasis)
    evidenceChanged = true
  }

  const alreadyRecordedContributor = existingContributors.some(
    (c) =>
      c.actor_id === incomingContributor.actor_id &&
      c.host === incomingContributor.host &&
      c.instance === incomingContributor.instance &&
      c.basis === incomingContributor.basis &&
      c.root_source_ids.length === incomingContributor.root_source_ids.length &&
      c.root_source_ids.every((r, idx) => r === incomingContributor.root_source_ids[idx]),
  )

  const mergedContributors = alreadyRecordedContributor
    ? existingContributors
    : [...existingContributors, incomingContributor]

  return {
    root_source_ids: mergedRoots,
    supporting_bases: mergedSupporting,
    contributors: mergedContributors,
    evidenceChanged,
    contributorAdded: !alreadyRecordedContributor,
  }
}

function commitAgentMutation(
  state: PartitionState,
  opKey: string,
  binding: BindingContext,
  operationId: string,
  payloadHash: string,
  result: ProposeResult,
  now: string,
): PartitionState {
  const receipt: OperationReceipt = {
    operation_id: operationId,
    actor_id: binding.actor_id,
    host: binding.host,
    instance: binding.instance,
    payload_hash: payloadHash,
    result: stripEphemeralProposeFields(result),
    recorded_at: now,
  }
  return {
    ...state,
    partition_rev: state.partition_rev + 1,
    operations: {
      ...state.operations,
      [opKey]: receipt,
    },
  }
}

/**
 * Pure state transition for `propose(target, change, operation_id)`.
 * Enforces the locked evaluation order with zero disk I/O and injected clock.
 */
export function reducePropose(
  state: PartitionState,
  rawBinding: BindingContext,
  rawTarget: Target,
  rawChange: ChangeInput | Record<string, unknown>,
  rawOperationId: string,
  options: ProposeOptions,
): ProposeTransition {
  // Step 1: Structure, binding & permission validation -> needs_input, unbound, or unavailable
  const bindingCheck = validateBinding(rawBinding)
  if (!bindingCheck.ok) {
    return { state, result: bindingCheck.result, mutated: false }
  }
  const binding = bindingCheck.binding

  if (typeof rawOperationId !== 'string' || rawOperationId.trim().length === 0) {
    return {
      state,
      result: makeWriteNeedsInput('operation_id must be a non-empty string', {
        fieldPath: 'operation_id',
        missingFields: ['operation_id'],
      }),
      mutated: false,
    }
  }
  const operationId = rawOperationId.trim()

  const targetCheck = validateTarget(rawTarget, binding, options)
  if (!targetCheck.ok) {
    return { state, result: targetCheck.result, mutated: false }
  }
  const target = targetCheck.target

  // Verify target matches partition state
  if (target.space === 'project') {
    if (state.space !== 'project' || state.project_id !== target.project_id) {
      return {
        state,
        result: { error: 'unbound', message: 'Target project does not match partition state' },
        mutated: false,
      }
    }
  } else if (target.space === 'global') {
    if (state.space !== 'global') {
      return {
        state,
        result: makeWriteNeedsInput('Target global does not match partition state', {
          fieldPath: 'target.space',
        }),
        mutated: false,
      }
    }
  } else {
    if (
      state.space !== 'personal' ||
      (state.owner_actor_id !== undefined && state.owner_actor_id !== binding.actor_id)
    ) {
      return {
        state,
        result: makeWriteNeedsInput('Personal partition does not match bound actor', {
          fieldPath: 'target.space',
        }),
        mutated: false,
      }
    }
  }

  const changeCheck = validateChangeInput(target, rawChange, binding, options)
  if (!changeCheck.ok) {
    return { state, result: changeCheck.result, mutated: false }
  }
  const { change, sanitizedChange, widensScope } = changeCheck.value

  // Session role & background/subagent write authority guard (D2 §2.2, H01)
  if (isWriteBlockedSession(binding)) {
    return {
      state,
      result: {
        error: 'unavailable',
        message: 'Background, worker, and subagent sessions are not permitted to propose writes',
      },
      mutated: false,
    }
  }

  if (sanitizedChange.kind === 'working_plan') {
    if (
      target.space !== 'project' ||
      typeof binding.bound_project_id !== 'string' ||
      binding.bound_project_id !== target.project_id
    ) {
      return {
        state,
        result: {
          error: 'unbound',
          message: 'working_plan writes require an explicitly bound project workspace',
        },
        mutated: false,
      }
    }
    if (!isVerifiedMainSession(binding)) {
      return {
        state,
        result: {
          error: 'unavailable',
          message: 'working_plan writes require a verified main session',
        },
        mutated: false,
      }
    }
  }

  const partitionInfo: ProposalReviewUrlPartition = {
    space: target.space,
    ...(target.space === 'project' ? { project_id: target.project_id } : {}),
    ...(target.space === 'personal'
      ? { owner_actor_id: state.owner_actor_id ?? binding.actor_id }
      : {}),
  }

  // Step 2: Operation replay check per (actor_id, host, instance)
  const opKey = makeOperationKey(binding, operationId)
  const payloadHash = hashOperationPayload(target, change)
  const existingReceipt = state.operations[opKey]
  if (existingReceipt) {
    if (existingReceipt.payload_hash === payloadHash) {
      const baseResult = stripEphemeralProposeFields(existingReceipt.result)
      if (
        baseResult.candidate_rev !== undefined &&
        typeof baseResult.id === 'string' &&
        baseResult.id.length > 0 &&
        (baseResult.status === 'pending' || baseResult.status === 'duplicate')
      ) {
        const origProposal = state.proposals.find((p) => p.id === baseResult.id)
        if (origProposal) {
          const currentReview = buildCurrentReviewStatus(
            state,
            origProposal,
            options.reviewBaseUrl,
            partitionInfo,
          )
          // D2 §5.3 & responses.schema.json: top-level review_url ONLY while original proposal is still pending
          const liveReviewUrl =
            currentReview.status === 'pending'
              ? buildProposalReviewUrl(options.reviewBaseUrl, partitionInfo, origProposal.id)
              : undefined
          return {
            state,
            result: {
              ...baseResult,
              current_review: currentReview,
              ...(liveReviewUrl ? { review_url: liveReviewUrl } : {}),
            },
            mutated: false,
          }
        }
        const fallbackReviewUrl = buildProposalReviewUrl(
          options.reviewBaseUrl,
          partitionInfo,
          baseResult.id,
        )
        return {
          state,
          result: fallbackReviewUrl ? { ...baseResult, review_url: fallbackReviewUrl } : baseResult,
          mutated: false,
        }
      }
      return { state, result: baseResult, mutated: false }
    }
    return {
      state,
      result: {
        status: 'conflict',
        reasons: [],
        conflict_code: 'operation_payload_mismatch',
        existing_id: existingReceipt.result.id,
        message: `operation_id "${operationId}" was already used with a different payload`,
      },
      mutated: false,
    }
  }

  const conditions = normalizeConditions(sanitizedChange.conditions)
  const contributor: ContributorEntry = {
    actor_id: binding.actor_id,
    host: binding.host,
    instance: binding.instance,
    producer: binding.producer,
    basis: sanitizedChange.basis,
    root_source_ids: sanitizedChange.root_source_ids,
    timestamp: options.now,
  }

  // Dedicated working_plan single-chain state machine (D2 §3.1)
  if (sanitizedChange.kind === 'working_plan' && target.space === 'project') {
    const workingPlanKey = makeWorkingPlanKey(target.project_id, sanitizedChange.topic, conditions)
    const existingChainHead = findLatestWorkingPlanByKey(
      state.records,
      target.project_id,
      workingPlanKey,
    )

    let targetPlanRecord: RecordEntry | undefined

    // Step 3 (working_plan): Single-chain & immutable key / revision verification
    if (!sanitizedChange.replaces) {
      if (existingChainHead) {
        const derived = deriveWorkingPlanState(existingChainHead, state.records, options.now)
        return {
          state,
          result: {
            status: 'conflict',
            reasons: [],
            conflict_code: 'working_plan_exists',
            existing_id: existingChainHead.id,
            current_rev: existingChainHead.rev,
            plan_state: derived.plan_state,
            message: `Working plan "${existingChainHead.id}@${existingChainHead.rev}" (${derived.plan_state}) already exists for this topic and conditions`,
          },
          mutated: false,
        }
      }
    } else {
      const latest = findLatestRevision(state.records, sanitizedChange.replaces.id)
      if (!latest) {
        return {
          state,
          result: {
            status: 'conflict',
            reasons: [],
            conflict_code: 'revision_mismatch',
            existing_id: sanitizedChange.replaces.id,
            expected_rev: sanitizedChange.replaces.rev,
            message: `Target working_plan "${sanitizedChange.replaces.id}" does not exist`,
          },
          mutated: false,
        }
      }
      if (latest.kind !== 'working_plan') {
        return {
          state,
          result: makeWriteNeedsInput(
            `Cannot replace ${latest.kind} record "${latest.id}" with working_plan`,
            {
              fieldPath: 'change.replaces',
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
          mutated: false,
        }
      }
      const latestWpKey =
        latest.working_plan_key ??
        makeWorkingPlanKey(target.project_id, latest.topic, latest.conditions)
      if (latestWpKey !== workingPlanKey) {
        const movedField =
          latest.topic.trim() !== sanitizedChange.topic.trim()
            ? 'change.topic'
            : 'change.conditions'
        return {
          state,
          result: makeWriteNeedsInput(
            `working_plan key (topic + conditions) is immutable on "${latest.id}"; conclude the old chain before opening a new key`,
            {
              fieldPath: movedField,
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
          mutated: false,
        }
      }
      if (latest.rev !== sanitizedChange.replaces.rev || latest.status === 'superseded') {
        return {
          state,
          result: {
            status: 'conflict',
            reasons: [],
            conflict_code: 'revision_mismatch',
            existing_id: latest.id,
            expected_rev: sanitizedChange.replaces.rev,
            current_rev: latest.rev,
            message: `Expected rev ${sanitizedChange.replaces.rev} does not match current rev ${latest.rev}`,
          },
          mutated: false,
        }
      }
      targetPlanRecord = latest
    }

    // Step 4 (working_plan): Clock, based_on formal validity, and plan_state x action transition matrix
    if (targetPlanRecord) {
      const prevDerived = deriveWorkingPlanState(targetPlanRecord, state.records, options.now)
      const prevState = prevDerived.plan_state
      const planAction = sanitizedChange.action

      if (prevState === 'current' || prevState === 'needs_recheck') {
        if (planAction === 'resume') {
          return {
            state,
            result: makeWriteNeedsInput(
              `Working plan "${targetPlanRecord.id}@${targetPlanRecord.rev}" is ${prevState}; update directly without action "resume"`,
              {
                fieldPath: 'change.action',
                minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
              },
            ),
            mutated: false,
          }
        }
      } else if (prevState === 'expired') {
        if (planAction === undefined) {
          return {
            state,
            result: makeWriteNeedsInput(
              `Working plan "${targetPlanRecord.id}@${targetPlanRecord.rev}" is expired; explicitly pass action "resume" (or "conclude")`,
              {
                fieldPath: 'change.action',
                minimalExample: MINIMAL_WORKING_PLAN_RESUME_EXAMPLE,
              },
            ),
            mutated: false,
          }
        }
      } else if (prevState === 'concluded') {
        if (planAction === undefined || planAction === 'conclude') {
          return {
            state,
            result: makeWriteNeedsInput(
              `Working plan "${targetPlanRecord.id}@${targetPlanRecord.rev}" is already concluded; pass action "resume" to reopen`,
              {
                fieldPath: 'change.action',
                minimalExample: MINIMAL_WORKING_PLAN_RESUME_EXAMPLE,
              },
            ),
            mutated: false,
          }
        }
      }
    }

    if (sanitizedChange.valid_until !== undefined) {
      const nowMs = parseUtcTimestampMs(options.now)
      const untilMs = parseUtcTimestampMs(sanitizedChange.valid_until)
      if (nowMs === undefined || untilMs === undefined || untilMs <= nowMs) {
        return {
          state,
          result: makeWriteNeedsInput(
            'valid_until must be strictly in the future relative to current UTC time',
            {
              fieldPath: 'change.valid_until',
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
          mutated: false,
        }
      }
    }

    const basedOnRefs = sanitizedChange.based_on ?? []
    for (let i = 0; i < basedOnRefs.length; i++) {
      const dep = basedOnRefs[i]!
      const depLatest = findLatestRevision(state.records, dep.id)
      const depExact = state.records.find((r) => r.id === dep.id && r.rev === dep.rev)

      if (
        depLatest &&
        (depLatest.kind === 'preference' ||
          depLatest.kind === 'working_plan' ||
          !isFormalCategoryWrite('project', depLatest.kind, depLatest.stage))
      ) {
        return {
          state,
          result: makeWriteNeedsInput(
            `based_on[${i}] ("${dep.id}@${dep.rev}") must reference a confirmed non-preference formal record in this project`,
            {
              fieldPath: `change.based_on[${i}]`,
              minimalExample: MINIMAL_WORKING_PLAN_EXAMPLE,
            },
          ),
          mutated: false,
        }
      }

      if (
        !depLatest ||
        !depExact ||
        depLatest.status === 'withdrawn' ||
        depLatest.rev !== dep.rev ||
        depExact.status !== 'confirmed'
      ) {
        return {
          state,
          result: {
            status: 'conflict',
            reasons: [],
            conflict_code: 'stale_target_rev',
            existing_id: dep.id,
            expected_rev: dep.rev,
            ...(depLatest ? { current_rev: depLatest.rev } : {}),
            message: `based_on reference "${dep.id}@${dep.rev}" is no longer an active confirmed formal record`,
          },
          mutated: false,
        }
      }
    }

    // Step 5 skipped for working_plan; Step 6 atomic append as status: 'normal', reasons: []
    if (targetPlanRecord) {
      const nextRev = targetPlanRecord.rev + 1
      const idx = state.records.findIndex(
        (r) => r.id === targetPlanRecord.id && r.rev === targetPlanRecord.rev,
      )
      const supersededOld: RecordEntry = {
        ...targetPlanRecord,
        status: 'superseded',
        superseded_by: { id: targetPlanRecord.id, rev: nextRev },
        superseded_at: options.now,
        supersede_reason: sanitizedChange.change_reason!,
        updated_at: options.now,
      }
      const newPlanRev: RecordEntry = {
        id: targetPlanRecord.id,
        rev: nextRev,
        space: 'project',
        project_id: target.project_id,
        kind: 'working_plan',
        stage: 'general',
        status: 'normal',
        topic: sanitizedChange.topic,
        conditions,
        working_plan_key: workingPlanKey,
        text: sanitizedChange.text,
        basis: sanitizedChange.basis,
        supporting_bases: [],
        root_source_ids: sanitizedChange.root_source_ids,
        ...(sanitizedChange.next_step ? { next_step: sanitizedChange.next_step } : {}),
        based_on: basedOnRefs,
        change_reason: sanitizedChange.change_reason!,
        ...(sanitizedChange.valid_until !== undefined
          ? { valid_until: sanitizedChange.valid_until }
          : {}),
        ...(sanitizedChange.action === 'conclude'
          ? { plan_closed: true, plan_action: 'conclude' as const }
          : sanitizedChange.action === 'resume'
            ? { plan_closed: false, plan_action: 'resume' as const }
            : {}),
        replaces: { id: targetPlanRecord.id, rev: targetPlanRecord.rev },
        actor_id: binding.actor_id,
        host: binding.host,
        instance: binding.instance,
        producer: binding.producer,
        created_at: options.now,
        updated_at: options.now,
        contributors: [contributor],
        operation_id: operationId,
      }

      const nextRecords = state.records.slice()
      nextRecords[idx] = supersededOld
      nextRecords.push(newPlanRev)

      const recordedResult: ProposeResult = {
        status: 'recorded',
        id: newPlanRev.id,
        rev: newPlanRev.rev,
        reasons: [],
      }
      const nextState = commitAgentMutation(
        { ...state, records: nextRecords },
        opKey,
        binding,
        operationId,
        payloadHash,
        recordedResult,
        options.now,
      )
      return { state: nextState, result: recordedResult, mutated: true }
    }

    const allocatedPlan = allocateRecordId(state)
    const initialPlanEntry: RecordEntry = {
      id: allocatedPlan.id,
      rev: 1,
      space: 'project',
      project_id: target.project_id,
      kind: 'working_plan',
      stage: 'general',
      status: 'normal',
      topic: sanitizedChange.topic,
      conditions,
      working_plan_key: workingPlanKey,
      text: sanitizedChange.text,
      basis: sanitizedChange.basis,
      supporting_bases: [],
      root_source_ids: sanitizedChange.root_source_ids,
      ...(sanitizedChange.next_step ? { next_step: sanitizedChange.next_step } : {}),
      based_on: basedOnRefs,
      change_reason: sanitizedChange.change_reason!,
      ...(sanitizedChange.valid_until !== undefined
        ? { valid_until: sanitizedChange.valid_until }
        : {}),
      actor_id: binding.actor_id,
      host: binding.host,
      instance: binding.instance,
      producer: binding.producer,
      created_at: options.now,
      updated_at: options.now,
      contributors: [contributor],
      operation_id: operationId,
    }

    const recordedPlanResult: ProposeResult = {
      status: 'recorded',
      id: initialPlanEntry.id,
      rev: 1,
      reasons: [],
    }
    const nextPlanState = commitAgentMutation(
      {
        ...state,
        next_record_seq: allocatedPlan.nextSeq,
        records: [...state.records, initialPlanEntry],
      },
      opKey,
      binding,
      operationId,
      payloadHash,
      recordedPlanResult,
      options.now,
    )
    return { state: nextPlanState, result: recordedPlanResult, mutated: true }
  }

  // Step 3 (standard records): Revision & cross-kind conflict check
  const conclusionCategory = deriveConclusionCategory(sanitizedChange.kind, sanitizedChange.stage)
  const conclusionKey = makeConclusionKey(target, sanitizedChange.topic, conditions, conclusionCategory)
  const incomingEquivKey = makeEquivalenceKey(target, sanitizedChange)

  let targetRecord: RecordEntry | undefined
  let mutatesFormal = false

  if (sanitizedChange.replaces) {
    const latest = findLatestRevision(state.records, sanitizedChange.replaces.id)
    if (!latest) {
      return {
        state,
        result: {
          status: 'conflict',
          reasons: [],
          conflict_code: 'revision_mismatch',
          existing_id: sanitizedChange.replaces.id,
          expected_rev: sanitizedChange.replaces.rev,
          message: `Target record "${sanitizedChange.replaces.id}" does not exist`,
        },
        mutated: false,
      }
    }
    if (latest.kind === 'working_plan') {
      return {
        state,
        result: makeWriteNeedsInput(
          `Cannot replace working_plan "${latest.id}" with ${sanitizedChange.kind}`,
          {
            fieldPath: 'change.replaces',
            minimalExample: MINIMAL_PROPOSE_EXAMPLE,
          },
        ),
        mutated: false,
      }
    }
    if (latest.status === 'withdrawn') {
      return {
        state,
        result: {
          status: 'conflict',
          reasons: [],
          conflict_code: 'record_already_withdrawn',
          existing_id: latest.id,
          expected_rev: sanitizedChange.replaces.rev,
          current_rev: latest.rev,
          message: `Target record "${latest.id}" has already been withdrawn`,
        },
        mutated: false,
      }
    }
    if (latest.rev !== sanitizedChange.replaces.rev || latest.status === 'superseded') {
      return {
        state,
        result: {
          status: 'conflict',
          reasons: [],
          conflict_code: 'revision_mismatch',
          existing_id: latest.id,
          expected_rev: sanitizedChange.replaces.rev,
          current_rev: latest.rev,
          message: `Expected rev ${sanitizedChange.replaces.rev} does not match current rev ${latest.rev}`,
        },
        mutated: false,
      }
    }

    targetRecord = latest
    if (latest.status === 'confirmed') {
      mutatesFormal = true
    } else if (latest.status === 'normal' && latest.actor_id !== binding.actor_id) {
      return {
        state,
        result: {
          status: 'conflict',
          reasons: [],
          conflict_code: 'not_author',
          existing_id: latest.id,
          expected_rev: latest.rev,
          current_rev: latest.rev,
          message: 'Only the original author can amend or withdraw a low-risk record',
        },
        mutated: false,
      }
    }
  } else if (isFormalCategoryWrite(target.space, sanitizedChange.kind, sanitizedChange.stage)) {
    const activeConclusion = findActiveConfirmedByConclusionKey(state.records, conclusionKey)
    if (activeConclusion) {
      const activeEquivKey = makeEquivalenceKey(target, activeConclusion)
      // Overwriting an active confirmed formal conclusion without `replaces` is a conflict.
      // Scope-upgrade promotions also never silently merge into existing active records.
      if (widensScope || activeEquivKey !== incomingEquivKey) {
        return {
          state,
          result: {
            status: 'conflict',
            reasons: [],
            conflict_code: 'formal_conclusion_exists',
            existing_id: activeConclusion.id,
            current_rev: activeConclusion.rev,
            message: `Active confirmed conclusion "${activeConclusion.id}@${activeConclusion.rev}" exists; provide replaces to propose a revision`,
          },
          mutated: false,
        }
      }
    }
  }

  // Step 4: Deterministic risk routing
  const riskReasons = reasons({
    kind: sanitizedChange.kind,
    stage: sanitizedChange.stage,
    space: target.space,
    mutatesFormal,
    widensScope,
  })

  // Step 5: Equivalent content deduplication
  // 5a. Previously rejected proposals without a reopened successor are never re-enqueued.
  const matchingRejected = state.proposals.find(
    (p) =>
      p.status === 'rejected' &&
      p.scope_upgraded === widensScope &&
      findDirectReopenedSuccessor(state.proposals, p.id) === undefined &&
      makeEquivalenceKey(target, p.change) === incomingEquivKey,
  )
  if (matchingRejected) {
    const dupResult: ProposeResult = {
      status: 'duplicate',
      id: matchingRejected.id,
      candidate_rev: matchingRejected.candidate_rev,
      reasons: riskReasons,
      message: 'Equivalent proposal was previously rejected and will not be re-enqueued',
    }
    const nextState = commitAgentMutation(
      state,
      opKey,
      binding,
      operationId,
      payloadHash,
      dupResult,
      options.now,
    )
    return { state: nextState, result: dupResult, mutated: true }
  }

  // 5b. Pending proposals matching equivalence key (and exact scope_upgraded flag).
  const matchingPendingIndex = state.proposals.findIndex(
    (p) =>
      p.status === 'pending' &&
      p.scope_upgraded === widensScope &&
      makeEquivalenceKey(target, p.change) === incomingEquivKey,
  )
  if (matchingPendingIndex >= 0) {
    const existingProp = state.proposals[matchingPendingIndex]!
    const merged = mergeSourcesAndBases(
      existingProp.change.root_source_ids,
      existingProp.change.basis,
      existingProp.supporting_bases,
      existingProp.contributors,
      sanitizedChange.root_source_ids,
      sanitizedChange.basis,
      contributor,
    )
    const nextCandidateRev = merged.evidenceChanged
      ? existingProp.candidate_rev + 1
      : existingProp.candidate_rev
    const updatedProp: ProposalEntry =
      merged.evidenceChanged || merged.contributorAdded
        ? {
            ...existingProp,
            candidate_rev: nextCandidateRev,
            updated_at: options.now,
            change: {
              ...existingProp.change,
              root_source_ids: merged.root_source_ids,
            },
            supporting_bases: merged.supporting_bases,
            contributors: merged.contributors,
          }
        : existingProp

    const reviewUrl = buildProposalReviewUrl(
      options.reviewBaseUrl,
      partitionInfo,
      updatedProp.id,
    )
    const dupResult: ProposeResult = {
      status: 'duplicate',
      id: updatedProp.id,
      candidate_rev: updatedProp.candidate_rev,
      reasons: updatedProp.reasons,
      ...(reviewUrl ? { review_url: reviewUrl } : {}),
    }

    const nextProposals = state.proposals.slice()
    nextProposals[matchingPendingIndex] = updatedProp
    const nextState = commitAgentMutation(
      { ...state, proposals: nextProposals },
      opKey,
      binding,
      operationId,
      payloadHash,
      dupResult,
      options.now,
    )
    return { state: nextState, result: dupResult, mutated: true }
  }

  // 5c. Active records matching equivalence key.
  // G0 handoff #3: excerpt_of / scope_upgrade MUST NEVER deduplicate against ordinary active shared records to bypass Inbox.
  // D2 §4.2 / W06: explicit boolean `conditions.blocked` on project progress MUST preserve every state toggle!
  if (!widensScope) {
    let skipRecordDedupForBlockerToggle = false
    let minRecordIndexForBlockerDedup = 0

    if (
      target.space === 'project' &&
      sanitizedChange.kind === 'progress' &&
      Object.hasOwn(conditions, 'blocked') &&
      typeof conditions['blocked'] === 'boolean'
    ) {
      const incomingBlocked = conditions['blocked']
      const groupKey = makeBlockerGroupKey(target.project_id, sanitizedChange.topic, conditions)
      let latestExplicitIdx = -1
      let latestExplicitVal: boolean | undefined
      for (let idx = 0; idx < state.records.length; idx++) {
        const rec = state.records[idx]!
        if (!isExplicitBlockerEventRecord(rec)) continue
        const recGroupKey = makeBlockerGroupKey(target.project_id, rec.topic, rec.conditions)
        if (recGroupKey !== groupKey) continue
        latestExplicitIdx = idx
        latestExplicitVal = rec.conditions['blocked'] as boolean
      }

      if (latestExplicitIdx < 0 || latestExplicitVal !== incomingBlocked) {
        // Explicit state change (initial blocker event, or true -> false -> identical true): MUST append new event!
        skipRecordDedupForBlockerToggle = true
      } else {
        // Same active blocker state: only allow corroborating records at or after the latest explicit state event!
        minRecordIndexForBlockerDedup = latestExplicitIdx
      }
    }

    if (!skipRecordDedupForBlockerToggle) {
      let matchingRecordIndex = -1
      for (let idx = minRecordIndexForBlockerDedup; idx < state.records.length; idx++) {
        const r = state.records[idx]!
        if (r.kind === 'working_plan') continue
        if (r.migrated_from_schema === '0.1' && minRecordIndexForBlockerDedup > 0) continue
        if (
          (r.status === 'normal' || r.status === 'confirmed') &&
          makeEquivalenceKey(target, r) === incomingEquivKey
        ) {
          matchingRecordIndex = idx
          break
        }
      }

      if (matchingRecordIndex >= 0) {
        const existingRec = state.records[matchingRecordIndex]!
        const merged = mergeSourcesAndBases(
          existingRec.root_source_ids,
          existingRec.basis,
          existingRec.supporting_bases,
          existingRec.contributors,
          sanitizedChange.root_source_ids,
          sanitizedChange.basis,
          contributor,
        )
        const updatedRec: RecordEntry =
          merged.evidenceChanged || merged.contributorAdded
            ? {
                ...existingRec,
                root_source_ids: merged.root_source_ids,
                supporting_bases: merged.supporting_bases,
                contributors: merged.contributors,
                updated_at: options.now,
              }
            : existingRec

        const dupResult: ProposeResult = {
          status: 'duplicate',
          id: updatedRec.id,
          rev: updatedRec.rev,
          reasons: riskReasons,
        }

        const nextRecords = state.records.slice()
        nextRecords[matchingRecordIndex] = updatedRec
        const nextState = commitAgentMutation(
          { ...state, records: nextRecords },
          opKey,
          binding,
          operationId,
          payloadHash,
          dupResult,
          options.now,
        )
        return { state: nextState, result: dupResult, mutated: true }
      }
    }
  }

  // Step 6: Persist immediately (low risk) or enqueue in Inbox (high risk)
  if (riskReasons.length === 0) {
    // 6a. Low-risk withdrawal of author's own normal record
    if (sanitizedChange.action === 'withdraw' && targetRecord) {
      const idx = state.records.findIndex(
        (r) => r.id === targetRecord.id && r.rev === targetRecord.rev,
      )
      const withdrawnRec: RecordEntry = {
        ...targetRecord,
        status: 'withdrawn',
        withdrawn_at: options.now,
        withdrawn_by: binding.actor_id,
        withdrawn_reason: sanitizedChange.basis,
        updated_at: options.now,
      }
      const nextRecords = state.records.slice()
      nextRecords[idx] = withdrawnRec

      const recordedResult: ProposeResult = {
        status: 'recorded',
        id: withdrawnRec.id,
        rev: withdrawnRec.rev,
        reasons: [],
      }
      const nextState = commitAgentMutation(
        { ...state, records: nextRecords },
        opKey,
        binding,
        operationId,
        payloadHash,
        recordedResult,
        options.now,
      )
      return { state: nextState, result: recordedResult, mutated: true }
    }

    // 6b. Low-risk amendment of author's own normal record
    if (targetRecord) {
      const nextRev = targetRecord.rev + 1
      const idx = state.records.findIndex(
        (r) => r.id === targetRecord.id && r.rev === targetRecord.rev,
      )
      const supersededOld: RecordEntry = {
        ...targetRecord,
        status: 'superseded',
        superseded_by: { id: targetRecord.id, rev: nextRev },
        superseded_at: options.now,
        supersede_reason: sanitizedChange.basis,
        updated_at: options.now,
      }
      const newRevEntry: RecordEntry = {
        id: targetRecord.id,
        rev: nextRev,
        space: target.space,
        ...(target.space === 'project' || target.space === 'personal'
          ? target.project_id !== undefined
            ? { project_id: target.project_id }
            : {}
          : {}),
        ...(target.space === 'personal' ? { owner_actor_id: binding.actor_id } : {}),
        kind: sanitizedChange.kind,
        stage: sanitizedChange.stage,
        status: 'normal',
        topic: sanitizedChange.topic,
        conditions,
        text: sanitizedChange.text,
        basis: sanitizedChange.basis,
        supporting_bases: [],
        root_source_ids: sanitizedChange.root_source_ids,
        ...(sanitizedChange.next_step ? { next_step: sanitizedChange.next_step } : {}),
        ...(sanitizedChange.linked_event_id ? { linked_event_id: sanitizedChange.linked_event_id } : {}),
        replaces: { id: targetRecord.id, rev: targetRecord.rev },
        actor_id: binding.actor_id,
        host: binding.host,
        instance: binding.instance,
        producer: binding.producer,
        created_at: options.now,
        updated_at: options.now,
        contributors: [contributor],
        ...(sanitizedChange.participants ? { participants: sanitizedChange.participants } : {}),
        ...(sanitizedChange.event_time ? { event_time: sanitizedChange.event_time } : {}),
        ...(sanitizedChange.firsthand !== undefined ? { firsthand: sanitizedChange.firsthand } : {}),
        operation_id: operationId,
      }

      const nextRecords = state.records.slice()
      nextRecords[idx] = supersededOld
      nextRecords.push(newRevEntry)

      const recordedResult: ProposeResult = {
        status: 'recorded',
        id: newRevEntry.id,
        rev: newRevEntry.rev,
        reasons: [],
      }
      const nextState = commitAgentMutation(
        { ...state, records: nextRecords },
        opKey,
        binding,
        operationId,
        payloadHash,
        recordedResult,
        options.now,
      )
      return { state: nextState, result: recordedResult, mutated: true }
    }

    // 6c. Brand-new low-risk normal record
    const allocated = allocateRecordId(state)
    const newEntry: RecordEntry = {
      id: allocated.id,
      rev: 1,
      space: target.space,
      ...(target.space === 'project' || target.space === 'personal'
        ? target.project_id !== undefined
          ? { project_id: target.project_id }
          : {}
        : {}),
      ...(target.space === 'personal' ? { owner_actor_id: binding.actor_id } : {}),
      kind: sanitizedChange.kind,
      stage: sanitizedChange.stage,
      status: 'normal',
      topic: sanitizedChange.topic,
      conditions,
      text: sanitizedChange.text,
      basis: sanitizedChange.basis,
      supporting_bases: [],
      root_source_ids: sanitizedChange.root_source_ids,
      ...(sanitizedChange.next_step ? { next_step: sanitizedChange.next_step } : {}),
      ...(sanitizedChange.linked_event_id ? { linked_event_id: sanitizedChange.linked_event_id } : {}),
      actor_id: binding.actor_id,
      host: binding.host,
      instance: binding.instance,
      producer: binding.producer,
      created_at: options.now,
      updated_at: options.now,
      contributors: [contributor],
      ...(sanitizedChange.participants ? { participants: sanitizedChange.participants } : {}),
      ...(sanitizedChange.event_time ? { event_time: sanitizedChange.event_time } : {}),
      ...(sanitizedChange.firsthand !== undefined ? { firsthand: sanitizedChange.firsthand } : {}),
      operation_id: operationId,
    }

    const recordedResult: ProposeResult = {
      status: 'recorded',
      id: newEntry.id,
      rev: 1,
      reasons: [],
    }
    const nextState = commitAgentMutation(
      {
        ...state,
        next_record_seq: allocated.nextSeq,
        records: [...state.records, newEntry],
      },
      opKey,
      binding,
      operationId,
      payloadHash,
      recordedResult,
      options.now,
    )
    return { state: nextState, result: recordedResult, mutated: true }
  }

  // High-risk write -> enqueue pending proposal in Inbox
  const allocatedProp = allocateProposalId(state)
  const isFormalProposal = isFormalCategoryWrite(
    target.space,
    sanitizedChange.kind,
    sanitizedChange.stage,
  )
  const proposal: ProposalEntry = {
    id: allocatedProp.id,
    origin: 'agent_propose',
    candidate_rev: 1,
    status: 'pending',
    space: target.space,
    ...(target.space === 'project' || target.space === 'personal'
      ? target.project_id !== undefined
        ? { project_id: target.project_id }
        : {}
      : {}),
    ...(target.space === 'personal' ? { owner_actor_id: binding.actor_id } : {}),
    ...(sanitizedChange.replaces
      ? {
          target_record_id: sanitizedChange.replaces.id,
          target_expected_rev: sanitizedChange.replaces.rev,
        }
      : {}),
    conclusion_category: conclusionCategory,
    ...(isFormalProposal ? { conclusion_key: conclusionKey } : {}),
    change: sanitizedChange,
    scope_upgraded: widensScope,
    reasons: riskReasons,
    actor_id: binding.actor_id,
    host: binding.host,
    instance: binding.instance,
    producer: binding.producer,
    operation_id: operationId,
    created_at: options.now,
    updated_at: options.now,
    supporting_bases: [],
    contributors: [contributor],
  }

  const reviewUrl = buildProposalReviewUrl(
    options.reviewBaseUrl,
    partitionInfo,
    proposal.id,
  )
  const pendingResult: ProposeResult = {
    status: 'pending',
    id: proposal.id,
    candidate_rev: proposal.candidate_rev,
    reasons: riskReasons,
    ...(reviewUrl ? { review_url: reviewUrl } : {}),
  }

  const nextState = commitAgentMutation(
    {
      ...state,
      next_proposal_seq: allocatedProp.nextSeq,
      proposals: [...state.proposals, proposal],
    },
    opKey,
    binding,
    operationId,
    payloadHash,
    pendingResult,
    options.now,
  )
  return { state: nextState, result: pendingResult, mutated: true }
}

interface InternalReviewStepResult {
  readonly state: PartitionState
  readonly result: ReviewDecisionResult
  readonly mutated: boolean
  readonly autoUnpinned?: {
    readonly action: 'auto_unpin_on_supersede' | 'auto_unpin_on_withdraw'
    readonly id: string
    readonly rev: number
    readonly reviewer: string
  }
}

function applySingleReviewStep(
  state: PartitionState,
  decision: ReviewDecisionInput,
  now: string,
): InternalReviewStepResult {
  const propIdx = state.proposals.findIndex((p) => p.id === decision.proposal_id)
  if (propIdx < 0) {
    return {
      state,
      result: {
        ok: false,
        outcome: 'not_found',
        proposal_id: decision.proposal_id,
        message: `Proposal "${decision.proposal_id}" not found`,
      },
      mutated: false,
    }
  }

  const proposal = state.proposals[propIdx]!
  const reviewer = decision.reviewer.trim()
  if (reviewer.length === 0) {
    return {
      state,
      result: {
        ok: false,
        outcome: 'conflict',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        message: 'reviewer must be a non-empty string',
      },
      mutated: false,
    }
  }

  if (proposal.status !== 'pending') {
    return {
      state,
      result: {
        ok: false,
        outcome: 'conflict',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        conflict_code: 'proposal_already_resolved',
        existing_id: proposal.resulting_record_id,
        current_rev: proposal.resulting_rev,
        message: `Proposal "${proposal.id}" was already ${proposal.status}`,
      },
      mutated: false,
    }
  }

  if (decision.expected_candidate_rev !== proposal.candidate_rev) {
    return {
      state,
      result: {
        ok: false,
        outcome: 'conflict',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        conflict_code: 'stale_candidate_rev',
        expected_rev: decision.expected_candidate_rev,
        current_rev: proposal.candidate_rev,
        message: `Expected candidate_rev ${decision.expected_candidate_rev} does not match current ${proposal.candidate_rev}`,
      },
      mutated: false,
    }
  }

  if (decision.action === 'defer') {
    return {
      state,
      result: {
        ok: true,
        outcome: 'deferred',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
      },
      mutated: false,
    }
  }

  const reviewNote = decision.note?.trim() || undefined

  if (decision.action === 'reject') {
    const updatedProposal: ProposalEntry = {
      ...proposal,
      status: 'rejected',
      reviewed_at: now,
      reviewer,
      ...(reviewNote ? { review_note: reviewNote } : {}),
      updated_at: now,
    }
    const nextProposals = state.proposals.slice()
    nextProposals[propIdx] = updatedProposal
    return {
      state: { ...state, proposals: nextProposals },
      result: {
        ok: true,
        outcome: 'rejected',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
      },
      mutated: true,
    }
  }

  // action === 'approve'
  const conditions = normalizeConditions(proposal.change.conditions)
  const propOrigin = proposal.origin ?? 'agent_propose'

  // Case A: Proposal replaces or withdraws an existing record
  if (proposal.target_record_id !== undefined) {
    const latest = findLatestRevision(state.records, proposal.target_record_id)
    if (!latest) {
      return {
        state,
        result: {
          ok: false,
          outcome: 'conflict',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          conflict_code: 'stale_target_rev',
          existing_id: proposal.target_record_id,
          expected_rev: decision.expected_target_rev ?? proposal.target_expected_rev,
          message: `Target record "${proposal.target_record_id}" no longer exists`,
        },
        mutated: false,
      }
    }
    if (latest.status === 'withdrawn') {
      return {
        state,
        result: {
          ok: false,
          outcome: 'conflict',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          conflict_code: 'record_already_withdrawn',
          existing_id: latest.id,
          expected_rev: decision.expected_target_rev ?? proposal.target_expected_rev,
          current_rev: latest.rev,
          message: `Target record "${latest.id}" was already withdrawn`,
        },
        mutated: false,
      }
    }
    if (
      latest.status === 'superseded' ||
      latest.rev !== proposal.target_expected_rev ||
      decision.expected_target_rev !== latest.rev
    ) {
      return {
        state,
        result: {
          ok: false,
          outcome: 'conflict',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          conflict_code: 'stale_target_rev',
          existing_id: latest.id,
          expected_rev: decision.expected_target_rev ?? proposal.target_expected_rev,
          current_rev: latest.rev,
          message: `Target revision mismatch on "${latest.id}"; refresh review page before approving`,
        },
        mutated: false,
      }
    }

    const latestIdx = state.records.findIndex(
      (r) => r.id === latest.id && r.rev === latest.rev,
    )
    const wasPinnedTarget =
      state.space === 'project' &&
      state.pinned !== null &&
      state.pinned !== undefined &&
      state.pinned.id === latest.id &&
      state.pinned.rev === latest.rev

    // A1: Withdrawal approval — marks target withdrawn, never resurrects older superseded revisions
    if (proposal.change.action === 'withdraw') {
      const withdrawnRec: RecordEntry = {
        ...latest,
        status: 'withdrawn',
        withdrawn_at: now,
        withdrawn_by: reviewer,
        withdrawn_reason: reviewNote || proposal.change.basis,
        withdrawal_proposal_id: proposal.id,
        updated_at: now,
      }
      const nextRecords = state.records.slice()
      nextRecords[latestIdx] = withdrawnRec

      const updatedProposal: ProposalEntry = {
        ...proposal,
        status: 'approved',
        reviewed_at: now,
        reviewer,
        ...(reviewNote ? { review_note: reviewNote } : {}),
        resulting_record_id: latest.id,
        resulting_rev: latest.rev,
        updated_at: now,
      }
      const nextProposals = state.proposals.slice()
      nextProposals[propIdx] = updatedProposal

      return {
        state: {
          ...state,
          records: nextRecords,
          proposals: nextProposals,
          ...(wasPinnedTarget ? { pinned: null } : {}),
        },
        result: {
          ok: true,
          outcome: 'approved',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          record_id: latest.id,
          record_rev: latest.rev,
        },
        mutated: true,
        ...(wasPinnedTarget
          ? {
              autoUnpinned: {
                action: 'auto_unpin_on_withdraw',
                id: latest.id,
                rev: latest.rev,
                reviewer,
              },
            }
          : {}),
      }
    }

    // A2: Supersede approval — ensure formal conclusion_key doesn't collide with another active confirmed record
    const isFormalProposal = isFormalCategoryWrite(
      proposal.space,
      proposal.change.kind,
      proposal.change.stage,
    )
    if (isFormalProposal && proposal.conclusion_key) {
      const colliding = findActiveConfirmedByConclusionKey(
        state.records,
        proposal.conclusion_key,
        latest.id,
      )
      if (colliding) {
        return {
          state,
          result: {
            ok: false,
            outcome: 'conflict',
            proposal_id: proposal.id,
            candidate_rev: proposal.candidate_rev,
            conflict_code: 'formal_conclusion_exists',
            existing_id: colliding.id,
            current_rev: colliding.rev,
            message: `Another confirmed conclusion "${colliding.id}@${colliding.rev}" already occupies this conclusion key`,
          },
          mutated: false,
        }
      }
    }

    const nextRev = latest.rev + 1
    const supersededOld: RecordEntry = {
      ...latest,
      status: 'superseded',
      superseded_by: { id: latest.id, rev: nextRev },
      superseded_at: now,
      supersede_reason: reviewNote || proposal.owner_reason || proposal.change.basis,
      updated_at: now,
    }

    const isOwnerCorrect = propOrigin === 'owner_correct'
    const contribRoots = deduplicateStrings(
      proposal.contributors.flatMap((c) => c.root_source_ids),
    )
    const effectiveText =
      isOwnerCorrect && proposal.owner_patch ? proposal.owner_patch.text : proposal.change.text
    const effectiveBasis =
      isOwnerCorrect && proposal.owner_patch ? proposal.owner_patch.basis : proposal.change.basis
    const effectiveRoots =
      isOwnerCorrect && proposal.owner_patch
        ? deduplicateStrings([...contribRoots, ...proposal.owner_patch.root_source_ids])
        : proposal.change.root_source_ids

    const confirmedNew: RecordEntry = {
      id: latest.id,
      rev: nextRev,
      space: proposal.space,
      ...(proposal.project_id !== undefined ? { project_id: proposal.project_id } : {}),
      ...(proposal.owner_actor_id !== undefined ? { owner_actor_id: proposal.owner_actor_id } : {}),
      kind: proposal.change.kind,
      stage: proposal.change.stage,
      status: 'confirmed',
      topic: proposal.change.topic,
      conditions,
      conclusion_category: proposal.conclusion_category,
      ...(isFormalProposal && proposal.conclusion_key
        ? { conclusion_key: proposal.conclusion_key }
        : {}),
      text: effectiveText,
      basis: effectiveBasis,
      supporting_bases: proposal.supporting_bases,
      root_source_ids: effectiveRoots,
      ...(proposal.change.next_step ? { next_step: proposal.change.next_step } : {}),
      ...(proposal.change.linked_event_id ? { linked_event_id: proposal.change.linked_event_id } : {}),
      replaces: { id: latest.id, rev: latest.rev },
      ...(proposal.scope_upgraded ? { scope_upgraded: true } : {}),
      actor_id: proposal.actor_id,
      host: proposal.host,
      instance: proposal.instance,
      producer: proposal.producer,
      created_at: proposal.created_at,
      updated_at: now,
      contributors: proposal.contributors,
      ...(proposal.change.participants ? { participants: proposal.change.participants } : {}),
      ...(proposal.change.event_time ? { event_time: proposal.change.event_time } : {}),
      ...(proposal.change.firsthand !== undefined ? { firsthand: proposal.change.firsthand } : {}),
      ...(isOwnerCorrect
        ? {
            owner_edit: true,
            ...(proposal.owner_action_id !== undefined
              ? { owner_action_id: proposal.owner_action_id }
              : {}),
            ...(proposal.owner_reason !== undefined ? { owner_reason: proposal.owner_reason } : {}),
            ...(proposal.owner_patch !== undefined ? { owner_patch: proposal.owner_patch } : {}),
            ...(proposal.corrected_from !== undefined
              ? { corrected_from: proposal.corrected_from }
              : {}),
          }
        : {}),
      ...(proposal.operation_id !== undefined ? { operation_id: proposal.operation_id } : {}),
      proposal_id: proposal.id,
      confirmed_at: now,
      reviewer,
      ...(reviewNote ? { review_note: reviewNote } : {}),
    }

    const nextRecords = state.records.slice()
    nextRecords[latestIdx] = supersededOld
    nextRecords.push(confirmedNew)

    const updatedProposal: ProposalEntry = {
      ...proposal,
      status: 'approved',
      reviewed_at: now,
      reviewer,
      ...(reviewNote ? { review_note: reviewNote } : {}),
      resulting_record_id: confirmedNew.id,
      resulting_rev: confirmedNew.rev,
      updated_at: now,
    }
    const nextProposals = state.proposals.slice()
    nextProposals[propIdx] = updatedProposal

    return {
      state: {
        ...state,
        records: nextRecords,
        proposals: nextProposals,
        ...(wasPinnedTarget ? { pinned: null } : {}),
      },
      result: {
        ok: true,
        outcome: 'approved',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        record_id: confirmedNew.id,
        record_rev: confirmedNew.rev,
      },
      mutated: true,
      ...(wasPinnedTarget
        ? {
            autoUnpinned: {
              action: 'auto_unpin_on_supersede',
              id: latest.id,
              rev: latest.rev,
              reviewer,
            },
          }
        : {}),
    }
  }

  // Case B: New formal record / scope upgrade (no target_record_id)
  if (
    decision.expected_target_rev !== undefined &&
    decision.expected_target_rev !== null &&
    decision.expected_target_rev !== 0
  ) {
    return {
      state,
      result: {
        ok: false,
        outcome: 'conflict',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        conflict_code: 'stale_target_rev',
        expected_rev: decision.expected_target_rev,
        message: 'Proposal has no target record, but expected_target_rev was specified',
      },
      mutated: false,
    }
  }

  const isFormalProposal = isFormalCategoryWrite(
    proposal.space,
    proposal.change.kind,
    proposal.change.stage,
  )
  if (isFormalProposal && proposal.conclusion_key) {
    const activeExisting = findActiveConfirmedByConclusionKey(
      state.records,
      proposal.conclusion_key,
    )
    if (activeExisting) {
      return {
        state,
        result: {
          ok: false,
          outcome: 'conflict',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          conflict_code: 'stale_target_rev',
          existing_id: activeExisting.id,
          current_rev: activeExisting.rev,
          message: `Confirmed conclusion "${activeExisting.id}@${activeExisting.rev}" already exists for this key; refresh review page`,
        },
        mutated: false,
      }
    }
  }

  const allocated = allocateRecordId(state)
  const confirmedNew: RecordEntry = {
    id: allocated.id,
    rev: 1,
    space: proposal.space,
    ...(proposal.project_id !== undefined ? { project_id: proposal.project_id } : {}),
    ...(proposal.owner_actor_id !== undefined ? { owner_actor_id: proposal.owner_actor_id } : {}),
    kind: proposal.change.kind,
    stage: proposal.change.stage,
    status: 'confirmed',
    topic: proposal.change.topic,
    conditions,
    conclusion_category: proposal.conclusion_category,
    ...(isFormalProposal && proposal.conclusion_key
      ? { conclusion_key: proposal.conclusion_key }
      : {}),
    text: proposal.change.text,
    basis: proposal.change.basis,
    supporting_bases: proposal.supporting_bases,
    root_source_ids: proposal.change.root_source_ids,
    ...(proposal.change.next_step ? { next_step: proposal.change.next_step } : {}),
    ...(proposal.change.linked_event_id ? { linked_event_id: proposal.change.linked_event_id } : {}),
    ...(proposal.scope_upgraded ? { scope_upgraded: true } : {}),
    actor_id: proposal.actor_id,
    host: proposal.host,
    instance: proposal.instance,
    producer: proposal.producer,
    created_at: proposal.created_at,
    updated_at: now,
    contributors: proposal.contributors,
    ...(proposal.change.participants ? { participants: proposal.change.participants } : {}),
    ...(proposal.change.event_time ? { event_time: proposal.change.event_time } : {}),
    ...(proposal.change.firsthand !== undefined ? { firsthand: proposal.change.firsthand } : {}),
    ...(proposal.operation_id !== undefined ? { operation_id: proposal.operation_id } : {}),
    proposal_id: proposal.id,
    confirmed_at: now,
    reviewer,
    ...(reviewNote ? { review_note: reviewNote } : {}),
  }

  const updatedProposal: ProposalEntry = {
    ...proposal,
    status: 'approved',
    reviewed_at: now,
    reviewer,
    ...(reviewNote ? { review_note: reviewNote } : {}),
    resulting_record_id: confirmedNew.id,
    resulting_rev: 1,
    updated_at: now,
  }
  const nextProposals = state.proposals.slice()
  nextProposals[propIdx] = updatedProposal

  return {
    state: {
      ...state,
      next_record_seq: allocated.nextSeq,
      records: [...state.records, confirmedNew],
      proposals: nextProposals,
    },
    result: {
      ok: true,
      outcome: 'approved',
      proposal_id: proposal.id,
      candidate_rev: proposal.candidate_rev,
      record_id: confirmedNew.id,
      record_rev: 1,
    },
    mutated: true,
  }
}

function hashReviewDecisionPayload(decision: ReviewDecisionInput): string {
  return hashOwnerActionPayload(decision.action, {
    expected_partition_rev: decision.expected_partition_rev ?? null,
    proposal_id: decision.proposal_id,
    action: decision.action,
    expected_candidate_rev: decision.expected_candidate_rev,
    expected_target_rev: decision.expected_target_rev ?? null,
    note: decision.note?.trim() || null,
  })
}

function hashBatchReviewPayload(
  decisions: readonly ReviewDecisionInput[],
  options?: BatchReviewOptions,
): string {
  return hashOwnerActionPayload('batch', {
    expected_partition_rev: options?.expected_partition_rev ?? null,
    items: decisions.map((d) => ({
      proposal_id: d.proposal_id,
      action: d.action,
      expected_candidate_rev: d.expected_candidate_rev,
      expected_target_rev: d.expected_target_rev ?? null,
      note: d.note?.trim() || null,
    })),
  })
}

/**
 * Pure state transition for owner review decisions (`approve`, `reject`, `defer`).
 * Strictly verifies `expected_candidate_rev` and `expected_target_rev`, increments
 * `partition_rev` once on mutation, and records `owner_actions` + `pin_history` on auto-unpin
 * or when `owner_operation_id` is supplied.
 */
export function applyReviewDecision(
  state: PartitionState,
  decision: ReviewDecisionInput,
  now: string,
): ReviewTransition {
  const reviewer = decision.reviewer.trim()
  const ownerOpId = decision.owner_operation_id?.trim()

  if (reviewer.length > 0 && ownerOpId && ownerOpId.length > 0) {
    const oaKey = makeOwnerActionKey(reviewer, ownerOpId)
    const oaAction: OwnerActionType = decision.action
    const payloadHash = hashReviewDecisionPayload(decision)
    const existingOa = state.owner_actions[oaKey]
    if (existingOa) {
      if (existingOa.action === oaAction && existingOa.payload_hash === payloadHash) {
        return {
          state,
          result: existingOa.result as unknown as ReviewDecisionResult,
          mutated: false,
        }
      }
      return {
        state,
        result: {
          ok: false,
          outcome: 'conflict',
          proposal_id: decision.proposal_id,
          conflict_code: 'operation_payload_mismatch',
          message: `owner_operation_id "${ownerOpId}" was already used with a different payload`,
        },
        mutated: false,
      }
    }
  }

  if (
    decision.expected_partition_rev !== undefined &&
    decision.expected_partition_rev !== state.partition_rev
  ) {
    return {
      state,
      result: {
        ok: false,
        outcome: 'conflict',
        proposal_id: decision.proposal_id,
        conflict_code: 'stale_partition_rev',
        expected_rev: decision.expected_partition_rev,
        current_rev: state.partition_rev,
        message: `Expected partition_rev ${decision.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  const step = applySingleReviewStep(state, decision, now)
  if (!step.mutated) {
    return { state: step.state, result: step.result, mutated: false }
  }

  const nextPartitionRev = state.partition_rev + 1
  const shouldRecordOwnerAction =
    (ownerOpId !== undefined && ownerOpId.length > 0) || step.autoUnpinned !== undefined

  let nextOwnerActions = step.state.owner_actions
  let nextPinHistory = step.state.pin_history

  if (shouldRecordOwnerAction) {
    const ownerActionId = allocateOwnerActionId(step.state)
    const effectiveOwnerOpId =
      ownerOpId && ownerOpId.length > 0 ? ownerOpId : `auto-${ownerActionId}`
    const oaAction: OwnerActionType = decision.action
    const payloadHash = hashReviewDecisionPayload(decision)
    const recordedAt = isValidUtcTimestamp(now) ? now : '2026-01-01T00:00:00Z'
    const receipt: OwnerActionReceipt = {
      owner_action_id: ownerActionId,
      reviewer,
      owner_operation_id: effectiveOwnerOpId,
      action: oaAction,
      recorded_at: recordedAt,
      payload_hash: payloadHash,
      committed_partition_rev: nextPartitionRev,
      ...(decision.note?.trim() ? { reason: decision.note.trim() } : {}),
      proposal_id: decision.proposal_id,
      ...(step.result.record_id !== undefined && step.result.record_rev !== undefined
        ? { target_ref: { id: step.result.record_id, rev: step.result.record_rev } }
        : {}),
      result: step.result as unknown as Readonly<Record<string, unknown>>,
    }
    nextOwnerActions = {
      ...nextOwnerActions,
      [makeOwnerActionKey(reviewer, effectiveOwnerOpId)]: receipt,
    }

    if (step.autoUnpinned && step.state.space === 'project') {
      const ev: PinAuditEvent = {
        action: step.autoUnpinned.action,
        id: step.autoUnpinned.id,
        rev: step.autoUnpinned.rev,
        owner_action_id: ownerActionId,
        reviewer: step.autoUnpinned.reviewer,
        timestamp: recordedAt,
      }
      nextPinHistory = [...(step.state.pin_history ?? []), ev]
    }
  }

  return {
    state: {
      ...step.state,
      partition_rev: nextPartitionRev,
      owner_actions: nextOwnerActions,
      ...(step.state.space === 'project' ? { pin_history: nextPinHistory ?? [] } : {}),
    },
    result: step.result,
    mutated: true,
  }
}

/**
 * Pure batch owner review transition.
 * Upfront rejects batches containing duplicate proposal IDs or mutually exclusive approvals
 * targeting the same record ID or conclusion key without mutating state.
 * Increments `partition_rev` at most ONCE across the entire mutating batch.
 */
export function applyBatchReview(
  state: PartitionState,
  decisions: readonly ReviewDecisionInput[],
  now: string,
  options?: BatchReviewOptions,
): BatchReviewTransition {
  if (decisions.length === 0) {
    return {
      state,
      result: { ok: true, results: [] },
      mutated: false,
    }
  }

  const batchReviewer = (options?.reviewer ?? decisions[0]?.reviewer ?? '').trim()
  const ownerOpId = options?.owner_operation_id?.trim()

  if (batchReviewer.length > 0 && ownerOpId && ownerOpId.length > 0) {
    const oaKey = makeOwnerActionKey(batchReviewer, ownerOpId)
    const payloadHash = hashBatchReviewPayload(decisions, options)
    const existingOa = state.owner_actions[oaKey]
    if (existingOa) {
      if (existingOa.action === 'batch' && existingOa.payload_hash === payloadHash) {
        return {
          state,
          result: existingOa.result as unknown as BatchReviewTransition['result'],
          mutated: false,
        }
      }
      return {
        state,
        result: {
          ok: false,
          results: [],
          conflict_code: 'operation_payload_mismatch',
          message: `owner_operation_id "${ownerOpId}" was already used with a different batch payload`,
        },
        mutated: false,
      }
    }
  }

  if (
    options?.expected_partition_rev !== undefined &&
    options.expected_partition_rev !== state.partition_rev
  ) {
    return {
      state,
      result: {
        ok: false,
        results: [],
        conflict_code: 'stale_partition_rev',
        message: `Expected partition_rev ${options.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  // Detect duplicate proposal_id in the same batch
  const seenProposalIds = new Set<string>()
  const conflictingIds = new Set<string>()
  for (const decision of decisions) {
    if (seenProposalIds.has(decision.proposal_id)) {
      conflictingIds.add(decision.proposal_id)
    } else {
      seenProposalIds.add(decision.proposal_id)
    }
  }

  // Pre-scan all `approve` decisions for mutually exclusive target_record_id or conclusion_key
  const approveTargetOwner = new Map<string, string>()
  const approveConclusionOwner = new Map<string, string>()

  for (const decision of decisions) {
    if (decision.action !== 'approve') continue
    const proposal = state.proposals.find((p) => p.id === decision.proposal_id)
    if (!proposal || proposal.status !== 'pending') continue

    if (proposal.target_record_id !== undefined) {
      const prior = approveTargetOwner.get(proposal.target_record_id)
      if (prior !== undefined) {
        conflictingIds.add(prior)
        conflictingIds.add(proposal.id)
      } else {
        approveTargetOwner.set(proposal.target_record_id, proposal.id)
      }
    }

    if (
      proposal.conclusion_key !== undefined &&
      isFormalCategoryWrite(proposal.space, proposal.change.kind, proposal.change.stage)
    ) {
      const prior = approveConclusionOwner.get(proposal.conclusion_key)
      if (prior !== undefined) {
        conflictingIds.add(prior)
        conflictingIds.add(proposal.id)
      } else {
        approveConclusionOwner.set(proposal.conclusion_key, proposal.id)
      }
    }
  }

  if (conflictingIds.size > 0) {
    const results: ReviewDecisionResult[] = decisions.map((d) =>
      conflictingIds.has(d.proposal_id)
        ? {
            ok: false,
            outcome: 'conflict',
            proposal_id: d.proposal_id,
            conflict_code: 'mutually_exclusive_batch',
            message: 'Mutually exclusive proposals cannot be batch-approved together',
          }
        : {
            ok: false,
            outcome: 'deferred',
            proposal_id: d.proposal_id,
            message: 'Batch aborted due to mutually exclusive selections',
          },
    )
    return {
      state,
      result: {
        ok: false,
        results,
        conflict_code: 'mutually_exclusive_batch',
        message: 'Batch contains mutually exclusive proposals targeting the same conclusion key or record ID',
      },
      mutated: false,
    }
  }

  let currentState = state
  let anyMutated = false
  const results: ReviewDecisionResult[] = []
  const autoUnpins: Array<NonNullable<InternalReviewStepResult['autoUnpinned']>> = []

  for (const decision of decisions) {
    const step = applySingleReviewStep(currentState, decision, now)
    currentState = step.state
    if (step.mutated) anyMutated = true
    if (step.autoUnpinned) autoUnpins.push(step.autoUnpinned)
    results.push(step.result)
  }

  const allOk = results.every((r) => r.ok)
  if (!allOk && options?.all_or_nothing) {
    return {
      state,
      result: {
        ok: false,
        results,
        conflict_code: results.find((r) => r.conflict_code)?.conflict_code,
        message: 'Batch aborted because one or more proposals failed validation or precondition checks',
      },
      mutated: false,
    }
  }

  if (!anyMutated) {
    return {
      state: currentState,
      result: { ok: allOk, results },
      mutated: false,
    }
  }

  const nextPartitionRev = state.partition_rev + 1
  const shouldRecordOwnerAction =
    (ownerOpId !== undefined && ownerOpId.length > 0 && allOk) || autoUnpins.length > 0

  let nextOwnerActions = currentState.owner_actions
  let nextPinHistory = currentState.pin_history

  if (shouldRecordOwnerAction && batchReviewer.length > 0) {
    const ownerActionId = allocateOwnerActionId(currentState)
    const effectiveOwnerOpId =
      ownerOpId && ownerOpId.length > 0 ? ownerOpId : `auto-batch-${ownerActionId}`
    const payloadHash = hashBatchReviewPayload(decisions, options)
    const recordedAt = isValidUtcTimestamp(now) ? now : '2026-01-01T00:00:00Z'
    const batchResult = { ok: allOk, results }
    const receipt: OwnerActionReceipt = {
      owner_action_id: ownerActionId,
      reviewer: batchReviewer,
      owner_operation_id: effectiveOwnerOpId,
      action: 'batch',
      recorded_at: recordedAt,
      payload_hash: payloadHash,
      committed_partition_rev: nextPartitionRev,
      result: batchResult as unknown as Readonly<Record<string, unknown>>,
    }
    nextOwnerActions = {
      ...nextOwnerActions,
      [makeOwnerActionKey(batchReviewer, effectiveOwnerOpId)]: receipt,
    }

    if (autoUnpins.length > 0 && currentState.space === 'project') {
      const appended: PinAuditEvent[] = autoUnpins.map((u) => ({
        action: u.action,
        id: u.id,
        rev: u.rev,
        owner_action_id: ownerActionId,
        reviewer: u.reviewer,
        timestamp: recordedAt,
      }))
      nextPinHistory = [...(currentState.pin_history ?? []), ...appended]
    }
  }

  return {
    state: {
      ...currentState,
      partition_rev: nextPartitionRev,
      owner_actions: nextOwnerActions,
      ...(currentState.space === 'project' ? { pin_history: nextPinHistory ?? [] } : {}),
    },
    result: {
      ok: allOk,
      results,
    },
    mutated: true,
  }
}

// ---------------- Pure Owner Governance Reducers (D2 §5.1 - §5.3) ----------------

function collectAffectedPlansAndCompetingProposals(
  state: PartitionState,
  targetRecord: RecordEntry,
): {
  readonly affectedPlans: readonly AffectedWorkingPlanSummary[]
  readonly competingProposals: readonly CompetingProposalSummary[]
  readonly pinWillClear: boolean
} {
  const latestById = new Map<string, RecordEntry>()
  for (const r of state.records) {
    const prev = latestById.get(r.id)
    if (!prev || r.rev > prev.rev) {
      latestById.set(r.id, r)
    }
  }

  const affectedPlans: AffectedWorkingPlanSummary[] = []
  for (const head of latestById.values()) {
    if (head.kind !== 'working_plan') continue
    if (head.status !== 'normal' || head.plan_closed === true) continue
    const refsTarget = (head.based_on ?? []).some(
      (dep) => dep.id === targetRecord.id && dep.rev === targetRecord.rev,
    )
    if (refsTarget) {
      affectedPlans.push({
        id: head.id,
        rev: head.rev,
        topic: head.topic,
        conditions: head.conditions,
      })
    }
  }
  affectedPlans.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : b.rev - a.rev))

  const competingProposals: CompetingProposalSummary[] = []
  for (const p of state.proposals) {
    if (p.status !== 'pending') continue
    const matchesTarget = p.target_record_id === targetRecord.id
    const matchesKey =
      targetRecord.conclusion_key !== undefined &&
      p.conclusion_key === targetRecord.conclusion_key
    if (matchesTarget || matchesKey) {
      competingProposals.push({
        id: p.id,
        candidate_rev: p.candidate_rev,
        actor_id: p.actor_id,
        origin: p.origin ?? 'agent_propose',
      })
    }
  }
  competingProposals.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

  const pinWillClear =
    state.space === 'project' &&
    state.pinned !== null &&
    state.pinned !== undefined &&
    state.pinned.id === targetRecord.id &&
    state.pinned.rev === targetRecord.rev

  return { affectedPlans, competingProposals, pinWillClear }
}

function buildImpactFingerprint(
  state: PartitionState,
  reviewer: string,
  targetRecord: RecordEntry,
  intent: 'correct' | 'withdraw',
  affectedPlans: readonly AffectedWorkingPlanSummary[],
  competingProposals: readonly CompetingProposalSummary[],
  pinWillClear: boolean,
): string {
  const canonical = canonicalizeJson({
    reviewer: reviewer.trim(),
    space: state.space,
    project_id: state.project_id ?? null,
    owner_actor_id: state.owner_actor_id ?? null,
    partition_rev: state.partition_rev,
    target: { id: targetRecord.id, rev: targetRecord.rev, status: targetRecord.status },
    intent,
    affected_plans: affectedPlans.map((p) => ({ id: p.id, rev: p.rev })),
    competing_pending_proposals: competingProposals.map((p) => ({
      id: p.id,
      candidate_rev: p.candidate_rev,
    })),
    pin_will_clear: pinWillClear,
  })
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * Pure read-only impact preview for owner `correct` and `withdraw` actions (D2 §5.2).
 * Never mutates `state`, `partition_rev`, or `owner_actions`.
 */
export function computeOwnerImpact(
  state: PartitionState,
  input: OwnerImpactInput,
): OwnerImpactResult {
  const reviewer = input.reviewer.trim()
  const targetId = input.id.trim()
  if (
    reviewer.length === 0 ||
    targetId.length === 0 ||
    !Number.isSafeInteger(input.rev) ||
    input.rev < 1 ||
    !Number.isSafeInteger(input.expected_partition_rev) ||
    input.expected_partition_rev < 1
  ) {
    return {
      ok: false,
      outcome: 'invalid_request',
      message: 'Impact preview requires valid reviewer, expected_partition_rev, id, and rev',
    }
  }

  if (input.expected_partition_rev !== state.partition_rev) {
    return {
      ok: false,
      outcome: 'conflict',
      conflict_code: 'stale_partition_rev',
      current_partition_rev: state.partition_rev,
      expected_rev: input.expected_partition_rev,
      current_rev: state.partition_rev,
      message: `Expected partition_rev ${input.expected_partition_rev} does not match current ${state.partition_rev}`,
    }
  }

  const latest = findLatestRevision(state.records, targetId)
  if (!latest) {
    return {
      ok: false,
      outcome: 'not_found',
      existing_id: targetId,
      expected_rev: input.rev,
      message: `Target record "${targetId}" not found`,
    }
  }
  if (latest.status === 'withdrawn') {
    return {
      ok: false,
      outcome: 'conflict',
      conflict_code: 'record_already_withdrawn',
      existing_id: latest.id,
      expected_rev: input.rev,
      current_rev: latest.rev,
      message: `Target record "${latest.id}@${latest.rev}" is already withdrawn`,
    }
  }
  if (latest.rev !== input.rev || latest.status !== 'confirmed') {
    return {
      ok: false,
      outcome: 'conflict',
      conflict_code: 'stale_target_rev',
      existing_id: latest.id,
      expected_rev: input.rev,
      current_rev: latest.rev,
      message: `Target "${latest.id}@${input.rev}" is not an active confirmed head revision`,
    }
  }

  const { affectedPlans, competingProposals, pinWillClear } =
    collectAffectedPlansAndCompetingProposals(state, latest)
  const fingerprint = buildImpactFingerprint(
    state,
    reviewer,
    latest,
    input.intent,
    affectedPlans,
    competingProposals,
    pinWillClear,
  )

  const preview: OwnerImpactPreview = {
    impact_fingerprint: fingerprint,
    partition_rev: state.partition_rev,
    intent: input.intent,
    target: {
      id: latest.id,
      rev: latest.rev,
      kind: latest.kind,
      stage: latest.stage,
      topic: latest.topic,
      conditions: latest.conditions,
      text: latest.text,
      actor_id: latest.actor_id,
    },
    affected_plans: affectedPlans,
    competing_pending_proposals: competingProposals,
    pin_will_clear: pinWillClear,
    prior_rev_will_not_reactivate: latest.rev > 1,
    prior_rev: latest.rev > 1 ? latest.rev - 1 : null,
  }

  return { ok: true, preview }
}

/**
 * Pure owner `reopen` transition (D2 §5.2, §5.3, R01).
 * Reopens a terminal rejected proposal into a new `pending` proposal (`origin: 'owner_reopen'`)
 * while preserving original author attribution, agent receipts, and rejection audit trail.
 */
export function applyOwnerReopen(
  state: PartitionState,
  input: OwnerReopenInput,
  now: string,
): OwnerGovernanceTransition {
  const reviewer = input.reviewer.trim()
  const ownerOpId = input.owner_operation_id.trim()
  const proposalId = input.proposal_id.trim()
  const reason = normalizeLineEndings(input.reason).trim()

  if (
    reviewer.length === 0 ||
    ownerOpId.length === 0 ||
    proposalId.length === 0 ||
    reason.length === 0 ||
    !Number.isSafeInteger(input.expected_partition_rev) ||
    input.expected_partition_rev < 1 ||
    !Number.isSafeInteger(input.expected_candidate_rev) ||
    input.expected_candidate_rev < 1 ||
    !isValidUtcTimestamp(now)
  ) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'Reopen requires non-empty reviewer, owner_operation_id, proposal_id, reason, valid revisions, and valid UTC clock',
      },
      mutated: false,
    }
  }

  const oaKey = makeOwnerActionKey(reviewer, ownerOpId)
  const payloadHash = hashOwnerActionPayload('reopen', {
    expected_partition_rev: input.expected_partition_rev,
    proposal_id: proposalId,
    expected_candidate_rev: input.expected_candidate_rev,
    expected_target_rev: input.expected_target_rev,
    reason,
  })
  const existingOa = state.owner_actions[oaKey]
  if (existingOa) {
    if (existingOa.action === 'reopen' && existingOa.payload_hash === payloadHash) {
      return {
        state,
        response: {
          ok: true,
          partition_rev: existingOa.committed_partition_rev,
          replayed: true,
          owner_action_id: existingOa.owner_action_id,
          result: existingOa.result,
        },
        mutated: false,
      }
    }
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'operation_payload_mismatch',
        message: `owner_operation_id "${ownerOpId}" was already used with a different payload`,
      },
      mutated: false,
    }
  }

  if (input.expected_partition_rev !== state.partition_rev) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_partition_rev',
        current_partition_rev: state.partition_rev,
        expected_rev: input.expected_partition_rev,
        current_rev: state.partition_rev,
        message: `Expected partition_rev ${input.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  const src = state.proposals.find((p) => p.id === proposalId)
  if (!src) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'not_found',
        existing_id: proposalId,
        message: `Proposal "${proposalId}" not found`,
      },
      mutated: false,
    }
  }

  const directSucc = findDirectReopenedSuccessor(state.proposals, src.id)
  if (directSucc) {
    const terminalSucc = findTerminalReopenedSuccessor(state.proposals, src.id) ?? directSucc
    if (directSucc.status === 'pending' || terminalSucc.status === 'pending') {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'reopen_already_pending',
          existing_id: terminalSucc.id,
          current_rev: terminalSucc.candidate_rev,
          message: `Proposal "${src.id}" already has a pending reopened successor "${terminalSucc.id}"`,
        },
        mutated: false,
      }
    }
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'proposal_already_resolved',
        existing_id: terminalSucc.id,
        current_rev: terminalSucc.candidate_rev,
        message: `Proposal "${src.id}" was already reopened as "${terminalSucc.id}" (${terminalSucc.status}); reopen from the latest rejected tail if applicable`,
      },
      mutated: false,
    }
  }

  if (src.status !== 'rejected') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'proposal_already_resolved',
        existing_id: src.resulting_record_id ?? src.id,
        current_rev: src.resulting_rev ?? src.candidate_rev,
        message: `Only rejected proposals can be reopened ("${src.id}" is ${src.status})`,
      },
      mutated: false,
    }
  }

  if (input.expected_candidate_rev !== src.candidate_rev) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_candidate_rev',
        existing_id: src.id,
        expected_rev: input.expected_candidate_rev,
        current_rev: src.candidate_rev,
        message: `Expected candidate_rev ${input.expected_candidate_rev} does not match ${src.candidate_rev}`,
      },
      mutated: false,
    }
  }

  if (src.target_record_id !== undefined) {
    const latestTarget = findLatestRevision(state.records, src.target_record_id)
    if (!latestTarget) {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'stale_target_rev',
          existing_id: src.target_record_id,
          expected_rev: input.expected_target_rev ?? src.target_expected_rev,
          message: `Target record "${src.target_record_id}" no longer exists`,
        },
        mutated: false,
      }
    }
    if (latestTarget.status === 'withdrawn') {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'record_already_withdrawn',
          existing_id: latestTarget.id,
          expected_rev: input.expected_target_rev ?? src.target_expected_rev,
          current_rev: latestTarget.rev,
          message: `Target record "${latestTarget.id}" was already withdrawn`,
        },
        mutated: false,
      }
    }
    if (
      latestTarget.status === 'superseded' ||
      latestTarget.rev !== src.target_expected_rev ||
      input.expected_target_rev !== latestTarget.rev
    ) {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'stale_target_rev',
          existing_id: latestTarget.id,
          expected_rev: input.expected_target_rev ?? src.target_expected_rev,
          current_rev: latestTarget.rev,
          message: `Target record "${latestTarget.id}" moved to rev ${latestTarget.rev}`,
        },
        mutated: false,
      }
    }
  } else if (input.expected_target_rev !== null) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_target_rev',
        expected_rev: input.expected_target_rev,
        message: 'Source proposal has no target record; expected_target_rev must be null',
      },
      mutated: false,
    }
  }

  if (
    isFormalCategoryWrite(state.space, src.change.kind, src.change.stage) &&
    src.conclusion_key !== undefined
  ) {
    const occupying = findActiveConfirmedByConclusionKey(
      state.records,
      src.conclusion_key,
      src.target_record_id,
    )
    if (occupying) {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'formal_conclusion_exists',
          existing_id: occupying.id,
          current_rev: occupying.rev,
          message: `Conclusion key is already occupied by confirmed record "${occupying.id}@${occupying.rev}"`,
        },
        mutated: false,
      }
    }
  }

  const allocatedProp = allocateProposalId(state)
  const ownerActionId = allocateOwnerActionId(state)
  const nextPartitionRev = state.partition_rev + 1

  const reopenedProposal: ProposalEntry = {
    id: allocatedProp.id,
    origin: 'owner_reopen',
    candidate_rev: 1,
    status: 'pending',
    space: src.space,
    ...(src.project_id !== undefined ? { project_id: src.project_id } : {}),
    ...(src.owner_actor_id !== undefined ? { owner_actor_id: src.owner_actor_id } : {}),
    ...(src.target_record_id !== undefined
      ? {
          target_record_id: src.target_record_id,
          target_expected_rev: src.target_expected_rev,
        }
      : {}),
    conclusion_category: src.conclusion_category,
    ...(src.conclusion_key !== undefined ? { conclusion_key: src.conclusion_key } : {}),
    change: structuredClone(src.change),
    scope_upgraded: src.scope_upgraded,
    reasons: [...src.reasons],
    actor_id: src.actor_id,
    host: src.host,
    instance: src.instance,
    producer: src.producer,
    owner_action_id: ownerActionId,
    owner_initiated_by: reviewer,
    owner_initiated_at: now,
    owner_reason: reason,
    reopened_from: {
      proposal_id: src.id,
      candidate_rev: src.candidate_rev,
    },
    created_at: now,
    updated_at: now,
    supporting_bases: [...src.supporting_bases],
    contributors: src.contributors.map((c) => ({
      ...c,
      root_source_ids: [...c.root_source_ids],
    })),
  }

  const resultPayload: Readonly<Record<string, unknown>> = {
    action: 'reopen',
    owner_action_id: ownerActionId,
    source_proposal_id: src.id,
    proposal_id: reopenedProposal.id,
    candidate_rev: reopenedProposal.candidate_rev,
    status: reopenedProposal.status,
  }

  const receipt: OwnerActionReceipt = {
    owner_action_id: ownerActionId,
    reviewer,
    owner_operation_id: ownerOpId,
    action: 'reopen',
    recorded_at: now,
    payload_hash: payloadHash,
    committed_partition_rev: nextPartitionRev,
    reason,
    proposal_id: reopenedProposal.id,
    result: resultPayload,
  }

  return {
    state: {
      ...state,
      partition_rev: nextPartitionRev,
      next_proposal_seq: allocatedProp.nextSeq,
      proposals: [...state.proposals, reopenedProposal],
      owner_actions: {
        ...state.owner_actions,
        [oaKey]: receipt,
      },
    },
    response: {
      ok: true,
      partition_rev: nextPartitionRev,
      replayed: false,
      owner_action_id: ownerActionId,
      result: resultPayload,
    },
    mutated: true,
  }
}

/**
 * Pure owner `correct` transition (D2 §5.2, §5.3, R03).
 * Creates an `owner_correct` pending proposal against an active confirmed record
 * without mutating the active record's author, topic, conditions, stage, or kind,
 * keeping the current confirmed record active until explicit approval.
 */
export function applyOwnerCorrect(
  state: PartitionState,
  input: OwnerCorrectInput,
  now: string,
): OwnerGovernanceTransition {
  const reviewer = input.reviewer.trim()
  const ownerOpId = input.owner_operation_id.trim()
  const targetId = input.id.trim()
  const reason = normalizeLineEndings(input.reason).trim()
  const patchText =
    typeof input.patch?.text === 'string' ? normalizeLineEndings(input.patch.text).trim() : ''
  const patchBasis =
    typeof input.patch?.basis === 'string' ? normalizeLineEndings(input.patch.basis).trim() : ''
  const rawPatchRoots = Array.isArray(input.patch?.root_source_ids)
    ? input.patch.root_source_ids
    : []

  if (
    reviewer.length === 0 ||
    ownerOpId.length === 0 ||
    targetId.length === 0 ||
    reason.length === 0 ||
    !Number.isSafeInteger(input.expected_partition_rev) ||
    input.expected_partition_rev < 1 ||
    !Number.isSafeInteger(input.expected_target_rev) ||
    input.expected_target_rev < 1 ||
    patchText.length === 0 ||
    patchBasis.length === 0 ||
    rawPatchRoots.length === 0 ||
    rawPatchRoots.some((r) => typeof r !== 'string' || r.trim().length === 0) ||
    !isValidUtcTimestamp(now)
  ) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'Correct requires non-empty reviewer, owner_operation_id, id, reason, patch.{text,basis,root_source_ids}, and valid UTC clock',
      },
      mutated: false,
    }
  }
  const patchRoots = deduplicateStrings(rawPatchRoots)
  if (patchRoots.length !== rawPatchRoots.length) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'patch.root_source_ids must not contain duplicate entries',
      },
      mutated: false,
    }
  }

  const oaKey = makeOwnerActionKey(reviewer, ownerOpId)
  const payloadHash = hashOwnerActionPayload('correct', {
    expected_partition_rev: input.expected_partition_rev,
    id: targetId,
    expected_target_rev: input.expected_target_rev,
    expected_impact_fingerprint: input.expected_impact_fingerprint ?? null,
    reason,
    patch: {
      text: patchText,
      basis: patchBasis,
      root_source_ids: patchRoots,
    },
  })
  const existingOa = state.owner_actions[oaKey]
  if (existingOa) {
    if (existingOa.action === 'correct' && existingOa.payload_hash === payloadHash) {
      return {
        state,
        response: {
          ok: true,
          partition_rev: existingOa.committed_partition_rev,
          replayed: true,
          owner_action_id: existingOa.owner_action_id,
          result: existingOa.result,
        },
        mutated: false,
      }
    }
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'operation_payload_mismatch',
        message: `owner_operation_id "${ownerOpId}" was already used with a different payload`,
      },
      mutated: false,
    }
  }

  const baseRec = findLatestRevision(state.records, targetId)
  if (!baseRec) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'not_found',
        existing_id: targetId,
        expected_rev: input.expected_target_rev,
        message: `Target record "${targetId}" not found`,
      },
      mutated: false,
    }
  }
  if (baseRec.status === 'withdrawn') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'record_already_withdrawn',
        existing_id: baseRec.id,
        expected_rev: input.expected_target_rev,
        current_rev: baseRec.rev,
        message: `Target record "${baseRec.id}" was already withdrawn`,
      },
      mutated: false,
    }
  }
  if (baseRec.rev !== input.expected_target_rev || baseRec.status !== 'confirmed') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_target_rev',
        existing_id: baseRec.id,
        expected_rev: input.expected_target_rev,
        current_rev: baseRec.rev,
        message: `Target "${baseRec.id}@${input.expected_target_rev}" is no longer the active confirmed head revision`,
      },
      mutated: false,
    }
  }

  const { affectedPlans, competingProposals, pinWillClear } =
    collectAffectedPlansAndCompetingProposals(state, baseRec)
  if (input.expected_impact_fingerprint !== undefined) {
    const currentFingerprint = buildImpactFingerprint(
      state,
      reviewer,
      baseRec,
      'correct',
      affectedPlans,
      competingProposals,
      pinWillClear,
    )
    if (input.expected_impact_fingerprint !== currentFingerprint) {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'stale_impact_preview',
          current_partition_rev: state.partition_rev,
          existing_id: baseRec.id,
          current_rev: baseRec.rev,
          affected_plans: affectedPlans,
          message: 'Impact preview is stale; re-run impact preview before submitting correction',
        },
        mutated: false,
      }
    }
  }

  if (input.expected_partition_rev !== state.partition_rev) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_partition_rev',
        current_partition_rev: state.partition_rev,
        expected_rev: input.expected_partition_rev,
        current_rev: state.partition_rev,
        message: `Expected partition_rev ${input.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  const rejectedPatchReason = detectRejectedContent({
    topic: baseRec.topic,
    text: patchText,
    basis: patchBasis,
    change_reason: reason,
    conditions: baseRec.conditions,
    root_source_ids: patchRoots,
  })
  if (rejectedPatchReason) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: rejectedPatchReason,
      },
      mutated: false,
    }
  }

  const allocatedProp = allocateProposalId(state)
  const ownerActionId = allocateOwnerActionId(state)
  const nextPartitionRev = state.partition_rev + 1

  const contribRoots = deduplicateStrings(
    baseRec.contributors.flatMap((c) => c.root_source_ids),
  )
  const mergedRoots = deduplicateStrings([...contribRoots, ...patchRoots])
  const ownerPatch: OwnerPatch = {
    text: patchText,
    basis: patchBasis,
    root_source_ids: patchRoots,
  }
  const normalizedCond = normalizeConditions(baseRec.conditions)
  const patchedChange: ChangeInput = {
    kind: baseRec.kind,
    stage: baseRec.stage,
    topic: baseRec.topic,
    ...(Object.keys(normalizedCond).length > 0 ? { conditions: normalizedCond } : {}),
    text: patchText,
    basis: patchBasis,
    root_source_ids: mergedRoots,
    replaces: { id: baseRec.id, rev: baseRec.rev },
    ...(baseRec.next_step !== undefined ? { next_step: baseRec.next_step } : {}),
    ...(baseRec.linked_event_id !== undefined ? { linked_event_id: baseRec.linked_event_id } : {}),
    ...(baseRec.participants !== undefined ? { participants: [...baseRec.participants] } : {}),
    ...(baseRec.event_time !== undefined ? { event_time: baseRec.event_time } : {}),
    ...(baseRec.firsthand !== undefined ? { firsthand: baseRec.firsthand } : {}),
  }

  const category = deriveConclusionCategory(baseRec.kind, baseRec.stage)
  const formal = isFormalCategoryWrite(state.space, baseRec.kind, baseRec.stage)
  const target = targetFromPartitionState(state, baseRec.project_id)
  const conclusionKey = formal
    ? makeConclusionKey(target, baseRec.topic, normalizedCond, category)
    : undefined
  const riskReasons = reasons({
    kind: baseRec.kind,
    stage: baseRec.stage,
    space: state.space,
    mutatesFormal: true,
    widensScope: Boolean(baseRec.scope_upgraded),
  })
  const correctedFrom: CorrectedFromRef = {
    id: baseRec.id,
    rev: baseRec.rev,
    ...(baseRec.proposal_id !== undefined ? { proposal_id: baseRec.proposal_id } : {}),
  }
  const baseFirst = baseRec.contributors[0]!
  const nextSupportingBases =
    baseFirst.basis !== patchBasis && !baseRec.supporting_bases.includes(baseFirst.basis)
      ? [...baseRec.supporting_bases, baseFirst.basis]
      : [...baseRec.supporting_bases]

  const correctionProposal: ProposalEntry = {
    id: allocatedProp.id,
    origin: 'owner_correct',
    candidate_rev: 1,
    status: 'pending',
    space: state.space,
    ...(baseRec.project_id !== undefined ? { project_id: baseRec.project_id } : {}),
    ...(state.owner_actor_id !== undefined ? { owner_actor_id: state.owner_actor_id } : {}),
    target_record_id: baseRec.id,
    target_expected_rev: baseRec.rev,
    conclusion_category: category,
    ...(conclusionKey !== undefined ? { conclusion_key: conclusionKey } : {}),
    change: patchedChange,
    scope_upgraded: Boolean(baseRec.scope_upgraded),
    reasons: riskReasons,
    actor_id: baseRec.actor_id,
    host: baseRec.host,
    instance: baseRec.instance,
    producer: baseRec.producer,
    owner_action_id: ownerActionId,
    owner_initiated_by: reviewer,
    owner_initiated_at: now,
    owner_reason: reason,
    owner_edit: true,
    corrected_from: correctedFrom,
    owner_patch: ownerPatch,
    created_at: now,
    updated_at: now,
    supporting_bases: nextSupportingBases,
    contributors: baseRec.contributors.map((c) => ({
      ...c,
      root_source_ids: [...c.root_source_ids],
    })),
  }

  const resultPayload: Readonly<Record<string, unknown>> = {
    action: 'correct',
    owner_action_id: ownerActionId,
    proposal_id: correctionProposal.id,
    candidate_rev: correctionProposal.candidate_rev,
    status: correctionProposal.status,
    target_id: baseRec.id,
    target_rev: baseRec.rev,
  }

  const receipt: OwnerActionReceipt = {
    owner_action_id: ownerActionId,
    reviewer,
    owner_operation_id: ownerOpId,
    action: 'correct',
    recorded_at: now,
    payload_hash: payloadHash,
    committed_partition_rev: nextPartitionRev,
    reason,
    target_ref: { id: baseRec.id, rev: baseRec.rev },
    proposal_id: correctionProposal.id,
    result: resultPayload,
  }

  return {
    state: {
      ...state,
      partition_rev: nextPartitionRev,
      next_proposal_seq: allocatedProp.nextSeq,
      proposals: [...state.proposals, correctionProposal],
      owner_actions: {
        ...state.owner_actions,
        [oaKey]: receipt,
      },
    },
    response: {
      ok: true,
      partition_rev: nextPartitionRev,
      replayed: false,
      owner_action_id: ownerActionId,
      result: resultPayload,
    },
    mutated: true,
  }
}

/**
 * Pure owner `withdraw` transition — Scheme A (D2 §5.2, §5.3, R02).
 * Atomically creates an `approved` `owner_withdraw` audit proposal, marks the target
 * confirmed record `withdrawn` (never resurrecting older superseded revisions), clears
 * any matching project `pinned` entry with `auto_unpin_on_withdraw`, records `owner_actions`,
 * and increments `partition_rev` once.
 */
export function applyOwnerWithdraw(
  state: PartitionState,
  input: OwnerWithdrawInput,
  now: string,
): OwnerGovernanceTransition {
  const reviewer = input.reviewer.trim()
  const ownerOpId = input.owner_operation_id.trim()
  const targetId = input.id.trim()
  const reason = normalizeLineEndings(input.reason).trim()

  if (
    reviewer.length === 0 ||
    ownerOpId.length === 0 ||
    targetId.length === 0 ||
    reason.length === 0 ||
    !Number.isSafeInteger(input.expected_partition_rev) ||
    input.expected_partition_rev < 1 ||
    !Number.isSafeInteger(input.expected_target_rev) ||
    input.expected_target_rev < 1 ||
    !isValidUtcTimestamp(now)
  ) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'Withdraw requires non-empty reviewer, owner_operation_id, id, reason, and valid UTC clock',
      },
      mutated: false,
    }
  }

  const oaKey = makeOwnerActionKey(reviewer, ownerOpId)
  const payloadHash = hashOwnerActionPayload('withdraw', {
    expected_partition_rev: input.expected_partition_rev,
    id: targetId,
    expected_target_rev: input.expected_target_rev,
    expected_impact_fingerprint: input.expected_impact_fingerprint ?? null,
    reason,
  })
  const existingOa = state.owner_actions[oaKey]
  if (existingOa) {
    if (existingOa.action === 'withdraw' && existingOa.payload_hash === payloadHash) {
      return {
        state,
        response: {
          ok: true,
          partition_rev: existingOa.committed_partition_rev,
          replayed: true,
          owner_action_id: existingOa.owner_action_id,
          result: existingOa.result,
        },
        mutated: false,
      }
    }
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'operation_payload_mismatch',
        message: `owner_operation_id "${ownerOpId}" was already used with a different payload`,
      },
      mutated: false,
    }
  }

  const baseRec = findLatestRevision(state.records, targetId)
  if (!baseRec) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'not_found',
        existing_id: targetId,
        expected_rev: input.expected_target_rev,
        message: `Target record "${targetId}" not found`,
      },
      mutated: false,
    }
  }
  if (baseRec.status === 'withdrawn') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'record_already_withdrawn',
        existing_id: baseRec.id,
        expected_rev: input.expected_target_rev,
        current_rev: baseRec.rev,
        message: `Target record "${baseRec.id}" was already withdrawn`,
      },
      mutated: false,
    }
  }
  if (baseRec.rev !== input.expected_target_rev || baseRec.status !== 'confirmed') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_target_rev',
        existing_id: baseRec.id,
        expected_rev: input.expected_target_rev,
        current_rev: baseRec.rev,
        message: `Target "${baseRec.id}@${input.expected_target_rev}" is no longer the active confirmed head revision`,
      },
      mutated: false,
    }
  }

  const { affectedPlans, competingProposals, pinWillClear } =
    collectAffectedPlansAndCompetingProposals(state, baseRec)
  if (input.expected_impact_fingerprint !== undefined) {
    const currentFingerprint = buildImpactFingerprint(
      state,
      reviewer,
      baseRec,
      'withdraw',
      affectedPlans,
      competingProposals,
      pinWillClear,
    )
    if (input.expected_impact_fingerprint !== currentFingerprint) {
      return {
        state,
        response: {
          ok: false,
          outcome: 'conflict',
          conflict_code: 'stale_impact_preview',
          current_partition_rev: state.partition_rev,
          existing_id: baseRec.id,
          current_rev: baseRec.rev,
          affected_plans: affectedPlans,
          message: 'Impact preview is stale; re-run impact preview before confirming withdrawal',
        },
        mutated: false,
      }
    }
  }

  if (input.expected_partition_rev !== state.partition_rev) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_partition_rev',
        current_partition_rev: state.partition_rev,
        expected_rev: input.expected_partition_rev,
        current_rev: state.partition_rev,
        message: `Expected partition_rev ${input.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  const rejectedReasonCheck = detectRejectedContent({
    topic: baseRec.topic,
    text: baseRec.text,
    basis: reason,
    conditions: baseRec.conditions,
    root_source_ids: baseRec.root_source_ids,
  })
  if (rejectedReasonCheck) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: rejectedReasonCheck,
      },
      mutated: false,
    }
  }

  const allocatedProp = allocateProposalId(state)
  const ownerActionId = allocateOwnerActionId(state)
  const nextPartitionRev = state.partition_rev + 1

  const baseFirst = baseRec.contributors[0]!
  const contribRoots = deduplicateStrings(
    baseRec.contributors.flatMap((c) => c.root_source_ids),
  )
  const normalizedCond = normalizeConditions(baseRec.conditions)
  const category = deriveConclusionCategory(baseRec.kind, baseRec.stage)
  const formal = isFormalCategoryWrite(state.space, baseRec.kind, baseRec.stage)
  const target = targetFromPartitionState(state, baseRec.project_id)
  const conclusionKey = formal
    ? makeConclusionKey(target, baseRec.topic, normalizedCond, category)
    : undefined
  const riskReasons = reasons({
    kind: baseRec.kind,
    stage: baseRec.stage,
    space: state.space,
    mutatesFormal: true,
    widensScope: Boolean(baseRec.scope_upgraded),
  })

  const withdrawProposal: ProposalEntry = {
    id: allocatedProp.id,
    origin: 'owner_withdraw',
    candidate_rev: 1,
    status: 'approved',
    space: state.space,
    ...(baseRec.project_id !== undefined ? { project_id: baseRec.project_id } : {}),
    ...(state.owner_actor_id !== undefined ? { owner_actor_id: state.owner_actor_id } : {}),
    target_record_id: baseRec.id,
    target_expected_rev: baseRec.rev,
    conclusion_category: category,
    ...(conclusionKey !== undefined ? { conclusion_key: conclusionKey } : {}),
    change: {
      kind: baseRec.kind,
      stage: baseRec.stage,
      topic: baseRec.topic,
      ...(Object.keys(normalizedCond).length > 0 ? { conditions: normalizedCond } : {}),
      text: baseRec.text,
      basis: baseFirst.basis,
      root_source_ids: contribRoots,
      action: 'withdraw',
      replaces: { id: baseRec.id, rev: baseRec.rev },
    },
    scope_upgraded: Boolean(baseRec.scope_upgraded),
    reasons: riskReasons,
    actor_id: baseRec.actor_id,
    host: baseRec.host,
    instance: baseRec.instance,
    producer: baseRec.producer,
    owner_action_id: ownerActionId,
    owner_initiated_by: reviewer,
    owner_initiated_at: now,
    owner_reason: reason,
    corrected_from: {
      id: baseRec.id,
      rev: baseRec.rev,
      ...(baseRec.proposal_id !== undefined ? { proposal_id: baseRec.proposal_id } : {}),
    },
    created_at: now,
    updated_at: now,
    supporting_bases: [...baseRec.supporting_bases],
    contributors: baseRec.contributors.map((c) => ({
      ...c,
      root_source_ids: [...c.root_source_ids],
    })),
    reviewed_at: now,
    reviewer,
    review_note: reason,
    resulting_record_id: baseRec.id,
    resulting_rev: baseRec.rev,
  }

  const recIdx = state.records.findIndex(
    (r) => r.id === baseRec.id && r.rev === baseRec.rev,
  )
  const withdrawnRecord: RecordEntry = {
    ...baseRec,
    status: 'withdrawn',
    withdrawn_at: now,
    withdrawn_by: reviewer,
    withdrawn_reason: reason,
    withdrawal_proposal_id: withdrawProposal.id,
    updated_at: now,
  }
  const nextRecords = state.records.slice()
  nextRecords[recIdx] = withdrawnRecord

  let nextPinHistory = state.pin_history
  if (pinWillClear && state.space === 'project') {
    const autoUnpinEvent: PinAuditEvent = {
      action: 'auto_unpin_on_withdraw',
      id: baseRec.id,
      rev: baseRec.rev,
      owner_action_id: ownerActionId,
      reviewer,
      timestamp: now,
      reason,
    }
    nextPinHistory = [...(state.pin_history ?? []), autoUnpinEvent]
  }

  const resultPayload: Readonly<Record<string, unknown>> = {
    action: 'withdraw',
    owner_action_id: ownerActionId,
    proposal_id: withdrawProposal.id,
    proposal_status: 'approved',
    record_id: baseRec.id,
    record_rev: baseRec.rev,
    record_status: 'withdrawn',
    pin_cleared: pinWillClear,
  }

  const receipt: OwnerActionReceipt = {
    owner_action_id: ownerActionId,
    reviewer,
    owner_operation_id: ownerOpId,
    action: 'withdraw',
    recorded_at: now,
    payload_hash: payloadHash,
    committed_partition_rev: nextPartitionRev,
    reason,
    target_ref: { id: baseRec.id, rev: baseRec.rev },
    proposal_id: withdrawProposal.id,
    result: resultPayload,
  }

  return {
    state: {
      ...state,
      partition_rev: nextPartitionRev,
      next_proposal_seq: allocatedProp.nextSeq,
      records: nextRecords,
      proposals: [...state.proposals, withdrawProposal],
      owner_actions: {
        ...state.owner_actions,
        [oaKey]: receipt,
      },
      ...(state.space === 'project'
        ? {
            pinned: pinWillClear ? null : (state.pinned ?? null),
            pin_history: nextPinHistory ?? [],
          }
        : {}),
    },
    response: {
      ok: true,
      partition_rev: nextPartitionRev,
      replayed: false,
      owner_action_id: ownerActionId,
      result: resultPayload,
    },
    mutated: true,
  }
}

/**
 * Pure owner `pin` / `unpin` transition (D2 §5.1, §5.2, L01).
 * Restricted to project partitions and active confirmed non-preference formal records,
 * enforcing explicit `expected_pinned` optimistic concurrency (`null` when empty).
 */
export function applyOwnerPin(
  state: PartitionState,
  input: OwnerPinInput,
  now: string,
): OwnerGovernanceTransition {
  const reviewer = input.reviewer.trim()
  const ownerOpId = input.owner_operation_id.trim()

  if (state.space !== 'project') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'Pinning is only supported on project partitions',
      },
      mutated: false,
    }
  }

  if (
    reviewer.length === 0 ||
    ownerOpId.length === 0 ||
    !Number.isSafeInteger(input.expected_partition_rev) ||
    input.expected_partition_rev < 1 ||
    !isValidUtcTimestamp(now) ||
    (input.action === 'pin' &&
      (input.id.trim().length === 0 || !Number.isSafeInteger(input.rev) || input.rev < 1)) ||
    (input.action === 'unpin' && input.expected_pinned === null)
  ) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: 'Invalid pin/unpin input parameters',
      },
      mutated: false,
    }
  }

  const oaAction: OwnerActionType = input.action
  const oaKey = makeOwnerActionKey(reviewer, ownerOpId)
  const normalizedExpectedPinned =
    input.expected_pinned === null
      ? null
      : { id: input.expected_pinned.id.trim(), rev: input.expected_pinned.rev }
  const payloadHash = hashOwnerActionPayload(
    oaAction,
    input.action === 'pin'
      ? {
          expected_partition_rev: input.expected_partition_rev,
          expected_pinned: normalizedExpectedPinned,
          id: input.id.trim(),
          rev: input.rev,
        }
      : {
          expected_partition_rev: input.expected_partition_rev,
          expected_pinned: normalizedExpectedPinned,
        },
  )

  const existingOa = state.owner_actions[oaKey]
  if (existingOa) {
    if (existingOa.action === oaAction && existingOa.payload_hash === payloadHash) {
      return {
        state,
        response: {
          ok: true,
          partition_rev: existingOa.committed_partition_rev,
          replayed: true,
          owner_action_id: existingOa.owner_action_id,
          result: existingOa.result,
        },
        mutated: false,
      }
    }
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'operation_payload_mismatch',
        message: `owner_operation_id "${ownerOpId}" was already used with a different payload`,
      },
      mutated: false,
    }
  }

  if (input.expected_partition_rev !== state.partition_rev) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_partition_rev',
        current_partition_rev: state.partition_rev,
        expected_rev: input.expected_partition_rev,
        current_rev: state.partition_rev,
        message: `Expected partition_rev ${input.expected_partition_rev} does not match current ${state.partition_rev}`,
      },
      mutated: false,
    }
  }

  const currentPinned = state.pinned ? { id: state.pinned.id, rev: state.pinned.rev } : null
  const pinnedMatches =
    (currentPinned === null && normalizedExpectedPinned === null) ||
    (currentPinned !== null &&
      normalizedExpectedPinned !== null &&
      currentPinned.id === normalizedExpectedPinned.id &&
      currentPinned.rev === normalizedExpectedPinned.rev)

  if (!pinnedMatches) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'pin_conflict',
        current_pinned: currentPinned,
        message: 'Current pinned state does not match expected_pinned; refresh before retrying',
      },
      mutated: false,
    }
  }

  const ownerActionId = allocateOwnerActionId(state)
  const nextPartitionRev = state.partition_rev + 1

  if (input.action === 'unpin') {
    const targetToUnpin = currentPinned!
    const unpinEvent: PinAuditEvent = {
      action: 'unpin',
      id: targetToUnpin.id,
      rev: targetToUnpin.rev,
      owner_action_id: ownerActionId,
      reviewer,
      timestamp: now,
    }
    const resultPayload: Readonly<Record<string, unknown>> = {
      action: 'unpin',
      owner_action_id: ownerActionId,
      pinned: null,
      unpinned_ref: targetToUnpin,
    }
    const receipt: OwnerActionReceipt = {
      owner_action_id: ownerActionId,
      reviewer,
      owner_operation_id: ownerOpId,
      action: 'unpin',
      recorded_at: now,
      payload_hash: payloadHash,
      committed_partition_rev: nextPartitionRev,
      target_ref: targetToUnpin,
      result: resultPayload,
    }
    return {
      state: {
        ...state,
        partition_rev: nextPartitionRev,
        pinned: null,
        pin_history: [...(state.pin_history ?? []), unpinEvent],
        owner_actions: {
          ...state.owner_actions,
          [oaKey]: receipt,
        },
      },
      response: {
        ok: true,
        partition_rev: nextPartitionRev,
        replayed: false,
        owner_action_id: ownerActionId,
        result: resultPayload,
      },
      mutated: true,
    }
  }

  // action === 'pin'
  const pinId = input.id.trim()
  const pinRev = input.rev
  const latest = findLatestRevision(state.records, pinId)
  const exact = state.records.find((r) => r.id === pinId && r.rev === pinRev)

  if (!latest || !exact) {
    return {
      state,
      response: {
        ok: false,
        outcome: 'not_found',
        existing_id: pinId,
        expected_rev: pinRev,
        message: `Target record "${pinId}@${pinRev}" not found`,
      },
      mutated: false,
    }
  }
  if (latest.status === 'withdrawn') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'record_already_withdrawn',
        existing_id: latest.id,
        expected_rev: pinRev,
        current_rev: latest.rev,
        message: `Target record "${latest.id}" was withdrawn and cannot be pinned`,
      },
      mutated: false,
    }
  }
  if (exact.kind === 'preference' || exact.kind === 'working_plan') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'invalid_request',
        message: `Cannot pin ${exact.kind} records; only confirmed non-preference formal records can be pinned`,
      },
      mutated: false,
    }
  }
  if (latest.rev !== pinRev || exact.status !== 'confirmed') {
    return {
      state,
      response: {
        ok: false,
        outcome: 'conflict',
        conflict_code: 'stale_target_rev',
        existing_id: latest.id,
        expected_rev: pinRev,
        current_rev: latest.rev,
        message: `Target "${pinId}@${pinRev}" is not an active confirmed revision`,
      },
      mutated: false,
    }
  }

  const nextPinned = {
    id: exact.id,
    rev: exact.rev,
    pinned_at: now,
    pinned_by: reviewer,
    owner_action_id: ownerActionId,
  }
  const pinEvent: PinAuditEvent = {
    action: 'pin',
    id: exact.id,
    rev: exact.rev,
    owner_action_id: ownerActionId,
    reviewer,
    timestamp: now,
  }
  const resultPayload: Readonly<Record<string, unknown>> = {
    action: 'pin',
    owner_action_id: ownerActionId,
    pinned: { id: exact.id, rev: exact.rev },
  }
  const receipt: OwnerActionReceipt = {
    owner_action_id: ownerActionId,
    reviewer,
    owner_operation_id: ownerOpId,
    action: 'pin',
    recorded_at: now,
    payload_hash: payloadHash,
    committed_partition_rev: nextPartitionRev,
    target_ref: { id: exact.id, rev: exact.rev },
    result: resultPayload,
  }

  return {
    state: {
      ...state,
      partition_rev: nextPartitionRev,
      pinned: nextPinned,
      pin_history: [...(state.pin_history ?? []), pinEvent],
      owner_actions: {
        ...state.owner_actions,
        [oaKey]: receipt,
      },
    },
    response: {
      ok: true,
      partition_rev: nextPartitionRev,
      replayed: false,
      owner_action_id: ownerActionId,
      result: resultPayload,
    },
    mutated: true,
  }
}
