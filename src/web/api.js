// Zero-build vanilla ESM API client, auth token manager, SSE helper, and Electron bridge wrappers.
import { escapeHtml } from './markdown.js'

export const VENDOR_ORDER = ['agy', 'claude', 'codex', 'opencode']

export const VENDOR_META = {
  agy: { id: 'agy', name: 'Antigravity', glyph: '◆', color: '#60a5fa', loginCmd: 'agy', sandboxedNatively: false },
  claude: { id: 'claude', name: 'Claude Code', glyph: '✻', color: '#d97757', loginCmd: 'claude auth login', sandboxedNatively: true },
  codex: { id: 'codex', name: 'Codex', glyph: '◉', color: '#34d399', loginCmd: 'codex login', sandboxedNatively: true },
  opencode: { id: 'opencode', name: 'OpenCode', glyph: '▣', color: '#f472b6', loginCmd: 'opencode auth login', sandboxedNatively: false },
}

export function vendorMeta(id) {
  return VENDOR_META[id] || { id: String(id || 'unknown'), name: String(id || 'unknown'), glyph: '•', color: '#8b8b93', loginCmd: String(id || ''), sandboxedNatively: false }
}

// Small coloured dot that identifies a vendor; the name goes in the tooltip.
export function vendorDot(id) {
  return `<span class="vdot" style="--vc:${escapeHtml(vendorMeta(id).color)}" title="${escapeHtml(id)}" aria-hidden="true"></span>`
}

/**
 * Normalize setup/meta `vendors` (array of vendor objects OR object map) into `{ [id]: vendorObj }`.
 */
export function normalizeVendorsMap(vendors) {
  const out = {}
  if (!vendors) return out
  if (Array.isArray(vendors)) {
    for (const v of vendors) {
      if (typeof v === 'string') out[v] = { ...vendorMeta(v), id: v }
      else if (v && typeof v === 'object' && v.id) out[v.id] = { ...vendorMeta(v.id), ...v }
    }
    return out
  }
  if (typeof vendors === 'object') {
    for (const [id, v] of Object.entries(vendors)) {
      if (v && typeof v === 'object') out[id] = { ...vendorMeta(id), ...v, id: v.id || id }
    }
  }
  return out
}

// Capture ?token=... once on load, store in memory, and strip it from the URL immediately.
let authToken = null
export function initAuthFromUrl() {
  try {
    const url = new URL(window.location.href)
    const token = url.searchParams.get('token')
    if (token) {
      authToken = token
      url.searchParams.delete('token')
      const clean = `${url.pathname}${url.search}${url.hash}`
      window.history.replaceState(null, '', clean || '/')
    }
  } catch {}
}

export function getAuthToken() {
  return authToken
}

export async function apiFetch(path, { method = 'GET', body, signal } = {}) {
  const headers = { Accept: 'application/json' }
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const res = await fetch(path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  })

  const ct = res.headers.get('content-type') || ''
  let data = null
  if (ct.includes('application/json')) {
    try { data = await res.json() } catch {}
  } else {
    const text = await res.text().catch(() => '')
    data = text ? { message: text } : null
  }

  if (!res.ok) {
    const msg = data?.error || data?.message || `HTTP ${res.status}`
    const err = new Error(msg)
    err.status = res.status
    err.data = data
    throw err
  }
  return data
}

/**
 * Subscribe to an SSE endpoint, supporting both named SSE events (`event: foo`)
 * and unnamed JSON payloads with `{ type: 'foo' }`.
 */
export function openEventStream(url, { events = [], onEvent, onOpen, onError } = {}) {
  let finalUrl = url
  if (authToken && !finalUrl.includes('token=')) {
    const sep = finalUrl.includes('?') ? '&' : '?'
    finalUrl = `${finalUrl}${sep}token=${encodeURIComponent(authToken)}`
  }

  const es = new EventSource(finalUrl, { withCredentials: true })

  const dispatch = (eventName, rawData) => {
    let payload = null
    try {
      payload = JSON.parse(rawData)
    } catch {
      payload = { raw: rawData }
    }
    const type = eventName && eventName !== 'message' ? eventName : (payload?.type || payload?.event || 'message')
    onEvent?.(type, payload)
  }

  es.onopen = () => onOpen?.()
  es.onerror = (err) => onError?.(err)
  es.onmessage = (e) => dispatch('message', e.data)

  for (const name of events) {
    es.addEventListener(name, (e) => dispatch(name, e.data))
  }

  return {
    close() {
      try { es.close() } catch {}
    },
  }
}

/* ============================================================================
 * Backend API Endpoints (src/serve.js contract)
 * ============================================================================ */

