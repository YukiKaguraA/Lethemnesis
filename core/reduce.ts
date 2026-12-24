import {
  SCHEMA_VERSION,
  deriveConclusionCategory,
} from './types.ts'
import type {
  BatchReviewTransition,
  BindingContext,
  ChangeInput,
  ContributorEntry,
  OperationReceipt,
  PartitionKey,
  PartitionState,
  ProposalEntry,
  ProposeOptions,
  ProposeResult,
  ProposeTransition,
  RecordEntry,
  ReviewDecisionInput,
  ReviewDecisionResult,
  ReviewTransition,
  SeedRecordInput,
  Space,
  Target,
} from './types.ts'
import {
  deduplicateStrings,
  hashOperationPayload,
  isFormalCategoryWrite,
  makeConclusionKey,
  makeEquivalenceKey,
  makeOperationKey,
  normalizeConditions,
  normalizeLineEndings,
  reasons,
  validateBinding,
  validateChangeInput,
  validateTarget,
} from './policy.ts'

export function createEmptyPartitionState(key: PartitionKey): PartitionState {
  if (key.space === 'project') {
    return {
      schema_version: SCHEMA_VERSION,
      space: 'project',
      project_id: key.project_id,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
    }
  }
  if (key.space === 'personal') {
    return {
      schema_version: SCHEMA_VERSION,
      space: 'personal',
      owner_actor_id: key.actor_id,
      next_record_seq: 1,
      next_proposal_seq: 1,
      records: [],
      proposals: [],
      operations: {},
    }
  }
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

function stripReviewUrl(result: ProposeResult): ProposeResult {
  if (result.review_url === undefined) return result
  const { review_url: _ephemeral, ...portable } = result
  return portable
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

function withOperationReceipt(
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
    result: stripReviewUrl(result),
    recorded_at: now,
  }
  return {
    ...state,
    operations: {
      ...state.operations,
      [opKey]: receipt,
    },
  }
}

/**
 * Pure state transition for `propose(target, change, operation_id)`.
 * Enforces the locked 6-step evaluation order with zero disk I/O and injected clock.
 */
export function reducePropose(
  state: PartitionState,
  rawBinding: BindingContext,
  rawTarget: Target,
  rawChange: ChangeInput | Record<string, unknown>,
  rawOperationId: string,
  options: ProposeOptions,
): ProposeTransition {
  // Step 1: Structure, binding & permission validation -> unbound or needs_input
  const bindingCheck = validateBinding(rawBinding)
  if (!bindingCheck.ok) {
    return { state, result: bindingCheck.result, mutated: false }
  }
  const binding = bindingCheck.binding

  if (typeof rawOperationId !== 'string' || rawOperationId.trim().length === 0) {
    return {
      state,
      result: {
        status: 'needs_input',
        reasons: [],
        message: 'operation_id must be a non-empty string',
        missing_fields: ['operation_id'],
      },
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
        result: { status: 'needs_input', reasons: [], message: 'Target global does not match partition state' },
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
        result: {
          status: 'needs_input',
          reasons: [],
          message: 'Personal partition does not match bound actor',
        },
        mutated: false,
      }
    }
  }

  const changeCheck = validateChangeInput(target, rawChange, binding, options)
  if (!changeCheck.ok) {
    return { state, result: changeCheck.result, mutated: false }
  }
  const { change, sanitizedChange, widensScope } = changeCheck.value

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
      const baseResult = stripReviewUrl(existingReceipt.result)
      if (
        baseResult.candidate_rev !== undefined &&
        typeof baseResult.id === 'string' &&
        baseResult.id.length > 0 &&
        (baseResult.status === 'pending' || baseResult.status === 'duplicate')
      ) {
        const liveReviewUrl = buildProposalReviewUrl(
          options.reviewBaseUrl,
          partitionInfo,
          baseResult.id,
        )
        return {
          state,
          result: liveReviewUrl ? { ...baseResult, review_url: liveReviewUrl } : baseResult,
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

  // Step 3: Revision conflict check
  const conditions = normalizeConditions(sanitizedChange.conditions)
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

  const contributor: ContributorEntry = {
    actor_id: binding.actor_id,
    host: binding.host,
    instance: binding.instance,
    producer: binding.producer,
    basis: sanitizedChange.basis,
    root_source_ids: sanitizedChange.root_source_ids,
    timestamp: options.now,
  }

  // Step 5: Equivalent content deduplication
  // 5a. Previously rejected proposals are never re-enqueued by repeated restatement.
  const matchingRejected = state.proposals.find(
    (p) =>
      p.status === 'rejected' &&
      p.scope_upgraded === widensScope &&
      makeEquivalenceKey(target, p.change) === incomingEquivKey,
  )
  if (matchingRejected) {
    const reviewUrl = buildProposalReviewUrl(
      options.reviewBaseUrl,
      partitionInfo,
      matchingRejected.id,
    )
    const dupResult: ProposeResult = {
      status: 'duplicate',
      id: matchingRejected.id,
      candidate_rev: matchingRejected.candidate_rev,
      reasons: riskReasons,
      ...(reviewUrl ? { review_url: reviewUrl } : {}),
      message: 'Equivalent proposal was previously rejected and will not be re-enqueued',
    }
    const nextState = withOperationReceipt(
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
    const nextState = withOperationReceipt(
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
  if (!widensScope) {
    const matchingRecordIndex = state.records.findIndex(
      (r) =>
        (r.status === 'normal' || r.status === 'confirmed') &&
        makeEquivalenceKey(target, r) === incomingEquivKey,
    )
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
      const nextState = withOperationReceipt(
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
      const nextState = withOperationReceipt(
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
      const nextState = withOperationReceipt(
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
    const nextState = withOperationReceipt(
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

  const nextState = withOperationReceipt(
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

/**
 * Pure state transition for owner review decisions (`approve`, `reject`, `defer`).
 * Strictly verifies `expected_candidate_rev` and `expected_target_rev`.
 */
export function applyReviewDecision(
  state: PartitionState,
  decision: ReviewDecisionInput,
  now: string,
): ReviewTransition {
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
        state: { ...state, records: nextRecords, proposals: nextProposals },
        result: {
          ok: true,
          outcome: 'approved',
          proposal_id: proposal.id,
          candidate_rev: proposal.candidate_rev,
          record_id: latest.id,
          record_rev: latest.rev,
        },
        mutated: true,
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
      supersede_reason: reviewNote || proposal.change.basis,
      updated_at: now,
    }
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
      text: proposal.change.text,
      basis: proposal.change.basis,
      supporting_bases: proposal.supporting_bases,
      root_source_ids: proposal.change.root_source_ids,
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
      operation_id: proposal.operation_id,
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
      state: { ...state, records: nextRecords, proposals: nextProposals },
      result: {
        ok: true,
        outcome: 'approved',
        proposal_id: proposal.id,
        candidate_rev: proposal.candidate_rev,
        record_id: confirmedNew.id,
        record_rev: confirmedNew.rev,
      },
      mutated: true,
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
    operation_id: proposal.operation_id,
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

/**
 * Pure batch owner review transition.
 * Upfront rejects batches containing duplicate proposal IDs or mutually exclusive approvals
 * targeting the same record ID or conclusion key without mutating state.
 */
export function applyBatchReview(
  state: PartitionState,
  decisions: readonly ReviewDecisionInput[],
  now: string,
): BatchReviewTransition {
  if (decisions.length === 0) {
    return {
      state,
      result: { ok: true, results: [] },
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

  for (const decision of decisions) {
    const transition = applyReviewDecision(currentState, decision, now)
    currentState = transition.state
    if (transition.mutated) anyMutated = true
    results.push(transition.result)
  }

  return {
    state: currentState,
    result: {
      ok: results.every((r) => r.ok),
      results,
    },
    mutated: anyMutated,
  }
}
