// Styx Web UI — Main Application Shell & Coordinator
import {
  VENDOR_ORDER,
  vendorMeta,
  normalizeVendorsMap,
  initAuthFromUrl,
  api,
  openExternalUrl,
  copyText,
  showToast,
} from './api.js'
import { escapeHtml } from './markdown.js'
import { createAskView } from './ask-view.js'
import { createBuildView } from './build-view.js'
import { createSetupView } from './setup-view.js'

initAuthFromUrl()

const TABS = ['ask', 'build', 'setup']

const els = {
  brandBtn: document.getElementById('brand-btn'),
  version: document.getElementById('app-version'),
  tabs: [...document.querySelectorAll('.nav-tab')],
  panes: {
    ask: document.getElementById('view-ask'),
    build: document.getElementById('view-build'),
    setup: document.getElementById('view-setup'),
  },
  badges: {
    ask: document.getElementById('badge-ask'),
    build: document.getElementById('badge-build'),
    setup: document.getElementById('badge-setup'),
  },
  healthPill: document.getElementById('health-pill'),
  healthText: document.getElementById('health-pill-text'),
  visaRoot: document.getElementById('visa-banner-root'),
}

const appState = {
  activeTab: 'ask',
  health: null,
  setupStatus: null,
  visaSessionId: null,
  pendingVisas: [],
}

let askView = null
let buildView = null
let setupView = null

function switchTab(tab, updateHash = true) {
  if (!TABS.includes(tab)) tab = 'ask'
  appState.activeTab = tab

  for (const btn of els.tabs) {
    const active = btn.dataset.tab === tab
    btn.classList.toggle('is-active', active)
    btn.setAttribute('aria-selected', String(active))
  }

  for (const name of TABS) {
    const pane = els.panes[name]
    const active = name === tab
    pane.hidden = !active
    pane.classList.toggle('is-active', active)
  }

  if (updateHash && window.location.hash !== `#${tab}`) {
    try { window.history.replaceState(null, '', `#${tab}`) } catch {}
  }
}

function updateHealthPill(status) {
  const vendors = normalizeVendorsMap(status?.vendors)
  const normStatus = status ? { ...status, vendors } : status
  appState.setupStatus = normStatus
  const precheck = normStatus?.precheck || {}
  const total = VENDOR_ORDER.length
  const installed = VENDOR_ORDER.filter((v) => vendors[v]?.installed)
  const checking = installed.filter((v) => {
    const st = String(precheck[v]?.state || '').toLowerCase()
    return st === 'checking' || st === 'running'
  })
  const ready = installed.filter((v) => {
    const st = String(precheck[v]?.state || '').toLowerCase()
    return st === 'ready' || st === 'ok'
  })
  const unavailable = installed.filter((v) => {
    const st = String(precheck[v]?.state || '').toLowerCase()
    return st === 'unavailable' || st === 'error' || st === 'failed'
  })

  els.healthPill.classList.remove('is-ok', 'is-partial', 'is-bad', 'is-checking')

  if (checking.length) {
    els.healthPill.classList.add('is-checking')
    els.healthText.textContent = `Checking (${ready.length}/${installed.length})…`
  } else if (!installed.length) {
    els.healthPill.classList.add('is-bad')
    els.healthText.textContent = `0/${total} installed`
  } else if (ready.length > 0) {
    els.healthPill.classList.add(ready.length === installed.length ? 'is-ok' : 'is-partial')
    els.healthText.textContent = `${ready.length}/${total} ready`
  } else if (unavailable.length === installed.length) {
    els.healthPill.classList.add('is-bad')
    els.healthText.textContent = `0/${installed.length} ready`
  } else {
    els.healthPill.classList.add('is-partial')
    els.healthText.textContent = `${installed.length}/${total} installed`
  }

  const needsAttention = !installed.length || (status?.sandbox && !status.sandbox.ok && !status.uiState?.sandboxAcknowledged)
  els.badges.setup.hidden = !needsAttention

  askView?.setSetupStatus(normStatus)
  buildView?.setSetupStatus(normStatus)
}