export const api = {
  health: () => apiFetch('/api/health'),

  // Setup & Availability (#40)
  setupStatus: () => apiFetch('/api/setup/status'),
  setupPrecheck: (vendors) => apiFetch('/api/setup/precheck', { method: 'POST', body: vendors ? { vendors } : {} }),
  ackSandbox: (acknowledged = true) => apiFetch('/api/setup/ack-sandbox', { method: 'POST', body: { acknowledged } }),
  openCodeModels: () => apiFetch('/api/vendors/opencode/models'),

  // Repos & FS
  repos: () => apiFetch('/api/repos'),
  inspectRepo: (repoPath) => apiFetch('/api/repos/inspect', { method: 'POST', body: { path: repoPath } }),
  listDirs: (prefix) => apiFetch(`/api/fs/dirs?prefix=${encodeURIComponent(prefix || '')}`),

  // Build Sessions (#39)
  createSession: (payload) => apiFetch('/api/sessions', { method: 'POST', body: payload }),
  getSession: (id, repo) => apiFetch(`/api/sessions/${encodeURIComponent(id)}${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`),
  stopSession: (id) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/stop`, { method: 'POST', body: {} }),
  decidePlan: (id, decision, note = '') => apiFetch(`/api/sessions/${encodeURIComponent(id)}/plan`, { method: 'POST', body: { decision, note } }),
  decideVisa: (id, status, visaId) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/visas`, {
    method: 'POST',
    body: visaId != null ? { status, visaId } : { status },
  }),
  getSessionDiff: (id, repo) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/diff${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`),
  exportSession: (id, repo) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/export`, { method: 'POST', body: { repo } }),
  mergeSession: (id, repo) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/merge`, { method: 'POST', body: { repo } }),
  createPr: (id, payload) => apiFetch(`/api/sessions/${encodeURIComponent(id)}/pr`, { method: 'POST', body: payload }),
  cleanupRepo: (repo) => apiFetch('/api/cleanup', { method: 'POST', body: { repo } }),

  // Ask the Council (#38)
  askMeta: () => apiFetch('/api/ask/meta'),
  askThreads: () => apiFetch('/api/ask/threads'),
  askThread: (id) => apiFetch(`/api/ask/threads/${encodeURIComponent(id)}`),
  deleteAskThread: (id) => apiFetch(`/api/ask/threads/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  postAsk: (payload) => apiFetch('/api/ask', { method: 'POST', body: payload }),
  stopAsk: (turnId) => apiFetch(`/api/ask/${encodeURIComponent(turnId)}/stop`, { method: 'POST', body: {} }),
}

/* ============================================================================
 * Electron Desktop Bridge (optional, safe browser fallbacks)
 * ============================================================================ */

export function isDesktop() {
  return Boolean(window.styxDesktop?.isDesktop)
}

export async function pickFolderDesktop(defaultPath) {
  if (typeof window.styxDesktop?.pickFolder === 'function') {
    return await window.styxDesktop.pickFolder(defaultPath)
  }
  return undefined // caller should open browser picker
}

export async function openExternalUrl(url) {
  if (!url || !/^https?:\/\//i.test(url)) return
  if (typeof window.styxDesktop?.openExternal === 'function') {
    try {
      const res = await window.styxDesktop.openExternal(url)
      if (res?.ok !== false) return
    } catch {}
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

export async function launchLoginTerminalDesktop(vendor) {
  if (typeof window.styxDesktop?.launchLoginTerminal === 'function') {
    try {
      return await window.styxDesktop.launchLoginTerminal(vendor)
    } catch (err) {
      return { ok: false, error: err?.message || String(err) }
    }
  }
  return null
}

/* ============================================================================
 * Clipboard & UI Notification Bus
 * ============================================================================ */

export async function copyText(text) {
  const s = String(text ?? '')
  try {
    await navigator.clipboard.writeText(s)
    return true
  } catch {
    try {
      const ta = document.createElement('textarea')
      ta.value = s
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      return true
    } catch {
      return false
    }
  }
}

export function showToast(message, kind = 'info', durationMs = 3800) {
  const root = document.getElementById('toast-root')
  if (!root) return
  const el = document.createElement('div')
  el.className = `toast is-${kind}`
  const icon = kind === 'success' ? '✓' : kind === 'error' ? '✕' : kind === 'warn' ? '!' : '◈'
  const iconSpan = document.createElement('span')
  iconSpan.textContent = icon
  iconSpan.style.fontWeight = '700'
  iconSpan.style.color = kind === 'success' ? 'var(--green)' : kind === 'error' ? 'var(--red)' : kind === 'warn' ? 'var(--yellow)' : 'var(--accent)'
  const msgSpan = document.createElement('span')
  msgSpan.textContent = String(message)
  el.append(iconSpan, msgSpan)
  root.appendChild(el)
  setTimeout(() => {
    el.style.opacity = '0'
    el.style.transition = 'opacity 160ms ease'
    setTimeout(() => el.remove(), 180)
  }, durationMs)
}

export function openModal({ title, bodyEl, footerEl, onClose }) {
  const root = document.getElementById('modal-root')
  if (!root) return () => {}

  const card = document.createElement('div')
  card.className = 'modal-card'
  card.setAttribute('role', 'dialog')
  card.setAttribute('aria-modal', 'true')

  const header = document.createElement('div')
  header.className = 'modal-header'
  const h = document.createElement('h3')
  h.className = 'modal-title'
  if (typeof title === 'string') h.textContent = title
  else if (title instanceof Node) h.appendChild(title)

  const closeBtn = document.createElement('button')
  closeBtn.className = 'btn btn-ghost btn-icon'
  closeBtn.type = 'button'
  closeBtn.textContent = '✕'
  closeBtn.setAttribute('aria-label', 'Close dialog')
  header.append(h, closeBtn)

  const body = document.createElement('div')
  body.className = 'modal-body'
  if (bodyEl instanceof Node) body.appendChild(bodyEl)

  card.append(header, body)

  if (footerEl instanceof Node) {
    const footer = document.createElement('div')
    footer.className = 'modal-footer'
    footer.appendChild(footerEl)
    card.appendChild(footer)
  }

  const close = () => {
    root.hidden = true
    root.replaceChildren()
    document.removeEventListener('keydown', onKey)
    onClose?.()
  }

  const onKey = (e) => {
    if (e.key === 'Escape') close()
  }

  closeBtn.addEventListener('click', close)
  root.onclick = (e) => {
    if (e.target === root) close()
  }
  document.addEventListener('keydown', onKey)

  root.replaceChildren(card)
  root.hidden = false
  return close
}
