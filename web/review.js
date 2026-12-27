'use strict'

;(function () {
  const RISK_LABELS = {
    global_change: '全局生效 (global_change)',
    decision_change: '正式决定 (decision_change)',
    long_term_preference: '长期偏好 (long_term_preference)',
    prod_status: '生产部署/验收状态 (prod_status)',
    formal_revision: '变更现行正式结论 (formal_revision)',
    scope_upgrade: '个人选摘公开 (scope_upgrade)',
  }

  const CONFLICT_LABELS = {
    stale_candidate_rev: '候选提议版本已更新，请先刷新并重新核对最新依据与差异。',
    stale_target_rev: '现行原结论版本已发生变化，未覆盖任何状态，请先刷新并重新核对差异。',
    proposal_already_resolved: '该提议已在其他窗口完成处理，当前页面未覆盖已有结果，请刷新状态。',
    mutually_exclusive_batch: '勾选了互斥的候选提议，无法批量同时通过，本次批量操作未写入任何变更。',
    record_already_withdrawn: '目标记录已被撤回，请先刷新页面查看最新状态。',
    formal_conclusion_exists: '同一结论键下已存在其他已确认正式结论，请先刷新并核对冲突项。',
    reopen_already_pending: '该驳回提议已被重开且仍处于待审队列中，未重复创建候选，请刷新查看。',
    stale_partition_rev: '当前分区版本已变化，请先刷新页面查看最新状态后再操作。',
    stale_impact_preview: '影响预览已过期或受影响的活跃方案已发生变化，请重新获取最新影响预览。',
    pin_conflict: '项目置顶槽位已在其他窗口发生变化，未静默覆盖，请先刷新查看当前置顶项。',
    operation_payload_mismatch: '同一操作号被用于不同载荷，服务端已拒绝覆盖。',
    working_plan_exists: '同键已存在工作方案链，请刷新核对末版引用。',
    revision_mismatch: '目标版本号已变化，请先刷新核对最新版本。',
  }

  const ORIGIN_LABELS = {
    agent_propose: 'Agent 提议',
    owner_reopen: '主人重开 (owner_reopen)',
    owner_correct: '主人更正 (owner_correct)',
    owner_withdraw: '主人撤回 (owner_withdraw)',
  }

  let ownerOpSeq = 0

  function generateOwnerOperationId(prefix) {
    ownerOpSeq += 1
    const suffix =
      typeof window !== 'undefined' &&
      window.crypto &&
      typeof window.crypto.randomUUID === 'function'
        ? window.crypto.randomUUID()
        : String(Date.now()) + '-' + Math.random().toString(16).slice(2, 10) + '-' + String(ownerOpSeq)
    return prefix + '-' + suffix
  }

  const appState = {
    data: null,
    activeTab: 'pending',
    linkTarget: parseReviewLinkTarget(window.location ? window.location.search : ''),
    linkAutoApplied: false,
    highlightScrolled: false,
    selectedKeys: new Set(),
    cardNotes: new Map(),
    reopenReasons: new Map(),
    pendingScopeFilter: 'all',
    pendingSearchQuery: '',
    confirmedScopeFilter: 'all',
    confirmedSearchQuery: '',
    historyStatusFilter: 'all',
    historyScopeFilter: 'all',
    governance: null,
    lastBatchOutcome: null,
    lastExportBundle: null,
    lastExportObjectUrl: null,
    busy: false,
  }

  const els = {
    hostBadge: document.getElementById('host-badge'),
    statPending: document.getElementById('stat-pending'),
    statConfirmed: document.getElementById('stat-confirmed'),
    statHistory: document.getElementById('stat-history'),
    reviewerInput: document.getElementById('reviewer-input'),
    refreshBtn: document.getElementById('refresh-btn'),

    tabBtnPending: document.getElementById('tab-btn-pending'),
    tabBtnConfirmed: document.getElementById('tab-btn-confirmed'),
    tabBtnHistory: document.getElementById('tab-btn-history'),
    tabBtnTransfer: document.getElementById('tab-btn-transfer'),
    tabCountPending: document.getElementById('tab-count-pending'),
    tabCountConfirmed: document.getElementById('tab-count-confirmed'),
    tabCountHistory: document.getElementById('tab-count-history'),
    panelPending: document.getElementById('panel-pending'),
    panelConfirmed: document.getElementById('panel-confirmed'),
    panelHistory: document.getElementById('panel-history'),
    panelTransfer: document.getElementById('panel-transfer'),

    alertBanner: document.getElementById('alert-banner'),
    alertTitle: document.getElementById('alert-title'),
    alertMessage: document.getElementById('alert-message'),
    alertRefreshBtn: document.getElementById('alert-refresh-btn'),
    alertDismissBtn: document.getElementById('alert-dismiss-btn'),

    briefBanner: document.getElementById('brief-banner'),
    briefSummaryTitle: document.getElementById('brief-summary-title'),
    briefPreviewBox: document.getElementById('brief-preview-box'),
    briefLines: document.getElementById('brief-lines'),
    briefDismissBtn: document.getElementById('brief-dismiss-btn'),

    governanceDrawer: document.getElementById('governance-drawer'),
    governanceModeBadge: document.getElementById('governance-mode-badge'),
    governanceTitle: document.getElementById('governance-title'),
    governanceCloseBtn: document.getElementById('governance-close-btn'),
    governanceImpactSummary: document.getElementById('governance-impact-summary'),
    governanceImpactWarnings: document.getElementById('governance-impact-warnings'),
    governanceAffectedBox: document.getElementById('governance-affected-box'),
    governanceAffectedList: document.getElementById('governance-affected-list'),
    governanceCompetingBox: document.getElementById('governance-competing-box'),
    governanceCompetingList: document.getElementById('governance-competing-list'),
    governanceForm: document.getElementById('governance-form'),
    governanceCorrectFields: document.getElementById('governance-correct-fields'),
    governancePatchText: document.getElementById('governance-patch-text'),
    governancePatchBasis: document.getElementById('governance-patch-basis'),
    governancePatchRoots: document.getElementById('governance-patch-roots'),
    governanceWithdrawFields: document.getElementById('governance-withdraw-fields'),
    governanceWithdrawConfirm: document.getElementById('governance-withdraw-confirm'),
    governanceReason: document.getElementById('governance-reason'),
    governanceError: document.getElementById('governance-error'),
    governanceRepreviewBtn: document.getElementById('governance-repreview-btn'),
    governanceSubmitBtn: document.getElementById('governance-submit-btn'),

    pendingScopeFilter: document.getElementById('pending-scope-filter'),
    pendingSearchInput: document.getElementById('pending-search-input'),
    batchNoteInput: document.getElementById('batch-note-input'),
    batchSelectedLabel: document.getElementById('batch-selected-label'),
    batchClearBtn: document.getElementById('batch-clear-btn'),
    batchApproveBtn: document.getElementById('batch-approve-btn'),
    batchRejectBtn: document.getElementById('batch-reject-btn'),
    batchWarning: document.getElementById('batch-warning'),
    batchResults: document.getElementById('batch-results'),
    highlightNotice: document.getElementById('highlight-notice'),
    pendingList: document.getElementById('pending-list'),

    confirmedScopeFilter: document.getElementById('confirmed-scope-filter'),
    confirmedSearchInput: document.getElementById('confirmed-search-input'),
    confirmedList: document.getElementById('confirmed-list'),

    historyStatusFilter: document.getElementById('history-status-filter'),
    historyScopeFilter: document.getElementById('history-scope-filter'),
    historyList: document.getElementById('history-list'),

    exportForm: document.getElementById('export-form'),
    exportProjectSelect: document.getElementById('export-project-select'),
    exportIncludeGlobal: document.getElementById('export-include-global'),
    exportIncludePersonal: document.getElementById('export-include-personal'),
    exportPersonalActor: document.getElementById('export-personal-actor'),
    personalActorsList: document.getElementById('personal-actors-list'),
    exportSubmitBtn: document.getElementById('export-submit-btn'),
    exportStatus: document.getElementById('export-status'),
    exportOutputSection: document.getElementById('export-output-section'),
    exportMeta: document.getElementById('export-meta'),
    exportDownloadBtn: document.getElementById('export-download-btn'),
    exportCopyBtn: document.getElementById('export-copy-btn'),
    exportJsonOutput: document.getElementById('export-json-output'),

    restoreForm: document.getElementById('restore-form'),
    restoreTargetDir: document.getElementById('restore-target-dir'),
    restoreFileInput: document.getElementById('restore-file-input'),
    restoreBundleInput: document.getElementById('restore-bundle-input'),
    restoreBundlePreview: document.getElementById('restore-bundle-preview'),
    restoreBindingsInput: document.getElementById('restore-bindings-input'),
    restoreSubmitBtn: document.getElementById('restore-submit-btn'),
    restoreResult: document.getElementById('restore-result'),

    projectsList: document.getElementById('projects-list'),
    projectRegisterForm: document.getElementById('project-register-form'),
    projectIdInput: document.getElementById('project-id-input'),
    projectNameInput: document.getElementById('project-name-input'),
    projectPathsInput: document.getElementById('project-paths-input'),
    projectRegisterBtn: document.getElementById('project-register-btn'),
    projectRegisterStatus: document.getElementById('project-register-status'),
  }

  function parseReviewLinkTarget(searchStr) {
    try {
      const params = new URLSearchParams(searchStr || '')
      const rawProposal = (params.get('proposal') || '').trim()
      if (!rawProposal) return null

      const rawSpace = (params.get('space') || '').trim()
      const rawProjectId = (params.get('project_id') || '').trim()
      const rawActorId = (params.get('actor_id') || '').trim()

      if (!rawSpace) {
        return {
          mode: 'legacy',
          proposalId: rawProposal,
          partitionKey: null,
        }
      }

      if (rawSpace === 'global') {
        return {
          mode: 'scoped',
          proposalId: rawProposal,
          partitionKey: { space: 'global' },
        }
      }

      if (rawSpace === 'project' && rawProjectId) {
        return {
          mode: 'scoped',
          proposalId: rawProposal,
          partitionKey: { space: 'project', project_id: rawProjectId },
        }
      }

      if (rawSpace === 'personal' && rawActorId) {
        return {
          mode: 'scoped',
          proposalId: rawProposal,
          partitionKey: { space: 'personal', actor_id: rawActorId },
        }
      }

      return {
        mode: 'invalid_scope',
        proposalId: rawProposal,
        partitionKey: null,
        rawSpace,
        rawProjectId,
        rawActorId,
      }
    } catch {
      return null
    }
  }

  function samePartitionKey(a, b) {
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
    if (a.space !== b.space) return false
    if (a.space === 'global') return true
    if (a.space === 'project') return a.project_id === b.project_id
    if (a.space === 'personal') return a.actor_id === b.actor_id
    return false
  }

  function buildScopedSearch(pk, proposalId) {
    const params = new URLSearchParams()
    if (pk && pk.space) {
      params.set('space', pk.space)
      if (pk.space === 'project' && pk.project_id) {
        params.set('project_id', pk.project_id)
      } else if (pk.space === 'personal' && pk.actor_id) {
        params.set('actor_id', pk.actor_id)
      }
    }
    params.set('proposal', proposalId)
    return '?' + params.toString()
  }

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="lethemnesis-csrf"]')
    if (!meta) return ''
    return meta.getAttribute('content') || ''
  }

  function getReviewerName() {
    const raw = els.reviewerInput ? els.reviewerInput.value.trim() : ''
    return raw.length > 0 ? raw : 'owner'
  }

  function el(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }

  function partitionKeyId(pk) {
    if (!pk || typeof pk !== 'object') return 'unknown'
    if (pk.space === 'global') return 'global'
    if (pk.space === 'project') return 'project:' + (pk.project_id || '')
    if (pk.space === 'personal') return 'personal:' + (pk.actor_id || '')
    return String(pk.space || 'unknown')
  }

  function proposalItemKey(item) {
    return partitionKeyId(item.partition_key) + '::' + item.proposal.id
  }

  function formatScopeLabel(pk, projectsMap) {
    if (!pk) return '未知范围'
    if (pk.space === 'global') return '全局空间 (global)'
    if (pk.space === 'project') {
      const entry = projectsMap.get(pk.project_id)
      if (entry && entry.display_name) {
        return '项目 ' + entry.display_name + ' (project:' + pk.project_id + ')'
      }
      return '项目 project:' + pk.project_id
    }
    if (pk.space === 'personal') {
      return '个人空间 (personal:' + pk.actor_id + ')'
    }
    return String(pk.space)
  }

  function formatConditions(conditions) {
    if (!conditions || typeof conditions !== 'object') return []
    const entries = Object.entries(conditions).filter((pair) => pair[1] !== undefined && pair[1] !== '')
    entries.sort((a, b) => a[0].localeCompare(b[0]))
    return entries.map((pair) => pair[0] + '=' + String(pair[1]))
  }

  function formatRiskLabel(reason) {
    return RISK_LABELS[reason] || reason
  }

  function getExpectedTargetRev(item) {
    const proposal = item.proposal
    if (proposal.target_record_id !== undefined && proposal.target_record_id !== null) {
      if (item.current_record && typeof item.current_record.rev === 'number') {
        return item.current_record.rev
      }
      if (typeof proposal.target_expected_rev === 'number') {
        return proposal.target_expected_rev
      }
    }
    return null
  }

  function buildProjectsMap(projects) {
    const map = new Map()
    if (Array.isArray(projects)) {
      for (const proj of projects) {
        if (proj && proj.project_id) {
          map.set(proj.project_id, proj)
        }
      }
    }
    return map
  }

  function showAlert(title, message, options) {
    const opts = options || {}
    els.alertBanner.classList.remove('banner-warning', 'banner-danger')
    els.alertBanner.classList.add(opts.danger ? 'banner-danger' : 'banner-warning')
    els.alertTitle.textContent = title
    els.alertMessage.textContent = message
    els.alertRefreshBtn.hidden = !opts.showRefresh
    els.alertBanner.hidden = false
  }

  function hideAlert() {
    els.alertBanner.hidden = true
  }

  function showBriefResult(title, briefPreview) {
    els.briefSummaryTitle.textContent = title
    els.briefLines.replaceChildren()
    if (briefPreview && Array.isArray(briefPreview.lines)) {
      if (briefPreview.lines.length === 0) {
        els.briefLines.append(el('li', '', '（当前范围无已确认的 L0 结论）'))
      } else {
        for (const line of briefPreview.lines) {
          els.briefLines.append(el('li', '', line))
        }
      }
      els.briefPreviewBox.hidden = false
    } else {
      els.briefPreviewBox.hidden = true
    }
    els.briefBanner.hidden = false
  }

  function hideBriefResult() {
    els.briefBanner.hidden = true
  }

  function showBatchWarning(message) {
    if (!message) {
      els.batchWarning.hidden = true
      els.batchWarning.textContent = ''
      return
    }
    els.batchWarning.textContent = message
    els.batchWarning.hidden = false
  }

  async function apiGet(path) {
    const res = await fetch(path, {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
      },
    })
    const body = await safeParseJson(res)
    return { status: res.status, ok: res.ok, body }
  }

  async function apiPost(path, payload) {
    const csrfToken = getCsrfToken()
    if (!csrfToken) {
      showAlert(
        '缺少安全令牌 (CSRF)',
        '页面中未检测到本地安全令牌，已拒绝发起写操作。请刷新页面重试。',
        { showRefresh: true, danger: true },
      )
      return { status: 0, ok: false, body: { ok: false, message: 'Missing CSRF token' } }
    }
    const res = await fetch(path, {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Lethemnesis-Token': csrfToken,
      },
      body: JSON.stringify(payload),
    })
    const body = await safeParseJson(res)
    return { status: res.status, ok: res.ok, body }
  }

  async function safeParseJson(res) {
    const text = await res.text()
    if (!text) return null
    try {
      return JSON.parse(text)
    } catch {
      return { ok: false, message: text }
    }
  }

  function switchTab(tabName) {
    appState.activeTab = tabName
    const tabButtons = [
      { name: 'pending', btn: els.tabBtnPending, panel: els.panelPending },
      { name: 'confirmed', btn: els.tabBtnConfirmed, panel: els.panelConfirmed },
      { name: 'history', btn: els.tabBtnHistory, panel: els.panelHistory },
      { name: 'transfer', btn: els.tabBtnTransfer, panel: els.panelTransfer },
    ]
    for (const item of tabButtons) {
      if (!item.btn || !item.panel) continue
      const active = item.name === tabName
      item.btn.classList.toggle('is-active', active)
      item.btn.setAttribute('aria-selected', active ? 'true' : 'false')
      item.panel.hidden = !active
    }
    if (appState.data) {
      renderHighlightNotice(appState.data)
    }
  }

  async function loadReviewState(options) {
    const opts = options || {}
    if (!opts.keepBatchResults) {
      appState.lastBatchOutcome = null
      els.batchResults.hidden = true
      els.batchResults.replaceChildren()
    }
    showBatchWarning('')

    try {
      const { status, ok, body } = await apiGet('/api/review/state')
      if (!ok || !body || typeof body !== 'object') {
        showAlert(
          '无法读取审核状态',
          'GET /api/review/state 返回异常（HTTP ' + status + '）。请确认本地服务正常运行。',
          { showRefresh: true, danger: true },
        )
        return
      }

      appState.data = body
      // Batch checkboxes always reset to unchecked after reload so stale selections cannot linger
      appState.selectedKeys.clear()
      if (opts.clearAlert) {
        hideAlert()
      }
      renderAll()
    } catch (err) {
      showAlert(
        '连接本机服务失败',
        err instanceof Error ? err.message : String(err),
        { showRefresh: true, danger: true },
      )
    }
  }

  function resolveLinkTarget(data) {
    const target = appState.linkTarget
    if (!target) {
      return { status: 'none', highlightedItemKey: null, highlightedLocation: null }
    }

    if (target.mode === 'invalid_scope') {
      return {
        status: 'invalid',
        proposalId: target.proposalId,
        rawSpace: target.rawSpace,
        highlightedItemKey: null,
        highlightedLocation: null,
      }
    }

    const pending = Array.isArray(data && data.pending) ? data.pending : []
    const history = Array.isArray(data && data.history) ? data.history : []

    if (target.mode === 'scoped') {
      const pendingMatch = pending.find(
        (item) =>
          samePartitionKey(item.partition_key, target.partitionKey) &&
          item.proposal.id === target.proposalId,
      )
      if (pendingMatch) {
        const itemKey = proposalItemKey(pendingMatch)
        return {
          status: 'matched',
          location: 'pending',
          item: pendingMatch,
          itemKey,
          highlightedItemKey: itemKey,
          highlightedLocation: 'pending',
        }
      }

      const historyMatch = history.find(
        (item) =>
          samePartitionKey(item.partition_key, target.partitionKey) &&
          item.proposal.id === target.proposalId,
      )
      if (historyMatch) {
        const itemKey = proposalItemKey(historyMatch)
        return {
          status: 'matched',
          location: 'history',
          item: historyMatch,
          itemKey,
          highlightedItemKey: itemKey,
          highlightedLocation: 'history',
        }
      }

      return {
        status: 'not_found',
        scopeLabel: partitionKeyId(target.partitionKey),
        proposalId: target.proposalId,
        highlightedItemKey: null,
        highlightedLocation: null,
      }
    }

    // Legacy unscoped link (?proposal=P1 without space)
    const pendingMatches = pending
      .filter((item) => item.proposal.id === target.proposalId)
      .map((item) => ({ location: 'pending', item }))
    const historyMatches = history
      .filter((item) => item.proposal.id === target.proposalId)
      .map((item) => ({ location: 'history', item }))
    const allMatches = pendingMatches.concat(historyMatches)

    if (allMatches.length === 0) {
      return {
        status: 'not_found',
        scopeLabel: null,
        proposalId: target.proposalId,
        highlightedItemKey: null,
        highlightedLocation: null,
      }
    }

    if (allMatches.length === 1) {
      const only = allMatches[0]
      const itemKey = proposalItemKey(only.item)
      return {
        status: 'matched',
        location: only.location,
        item: only.item,
        itemKey,
        highlightedItemKey: itemKey,
        highlightedLocation: only.location,
      }
    }

    allMatches.sort((a, b) => {
      if (a.location !== b.location) {
        return a.location === 'pending' ? -1 : 1
      }
      const pkCmp = partitionKeyId(a.item.partition_key).localeCompare(
        partitionKeyId(b.item.partition_key),
      )
      if (pkCmp !== 0) return pkCmp
      return (a.item.proposal.change.topic || '').localeCompare(
        b.item.proposal.change.topic || '',
      )
    })

    return {
      status: 'ambiguous',
      proposalId: target.proposalId,
      candidates: allMatches,
      highlightedItemKey: null,
      highlightedLocation: null,
    }
  }

  function applyLinkTargetFocus(resolved) {
    if (!resolved || resolved.status !== 'matched' || appState.linkAutoApplied) {
      return
    }
    appState.linkAutoApplied = true
    const item = resolved.item
    const scopeId = partitionKeyId(item.partition_key)

    if (resolved.location === 'pending') {
      if (appState.pendingScopeFilter !== 'all' && appState.pendingScopeFilter !== scopeId) {
        appState.pendingScopeFilter = 'all'
        els.pendingScopeFilter.value = 'all'
      }
      if (appState.pendingSearchQuery && !matchesPendingFilter(item)) {
        appState.pendingSearchQuery = ''
        els.pendingSearchInput.value = ''
      }
      switchTab('pending')
    } else if (resolved.location === 'history') {
      if (appState.historyScopeFilter !== 'all' && appState.historyScopeFilter !== scopeId) {
        appState.historyScopeFilter = 'all'
        els.historyScopeFilter.value = 'all'
      }
      if (
        appState.historyStatusFilter !== 'all' &&
        appState.historyStatusFilter !== item.proposal.status
      ) {
        appState.historyStatusFilter = 'all'
        els.historyStatusFilter.value = 'all'
      }
      switchTab('history')
    }
  }

  function selectScopedLinkTarget(partitionKey, proposalId) {
    appState.linkTarget = {
      mode: 'scoped',
      proposalId,
      partitionKey,
    }
    appState.linkAutoApplied = false
    appState.highlightScrolled = false

    const nextSearch = buildScopedSearch(partitionKey, proposalId)
    const basePath =
      window.location && typeof window.location.pathname === 'string' && window.location.pathname
        ? window.location.pathname
        : '/'
    if (window.history && typeof window.history.replaceState === 'function') {
      try {
        window.history.replaceState(null, '', basePath + nextSearch)
      } catch {
        // Ignore replaceState failures in restricted contexts
      }
    }
    renderAll()
  }

  function renderAll() {
    const data = appState.data
    if (!data) return

    const pendingCount = data.stats && typeof data.stats.pending_count === 'number'
      ? data.stats.pending_count
      : (Array.isArray(data.pending) ? data.pending.length : 0)
    const historyCount = data.stats && typeof data.stats.history_count === 'number'
      ? data.stats.history_count
      : (Array.isArray(data.history) ? data.history.length : 0)
    const confirmedCount = data.stats && typeof data.stats.confirmed_count === 'number'
      ? data.stats.confirmed_count
      : (Array.isArray(data.confirmed_records) ? data.confirmed_records.length : 0)

    els.statPending.textContent = String(pendingCount)
    if (els.statConfirmed) els.statConfirmed.textContent = String(confirmedCount)
    els.statHistory.textContent = String(historyCount)
    els.tabCountPending.textContent = String(pendingCount)
    if (els.tabCountConfirmed) els.tabCountConfirmed.textContent = String(confirmedCount)
    els.tabCountHistory.textContent = String(historyCount)

    populateScopeFilters(data)

    const resolved = resolveLinkTarget(data)
    applyLinkTargetFocus(resolved)
    pruneHiddenSelections(data)

    renderHighlightNotice(data, resolved)
    renderPendingInbox(data, resolved)
    renderConfirmedRecords(data)
    renderHistory(data, resolved)
    renderTransferControls(data)
    if (appState.lastBatchOutcome) {
      renderBatchResults()
    }
    updateBatchToolbar()

    if (resolved.status === 'matched' && !appState.highlightScrolled) {
      appState.highlightScrolled = true
      scrollToHighlightedCard(resolved.location)
    }
  }

  function populateScopeFilters(data) {
    const projectsMap = buildProjectsMap(data.projects)
    const pendingScopes = new Map()
    for (const item of data.pending || []) {
      const id = partitionKeyId(item.partition_key)
      if (!pendingScopes.has(id)) {
        pendingScopes.set(id, formatScopeLabel(item.partition_key, projectsMap))
      }
    }
    syncSelectOptions(els.pendingScopeFilter, pendingScopes, appState.pendingScopeFilter)
    if (els.pendingScopeFilter.value !== appState.pendingScopeFilter) {
      appState.pendingScopeFilter = els.pendingScopeFilter.value
    }

    if (els.confirmedScopeFilter) {
      const confirmedScopes = new Map()
      for (const item of data.confirmed_records || []) {
        const id = partitionKeyId(item.partition_key)
        if (!confirmedScopes.has(id)) {
          confirmedScopes.set(id, formatScopeLabel(item.partition_key, projectsMap))
        }
      }
      syncSelectOptions(els.confirmedScopeFilter, confirmedScopes, appState.confirmedScopeFilter)
      if (els.confirmedScopeFilter.value !== appState.confirmedScopeFilter) {
        appState.confirmedScopeFilter = els.confirmedScopeFilter.value
      }
    }

    const historyScopes = new Map()
    for (const item of data.history || []) {
      const id = partitionKeyId(item.partition_key)
      if (!historyScopes.has(id)) {
        historyScopes.set(id, formatScopeLabel(item.partition_key, projectsMap))
      }
    }
    syncSelectOptions(els.historyScopeFilter, historyScopes, appState.historyScopeFilter)
    if (els.historyScopeFilter.value !== appState.historyScopeFilter) {
      appState.historyScopeFilter = els.historyScopeFilter.value
    }
  }

  function syncSelectOptions(selectEl, optionsMap, currentValue) {
    const prev = currentValue || 'all'
    selectEl.replaceChildren()
    const allOpt = el('option', '', '全部范围')
    allOpt.value = 'all'
    selectEl.append(allOpt)

    const entries = Array.from(optionsMap.entries()).sort((a, b) => a[0].localeCompare(b[0]))
    for (const entry of entries) {
      const opt = el('option', '', entry[1])
      opt.value = entry[0]
      selectEl.append(opt)
    }

    if (prev === 'all' || optionsMap.has(prev)) {
      selectEl.value = prev
    } else {
      selectEl.value = 'all'
    }
  }

  function renderHighlightNotice(data, resolvedOverride) {
    const resolved = resolvedOverride || resolveLinkTarget(data)
    els.highlightNotice.replaceChildren()
    els.highlightNotice.classList.remove('highlight-notice-warning', 'highlight-notice-disambig')

    if (!resolved || resolved.status === 'none') {
      els.highlightNotice.hidden = true
      return
    }

    if (resolved.status === 'matched') {
      if (resolved.location === 'pending') {
        els.highlightNotice.hidden = true
        return
      }

      const item = resolved.item
      const scopeId = partitionKeyId(item.partition_key)
      const statusText = item.proposal.status === 'approved' ? '已通过' : '已驳回'
      els.highlightNotice.append(
        el(
          'span',
          '',
          '链接定位：' +
            scopeId +
            ' 的提议 ' +
            item.proposal.id +
            ' 已处理（' +
            statusText +
            '），当前已定位到该分区历史记录（只读，不修改任何状态）。',
        ),
      )
      if (appState.activeTab !== 'history') {
        const jumpBtn = el('button', 'btn btn-secondary btn-sm', '查看已处理历史')
        jumpBtn.type = 'button'
        jumpBtn.addEventListener('click', () => {
          switchTab('history')
          scrollToHighlightedCard('history')
        })
        els.highlightNotice.append(jumpBtn)
      }
      els.highlightNotice.hidden = false
      return
    }

    if (resolved.status === 'not_found') {
      els.highlightNotice.classList.add('highlight-notice-warning')
      const msg = resolved.scopeLabel
        ? '链接定位失效：在 ' + resolved.scopeLabel + ' 中未找到提议 ' + resolved.proposalId
        : '链接定位失效：未找到提议 ' + resolved.proposalId
      els.highlightNotice.append(el('span', '', msg))
      els.highlightNotice.hidden = false
      return
    }

    if (resolved.status === 'invalid') {
      els.highlightNotice.classList.add('highlight-notice-warning')
      els.highlightNotice.append(
        el(
          'span',
          '',
          '链接定位失效：分区参数不完整或无效（space=' +
            (resolved.rawSpace || '空') +
            '，proposal=' +
            resolved.proposalId +
            '）',
        ),
      )
      els.highlightNotice.hidden = false
      return
    }

    if (resolved.status === 'ambiguous') {
      els.highlightNotice.classList.add('highlight-notice-disambig')
      const header = el('div', 'disambig-header')
      header.append(
        el(
          'strong',
          'disambig-title',
          '旧版无分区链接存在歧义：多个分区均包含提议 ' + resolved.proposalId,
        ),
      )
      header.append(
        el(
          'p',
          'disambig-desc',
          '为避免跨项目误定位，当前未高亮任何卡片。请选择要定位的具体分区：',
        ),
      )
      els.highlightNotice.append(header)

      const list = el('ul', 'disambig-list')
      for (const candidate of resolved.candidates) {
        const item = candidate.item
        const scopeId = partitionKeyId(item.partition_key)
        const topic = item.proposal.change.topic || '(未命名主题)'
        const row = el('li', 'disambig-item')
        row.dataset.scopeKey = scopeId
        row.dataset.proposalId = item.proposal.id
        row.dataset.location = candidate.location

        row.append(
          el(
            'span',
            'disambig-meta',
            scopeId + ' · ' + item.proposal.status + ' · ' + topic + ' · ' + item.proposal.id,
          ),
        )

        const pickBtn = el('button', 'btn btn-primary btn-sm', '定位此分区')
        pickBtn.type = 'button'
        pickBtn.dataset.scopeKey = scopeId
        pickBtn.dataset.proposalId = item.proposal.id
        pickBtn.addEventListener('click', () => {
          selectScopedLinkTarget(item.partition_key, item.proposal.id)
        })
        row.append(pickBtn)
        list.append(row)
      }

      els.highlightNotice.append(list)
      els.highlightNotice.hidden = false
    }
  }

  function getVisiblePendingEntries(data) {
    const source = data || appState.data
    if (!source || !Array.isArray(source.pending)) return []
    return source.pending.filter(matchesPendingFilter)
  }

  function pruneHiddenSelections(data) {
    const visibleKeys = new Set(getVisiblePendingEntries(data).map(proposalItemKey))
    let removed = 0
    for (const key of Array.from(appState.selectedKeys)) {
      if (!visibleKeys.has(key)) {
        appState.selectedKeys.delete(key)
        removed += 1
      }
    }
    return removed
  }

  function getVisibleSelectedEntries(data) {
    return getVisiblePendingEntries(data).filter((item) =>
      appState.selectedKeys.has(proposalItemKey(item)),
    )
  }

  function getConflictingSelectedPeer(candidateItem) {
    const candidatePk = partitionKeyId(candidateItem.partition_key)
    const candidateId = candidateItem.proposal.id
    const candidateMutEx = new Set(candidateItem.mutually_exclusive_ids || [])

    for (const selected of getVisibleSelectedEntries()) {
      const selectedPk = partitionKeyId(selected.partition_key)
      if (selectedPk !== candidatePk) continue
      if (selected.proposal.id === candidateId) continue

      const selectedMutEx = new Set(selected.mutually_exclusive_ids || [])
      const sameGroup =
        candidateItem.conflict_group_key &&
        selected.conflict_group_key &&
        candidateItem.conflict_group_key === selected.conflict_group_key
      if (sameGroup || candidateMutEx.has(selected.proposal.id) || selectedMutEx.has(candidateId)) {
        return selected
      }
    }
    return null
  }

  function hasConflictingSelectedPair(entries) {
    const selected = Array.isArray(entries) ? entries : getVisibleSelectedEntries()
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        const a = selected[i]
        const b = selected[j]
        if (partitionKeyId(a.partition_key) !== partitionKeyId(b.partition_key)) continue
        const aEx = a.mutually_exclusive_ids || []
        const bEx = b.mutually_exclusive_ids || []
        const sameGroup = a.conflict_group_key && b.conflict_group_key && a.conflict_group_key === b.conflict_group_key
        if (sameGroup || aEx.includes(b.proposal.id) || bEx.includes(a.proposal.id)) {
          return true
        }
      }
    }
    return false
  }

  function matchesPendingFilter(item) {
    if (appState.pendingScopeFilter !== 'all') {
      if (partitionKeyId(item.partition_key) !== appState.pendingScopeFilter) {
        return false
      }
    }
    const q = appState.pendingSearchQuery.trim().toLowerCase()
    if (!q) return true

    const p = item.proposal
    const pk = item.partition_key || {}
    const haystack = [
      p.id,
      pk.project_id || '',
      pk.actor_id || '',
      p.change.topic,
      p.change.text,
      p.change.basis,
      p.actor_id,
      p.host,
      (p.reasons || []).join(' '),
      (p.change.root_source_ids || []).join(' '),
      item.current_record ? item.current_record.text : '',
      item.current_conclusion ? item.current_conclusion.text : '',
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  }

  function renderPendingInbox(data, resolvedOverride) {
    const projectsMap = buildProjectsMap(data.projects)
    const allPending = Array.isArray(data.pending) ? data.pending : []
    pruneHiddenSelections(data)
    const visible = getVisiblePendingEntries(data)
    const resolved = resolvedOverride || resolveLinkTarget(data)
    const highlightedKey =
      resolved && resolved.status === 'matched' && resolved.location === 'pending'
        ? resolved.highlightedItemKey
        : null

    els.pendingList.replaceChildren()

    if (allPending.length === 0) {
      const empty = el('div', 'empty-state')
      empty.append(el('h3', 'empty-state-title', '当前没有待审提议'))
      empty.append(el('p', 'empty-state-desc', '普通进展与测试观察已直接记录；仅高风险变更会进入本待审队列。'))
      els.pendingList.append(empty)
      return
    }

    if (visible.length === 0) {
      const empty = el('div', 'empty-state')
      empty.append(el('h3', 'empty-state-title', '没有符合当前筛选条件的待审提议'))
      empty.append(el('p', 'empty-state-desc', '请清空关键词或切换范围筛选后重试。'))
      els.pendingList.append(empty)
      return
    }

    // Group by scope/project -> topic
    const scopeBuckets = new Map()
    for (const item of visible) {
      const scopeId = partitionKeyId(item.partition_key)
      if (!scopeBuckets.has(scopeId)) {
        scopeBuckets.set(scopeId, {
          scopeId,
          partitionKey: item.partition_key,
          topics: new Map(),
          count: 0,
        })
      }
      const bucket = scopeBuckets.get(scopeId)
      bucket.count += 1
      const topic = item.proposal.change.topic || '(未命名主题)'
      if (!bucket.topics.has(topic)) {
        bucket.topics.set(topic, [])
      }
      bucket.topics.get(topic).push(item)
    }

    function scopeSortRank(scopeId) {
      if (scopeId === 'global') return '0:' + scopeId
      if (scopeId.startsWith('project:')) return '1:' + scopeId
      return '2:' + scopeId
    }

    const sortedScopes = Array.from(scopeBuckets.values()).sort((a, b) =>
      scopeSortRank(a.scopeId).localeCompare(scopeSortRank(b.scopeId)),
    )

    for (const scopeBucket of sortedScopes) {
      const scopeSection = el('section', 'scope-section')
      const scopeHeader = el('div', 'scope-header')
      scopeHeader.append(el('h2', 'scope-title', formatScopeLabel(scopeBucket.partitionKey, projectsMap)))
      scopeHeader.append(el('span', 'badge', '待审 ' + scopeBucket.count + ' 项'))
      scopeSection.append(scopeHeader)

      const sortedTopics = Array.from(scopeBucket.topics.entries()).sort((a, b) => a[0].localeCompare(b[0]))
      for (const topicEntry of sortedTopics) {
        const topicName = topicEntry[0]
        const topicItems = topicEntry[1]

        const topicSection = el('div', 'topic-section')
        const topicHeader = el('div', 'topic-header')
        topicHeader.append(el('span', '', '主题'))
        topicHeader.append(el('span', 'topic-code', topicName))
        topicHeader.append(el('span', 'badge', topicItems.length + ' 条'))
        topicSection.append(topicHeader)

        // Separate mutually exclusive conflict groups vs standalone items
        const conflictGroups = new Map()
        const standaloneItems = []

        for (const item of topicItems) {
          const hasPeers = Array.isArray(item.mutually_exclusive_ids) && item.mutually_exclusive_ids.length > 0
          if (hasPeers) {
            const groupKey =
              item.conflict_group_key ||
              [item.proposal.id].concat(item.mutually_exclusive_ids).sort().join('|')
            if (!conflictGroups.has(groupKey)) {
              conflictGroups.set(groupKey, [])
            }
            conflictGroups.get(groupKey).push(item)
          } else {
            standaloneItems.push(item)
          }
        }

        for (const conflictGroupEntry of conflictGroups.entries()) {
          const groupItems = conflictGroupEntry[1]
          const conflictBox = el('div', 'conflict-group')
          const conflictHeader = el('div', 'conflict-group-header')
          conflictHeader.append(el('span', 'badge badge-conflict', '互斥候选冲突组'))
          conflictHeader.append(
            el(
              'span',
              '',
              '以下 ' +
                groupItems.length +
                ' 条候选提议针对同一正式结论或目标记录互斥，请并排核对差异，不能同时批量通过。',
            ),
          )
          conflictBox.append(conflictHeader)

          const grid = el('div', 'conflict-grid')
          for (const item of groupItems) {
            grid.append(buildProposalCard(item, projectsMap, true, highlightedKey))
          }
          conflictBox.append(grid)
          topicSection.append(conflictBox)
        }

        for (const item of standaloneItems) {
          topicSection.append(buildProposalCard(item, projectsMap, false, highlightedKey))
        }

        scopeSection.append(topicSection)
      }

      els.pendingList.append(scopeSection)
    }
  }

  function scrollToHighlightedCard(panel) {
    const container = panel === 'history' ? els.historyList : els.pendingList
    const card = container.querySelector('.is-highlighted')
    if (card && typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }

  function buildProposalCard(item, projectsMap, inConflictGroup, highlightedKey) {
    const p = item.proposal
    const itemKey = proposalItemKey(item)
    const isHighlighted = Boolean(highlightedKey && itemKey === highlightedKey)
    const isSelected = appState.selectedKeys.has(itemKey)
    const conflictingSelected = !isSelected ? getConflictingSelectedPeer(item) : null
    const isWithdraw = p.change.action === 'withdraw'

    const card = el('article', 'proposal-card')
    card.dataset.proposalId = p.id
    card.dataset.partitionKey = partitionKeyId(item.partition_key)
    card.dataset.itemKey = itemKey
    if (isHighlighted) card.classList.add('is-highlighted')
    if (conflictingSelected) card.classList.add('is-conflict-blocked')

    // Header
    const head = el('div', 'proposal-head')
    const headLeft = el('div', 'proposal-head-left')

    const checkboxWrap = el('label', 'select-checkbox-wrap')
    if (conflictingSelected) checkboxWrap.classList.add('is-disabled')
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    checkbox.checked = isSelected
    checkbox.disabled = Boolean(conflictingSelected) || appState.busy
    checkbox.setAttribute('aria-label', '勾选提议 ' + p.id)
    checkbox.addEventListener('change', () => {
      handleSelectionToggle(item, checkbox.checked)
    })
    checkboxWrap.append(checkbox)
    checkboxWrap.append(el('span', '', '批量勾选'))
    headLeft.append(checkboxWrap)

    headLeft.append(el('span', 'badge badge-id', p.id))
    headLeft.append(el('span', 'badge badge-rev', 'cand rev ' + p.candidate_rev))
    headLeft.append(el('span', 'badge', p.change.kind + ' / ' + p.change.stage))
    if (p.origin && p.origin !== 'agent_propose') {
      headLeft.append(el('span', 'badge badge-origin', ORIGIN_LABELS[p.origin] || p.origin))
    }
    if (p.owner_edit) {
      headLeft.append(el('span', 'badge badge-owner-edit', '主人更正 (owner_edit)'))
    }
    if (isWithdraw) {
      headLeft.append(el('span', 'badge badge-withdraw', '撤回提议 (withdraw)'))
    }
    if (inConflictGroup && Array.isArray(item.mutually_exclusive_ids) && item.mutually_exclusive_ids.length > 0) {
      headLeft.append(el('span', 'badge badge-conflict', '互斥项: ' + item.mutually_exclusive_ids.join(', ')))
    }
    if (isHighlighted) {
      headLeft.append(el('span', 'badge badge-highlight', '当前链接定位'))
    }

    head.append(headLeft)

    const riskWrap = el('div', 'risk-pills')
    for (const reason of p.reasons || []) {
      riskWrap.append(el('span', 'badge badge-risk', formatRiskLabel(reason)))
    }
    head.append(riskWrap)
    card.append(head)

    if (conflictingSelected) {
      card.append(
        el(
          'div',
          'conflict-lock-hint',
          '与已勾选的 ' + conflictingSelected.proposal.id + ' 互斥，已禁止同时勾选（请取消勾选另一项后再选此项）。',
        ),
      )
    }

    // Diff panels: Current vs Proposed
    const diffGrid = el('div', 'diff-grid')

    // Left: Current
    const currentPanel = el('div', 'diff-panel diff-panel-current')
    const currentRecord = item.current_record || item.current_conclusion || null
    const currentLabel = el('div', 'diff-label')
    currentLabel.append(el('span', '', '现行'))
    if (currentRecord) {
      currentLabel.append(
        el(
          'span',
          'badge badge-rev',
          currentRecord.id + ' @ rev ' + currentRecord.rev + ' (' + currentRecord.status + ')',
        ),
      )
    }
    currentPanel.append(currentLabel)

    if (currentRecord) {
      currentPanel.append(el('p', 'diff-text', currentRecord.text))
      const curMetaParts = [
        '性质/阶段: ' + currentRecord.kind + ' / ' + currentRecord.stage,
        '现行依据: ' + currentRecord.basis,
      ]
      if (currentRecord.confirmed_at) {
        curMetaParts.push('确认时间: ' + currentRecord.confirmed_at)
      }
      if (
        item.current_record &&
        item.current_conclusion &&
        item.current_conclusion.id !== item.current_record.id
      ) {
        curMetaParts.push(
          '同结论键另存在已确认结论: ' +
            item.current_conclusion.id +
            '@rev ' +
            item.current_conclusion.rev +
            ' — ' +
            item.current_conclusion.text,
        )
      }
      currentPanel.append(el('div', 'diff-submeta', curMetaParts.join('\n')))
    } else {
      currentPanel.append(el('p', 'diff-empty', '无现行结论（首次创建）'))
    }
    diffGrid.append(currentPanel)

    // Right: Proposed
    const proposedPanel = el(
      'div',
      isWithdraw ? 'diff-panel diff-panel-withdraw' : 'diff-panel diff-panel-proposed',
    )
    const proposedLabel = el('div', 'diff-label')
    proposedLabel.append(el('span', '', isWithdraw ? '拟改（撤回现行结论）' : '拟改'))
    const targetBadgeText = p.change.replaces
      ? '替换 ' + p.change.replaces.id + '@' + p.change.replaces.rev
      : '新建正式条目'
    proposedLabel.append(el('span', 'badge', targetBadgeText))
    proposedPanel.append(proposedLabel)

    proposedPanel.append(el('p', 'diff-text', p.change.text))

    const propMetaParts = ['性质/阶段: ' + p.change.kind + ' / ' + p.change.stage]
    if (p.reopened_from) {
      propMetaParts.push(
        '重开来源: ' + p.reopened_from.proposal_id + ' @ cand rev ' + p.reopened_from.candidate_rev,
      )
    }
    if (p.corrected_from) {
      propMetaParts.push(
        '更正/撤回基线: ' + p.corrected_from.id + ' @ rev ' + p.corrected_from.rev,
      )
    }
    if (p.owner_reason) {
      propMetaParts.push('主人发起原因: ' + p.owner_reason)
    }
    if (p.change.action) {
      propMetaParts.push('操作动作: ' + p.change.action + '（撤回后当前结论为空，不会自动复活旧版本）')
    }
    if (p.change.next_step) {
      propMetaParts.push('下一步: ' + p.change.next_step)
    }
    proposedPanel.append(el('div', 'diff-submeta', propMetaParts.join('\n')))
    diffGrid.append(proposedPanel)

    card.append(diffGrid)

    // Structured details grid: 依据 / 提出者 / 风险原因 / 作用范围
    const detailGrid = el('div', 'detail-grid')

    // 1. Evidence (依据)
    const evidenceItem = el('div', 'detail-item')
    evidenceItem.append(el('span', 'detail-key', '依据'))
    evidenceItem.append(el('span', 'detail-val', p.change.basis))
    const extraBases = (p.supporting_bases || []).filter((b) => b && b !== p.change.basis)
    if (extraBases.length > 0) {
      evidenceItem.append(el('span', 'diff-submeta', '补充依据: ' + extraBases.join('；')))
    }
    const rootChips = el('div', 'chip-list')
    for (const rootId of p.change.root_source_ids || []) {
      rootChips.append(el('span', 'chip', 'root: ' + rootId))
    }
    evidenceItem.append(rootChips)
    detailGrid.append(evidenceItem)

    // 2. Proposer (提出者)
    const proposerItem = el('div', 'detail-item')
    proposerItem.append(el('span', 'detail-key', '提出者'))
    const proposerText =
      'actor_id: ' +
      p.actor_id +
      '\nhost: ' +
      p.host +
      ' · instance: ' +
      p.instance +
      '\nproducer: ' +
      p.producer +
      '\n提交时间: ' +
      p.created_at
    proposerItem.append(el('span', 'detail-val', proposerText))
    if (Array.isArray(p.contributors) && p.contributors.length > 1) {
      const contributorActors = Array.from(new Set(p.contributors.map((c) => c.actor_id))).join(', ')
      proposerItem.append(
        el('span', 'diff-submeta', '共 ' + p.contributors.length + ' 次联署/补充来源（' + contributorActors + '）'),
      )
    }
    detailGrid.append(proposerItem)

    // 3. Risk Reasons (风险原因)
    const riskItem = el('div', 'detail-item')
    riskItem.append(el('span', 'detail-key', '风险原因'))
    const riskSummary = (p.reasons || []).map(formatRiskLabel).join('\n') || '无'
    riskItem.append(el('span', 'detail-val', riskSummary))
    detailGrid.append(riskItem)

    // 4. Scope (作用范围)
    const scopeItem = el('div', 'detail-item')
    scopeItem.append(el('span', 'detail-key', '作用范围'))
    const scopeLines = [
      '空间: ' + formatScopeLabel(item.partition_key, projectsMap),
      ...(p.project_id ? ['project_id: ' + p.project_id] : []),
      ...(p.owner_actor_id ? ['owner_actor_id: ' + p.owner_actor_id] : []),
      '结论类别: ' + (p.conclusion_category || 'formal_other'),
      '范围升级 (scope_upgraded): ' + (p.scope_upgraded ? '是（已脱敏个人选摘）' : '否'),
    ]
    scopeItem.append(el('span', 'detail-val', scopeLines.join('\n')))
    const condTags = formatConditions(p.change.conditions)
    const condChips = el('div', 'chip-list')
    if (condTags.length === 0) {
      condChips.append(el('span', 'chip', 'conditions: 无额外条件'))
    } else {
      for (const tag of condTags) {
        condChips.append(el('span', 'chip', tag))
      }
    }
    scopeItem.append(condChips)
    detailGrid.append(scopeItem)

    card.append(detailGrid)

    // Actions footer
    const actions = el('div', 'proposal-actions')
    const noteInput = document.createElement('input')
    noteInput.type = 'text'
    noteInput.className = 'text-input card-note-input'
    noteInput.placeholder = '审核备注（可选）'
    noteInput.maxLength = 300
    noteInput.value = appState.cardNotes.get(itemKey) || ''
    noteInput.disabled = appState.busy
    noteInput.addEventListener('input', () => {
      appState.cardNotes.set(itemKey, noteInput.value)
    })
    actions.append(noteInput)

    const btnGroup = el('div', 'action-btn-group')

    const approveBtn = el('button', 'btn btn-approve', '通过')
    approveBtn.type = 'button'
    approveBtn.disabled = appState.busy
    approveBtn.addEventListener('click', () => {
      void submitSingleDecision(item, 'approve')
    })

    const rejectBtn = el('button', 'btn btn-reject', '驳回')
    rejectBtn.type = 'button'
    rejectBtn.disabled = appState.busy
    rejectBtn.addEventListener('click', () => {
      void submitSingleDecision(item, 'reject')
    })

    const deferBtn = el('button', 'btn btn-secondary', '稍后处理')
    deferBtn.type = 'button'
    deferBtn.disabled = appState.busy
    deferBtn.addEventListener('click', () => {
      void submitSingleDecision(item, 'defer')
    })

    btnGroup.append(approveBtn, rejectBtn, deferBtn)
    actions.append(btnGroup)
    card.append(actions)

    return card
  }

  function handleSelectionToggle(item, checked) {
    const key = proposalItemKey(item)
    if (checked) {
      const conflictPeer = getConflictingSelectedPeer(item)
      if (conflictPeer) {
        showBatchWarning(
          '无法同时勾选 ' +
            item.proposal.id +
            ' 与 ' +
            conflictPeer.proposal.id +
            '：两者互斥，不能在一次批量操作中同时通过。',
        )
        renderPendingInbox(appState.data)
        updateBatchToolbar()
        return
      }
      appState.selectedKeys.add(key)
      showBatchWarning('')
    } else {
      appState.selectedKeys.delete(key)
      showBatchWarning('')
    }
    renderPendingInbox(appState.data)
    updateBatchToolbar()
  }

  function updateBatchToolbar() {
    pruneHiddenSelections()
    const visibleSelected = getVisibleSelectedEntries()
    const count = visibleSelected.length
    const conflictExists = hasConflictingSelectedPair(visibleSelected)
    if (count === 0) {
      els.batchSelectedLabel.textContent =
        '已选 0 项（默认不勾选，仅提交当前可见勾选项，互斥项不可同时批量通过）'
    } else {
      const affectedScopes = Array.from(
        new Set(visibleSelected.map((item) => partitionKeyId(item.partition_key))),
      ).sort()
      els.batchSelectedLabel.textContent =
        '已选 ' +
        count +
        ' 项（' +
        affectedScopes.join('、') +
        '）' +
        (conflictExists ? ' · 含互斥项' : '')
    }
    els.batchClearBtn.disabled = appState.busy || count === 0
    els.batchApproveBtn.disabled = appState.busy || count === 0 || conflictExists
    els.batchRejectBtn.disabled = appState.busy || count === 0
    if (conflictExists) {
      showBatchWarning('当前勾选包含互斥项，已禁用「批量通过」，请取消冲突项。')
    }
  }

  function setBusy(busy) {
    appState.busy = busy
    els.refreshBtn.disabled = busy
    if (els.governanceSubmitBtn) els.governanceSubmitBtn.disabled = busy
    if (els.governanceRepreviewBtn) els.governanceRepreviewBtn.disabled = busy
    updateBatchToolbar()
    if (appState.data) {
      renderPendingInbox(appState.data)
      renderConfirmedRecords(appState.data)
      renderHistory(appState.data)
    }
    if (appState.lastBatchOutcome) {
      renderBatchResults()
    }
  }

  async function submitSingleDecision(item, action) {
    if (appState.busy) return
    const itemKey = proposalItemKey(item)
    const note = (appState.cardNotes.get(itemKey) || '').trim()
    const payload = {
      partition_key: item.partition_key,
      proposal_id: item.proposal.id,
      action,
      expected_candidate_rev: item.proposal.candidate_rev,
      expected_target_rev: getExpectedTargetRev(item),
      reviewer: getReviewerName(),
      owner_operation_id: generateOwnerOperationId('decide-' + action),
      ...(note ? { note } : {}),
    }

    setBusy(true)
    hideAlert()
    try {
      const { status, ok, body } = await apiPost('/api/review/decide', payload)
      if (status === 409) {
        const resObj = body && body.result ? body.result : body
        const code = resObj && resObj.conflict_code ? resObj.conflict_code : 'conflict'
        const friendly = CONFLICT_LABELS[code] || (resObj && resObj.message) || '版本冲突，未写入任何修改。'
        showAlert(
          '审核版本冲突（HTTP 409 · ' + code + '）',
          friendly + ' 请点击「刷新并查看最新差异」后再做决定。',
          { showRefresh: true, danger: false },
        )
        return
      }
      if (status === 403) {
        showAlert(
          '安全校验未通过（HTTP 403）',
          (body && body.message) || 'Origin、Host 或 CSRF 令牌校验失败，未修改任何状态。',
          { showRefresh: true, danger: true },
        )
        return
      }
      if (!ok || !body || !body.ok) {
        showAlert(
          '操作未完成（HTTP ' + status + '）',
          (body && body.result && body.result.message) || (body && body.message) || '请求失败。',
          { showRefresh: true, danger: true },
        )
        return
      }

      const result = body.result || {}
      appState.cardNotes.delete(itemKey)
      if (action === 'approve') {
        const recTag = result.record_id ? result.record_id + '@rev ' + result.record_rev : ''
        showBriefResult(
          '已通过提议 ' + item.proposal.id + (recTag ? ' → 生效记录 ' + recTag : ''),
          body.brief_preview || null,
        )
      } else if (action === 'reject') {
        showBriefResult('已驳回提议 ' + item.proposal.id + '（已记录处理结果，后续复述不再重新入队）', null)
      } else {
        showBriefResult('已选择稍后处理 ' + item.proposal.id + '（保持待审，未修改任何状态）', null)
      }

      await loadReviewState({ clearAlert: true })
    } catch (err) {
      showAlert(
        '提交审核请求失败',
        err instanceof Error ? err.message : String(err),
        { showRefresh: true, danger: true },
      )
    } finally {
      setBusy(false)
    }
  }

  function resolveRowPartitionKey(row, fallbackMeta) {
    if (row && row.partition_key && typeof row.partition_key === 'object') {
      return row.partition_key
    }
    if (row && row.space === 'global') {
      return { space: 'global' }
    }
    if (row && row.space === 'project' && row.project_id) {
      return { space: 'project', project_id: row.project_id }
    }
    if (row && row.project_id) {
      return { space: 'project', project_id: row.project_id }
    }
    if (row && row.space === 'personal' && row.actor_id) {
      return { space: 'personal', actor_id: row.actor_id }
    }
    return fallbackMeta ? fallbackMeta.partition_key : null
  }

  function getRetryableFailedEntries() {
    if (!appState.lastBatchOutcome || !appState.data || !Array.isArray(appState.data.pending)) {
      return []
    }
    const seen = new Set()
    const retryable = []
    for (const entry of appState.lastBatchOutcome.rows) {
      if (entry.row && entry.row.ok) continue
      const match = appState.data.pending.find((pendingItem) => {
        if (entry.partition_key) {
          return (
            samePartitionKey(pendingItem.partition_key, entry.partition_key) &&
            pendingItem.proposal.id === entry.proposal_id
          )
        }
        return Boolean(entry.itemKey && proposalItemKey(pendingItem) === entry.itemKey)
      })
      if (match) {
        const key = proposalItemKey(match)
        if (!seen.has(key)) {
          seen.add(key)
          retryable.push(match)
        }
      }
    }
    return retryable
  }

  function revealAndSelectPendingEntries(entries) {
    if (!appState.data || !Array.isArray(entries) || entries.length === 0) return

    const neededScopes = new Set(entries.map((item) => partitionKeyId(item.partition_key)))
    if (
      appState.pendingScopeFilter !== 'all' &&
      (neededScopes.size > 1 || !neededScopes.has(appState.pendingScopeFilter))
    ) {
      appState.pendingScopeFilter = 'all'
      els.pendingScopeFilter.value = 'all'
    }
    if (appState.pendingSearchQuery && entries.some((item) => !matchesPendingFilter(item))) {
      appState.pendingSearchQuery = ''
      els.pendingSearchInput.value = ''
    }

    switchTab('pending')
    appState.selectedKeys.clear()
    for (const item of entries) {
      appState.selectedKeys.add(proposalItemKey(item))
    }
    renderPendingInbox(appState.data)
    updateBatchToolbar()
  }

  function focusFailedBatchItems() {
    const retryable = getRetryableFailedEntries()
    if (retryable.length === 0) {
      showBatchWarning('所有失败项已不在待审队列中，无需重新定位。')
      return
    }
    showBatchWarning('')
    revealAndSelectPendingEntries(retryable)

    const firstKey = proposalItemKey(retryable[0])
    if (els.pendingList && typeof els.pendingList.querySelectorAll === 'function') {
      const cards = els.pendingList.querySelectorAll('.proposal-card')
      for (const card of cards) {
        if (card && card.dataset && card.dataset.itemKey === firstKey && typeof card.scrollIntoView === 'function') {
          card.scrollIntoView({ behavior: 'smooth', block: 'center' })
          break
        }
      }
    }
  }

  async function retryFailedBatchItems() {
    if (appState.busy) return
    const outcome = appState.lastBatchOutcome
    if (!outcome) return

    const retryable = getRetryableFailedEntries()
    if (retryable.length === 0) {
      showBatchWarning('所有失败项已不在待审队列中，未发送重试请求。')
      return
    }
    if (outcome.action === 'approve' && hasConflictingSelectedPair(retryable)) {
      showBatchWarning('失败项之间存在互斥冲突，不能同时批量通过，请先点击「刷新定位失败项」手动取舍。')
      return
    }

    revealAndSelectPendingEntries(retryable)
    await executeBatchEntries(outcome.action, retryable)
  }

  async function submitBatch(action) {
    if (appState.busy) return
    pruneHiddenSelections()
    const selected = getVisibleSelectedEntries()
    if (selected.length === 0) {
      updateBatchToolbar()
      showBatchWarning('当前可见列表中没有已勾选的待审提议，未发送任何批量请求。')
      return
    }

    if (action === 'approve' && hasConflictingSelectedPair(selected)) {
      showBatchWarning('检测到互斥候选提议，不能同时批量通过，请取消冲突项。')
      return
    }

    await executeBatchEntries(action, selected)
  }

  async function executeBatchEntries(action, selected) {
    if (appState.busy || !Array.isArray(selected) || selected.length === 0) return

    const batchNote = els.batchNoteInput.value.trim()
    const reviewer = getReviewerName()
    const submittedMeta = selected.map((item) => ({
      itemKey: proposalItemKey(item),
      partition_key: item.partition_key,
      scopeLabel: partitionKeyId(item.partition_key),
      topic: item.proposal.change.topic || '',
      proposal_id: item.proposal.id,
    }))
    const items = selected.map((item) => {
      const cardNote = (appState.cardNotes.get(proposalItemKey(item)) || '').trim()
      const finalNote = cardNote || batchNote
      return {
        partition_key: item.partition_key,
        proposal_id: item.proposal.id,
        action,
        expected_candidate_rev: item.proposal.candidate_rev,
        expected_target_rev: getExpectedTargetRev(item),
        reviewer,
        ...(finalNote ? { note: finalNote } : {}),
      }
    })

    setBusy(true)
    hideAlert()
    showBatchWarning('')
    try {
      const { status, body } = await apiPost('/api/review/batch', {
        owner_operation_id: generateOwnerOperationId('batch-' + action),
        items,
      })
      if (status === 403) {
        showAlert(
          '批量操作被安全校验拦截（HTTP 403）',
          (body && body.message) || 'Origin、Host 或 CSRF 令牌校验失败，未修改任何状态。',
          { showRefresh: true, danger: true },
        )
        return
      }

      const results = body && Array.isArray(body.results) ? body.results : []
      const enrichedRows = results.map((row, idx) => {
        const meta = submittedMeta[idx] || null
        const pk = resolveRowPartitionKey(row, meta)
        const scopeLabel = pk ? partitionKeyId(pk) : (meta ? meta.scopeLabel : 'unknown')
        const topic =
          row && typeof row.topic === 'string' && row.topic.trim().length > 0
            ? row.topic.trim()
            : (meta ? meta.topic : '')
        const proposalId = (row && row.proposal_id) || (meta ? meta.proposal_id : '?')
        const itemKey =
          pk && proposalId !== '?'
            ? partitionKeyId(pk) + '::' + proposalId
            : (meta ? meta.itemKey : '')
        return {
          row,
          partition_key: pk,
          scopeLabel,
          topic,
          proposal_id: proposalId,
          itemKey,
        }
      })

      appState.lastBatchOutcome = {
        action,
        topConflictCode: (body && body.conflict_code) || null,
        rows: enrichedRows,
      }

      for (const entry of enrichedRows) {
        if (entry.row && entry.row.ok && entry.itemKey) {
          appState.cardNotes.delete(entry.itemKey)
        }
      }

      renderBatchResults()

      if (status === 409) {
        const code = (body && body.conflict_code) || 'conflict'
        const friendly =
          CONFLICT_LABELS[code] ||
          (body && body.message) ||
          '批量审核中存在版本冲突或互斥项，请查看逐条结果并刷新页面。'
        showAlert('批量审核存在冲突（HTTP 409 · ' + code + '）', friendly, {
          showRefresh: true,
          danger: false,
        })
      } else if (body && body.ok) {
        const actionLabel = action === 'approve' ? '批量通过' : '批量驳回'
        showBriefResult(
          actionLabel + '已完成，共处理 ' + results.length + ' 项。',
          body.brief_preview || null,
        )
      }

      els.batchNoteInput.value = ''
      await loadReviewState({ keepBatchResults: true })
    } catch (err) {
      showAlert(
        '批量审核请求失败',
        err instanceof Error ? err.message : String(err),
        { showRefresh: true, danger: true },
      )
    } finally {
      setBusy(false)
    }
  }

  function renderBatchResults() {
    els.batchResults.replaceChildren()
    const outcome = appState.lastBatchOutcome
    if (!outcome || !Array.isArray(outcome.rows) || outcome.rows.length === 0) {
      els.batchResults.hidden = true
      return
    }

    const titleText = outcome.topConflictCode
      ? '批量处理逐条结果（状态：' + outcome.topConflictCode + '）'
      : '批量处理逐条结果'
    els.batchResults.append(el('div', 'batch-results-title', titleText))

    const list = el('ul', 'batch-results-list')
    let failedCount = 0
    for (let idx = 0; idx < outcome.rows.length; idx++) {
      const entry = outcome.rows[idx]
      const r = entry.row || {}
      if (!r.ok) failedCount += 1

      const li = el('li', 'batch-result-item')
      li.dataset.index = String(idx)
      li.dataset.scopeKey = entry.scopeLabel
      li.dataset.proposalId = entry.proposal_id
      li.dataset.outcome = r.outcome || 'unknown'
      li.dataset.ok = r.ok ? 'true' : 'false'

      li.append(el('span', 'badge badge-scope', entry.scopeLabel))
      if (entry.topic) {
        li.append(el('span', 'topic-code', entry.topic))
      }
      li.append(el('span', 'badge badge-id', entry.proposal_id))

      let statusLabel = '失败'
      let statusClass = 'badge badge-rejected'
      if (r.ok && r.outcome === 'approved') {
        statusLabel = '通过'
        statusClass = 'badge badge-approved'
      } else if (r.ok && r.outcome === 'rejected') {
        statusLabel = '驳回'
        statusClass = 'badge badge-rejected'
      } else if (r.outcome === 'deferred') {
        statusLabel = r.ok ? '暂缓' : '未执行'
        statusClass = 'badge badge-deferred'
      } else if (r.outcome === 'conflict') {
        statusLabel = '冲突'
        statusClass = 'badge badge-conflict'
      } else if (r.outcome === 'not_found') {
        statusLabel = '失败（未找到）'
        statusClass = 'badge badge-rejected'
      }

      li.append(el('span', statusClass, statusLabel))

      const details = []
      if (r.record_id) {
        details.push('记录 ' + r.record_id + '@rev ' + r.record_rev)
      }
      if (r.conflict_code) {
        details.push(r.conflict_code)
      }
      if (r.message) {
        details.push(r.message)
      }
      if (details.length > 0) {
        li.append(el('span', '', details.join(' · ')))
      }

      list.append(li)
    }

    els.batchResults.append(list)

    if (failedCount > 0) {
      const retryable = getRetryableFailedEntries()
      const actionsBar = el('div', 'batch-results-actions')
      if (retryable.length > 0) {
        const retryHasConflict =
          outcome.action === 'approve' && hasConflictingSelectedPair(retryable)
        actionsBar.append(
          el(
            'span',
            'batch-results-hint',
            '共 ' +
              failedCount +
              ' 项未通过，其中 ' +
              retryable.length +
              ' 项仍在待审队列（已刷新最新版本号，已成功项不会重复提交）。',
          ),
        )
        const btnGroup = el('div', 'batch-results-btn-group')

        const focusBtn = el('button', 'btn btn-secondary btn-sm', '刷新定位失败项')
        focusBtn.id = 'batch-focus-failed-btn'
        focusBtn.type = 'button'
        focusBtn.disabled = appState.busy
        focusBtn.addEventListener('click', () => {
          focusFailedBatchItems()
        })
        btnGroup.append(focusBtn)

        const actionLabel = outcome.action === 'approve' ? '通过' : '驳回'
        const retryBtn = el(
          'button',
          'btn btn-warning-solid btn-sm',
          '仅重试失败项（' + actionLabel + ' ' + retryable.length + ' 项）',
        )
        retryBtn.id = 'batch-retry-failed-btn'
        retryBtn.type = 'button'
        retryBtn.disabled = appState.busy || retryHasConflict
        retryBtn.addEventListener('click', () => {
          void retryFailedBatchItems()
        })
        btnGroup.append(retryBtn)

        actionsBar.append(btnGroup)
      } else {
        actionsBar.append(
          el(
            'span',
            'batch-results-hint',
            '共 ' + failedCount + ' 项未成功，且均已不在待审队列中，无需重试。',
          ),
        )
      }
      els.batchResults.append(actionsBar)
    }

    els.batchResults.hidden = false
  }

  function renderHistory(data, resolvedOverride) {
    const projectsMap = buildProjectsMap(data.projects)
    const resolved = resolvedOverride || resolveLinkTarget(data)
    const highlightedKey =
      resolved && resolved.status === 'matched' && resolved.location === 'history'
        ? resolved.highlightedItemKey
        : null
    const rawHistory = Array.isArray(data.history) ? data.history.slice() : []
    rawHistory.sort((a, b) => {
      const ta = a.proposal.reviewed_at || a.proposal.updated_at || ''
      const tb = b.proposal.reviewed_at || b.proposal.updated_at || ''
      return tb.localeCompare(ta)
    })

    const filtered = rawHistory.filter((item) => {
      if (appState.historyStatusFilter !== 'all' && item.proposal.status !== appState.historyStatusFilter) {
        return false
      }
      if (appState.historyScopeFilter !== 'all' && partitionKeyId(item.partition_key) !== appState.historyScopeFilter) {
        return false
      }
      return true
    })

    els.historyList.replaceChildren()
    if (filtered.length === 0) {
      const empty = el('div', 'empty-state')
      empty.append(el('h3', 'empty-state-title', '暂无已处理的历史记录'))
      empty.append(el('p', 'empty-state-desc', '已完成通过或驳回的提议会按时间倒序保留在此，便于追溯依据与审核结论。'))
      els.historyList.append(empty)
      return
    }

    for (const item of filtered) {
      const p = item.proposal
      const itemKey = proposalItemKey(item)
      const isHighlighted = Boolean(highlightedKey && itemKey === highlightedKey)
      const card = el('article', 'card history-card')
      card.dataset.proposalId = p.id
      card.dataset.partitionKey = partitionKeyId(item.partition_key)
      card.dataset.itemKey = itemKey
      if (isHighlighted) {
        card.classList.add('is-highlighted')
      }

      const head = el('div', 'proposal-head')
      const left = el('div', 'proposal-head-left')
      left.append(el('span', 'badge badge-id', p.id))
      const isApproved = p.status === 'approved'
      left.append(
        el(
          'span',
          isApproved ? 'badge badge-approved' : 'badge badge-rejected',
          isApproved ? '已通过 (approved)' : '已驳回 (rejected)',
        ),
      )
      left.append(el('span', 'badge', formatScopeLabel(item.partition_key, projectsMap)))
      left.append(el('span', 'topic-code', p.change.topic))
      left.append(el('span', 'badge', p.change.kind + ' / ' + p.change.stage))
      if (p.origin && p.origin !== 'agent_propose') {
        left.append(el('span', 'badge badge-origin', ORIGIN_LABELS[p.origin] || p.origin))
      }
      if (p.owner_edit) {
        left.append(el('span', 'badge badge-owner-edit', '主人更正 (owner_edit)'))
      }
      if (p.change.action === 'withdraw') {
        left.append(el('span', 'badge badge-withdraw', 'withdraw'))
      }
      if (item.reopened_as_id) {
        left.append(el('span', 'badge badge-id', '已重开为 ' + item.reopened_as_id))
      }
      if (isHighlighted) {
        left.append(el('span', 'badge badge-highlight', '当前链接定位'))
      }
      head.append(left)

      if (p.resulting_record_id) {
        head.append(
          el('span', 'badge badge-rev', '生效记录 ' + p.resulting_record_id + '@rev ' + p.resulting_rev),
        )
      }
      card.append(head)

      card.append(el('p', 'diff-text', p.change.text))

      const detailGrid = el('div', 'detail-grid')

      const reviewCol = el('div', 'detail-item')
      reviewCol.append(el('span', 'detail-key', '审核裁决'))
      const reviewLines = [
        '审核人: ' + (p.reviewer || '未知'),
        '处理时间: ' + (p.reviewed_at || p.updated_at || '未知'),
      ]
      if (p.review_note) {
        reviewLines.push('审核备注: ' + p.review_note)
      }
      if (p.reopened_from) {
        reviewLines.push(
          '重开自: ' + p.reopened_from.proposal_id + ' @ cand rev ' + p.reopened_from.candidate_rev,
        )
      }
      if (p.corrected_from) {
        reviewLines.push(
          '更正/撤回自: ' + p.corrected_from.id + ' @ rev ' + p.corrected_from.rev,
        )
      }
      if (p.owner_reason) {
        reviewLines.push('主人发起原因: ' + p.owner_reason)
      }
      if (p.resulting_record_id) {
        reviewLines.push('结果记录: ' + p.resulting_record_id + ' @ rev ' + p.resulting_rev)
      }
      reviewCol.append(el('span', 'detail-val', reviewLines.join('\n')))
      detailGrid.append(reviewCol)

      const evidenceCol = el('div', 'detail-item')
      evidenceCol.append(el('span', 'detail-key', '依据与来源'))
      evidenceCol.append(el('span', 'detail-val', p.change.basis))
      const chips = el('div', 'chip-list')
      for (const rootId of p.change.root_source_ids || []) {
        chips.append(el('span', 'chip', 'root: ' + rootId))
      }
      evidenceCol.append(chips)
      detailGrid.append(evidenceCol)

      const authorCol = el('div', 'detail-item')
      authorCol.append(el('span', 'detail-key', '原提出者'))
      authorCol.append(
        el('span', 'detail-val', p.actor_id + ' (' + p.host + ' / ' + p.producer + ')\n提交于 ' + p.created_at),
      )
      detailGrid.append(authorCol)

      card.append(detailGrid)

      // v0.1.5 R01: Reopen control on terminal rejected proposals with no reopened successor
      if (item.reopenable === true && p.status === 'rejected') {
        const reopenBar = el('div', 'reopen-bar')
        const reasonInput = document.createElement('input')
        reasonInput.type = 'text'
        reasonInput.className = 'text-input reopen-reason-input'
        reasonInput.placeholder = '重开原因（必填，例如：误点驳回，需重新送审）'
        reasonInput.maxLength = 300
        reasonInput.value = appState.reopenReasons.get(itemKey) || ''
        reasonInput.disabled = appState.busy
        reasonInput.addEventListener('input', () => {
          appState.reopenReasons.set(itemKey, reasonInput.value)
        })
        reopenBar.append(reasonInput)

        const reopenBtn = el('button', 'btn btn-secondary btn-sm', '重新打开为待审 (Reopen)')
        reopenBtn.type = 'button'
        reopenBtn.dataset.action = 'reopen'
        reopenBtn.dataset.proposalId = p.id
        reopenBtn.disabled = appState.busy
        reopenBtn.addEventListener('click', () => {
          void submitReopenProposal(item)
        })
        reopenBar.append(reopenBtn)
        card.append(reopenBar)
      }

      els.historyList.append(card)
    }
  }

  function getPartitionRev(data, pk, fallbackRev) {
    if (typeof fallbackRev === 'number' && fallbackRev >= 1) return fallbackRev
    const pkStr = partitionKeyId(pk)
    if (data && data.partition_revs && typeof data.partition_revs[pkStr] === 'number') {
      return data.partition_revs[pkStr]
    }
    return 1
  }

  function getCurrentProjectPinned(data, pk) {
    const pkStr = partitionKeyId(pk)
    if (data && data.pinned_by_partition && Object.prototype.hasOwnProperty.call(data.pinned_by_partition, pkStr)) {
      const p = data.pinned_by_partition[pkStr]
      return p && typeof p === 'object' ? { id: p.id, rev: p.rev } : null
    }
    return null
  }

  async function submitReopenProposal(item) {
    if (appState.busy) return
    const p = item.proposal
    const itemKey = proposalItemKey(item)
    const reason = (appState.reopenReasons.get(itemKey) || '').trim()
    if (!reason) {
      showAlert('需要填写重开原因', '重新打开已驳回提议 ' + p.id + ' 前，请先填写重开原因。', {
        showRefresh: false,
        danger: false,
      })
      return
    }

    const payload = {
      partition_key: item.partition_key,
      expected_partition_rev: getPartitionRev(appState.data, item.partition_key, item.partition_rev),
      owner_operation_id: generateOwnerOperationId('reopen'),
      proposal_id: p.id,
      expected_candidate_rev: p.candidate_rev,
      expected_target_rev:
        typeof item.expected_target_rev === 'number' ? item.expected_target_rev : null,
      reason,
    }

    setBusy(true)
    hideAlert()
    try {
      const { status, ok, body } = await apiPost('/api/review/reopen', payload)
      if (status === 409) {
        const code = (body && body.conflict_code) || 'conflict'
        const friendly = CONFLICT_LABELS[code] || (body && body.message) || '重开冲突，未修改任何状态。'
        const extra = body && body.existing_id ? '（当前关联提议：' + body.existing_id + '）' : ''
        showAlert('重开冲突（HTTP 409 · ' + code + '）', friendly + extra, {
          showRefresh: true,
          danger: false,
        })
        return
      }
      if (!ok || !body || !body.ok) {
        showAlert(
          '重开失败（HTTP ' + status + '）',
          (body && body.message) || '未能重新打开该提议。',
          { showRefresh: true, danger: true },
        )
        return
      }

      appState.reopenReasons.delete(itemKey)
      const newPropId = (body.result && body.result.proposal_id) || '?'
      showBriefResult(
        '已将驳回提议 ' + p.id + ' 重新打开为新待审候选 ' + newPropId + '（原驳回记录保留，未自动批准）。',
        null,
      )
      await loadReviewState({ clearAlert: true })
      switchTab('pending')
    } catch (err) {
      showAlert('重开请求失败', err instanceof Error ? err.message : String(err), {
        showRefresh: true,
        danger: true,
      })
    } finally {
      setBusy(false)
    }
  }

  function matchesConfirmedFilter(item) {
    if (appState.confirmedScopeFilter !== 'all') {
      if (partitionKeyId(item.partition_key) !== appState.confirmedScopeFilter) {
        return false
      }
    }
    const q = appState.confirmedSearchQuery.trim().toLowerCase()
    if (!q) return true
    const r = item.record
    const haystack = [
      r.id,
      r.topic,
      r.text,
      r.basis,
      r.actor_id,
      r.kind,
      r.stage,
      (r.root_source_ids || []).join(' '),
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(q)
  }

  function renderConfirmedRecords(data) {
    if (!els.confirmedList) return
    const projectsMap = buildProjectsMap(data.projects)
    const allConfirmed = Array.isArray(data.confirmed_records) ? data.confirmed_records : []
    const visible = allConfirmed.filter(matchesConfirmedFilter)

    els.confirmedList.replaceChildren()
    if (allConfirmed.length === 0) {
      const empty = el('div', 'empty-state')
      empty.append(el('h3', 'empty-state-title', '当前没有已确认的生效正式结论'))
      empty.append(el('p', 'empty-state-desc', '待审提议通过后，现行已确认结论将显示在此，支持置顶到 L0、影响预览后更正或方案 A 撤回。'))
      els.confirmedList.append(empty)
      return
    }

    if (visible.length === 0) {
      const empty = el('div', 'empty-state')
      empty.append(el('h3', 'empty-state-title', '没有符合当前筛选条件的已确认结论'))
      empty.append(el('p', 'empty-state-desc', '请调整范围筛选或清空搜索关键词后重试。'))
      els.confirmedList.append(empty)
      return
    }

    for (const item of visible) {
      const r = item.record
      const card = el('article', 'card confirmed-card')
      card.dataset.recordId = r.id
      card.dataset.recordRev = String(r.rev)
      card.dataset.partitionKey = partitionKeyId(item.partition_key)
      if (item.is_pinned) card.classList.add('is-pinned')

      const head = el('div', 'proposal-head')
      const left = el('div', 'proposal-head-left')
      left.append(el('span', 'badge badge-id', r.id + ' @ rev ' + r.rev))
      left.append(el('span', 'badge badge-approved', 'confirmed'))
      left.append(el('span', 'badge', formatScopeLabel(item.partition_key, projectsMap)))
      left.append(el('span', 'topic-code', r.topic))
      left.append(el('span', 'badge', r.kind + ' / ' + r.stage))
      if (item.is_pinned) {
        left.append(el('span', 'badge badge-pinned', 'L0 已置顶 (Pinned)'))
      }
      if (r.owner_edit) {
        left.append(el('span', 'badge badge-owner-edit', '主人更正 (owner_edit)'))
      }
      head.append(left)

      const rightBadges = el('div', 'risk-pills')
      if (item.affected_plan_count > 0) {
        rightBadges.append(
          el('span', 'badge badge-conflict', '依赖方案 ' + item.affected_plan_count + ' 条'),
        )
      }
      if (item.competing_pending_count > 0) {
        rightBadges.append(
          el('span', 'badge badge-risk', '关联待审 ' + item.competing_pending_count + ' 条'),
        )
      }
      head.append(rightBadges)
      card.append(head)

      card.append(el('p', 'diff-text', r.text))

      const detailGrid = el('div', 'detail-grid')

      const evCol = el('div', 'detail-item')
      evCol.append(el('span', 'detail-key', '依据与根来源'))
      evCol.append(el('span', 'detail-val', r.basis))
      const chips = el('div', 'chip-list')
      for (const rootId of r.root_source_ids || []) {
        chips.append(el('span', 'chip', 'root: ' + rootId))
      }
      evCol.append(chips)
      detailGrid.append(evCol)

      const authorCol = el('div', 'detail-item')
      authorCol.append(el('span', 'detail-key', '原作者与审核信息'))
      const authorLines = [
        '原作者: ' + r.actor_id + ' (' + r.host + ' / ' + r.producer + ')',
        '审核人: ' + (r.reviewer || '未知') + (r.confirmed_at ? ' · ' + r.confirmed_at : ''),
      ]
      if (r.owner_edit && r.owner_reason) {
        authorLines.push('主人更正原因: ' + r.owner_reason)
      }
      authorCol.append(el('span', 'detail-val', authorLines.join('\n')))
      detailGrid.append(authorCol)

      const condCol = el('div', 'detail-item')
      condCol.append(el('span', 'detail-key', '适用条件与版本'))
      condCol.append(
        el(
          'span',
          'detail-val',
          '分区版本: rev ' +
            item.partition_rev +
            (item.prior_rev !== null ? ' · 上一版 rev ' + item.prior_rev : ' · 首个版本'),
        ),
      )
      const condTags = formatConditions(r.conditions)
      const condChips = el('div', 'chip-list')
      if (condTags.length === 0) {
        condChips.append(el('span', 'chip', 'conditions: 无额外条件'))
      } else {
        for (const tag of condTags) {
          condChips.append(el('span', 'chip', tag))
        }
      }
      condCol.append(condChips)
      detailGrid.append(condCol)

      card.append(detailGrid)

      const actions = el('div', 'confirmed-actions')
      const hint = el(
        'span',
        'section-hint',
        item.can_pin
          ? (item.is_pinned ? '当前为本项目 L0 置顶结论（替代或撤回时自动取消置顶）。' : '可置顶到本项目 L0 摘要第二位（每项目至多一条）。')
          : '偏好类或非项目空间结论不可置顶，但支持影响预览后受控更正或方案 A 撤回。',
      )
      actions.append(hint)

      const btnGroup = el('div', 'action-btn-group')
      if (item.can_pin) {
        const pinBtn = el(
          'button',
          item.is_pinned ? 'btn btn-secondary btn-sm' : 'btn btn-primary btn-sm',
          item.is_pinned ? '取消置顶 (Unpin)' : '置顶到 L0 (Pin)',
        )
        pinBtn.type = 'button'
        pinBtn.dataset.action = item.is_pinned ? 'unpin' : 'pin'
        pinBtn.dataset.recordId = r.id
        pinBtn.disabled = appState.busy
        pinBtn.addEventListener('click', () => {
          void submitPinAction(item, item.is_pinned ? 'unpin' : 'pin')
        })
        btnGroup.append(pinBtn)
      }

      const correctBtn = el('button', 'btn btn-secondary btn-sm', '影响预览并更正 (Correct)')
      correctBtn.type = 'button'
      correctBtn.dataset.action = 'correct'
      correctBtn.dataset.recordId = r.id
      correctBtn.disabled = appState.busy
      correctBtn.addEventListener('click', () => {
        void openGovernanceImpact(item, 'correct')
      })
      btnGroup.append(correctBtn)

      const withdrawBtn = el('button', 'btn btn-reject btn-sm', '影响预览并撤回 (Withdraw)')
      withdrawBtn.type = 'button'
      withdrawBtn.dataset.action = 'withdraw'
      withdrawBtn.dataset.recordId = r.id
      withdrawBtn.disabled = appState.busy
      withdrawBtn.addEventListener('click', () => {
        void openGovernanceImpact(item, 'withdraw')
      })
      btnGroup.append(withdrawBtn)

      actions.append(btnGroup)
      card.append(actions)
      els.confirmedList.append(card)
    }
  }

  async function submitPinAction(item, action) {
    if (appState.busy) return
    const r = item.record
    const currentPinned = getCurrentProjectPinned(appState.data, item.partition_key)
    const payload =
      action === 'pin'
        ? {
            partition_key: item.partition_key,
            expected_partition_rev: getPartitionRev(appState.data, item.partition_key, item.partition_rev),
            owner_operation_id: generateOwnerOperationId('pin'),
            expected_pinned: currentPinned,
            action: 'pin',
            id: r.id,
            rev: r.rev,
          }
        : {
            partition_key: item.partition_key,
            expected_partition_rev: getPartitionRev(appState.data, item.partition_key, item.partition_rev),
            owner_operation_id: generateOwnerOperationId('unpin'),
            expected_pinned: { id: r.id, rev: r.rev },
            action: 'unpin',
          }

    setBusy(true)
    hideAlert()
    try {
      const { status, ok, body } = await apiPost('/api/review/pin', payload)
      if (status === 409) {
        const code = (body && body.conflict_code) || 'pin_conflict'
        const friendly = CONFLICT_LABELS[code] || (body && body.message) || '置顶冲突，未修改任何状态。'
        const pinnedInfo =
          body && body.current_pinned
            ? '（当前实际置顶：' + body.current_pinned.id + '@' + body.current_pinned.rev + '）'
            : ''
        showAlert('置顶操作冲突（HTTP 409 · ' + code + '）', friendly + pinnedInfo, {
          showRefresh: true,
          danger: false,
        })
        return
      }
      if (!ok || !body || !body.ok) {
        showAlert(
          '置顶操作失败（HTTP ' + status + '）',
          (body && body.message) || '请求未完成。',
          { showRefresh: true, danger: true },
        )
        return
      }

      showBriefResult(
        action === 'pin'
          ? '已将 ' + r.id + '@rev ' + r.rev + ' 置顶到本项目 L0 摘要。'
          : '已取消 ' + r.id + '@rev ' + r.rev + ' 的项目置顶。',
        body.brief_preview || null,
      )
      await loadReviewState({ clearAlert: true })
    } catch (err) {
      showAlert('置顶请求失败', err instanceof Error ? err.message : String(err), {
        showRefresh: true,
        danger: true,
      })
    } finally {
      setBusy(false)
    }
  }

  function showGovernanceError(message) {
    if (!els.governanceError) return
    if (!message) {
      els.governanceError.hidden = true
      els.governanceError.textContent = ''
      return
    }
    els.governanceError.textContent = message
    els.governanceError.hidden = false
  }

  function closeGovernanceDrawer() {
    appState.governance = null
    showGovernanceError('')
    if (els.governanceDrawer) {
      els.governanceDrawer.hidden = true
    }
  }

  async function openGovernanceImpact(item, intent, options) {
    if (appState.busy) return
    const opts = options || {}
    const r = item.record
    const payload = {
      partition_key: item.partition_key,
      expected_partition_rev: getPartitionRev(appState.data, item.partition_key, item.partition_rev),
      id: r.id,
      rev: r.rev,
      intent,
    }

    setBusy(true)
    hideAlert()
    showGovernanceError('')
    try {
      const { status, ok, body } = await apiPost('/api/review/impact', payload)
      if (status === 409) {
        const code = (body && body.conflict_code) || 'stale_partition_rev'
        showAlert(
          '获取影响预览冲突（HTTP 409 · ' + code + '）',
          CONFLICT_LABELS[code] || (body && body.message) || '当前分区或目标状态已更新，请先刷新页面。',
          { showRefresh: true, danger: false },
        )
        return
      }
      if (!ok || !body || !body.ok) {
        showAlert(
          '获取影响预览失败（HTTP ' + status + '）',
          (body && body.message) || '无法计算影响范围。',
          { showRefresh: true, danger: true },
        )
        return
      }

      appState.governance = {
        intent,
        item,
        impact: body,
        ownerOperationId: generateOwnerOperationId(intent),
      }
      renderGovernanceDrawer(opts.preserveInputs === true)
    } catch (err) {
      showAlert('影响预览请求失败', err instanceof Error ? err.message : String(err), {
        showRefresh: true,
        danger: true,
      })
    } finally {
      setBusy(false)
    }
  }

  function renderGovernanceDrawer(preserveInputs) {
    const gov = appState.governance
    if (!gov || !els.governanceDrawer) return
    const impact = gov.impact
    const target = impact.target || gov.item.record
    const isCorrect = gov.intent === 'correct'

    els.governanceModeBadge.textContent = isCorrect ? '受控更正 · 影响预览' : '方案 A 撤回 · 影响预览'
    els.governanceTitle.textContent =
      (isCorrect ? '更正已确认结论 ' : '原子撤回已确认结论 ') + target.id + ' @ rev ' + target.rev

    const summaryLines = [
      '范围: ' + partitionKeyId(gov.item.partition_key) + ' · 分区版本 rev ' + impact.partition_rev,
      '主题: ' + target.topic + ' (' + target.kind + ' / ' + target.stage + ')',
      '原作者: ' + target.actor_id,
      '现行正文: ' + target.text,
      '预览凭证 impact_id: ' + impact.impact_id,
    ]
    els.governanceImpactSummary.textContent = summaryLines.join('\n')

    els.governanceImpactWarnings.replaceChildren()
    if (impact.pin_will_clear) {
      els.governanceImpactWarnings.append(
        el(
          'div',
          'inline-warning',
          isCorrect
            ? '置顶提醒：更正候选通过后将自动取消当前置顶，新版本不会自动继承置顶。'
            : '置顶提醒：执行原子撤回将同步清除当前项目置顶。',
        ),
      )
    }
    if (impact.prior_rev_will_not_reactivate) {
      els.governanceImpactWarnings.append(
        el(
          'div',
          'inline-warning',
          '版本不复活提醒：撤回后当前结论为空，旧版本 rev ' +
            String(impact.prior_rev) +
            ' 绝不会自动复活。',
        ),
      )
    }

    const plans = Array.isArray(impact.affected_plans) ? impact.affected_plans : []
    els.governanceAffectedList.replaceChildren()
    if (plans.length > 0) {
      for (const wp of plans) {
        const conds = formatConditions(wp.conditions).join(', ')
        els.governanceAffectedList.append(
          el('li', '', wp.id + '@rev ' + wp.rev + ' · ' + wp.topic + (conds ? ' (' + conds + ')' : '')),
        )
      }
      els.governanceAffectedBox.hidden = false
    } else {
      els.governanceAffectedBox.hidden = true
    }

    const competing = Array.isArray(impact.competing_pending_proposals)
      ? impact.competing_pending_proposals
      : []
    els.governanceCompetingList.replaceChildren()
    if (competing.length > 0) {
      for (const cp of competing) {
        els.governanceCompetingList.append(
          el(
            'li',
            '',
            cp.id + ' (cand rev ' + cp.candidate_rev + ', ' + cp.origin + ', actor=' + cp.actor_id + ')',
          ),
        )
      }
      els.governanceCompetingBox.hidden = false
    } else {
      els.governanceCompetingBox.hidden = true
    }

    els.governanceCorrectFields.hidden = !isCorrect
    els.governanceWithdrawFields.hidden = isCorrect
    els.governanceSubmitBtn.textContent = isCorrect
      ? '生成更正待审候选 (owner_correct)'
      : '确认执行方案 A 原子撤回 (owner_withdraw)'

    if (!preserveInputs) {
      els.governanceReason.value = ''
      if (isCorrect) {
        els.governancePatchText.value = target.text || ''
        els.governancePatchBasis.value = ''
        els.governancePatchRoots.value = ''
      }
    }
    // Always require fresh explicit confirmation for the rendered withdrawal impact preview,
    // even when preserving the typed reason across in-place re-preview.
    if (!isCorrect) {
      els.governanceWithdrawConfirm.checked = false
    }

    showGovernanceError('')
    els.governanceDrawer.hidden = false
  }

  async function submitGovernanceForm(event) {
    event.preventDefault()
    if (appState.busy || !appState.governance) return
    const gov = appState.governance
    const impact = gov.impact
    const target = impact.target || gov.item.record
    const reason = els.governanceReason.value.trim()

    if (!reason) {
      showGovernanceError('请填写操作原因 (reason)。')
      return
    }

    let routePath
    let payload
    if (gov.intent === 'correct') {
      const patchText = els.governancePatchText.value.trim()
      const patchBasis = els.governancePatchBasis.value.trim()
      const patchRoots = Array.from(
        new Set(
          els.governancePatchRoots.value
            .split(/[\r\n,，]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
        ),
      )
      if (!patchText || !patchBasis || patchRoots.length === 0) {
        showGovernanceError('更正操作必须填写更正后正文、新增依据和至少一条根来源 ID。')
        return
      }
      routePath = '/api/review/correct'
      payload = {
        partition_key: gov.item.partition_key,
        expected_partition_rev: impact.partition_rev,
        owner_operation_id: gov.ownerOperationId,
        id: target.id,
        expected_target_rev: target.rev,
        impact_id: impact.impact_id,
        reason,
        patch: {
          text: patchText,
          basis: patchBasis,
          root_source_ids: patchRoots,
        },
      }
    } else {
      if (!els.governanceWithdrawConfirm.checked) {
        showGovernanceError('请先勾选确认框，确认已核对影响预览再执行原子撤回。')
        return
      }
      routePath = '/api/review/withdraw'
      payload = {
        partition_key: gov.item.partition_key,
        expected_partition_rev: impact.partition_rev,
        owner_operation_id: gov.ownerOperationId,
        id: target.id,
        expected_target_rev: target.rev,
        impact_id: impact.impact_id,
        reason,
      }
    }

    setBusy(true)
    showGovernanceError('')
    hideAlert()
    try {
      const { status, ok, body } = await apiPost(routePath, payload)
      if (status === 409) {
        const code = (body && body.conflict_code) || 'conflict'
        const friendly = CONFLICT_LABELS[code] || (body && body.message) || '操作冲突，未写入任何状态。'
        const planSummary =
          body && Array.isArray(body.affected_plans)
            ? '（最新受影响方案数：' + body.affected_plans.length + '）'
            : ''
        showGovernanceError('HTTP 409 · ' + code + '：' + friendly + planSummary)
        showAlert('纠错操作冲突（HTTP 409 · ' + code + '）', friendly + planSummary, {
          showRefresh: true,
          danger: false,
        })
        return
      }
      if (!ok || !body || !body.ok) {
        const msg = (body && body.message) || '提交失败（HTTP ' + status + '）。'
        showGovernanceError(msg)
        return
      }

      const resData = body.result || {}
      closeGovernanceDrawer()
      if (gov.intent === 'correct') {
        showBriefResult(
          '已创建更正待审候选 ' +
            (resData.proposal_id || '?') +
            '（原版本 ' +
            target.id +
            '@rev ' +
            target.rev +
            ' 在批准前继续生效）。',
          null,
        )
        await loadReviewState({ clearAlert: true })
        switchTab('pending')
      } else {
        showBriefResult(
          '已执行方案 A 原子撤回：' +
            target.id +
            '@rev ' +
            target.rev +
            ' 已停用（审计提议 ' +
            (resData.proposal_id || '?') +
            '，旧版不复活）。',
          body.brief_preview || null,
        )
        await loadReviewState({ clearAlert: true })
      }
    } catch (err) {
      showGovernanceError('请求异常：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      setBusy(false)
    }
  }

  function renderTransferControls(data) {
    const projects = Array.isArray(data.projects) ? data.projects : []
    const prevSelectedProject = els.exportProjectSelect.value

    els.exportProjectSelect.replaceChildren()
    const noneOpt = el('option', '', '（不导出项目，仅当另选全局或个人空间）')
    noneOpt.value = ''
    els.exportProjectSelect.append(noneOpt)

    for (const proj of projects) {
      const label = proj.display_name
        ? proj.display_name + ' (' + proj.project_id + ')'
        : proj.project_id
      const opt = el('option', '', label)
      opt.value = proj.project_id
      els.exportProjectSelect.append(opt)
    }

    if (prevSelectedProject && projects.some((p) => p.project_id === prevSelectedProject)) {
      els.exportProjectSelect.value = prevSelectedProject
    } else if (projects.length > 0) {
      // Default scope is the selected project ONLY
      els.exportProjectSelect.value = projects[0].project_id
    } else {
      els.exportProjectSelect.value = ''
    }

    // Personal actors datalist
    const actors = Array.isArray(data.personal_actors) ? data.personal_actors : []
    els.personalActorsList.replaceChildren()
    for (const actorId of actors) {
      const opt = document.createElement('option')
      opt.value = actorId
      els.personalActorsList.append(opt)
    }

    // Registered projects list
    els.projectsList.replaceChildren()
    if (projects.length === 0) {
      els.projectsList.append(el('p', 'section-hint', '当前尚未登记任何项目目录映射。'))
    } else {
      for (const proj of projects) {
        const row = el('div', 'project-row')
        const titleRow = el('div', 'proposal-head-left')
        titleRow.append(el('span', 'badge badge-id', proj.project_id))
        if (proj.display_name) {
          titleRow.append(el('strong', '', proj.display_name))
        }
        row.append(titleRow)
        const pathsChips = el('div', 'chip-list')
        for (const p of proj.paths || []) {
          pathsChips.append(el('span', 'chip', p))
        }
        row.append(pathsChips)
        els.projectsList.append(row)
      }
    }
  }

  function setStatusBox(targetEl, ok, message) {
    targetEl.classList.remove('status-box-ok', 'status-box-error')
    targetEl.classList.add(ok ? 'status-box-ok' : 'status-box-error')
    targetEl.textContent = message
    targetEl.hidden = false
  }

  async function handleExportSubmit(event) {
    event.preventDefault()
    const projectId = els.exportProjectSelect.value.trim()
    const includeGlobal = els.exportIncludeGlobal.checked
    const includePersonal = els.exportIncludePersonal.checked
    const personalActorId = els.exportPersonalActor.value.trim()

    if (includePersonal && !personalActorId) {
      setStatusBox(els.exportStatus, false, '已勾选导出个人空间，请指定对应的 actor_id。')
      return
    }
    if (!projectId && !includeGlobal && !includePersonal) {
      setStatusBox(els.exportStatus, false, '请至少选择一个导出范围（项目、全局或个人）。')
      return
    }

    const payload = {
      include_global: includeGlobal,
    }
    if (projectId) payload.project_id = projectId
    if (includePersonal) payload.include_personal_actor_id = personalActorId

    els.exportSubmitBtn.disabled = true
    try {
      const { status, ok, body } = await apiPost('/api/review/export', payload)
      if (!ok || !body || !body.ok || !body.bundle) {
        setStatusBox(
          els.exportStatus,
          false,
          '导出失败（HTTP ' + status + '）：' + ((body && body.message) || '请检查导出范围与服务状态。'),
        )
        return
      }

      const bundle = body.bundle
      appState.lastExportBundle = bundle
      const formatted = JSON.stringify(bundle, null, 2)
      els.exportJsonOutput.value = formatted

      els.exportMeta.replaceChildren()
      els.exportMeta.append(el('span', 'badge', 'schema v' + bundle.schema_version))
      els.exportMeta.append(el('span', 'badge', 'global: ' + (bundle.scopes && bundle.scopes.global ? '是' : '否')))
      const projIds = (bundle.scopes && bundle.scopes.project_ids) || []
      els.exportMeta.append(el('span', 'badge', 'projects: ' + (projIds.length > 0 ? projIds.join(', ') : '无')))
      const actorIds = (bundle.scopes && bundle.scopes.personal_actor_ids) || []
      els.exportMeta.append(el('span', 'badge', 'personal: ' + (actorIds.length > 0 ? actorIds.join(', ') : '无')))

      els.exportOutputSection.hidden = false
      setStatusBox(els.exportStatus, true, '导出包生成成功（导出时间：' + bundle.exported_at + '）。')
    } catch (err) {
      setStatusBox(els.exportStatus, false, '导出请求异常：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      els.exportSubmitBtn.disabled = false
    }
  }

  function handleDownloadExport() {
    if (!appState.lastExportBundle) return
    const jsonText = JSON.stringify(appState.lastExportBundle, null, 2) + '\n'
    if (appState.lastExportObjectUrl) {
      URL.revokeObjectURL(appState.lastExportObjectUrl)
      appState.lastExportObjectUrl = null
    }
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    appState.lastExportObjectUrl = url

    const projIds = (appState.lastExportBundle.scopes && appState.lastExportBundle.scopes.project_ids) || []
    const stem = projIds.length === 1 ? projIds[0] : 'lethemnesis'
    const link = document.createElement('a')
    link.href = url
    link.download = stem + '.export.json'
    document.body.append(link)
    link.click()
    link.remove()
  }

  async function handleCopyExport() {
    const text = els.exportJsonOutput.value
    if (!text) return
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
        setStatusBox(els.exportStatus, true, '已复制导出包 JSON 到剪贴板。')
      } else {
        els.exportJsonOutput.focus()
        els.exportJsonOutput.select()
        setStatusBox(els.exportStatus, true, '已全选导出包 JSON，请按 Ctrl+C 复制。')
      }
    } catch {
      setStatusBox(els.exportStatus, false, '浏览器阻止了自动复制，请直接从下方文本框复制。')
    }
  }

  function updateRestoreBundlePreview() {
    const raw = els.restoreBundleInput.value.trim()
    if (!raw) {
      els.restoreBundlePreview.hidden = true
      els.restoreBundlePreview.textContent = ''
      return
    }
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object') {
        els.restoreBundlePreview.textContent = 'JSON 格式无效：根节点必须是对象。'
        els.restoreBundlePreview.hidden = false
        return
      }
      const ver = parsed.schema_version || '未知'
      const projIds = parsed.scopes && Array.isArray(parsed.scopes.project_ids) ? parsed.scopes.project_ids : []
      const personalIds =
        parsed.scopes && Array.isArray(parsed.scopes.personal_actor_ids) ? parsed.scopes.personal_actor_ids : []
      const hasGlobal = Boolean(parsed.scopes && parsed.scopes.global)
      els.restoreBundlePreview.textContent =
        '已解析导出包：schema_version=' +
        ver +
        ' | global=' +
        (hasGlobal ? '是' : '否') +
        ' | projects=[' +
        projIds.join(', ') +
        '] | personal=[' +
        personalIds.join(', ') +
        ']'
      els.restoreBundlePreview.hidden = false
    } catch (err) {
      els.restoreBundlePreview.textContent =
        'JSON 解析失败：' + (err instanceof Error ? err.message : String(err))
      els.restoreBundlePreview.hidden = false
    }
  }

  function parseRestoreBindings(rawText) {
    const trimmed = rawText.trim()
    if (!trimmed) return undefined

    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && parsed.project_paths) {
        return parsed
      }
      return { project_paths: parsed }
    }

    const projectPaths = {}
    const lines = trimmed.split(/\r?\n/)
    for (const line of lines) {
      const clean = line.trim()
      if (!clean) continue
      const eqIdx = clean.indexOf('=')
      if (eqIdx <= 0) {
        throw new Error('路径绑定格式错误，请使用每行 "project_id=绝对路径" 或 JSON 对象。')
      }
      const projId = clean.slice(0, eqIdx).trim()
      const pathVal = clean.slice(eqIdx + 1).trim()
      if (!projId || !pathVal) {
        throw new Error('路径绑定包含空项目 ID 或空路径。')
      }
      if (!projectPaths[projId]) {
        projectPaths[projId] = []
      }
      projectPaths[projId].push(pathVal)
    }
    return Object.keys(projectPaths).length > 0 ? { project_paths: projectPaths } : undefined
  }

  async function handleRestoreSubmit(event) {
    event.preventDefault()
    const targetDataDir = els.restoreTargetDir.value.trim()
    const rawBundle = els.restoreBundleInput.value.trim()

    if (!targetDataDir) {
      setStatusBox(els.restoreResult, false, '请填写目标空目录的绝对路径。')
      return
    }
    if (!rawBundle) {
      setStatusBox(els.restoreResult, false, '请选择导出包文件或粘贴导出包 JSON。')
      return
    }

    let bundle
    try {
      bundle = JSON.parse(rawBundle)
    } catch (err) {
      setStatusBox(
        els.restoreResult,
        false,
        '导出包 JSON 解析失败：' + (err instanceof Error ? err.message : String(err)),
      )
      return
    }

    let bindings
    try {
      bindings = parseRestoreBindings(els.restoreBindingsInput.value)
    } catch (err) {
      setStatusBox(els.restoreResult, false, err instanceof Error ? err.message : String(err))
      return
    }

    const payload = {
      target_data_dir: targetDataDir,
      bundle,
      ...(bindings ? { bindings } : {}),
    }

    els.restoreSubmitBtn.disabled = true
    try {
      const { status, ok, body } = await apiPost('/api/review/restore', payload)
      if (!ok || !body || !body.ok) {
        const errMsg =
          (body && body.result && body.result.message) ||
          (body && body.message) ||
          '恢复失败（目标目录可能非空、不安全，或导出包校验不通过）。'
        setStatusBox(els.restoreResult, false, '恢复被拒绝（HTTP ' + status + '）：' + errMsg)
        return
      }

      const result = body.result || {}
      const parts = Array.isArray(result.restored_partitions)
        ? result.restored_partitions.map(partitionKeyId).join(', ')
        : ''
      const projects = Array.isArray(result.project_ids) ? result.project_ids.join(', ') : ''
      const lines = [
        '恢复成功！目标目录：' + targetDataDir,
        '已恢复分区：' + (parts || '无'),
        '包含项目：' + (projects || '无'),
      ]
      if (result.requires_rebinding) {
        lines.push('提示：尚未提供全部项目路径映射，启动新目录后须显式重新绑定项目目录与身份，否则项目读取将返回 unbound。')
      }
      setStatusBox(els.restoreResult, true, lines.join('\n'))
    } catch (err) {
      setStatusBox(els.restoreResult, false, '恢复请求异常：' + (err instanceof Error ? err.message : String(err)))
    } finally {
      els.restoreSubmitBtn.disabled = false
    }
  }

  async function handleProjectRegisterSubmit(event) {
    event.preventDefault()
    const projectId = els.projectIdInput.value.trim()
    const displayName = els.projectNameInput.value.trim()
    const paths = els.projectPathsInput.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)

    if (!projectId || paths.length === 0) {
      setStatusBox(els.projectRegisterStatus, false, '请填写项目 ID 以及至少一条目录绝对路径。')
      return
    }

    const payload = {
      project_id: projectId,
      paths,
      ...(displayName ? { display_name: displayName } : {}),
    }

    els.projectRegisterBtn.disabled = true
    try {
      const { status, ok, body } = await apiPost('/api/review/projects', payload)
      if (!ok || !body || !body.ok) {
        setStatusBox(
          els.projectRegisterStatus,
          false,
          '项目登记失败（HTTP ' + status + '）：' + ((body && body.message) || '请检查项目 ID 与路径格式。'),
        )
        return
      }
      setStatusBox(
        els.projectRegisterStatus,
        true,
        '已保存项目映射：' + projectId + '（共 ' + paths.length + ' 条路径）',
      )
      els.projectIdInput.value = ''
      els.projectNameInput.value = ''
      els.projectPathsInput.value = ''
      await loadReviewState()
    } catch (err) {
      setStatusBox(
        els.projectRegisterStatus,
        false,
        '登记请求异常：' + (err instanceof Error ? err.message : String(err)),
      )
    } finally {
      els.projectRegisterBtn.disabled = false
    }
  }

  function bindEvents() {
    els.refreshBtn.addEventListener('click', () => {
      void loadReviewState({ clearAlert: true })
    })

    els.alertRefreshBtn.addEventListener('click', () => {
      void loadReviewState({ clearAlert: true })
    })

    els.alertDismissBtn.addEventListener('click', () => {
      hideAlert()
    })

    els.briefDismissBtn.addEventListener('click', () => {
      hideBriefResult()
    })

    els.tabBtnPending.addEventListener('click', () => switchTab('pending'))
    if (els.tabBtnConfirmed) {
      els.tabBtnConfirmed.addEventListener('click', () => switchTab('confirmed'))
    }
    els.tabBtnHistory.addEventListener('click', () => switchTab('history'))
    els.tabBtnTransfer.addEventListener('click', () => switchTab('transfer'))

    if (els.confirmedScopeFilter) {
      els.confirmedScopeFilter.addEventListener('change', () => {
        appState.confirmedScopeFilter = els.confirmedScopeFilter.value
        if (appState.data) renderConfirmedRecords(appState.data)
      })
    }

    if (els.confirmedSearchInput) {
      els.confirmedSearchInput.addEventListener('input', () => {
        appState.confirmedSearchQuery = els.confirmedSearchInput.value
        if (appState.data) renderConfirmedRecords(appState.data)
      })
    }

    if (els.governanceCloseBtn) {
      els.governanceCloseBtn.addEventListener('click', () => {
        closeGovernanceDrawer()
      })
    }

    if (els.governanceRepreviewBtn) {
      els.governanceRepreviewBtn.addEventListener('click', () => {
        if (!appState.governance) return
        const gov = appState.governance
        void loadReviewState().then(() => {
          const freshList = (appState.data && appState.data.confirmed_records) || []
          const freshItem =
            freshList.find(
              (c) =>
                samePartitionKey(c.partition_key, gov.item.partition_key) &&
                c.record.id === gov.item.record.id &&
                c.record.rev === gov.item.record.rev,
            ) || gov.item
          return openGovernanceImpact(freshItem, gov.intent, { preserveInputs: true })
        })
      })
    }

    if (els.governanceForm) {
      els.governanceForm.addEventListener('submit', (event) => {
        void submitGovernanceForm(event)
      })
    }

    els.pendingScopeFilter.addEventListener('change', () => {
      appState.pendingScopeFilter = els.pendingScopeFilter.value
      pruneHiddenSelections()
      showBatchWarning('')
      if (appState.data) {
        renderPendingInbox(appState.data)
        updateBatchToolbar()
      }
    })

    els.pendingSearchInput.addEventListener('input', () => {
      appState.pendingSearchQuery = els.pendingSearchInput.value
      pruneHiddenSelections()
      showBatchWarning('')
      if (appState.data) {
        renderPendingInbox(appState.data)
        updateBatchToolbar()
      }
    })

    els.batchClearBtn.addEventListener('click', () => {
      appState.selectedKeys.clear()
      showBatchWarning('')
      if (appState.data) renderPendingInbox(appState.data)
      updateBatchToolbar()
    })

    els.batchApproveBtn.addEventListener('click', () => {
      void submitBatch('approve')
    })

    els.batchRejectBtn.addEventListener('click', () => {
      void submitBatch('reject')
    })

    els.historyStatusFilter.addEventListener('change', () => {
      appState.historyStatusFilter = els.historyStatusFilter.value
      if (appState.data) renderHistory(appState.data)
    })

    els.historyScopeFilter.addEventListener('change', () => {
      appState.historyScopeFilter = els.historyScopeFilter.value
      if (appState.data) renderHistory(appState.data)
    })

    els.exportIncludePersonal.addEventListener('change', () => {
      const enabled = els.exportIncludePersonal.checked
      els.exportPersonalActor.disabled = !enabled
      if (!enabled) {
        els.exportPersonalActor.value = ''
      } else if (!els.exportPersonalActor.value && appState.data && Array.isArray(appState.data.personal_actors) && appState.data.personal_actors.length > 0) {
        els.exportPersonalActor.value = appState.data.personal_actors[0]
      }
    })

    els.exportForm.addEventListener('submit', (event) => {
      void handleExportSubmit(event)
    })

    els.exportDownloadBtn.addEventListener('click', () => {
      handleDownloadExport()
    })

    els.exportCopyBtn.addEventListener('click', () => {
      void handleCopyExport()
    })

    els.restoreFileInput.addEventListener('change', () => {
      const file = els.restoreFileInput.files && els.restoreFileInput.files[0]
      if (!file) return
      const reader = new FileReader()
      reader.addEventListener('load', () => {
        els.restoreBundleInput.value = typeof reader.result === 'string' ? reader.result : ''
        updateRestoreBundlePreview()
      })
      reader.addEventListener('error', () => {
        setStatusBox(els.restoreResult, false, '读取本地文件失败。')
      })
      reader.readAsText(file, 'utf-8')
    })

    els.restoreBundleInput.addEventListener('input', () => {
      updateRestoreBundlePreview()
    })

    els.restoreForm.addEventListener('submit', (event) => {
      void handleRestoreSubmit(event)
    })

    els.projectRegisterForm.addEventListener('submit', (event) => {
      void handleProjectRegisterSubmit(event)
    })

    window.addEventListener('pagehide', () => {
      if (appState.lastExportObjectUrl) {
        URL.revokeObjectURL(appState.lastExportObjectUrl)
        appState.lastExportObjectUrl = null
      }
    })
  }

  function init() {
    if (els.hostBadge && window.location && window.location.host) {
      els.hostBadge.textContent = window.location.host + ' 本地回环'
    }
    bindEvents()
    // Initial GET is strictly read-only; URL query parameters only highlight a proposal
    void loadReviewState()
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init)
  } else {
    init()
  }
})()
