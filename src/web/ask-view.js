// #38 Ask the Council Chat Section
import {
  VENDOR_ORDER,
  vendorMeta,
  normalizeVendorsMap,
  api,
  openEventStream,
  showToast,
} from './api.js'
import {
  escapeHtml,
  renderMarkdown,
  safeUrl,
  formatUsage,
  formatTokens,
  formatCost,
  formatElapsed,
  formatTimeAgo,
  domainOf,
} from './markdown.js'

const SAMPLE_PROMPTS = [
  'Compare SQLite WAL vs Postgres for a local-first desktop app with 100k rows.',
  'What are the real tradeoffs between JWT cookies and opaque session tokens?',
  'Design a resilient retry + circuit breaker policy for flaky webhook delivery.',
  'Review this architecture decision: monorepo vs polyrepo for 3 TypeScript services.',
]

function normalizeMap(raw) {
  const out = {}
  if (!raw) return out
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || !item.vendor) continue
      const isErr = item.status === 'error' || item.ok === false || Boolean(item.error)
      out[item.vendor] = {
        vendor: item.vendor,
        text: item.text ?? item.content ?? item.answer ?? '',
        ok: !isErr,
        error: item.error || (item.status === 'error' ? 'failed' : null),
        durationMs: item.durationMs ?? null,
        usage: item.usage || null,
        streaming: Boolean(item.streaming),
      }
    }
    return out
  }
  if (typeof raw === 'object') {
    for (const [vendor, val] of Object.entries(raw)) {
      if (typeof val === 'string') {
        out[vendor] = { vendor, text: val, ok: true, error: null, durationMs: null, usage: null, streaming: false }
      } else if (val && typeof val === 'object') {
        const isErr = val.status === 'error' || val.ok === false || Boolean(val.error)
        out[vendor] = {
          vendor,
          text: val.text ?? val.content ?? val.answer ?? '',
          ok: !isErr,
          error: val.error || (val.status === 'error' ? 'failed' : null),
          durationMs: val.durationMs ?? null,
          usage: val.usage || null,
          streaming: Boolean(val.streaming),
        }
      }
    }
  }
  return out
}

function normalizeSources(turn) {
  const map = new Map()
  const add = (src, fallbackVendor = null) => {
    if (!src) return
    const url = safeUrl(typeof src === 'string' ? src : src.url)
    if (!url) return
    const existing = map.get(url) || { url, title: '', vendors: new Set() }
    if (typeof src === 'object' && src.title && !existing.title) existing.title = String(src.title)
    if (typeof src === 'object' && Array.isArray(src.citedBy)) {
      for (const v of src.citedBy) if (v) existing.vendors.add(v)
    }
    if (typeof src === 'object' && Array.isArray(src.vendors)) {
      for (const v of src.vendors) if (v) existing.vendors.add(v)
    }
    if (typeof src === 'object' && src.vendor) existing.vendors.add(src.vendor)
    if (fallbackVendor) existing.vendors.add(fallbackVendor)
    map.set(url, existing)
  }

  for (const s of turn.sources || []) add(s)
  for (const s of turn.synthesis?.sources || []) add(s, turn.leader)
  return [...map.values()].map((s) => ({
    url: s.url,
    title: s.title || domainOf(s.url) || s.url,
    domain: domainOf(s.url),
    vendors: [...s.vendors],
  }))
}

function normalizeTurn(raw) {
  const answers = normalizeMap(raw.answers)
  const critiques = normalizeMap(raw.critiques)
  const syn = raw.synthesis && typeof raw.synthesis === 'object' ? raw.synthesis : null
  const vendors = Array.isArray(raw.vendors) ? raw.vendors : Object.keys(answers)
  const status = raw.status || (syn ? 'done' : 'running')
  return {
    id: raw.id || raw.turnId || `turn-${Date.now()}`,
    threadId: raw.threadId || raw.thread_id || null,
    question: raw.question || '',
    vendors,
    leader: raw.leader || vendors[0] || 'claude',
    quick: Boolean(raw.quick),
    skipCritique: Boolean(raw.skipCritique ?? raw.skip_critique),
    status,
    stage: raw.stage || (status === 'done' ? 'done' : 'answers'),
    answers,
    critiques,
    synthesis: syn
      ? {
          answer: syn.answer ?? syn.text ?? '',
          agreement: typeof syn.agreement === 'number' ? Math.max(0, Math.min(100, Math.round(syn.agreement))) : null,
          agreementSummary: syn.agreement_summary ?? syn.agreementSummary ?? '',
          dissent: Array.isArray(syn.dissent) ? syn.dissent : [],
          sources: Array.isArray(syn.sources) ? syn.sources : [],
        }
      : null,
    sources: Array.isArray(raw.sources) ? raw.sources : [],
    usage: raw.usage || null,
    error: raw.error || null,
    startedAt: raw.startedAt || (raw.created ? Date.parse(raw.created) : Date.now()),
    created: raw.created || null,
  }
}

function agreementColor(pct) {
  if (pct == null) return 'var(--accent)'
  if (pct >= 75) return 'var(--green)'
  if (pct >= 45) return 'var(--yellow)'
  return 'var(--red)'
}

