// #40 Setup / Onboarding, Logins & Availability View
import {
  VENDOR_ORDER,
  vendorMeta,
  normalizeVendorsMap,
  api,
  openEventStream,
  isDesktop,
  openExternalUrl,
  launchLoginTerminalDesktop,
  copyText,
  showToast,
  openModal,
} from './api.js'
import { escapeHtml, formatElapsed } from './markdown.js'

function prereqInfo(val, fallbackLabel) {
  if (val == null) return { ok: false, optional: false, detail: 'unknown' }
  if (typeof val === 'boolean') return { ok: val, optional: false, detail: val ? 'installed' : 'missing' }
  if (typeof val === 'string') return { ok: Boolean(val), optional: false, detail: val || 'missing' }
  return {
    ok: Boolean(val.ok ?? val.installed ?? val.available),
    optional: Boolean(val.optional),
    detail: val.version || val.detail || val.reason || (val.ok || val.installed ? 'ready' : fallbackLabel || 'not found'),
  }
}

export function createSetupView(root, { onStatusChange, platform = '' } = {}) {
  let state = {
    loading: true,
    scanning: false,
    error: null,
    status: null,
    precheck: {},
    pendingLoginVendor: null,
    ackBusy: false,
  }

  let sse = null

  function emitHealth() {
    if (!state.status) return
    onStatusChange?.({
      ...state.status,
      precheck: { ...state.precheck },
    })
  }

  function mergePrecheck(vendor, entry) {
    if (!vendor || !entry) return
    state.precheck[vendor] = {
      ...(state.precheck[vendor] || {}),
      ...entry,
    }
    if (state.status?.precheck) {
      state.status.precheck[vendor] = state.precheck[vendor]
    }
    emitHealth()
    render()
  }

  function connectEvents() {
    sse?.close()
    sse = openEventStream('/api/setup/events', {
      events: ['precheck', 'status', 'setup'],
      onEvent(type, data) {
        if (!data || typeof data !== 'object') return
        if (type === 'precheck' || data.type === 'precheck') {
          if (data.vendor) {
            mergePrecheck(data.vendor, {
              state: data.state ?? (data.ok === true ? 'ready' : data.ok === false ? 'unavailable' : 'checking'),
              reason: data.reason ?? null,
              durationMs: data.durationMs ?? null,
            })
          } else if (data.precheck && typeof data.precheck === 'object') {
            for (const [v, info] of Object.entries(data.precheck)) {
              mergePrecheck(v, info)
            }
          }
        }
      },
    })
  }

  function normalizeStatus(data) {
    if (!data || typeof data !== 'object') return data
    return {
      ...data,
      vendors: normalizeVendorsMap(data.vendors),
    }
  }

  async function refresh(showToastMsg = false) {
    state.scanning = true
    state.error = null
    render()
    try {
      const data = normalizeStatus(await api.setupStatus())
      state.status = data
      state.precheck = { ...(data?.precheck || {}) }
      state.loading = false
      if (showToastMsg) showToast('Re-scanned installed CLIs', 'success')
      emitHealth()
    } catch (err) {
      state.error = err.message || 'Could not load setup status'
      state.loading = false
    } finally {
      state.scanning = false
      render()
    }
  }

  async function runPrecheck(vendorsList) {
    const installedVendors = getInstalledVendorIds()
    const target = vendorsList && vendorsList.length ? vendorsList : installedVendors
    if (!target.length) {
      showToast('Install at least one vendor CLI first', 'warn')
      return
    }
    for (const v of target) {
      mergePrecheck(v, { state: 'checking', reason: null })
    }
    try {
      const res = await api.setupPrecheck(target)
      const map = res?.results || res?.precheck
      if (map && typeof map === 'object') {
        for (const [v, info] of Object.entries(map)) {
          mergePrecheck(v, info)
        }
      }
    } catch (err) {
      for (const v of target) {
        if (state.precheck[v]?.state === 'checking') {
          mergePrecheck(v, { state: 'unavailable', reason: err.message })
        }
      }
      showToast(`Availability check failed: ${err.message}`, 'error')
    }
  }

  function getInstalledVendorIds() {
    const vendors = state.status?.vendors || {}
    return VENDOR_ORDER.filter((v) => vendors[v]?.installed)
  }

  function showLoginModal(vendorId, vendorObj, terminalErr = null) {
    const meta = vendorMeta(vendorId)
    const loginCmd = vendorObj?.loginCmd || meta.loginCmd

    const body = document.createElement('div')
    body.style.display = 'flex'
    body.style.flexDirection = 'column'
    body.style.gap = '12px'

    if (terminalErr) {
      const warn = document.createElement('div')
      warn.className = 'vendor-card-reason'
      warn.textContent = `Could not open OS terminal automatically (${terminalErr}). Run the command below in your terminal:`
      body.appendChild(warn)
    } else {
      const p = document.createElement('p')
      p.style.margin = '0'
      p.style.color = 'var(--text-secondary)'
      p.textContent = `Run this command in your terminal to sign in to ${vendorObj?.name || meta.name}, then click "Check availability" below.`
      body.appendChild(p)
    }

    const cmdBox = document.createElement('div')
    cmdBox.className = 'cmd-box'
    const code = document.createElement('code')
    code.textContent = loginCmd
    const copyBtn = document.createElement('button')
    copyBtn.className = 'btn btn-xs'
    copyBtn.type = 'button'
    copyBtn.textContent = 'Copy'
    copyBtn.addEventListener('click', async () => {
      await copyText(loginCmd)
      copyBtn.textContent = 'Copied!'
      setTimeout(() => { copyBtn.textContent = 'Copy' }, 1500)
    })
    cmdBox.append(code, copyBtn)
    body.appendChild(cmdBox)

    const footer = document.createElement('div')
    footer.style.display = 'flex'
    footer.style.gap = '8px'

    const closeBtn = document.createElement('button')
    closeBtn.className = 'btn'
    closeBtn.type = 'button'
    closeBtn.textContent = 'Close'

    const checkBtn = document.createElement('button')
    checkBtn.className = 'btn btn-primary'
    checkBtn.type = 'button'
    checkBtn.textContent = 'Check availability'

    footer.append(closeBtn, checkBtn)

    const titleEl = document.createElement('span')
    titleEl.style.display = 'inline-flex'
    titleEl.style.alignItems = 'center'
    titleEl.style.gap = '8px'
    const glyph = document.createElement('span')
    glyph.textContent = vendorObj?.glyph || meta.glyph
    glyph.style.color = vendorObj?.color || meta.color
    const label = document.createElement('span')
    label.textContent = `Log in to ${vendorObj?.name || meta.name}`
    titleEl.append(glyph, label)

    const close = openModal({ title: titleEl, bodyEl: body, footerEl: footer })
    closeBtn.addEventListener('click', close)
    checkBtn.addEventListener('click', () => {
      close()
      runPrecheck([vendorId])
    })
  }

  async function handleLogin(vendorId) {
    const vendorObj = state.status?.vendors?.[vendorId]
    if (isDesktop()) {
      const res = await launchLoginTerminalDesktop(vendorId)
      if (res?.ok) {
        state.pendingLoginVendor = vendorId
        showToast(`Opened login terminal for ${vendorId}. Return to Styx when done to auto-verify.`, 'info', 5000)
        return
      }
      showLoginModal(vendorId, vendorObj, res?.error || 'terminal launch unavailable')
      return
    }
    showLoginModal(vendorId, vendorObj)
  }

  async function handleAckSandbox() {
    state.ackBusy = true
    render()
    try {
      await api.ackSandbox(true)
      if (state.status) {
        state.status.uiState = { ...(state.status.uiState || {}), sandboxAcknowledged: true }
      }
      showToast('Acknowledged unsandboxed shell notice', 'info')
      emitHealth()
    } catch (err) {
      showToast(`Failed to save acknowledgement: ${err.message}`, 'error')
    } finally {
      state.ackBusy = false
      render()
    }
  }

  // Auto-recheck availability when returning to the Electron window after launching a login terminal.
  const onWindowFocus = () => {
    if (state.pendingLoginVendor) {
      const v = state.pendingLoginVendor
      state.pendingLoginVendor = null
      runPrecheck([v])
    }
  }
  window.addEventListener('focus', onWindowFocus)

  function renderPrereq(name, info, optional = false) {
    const pillCls = info.ok ? 'pill-green' : optional ? 'pill-yellow' : 'pill-red'
    const badgeText = info.ok ? 'OK' : optional ? 'Optional' : 'Missing'
    return (
      `<div class="prereq-item">` +
        `<div class="prereq-top">` +
          `<span>${escapeHtml(name)}</span>` +
          `<span class="pill ${pillCls}">${escapeHtml(badgeText)}</span>` +
        `</div>` +
        `<div class="prereq-detail" title="${escapeHtml(info.detail)}">${escapeHtml(info.detail)}</div>` +
      `</div>`
    )
  }

  function renderVendorCard(vendorId) {
    const meta = vendorMeta(vendorId)
    const v = { ...meta, ...(state.status?.vendors?.[vendorId] || {}) }
    const pc = state.precheck[vendorId] || state.status?.precheck?.[vendorId] || { state: 'unchecked' }
    const pcState = String(pc.state || 'unchecked').toLowerCase()
    const sb = state.status?.sandbox

    let availPill = `<span class="pill pill-muted">Unchecked</span>`
    if (!v.installed) {
      availPill = `<span class="pill pill-muted">Not installed</span>`
    } else if (pcState === 'checking' || pcState === 'running' || pcState === 'pending') {
      availPill = `<span class="pill pill-purple"><span class="spinner"></span> Checking…</span>`
    } else if (pcState === 'ready' || pcState === 'ok') {
      const dur = pc.durationMs ? ` · ${formatElapsed(pc.durationMs)}` : ''
      availPill = `<span class="pill pill-green">● Ready${escapeHtml(dur)}</span>`
    } else if (pcState === 'unavailable' || pcState === 'error' || pcState === 'failed') {
      availPill = `<span class="pill pill-red">● Unavailable</span>`
    }

    let shieldPill
    if (v.sandboxedNatively) {
      shieldPill = `<span class="pill pill-green" title="Built-in native sandbox">🛡 Native sandbox</span>`
    } else if (sb?.ok) {
      shieldPill = `<span class="pill pill-purple" title="Wrapped with ${escapeHtml(sb.kind || 'OS sandbox')}">🛡 OS sandbox (${escapeHtml(sb.kind || 'active')})</span>`
    } else {
      shieldPill = `<span class="pill pill-yellow" title="No OS sandbox detected; shell writes are verified and reverted post-turn">⚠ Post-turn guard</span>`
    }

    const installSection = !v.installed
      ? `<div style="display:flex;flex-direction:column;gap:8px;">` +
          (v.installCmd
            ? `<div class="cmd-box">` +
                `<code>${escapeHtml(v.installCmd)}</code>` +
                `<button class="btn btn-xs" type="button" data-copy-text="${escapeHtml(v.installCmd)}">Copy</button>` +
              `</div>`
            : '') +
          (v.installUrl
            ? `<a href="${escapeHtml(v.installUrl)}" target="_blank" rel="noopener noreferrer" data-external-url="${escapeHtml(v.installUrl)}" style="font-size:12.5px;">Open install guide ↗</a>`
            : '') +
        `</div>`
      : ''

    const reasonSection = v.installed && (pcState === 'unavailable' || pcState === 'error' || pcState === 'failed') && pc.reason
      ? `<div class="vendor-card-reason">${escapeHtml(pc.reason)}</div>`
      : ''

    const checking = pcState === 'checking' || pcState === 'running'

    return (
      `<article class="vendor-card" style="--vc:${escapeHtml(v.color)}">` +
        `<div class="vendor-card-head">` +
          `<div class="vendor-card-id">` +
            `<div class="vendor-avatar" aria-hidden="true">${escapeHtml(v.glyph)}</div>` +
            `<div>` +
              `<div class="vendor-card-name">${escapeHtml(v.name || vendorId)}</div>` +
              `<div class="vendor-card-ver">${v.installed ? escapeHtml(v.version || 'Installed') : 'Not installed'}</div>` +
            `</div>` +
          `</div>` +
          availPill +
        `</div>` +

        `<div class="vendor-card-meta">` +
          `<span class="pill pill-muted mono">${escapeHtml(vendorId)}</span>` +
          shieldPill +
        `</div>` +

        installSection +
        reasonSection +

        `<div class="vendor-card-actions">` +
          `<button class="btn btn-sm" type="button" data-action="login" data-vendor="${escapeHtml(vendorId)}" ${!v.installed ? 'disabled' : ''}>Log in</button>` +
          `<button class="btn btn-sm ${v.installed ? 'btn-primary' : ''}" type="button" data-action="check" data-vendor="${escapeHtml(vendorId)}" ${!v.installed || checking ? 'disabled' : ''}>` +
            (checking ? `<span class="spinner"></span> Checking…` : 'Check availability') +
          `</button>` +
        `</div>` +
      `</article>`
    )
  }

  function render() {
    if (state.loading) {
      root.innerHTML =
        `<div class="setup-scroll"><div class="setup-inner">` +
          `<div class="card" style="padding:28px;text-align:center;color:var(--text-muted);display:flex;align-items:center;justify-content:center;gap:10px;">` +
            `<span class="spinner"></span> Checking system prerequisites and council members…` +
          `</div>` +
        `</div></div>`
      return
    }

    if (state.error && !state.status) {
      root.innerHTML =
        `<div class="setup-scroll"><div class="setup-inner">` +
          `<div class="card" style="padding:24px;display:flex;align-items:center;justify-content:space-between;gap:12px;">` +
            `<span style="color:var(--red);">Could not load setup status: ${escapeHtml(state.error)}</span>` +
            `<button class="btn btn-sm" type="button" data-action="rescan">Retry</button>` +
          `</div>` +
        `</div></div>`
      return
    }

    const st = state.status || {}
    const sb = st.sandbox || { ok: false, kind: 'none', reason: 'unavailable' }
    const acked = Boolean(st.uiState?.sandboxAcknowledged)
    const isLinux = (platform || navigator.platform || '').toLowerCase().includes('linux')

    const nodeInfo = prereqInfo(st.node, 'Node 22.13+ required')
    const gitInfo = prereqInfo(st.git, 'Git 2.30+ required')
    const ghInfo = prereqInfo(st.gh, 'Not installed (needed for PRs)')
    const sbInfo = {
      ok: Boolean(sb.ok),
      detail: sb.ok ? `${sb.kind || 'active'}${sb.reason ? ` · ${sb.reason}` : ''}` : (sb.reason || 'not available'),
    }

    const sandboxBanner = !sb.ok
      ? `<div class="sandbox-warning ${acked ? 'is-acked' : ''}">` +
          `<div class="sandbox-warning-body">` +
            `<div class="sandbox-warning-title">` +
              `<span>⚠ Unsandboxed Shell Notice</span>` +
              (acked ? `<span class="pill pill-muted">Acknowledged</span>` : `<span class="pill pill-yellow">Action recommended</span>`) +
            `</div>` +
            `<p>` +
              `No OS-level sandbox was detected (${escapeHtml(sb.reason || 'missing bwrap/sandbox-exec')}). ` +
              `<strong>Claude Code</strong> and <strong>Codex</strong> use their own built-in sandboxes, ` +
              `while <strong>Antigravity (agy)</strong> and <strong>OpenCode</strong> can run shell commands outside their sector before Styx reverts out-of-sector changes post-turn.` +
            `</p>` +
            (isLinux
              ? `<div class="cmd-box" style="margin-top:4px;max-width:560px;">` +
                  `<code>sudo apt install bubblewrap  # or: sudo dnf install bubblewrap / sudo pacman -S bubblewrap</code>` +
                  `<button class="btn btn-xs" type="button" data-copy-text="sudo apt install bubblewrap">Copy</button>` +
                `</div>`
              : `<p style="font-size:12px;color:var(--text-muted);">Install bubblewrap (Linux) or enable Seatbelt/sandbox-exec (macOS) for kernel-enforced filesystem boundaries on agy &amp; opencode.</p>`) +
          `</div>` +
          (!acked
            ? `<button class="btn btn-warn btn-sm" type="button" data-action="ack-sandbox" ${state.ackBusy ? 'disabled' : ''}>` +
                (state.ackBusy ? 'Saving…' : 'I understand the risk') +
              `</button>`
            : '') +
        `</div>`
      : ''

    const anyChecking = Object.values(state.precheck).some((p) => p?.state === 'checking')
    const installedCount = getInstalledVendorIds().length

    root.innerHTML =
      `<div class="setup-scroll">` +
        `<div class="setup-inner">` +
          `<div class="setup-head">` +
            `<div>` +
              `<h1>Council Setup &amp; Availability</h1>` +
              `<p>Verify local CLIs, sign in to your accounts, and check that each member responds before convening the council.</p>` +
            `</div>` +
            `<div class="setup-head-actions">` +
              `<button class="btn btn-sm" type="button" data-action="rescan" ${state.scanning ? 'disabled' : ''}>` +
                (state.scanning ? `<span class="spinner"></span> Scanning…` : 'Re-scan installed CLIs') +
              `</button>` +
              `<button class="btn btn-primary btn-sm" type="button" data-action="check-all" ${installedCount === 0 || anyChecking ? 'disabled' : ''}>` +
                (anyChecking ? `<span class="spinner"></span> Checking…` : 'Check all members') +
              `</button>` +
            `</div>` +
          `</div>` +

          `<section class="prereq-strip" aria-label="System prerequisites">` +
            renderPrereq('Node.js', nodeInfo, false) +
            renderPrereq('Git', gitInfo, false) +
            renderPrereq('GitHub CLI (gh)', ghInfo, true) +
            renderPrereq('OS Sandbox', sbInfo, true) +
          `</section>` +

          sandboxBanner +

          `<section class="vendor-grid" aria-label="Council members">` +
            VENDOR_ORDER.map(renderVendorCard).join('') +
          `</section>` +
        `</div>` +
      `</div>`
  }

  root.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]')
    if (!btn) return
    const action = btn.dataset.action
    if (action === 'rescan') refresh(true)
    else if (action === 'check-all') runPrecheck()
    else if (action === 'check' && btn.dataset.vendor) runPrecheck([btn.dataset.vendor])
    else if (action === 'login' && btn.dataset.vendor) handleLogin(btn.dataset.vendor)
    else if (action === 'ack-sandbox') handleAckSandbox()
  })

  connectEvents()
  render()

  return {
    refresh,
    runPrecheck,
    setInitialStatus(data) {
      if (!data) return
      const norm = normalizeStatus(data)
      state.status = norm
      state.precheck = { ...(norm.precheck || {}) }
      state.loading = false
      render()
    },
    getStatus() {
      return state.status ? { ...state.status, precheck: { ...state.precheck } } : null
    },
    destroy() {
      sse?.close()
      window.removeEventListener('focus', onWindowFocus)
    },
  }
}
