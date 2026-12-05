import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { startServer } from '../src/serve.js'
import { VENDOR_META, inspectRepo, listDirs, defaultTestCmd, loadUiState, saveUiState } from '../src/setup.js'

const tmpDirs = []
const prevEnv = {
  STYX_FAKE: process.env.STYX_FAKE,
  STYX_UI_STATE: process.env.STYX_UI_STATE,
  STYX_FAKE_APPROVE_R1: process.env.STYX_FAKE_APPROVE_R1,
}

function mkTmp(prefix = 'styx-serve-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function mkGitRepo() {
  const dir = mkTmp('styx-serve-repo-')
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir })
  fs.writeFileSync(path.join(dir, 'README.md'), '# test repo\n')
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }, null, 2),
  )
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'init'], { cwd: dir })
  return fs.realpathSync(dir)
}

function rawRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

function openSseClient({ port, reqPath, headers = {} }) {
  const events = []
  let resolveReady
  let resolveEnd
  const ready = new Promise((r) => { resolveReady = r })
  const ended = new Promise((r) => { resolveEnd = r })
  const waiters = []

  const notify = () => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i]
      const found = events.find(w.pred)
      if (found) {
        waiters.splice(i, 1)
        clearTimeout(w.timer)
        w.resolve(found)
      }
    }
  }

  let buf = ''
  let resRef = null
  const req = http.request({
    host: '127.0.0.1',
    port,
    method: 'GET',
    path: reqPath,
    headers,
  }, (res) => {
    resRef = res
    res.setEncoding('utf8')
    resolveReady({ status: res.statusCode, headers: res.headers })
    res.on('data', (chunk) => {
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        if (!frame.trim() || frame.startsWith(':')) continue
        let id = null
        let event = 'message'
        const dataLines = []
        for (const line of frame.split('\n')) {
          if (line.startsWith('id:')) id = line.slice(3).trim()
          else if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
        }
        const rawData = dataLines.join('\n')
        let data = rawData
        try { data = JSON.parse(rawData) } catch {}
        events.push({ id, event, data })
        notify()
      }
    })
    res.on('end', () => resolveEnd())
    res.on('close', () => resolveEnd())
  })
  req.on('error', () => resolveEnd())
  req.end()

  const waitFor = (pred, timeoutMs = 30000) => {
    const existing = events.find(pred)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timed out waiting for SSE event; received: ${events.map((e) => `${e.event}:${e.data?.status ?? ''}`).join(', ')}`))
      }, timeoutMs)
      waiters.push({ pred, resolve, timer })
    })
  }

  const close = () => {
    try { req.destroy() } catch {}
    try { resRef?.destroy() } catch {}
  }

  return { ready, ended, events, waitFor, close }
}

before(() => {
  process.env.STYX_FAKE = '1'
  process.env.STYX_FAKE_APPROVE_R1 = '1'
  const stateDir = mkTmp('styx-ui-state-')
  process.env.STYX_UI_STATE = path.join(stateDir, 'ui.json')
})

after(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

test('setup helpers: VENDOR_META, uiState, defaultTestCmd, inspectRepo, listDirs', () => {
  assert.equal(VENDOR_META.agy.color, '#60a5fa')
  assert.equal(VENDOR_META.agy.glyph, '◆')
  assert.equal(VENDOR_META.claude.color, '#d97757')
  assert.equal(VENDOR_META.claude.glyph, '✻')
  assert.equal(VENDOR_META.codex.color, '#34d399')
  assert.equal(VENDOR_META.codex.glyph, '◉')
  assert.equal(VENDOR_META.opencode.color, '#f472b6')
  assert.equal(VENDOR_META.opencode.glyph, '▣')
  assert.equal(VENDOR_META.claude.sandboxedNatively, true)
  assert.equal(VENDOR_META.agy.sandboxedNatively, false)

  assert.deepEqual(loadUiState(), { recentRepos: [], sandboxAcknowledged: false })
  const saved = saveUiState({ sandboxAcknowledged: true, recentRepos: ['/tmp/a', '/tmp/a', '/tmp/b'] })
  assert.equal(saved.sandboxAcknowledged, true)
  assert.deepEqual(saved.recentRepos, ['/tmp/a', '/tmp/b'])
  assert.deepEqual(loadUiState(), saved)

  const repo = mkGitRepo()
  assert.equal(defaultTestCmd(repo), 'npm install && npm test')
  const info = inspectRepo(repo)
  assert.equal(info.ok, true)
  assert.equal(info.repo, repo)
  assert.equal(info.branch, 'main')
  assert.equal(info.dirty, false)
  assert.equal(info.hasCommits, true)
  assert.equal(info.defaultTestCmd, 'npm install && npm test')

  const notGit = mkTmp('styx-not-git-')
  assert.equal(inspectRepo(notGit).ok, false)

  fs.mkdirSync(path.join(notGit, 'alpha'))
  fs.mkdirSync(path.join(notGit, 'apricot'))
  fs.mkdirSync(path.join(notGit, 'beta'))
  fs.writeFileSync(path.join(notGit, 'afile.txt'), 'hi')
  const dirs = listDirs(path.join(notGit, 'a'))
  assert.deepEqual(dirs, [path.join(notGit, 'alpha'), path.join(notGit, 'apricot')])
})

test('security middleware: auth, DNS-rebinding Host, Origin, token cookie redirect, static traversal, body limit', async () => {
  const uiDir = mkTmp('styx-ui-dir-')
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><h1>Styx UI</h1>')
  fs.writeFileSync(path.join(uiDir, 'app.js'), 'console.log("ok")')

  const srv = await startServer({ port: 0, token: 'test-secret-token-123', uiDir })
  try {
    // Missing token -> 401
    const rNoAuth = await rawRequest({ port: srv.port, reqPath: '/api/health' })
    assert.equal(rNoAuth.status, 401)
    assert.equal(rNoAuth.headers['x-content-type-options'], 'nosniff')
    assert.equal(rNoAuth.headers['referrer-policy'], 'no-referrer')
    assert.equal(rNoAuth.headers['cache-control'], 'no-store')

    // Wrong token -> 401
    const rBadAuth = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Authorization: 'Bearer wrong-token' },
    })
    assert.equal(rBadAuth.status, 401)

    // DNS-rebinding Host -> 403
    const rBadHost = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Host: 'evil.com', Authorization: `Bearer ${srv.token}` },
    })
    assert.equal(rBadHost.status, 403)

    const rSpoofHost = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Host: `127.0.0.1.evil.com:${srv.port}`, Authorization: `Bearer ${srv.token}` },
    })
    assert.equal(rSpoofHost.status, 403)

    // Cross-origin -> 403 (and never wildcard)
    const rBadOrigin = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Origin: 'http://evil.com', Authorization: `Bearer ${srv.token}` },
    })
    assert.equal(rBadOrigin.status, 403)
    assert.notEqual(rBadOrigin.headers['access-control-allow-origin'], '*')

    const rWrongPortOrigin = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Origin: 'http://127.0.0.1:9999', Authorization: `Bearer ${srv.token}` },
    })
    assert.equal(rWrongPortOrigin.status, 403)

    // Exact origin allowed
    const rGoodOrigin = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Origin: `http://127.0.0.1:${srv.port}`, Authorization: `Bearer ${srv.token}` },
    })
    assert.equal(rGoodOrigin.status, 200)
    assert.equal(rGoodOrigin.headers['access-control-allow-origin'], `http://127.0.0.1:${srv.port}`)

    // GET /?token=<valid> -> 302 redirect to / with HttpOnly SameSite=Strict cookie
    const rCookie = await rawRequest({ port: srv.port, reqPath: `/?token=${srv.token}` })
    assert.equal(rCookie.status, 302)
    assert.equal(rCookie.headers.location, '/')
    const setCookie = String(rCookie.headers['set-cookie'] || '')
    assert.match(setCookie, /styx_token=test-secret-token-123/)
    assert.match(setCookie, /HttpOnly/i)
    assert.match(setCookie, /SameSite=Strict/i)

    // Cookie works for /api/health
    const rWithCookie = await rawRequest({
      port: srv.port,
      reqPath: '/api/health',
      headers: { Cookie: `styx_token=${srv.token}` },
    })
    assert.equal(rWithCookie.status, 200)
    assert.equal(rWithCookie.json.ok, true)

    // Static serving & SPA fallback & traversal rejection
    const rStatic = await rawRequest({ port: srv.port, reqPath: '/app.js' })
    assert.equal(rStatic.status, 200)
    assert.match(rStatic.headers['content-type'], /javascript/)
    assert.equal(rStatic.text, 'console.log("ok")')

    const rFallback = await rawRequest({ port: srv.port, reqPath: '/build/sessions/123' })
    assert.equal(rFallback.status, 200)
    assert.match(rFallback.text, /Styx UI/)

    const rTraversal = await rawRequest({ port: srv.port, reqPath: '/..%2f..%2fetc/passwd' })
    assert.equal(rTraversal.status, 403)

    // Oversized body (> 1 MiB) -> 413
    const bigBody = JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 128) })
    const rBig = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/setup/ack-sandbox',
      headers: {
        Authorization: `Bearer ${srv.token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bigBody),
      },
      body: bigBody,
    })
    assert.equal(rBig.status, 413)
  } finally {
    await srv.close()
  }
})

test('health, setup status/precheck/events, and repo inspect endpoints', async () => {
  const repo = mkGitRepo()
  const srv = await startServer({ port: 0, defaultRepo: repo })
  const auth = { Authorization: `Bearer ${srv.token}` }

  try {
    const health = await rawRequest({ port: srv.port, reqPath: '/api/health', headers: auth })
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.version, '0.1.0')
    assert.equal(health.json.defaultRepo, repo)
    assert.deepEqual(health.json.activeSessions, [])

    const status = await rawRequest({ port: srv.port, reqPath: '/api/setup/status', headers: auth })
    assert.equal(status.status, 200)
    assert.equal(status.json.node.ok, true)
    assert.equal(status.json.git.ok, true)
    assert.ok(Array.isArray(status.json.vendors))
    assert.equal(status.json.vendors.length, 4)

    const ack = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/setup/ack-sandbox',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ acknowledged: true }),
    })
    assert.equal(ack.status, 200)
    assert.equal(ack.json.uiState.sandboxAcknowledged, true)

    // Subscribe to setup SSE before running precheck
    const sse = openSseClient({ port: srv.port, reqPath: `/api/setup/events?token=${srv.token}` })
    try {
      const rReady = await sse.ready
      assert.equal(rReady.status, 200)

      const pre = await rawRequest({
        port: srv.port,
        method: 'POST',
        reqPath: '/api/setup/precheck',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ vendors: ['agy', 'claude'] }),
      })
      assert.equal(pre.status, 200)
      assert.equal(pre.json.ok, true)
      assert.deepEqual(pre.json.bad, {})
      assert.equal(pre.json.results.agy.state, 'ready')
      assert.equal(pre.json.results.claude.state, 'ready')

      const evAgy = await sse.waitFor((e) => e.event === 'precheck' && e.data?.vendor === 'agy' && e.data?.state === 'ready')
      assert.equal(evAgy.data.state, 'ready')
    } finally {
      sse.close()
    }

    const inspect = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/repos/inspect',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: repo }),
    })
    assert.equal(inspect.status, 200)
    assert.equal(inspect.json.ok, true)
    assert.equal(inspect.json.repo, repo)
    assert.equal(inspect.json.branch, 'main')
    assert.deepEqual(inspect.json.sessions, [])
    assert.equal(inspect.json.activeSessionId, null)

    const repos = await rawRequest({ port: srv.port, reqPath: '/api/repos', headers: auth })
    assert.equal(repos.status, 200)
    assert.equal(repos.json.defaultRepo, repo)
    assert.ok(repos.json.recentRepos.includes(repo))
  } finally {
    await srv.close()
  }
})

test('full Build lifecycle over HTTP + SSE: plan approval, session-end, diff, export, cleanup', async () => {
  const repo = mkGitRepo()
  const srv = await startServer({ port: 0, defaultRepo: repo })
  const auth = { Authorization: `Bearer ${srv.token}` }

  try {
    const start = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/sessions',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'Build a tiny API with a web page and tests',
        repo,
        leader: 'claude',
        vendors: ['agy', 'claude', 'codex'],
        autoApprove: true,
        yes: false,
        testCmd: 'test -f api/server.js && test -f web/index.html && test -f tests/api.test.js',
      }),
    })
    assert.equal(start.status, 201)
    const { id, streamUrl } = start.json
    assert.ok(id)
    assert.equal(streamUrl, `/api/sessions/${id}/events`)

    // Duplicate active session on same repo -> 409
    const dup = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/sessions',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Second goal', repo, leader: 'claude', vendors: ['claude'] }),
    })
    assert.equal(dup.status, 409)

    // Cleanup while active -> 409
    const cleanBusy = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/cleanup',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo }),
    })
    assert.equal(cleanBusy.status, 409)

    // Connect SSE and wait for plan pending-approval
    const sse = openSseClient({ port: srv.port, reqPath: `${streamUrl}?token=${srv.token}` })
    try {
      const rReady = await sse.ready
      assert.equal(rReady.status, 200)

      const planEv = await sse.waitFor((e) => e.event === 'plan' && e.data?.status === 'pending-approval')
      assert.ok(planEv.data.plan)
      assert.ok(planEv.data.sectors)

      // Live snapshot shows awaiting-plan
      const snap = await rawRequest({ port: srv.port, reqPath: `/api/sessions/${id}`, headers: auth })
      assert.equal(snap.status, 200)
      assert.equal(snap.json.status, 'awaiting-plan')
      assert.ok(snap.json.pendingPlan)

      // Approve plan
      const approve = await rawRequest({
        port: srv.port,
        method: 'POST',
        reqPath: `/api/sessions/${id}/plan`,
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'accept' }),
      })
      assert.equal(approve.status, 200)
      assert.equal(approve.json.ok, true)

      // Wait for session-end (approved) and SSE close
      const endEv = await sse.waitFor((e) => e.event === 'session-end')
      assert.equal(endEv.data.status, 'approved')
      assert.equal(endEv.data.ok, true)
      await sse.ended

      // Verify replay with ?after=<seq> skips earlier events and still replays session-end then closes
      const endSeq = Number(endEv.id)
      const replaySse = openSseClient({ port: srv.port, reqPath: `${streamUrl}?after=${endSeq - 1}&token=${srv.token}` })
      try {
        const rReplay = await replaySse.ready
        assert.equal(rReplay.status, 200)
        const replayedEnd = await replaySse.waitFor((e) => e.event === 'session-end')
        assert.equal(Number(replayedEnd.id), endSeq)
        await replaySse.ended
        assert.equal(replaySse.events.every((e) => Number(e.id) > endSeq - 1), true)
      } finally {
        replaySse.close()
      }
    } finally {
      sse.close()
    }

    // List sessions and get persisted detail
    const list = await rawRequest({ port: srv.port, reqPath: `/api/sessions?repo=${encodeURIComponent(repo)}`, headers: auth })
    assert.equal(list.status, 200)
    assert.equal(list.json.sessions.length, 1)
    assert.equal(list.json.sessions[0].id, id)
    assert.equal(list.json.sessions[0].status, 'approved')

    const detail = await rawRequest({ port: srv.port, reqPath: `/api/sessions/${id}?repo=${encodeURIComponent(repo)}`, headers: auth })
    assert.equal(detail.status, 200)
    assert.equal(detail.json.status, 'approved')
    assert.equal(detail.json.hasResult, true)

    // Diff
    const diff = await rawRequest({ port: srv.port, reqPath: `/api/sessions/${id}/diff?repo=${encodeURIComponent(repo)}`, headers: auth })
    assert.equal(diff.status, 200)
    assert.ok(diff.json.files.some((f) => f.path === 'api/server.js'))
    assert.ok(diff.json.files.some((f) => f.path === 'web/index.html'))
    assert.ok(diff.json.files.some((f) => f.path === 'tests/api.test.js'))
    assert.match(diff.json.patch, /api\/server\.js/)

    // Export writes files cleanly into repo
    const exp = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: `/api/sessions/${id}/export`,
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo }),
    })
    assert.equal(exp.status, 200)
    assert.equal(exp.json.ok, true)
    assert.equal(fs.existsSync(path.join(repo, 'api/server.js')), true)
    assert.equal(fs.existsSync(path.join(repo, 'web/index.html')), true)
    assert.equal(fs.existsSync(path.join(repo, 'tests/api.test.js')), true)

    // Cleanup succeeds once session is done
    const clean = await rawRequest({
      port: srv.port,
      method: 'POST',
      reqPath: '/api/cleanup',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo }),
    })
    assert.equal(clean.status, 200)
    assert.equal(clean.json.ok, true)
    assert.ok(clean.json.deletedBranches.length > 0)
  } finally {
    await srv.close()
  }
})

test('full Ask lifecycle over HTTP + SSE: meta, POST /api/ask, ask.done, threads CRUD', async () => {
  const askDir = mkTmp('styx-ask-db-')
  const askDbPath = path.join(askDir, 'ask.db')
  const srv = await startServer({ port: 0, askDbPath })
  const auth = { Authorization: `Bearer ${srv.token}` }

  try {
    const meta = await rawRequest({ port: srv.port, reqPath: '/api/ask/meta', headers: auth })
    assert.equal(meta.status, 200)
    assert.equal(meta.json.vendors.length, 4)
    assert.ok(meta.json.defaultLeader)

    const sse = openSseClient({ port: srv.port, reqPath: `/api/ask/events?token=${srv.token}` })
    let threadId
    try {
      const rReady = await sse.ready
      assert.equal(rReady.status, 200)

      const started = await rawRequest({
        port: srv.port,
        method: 'POST',
        reqPath: '/api/ask',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'Should we use SQLite or Postgres for a local CLI tool?',
          vendors: ['agy', 'claude', 'codex'],
          leader: 'claude',
        }),
      })
      assert.equal(started.status, 202)
      assert.ok(started.json.threadId)
      assert.ok(started.json.turnId)
      threadId = started.json.threadId

      const doneEv = await sse.waitFor((e) => e.event === 'ask.done' && e.data?.turnId === started.json.turnId)
      assert.equal(doneEv.data.threadId, threadId)
      assert.equal(doneEv.data.turn.status, 'done')
      assert.match(doneEv.data.turn.synthesis.answer, /Consensus/)
    } finally {
      sse.close()
    }

    const list = await rawRequest({ port: srv.port, reqPath: '/api/ask/threads', headers: auth })
    assert.equal(list.status, 200)
    assert.equal(list.json.threads.length, 1)
    assert.equal(list.json.threads[0].id, threadId)

    const thread = await rawRequest({ port: srv.port, reqPath: `/api/ask/threads/${threadId}`, headers: auth })
    assert.equal(thread.status, 200)
    assert.equal(thread.json.thread.id, threadId)
    assert.equal(thread.json.turns.length, 1)
    assert.equal(thread.json.turns[0].status, 'done')

    const del = await rawRequest({
      port: srv.port,
      method: 'DELETE',
      reqPath: `/api/ask/threads/${threadId}`,
      headers: auth,
    })
    assert.equal(del.status, 200)
    assert.equal(del.json.ok, true)

    const afterDel = await rawRequest({ port: srv.port, reqPath: `/api/ask/threads/${threadId}`, headers: auth })
    assert.equal(afterDel.status, 404)
  } finally {
    await srv.close()
  }
})

test('the serve token is taken out of process.env so agents cannot inherit it', async () => {
  process.env.STYX_SERVE_TOKEN = 'env-token-xyz'
  const srv = await startServer({ port: 0 })
  try {
    assert.equal(srv.token, 'env-token-xyz')
    assert.equal(process.env.STYX_SERVE_TOKEN, undefined)
  } finally {
    await srv.close()
  }
})

test('POST /api/shutdown cleanly stops the server', async () => {
  const srv = await startServer({ port: 0 })
  const closed = new Promise((resolve) => srv.server.once('close', resolve))

  const res = await rawRequest({
    port: srv.port,
    method: 'POST',
    reqPath: '/api/shutdown',
    headers: { Authorization: `Bearer ${srv.token}` },
  })
  assert.equal(res.status, 200)
  assert.equal(res.json.ok, true)

  await closed
  assert.equal(srv.server.listening, false)
})

test('end-to-end: Electron server launcher boots real `styx serve --json`, serves web UI with CSP, and `styx ask --json` works', async () => {
  const { startStyxServer } = await import('../desktop/lib/server.js')
  const { isSafeExternalUrl } = await import('../desktop/lib/security.js')
  const { renderMarkdown } = await import('../src/web/markdown.js')
  const { fileURLToPath } = await import('node:url')
  const { spawnSync } = await import('node:child_process')

  // Review regression checks: security trailing dot + IPv4-mapped unspecified, markdown link escaping
  assert.equal(isSafeExternalUrl('http://localhost.:4731/'), false)
  assert.equal(isSafeExternalUrl('http://[::ffff:0.0.0.0]:4731/'), false)
  const mdHtml = renderMarkdown('See [click](https://example.com/*foo) and https://example.com/a.html.')
  assert.match(mdHtml, /href="https:\/\/example\.com\/\*foo"/)
  assert.doesNotMatch(mdHtml, /href="[^"]*<em>/)
  assert.match(mdHtml, /href="https:\/\/example\.com\/a\.html"[^>]*>https:\/\/example\.com\/a\.html<\/a>\./)

  // Real CLI `styx ask --json`
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const askDb = path.join(mkTmp('styx-cli-ask-'), 'ask.db')
  const askRes = spawnSync(process.execPath, ['--no-warnings', bin, 'ask', 'Which DB?', '--vendors', 'agy,claude', '--quick', '--json'], {
    encoding: 'utf8',
    timeout: 30e3,
    env: { ...process.env, STYX_FAKE: '1', STYX_ASK_DB: askDb },
  })
  assert.equal(askRes.status, 0, askRes.stdout + askRes.stderr)
  const parsed = JSON.parse(askRes.stdout)
  assert.equal(parsed.status, 'done')
  assert.ok(parsed.synthesis?.answer)

  // Real Electron launcher -> `bin/styx.js serve --host 127.0.0.1 --port 0 --json` -> real src/web/index.html
  const handle = await startStyxServer({
    nodeBin: process.execPath,
    styxBin: bin,
    env: { ...process.env, STYX_FAKE: '1', STYX_ASK_DB: askDb },
    timeoutMs: 10000,
  })
  try {
    const html = await rawRequest({ port: handle.port, reqPath: '/' })
    assert.equal(html.status, 200)
    assert.match(html.text, /Styx/)
    assert.match(String(html.headers['content-security-policy'] || ''), /default-src 'self'/)
    assert.equal(html.headers['x-frame-options'], 'DENY')

    const health = await rawRequest({
      port: handle.port,
      reqPath: '/api/health',
      headers: { Authorization: `Bearer ${handle.token}` },
    })
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
  } finally {
    await handle.shutdown()
  }
})
