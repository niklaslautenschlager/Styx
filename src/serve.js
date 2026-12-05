// Local HTTP + SSE server for Styx (`styx serve`): Build council, Ask council, Setup, and Repo inspection.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { VENDORS, installed } from './util.js'
import { openAskDb } from './db.js'
import { createSession, precheck, councilDir } from './run.js'
import { ask, listThreads, getThread, deleteThread, latestThreadId } from './ask.js'
import {
  listSessions,
  getSessionDetail,
  getSessionDiff,
  applyExport,
  applyMerge,
  createPrAsync,
  runCleanup,
} from './commands.js'
import {
  VENDOR_META,
  loadUiState,
  saveUiState,
  recordRecentRepo,
  inspectSystem,
  inspectRepo,
  listDirs,
  listOpenCodeModels,
} from './setup.js'

const SRC = path.dirname(fileURLToPath(import.meta.url))
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB
const KEEPALIVE_MS = 15_000
const MAX_SESSION_HISTORY = 50
const MAX_ASK_RING = 2000

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

function timingSafeMatch(candidate, expected) {
  if (typeof candidate !== 'string' || !candidate || typeof expected !== 'string' || !expected) return false
  const a = Buffer.from(candidate, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function parseCookies(header) {
  const out = {}
  if (!header || typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim()
    const v = part.slice(idx + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function extractToken(req, url) {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && /^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, '').trim()
  }
  const cookies = parseCookies(req.headers.cookie)
  if (cookies.styx_token) return cookies.styx_token
  const q = url.searchParams.get('token')
  if (q) return q
  return ''
}

function safeDecode(s) {
  try { return decodeURIComponent(s) } catch {
    const err = new Error('malformed path parameter')
    err.status = 400
    throw err
  }
}

function validateEffort(effort) {
  if (effort === undefined || effort === null || effort === '') return undefined
  if (typeof effort === 'string') return effort.trim() || undefined
  if (typeof effort === 'object' && !Array.isArray(effort)) {
    const out = {}
    for (const [k, v] of Object.entries(effort)) {
      if (!VENDORS.includes(k)) continue
      if (typeof v === 'string' && v.trim()) out[k] = v.trim()
    }
    return Object.keys(out).length ? out : undefined
  }
  const err = new Error('effort must be a string or vendor map of strings')
  err.status = 400
  throw err
}

function baseHeaders(isApi, allowedOrigin) {
  const h = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  }
  if (isApi) h['Cache-Control'] = 'no-store'
  else h['Content-Security-Policy'] = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"
  if (allowedOrigin) {
    h['Access-Control-Allow-Origin'] = allowedOrigin
    h['Vary'] = 'Origin'
  }
  return h
}

function sendJson(res, status, data, { isApi = true, allowedOrigin = null, extraHeaders = {} } = {}) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    ...baseHeaders(isApi, allowedOrigin),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false

    const fail = (status, message) => {
      if (done) return
      done = true
      const err = new Error(message)
      err.status = status
      reject(err)
    }

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        fail(413, 'request body too large')
        return
      }
      chunks.push(chunk)
    })

    req.on('end', () => {
      if (done) return
      done = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object')
          err.status = 400
          return reject(err)
        }
        resolve(parsed)
      } catch {
        const err = new Error('invalid JSON body')
        err.status = 400
        reject(err)
      }
    })

    req.on('error', (e) => fail(400, e.message))
  })
}

function resolveRepo(candidate, fallback) {
  const raw = candidate || fallback
  if (!raw || typeof raw !== 'string') {
    const err = new Error('repo is required')
    err.status = 400
    throw err
  }
  try {
    return councilDir(raw).repo
  } catch {
    const err = new Error(`not a git repository: ${raw}`)
    err.status = 400
    throw err
  }
}