function renderVisaBanner() {
  const visas = appState.pendingVisas
  if (!visas || !visas.length) {
    els.visaRoot.innerHTML = ''
    return
  }

  const v = visas[0]
  const m = vendorMeta(v.vendor)
  const paths = Array.isArray(v.paths) ? v.paths.join(', ') : String(v.paths || '')
  const extraCount = visas.length > 1 ? `<span class="pill pill-yellow">+${visas.length - 1} more</span>` : ''

  els.visaRoot.innerHTML =
    `<div class="visa-banner" role="alert">` +
      `<div class="visa-banner-info">` +
        `<span class="visa-banner-icon" aria-hidden="true">⇄</span>` +
        `<strong>Border Visa #${escapeHtml(v.id)}</strong>` +
        `<span class="vendor-badge" style="--vc:${escapeHtml(m.color)}">${escapeHtml(m.glyph)} ${escapeHtml(v.vendor)}</span>` +
        `<span class="pill pill-muted mono">${escapeHtml(v.mode || 'write_lock')}</span>` +
        `<span class="visa-banner-paths">${escapeHtml(paths)}</span>` +
        (v.purpose ? `<span class="visa-banner-purpose">— ${escapeHtml(v.purpose)}</span>` : '') +
        extraCount +
      `</div>` +
      `<div class="visa-banner-actions">` +
        `<button class="btn btn-success btn-sm" type="button" data-visa-decision="approved" data-visa-id="${escapeHtml(v.id)}">` +
          `Approve <span class="kbd">a</span>` +
        `</button>` +
        `<button class="btn btn-danger btn-sm" type="button" data-visa-decision="denied" data-visa-id="${escapeHtml(v.id)}">` +
          `Deny <span class="kbd">d</span>` +
        `</button>` +
      `</div>` +
    `</div>`
}

function isEditableElement(target) {
  if (!target || !(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

// Navigation listeners
for (const btn of els.tabs) {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
}

els.brandBtn.addEventListener('click', () => switchTab('ask'))
els.healthPill.addEventListener('click', () => switchTab('setup'))

window.addEventListener('hashchange', () => {
  const h = window.location.hash.replace(/^#/, '')
  if (TABS.includes(h)) switchTab(h, false)
})

// Visa banner actions & keyboard shortcuts (a / d when not typing in an input)
els.visaRoot.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-visa-decision]')
  if (!btn) return
  const decision = btn.dataset.visaDecision
  const visaId = btn.dataset.visaId ? Number(btn.dataset.visaId) : undefined
  buildView?.decideVisaFromGlobal(decision, visaId)
})

document.addEventListener('keydown', (e) => {
  if (!appState.pendingVisas.length) return
  if (e.metaKey || e.ctrlKey || e.altKey) return
  if (isEditableElement(e.target)) return

  const key = e.key.toLowerCase()
  if (key === 'a') {
    e.preventDefault()
    buildView?.decideVisaFromGlobal('approved', appState.pendingVisas[0]?.id)
  } else if (key === 'd') {
    e.preventDefault()
    buildView?.decideVisaFromGlobal('denied', appState.pendingVisas[0]?.id)
  }
})

// Global external link interceptor & copy-to-clipboard button handler
document.addEventListener('click', async (e) => {
  const ext = e.target.closest('[data-external-url]')
  if (ext) {
    e.preventDefault()
    openExternalUrl(ext.dataset.externalUrl)
    return
  }

  const copyBtn = e.target.closest('[data-copy-text]')
  if (copyBtn) {
    e.preventDefault()
    const ok = await copyText(copyBtn.dataset.copyText || '')
    if (ok) {
      const prev = copyBtn.textContent
      copyBtn.textContent = 'Copied!'
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = prev
      }, 1400)
    } else {
      showToast('Could not copy to clipboard', 'error')
    }
  }
})

async function boot() {
  let health = null
  try {
    health = await api.health()
    appState.health = health
    if (health?.version) els.version.textContent = `v${health.version}`
  } catch (err) {
    showToast(`Could not reach Styx server: ${err.message}`, 'error', 6000)
  }

  setupView = createSetupView(els.panes.setup, {
    platform: health?.platform || '',
    onStatusChange: (status) => updateHealthPill(status),
  })

  askView = createAskView(els.panes.ask, {
    onBusyChange: (busy) => { els.badges.ask.hidden = !busy },
  })

  buildView = createBuildView(els.panes.build, {
    onBusyChange: (busy) => { els.badges.build.hidden = !busy },
    onPendingVisasChange: (sessionId, visas) => {
      appState.visaSessionId = sessionId
      appState.pendingVisas = Array.isArray(visas) ? visas : []
      renderVisaBanner()
    },
  })

  // Initial route from URL hash
  const hashTab = window.location.hash.replace(/^#/, '')
  if (TABS.includes(hashTab)) switchTab(hashTab, false)
  else switchTab('ask', false)

  // Hydrate setup status, ask, and build in parallel
  const [setupStatus] = await Promise.all([
    api.setupStatus().catch(() => null),
    askView.init(),
    buildView.init(health?.defaultRepo || null),
  ])

  if (setupStatus) {
    const vendorsMap = normalizeVendorsMap(setupStatus.vendors)
    setupView.setInitialStatus(setupStatus)
    updateHealthPill(setupStatus)

    // Auto-guide to Setup on first launch if no vendor CLI is installed and no explicit hash was requested
    const anyInstalled = VENDOR_ORDER.some((v) => vendorsMap[v]?.installed)
    if (!anyInstalled && !TABS.includes(hashTab)) {
      switchTab('setup', false)
    }
  } else {
    setupView.refresh()
  }
}

boot()
