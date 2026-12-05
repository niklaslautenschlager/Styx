// #39 Comfortable Build Section
import {
  VENDOR_ORDER,
  vendorMeta,
  vendorDot,
  normalizeVendorsMap,
  api,
  openEventStream,
  pickFolderDesktop,
  openExternalUrl,
  showToast,
  openModal,
} from './api.js'
import {
  escapeHtml,
  safeUrl,
  renderMarkdown,
  highlightCode,
  parseUnifiedDiff,
  langFromPath,
  formatUsage,
  formatTokens,
  formatCost,
  formatElapsed,
  formatTimeAgo,
} from './markdown.js'

const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh', 'max']
const RUNNING_STATUSES = new Set(['starting', 'deliberating', 'awaiting-plan', 'executing', 'reviewing'])

function normPath(p) {
  return String(p ?? '').replace(/^\.\/+/, '').replace(/\/+$/, '')
}

function globToRegex(pattern) {
  const esc = pattern.replace(/[.+^$()|\\]/g, '\\$&')
  const reStr = esc
    .replace(/\*\*\//g, '(?:.*/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
  return new RegExp(`^${reStr}(?:/.*)?$`)
}

function ownerOfFile(rel, sectors) {
  if (!sectors || typeof sectors !== 'object') return null
  const cleanRel = normPath(rel)
  let best = null
  let bestLen = -1
  for (const [vendor, paths] of Object.entries(sectors)) {
    for (const rawP of paths || []) {
      const p = normPath(rawP)
      let matched = false
      if (!p || p === '.' || cleanRel === p || cleanRel.startsWith(`${p}/`)) {
        matched = true
      } else if (/[*?[\]{}]/.test(p)) {
        try { matched = globToRegex(p).test(cleanRel) } catch {}
      }
      if (matched && p.length > bestLen) {
        best = vendor
        bestLen = p.length
      }
    }
  }
  return best
}

function repoBaseName(p) {
  if (!p) return 'No folder selected'
  const parts = String(p).replace(/\/+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || p
}

function statusPillClass(status) {
  const s = String(status || '').toLowerCase()
  if (s === 'approved') return 'pill-green'
  if (s === 'failed' || s === 'rejected') return 'pill-red'
  if (s === 'awaiting-plan') return 'pill-yellow'
  if (s === 'stopped') return 'pill-orange'
  if (RUNNING_STATUSES.has(s)) return 'pill-purple'
  return 'pill-muted'
}

function formatStatusLabel(status, round) {
  const s = String(status || 'idle').toLowerCase()
  const map = {
    starting: 'Starting…',
    deliberating: 'Deliberating',
    'awaiting-plan': 'Awaiting Plan Approval',
    executing: round ? `Executing · Round ${round}` : 'Executing',
    reviewing: round ? `Reviewing · Round ${round}` : 'Reviewing',
    approved: 'Approved',
    stopped: 'Stopped',
    failed: 'Failed',
    rejected: 'Plan Rejected',
  }
  return map[s] || status
}

export function createBuildView(root, { onBusyChange, onPendingVisasChange } = {}) {
  const state = {
    setupStatus: null,
    recentRepos: [],
    repoPath: '',
    repoInfo: null, // { ok, repo, branch, dirty, hasCommits, defaultTestCmd, sessions, activeSessionId, error? }
    inspecting: false,

    // Composer & Advanced config
    vendors: ['agy', 'claude', 'codex'],
    leader: 'claude',
    includeUncommitted: false,
    fromSessionId: null,
    testCmd: '',
    maxReworks: 3,
    autoApproveVisas: false,
    autoApprovePlan: false,
    effort: {}, // { [vendor]: '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' }
    opencodeModel: '',
    opencodeModels: [],
    opencodeModelsLoaded: false,
    drawerOpen: false,
    longPasteBadge: null, // { lines, bytes }

    // Active / viewed session
    session: null, // { id, repo, goal, leader, vendors, status, round, busy, plan, pendingPlan, pendingVisas, usage, base, branch, startedAt }
    halls: {}, // vendor -> { items: [{ kind:'line'|'code', text, dim, lang }], fence: null | { lang, lines } }
    councilFeed: [], // [{ kind:'council'|'border'|'styx', text, from?, to?, ts }]
    councilFeedOpen: true,
    showCostBreakdown: false,
    showRevisionBox: false,
    planActionBusy: false,
    startingSession: false,

    // Diff & Delivery
    diffData: null,
    diffLoading: false,
    diffError: null,
    selectedDiffFile: null, // null = all files
    deliveryBusy: null, // 'export' | 'merge' | 'pr' | null
    deliveryMessage: null, // { kind, text, url? }
  }

  let sse = null
  let ticker = null
  let hallRaf = false

  // Build persistent shell regions
  root.innerHTML =
    `<div class="build-shell">` +
      `<div id="build-folder-bar" class="build-folder-bar"></div>` +
      `<div class="build-layout">` +
      `<aside class="ask-sidebar" aria-label="Sessions">` +
        `<div class="ask-sidebar-top"><button id="build-new-btn" class="btn btn-sm ask-new-btn" type="button">New session</button></div>` +
        `<div id="build-session-list" class="ask-thread-list"></div>` +
      `</aside>` +
      `<div id="build-body" class="build-body">` +
        `<div class="build-inner">` +
          `<section id="build-composer-card" class="card goal-card">` +
            `<div id="build-followup-slot"></div>` +
            `<div style="position:relative;">` +
              `<textarea id="build-goal-input" class="goal-textarea" placeholder="Describe what to build or fix" aria-label="Goal"></textarea>` +
              `<div id="build-paste-slot" style="margin-top:6px;"></div>` +
            `</div>` +
            `<div class="goal-footer">` +
              `<div id="build-goal-summary" class="goal-summary"></div>` +
              `<div style="display:flex;align-items:center;gap:8px;">` +
                `<span class="ask-hint">Ctrl+Enter to start</span>` +
                `<button id="build-advanced-btn" class="btn btn-sm" type="button">Settings</button>` +
                `<button id="build-convene-btn" class="btn btn-primary btn-sm" type="button">Start</button>` +
              `</div>` +
            `</div>` +
          `</section>` +
          `<div id="build-plan-slot"></div>` +
          `<div id="build-workspace-slot"></div>` +
          `<div id="build-diff-slot"></div>` +
        `</div>` +
      `</div>` +
      `</div>` +
      `<div id="build-drawer-backdrop" class="drawer-backdrop" hidden>` +
        `<aside id="build-drawer-panel" class="drawer-panel" aria-label="Advanced build settings"></aside>` +
      `</div>` +
    `</div>`

  const els = {
    folderBar: root.querySelector('#build-folder-bar'),
    newBtn: root.querySelector('#build-new-btn'),
    sessionList: root.querySelector('#build-session-list'),
    followupSlot: root.querySelector('#build-followup-slot'),
    goalInput: root.querySelector('#build-goal-input'),
    pasteSlot: root.querySelector('#build-paste-slot'),
    goalSummary: root.querySelector('#build-goal-summary'),
    advancedBtn: root.querySelector('#build-advanced-btn'),
    conveneBtn: root.querySelector('#build-convene-btn'),
    planSlot: root.querySelector('#build-plan-slot'),
    workspaceSlot: root.querySelector('#build-workspace-slot'),
    diffSlot: root.querySelector('#build-diff-slot'),
    drawerBackdrop: root.querySelector('#build-drawer-backdrop'),
    drawerPanel: root.querySelector('#build-drawer-panel'),
  }

  function isSessionRunning() {
    return Boolean(state.session && RUNNING_STATUSES.has(String(state.session.status || '').toLowerCase()))
  }

  function syncTickerAndBusy() {
    const running = isSessionRunning()
    onBusyChange?.(running)
    els.newBtn.disabled = running
    if (running && !ticker) {
      ticker = setInterval(() => {
        updateLiveTimers()
      }, 1000)
    } else if (!running && ticker) {
      clearInterval(ticker)
      ticker = null
    }
  }

  function updateLiveTimers() {
    if (!state.session) return
    const totalEl = els.workspaceSlot.querySelector('[data-session-elapsed]')
    if (totalEl && state.session.startedAt) {
      totalEl.textContent = formatElapsed(Date.now() - state.session.startedAt)
    }
    const busyMap = state.session.busy || {}
    for (const [v, t0] of Object.entries(busyMap)) {
      const el = els.workspaceSlot.querySelector(`[data-vendor-elapsed="${CSS.escape(v)}"]`)
      if (el && t0) el.textContent = formatElapsed(Date.now() - t0)
    }
  }

  function ensureValidLeader() {
    if (!state.vendors.length) {
      const installed = state.setupStatus?.vendors
        ? VENDOR_ORDER.filter((v) => state.setupStatus.vendors[v]?.installed)
        : ['agy', 'claude', 'codex']
      state.vendors = installed.length ? installed.slice(0, 1) : ['claude']
    }
    if (!state.vendors.includes(state.leader)) {
      state.leader = state.vendors[0]
    }
  }

  function pushHallLine(vendor, text, dim = false) {
    if (!vendor) return
    const h = (state.halls[vendor] ??= { items: [], fence: null })
    const raw = String(text ?? '')
    if (!dim && /^\s*```/.test(raw)) {
      if (h.fence) {
        h.items.push({ kind: 'code', lang: h.fence.lang, text: h.fence.lines.join('\n') })
        h.fence = null
      } else {
        h.fence = { lang: raw.trim().slice(3).trim(), lines: [] }
      }
      return
    }
    if (h.fence && !dim) {
      h.fence.lines.push(raw)
      return
    }
    h.items.push({ kind: 'line', text: raw, dim: Boolean(dim), error: /^error:/i.test(raw) })
    if (h.items.length > 800) h.items.splice(0, h.items.length - 800)
  }

  function flushHallFence(vendor) {
    const h = state.halls[vendor]
    if (h?.fence) {
      h.items.push({ kind: 'code', lang: h.fence.lang, text: h.fence.lines.join('\n') })
      h.fence = null
    }
  }

  function pushFeed(kind, text, extra = {}) {
    state.councilFeed.push({ kind, text: String(text ?? ''), ts: Date.now(), ...extra })
    if (state.councilFeed.length > 500) state.councilFeed.splice(0, state.councilFeed.length - 500)
  }

  function scheduleWorkspaceRender() {
    if (hallRaf) return
    hallRaf = true
    requestAnimationFrame(() => {
      hallRaf = false
      // Preserve scroll state per hall: auto-scroll only if user is near bottom.
      const pinned = new Map()
      for (const el of els.workspaceSlot.querySelectorAll('[data-hall-scroll]')) {
        const key = el.dataset.hallScroll
        const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        pinned.set(key, { nearBottom, scrollTop: el.scrollTop })
      }
      renderWorkspace()
      for (const el of els.workspaceSlot.querySelectorAll('[data-hall-scroll]')) {
        const key = el.dataset.hallScroll
        const info = pinned.get(key)
        if (!info || info.nearBottom) el.scrollTop = el.scrollHeight
        else el.scrollTop = info.scrollTop
      }
    })
  }

  /* ==========================================================================
   * Renderers
   * ========================================================================== */

  function renderSessionList() {
    const sessions = state.repoInfo?.sessions || []
    const activeId = state.session?.id
    els.sessionList.innerHTML = sessions.length
      ? sessions
          .map((s) => (
            `<button type="button" class="ask-thread-item ${s.id === activeId ? 'is-active' : ''}" data-open-session="${escapeHtml(s.id)}">` +
              `<span class="ask-thread-title" title="${escapeHtml(s.goal || '')}">${escapeHtml(s.goal || s.id)}</span>` +
              `<span class="ask-thread-meta">` +
                `<span class="ask-thread-dots">${Object.keys(s.sectors || {}).map(vendorDot).join('')}</span>` +
                `<span class="session-status is-${escapeHtml(String(s.status || '').toLowerCase())}">${escapeHtml(formatStatusLabel(s.status))} · ${escapeHtml(formatTimeAgo(parseUtcMs(s.created)))}</span>` +
              `</span>` +
            `</button>`
          ))
          .join('')
      : `<div class="sidebar-empty">No sessions in this repository yet</div>`
  }

  function newSession() {
    if (isSessionRunning()) return
    sse?.close()
    sse = null
    state.session = null
    state.fromSessionId = null
    state.halls = {}
    state.councilFeed = []
    state.diffData = null
    state.diffError = null
    state.deliveryMessage = null
    state.selectedDiffFile = null
    els.goalInput.value = ''
    autoResizeGoal()
    syncTickerAndBusy()
    renderComposerMeta()
    renderPlanApproval()
    renderWorkspace()
    renderDiffViewer()
    renderSessionList()
    els.goalInput.focus()
  }

  function renderFolderBar() {
    const info = state.repoInfo
    const name = repoBaseName(info?.repo || state.repoPath)
    const fullPath = info?.repo || state.repoPath || ''

    let badges = ''
    if (state.inspecting) {
      badges = `<span class="pill pill-purple"><span class="spinner"></span> Inspecting…</span>`
    } else if (info && !info.ok) {
      badges = `<span class="pill pill-red" title="${escapeHtml(info.error || 'Not a git repository')}">Not a git repo</span>`
    } else if (info?.ok) {
      badges =
        `<span class="pill pill-muted mono" title="Current git branch">${escapeHtml(info.branch || 'HEAD')}</span>` +
        (info.dirty ? `<span class="pill pill-yellow">Uncommitted changes</span>` : `<span class="pill pill-green">Clean tree</span>`) +
        (!info.hasCommits ? `<span class="pill pill-orange">Empty repo (no commits)</span>` : '')
    }

    const uncommittedCheck = info?.ok && info.dirty
      ? `<label class="inline-check" title="Snapshot your uncommitted working tree files into the council's starting point without touching your checkout">` +
          `<input type="checkbox" id="build-include-uncommitted" ${state.includeUncommitted ? 'checked' : ''} />` +
          `<span>Include uncommitted files</span>` +
        `</label>`
      : ''

    els.folderBar.innerHTML =
      `<div class="folder-info">` +
        `<span class="folder-name">${escapeHtml(name)}</span>` +
        (fullPath ? `<span class="folder-path" title="${escapeHtml(fullPath)}">${escapeHtml(fullPath)}</span>` : '') +
        badges +
      `</div>` +
      `<div class="folder-actions">` +
        uncommittedCheck +
        `<button class="btn btn-sm" type="button" data-action="choose-folder">Choose folder…</button>` +
      `</div>`
  }

  function renderComposerMeta() {
    ensureValidLeader()
    if (state.fromSessionId) {
      els.followupSlot.innerHTML =
        `<div class="followup-pill">` +
          `<span>↳ Following up on session <strong class="mono">${escapeHtml(state.fromSessionId)}</strong></span>` +
          `<button class="btn btn-ghost btn-xs" type="button" data-action="clear-followup">Start fresh</button>` +
        `</div>`
    } else {
      els.followupSlot.innerHTML = ''
    }

    if (state.longPasteBadge) {
      const kb = (state.longPasteBadge.bytes / 1024).toFixed(1)
      els.pasteSlot.innerHTML =
        `<span class="pill pill-purple">` +
          `📋 Long paste · ${state.longPasteBadge.lines} lines (${kb} KB)` +
          `<button type="button" data-action="dismiss-paste-badge" style="background:none;border:none;color:inherit;padding:0 2px;margin-left:4px;" aria-label="Dismiss badge">✕</button>` +
        `</span>`
    } else {
      els.pasteSlot.innerHTML = ''
    }

    const memberPills = state.vendors
      .map((v) => {
        const isLeader = v === state.leader
        return `<span class="member-name">${vendorDot(v)}${escapeHtml(v)}${isLeader ? '<span class="lead-tag">lead</span>' : ''}</span>`
      })
      .join('')

    const testPill = state.testCmd
      ? `<span class="pill pill-muted mono" title="Integration test command">$ ${escapeHtml(state.testCmd.slice(0, 38))}${state.testCmd.length > 38 ? '…' : ''}</span>`
      : ''

    els.goalSummary.innerHTML =
      
      memberPills +
      testPill +
      (state.autoApprovePlan ? `<span class="pill pill-muted">Auto-approve plan</span>` : '')

    const canStart = Boolean(state.repoInfo?.ok) && !isSessionRunning() && !state.startingSession
    els.conveneBtn.disabled = !canStart
    els.conveneBtn.textContent = state.startingSession
      ? 'Starting…'
      : isSessionRunning()
        ? 'Running…'
        : state.fromSessionId
          ? 'Start follow-up'
          : 'Start'
  }

  function renderPlanApproval() {
    const s = state.session
    const pending = s?.pendingPlan || (s?.status === 'awaiting-plan' ? s.plan : null)
    if (!pending) {
      els.planSlot.innerHTML = ''
      return
    }

    const sectors = pending.sectors || {}
    const tasks = pending.tasks || {}
    const vendors = Object.keys(sectors).length ? Object.keys(sectors) : (s.vendors || [])

    const sectorCards = vendors
      .map((v) => {
        const m = vendorMeta(v)
        const paths = Array.isArray(sectors[v]) ? sectors[v] : []
        const task = tasks[v] || ''
        return (
          `<div class="sector-card" style="--vc:${escapeHtml(m.color)}">` +
            `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">` +
              `<span style="font-weight:620;font-size:13px;display:inline-flex;align-items:center;gap:6px;">` +
                vendorDot(v) + `${escapeHtml(v)}` +
              `</span>` +
              (v === s.leader ? `<span class="pill pill-purple">Leader</span>` : '') +
            `</div>` +
            `<div class="sector-paths">` +
              paths.map((p) => `<span class="sector-path-pill">${escapeHtml(p)}</span>`).join('') +
            `</div>` +
            `<div class="sector-task">${escapeHtml(task)}</div>` +
          `</div>`
        )
      })
      .join('')

    const revBox = state.showRevisionBox
      ? `<div class="plan-revision-box">` +
          `<textarea id="plan-revision-note" class="textarea" rows="3" placeholder="Tell the Council Leader what to change in the plan or sector split…"></textarea>` +
          `<div style="display:flex;justify-content:flex-end;gap:8px;">` +
            `<button class="btn btn-ghost btn-sm" type="button" data-action="cancel-revision">Cancel</button>` +
            `<button class="btn btn-primary btn-sm" type="button" data-action="submit-revision" ${state.planActionBusy ? 'disabled' : ''}>Send Revision Request</button>` +
          `</div>` +
        `</div>`
      : ''

    els.planSlot.innerHTML =
      `<section class="plan-card" aria-label="Plan approval">` +
        `<div class="plan-header">` +
          `<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">` +
            `<span style="font-weight:650;font-size:14.5px;color:var(--text);">Proposed plan</span>` +
            `<span class="pill pill-yellow">Awaiting your approval${pending.revision ? ` · Rev ${pending.revision}` : ''}</span>` +
          `</div>` +
          `<span style="font-size:12px;color:var(--text-muted);">Nobody edits code until you approve</span>` +
        `</div>` +
        `<div class="plan-body">` +
          `<div class="md-content">${renderMarkdown(pending.plan || '')}</div>` +
          `<div class="sector-grid">${sectorCards}</div>` +
        `</div>` +
        revBox +
        `<div class="plan-actions">` +
          `<button class="btn btn-danger btn-sm" type="button" data-action="plan-reject" ${state.planActionBusy ? 'disabled' : ''}>Reject</button>` +
          `<div style="display:flex;align-items:center;gap:8px;">` +
            `<button class="btn btn-sm" type="button" data-action="plan-edit" ${state.planActionBusy ? 'disabled' : ''}>Request Revision</button>` +
            `<button class="btn btn-success btn-sm" type="button" data-action="plan-accept" ${state.planActionBusy ? 'disabled' : ''}>✓ Accept &amp; Start Coding</button>` +
          `</div>` +
        `</div>` +
      `</section>`
  }

  function renderWorkspace() {
    const s = state.session
    if (!s) {
      els.workspaceSlot.innerHTML = ''
      return
    }

    const running = isSessionRunning()
    const hasStream = running || state.councilFeed.length > 0 || Object.values(state.halls).some((h) => h.items.length || h.fence)
    const usageTotal = s.usage?.total
    const usageStr = formatUsage(usageTotal)
    const elapsedStr = s.startedAt ? formatElapsed(Date.now() - s.startedAt) : '0s'
    const sectors = s.plan?.sectors || s.pendingPlan?.sectors || {}
    const busyMap = s.busy || {}
    const byVendorUsage = s.usage?.byVendor || {}

    const costBreakdownHtml = state.showCostBreakdown && Object.keys(byVendorUsage).length
      ? `<div class="cost-breakdown" style="border:1px solid var(--border);border-radius:var(--radius);margin-top:-6px;">` +
          Object.entries(byVendorUsage)
            .map(([v, u]) => {
              const m = vendorMeta(v)
              const tok = (u.inputTokens || 0) + (u.outputTokens || 0)
              const cost = typeof u.costUsd === 'number' ? formatCost(u.costUsd, !!u.partialCost) : '—'
              return (
                `<div class="cost-member-row">` +
                  `<span style="display:inline-flex;align-items:center;gap:6px;">` +
                    vendorDot(v) +
                    `<strong>${escapeHtml(v)}</strong>` +
                  `</span>` +
                  `<span class="mono" style="color:var(--text-muted);font-size:11.5px;">${escapeHtml(cost)} · ${escapeHtml(formatTokens(tok))} tok</span>` +
                `</div>`
              )
            })
            .join('') +
        `</div>`
      : ''

    const hallCards = (s.vendors || [])
      .map((v) => {
        const m = vendorMeta(v)
        const busySince = busyMap[v]
        const vUsage = byVendorUsage[v]
        const vUsageStr = formatUsage(vUsage)
        const vSectors = Array.isArray(sectors[v]) ? sectors[v] : []
        const hall = state.halls[v] || { items: [], fence: null }

        const streamHtml = hall.items
          .map((item) => {
            if (item.kind === 'code') {
              return `<pre class="hall-code"><code>${highlightCode(item.text, item.lang)}</code></pre>`
            }
            return `<div class="hall-line ${item.dim ? 'is-dim' : ''} ${item.error ? 'is-error' : ''}">${escapeHtml(item.text)}</div>`
          })
          .join('') +
          (hall.fence
            ? `<pre class="hall-code"><code>${highlightCode(hall.fence.lines.join('\n'), hall.fence.lang)}</code></pre>`
            : '')

        return (
          `<article class="hall-card" style="--vc:${escapeHtml(m.color)}">` +
            `<div class="hall-header">` +
              `<div class="hall-title">` +
                `<span class="status-dot ${busySince ? 'is-busy' : s.status === 'approved' ? 'is-done' : ''}" title="${busySince ? 'working' : 'idle'}"></span>` +
                `<span>${escapeHtml(v)}</span>` +
                (v === s.leader ? `<span class="pill pill-purple" style="font-size:10.5px;">leader</span>` : '') +
              `</div>` +
              `<div style="display:flex;align-items:center;gap:8px;font-family:var(--font-mono);font-size:11.5px;color:var(--text-muted);">` +
                (vUsageStr ? `<span>${escapeHtml(vUsageStr)}</span>` : '') +
                (busySince ? `<span data-vendor-elapsed="${escapeHtml(v)}" style="color:${escapeHtml(m.color)};">${escapeHtml(formatElapsed(Date.now() - busySince))}</span>` : '') +
              `</div>` +
            `</div>` +
            (vSectors.length
              ? `<div class="hall-sectors">` +
                  vSectors.map((p) => `<span class="sector-path-pill">${escapeHtml(p)}</span>`).join('') +
                `</div>`
              : '') +
            `<div class="hall-stream" data-hall-scroll="${escapeHtml(v)}">` +
              (streamHtml || `<div class="hall-line is-dim">Waiting for ${escapeHtml(v)}…</div>`) +
            `</div>` +
          `</article>`
        )
      })
      .join('')

    const feedItems = state.councilFeed
      .map((item) => {
        const icon = item.kind === 'council' ? '›' : item.kind === 'border' ? '⇄' : '·'
        if (item.from && item.to) {
          return (
            `<div class="feed-item">` +
              `<span class="member-name">${vendorDot(item.from)}${escapeHtml(item.from)} → ${escapeHtml(item.to)}</span>` +
              `<span>${escapeHtml(item.message || item.text)}</span>` +
            `</div>`
          )
        }
        return (
          `<div class="feed-item is-${escapeHtml(item.kind)}">` +
            `<span style="flex-shrink:0;">${icon}</span>` +
            `<span>${escapeHtml(item.text)}</span>` +
          `</div>`
        )
      })
      .join('')

    const testsBusy = Boolean(busyMap.tests)

    els.workspaceSlot.innerHTML =
      `<div style="display:flex;flex-direction:column;gap:14px;">` +
        `<div class="phase-bar">` +
          `<div class="phase-left">` +
            `<span class="pill ${statusPillClass(s.status)}">` +
              (running ? `<span class="spinner"></span> ` : '') +
              `${escapeHtml(formatStatusLabel(s.status, s.round))}` +
            `</span>` +
            `<span class="mono" style="font-size:12px;color:var(--text-dim);">session ${escapeHtml(s.id)}</span>` +
            (testsBusy ? `<span class="pill pill-purple"><span class="spinner"></span> Running tests…</span>` : '') +
          `</div>` +
          `<div class="phase-right">` +
            `<span class="mono" data-session-elapsed style="font-size:12px;color:var(--text-muted);">${escapeHtml(elapsedStr)}</span>` +
            (usageStr
              ? `<button class="cost-pill-btn" type="button" data-action="toggle-session-cost" title="Click for per-member usage breakdown">` +
                  `<span>${escapeHtml(usageStr)}</span>` +
                  `<span style="font-size:10px;opacity:0.7;">${state.showCostBreakdown ? '▴' : '▾'}</span>` +
                `</button>`
              : '') +
            (running
              ? `<button class="btn btn-danger btn-sm" type="button" data-action="stop-session">Stop</button>`
              : '') +
          `</div>` +
        `</div>` +

        costBreakdownHtml +

        // a finished session reopened from the sidebar has no stream to show
        (hasStream ? `<div class="hall-grid">${hallCards}</div>` : '') +

        (hasStream ? `<div class="council-feed">` +
          `<button class="disclosure-toggle" type="button" data-action="toggle-feed">` +
            `<span>Council room (${state.councilFeed.length})</span>` +
            `<span>${state.councilFeedOpen ? 'Hide' : 'Show'}</span>` +
          `</button>` +
          (state.councilFeedOpen
            ? `<div class="council-feed-list" data-hall-scroll="__council__">${feedItems || `<div class="feed-item is-styx">Council room events will appear here.</div>`}</div>`
            : '') +
        `</div>` : '') +
      `</div>`
  }

  function renderDiffViewer() {
    if (state.diffLoading) {
      els.diffSlot.innerHTML =
        `<div class="card" style="padding:20px;display:flex;align-items:center;gap:10px;color:var(--text-muted);">` +
          `<span class="spinner"></span> Loading session diff…` +
        `</div>`
      return
    }

    if (state.diffError) {
      els.diffSlot.innerHTML =
        `<div class="card" style="padding:16px 18px;color:var(--red);font-size:13px;">` +
          `Could not load diff: ${escapeHtml(state.diffError)}` +
        `</div>`
      return
    }

    const diff = state.diffData
    if (!diff) {
      els.diffSlot.innerHTML = ''
      return
    }

    const parsedFiles = parseUnifiedDiff(diff.patch || '')
    const filesMeta = Array.isArray(diff.files) ? diff.files : []
    const sectors = diff.sectors || {}
    const branch = state.repoInfo?.branch || 'HEAD'
    const ghInstalled = state.setupStatus?.gh ? Boolean(state.setupStatus.gh.ok ?? state.setupStatus.gh.installed ?? state.setupStatus.gh) : true

    const filteredSections = state.selectedDiffFile
      ? parsedFiles.filter((f) => f.path === state.selectedDiffFile)
      : parsedFiles

    const totalAdd = filesMeta.reduce((acc, f) => acc + (f.additions || 0), 0)
    const totalDel = filesMeta.reduce((acc, f) => acc + (f.deletions || 0), 0)

    const fileListHtml =
      `<button class="diff-file-btn ${!state.selectedDiffFile ? 'is-active' : ''}" type="button" data-diff-file="">` +
        `<span class="diff-file-name" style="font-weight:600;color:var(--text);">All files (${filesMeta.length})</span>` +
        `<span class="diff-stats"><span class="stat-add">+${totalAdd}</span><span class="stat-del">-${totalDel}</span></span>` +
      `</button>` +
      filesMeta
        .map((f) => {
          const owner = ownerOfFile(f.path, sectors)
          const active = state.selectedDiffFile === f.path
          return (
            `<button class="diff-file-btn ${active ? 'is-active' : ''}" type="button" data-diff-file="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}${owner ? ` (${owner}'s sector)` : ''}">` +
              `<span style="display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1;">` +
                (owner ? vendorDot(owner) : `<span class="vdot" title="shared"></span>`) +
                `<span class="diff-file-name">${escapeHtml(f.path)}</span>` +
              `</span>` +
              `<span class="diff-stats">` +
                (f.binary ? `<span style="color:var(--text-dim);">bin</span>` : `<span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span>`) +
              `</span>` +
            `</button>`
          )
        })
        .join('')

    const hunksHtml = filteredSections.length
      ? filteredSections
          .map((sec) => {
            const owner = ownerOfFile(sec.path, sectors)
            const lang = langFromPath(sec.path)
            const linesHtml = sec.binary
              ? `<div style="padding:12px;color:var(--text-dim);">Binary file changed</div>`
              : sec.lines
                  .map((l) => {
                    const cls = l.kind === 'add' ? 'is-add' : l.kind === 'del' ? 'is-del' : l.kind === 'hunk' ? 'is-hunk' : ''
                    const rendered = l.kind === 'hunk' ? escapeHtml(l.text) : highlightCode(l.text, lang)
                    return (
                      `<div class="diff-line ${cls}">` +
                        `<span class="diff-ln">${l.oldLn}</span>` +
                        `<span class="diff-ln">${l.newLn}</span>` +
                        `<span class="diff-sign">${escapeHtml(l.sign)}</span>` +
                        `<span>${rendered}</span>` +
                      `</div>`
                    )
                  })
                  .join('')

            return (
              `<div class="diff-file-section">` +
                `<div class="diff-file-banner">` +
                  `<span class="mono">${escapeHtml(sec.path)}</span>` +
                  (owner ? `<span class="member-name">${vendorDot(owner)}${escapeHtml(owner)}</span>` : '') +
                `</div>` +
                linesHtml +
              `</div>`
            )
          })
          .join('')
      : `<div style="padding:24px;text-align:center;color:var(--text-dim);">No file changes in this session.</div>`

    const safePrUrl = state.deliveryMessage?.url ? safeUrl(state.deliveryMessage.url) : null
    const deliveryBanner = state.deliveryMessage
      ? `<div style="padding:10px 16px;border-bottom:1px solid var(--border);background:${state.deliveryMessage.kind === 'error' ? 'var(--red-soft)' : 'var(--green-soft)'};color:${state.deliveryMessage.kind === 'error' ? 'var(--red)' : 'var(--green)'};font-size:13px;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">` +
          `<span>${escapeHtml(state.deliveryMessage.text)}</span>` +
          (safePrUrl
            ? `<a href="${escapeHtml(safePrUrl)}" target="_blank" rel="noopener noreferrer" data-external-url="${escapeHtml(safePrUrl)}" style="font-weight:600;">Open Pull Request ↗</a>`
            : '') +
        `</div>`
      : ''

    const usageStr = formatUsage(diff.usage?.total)

    els.diffSlot.innerHTML =
      `<section class="diff-card" aria-label="Session result and diff">` +
        `<div class="delivery-bar">` +
          `<div style="display:flex;flex-direction:column;gap:4px;min-width:0;">` +
            `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">` +
              `<span style="font-weight:640;font-size:14.5px;">Result · <span class="mono">${escapeHtml(diff.id)}</span></span>` +
              `<span class="pill ${statusPillClass(diff.status)}">${escapeHtml(formatStatusLabel(diff.status))}</span>` +
              (usageStr ? `<span class="pill pill-muted mono">${escapeHtml(usageStr)}</span>` : '') +
            `</div>` +
            (diff.summary ? `<div style="font-size:12.5px;color:var(--text-secondary);">${escapeHtml(diff.summary)}</div>` : '') +
          `</div>` +
          `<div class="delivery-actions">` +
            `<button class="btn btn-sm" type="button" data-copy-text="${escapeHtml(diff.patch || '')}">Copy patch</button>` +
            `<button class="btn btn-success btn-sm" type="button" data-action="export-result" ${state.deliveryBusy ? 'disabled' : ''}>` +
              (state.deliveryBusy === 'export' ? `<span class="spinner"></span> Applying…` : 'Apply to my folder') +
            `</button>` +
            `<button class="btn btn-primary btn-sm" type="button" data-action="merge-result" ${state.deliveryBusy ? 'disabled' : ''}>` +
              (state.deliveryBusy === 'merge' ? `<span class="spinner"></span> Merging…` : `Merge into ${escapeHtml(branch)}`) +
            `</button>` +
            `<button class="btn btn-sm" type="button" data-action="open-pr-modal" ${state.deliveryBusy || !ghInstalled ? 'disabled' : ''} title="${ghInstalled ? 'Push branch and create a GitHub Pull Request via gh' : 'Install GitHub CLI (gh) to create PRs'}">Create PR</button>` +
          `</div>` +
        `</div>` +

        deliveryBanner +

        `<div class="diff-split">` +
          `<div class="diff-files">${fileListHtml}</div>` +
          `<div class="diff-hunks">${hunksHtml}</div>` +
        `</div>` +

        `<div class="diff-followup">` +
          `<input id="diff-followup-input" class="input" style="flex:1;" placeholder="Follow up on session ${escapeHtml(diff.id)}… (starts from this result)" />` +
          `<button class="btn btn-primary btn-sm" type="button" data-action="run-inline-followup" ${isSessionRunning() ? 'disabled' : ''}>Run follow-up</button>` +
        `</div>` +
      `</section>`
  }

  function renderDrawer() {
    els.drawerBackdrop.hidden = !state.drawerOpen
    if (!state.drawerOpen) return
    ensureValidLeader()

    const memberChips = VENDOR_ORDER
      .map((v) => {
        const m = vendorMeta(v)
        const selected = state.vendors.includes(v)
        const installed = state.setupStatus?.vendors ? Boolean(state.setupStatus.vendors[v]?.installed) : true
        return (
          `<button type="button" class="vendor-chip ${selected ? 'is-selected' : ''} ${!installed ? 'is-unavailable' : ''}" ` +
            `style="--vc:${escapeHtml(m.color)}" data-drawer-vendor="${escapeHtml(v)}">` +
            vendorDot(v) + `<span>${escapeHtml(v)}</span>` +
          `</button>`
        )
      })
      .join('')

    const leaderOptions = state.vendors
      .map((v) => `<option value="${escapeHtml(v)}" ${v === state.leader ? 'selected' : ''}>${escapeHtml(v)}</option>`)
      .join('')

    const effortRows = state.vendors
      .map((v) => {
        const cur = state.effort[v] || ''
        return (
          `<div class="effort-row">` +
            `<span style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;">` +
              vendorDot(v) + `${escapeHtml(v)}` +
            `</span>` +
            `<select class="select" style="padding:3px 8px;font-size:12px;" data-effort-vendor="${escapeHtml(v)}">` +
              EFFORTS.map((lvl) => `<option value="${lvl}" ${cur === lvl ? 'selected' : ''}>${lvl || 'default'}</option>`).join('') +
            `</select>` +
          `</div>`
        )
      })
      .join('')

    const ocOptions = state.opencodeModels.length
      ? `<select id="drawer-oc-model" class="select">` +
          `<option value="">Default OpenCode model</option>` +
          state.opencodeModels.map((mod) => `<option value="${escapeHtml(mod)}" ${state.opencodeModel === mod ? 'selected' : ''}>${escapeHtml(mod)}</option>`).join('') +
        `</select>`
      : `<input id="drawer-oc-model" class="input mono" value="${escapeHtml(state.opencodeModel)}" placeholder="e.g. anthropic/claude-sonnet-4-5" />`

    const sessions = state.repoInfo?.sessions || []
    const historyHtml = sessions.length
      ? sessions
          .map((s) => {
            const u = formatUsage(s.usage?.total)
            return (
              `<div class="history-item">` +
                `<div class="history-item-top">` +
                  `<span class="mono" style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(s.id)}</span>` +
                  `<span class="pill ${statusPillClass(s.status)}">${escapeHtml(s.status)}</span>` +
                `</div>` +
                `<div class="history-goal" title="${escapeHtml(s.goal)}">${escapeHtml(s.goal)}</div>` +
                `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:2px;">` +
                  `<span class="mono" style="font-size:11px;color:var(--text-dim);">${escapeHtml(u || `${s.rounds?.length || 0} rounds`)}</span>` +
                  `<div style="display:flex;gap:5px;">` +
                    (s.hasResult
                      ? `<button class="btn btn-xs" type="button" data-history-view="${escapeHtml(s.id)}">View diff</button>` +
                        `<button class="btn btn-xs" type="button" data-history-followup="${escapeHtml(s.id)}">Follow up</button>`
                      : '') +
                  `</div>` +
                `</div>` +
              `</div>`
            )
          })
          .join('')
      : `<div style="font-size:12px;color:var(--text-dim);">No previous sessions in this repository.</div>`

    els.drawerPanel.innerHTML =
      `<div class="drawer-header">` +
        `<strong style="font-size:14.5px;">Advanced Build Settings</strong>` +
        `<button class="btn btn-ghost btn-icon" type="button" data-action="close-drawer" aria-label="Close settings">✕</button>` +
      `</div>` +
      `<div class="drawer-body">` +
        `<div class="field-group">` +
          `<div class="field-label"><span>Council Members</span></div>` +
          `<div style="display:flex;flex-wrap:wrap;gap:6px;">${memberChips}</div>` +
        `</div>` +

        `<div class="field-group">` +
          `<label class="field-label" for="drawer-leader"><span>Council Leader</span><span class="field-hint">Plans &amp; reviews rounds</span></label>` +
          `<select id="drawer-leader" class="select">${leaderOptions}</select>` +
        `</div>` +

        `<div class="field-group">` +
          `<div class="field-label"><span>Per-member Reasoning Effort</span></div>` +
          `<div style="display:flex;flex-direction:column;gap:6px;">${effortRows}</div>` +
        `</div>` +

        `<div class="field-group">` +
          `<label class="field-label" for="drawer-oc-model"><span>OpenCode Model</span><span class="field-hint">${state.opencodeModels.length ? `${state.opencodeModels.length} found` : 'Optional'}</span></label>` +
          ocOptions +
        `</div>` +

        `<div class="field-group">` +
          `<label class="field-label" for="drawer-test-cmd"><span>Integration Test Command</span></label>` +
          `<input id="drawer-test-cmd" class="input mono" value="${escapeHtml(state.testCmd)}" placeholder="e.g. npm test" />` +
        `</div>` +

        `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">` +
          `<div class="field-group">` +
            `<label class="field-label" for="drawer-max-reworks"><span>Max Rework Rounds</span></label>` +
            `<input id="drawer-max-reworks" class="input mono" type="number" min="0" max="10" value="${state.maxReworks}" />` +
          `</div>` +
          `<div class="field-group">` +
            `<label class="field-label" for="drawer-visa-policy"><span>Visa Policy</span></label>` +
            `<select id="drawer-visa-policy" class="select">` +
              `<option value="ask" ${!state.autoApproveVisas ? 'selected' : ''}>Ask me</option>` +
              `<option value="auto" ${state.autoApproveVisas ? 'selected' : ''}>Auto-approve</option>` +
            `</select>` +
          `</div>` +
        `</div>` +

        `<label class="inline-check">` +
          `<input id="drawer-auto-plan" type="checkbox" ${state.autoApprovePlan ? 'checked' : ''} />` +
          `<span>Auto-approve plan (skip plan review gate)</span>` +
        `</label>` +

        `<hr style="border:none;border-top:1px solid var(--border);margin:2px 0;" />` +

        `<div class="field-group">` +
          `<div class="field-label"><span>Session History</span><span class="field-hint">${sessions.length} recent</span></div>` +
          `<div class="history-list">${historyHtml}</div>` +
        `</div>` +

        `<div class="field-group">` +
          `<div class="field-label"><span>Workspace Maintenance</span></div>` +
          `<button class="btn btn-danger btn-sm" type="button" data-action="cleanup-repo" ${!state.repoInfo?.ok || isSessionRunning() ? 'disabled' : ''}>Clean up worktrees &amp; styx/* branches</button>` +
          `<span class="field-hint">Keeps state.db, plan.md, and sectors.yaml in .council/</span>` +
        `</div>` +
      `</div>`
  }

  /* ==========================================================================
   * Repo Picking & Inspection
   * ========================================================================== */

  async function inspectRepo(repoPath) {
    if (!repoPath) return
    const prevRepo = state.repoInfo?.repo || state.repoPath
    state.repoPath = repoPath
    state.inspecting = true
    renderFolderBar()
    try {
      const info = await api.inspectRepo(repoPath)
      state.repoInfo = info
      if (info?.ok) {
        const nextRepo = info.repo || repoPath
        const switchedRepo = Boolean(prevRepo && prevRepo !== nextRepo)
        state.repoPath = nextRepo
        if (switchedRepo) {
          state.fromSessionId = null
          state.testCmd = info.defaultTestCmd || ''
        } else if (!state.testCmd && info.defaultTestCmd) {
          state.testCmd = info.defaultTestCmd
        }
        if (!state.recentRepos.includes(state.repoPath)) {
          state.recentRepos = [state.repoPath, ...state.recentRepos].slice(0, 10)
        }
        if (info.activeSessionId && state.session?.id !== info.activeSessionId) {
          attachSession(info.activeSessionId, state.repoPath)
        }
      }
    } catch (err) {
      state.repoInfo = { ok: false, repo: repoPath, error: err.message }
    } finally {
      state.inspecting = false
      renderFolderBar()
      renderSessionList()
      renderComposerMeta()
      if (state.drawerOpen) renderDrawer()
    }
  }

  function openBrowserFolderModal() {
    const body = document.createElement('div')
    body.style.display = 'flex'
    body.style.flexDirection = 'column'
    body.style.gap = '12px'

    const label = document.createElement('label')
    label.className = 'field-label'
    label.textContent = 'Repository folder path'

    const input = document.createElement('input')
    input.className = 'input mono'
    input.value = state.repoPath || ''
    input.placeholder = '/path/to/your/git/repo'
    input.setAttribute('list', 'styx-dir-datalist')

    const datalist = document.createElement('datalist')
    datalist.id = 'styx-dir-datalist'

    let debounce = null
    const fetchDirs = (prefix) => {
      clearTimeout(debounce)
      debounce = setTimeout(async () => {
        try {
          const res = await api.listDirs(prefix)
          datalist.replaceChildren()
          for (const dir of res?.dirs || []) {
            const opt = document.createElement('option')
            opt.value = dir
            datalist.appendChild(opt)
          }
        } catch {}
      }, 150)
    }
    input.addEventListener('input', () => fetchDirs(input.value))
    fetchDirs(input.value)

    body.append(label, input, datalist)

    if (state.recentRepos.length) {
      const recLabel = document.createElement('div')
      recLabel.className = 'field-label'
      recLabel.textContent = 'Recent repositories'
      body.appendChild(recLabel)

      const list = document.createElement('div')
      list.style.display = 'flex'
      list.style.flexDirection = 'column'
      list.style.gap = '5px'
      for (const r of state.recentRepos) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'btn btn-sm'
        btn.style.justifyContent = 'flex-start'
        btn.style.fontFamily = 'var(--font-mono)'
        btn.style.fontSize = '12px'
        btn.textContent = r
        btn.addEventListener('click', () => {
          close()
          inspectRepo(r)
        })
        list.appendChild(btn)
      }
      body.appendChild(list)
    }

    const footer = document.createElement('div')
    footer.style.display = 'flex'
    footer.style.gap = '8px'
    const cancelBtn = document.createElement('button')
    cancelBtn.className = 'btn'
    cancelBtn.type = 'button'
    cancelBtn.textContent = 'Cancel'
    const openBtn = document.createElement('button')
    openBtn.className = 'btn btn-primary'
    openBtn.type = 'button'
    openBtn.textContent = 'Open Folder'
    footer.append(cancelBtn, openBtn)

    const close = openModal({ title: 'Choose Repository Folder', bodyEl: body, footerEl: footer })
    cancelBtn.addEventListener('click', close)
    const submit = () => {
      const val = input.value.trim()
      if (!val) return
      close()
      inspectRepo(val)
    }
    openBtn.addEventListener('click', submit)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        submit()
      }
    })
    setTimeout(() => input.focus(), 20)
  }

  async function chooseFolder() {
    const picked = await pickFolderDesktop(state.repoPath || undefined)
    if (picked === undefined) {
      openBrowserFolderModal()
    } else if (picked) {
      inspectRepo(picked)
    }
  }

  /* ==========================================================================
   * Session Streaming & Actions
   * ========================================================================== */

  function emitPendingVisas() {
    onPendingVisasChange?.(state.session?.id || null, state.session?.pendingVisas || [])
  }

  function applySessionEvent(type, ev) {
    if (!state.session || !ev || typeof ev !== 'object') return
    const s = state.session

    if (type === 'line') {
      const v = ev.vendor
      if (v && v !== 'styx' && (s.vendors || []).includes(v)) {
        pushHallLine(v, ev.text ?? '', Boolean(ev.dim))
      } else {
        pushFeed('styx', ev.text ?? '')
      }
      scheduleWorkspaceRender()
    } else if (type === 'busy') {
      s.busy = s.busy || {}
      if (ev.busy) s.busy[ev.vendor] = ev.startedAt || Date.now()
      else delete s.busy[ev.vendor]
      scheduleWorkspaceRender()
    } else if (type === 'turn-end') {
      if (ev.vendor) flushHallFence(ev.vendor)
      scheduleWorkspaceRender()
    } else if (type === 'council') {
      pushFeed('council', ev.text ?? '', { from: ev.from, to: ev.to, message: ev.message })
      scheduleWorkspaceRender()
    } else if (type === 'border') {
      pushFeed('border', ev.text ?? '')
      scheduleWorkspaceRender()
    } else if (type === 'visa') {
      pushFeed('border', ev.text ?? `visa #${ev.id} (${ev.vendor}): ${ev.status}`)
      s.pendingVisas = (s.pendingVisas || []).filter((v) => v.id !== ev.id)
      if (ev.status === 'pending') {
        s.pendingVisas.push({
          id: ev.id,
          vendor: ev.vendor,
          paths: ev.paths || [],
          purpose: ev.purpose || '',
          mode: ev.mode || 'write_lock',
          status: 'pending',
        })
      }
      emitPendingVisas()
      scheduleWorkspaceRender()
    } else if (type === 'plan') {
      const planObj = { revision: ev.revision, goal: ev.goal, plan: ev.plan, sectors: ev.sectors, tasks: ev.tasks }
      if (ev.status === 'pending-approval') {
        s.pendingPlan = planObj
        s.status = 'awaiting-plan'
        state.showRevisionBox = false
      } else if (ev.status === 'locked') {
        s.plan = planObj
        s.pendingPlan = null
        state.showRevisionBox = false
      } else if (ev.status === 'rejected') {
        s.pendingPlan = null
        s.status = 'rejected'
      } else {
        s.plan = planObj
      }
      renderPlanApproval()
      scheduleWorkspaceRender()
    } else if (type === 'usage') {
      s.usage = {
        byVendor: ev.totals || s.usage?.byVendor || {},
        total: ev.total || s.usage?.total || null,
      }
      scheduleWorkspaceRender()
    } else if (type === 'status') {
      s.status = ev.status || s.status
      if (typeof ev.round === 'number') s.round = ev.round
      if (s.status !== 'awaiting-plan') s.pendingPlan = null
      syncTickerAndBusy()
      renderComposerMeta()
      renderPlanApproval()
      scheduleWorkspaceRender()
    } else if (type === 'session-end') {
      sse?.close()
      sse = null
      s.status = ev.status || (ev.ok ? 'approved' : 'failed')
      s.busy = {}
      s.pendingPlan = null
      s.pendingVisas = []
      if (ev.usage) s.usage = ev.usage
      if (ev.branch) s.branch = ev.branch
      if (ev.error) pushFeed('border', ev.error)
      for (const v of s.vendors || []) flushHallFence(v)
      emitPendingVisas()
      syncTickerAndBusy()
      renderComposerMeta()
      renderPlanApproval()
      renderWorkspace()
      if (ev.rounds > 0 || ev.branch) {
        loadSessionDiff(s.id, s.repo || state.repoPath)
      }
      if (state.repoPath) inspectRepo(state.repoPath)
    }
  }

  function parseUtcMs(ts) {
    if (!ts) return Date.now()
    if (typeof ts === 'number') return ts
    const s = String(ts).trim()
    const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)
      ? s.replace(' ', 'T') + 'Z'
      : s
    const n = Date.parse(iso)
    return Number.isNaN(n) ? Date.now() : n
  }

  async function attachSession(id, repo) {
    sse?.close()
    sse = null
    state.halls = {}
    state.councilFeed = []
    state.diffData = null
    state.diffError = null
    state.deliveryMessage = null
    state.selectedDiffFile = null

    try {
      const snap = await api.getSession(id, repo || state.repoPath)
      const normalizedPlan = typeof snap.plan === 'string'
        ? { plan: snap.plan, sectors: snap.sectors || {}, tasks: snap.tasks || {} }
        : snap.plan
      const vendors = Array.isArray(snap.vendors) && snap.vendors.length
        ? snap.vendors
        : Object.keys(snap.sectors || normalizedPlan?.sectors || {})
      state.session = {
        ...snap,
        vendors,
        plan: normalizedPlan,
        startedAt: snap.startedAt || parseUtcMs(snap.created),
        pendingVisas: snap.pendingVisas || (snap.visas || []).filter((v) => v.status === 'pending'),
      }
      emitPendingVisas()
      syncTickerAndBusy()
      renderSessionList()
      renderComposerMeta()
      renderPlanApproval()
      renderWorkspace()

      if (isSessionRunning()) {
        connectSessionStream(id)
      } else if (snap.branch || snap.hasResult) {
        loadSessionDiff(id, snap.repo || repo || state.repoPath)
      }
    } catch (err) {
      showToast(`Could not load session ${id}: ${err.message}`, 'error')
    }
  }

  function connectSessionStream(id) {
    sse?.close()
    sse = openEventStream(`/api/sessions/${encodeURIComponent(id)}/events`, {
      events: ['line', 'busy', 'turn-end', 'room', 'council', 'border', 'visa', 'plan', 'usage', 'status', 'session-end'],
      onEvent(type, data) {
        applySessionEvent(type, data)
      },
    })
  }

  async function startSession(goalOverride = null, fromOverride = undefined) {
    const goal = (goalOverride ?? els.goalInput.value).trim()
    if (!goal) {
      showToast('Describe what you want the council to build first', 'warn')
      els.goalInput.focus()
      return
    }
    if (!state.repoInfo?.ok) {
      showToast('Choose a valid git repository folder first', 'warn')
      return
    }
    if (isSessionRunning() || state.startingSession) return

    ensureValidLeader()
    state.startingSession = true
    renderComposerMeta()

    const effortMap = {}
    for (const v of state.vendors) {
      if (state.effort[v]) effortMap[v] = state.effort[v]
    }

    const fromId = fromOverride !== undefined ? fromOverride : state.fromSessionId
    const payload = {
      repo: state.repoInfo.repo || state.repoPath,
      goal,
      leader: state.leader,
      vendors: [...state.vendors],
      ...(state.testCmd.trim() ? { testCmd: state.testCmd.trim() } : {}),
      maxReworks: Number.isInteger(Number(state.maxReworks)) && Number(state.maxReworks) >= 0 ? Number(state.maxReworks) : 3,
      autoApprove: state.autoApproveVisas,
      yes: state.autoApprovePlan,
      includeUncommitted: Boolean(state.repoInfo.dirty && state.includeUncommitted),
      ...(fromId ? { from: fromId } : {}),
      ...(Object.keys(effortMap).length ? { effort: effortMap } : {}),
      ...(state.opencodeModel.trim() ? { opencodeModel: state.opencodeModel.trim() } : {}),
    }

    try {
      const res = await api.createSession(payload)
      if (!goalOverride) {
        els.goalInput.value = ''
        autoResizeGoal()
      }
      state.longPasteBadge = null
      state.fromSessionId = null
      state.halls = {}
      state.councilFeed = []
      state.diffData = null
      state.diffError = null
      state.deliveryMessage = null
      state.selectedDiffFile = null

      state.session = {
        id: res.id,
        repo: res.repo || payload.repo,
        goal,
        leader: payload.leader,
        vendors: payload.vendors,
        status: res.status || 'starting',
        round: 0,
        busy: {},
        plan: null,
        pendingPlan: null,
        pendingVisas: [],
        usage: null,
        startedAt: Date.now(),
      }
      emitPendingVisas()
      syncTickerAndBusy()
      renderComposerMeta()
      renderPlanApproval()
      renderWorkspace()
      renderDiffViewer()
      connectSessionStream(res.id)
      inspectRepo(state.repoPath) // puts the new session in the sidebar
    } catch (err) {
      showToast(`Could not start the session: ${err.message}`, 'error')
    } finally {
      state.startingSession = false
      renderComposerMeta()
    }
  }

  async function loadSessionDiff(id, repo) {
    state.diffLoading = true
    state.diffError = null
    state.deliveryMessage = null
    state.selectedDiffFile = null
    renderDiffViewer()
    try {
      const data = await api.getSessionDiff(id, repo || state.repoPath)
      state.diffData = data
    } catch (err) {
      state.diffError = err.message
      state.diffData = null
    } finally {
      state.diffLoading = false
      renderDiffViewer()
    }
  }

  async function decidePlan(decision, note = '') {
    if (!state.session?.id || state.planActionBusy) return
    state.planActionBusy = true
    renderPlanApproval()
    try {
      await api.decidePlan(state.session.id, decision, note)
      if (decision === 'accept') {
        state.session.pendingPlan = null
        showToast('Plan approved — council starting execution', 'success')
      } else if (decision === 'edit') {
        state.session.pendingPlan = null
        state.showRevisionBox = false
        showToast('Revision request sent to Council Leader', 'info')
      } else if (decision === 'reject') {
        state.session.pendingPlan = null
        showToast('Plan rejected', 'info')
      }
    } catch (err) {
      showToast(`Plan action failed: ${err.message}`, 'error')
    } finally {
      state.planActionBusy = false
      renderPlanApproval()
    }
  }

  async function handleExport() {
    if (!state.diffData?.id || state.deliveryBusy) return
    state.deliveryBusy = 'export'
    state.deliveryMessage = null
    renderDiffViewer()
    try {
      const res = await api.exportSession(state.diffData.id, state.repoInfo?.repo || state.repoPath)
      if (res?.ok === false) {
        state.deliveryMessage = { kind: 'error', text: res.error || 'Export failed' }
      } else if (res?.alreadyIn) {
        state.deliveryMessage = { kind: 'success', text: 'These changes are already applied in your folder.' }
      } else if (res?.changedNothing) {
        state.deliveryMessage = { kind: 'success', text: 'Session changed no files.' }
      } else {
        state.deliveryMessage = { kind: 'success', text: 'Applied session changes to your working folder (uncommitted).' }
        inspectRepo(state.repoPath)
      }
    } catch (err) {
      state.deliveryMessage = { kind: 'error', text: err.message }
    } finally {
      state.deliveryBusy = null
      renderDiffViewer()
    }
  }

  async function handleMerge() {
    if (!state.diffData?.id || state.deliveryBusy) return
    state.deliveryBusy = 'merge'
    state.deliveryMessage = null
    renderDiffViewer()
    try {
      const res = await api.mergeSession(state.diffData.id, state.repoInfo?.repo || state.repoPath)
      if (res?.ok === false) {
        const tip = res.suggestExport ? ' Tip: try "Apply to my folder" instead if you have uncommitted files.' : ''
        state.deliveryMessage = { kind: 'error', text: `${res.error || 'Merge failed'}${tip}` }
      } else {
        state.deliveryMessage = { kind: 'success', text: `Merged ${res.branch || 'integration branch'} into ${res.into || state.repoInfo?.branch || 'your branch'}.` }
        inspectRepo(state.repoPath)
      }
    } catch (err) {
      state.deliveryMessage = { kind: 'error', text: err.message }
    } finally {
      state.deliveryBusy = null
      renderDiffViewer()
    }
  }

  function openCreatePrModal() {
    const diff = state.diffData
    if (!diff?.id) return

    const body = document.createElement('div')
    body.style.display = 'flex'
    body.style.flexDirection = 'column'
    body.style.gap = '12px'

    const mkField = (labelText, el) => {
      const wrap = document.createElement('div')
      wrap.className = 'field-group'
      const lbl = document.createElement('label')
      lbl.className = 'field-label'
      lbl.textContent = labelText
      wrap.append(lbl, el)
      return wrap
    }

    const titleInput = document.createElement('input')
    titleInput.className = 'input'
    titleInput.value = String(diff.goal || '').slice(0, 120)

    const baseInput = document.createElement('input')
    baseInput.className = 'input mono'
    baseInput.value = state.repoInfo?.branch || ''
    baseInput.placeholder = 'Default repository base branch'

    const bodyInput = document.createElement('textarea')
    bodyInput.className = 'textarea'
    bodyInput.rows = 5
    bodyInput.value = [
      diff.summary ? `## Review Summary\n\n${diff.summary}` : '',
      diff.plan ? `## Plan\n\n${diff.plan}` : '',
    ].filter(Boolean).join('\n\n')

    const draftLabel = document.createElement('label')
    draftLabel.className = 'inline-check'
    const draftCheck = document.createElement('input')
    draftCheck.type = 'checkbox'
    const draftSpan = document.createElement('span')
    draftSpan.textContent = 'Create as draft Pull Request'
    draftLabel.append(draftCheck, draftSpan)

    body.append(
      mkField('Title', titleInput),
      mkField('Base branch (optional)', baseInput),
      mkField('Description', bodyInput),
      draftLabel,
    )

    const footer = document.createElement('div')
    footer.style.display = 'flex'
    footer.style.gap = '8px'
    const cancelBtn = document.createElement('button')
    cancelBtn.className = 'btn'
    cancelBtn.type = 'button'
    cancelBtn.textContent = 'Cancel'
    const submitBtn = document.createElement('button')
    submitBtn.className = 'btn btn-primary'
    submitBtn.type = 'button'
    submitBtn.textContent = 'Push & Create PR'
    footer.append(cancelBtn, submitBtn)

    const close = openModal({ title: 'Create GitHub Pull Request', bodyEl: body, footerEl: footer })
    cancelBtn.addEventListener('click', close)

    submitBtn.addEventListener('click', async () => {
      submitBtn.disabled = true
      submitBtn.textContent = 'Creating PR…'
      try {
        const res = await api.createPr(diff.id, {
          repo: state.repoInfo?.repo || state.repoPath,
          title: titleInput.value.trim() || undefined,
          body: bodyInput.value.trim() || undefined,
          base: baseInput.value.trim() || undefined,
          draft: draftCheck.checked,
        })
        close()
        if (res?.ok === false) {
          state.deliveryMessage = { kind: 'error', text: res.error || 'PR creation failed' }
        } else {
          state.deliveryMessage = { kind: 'success', text: `Pull Request created on ${res.branch || 'branch'}.`, url: res.url }
          showToast('Pull Request created!', 'success')
          if (res.url) openExternalUrl(res.url)
        }
        renderDiffViewer()
      } catch (err) {
        submitBtn.disabled = false
        submitBtn.textContent = 'Push & Create PR'
        showToast(`Could not create PR: ${err.message}`, 'error')
      }
    })
  }

  async function handleCleanup() {
    if (!state.repoInfo?.ok) return
    try {
      const res = await api.cleanupRepo(state.repoInfo.repo || state.repoPath)
      const wtCount = res?.removedWorktrees?.length || 0
      const brCount = res?.deletedBranches?.length || 0
      showToast(`Cleaned up ${wtCount} worktree(s) and ${brCount} styx/* branch(es)`, 'success')
      await inspectRepo(state.repoPath)
    } catch (err) {
      showToast(`Cleanup failed: ${err.message}`, 'error')
    }
  }

  async function loadOpenCodeModelsOnce() {
    if (state.opencodeModelsLoaded) return
    state.opencodeModelsLoaded = true
    try {
      const res = await api.openCodeModels()
      if (Array.isArray(res?.models)) {
        state.opencodeModels = res.models
        if (state.drawerOpen) renderDrawer()
      }
    } catch {}
  }

  function autoResizeGoal() {
    els.goalInput.style.height = 'auto'
    els.goalInput.style.height = `${Math.min(280, Math.max(76, els.goalInput.scrollHeight))}px`
  }

  /* ==========================================================================
   * Event Delegation
   * ========================================================================== */

  els.folderBar.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="choose-folder"]')) chooseFolder()
  })

  els.folderBar.addEventListener('change', (e) => {
    if (e.target.id === 'build-include-uncommitted') {
      state.includeUncommitted = e.target.checked
    }
  })

  els.goalInput.addEventListener('input', autoResizeGoal)
  els.goalInput.addEventListener('paste', (e) => {
    const pasted = e.clipboardData?.getData('text') || ''
    const lines = pasted.split('\n').length
    if (pasted.length > 400 || lines > 8) {
      state.longPasteBadge = { lines, bytes: new Blob([pasted]).size }
      renderComposerMeta()
    }
  })
  els.goalInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      startSession()
    }
  })

  els.conveneBtn.addEventListener('click', () => startSession())
  els.newBtn.addEventListener('click', newSession)
  els.sessionList.addEventListener('click', (e) => {
    const item = e.target.closest('[data-open-session]')
    if (item && item.dataset.openSession !== state.session?.id) attachSession(item.dataset.openSession, state.repoPath)
  })
  els.advancedBtn.addEventListener('click', () => {
    state.drawerOpen = !state.drawerOpen
    if (state.drawerOpen) loadOpenCodeModelsOnce()
    renderDrawer()
  })

  els.followupSlot.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="clear-followup"]')) {
      state.fromSessionId = null
      renderComposerMeta()
    }
  })

  els.pasteSlot.addEventListener('click', (e) => {
    if (e.target.closest('[data-action="dismiss-paste-badge"]')) {
      state.longPasteBadge = null
      renderComposerMeta()
    }
  })

  els.planSlot.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    if (action === 'plan-accept') decidePlan('accept')
    else if (action === 'plan-reject') decidePlan('reject')
    else if (action === 'plan-edit') {
      state.showRevisionBox = true
      renderPlanApproval()
      els.planSlot.querySelector('#plan-revision-note')?.focus()
    } else if (action === 'cancel-revision') {
      state.showRevisionBox = false
      renderPlanApproval()
    } else if (action === 'submit-revision') {
      const note = els.planSlot.querySelector('#plan-revision-note')?.value?.trim() || ''
      if (!note) {
        showToast('Enter what the Leader should revise', 'warn')
        return
      }
      decidePlan('edit', note)
    }
  })

  els.workspaceSlot.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    if (action === 'toggle-feed') {
      state.councilFeedOpen = !state.councilFeedOpen
      renderWorkspace()
    } else if (action === 'toggle-session-cost') {
      state.showCostBreakdown = !state.showCostBreakdown
      renderWorkspace()
    } else if (action === 'stop-session' && state.session?.id) {
      try {
        await api.stopSession(state.session.id)
        showToast('Stopping council session…', 'info')
      } catch (err) {
        showToast(`Could not stop session: ${err.message}`, 'error')
      }
    }
  })

  els.diffSlot.addEventListener('click', (e) => {
    const fileBtn = e.target.closest('[data-diff-file]')
    if (fileBtn) {
      state.selectedDiffFile = fileBtn.dataset.diffFile || null
      renderDiffViewer()
      return
    }
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    if (action === 'export-result') handleExport()
    else if (action === 'merge-result') handleMerge()
    else if (action === 'open-pr-modal') openCreatePrModal()
    else if (action === 'run-inline-followup') {
      const input = els.diffSlot.querySelector('#diff-followup-input')
      const text = input?.value?.trim()
      if (!text) {
        showToast('Enter follow-up instructions first', 'warn')
        input?.focus()
        return
      }
      startSession(text, state.diffData?.id || null)
    }
  })

  els.diffSlot.addEventListener('keydown', (e) => {
    if (e.target.id === 'diff-followup-input' && e.key === 'Enter') {
      e.preventDefault()
      const text = e.target.value.trim()
      if (text) startSession(text, state.diffData?.id || null)
    }
  })

  els.drawerBackdrop.addEventListener('click', (e) => {
    if (e.target === els.drawerBackdrop || e.target.closest('[data-action="close-drawer"]')) {
      state.drawerOpen = false
      renderDrawer()
      return
    }
    const vendorBtn = e.target.closest('[data-drawer-vendor]')
    if (vendorBtn) {
      const v = vendorBtn.dataset.drawerVendor
      if (state.vendors.includes(v)) {
        if (state.vendors.length === 1) {
          showToast('At least one member must be selected', 'warn')
          return
        }
        state.vendors = state.vendors.filter((x) => x !== v)
      } else {
        state.vendors = [...state.vendors, v]
      }
      ensureValidLeader()
      renderDrawer()
      renderComposerMeta()
      return
    }
    const viewBtn = e.target.closest('[data-history-view]')
    if (viewBtn) {
      state.drawerOpen = false
      renderDrawer()
      loadSessionDiff(viewBtn.dataset.historyView, state.repoPath)
      return
    }
    const folBtn = e.target.closest('[data-history-followup]')
    if (folBtn) {
      state.fromSessionId = folBtn.dataset.historyFollowup
      state.drawerOpen = false
      renderDrawer()
      renderComposerMeta()
      els.goalInput.focus()
      return
    }
    if (e.target.closest('[data-action="cleanup-repo"]')) {
      handleCleanup()
    }
  })

  els.drawerPanel.addEventListener('change', (e) => {
    const t = e.target
    if (t.id === 'drawer-leader') {
      state.leader = t.value
      renderComposerMeta()
    } else if (t.dataset.effortVendor) {
      state.effort[t.dataset.effortVendor] = t.value
    } else if (t.id === 'drawer-oc-model') {
      state.opencodeModel = t.value
    } else if (t.id === 'drawer-test-cmd') {
      state.testCmd = t.value
      renderComposerMeta()
    } else if (t.id === 'drawer-max-reworks') {
      state.maxReworks = Math.max(0, Math.min(10, Number(t.value) || 0))
    } else if (t.id === 'drawer-visa-policy') {
      state.autoApproveVisas = t.value === 'auto'
    } else if (t.id === 'drawer-auto-plan') {
      state.autoApprovePlan = t.checked
      renderComposerMeta()
    }
  })

  els.drawerPanel.addEventListener('input', (e) => {
    if (e.target.id === 'drawer-test-cmd') {
      state.testCmd = e.target.value
      renderComposerMeta()
    } else if (e.target.id === 'drawer-oc-model') {
      state.opencodeModel = e.target.value
    }
  })

  async function init(defaultRepo = null) {
    renderFolderBar()
    renderComposerMeta()
    try {
      const repos = await api.repos()
      state.recentRepos = Array.isArray(repos?.recentRepos) ? repos.recentRepos : []
      const initial = defaultRepo || repos?.defaultRepo || state.recentRepos[0] || ''
      if (initial) await inspectRepo(initial)
    } catch {
      if (defaultRepo) await inspectRepo(defaultRepo)
    }
  }

  return {
    init,
    setSetupStatus(status) {
      const norm = status ? { ...status, vendors: normalizeVendorsMap(status.vendors) } : null
      state.setupStatus = norm
      // On initial load before user customizes, prefer installed vendors
      if (!state.session && norm?.vendors) {
        const installed = VENDOR_ORDER.filter((v) => norm.vendors[v]?.installed)
        if (installed.length && !state.vendors.some((v) => installed.includes(v))) {
          state.vendors = installed
          ensureValidLeader()
        }
      }
      renderComposerMeta()
      if (state.diffData) renderDiffViewer()
      if (state.drawerOpen) renderDrawer()
    },
    async decideVisaFromGlobal(status, visaId) {
      if (!state.session?.id) return
      try {
        await api.decideVisa(state.session.id, status, visaId)
        state.session.pendingVisas = (state.session.pendingVisas || []).filter((v) => (visaId != null ? v.id !== visaId : false))
        emitPendingVisas()
        showToast(`Visa ${status}`, status === 'approved' ? 'success' : 'info')
      } catch (err) {
        showToast(`Visa decision failed: ${err.message}`, 'error')
      }
    },
    destroy() {
      sse?.close()
      if (ticker) clearInterval(ticker)
    },
  }
}