export async function startServer({
  host = '127.0.0.1',
  port = 4731,
  token = process.env.STYX_SERVE_TOKEN || crypto.randomBytes(32).toString('hex'),
  defaultRepo = null,
  uiDir = path.join(SRC, 'web'),
  askDbPath = null,
} = {}) {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`styx serve only binds to loopback (127.0.0.1 or localhost), got ${host}`)
  }
  // Agents and test commands inherit process.env; with the token they could approve their own visas over loopback.
  delete process.env.STYX_SERVE_TOKEN

  let resolvedDefaultRepo = null
  if (defaultRepo) {
    try { resolvedDefaultRepo = councilDir(defaultRepo).repo } catch { resolvedDefaultRepo = defaultRepo }
  }

  const activeSessions = new Map() // sessionId -> { controller, repo, ended, earlyEndEvent, waiters }
  const activeRepoSessions = new Map() // repo -> sessionId
  const sessionHistory = new Map() // sessionId -> { controller, repo, ended, earlyEndEvent, waiters }
  const precheckCache = {} // vendor -> { vendor, state, reason?, durationMs?, checkedAt? }
  const setupSseClients = new Set() // Set<(ev) => void>
  const askSseClients = new Set() // Set<(ev, seq) => void>
  const askRing = [] // { seq, ev }
  let askSeq = 0
  const activeAsks = new Map() // turnId -> { abortController, threadId, promise }
  const activePrechecks = new Set() // Set<AbortController>
  const allSseCleanups = new Set()

  let actualPort = port
  let closing = false
  let closePromise = null

  const broadcastSetup = (ev) => {
    for (const send of [...setupSseClients]) {
      try { send(ev) } catch {}
    }
  }

  const broadcastAsk = (ev) => {
    const seq = ++askSeq
    const item = { seq, ev }
    askRing.push(item)
    if (askRing.length > MAX_ASK_RING) askRing.shift()
    for (const send of [...askSseClients]) {
      try { send(ev, seq) } catch {}
    }
  }

  const openSse = (req, res, allowedOrigin) => {
    res.writeHead(200, {
      ...baseHeaders(true, allowedOrigin),
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders?.()
    res.write(': connected\n\n')
    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        try { res.write(': keepalive\n\n') } catch {}
      }
    }, KEEPALIVE_MS)
    keepalive.unref?.()
    return keepalive
  }

  const rememberSession = (id, entry) => {
    sessionHistory.set(id, entry)
    if (sessionHistory.size > MAX_SESSION_HISTORY) {
      const oldest = sessionHistory.keys().next().value
      if (oldest && !activeSessions.has(oldest)) sessionHistory.delete(oldest)
    }
  }

  const stopAllWork = () => {
    for (const entry of activeSessions.values()) {
      try { entry.controller.stop() } catch {}
    }
    for (const entry of activeAsks.values()) {
      try { entry.abortController.abort() } catch {}
    }
    for (const ac of activePrechecks) {
      try { ac.abort() } catch {}
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Host validation (DNS-rebinding protection)
      const hostHeader = req.headers.host
      if (!hostHeader || !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader)) {
        return sendJson(res, 403, { error: 'forbidden host' })
      }

      // 2. Origin validation (CSRF / cross-origin protection)
      let allowedOrigin = null
      const origin = req.headers.origin
      if (origin !== undefined) {
        const validOrigins = new Set([
          `http://127.0.0.1:${actualPort}`,
          `http://localhost:${actualPort}`,
          ...(actualPort === 80 ? ['http://127.0.0.1', 'http://localhost'] : []),
        ])
        if (!validOrigins.has(origin)) {
          return sendJson(res, 403, { error: 'forbidden origin' })
        }
        allowedOrigin = origin
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          ...baseHeaders(true, allowedOrigin),
          ...(allowedOrigin ? {
            'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          } : {}),
        })
        return res.end()
      }

      const rawUrl = req.url || '/'
      let url
      try {
        url = new URL(rawUrl, `http://${hostHeader}`)
      } catch {
        return sendJson(res, 400, { error: 'malformed URL' }, { allowedOrigin })
      }
      const pathname = url.pathname
      const method = req.method || 'GET'
      const isApi = pathname === '/api' || pathname.startsWith('/api/')

      // 3. Static UI + token cookie exchange (non-/api/)
      if (!isApi) {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendJson(res, 405, { error: 'method not allowed' }, { isApi: false, allowedOrigin })
        }
        // GET /?token=<valid> -> set HttpOnly SameSite=Strict cookie and 302 redirect to /
        if (pathname === '/' && url.searchParams.has('token')) {
          const candidate = url.searchParams.get('token') || ''
          if (!timingSafeMatch(candidate, token)) {
            return sendJson(res, 401, { error: 'unauthorized' }, { isApi: true, allowedOrigin })
          }
          res.writeHead(302, {
            ...baseHeaders(true, allowedOrigin),
            'Set-Cookie': `styx_token=${token}; HttpOnly; SameSite=Strict; Path=/`,
            Location: '/',
          })
          return res.end()
        }

        const rawPathPart = rawUrl.split('?')[0]
        let decodedPath
        try {
          decodedPath = decodeURIComponent(rawPathPart)
        } catch {
          return sendJson(res, 400, { error: 'malformed path' }, { isApi: false, allowedOrigin })
        }
        if (decodedPath.includes('\0')) {
          return sendJson(res, 403, { error: 'forbidden' }, { isApi: false, allowedOrigin })
        }

        const uiRoot = path.resolve(uiDir)
        const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '')
        const candidateFile = path.resolve(uiRoot, rel)
        if (candidateFile !== uiRoot && !candidateFile.startsWith(uiRoot + path.sep)) {
          return sendJson(res, 403, { error: 'forbidden' }, { isApi: false, allowedOrigin })
        }

        const serveFile = (filePath) => {
          let realRoot, realFile
          try {
            realRoot = fs.realpathSync(uiRoot)
            realFile = fs.realpathSync(filePath)
          } catch {
            return false
          }
          if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
            sendJson(res, 403, { error: 'forbidden' }, { isApi: false, allowedOrigin })
            return true
          }
          let stat
          try { stat = fs.statSync(realFile) } catch { return false }
          if (!stat.isFile()) return false
          const ext = path.extname(realFile).toLowerCase()
          const ct = MIME[ext] || 'application/octet-stream'
          const data = fs.readFileSync(realFile)
          res.writeHead(200, {
            ...baseHeaders(false, allowedOrigin),
            'Content-Type': ct,
            'Content-Length': data.length,
          })
          if (method === 'HEAD') res.end()
          else res.end(data)
          return true
        }

        if (serveFile(candidateFile)) return
        const indexHtml = path.join(uiRoot, 'index.html')
        if (serveFile(indexHtml)) return
        return sendJson(res, 404, { error: 'not found' }, { isApi: false, allowedOrigin })
      }

      // 4. Auth check for all /api/* routes
      const supplied = extractToken(req, url)
      if (!timingSafeMatch(supplied, token)) {
        return sendJson(res, 401, { error: 'unauthorized' }, { allowedOrigin })
      }

      const ok = (data, status = 200, extraHeaders = {}) => sendJson(res, status, data, { allowedOrigin, extraHeaders })
      const fail = (status, error, extra = {}) => sendJson(res, status, { error, ...extra }, { allowedOrigin })

      // --- Health & Shutdown ---
      if (method === 'GET' && pathname === '/api/health') {
        return ok({
          ok: true,
          version: '0.1.0',
          node: process.versions.node,
          platform: process.platform,
          defaultRepo: resolvedDefaultRepo,
          activeSessions: [...activeSessions.keys()],
        })
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        stopAllWork()
        let scheduled = false
        const triggerClose = () => {
          if (scheduled) return
          scheduled = true
          setImmediate(() => { close().catch(() => {}) })
        }
        res.once('finish', triggerClose)
        res.once('close', triggerClose)
        return ok({ ok: true }, 200, { Connection: 'close' })
      }

      // --- Setup ---
      if (method === 'GET' && pathname === '/api/setup/status') {
        const [system, uiState] = await Promise.all([inspectSystem(), Promise.resolve(loadUiState())])
        return ok({ ...system, uiState, precheck: { ...precheckCache } })
      }

      if (method === 'POST' && pathname === '/api/setup/precheck') {
        const body = await readJsonBody(req)
        const vendors = Array.isArray(body.vendors) && body.vendors.length
          ? body.vendors.map((v) => String(v).trim()).filter(Boolean)
          : VENDORS.filter(installed)
        if (vendors.some((v) => !VENDORS.includes(v))) {
          return fail(400, `vendors must be from: ${VENDORS.join(', ')}`)
        }
        if (!vendors.length) {
          return ok({ ok: true, bad: {}, results: {} })
        }
        for (const v of vendors) {
          precheckCache[v] = { vendor: v, state: 'checking' }
          broadcastSetup({ type: 'precheck', vendor: v, state: 'checking' })
        }
        const results = {}
        const precheckAbort = new AbortController()
        activePrechecks.add(precheckAbort)
        let bad
        try {
          bad = await precheck(vendors, {
            effort: validateEffort(body.effort),
            opencodeModel: body.opencodeModel ? String(body.opencodeModel) : undefined,
            signal: precheckAbort.signal,
            emit: () => {},
            onResult: (vendor, r) => {
              const entry = {
                vendor,
                state: r.ok ? 'ready' : 'failed',
                ...(r.reason ? { reason: r.reason } : {}),
                durationMs: r.durationMs,
                checkedAt: Date.now(),
              }
              precheckCache[vendor] = entry
              results[vendor] = entry
              broadcastSetup({ type: 'precheck', ...entry })
            },
          })
        } finally {
          activePrechecks.delete(precheckAbort)
        }
        return ok({ ok: Object.keys(bad).length === 0, bad, results })
      }

      if (method === 'GET' && pathname === '/api/setup/events') {
        const keepalive = openSse(req, res, allowedOrigin)
        const send = (ev) => {
          if (res.writableEnded) return
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        let closed = false
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(keepalive)
          setupSseClients.delete(send)
          allSseCleanups.delete(cleanup)
          if (!res.writableEnded) res.end()
        }
        setupSseClients.add(send)
        allSseCleanups.add(cleanup)
        req.once('close', cleanup)
        res.once('close', cleanup)
        return
      }

      if (method === 'POST' && pathname === '/api/setup/ack-sandbox') {
        const body = await readJsonBody(req)
        const uiState = saveUiState({ sandboxAcknowledged: Boolean(body.acknowledged ?? true) })
        return ok({ ok: true, uiState })
      }

      if (method === 'GET' && pathname === '/api/vendors/opencode/models') {
        const models = await listOpenCodeModels()
        return ok({ models })
      }

      // --- Repos & FS ---
      if (method === 'GET' && pathname === '/api/repos') {
        const uiState = loadUiState()
        return ok({ defaultRepo: resolvedDefaultRepo, recentRepos: uiState.recentRepos })
      }

      if (method === 'POST' && pathname === '/api/repos/inspect') {
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string' || !body.path.trim()) {
          return fail(400, 'path is required', { ok: false })
        }
        const info = inspectRepo(body.path)
        if (!info.ok) return ok(info)
        try { recordRecentRepo(info.repo) } catch {}
        const sessions = listSessions(info.repo)
        const activeSessionId = activeRepoSessions.get(info.repo) ?? null
        return ok({ ...info, sessions, activeSessionId })
      }

      if (method === 'GET' && pathname === '/api/fs/dirs') {
        const prefix = url.searchParams.get('prefix') || ''
        return ok({ dirs: listDirs(prefix) })
      }

      // --- Build Sessions ---
      if (method === 'GET' && pathname === '/api/sessions') {
        const repo = resolveRepo(url.searchParams.get('repo'), resolvedDefaultRepo)
        const limitRaw = Number(url.searchParams.get('limit'))
        const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 20
        const sessions = listSessions(repo, limit)
        const activeSessionId = activeRepoSessions.get(repo) ?? null
        return ok({ repo, sessions, activeSessionId })
      }

      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req)
        const goal = typeof body.goal === 'string' ? body.goal.trim() : ''
        if (!goal) return fail(400, 'goal is required')
        const repo = resolveRepo(body.repo, resolvedDefaultRepo)
        if (activeRepoSessions.has(repo)) {
          return fail(409, 'repo already has an active session', { activeSessionId: activeRepoSessions.get(repo) })
        }
        const vendors = Array.isArray(body.vendors) && body.vendors.length
          ? [...new Set(body.vendors.map((v) => String(v).trim()).filter(Boolean))]
          : VENDORS.filter(installed)
        if (!vendors.length || vendors.some((v) => !VENDORS.includes(v))) {
          return fail(400, `vendors must be non-empty subset of: ${VENDORS.join(', ')}`)
        }
        const leader = body.leader ? String(body.leader).trim() : (vendors.includes('claude') ? 'claude' : vendors[0])
        if (!vendors.includes(leader)) {
          return fail(400, 'leader must be one of the selected vendors')
        }
        const maxReworks = body.maxReworks === undefined ? 3 : Number(body.maxReworks)
        if (!Number.isInteger(maxReworks) || maxReworks < 0) {
          return fail(400, 'maxReworks must be a non-negative integer')
        }
        const effort = validateEffort(body.effort)

        const controller = createSession(goal, {
          leader,
          vendors,
          testCmd: body.testCmd ? String(body.testCmd) : undefined,
          maxReworks,
          autoApprove: Boolean(body.autoApprove),
          checked: Boolean(body.checked),
          from: body.from ? String(body.from) : undefined,
          includeUncommitted: Boolean(body.includeUncommitted),
          effort,
          opencodeModel: body.opencodeModel ? String(body.opencodeModel) : undefined,
          yes: Boolean(body.yes),
          cwd: repo,
          interactive: false,
          attachTerminal: false,
          awaitPlanApproval: !body.yes,
        })

        const entry = {
          controller,
          repo,
          ended: false,
          earlyEndEvent: null,
          earlyEndWaiters: new Set(),
        }
        const unsubWatch = controller.subscribe((ev) => {
          if (ev.type === 'session-end') entry.ended = true
        })

        activeSessions.set(controller.id, entry)
        activeRepoSessions.set(repo, controller.id)
        rememberSession(controller.id, entry)
        try { recordRecentRepo(repo) } catch {}

        controller.promise
          .catch((err) => {
            if (!entry.ended) {
              const snap = controller.getSnapshot()
              entry.ended = true
              entry.earlyEndEvent = {
                type: 'session-end',
                session: controller.id,
                seq: (snap.lastSeq || 0) + 1,
                ts: Date.now(),
                status: 'failed',
                ok: false,
                rounds: snap.round || 0,
                error: err?.message || String(err),
              }
              for (const fn of [...entry.earlyEndWaiters]) {
                try { fn(entry.earlyEndEvent) } catch {}
              }
              entry.earlyEndWaiters.clear()
            }
          })
          .finally(() => {
            unsubWatch()
            activeSessions.delete(controller.id)
            if (activeRepoSessions.get(repo) === controller.id) {
              activeRepoSessions.delete(repo)
            }
          })

        return ok({
          id: controller.id,
          repo,
          status: 'deliberating',
          streamUrl: `/api/sessions/${controller.id}/events`,
        }, 201)
      }

      if (method === 'POST' && pathname === '/api/cleanup') {
        const body = await readJsonBody(req)
        const repo = resolveRepo(body.repo, resolvedDefaultRepo)
        if (activeRepoSessions.has(repo)) {
          return fail(409, 'cannot cleanup while a session is active in this repo', { activeSessionId: activeRepoSessions.get(repo) })
        }
        return ok(runCleanup(repo))
      }

      // Session item & sub-routes: /api/sessions/:id[/...]
      const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/)
      if (sessMatch) {
        const id = safeDecode(sessMatch[1])
        const sub = sessMatch[2] ? safeDecode(sessMatch[2]) : null
        const sub2 = sessMatch[3] ? safeDecode(sessMatch[3]) : null

        if (!sub && method === 'GET') {
          const live = activeSessions.get(id)
          if (live) return ok(live.controller.getSnapshot())
          const repo = resolveRepo(url.searchParams.get('repo') || sessionHistory.get(id)?.repo, resolvedDefaultRepo)
          const detail = getSessionDetail(repo, id)
          if (!detail) return fail(404, `session not found: ${id}`)
          return ok(detail)
        }

        if (sub === 'events' && !sub2 && method === 'GET') {
          const entry = activeSessions.get(id) || sessionHistory.get(id)
          if (!entry) return fail(404, `session not found: ${id}`)
          const afterHeader = req.headers['last-event-id']
          const afterParam = url.searchParams.get('after')
          const rawAfter = afterHeader !== undefined ? afterHeader : afterParam
          const parsedAfter = Number(rawAfter)
          const afterSeq = Number.isInteger(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0

          // If session already ended and client already saw the final seq, return 204 so EventSource stops reconnecting.
          const endSeq = entry.earlyEndEvent?.seq ?? entry.controller.getSnapshot().lastSeq
          if (entry.ended && afterSeq >= endSeq) {
            res.writeHead(204, baseHeaders(true, allowedOrigin))
            return res.end()
          }

          const keepalive = openSse(req, res, allowedOrigin)
          let closed = false
          let unsub = () => {}

          const cleanup = () => {
            if (closed) return
            closed = true
            clearInterval(keepalive)
            entry.earlyEndWaiters.delete(onEvent)
            allSseCleanups.delete(cleanup)
            unsub()
            if (!res.writableEnded) res.end()
          }

          const onEvent = (ev) => {
            if (closed || res.writableEnded) return
            res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`)
            if (ev.type === 'session-end') cleanup()
          }

          allSseCleanups.add(cleanup)
          req.once('close', cleanup)
          res.once('close', cleanup)
          unsub = entry.controller.subscribe(onEvent, { replay: true, afterSeq })
          if (closed) {
            unsub()
          } else if (entry.earlyEndEvent) {
            if (entry.earlyEndEvent.seq > afterSeq) onEvent(entry.earlyEndEvent)
            else cleanup()
          } else if (entry.ended) {
            cleanup()
          } else {
            entry.earlyEndWaiters.add(onEvent)
          }
          return
        }

        if (sub === 'stop' && !sub2 && method === 'POST') {
          const live = activeSessions.get(id)
          if (!live) return fail(404, `no active session: ${id}`)
          live.controller.stop()
          return ok({ ok: true, id })
        }

        if (sub === 'plan' && !sub2 && method === 'POST') {
          const live = activeSessions.get(id)
          if (!live) return fail(404, `no active session: ${id}`)
          const body = await readJsonBody(req)
          const r = live.controller.decidePlan(body.decision, body.note)
          if (!r.ok) return ok(r, /must be/.test(r.error) ? 400 : 409)
          return ok(r)
        }

        if (sub === 'visas' && method === 'POST') {
          const live = activeSessions.get(id)
          if (!live) return fail(404, `no active session: ${id}`)
          const body = await readJsonBody(req)
          const visaId = sub2 ?? body.visaId ?? null
          const r = live.controller.decideVisa(body.status, visaId)
          if (!r.ok) return ok(r, /must be/.test(r.error) ? 400 : 409)
          return ok(r)
        }

        if (sub === 'diff' && !sub2 && method === 'GET') {
          const repo = resolveRepo(url.searchParams.get('repo') || sessionHistory.get(id)?.repo, resolvedDefaultRepo)
          try {
            return ok(getSessionDiff(repo, id))
          } catch (e) {
            return fail(404, e.message)
          }
        }

        if (sub === 'export' && !sub2 && method === 'POST') {
          const body = await readJsonBody(req)
          const repo = resolveRepo(body.repo || sessionHistory.get(id)?.repo, resolvedDefaultRepo)
          try {
            return ok(applyExport(repo, id))
          } catch (e) {
            return fail(404, e.message, { ok: false })
          }
        }

        if (sub === 'merge' && !sub2 && method === 'POST') {
          const body = await readJsonBody(req)
          const repo = resolveRepo(body.repo || sessionHistory.get(id)?.repo, resolvedDefaultRepo)
          try {
            return ok(applyMerge(repo, id))
          } catch (e) {
            return fail(404, e.message, { ok: false })
          }
        }

        if (sub === 'pr' && !sub2 && method === 'POST') {
          const body = await readJsonBody(req)
          const repo = resolveRepo(body.repo || sessionHistory.get(id)?.repo, resolvedDefaultRepo)
          try {
            return ok(await createPrAsync(repo, id, {
              title: body.title,
              body: body.body,
              draft: Boolean(body.draft),
              base: body.base,
            }))
          } catch (e) {
            return fail(404, e.message, { ok: false })
          }
        }
      }

      // --- Ask Council ---
      const withAskDb = (fn) => {
        const db = askDbPath ? openAskDb(askDbPath) : openAskDb()
        try { return fn(db) } finally { try { db.close() } catch {} }
      }

      if (method === 'GET' && pathname === '/api/ask/meta') {
        const vendors = VENDORS.map((v) => ({ ...VENDOR_META[v], installed: installed(v) }))
        const defaultVendors = process.env.STYX_FAKE && !vendors.some((v) => v.installed)
          ? ['agy', 'claude', 'codex']
          : vendors.filter((v) => v.installed).map((v) => v.id)
        const defaultLeader = defaultVendors.includes('claude')
          ? 'claude'
          : (defaultVendors[0] ?? 'claude')
        return ok({ vendors, defaultLeader, defaultVendors, latestThreadId: withAskDb((db) => latestThreadId(db)) })
      }

      if (method === 'GET' && pathname === '/api/ask/events') {
        const afterHeader = req.headers['last-event-id']
        const afterParam = url.searchParams.get('after')
        const rawAfter = afterHeader !== undefined ? afterHeader : afterParam
        const parsedAfter = Number(rawAfter)
        const afterSeq = Number.isInteger(parsedAfter) && parsedAfter > 0 ? parsedAfter : 0

        const keepalive = openSse(req, res, allowedOrigin)
        const send = (ev, seq) => {
          if (res.writableEnded) return
          res.write(`id: ${seq}\nevent: ${ev.type || 'ask'}\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        let closed = false
        const cleanup = () => {
          if (closed) return
          closed = true
          clearInterval(keepalive)
          askSseClients.delete(send)
          allSseCleanups.delete(cleanup)
          if (!res.writableEnded) res.end()
        }
        allSseCleanups.add(cleanup)
        req.once('close', cleanup)
        res.once('close', cleanup)

        if (afterSeq > 0) {
          for (const item of askRing) {
            if (item.seq > afterSeq) send(item.ev, item.seq)
          }
        }
        askSseClients.add(send)
        return
      }

      if (method === 'GET' && pathname === '/api/ask/threads') {
        const limitRaw = Number(url.searchParams.get('limit'))
        const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50
        const threads = withAskDb((db) => listThreads(db, limit))
        return ok({ threads })
      }

      const askThreadMatch = pathname.match(/^\/api\/ask\/threads\/([^/]+)$/)
      if (askThreadMatch) {
        const id = safeDecode(askThreadMatch[1])
        if (method === 'GET') {
          const data = withAskDb((db) => getThread(db, id))
          if (!data) return fail(404, `thread not found: ${id}`)
          const { turns, ...thread } = data
          return ok({ thread, turns })
        }
        if (method === 'DELETE') {
          const deleted = withAskDb((db) => deleteThread(db, id))
          return ok({ ok: Boolean(deleted) })
        }
      }

      if (method === 'POST' && pathname === '/api/ask') {
        const body = await readJsonBody(req)
        const question = typeof body.question === 'string' ? body.question.trim() : ''
        if (!question) return fail(400, 'question is required')

        let vendors
        if (Array.isArray(body.vendors) && body.vendors.length) {
          vendors = body.vendors.map((v) => String(v).trim()).filter(Boolean)
          if (vendors.some((v) => !VENDORS.includes(v))) {
            return fail(400, `vendors must be non-empty subset of: ${VENDORS.join(', ')}`)
          }
        }
        const leader = body.leader ? String(body.leader).trim() : undefined
        if (leader && !VENDORS.includes(leader)) {
          return fail(400, `unknown leader: ${leader}`)
        }
        if (leader && vendors && !vendors.includes(leader)) {
          return fail(400, 'leader must be one of the selected vendors')
        }

        const threadId = body.threadId
          ? String(body.threadId).trim()
          : `${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}-${crypto.randomBytes(3).toString('hex')}`
        const turnId = `${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}-${crypto.randomBytes(3).toString('hex')}`
        const abortController = new AbortController()
        const trackedIds = new Set([turnId])
        activeAsks.set(turnId, { abortController, threadId })
        let sawTerminal = false

        const emit = (ev) => {
          if (ev?.type === 'ask.done' || ev?.type === 'ask.error') sawTerminal = true
          const enriched = {
            ts: Date.now(),
            threadId,
            turnId,
            ...ev,
          }
          if (enriched.turnId && !trackedIds.has(enriched.turnId)) {
            trackedIds.add(enriched.turnId)
            activeAsks.set(enriched.turnId, { abortController, threadId: enriched.threadId || threadId })
          }
          broadcastAsk(enriched)
        }

        const askEffort = validateEffort(body.effort)
        const askPromise = Promise.resolve()
          .then(() => ask(question, {
            threadId,
            turnId,
            vendors,
            leader,
            quick: Boolean(body.quick),
            skipCritique: Boolean(body.skipCritique),
            effort: askEffort,
            opencodeModel: body.opencodeModel ? String(body.opencodeModel) : undefined,
            dbPath: askDbPath || undefined,
            signal: abortController.signal,
            emit,
          }))
          .catch((err) => {
            if (!sawTerminal) {
              broadcastAsk({
                type: 'ask.error',
                ts: Date.now(),
                threadId,
                turnId,
                error: err?.message || String(err),
                aborted: abortController.signal.aborted,
              })
            }
          })
          .finally(() => {
            for (const tid of trackedIds) activeAsks.delete(tid)
          })
        activeAsks.get(turnId).promise = askPromise

        return ok({ threadId, turnId }, 202)
      }

      const askStopMatch = pathname.match(/^\/api\/ask\/([^/]+)\/stop$/)
      if (askStopMatch && method === 'POST') {
        const turnId = safeDecode(askStopMatch[1])
        const active = activeAsks.get(turnId)
        if (!active) return fail(404, `no active ask turn: ${turnId}`)
        active.abortController.abort()
        return ok({ ok: true, turnId })
      }

      return fail(404, 'not found')
    } catch (e) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      const status = Number.isInteger(e?.status) ? e.status : 500
      sendJson(res, status, { error: e?.message || 'internal server error' }, {
        extraHeaders: status === 413 ? { Connection: 'close' } : {},
      })
    }
  })

  const close = () => {
    if (closePromise) return closePromise
    closing = true
    closePromise = (async () => {
      const pendingWork = [
        ...[...activeSessions.values()].map((e) => e.controller.promise.catch(() => {})),
        ...[...new Set([...activeAsks.values()].map((e) => e.promise).filter(Boolean))],
      ]
      stopAllWork()
      for (const cleanup of [...allSseCleanups]) {
        try { cleanup() } catch {}
      }
      allSseCleanups.clear()
      setupSseClients.clear()
      askSseClients.clear()
      if (server.listening) {
        await new Promise((resolve) => {
          server.close(() => resolve())
          server.closeIdleConnections?.()
          server.closeAllConnections?.()
        })
      }
      if (pendingWork.length) {
        let timer
        await Promise.race([
          Promise.allSettled(pendingWork),
          new Promise((resolve) => { timer = setTimeout(resolve, 6000); timer.unref?.() }),
        ])
        if (timer) clearTimeout(timer)
      }
    })()
    return closePromise
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const addr = server.address()
      actualPort = typeof addr === 'object' && addr ? addr.port : port
      resolve()
    })
  })

  return {
    server,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    token,
    close,
  }
}