export function createAskView(root, { onBusyChange } = {}) {
  const state = {
    meta: { vendors: [...VENDOR_ORDER], defaultLeader: 'claude', defaultVendors: ['agy', 'claude', 'codex'] },
    setupStatus: null,
    threads: [],
    activeThreadId: null,
    turns: [],
    activeTurnId: null,
    selectedVendors: ['agy', 'claude', 'codex'],
    leader: 'claude',
    quick: false,
    skipCritique: false,
    submitting: false,
    // Per-turn UI expansion state
    expandedAnswers: new Map(), // turnId -> boolean
    expandedCritiques: new Map(), // turnId -> boolean
    expandedCost: new Set(), // turnId
  }

  let sse = null
  let rafScheduled = false
  let ticker = null

  // Build persistent shell once so composer never loses focus while streaming.
  root.innerHTML =
    `<div class="ask-layout">` +
      `<aside class="ask-sidebar" aria-label="Question threads">` +
        `<div class="ask-sidebar-top">` +
          `<button id="ask-new-btn" class="btn btn-primary btn-sm ask-new-btn" type="button">+ New question</button>` +
        `</div>` +
        `<div id="ask-thread-list" class="ask-thread-list"></div>` +
      `</aside>` +
      `<div class="ask-main">` +
        `<div id="ask-scroll" class="ask-scroll">` +
          `<div id="ask-scroll-inner" class="ask-scroll-inner"></div>` +
        `</div>` +
        `<div class="ask-composer">` +
          `<div class="ask-composer-inner">` +
            `<div class="ask-controls-row">` +
              `<div id="ask-members-row" class="ask-members-row"></div>` +
              `<div class="ask-options-row">` +
                `<button id="ask-quick-btn" class="toggle-pill" type="button" title="Ask 2 fast members without critique round">⚡ Quick (2)</button>` +
                `<label class="toggle-pill" id="ask-skip-critique-label" title="Skip the peer critique round">` +
                  `<input id="ask-skip-critique" type="checkbox" />` +
                  `<span>Skip critique</span>` +
                `</label>` +
                `<label style="display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--text-muted);">` +
                  `<span>Leader</span>` +
                  `<select id="ask-leader-select" class="select" style="padding:3px 8px;font-size:12px;"></select>` +
                `</label>` +
              `</div>` +
            `</div>` +
            `<div class="ask-input-box">` +
              `<textarea id="ask-input" class="ask-textarea" rows="1" placeholder="Ask the council a question… (Cmd/Ctrl+Enter to send)"></textarea>` +
              `<button id="ask-submit-btn" class="btn btn-primary btn-sm" type="button">Ask</button>` +
            `</div>` +
          `</div>` +
        `</div>` +
      `</div>` +
    `</div>`

  const els = {
    newBtn: root.querySelector('#ask-new-btn'),
    threadList: root.querySelector('#ask-thread-list'),
    scroll: root.querySelector('#ask-scroll'),
    scrollInner: root.querySelector('#ask-scroll-inner'),
    membersRow: root.querySelector('#ask-members-row'),
    quickBtn: root.querySelector('#ask-quick-btn'),
    skipCritique: root.querySelector('#ask-skip-critique'),
    skipCritiqueLabel: root.querySelector('#ask-skip-critique-label'),
    leaderSelect: root.querySelector('#ask-leader-select'),
    input: root.querySelector('#ask-input'),
    submitBtn: root.querySelector('#ask-submit-btn'),
  }

  function scheduleRenderTurns(autoScroll = false) {
    if (rafScheduled) return
    rafScheduled = true
    requestAnimationFrame(() => {
      rafScheduled = false
      const nearBottom = els.scroll.scrollHeight - els.scroll.scrollTop - els.scroll.clientHeight < 110
      renderTurns()
      if (autoScroll || nearBottom) {
        els.scroll.scrollTop = els.scroll.scrollHeight
      }
    })
  }

  function setBusy(running) {
    onBusyChange?.(Boolean(running))
    if (running && !ticker) {
      ticker = setInterval(() => {
        if (state.activeTurnId) scheduleRenderTurns(false)
      }, 1000)
    } else if (!running && ticker) {
      clearInterval(ticker)
      ticker = null
    }
    renderComposerControls()
  }

  function availableVendorList() {
    const installed = state.setupStatus?.vendors
      ? VENDOR_ORDER.filter((v) => state.setupStatus.vendors[v]?.installed)
      : []
    const ready = installed.filter((v) => state.setupStatus?.precheck?.[v]?.state === 'ready')
    if (ready.length) return ready
    if (installed.length) return installed
    return state.meta.defaultVendors?.length ? state.meta.defaultVendors : ['agy', 'claude', 'codex']
  }

  function ensureValidLeader() {
    if (!state.selectedVendors.length) {
      const avail = availableVendorList()
      state.selectedVendors = avail.slice(0, 1)
    }
    if (!state.selectedVendors.includes(state.leader)) {
      state.leader = state.selectedVendors[0]
    }
  }

  function renderComposerControls() {
    ensureValidLeader()
    const rawList = state.meta.vendors?.length ? state.meta.vendors : VENDOR_ORDER
    const vendorIds = rawList.map((v) => (typeof v === 'string' ? v : v.id)).filter(Boolean)
    const metaVendorsMap = normalizeVendorsMap(state.meta.vendors)
    const setupVendorsMap = state.setupStatus?.vendors ? normalizeVendorsMap(state.setupStatus.vendors) : null

    els.membersRow.innerHTML = vendorIds
      .map((v) => {
        const m = vendorMeta(v)
        const selected = state.selectedVendors.includes(v)
        const installed = setupVendorsMap
          ? Boolean(setupVendorsMap[v]?.installed)
          : (metaVendorsMap[v]?.installed !== undefined ? Boolean(metaVendorsMap[v].installed) : true)
        const pcState = state.setupStatus?.precheck?.[v]?.state
        const unavailable = !installed || pcState === 'unavailable' || pcState === 'failed'
        return (
          `<button type="button" class="vendor-chip ${selected ? 'is-selected' : ''} ${unavailable ? 'is-unavailable' : ''}" ` +
            `style="--vc:${escapeHtml(m.color)}" data-toggle-vendor="${escapeHtml(v)}" ` +
            `title="${escapeHtml(m.name)}${!installed ? ' (not installed)' : unavailable ? ' (unavailable)' : ''}">` +
            `<span class="vendor-glyph">${escapeHtml(m.glyph)}</span>` +
            `<span>${escapeHtml(v)}</span>` +
          `</button>`
        )
      })
      .join('')

    els.quickBtn.classList.toggle('is-active', state.quick)
    els.skipCritique.checked = state.skipCritique
    els.skipCritiqueLabel.classList.toggle('is-active', state.skipCritique)

    els.leaderSelect.innerHTML = state.selectedVendors
      .map((v) => `<option value="${escapeHtml(v)}" ${v === state.leader ? 'selected' : ''}>${escapeHtml(vendorMeta(v).glyph)} ${escapeHtml(v)}</option>`)
      .join('')

    if (state.activeTurnId) {
      els.submitBtn.textContent = 'Stop'
      els.submitBtn.className = 'btn btn-danger btn-sm'
      els.submitBtn.disabled = false
    } else {
      els.submitBtn.textContent = state.submitting ? 'Sending…' : 'Ask'
      els.submitBtn.className = 'btn btn-primary btn-sm'
      els.submitBtn.disabled = state.submitting
    }
  }

  function renderSidebar() {
    if (!state.threads.length) {
      els.threadList.innerHTML = `<div style="padding:18px 10px;text-align:center;color:var(--text-dim);font-size:12.5px;">No conversations yet</div>`
      return
    }

    els.threadList.innerHTML = state.threads
      .map((t) => {
        const active = t.id === state.activeThreadId
        const vendors = Array.isArray(t.vendors) ? t.vendors : []
        const costStr = typeof t.costUsd === 'number'
          ? formatCost(t.costUsd, Boolean(t.partialCost))
          : formatUsage(t.usage?.total || t.usage) || (t.turnCount ? `${t.turnCount}q` : '')
        const when = formatTimeAgo(t.updated || t.created)
        return (
          `<div class="ask-thread-item ${active ? 'is-active' : ''}" data-thread-id="${escapeHtml(t.id)}" role="button" tabindex="0">` +
            `<div class="ask-thread-row">` +
              `<span class="ask-thread-title" title="${escapeHtml(t.title)}">${escapeHtml(t.title || 'Untitled question')}</span>` +
              `<button class="ask-thread-delete" type="button" data-delete-thread="${escapeHtml(t.id)}" title="Delete thread" aria-label="Delete thread">✕</button>` +
            `</div>` +
            `<div class="ask-thread-meta">` +
              `<span class="ask-thread-dots">` +
                vendors.map((v) => `<span style="color:${escapeHtml(vendorMeta(v).color)};font-size:10px;" title="${escapeHtml(v)}">${escapeHtml(vendorMeta(v).glyph)}</span>`).join('') +
              `</span>` +
              `<span>${escapeHtml([costStr, when].filter(Boolean).join(' · '))}</span>` +
            `</div>` +
          `</div>`
        )
      })
      .join('')
  }

  function renderStepper(turn) {
    const st = String(turn.stage || 'answers').toLowerCase()
    const isRunning = turn.status === 'running' || turn.status === 'pending'
    if (!isRunning) return ''

    const step1 = st === 'answers' || st === 'blind' ? 'is-active' : 'is-done'
    const step2 = turn.skipCritique
      ? 'is-skipped'
      : (st === 'critique' ? 'is-active' : (st === 'synthesize' || st === 'synthesis' || st === 'done' ? 'is-done' : ''))
    const step3 = st === 'synthesize' || st === 'synthesis' ? 'is-active' : (st === 'done' ? 'is-done' : '')
    const elapsed = formatElapsed(Date.now() - (turn.startedAt || Date.now()))

    const icon = (cls) => cls === 'is-active' ? `<span class="spinner"></span>` : cls === 'is-done' ? '✓' : '○'

    return (
      `<div class="stage-stepper">` +
        `<span class="stage-step ${step1}">${icon(step1)} 1. Blind answers</span>` +
        `<span class="stage-sep">→</span>` +
        `<span class="stage-step ${step2}">${turn.skipCritique ? '–' : icon(step2)} 2. Critique${turn.skipCritique ? ' (skipped)' : ''}</span>` +
        `<span class="stage-sep">→</span>` +
        `<span class="stage-step ${step3}">${icon(step3)} 3. Synthesis</span>` +
        `<span style="margin-left:auto;font-family:var(--font-mono);font-size:11.5px;color:var(--text-dim);">${escapeHtml(elapsed)}</span>` +
      `</div>`
    )
  }

  function renderCostBreakdown(turn) {
    const usage = turn.usage
    const byVendor = usage?.byVendor || {}
    const entries = Object.entries(byVendor)
    if (!entries.length) return ''
    return (
      `<div class="cost-breakdown">` +
        entries
          .map(([v, u]) => {
            const m = vendorMeta(v)
            const tok = (u.inputTokens || 0) + (u.outputTokens || 0)
            const cost = typeof u.costUsd === 'number' ? formatCost(u.costUsd, !!u.partialCost) : '—'
            return (
              `<div class="cost-member-row">` +
                `<span style="display:inline-flex;align-items:center;gap:6px;">` +
                  `<span style="color:${escapeHtml(m.color)};">${escapeHtml(m.glyph)}</span>` +
                  `<strong>${escapeHtml(v)}</strong>` +
                `</span>` +
                `<span class="mono" style="color:var(--text-muted);font-size:11.5px;">${escapeHtml(cost)} · ${escapeHtml(formatTokens(tok))} tok</span>` +
              `</div>`
            )
          })
          .join('') +
      `</div>`
    )
  }

  function renderConsensus(turn) {
    const syn = turn.synthesis
    const isStopped = turn.status === 'stopped' || turn.status === 'aborted'
    const isFailed = turn.status === 'error'
    if (!syn && !turn.error && !isStopped && !isFailed) return ''

    if (!syn && (turn.error || isStopped || isFailed)) {
      const detail = turn.error || (isStopped ? 'Stopped by user.' : 'The council could not answer this question.')
      return (
        `<div class="consensus-card" style="border-color:rgba(248,113,113,0.45);">` +
          `<div class="consensus-header">` +
            `<span class="consensus-label" style="color:var(--red);">✕ Council run ${escapeHtml(isStopped ? 'stopped' : 'failed')}</span>` +
          `</div>` +
          `<div class="consensus-body" style="color:var(--red);font-size:13px;">${escapeHtml(detail)}</div>` +
        `</div>`
      )
    }

    const leaderMeta = vendorMeta(turn.leader)
    const usageTotal = turn.usage?.total || turn.usage
    const usageStr = formatUsage(usageTotal)
    const showCost = state.expandedCost.has(turn.id)
    const agr = syn.agreement
    const agrColor = agreementColor(agr)

    const dissentItems = (syn.dissent || [])
      .map((d) => {
        if (typeof d === 'string') {
          return `<div class="dissent-item"><span>•</span><span>${escapeHtml(d)}</span></div>`
        }
        const vm = vendorMeta(d.vendor)
        return (
          `<div class="dissent-item">` +
            `<span class="vendor-badge" style="--vc:${escapeHtml(vm.color)}">${escapeHtml(vm.glyph)} ${escapeHtml(d.vendor || 'member')}</span>` +
            `<span>${escapeHtml(d.point || d.text || d.reason || '')}</span>` +
          `</div>`
        )
      })
      .join('')

    return (
      `<article class="consensus-card">` +
        `<div class="consensus-header">` +
          `<div class="consensus-title-row">` +
            `<span class="consensus-label"><span style="color:var(--accent);">◈</span> Council Consensus</span>` +
            `<span class="vendor-badge" style="--vc:${escapeHtml(leaderMeta.color)}" title="Synthesized by Council Leader">${escapeHtml(leaderMeta.glyph)} ${escapeHtml(turn.leader)} leader</span>` +
          `</div>` +
          `<div style="display:flex;align-items:center;gap:8px;">` +
            (usageStr
              ? `<button class="cost-pill-btn" type="button" data-toggle-cost="${escapeHtml(turn.id)}" title="Click for per-member token & cost breakdown">` +
                  `<span>${escapeHtml(usageStr)}</span>` +
                  `<span style="font-size:10px;opacity:0.7;">${showCost ? '▴' : '▾'}</span>` +
                `</button>`
              : '') +
            `<button class="btn btn-ghost btn-xs" type="button" data-copy-text="${escapeHtml(syn.answer || '')}">Copy</button>` +
          `</div>` +
        `</div>` +

        (showCost ? renderCostBreakdown(turn) : '') +

        (agr != null || syn.agreementSummary
          ? `<div class="agreement-wrap">` +
              `<div class="agreement-top">` +
                `<span style="color:var(--text-secondary);font-weight:550;">Agreement Meter</span>` +
                (agr != null ? `<span class="agreement-pct" style="color:${agrColor};">${agr}%</span>` : '') +
              `</div>` +
              (agr != null
                ? `<div class="agreement-bar"><div class="agreement-fill" style="width:${agr}%;background:${agrColor};"></div></div>`
                : '') +
              (syn.agreementSummary ? `<div class="agreement-summary">${escapeHtml(syn.agreementSummary)}</div>` : '') +
            `</div>`
          : '') +

        `<div class="consensus-body md-content">${renderMarkdown(syn.answer || '')}</div>` +

        (dissentItems
          ? `<div class="dissent-callout">` +
              `<div class="dissent-title">Notable Dissent</div>` +
              dissentItems +
            `</div>`
          : '') +
      `</article>`
    )
  }

  function renderMemberCards(mapObj, vendorsList, isCritique = false) {
    const keys = [...new Set([...(vendorsList || []), ...Object.keys(mapObj || {})])]
    return keys
      .map((v) => {
        const item = mapObj?.[v]
        if (!item && isCritique) return ''
        const m = vendorMeta(v)
        const text = item?.text || ''
        const streaming = Boolean(item?.streaming)
        const err = item?.error
        const dur = item?.durationMs ? formatElapsed(item.durationMs) : ''
        const statusBadge = streaming
          ? `<span class="pill pill-purple"><span class="spinner"></span> Thinking…</span>`
          : err
            ? `<span class="pill pill-red">Failed</span>`
            : text
              ? `<span class="pill pill-muted mono">${escapeHtml(dur || 'Done')}</span>`
              : `<span class="pill pill-muted">Waiting…</span>`

        return (
          `<div class="member-answer-card" style="--vc:${escapeHtml(m.color)}">` +
            `<div class="member-answer-head">` +
              `<span style="display:inline-flex;align-items:center;gap:6px;font-weight:600;">` +
                `<span style="color:${escapeHtml(m.color)};">${escapeHtml(m.glyph)}</span>` +
                `<span>${escapeHtml(v)}</span>` +
              `</span>` +
              `<div style="display:flex;align-items:center;gap:6px;">` +
                statusBadge +
                (text ? `<button class="btn btn-ghost btn-xs" type="button" data-copy-text="${escapeHtml(text)}">Copy</button>` : '') +
              `</div>` +
            `</div>` +
            `<div class="member-answer-body md-content">` +
              (err
                ? `<span style="color:var(--red);">${escapeHtml(err)}</span>`
                : text
                  ? renderMarkdown(text)
                  : `<span style="color:var(--text-dim);font-style:italic;">Waiting for response…</span>`) +
            `</div>` +
          `</div>`
        )
      })
      .filter(Boolean)
      .join('')
  }

  function renderTurn(turn) {
    const hasAnswers = Object.keys(turn.answers || {}).length > 0 || turn.status === 'running'
    const hasCritiques = !turn.skipCritique && (Object.keys(turn.critiques || {}).length > 0 || turn.stage === 'critique')
    const sources = normalizeSources(turn)

    // Default: expanded while running / before synthesis; collapsed once synthesis arrives.
    const answersExpanded = state.expandedAnswers.has(turn.id)
      ? state.expandedAnswers.get(turn.id)
      : !turn.synthesis
    const critiquesExpanded = state.expandedCritiques.has(turn.id)
      ? state.expandedCritiques.get(turn.id)
      : (turn.stage === 'critique' && !turn.synthesis)

    const answeredCount = Object.values(turn.answers || {}).filter((a) => a.text || a.error).length
    const critiqueCount = Object.values(turn.critiques || {}).filter((c) => c.text || c.error).length

    const memberDots = (turn.vendors || [])
      .map((v) => `<span style="color:${escapeHtml(vendorMeta(v).color)};" title="${escapeHtml(v)}">${escapeHtml(vendorMeta(v).glyph)} ${escapeHtml(v)}</span>`)
      .join(' · ')

    return (
      `<section class="ask-turn" data-turn-id="${escapeHtml(turn.id)}">` +
        `<div class="ask-question-wrap">` +
          `<div class="ask-question-bubble">` +
            `<div>${escapeHtml(turn.question)}</div>` +
            `<div class="ask-question-meta">` +
              `<span>${memberDots}</span>` +
              (turn.quick ? `<span class="pill pill-purple">Quick</span>` : '') +
              (turn.skipCritique && !turn.quick ? `<span class="pill pill-muted">No critique</span>` : '') +
            `</div>` +
          `</div>` +
        `</div>` +

        renderStepper(turn) +
        renderConsensus(turn) +

        (hasAnswers
          ? `<div class="disclosure">` +
              `<button class="disclosure-toggle" type="button" data-toggle-answers="${escapeHtml(turn.id)}">` +
                `<span>Individual answers (${answeredCount}/${turn.vendors.length || answeredCount})</span>` +
                `<span>${answersExpanded ? '▴ Hide' : '▾ Expand'}</span>` +
              `</button>` +
              (answersExpanded
                ? `<div class="disclosure-body">${renderMemberCards(turn.answers, turn.vendors, false)}</div>`
                : '') +
            `</div>`
          : '') +

        (hasCritiques
          ? `<div class="disclosure">` +
              `<button class="disclosure-toggle" type="button" data-toggle-critiques="${escapeHtml(turn.id)}">` +
                `<span>Critique round (${critiqueCount})</span>` +
                `<span>${critiquesExpanded ? '▴ Hide' : '▾ Expand'}</span>` +
              `</button>` +
              (critiquesExpanded
                ? `<div class="disclosure-body">${renderMemberCards(turn.critiques, turn.vendors, true)}</div>`
                : '') +
            `</div>`
          : '') +

        (sources.length
          ? `<div class="sources-strip" aria-label="Cited sources">` +
              `<span style="font-size:11.5px;color:var(--text-dim);margin-right:2px;">Sources:</span>` +
              sources
                .map((s) => (
                  `<a class="source-chip" href="${escapeHtml(s.url)}" target="_blank" rel="noopener noreferrer" data-external-url="${escapeHtml(s.url)}" title="${escapeHtml(s.title)} (${escapeHtml(s.url)})">` +
                    `<span class="source-dots">${s.vendors.map((v) => `<span class="source-dot" style="--vc:${escapeHtml(vendorMeta(v).color)}" title="${escapeHtml(v)}"></span>`).join('')}</span>` +
                    `<span class="source-title">${escapeHtml(s.title)}</span>` +
                    (s.domain ? `<span class="source-domain">${escapeHtml(s.domain)}</span>` : '') +
                  `</a>`
                ))
                .join('') +
            `</div>`
          : '') +
      `</section>`
    )
  }

  function renderTurns() {
    if (!state.turns.length) {
      els.scrollInner.innerHTML =
        `<div class="ask-empty">` +
          `<div class="ask-empty-glyph" aria-hidden="true">◈</div>` +
          `<h2>Ask the Council</h2>` +
          `<p>Every selected member answers blind in parallel, critiques peers to surface blind spots, and the Council Leader synthesizes a scored consensus with dissent.</p>` +
          `<div class="ask-prompts">` +
            SAMPLE_PROMPTS.map((p) => `<button class="ask-prompt-card" type="button" data-sample-prompt="${escapeHtml(p)}">${escapeHtml(p)}</button>`).join('') +
          `</div>` +
        `</div>`
      return
    }

    els.scrollInner.innerHTML = state.turns.map(renderTurn).join('')
  }

  function findOrCreateTurn(turnId, fallback = {}) {
    let turn = state.turns.find((t) => t.id === turnId)
    if (!turn && turnId) {
      turn = normalizeTurn({ id: turnId, ...fallback })
      state.turns.push(turn)
    }
    return turn
  }

  function connectAskEvents() {
    sse?.close()
    sse = openEventStream('/api/ask/events', {
      events: ['ask.started', 'ask.stage', 'ask.member.start', 'ask.member.delta', 'ask.member.done', 'ask.done', 'ask.error'],
      onEvent(type, data) {
        if (!data || typeof data !== 'object') return
        const turnId = data.turnId || data.id
        const threadId = data.threadId || data.thread_id

        // Only update turns belonging to the active thread (or active turn)
        if (threadId && state.activeThreadId && threadId !== state.activeThreadId && turnId !== state.activeTurnId) {
          if (type === 'ask.done' || type === 'ask.started') refreshThreads()
          return
        }

        if (type === 'ask.started') {
          if (!state.activeThreadId && threadId) state.activeThreadId = threadId
          const turn = findOrCreateTurn(turnId, {
            threadId,
            question: data.question || '',
            vendors: data.vendors || state.selectedVendors,
            leader: data.leader || state.leader,
            quick: data.quick,
            skipCritique: data.skipCritique,
            status: 'running',
            stage: 'answers',
            startedAt: Date.now(),
          })
          turn.status = 'running'
          turn.stage = 'answers'
          state.activeTurnId = turn.id
          setBusy(true)
          refreshThreads()
          scheduleRenderTurns(true)
          return
        }

        const turn = state.turns.find((t) => t.id === turnId)
        if (!turn) return

        if (type === 'ask.stage') {
          turn.stage = data.stage || turn.stage
          scheduleRenderTurns(false)
        } else if (type === 'ask.member.start') {
          const v = data.vendor
          const stage = data.stage || data.role || turn.stage
          if (!v || stage === 'synthesize' || stage === 'synthesis') return
          const bucket = stage === 'critique' ? turn.critiques : turn.answers
          bucket[v] = { vendor: v, text: '', ok: true, error: null, durationMs: null, streaming: true }
          scheduleRenderTurns(false)
        } else if (type === 'ask.member.delta') {
          const v = data.vendor
          const stage = data.stage || data.role || turn.stage
          if (!v || stage === 'synthesize' || stage === 'synthesis') return
          if (data.dim) return // keep tool status lines out of final prose preview
          const bucket = stage === 'critique' ? turn.critiques : turn.answers
          const cur = bucket[v] || { vendor: v, text: '', ok: true, error: null, durationMs: null, streaming: true }
          const chunk = data.delta ?? data.text ?? ''
          if (chunk) {
            cur.text += (cur.text && data.delta === undefined ? '\n' : '') + chunk
          }
          cur.streaming = true
          bucket[v] = cur
          scheduleRenderTurns(false)
        } else if (type === 'ask.member.done') {
          const v = data.vendor
          const stage = data.stage || data.role || turn.stage
          if (!v || stage === 'synthesize' || stage === 'synthesis') return
          const bucket = stage === 'critique' ? turn.critiques : turn.answers
          const prev = bucket[v] || { vendor: v, text: '' }
          const isErr = data.status === 'error' || data.ok === false || Boolean(data.error)
          bucket[v] = {
            vendor: v,
            text: data.text ?? prev.text,
            ok: !isErr,
            error: data.error || (data.status === 'error' ? 'failed' : null),
            durationMs: data.durationMs ?? prev.durationMs ?? null,
            usage: data.usage ?? prev.usage ?? null,
            streaming: false,
          }
          scheduleRenderTurns(false)
        } else if (type === 'ask.done') {
          const merged = normalizeTurn({ ...turn, ...(data.turn || data), status: data.status || 'done' })
          const idx = state.turns.findIndex((t) => t.id === turn.id)
          if (idx >= 0) state.turns[idx] = merged
          // Auto-collapse individual answers once synthesis arrives (unless user explicitly toggled)
          if (merged.synthesis && !state.expandedAnswers.has(merged.id)) {
            state.expandedAnswers.set(merged.id, false)
          }
          if (state.activeTurnId === turn.id) {
            state.activeTurnId = null
            setBusy(false)
          }
          refreshThreads()
          scheduleRenderTurns(true)
        } else if (type === 'ask.error') {
          turn.status = (data.aborted || data.stopped) ? 'stopped' : 'error'
          turn.error = data.error || data.message || 'Question failed'
          for (const bucket of [turn.answers, turn.critiques]) {
            for (const entry of Object.values(bucket)) entry.streaming = false
          }
          if (state.activeTurnId === turn.id) {
            state.activeTurnId = null
            setBusy(false)
          }
          refreshThreads()
          scheduleRenderTurns(true)
        }
      },
    })
  }

  async function refreshThreads() {
    try {
      const data = await api.askThreads()
      state.threads = Array.isArray(data?.threads) ? data.threads : []
      renderSidebar()
    } catch {}
  }

  async function selectThread(id) {
    state.activeThreadId = id
    renderSidebar()
    try {
      const data = await api.askThread(id)
      const turns = Array.isArray(data?.turns) ? data.turns.map(normalizeTurn) : []
      state.turns = turns
      if (data?.thread?.vendors?.length) state.selectedVendors = [...data.thread.vendors]
      if (data?.thread?.leader) state.leader = data.thread.leader
      const running = turns.find((t) => t.status === 'running' || t.status === 'pending')
      state.activeTurnId = running ? running.id : null
      setBusy(Boolean(running))
      renderComposerControls()
      renderTurns()
      els.scroll.scrollTop = els.scroll.scrollHeight
    } catch (err) {
      showToast(`Could not open thread: ${err.message}`, 'error')
    }
  }

  async function deleteThread(id) {
    try {
      await api.deleteAskThread(id)
      state.threads = state.threads.filter((t) => t.id !== id)
      if (state.activeThreadId === id) {
        if (state.activeTurnId) {
          const activeTurn = state.turns.find((t) => t.id === state.activeTurnId)
          if (activeTurn) {
            api.stopAsk(state.activeTurnId).catch(() => {})
            state.activeTurnId = null
            setBusy(false)
          }
        }
        state.activeThreadId = null
        state.turns = []
        renderComposerControls()
        renderTurns()
      }
      renderSidebar()
      showToast('Deleted thread', 'info')
    } catch (err) {
      showToast(`Could not delete thread: ${err.message}`, 'error')
    }
  }

  async function sendQuestion() {
    if (state.activeTurnId) {
      const stopId = state.activeTurnId
      try {
        await api.stopAsk(stopId)
        showToast('Stopping question…', 'info')
      } catch (err) {
        showToast(`Could not stop: ${err.message}`, 'error')
      }
      return
    }

    const question = els.input.value.trim()
    if (!question || state.submitting) return
    ensureValidLeader()

    state.submitting = true
    renderComposerControls()

    try {
      const payload = {
        question,
        ...(state.activeThreadId ? { threadId: state.activeThreadId } : {}),
        vendors: [...state.selectedVendors],
        leader: state.leader,
        quick: state.quick,
        skipCritique: state.skipCritique,
      }
      const res = await api.postAsk(payload)
      els.input.value = ''
      autoResizeTextarea()

      if (res?.threadId) state.activeThreadId = res.threadId
      const turnId = res?.turnId || `turn-${Date.now()}`
      state.activeTurnId = turnId

      const turn = findOrCreateTurn(turnId, {
        threadId: state.activeThreadId,
        question,
        vendors: [...state.selectedVendors],
        leader: state.leader,
        quick: state.quick,
        skipCritique: state.skipCritique,
        status: 'running',
        stage: 'answers',
        startedAt: Date.now(),
      })
      state.expandedAnswers.delete(turn.id)
      setBusy(true)
      renderTurns()
      els.scroll.scrollTop = els.scroll.scrollHeight
      refreshThreads()
    } catch (err) {
      showToast(`Could not send question: ${err.message}`, 'error')
    } finally {
      state.submitting = false
      renderComposerControls()
    }
  }

  function autoResizeTextarea() {
    els.input.style.height = 'auto'
    els.input.style.height = `${Math.min(180, Math.max(24, els.input.scrollHeight))}px`
  }

  // Event listeners
  els.newBtn.addEventListener('click', () => {
    state.activeThreadId = null
    state.turns = []
    state.activeTurnId = null
    setBusy(false)
    renderSidebar()
    renderTurns()
    els.input.focus()
  })

  els.threadList.addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-delete-thread]')
    if (delBtn) {
      e.stopPropagation()
      deleteThread(delBtn.dataset.deleteThread)
      return
    }
    const item = e.target.closest('[data-thread-id]')
    if (item) selectThread(item.dataset.threadId)
  })

  els.threadList.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const item = e.target.closest('[data-thread-id]')
      if (item && e.target === item) {
        e.preventDefault()
        selectThread(item.dataset.threadId)
      }
    }
  })

  els.scrollInner.addEventListener('click', (e) => {
    const promptBtn = e.target.closest('[data-sample-prompt]')
    if (promptBtn) {
      els.input.value = promptBtn.dataset.samplePrompt
      autoResizeTextarea()
      els.input.focus()
      return
    }
    const toggleAns = e.target.closest('[data-toggle-answers]')
    if (toggleAns) {
      const id = toggleAns.dataset.toggleAnswers
      const turn = state.turns.find((t) => t.id === id)
      const current = state.expandedAnswers.has(id) ? state.expandedAnswers.get(id) : !turn?.synthesis
      state.expandedAnswers.set(id, !current)
      renderTurns()
      return
    }
    const toggleCrit = e.target.closest('[data-toggle-critiques]')
    if (toggleCrit) {
      const id = toggleCrit.dataset.toggleCritiques
      const turn = state.turns.find((t) => t.id === id)
      const current = state.expandedCritiques.has(id) ? state.expandedCritiques.get(id) : (turn?.stage === 'critique' && !turn?.synthesis)
      state.expandedCritiques.set(id, !current)
      renderTurns()
      return
    }
    const toggleCost = e.target.closest('[data-toggle-cost]')
    if (toggleCost) {
      const id = toggleCost.dataset.toggleCost
      if (state.expandedCost.has(id)) state.expandedCost.delete(id)
      else state.expandedCost.add(id)
      renderTurns()
    }
  })

  els.membersRow.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-toggle-vendor]')
    if (!chip) return
    const v = chip.dataset.toggleVendor
    state.quick = false
    if (state.selectedVendors.includes(v)) {
      if (state.selectedVendors.length === 1) {
        showToast('At least one council member must be selected', 'warn')
        return
      }
      state.selectedVendors = state.selectedVendors.filter((x) => x !== v)
    } else {
      state.selectedVendors = [...state.selectedVendors, v]
    }
    renderComposerControls()
  })

  els.quickBtn.addEventListener('click', () => {
    state.quick = !state.quick
    if (state.quick) {
      const avail = availableVendorList()
      state.selectedVendors = avail.slice(0, 2)
      state.skipCritique = true
    } else {
      const avail = availableVendorList()
      state.selectedVendors = avail.length >= 2 ? avail : [...(state.meta.defaultVendors || VENDOR_ORDER)]
      state.skipCritique = false
    }
    renderComposerControls()
  })

  els.skipCritique.addEventListener('change', () => {
    state.skipCritique = els.skipCritique.checked
    if (!state.skipCritique) state.quick = false
    renderComposerControls()
  })

  els.leaderSelect.addEventListener('change', () => {
    state.leader = els.leaderSelect.value
  })

  els.input.addEventListener('input', autoResizeTextarea)
  els.input.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault()
      sendQuestion()
    }
  })
  els.submitBtn.addEventListener('click', sendQuestion)

  async function init() {
    connectAskEvents()
    try {
      const meta = await api.askMeta()
      if (meta) {
        state.meta = { ...state.meta, ...meta }
        if (Array.isArray(meta.defaultVendors) && meta.defaultVendors.length) {
          state.selectedVendors = [...meta.defaultVendors]
        }
        if (meta.defaultLeader) state.leader = meta.defaultLeader
      }
    } catch {}
    renderComposerControls()
    renderTurns()
    await refreshThreads()
  }

  return {
    init,
    setSetupStatus(status) {
      state.setupStatus = status ? { ...status, vendors: normalizeVendorsMap(status.vendors) } : null
      renderComposerControls()
    },
    destroy() {
      sse?.close()
      if (ticker) clearInterval(ticker)
    },
  }
}
