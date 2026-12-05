import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseNodeVersion, isSupportedNode, hydratePath, resolveNodeBin } from '../desktop/lib/env.js'
import { isServerOrigin, isSafeExternalUrl } from '../desktop/lib/security.js'
import { LOGIN_CMDS, buildTerminalLaunch, launchLoginTerminal } from '../desktop/lib/login-terminal.js'
import { startStyxServer } from '../desktop/lib/server.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DESKTOP = path.join(ROOT, 'desktop')

const tmpDirs = []
after(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true })
})

function mkTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-desktop-test-'))
  tmpDirs.push(dir)
  return dir
}

// --- env.js ---

test('parseNodeVersion and isSupportedNode enforce >= 22.13', () => {
  assert.deepEqual(parseNodeVersion('v22.13.0'), { major: 22, minor: 13, patch: 0 })
  assert.deepEqual(parseNodeVersion('24.2.1-rc.1\n'), { major: 24, minor: 2, patch: 1 })
  assert.deepEqual(parseNodeVersion('22.13'), { major: 22, minor: 13, patch: 0 })
  assert.equal(parseNodeVersion('invalid'), null)
  assert.equal(parseNodeVersion(''), null)
  assert.equal(parseNodeVersion(null), null)

  assert.equal(isSupportedNode('v20.18.0'), false)
  assert.equal(isSupportedNode('v22.12.9'), false)
  assert.equal(isSupportedNode('v22.13.0'), true)
  assert.equal(isSupportedNode('v22.14.1'), true)
  assert.equal(isSupportedNode('v23.0.0'), true)
  assert.equal(isSupportedNode('not-a-version'), false)
})

test('hydratePath merges login shell PATH and falls back cleanly on shell failure', () => {
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: '/Users/alice' }

  const hydrated = hydratePath(baseEnv, {
    platform: 'darwin',
    readLoginPath: () => '/Users/alice/.nvm/bin:/usr/local/bin:/usr/bin',
  })
  assert.equal(baseEnv.PATH, '/usr/bin:/bin') // does not mutate input
  assert.deepEqual(hydrated.PATH.split(':'), [
    '/Users/alice/.nvm/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/opt/homebrew/bin',
    '/Users/alice/.local/bin',
  ])

  const fallback = hydratePath(baseEnv, {
    platform: 'linux',
    readLoginPath: () => { throw new Error('timeout') },
  })
  assert.deepEqual(fallback.PATH.split(':'), [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Users/alice/.local/bin',
    '/usr/bin',
    '/bin',
  ])

  const win = hydratePath({ PATH: 'C:\\Windows\\System32' }, {
    platform: 'win32',
    readLoginPath: () => { throw new Error('should not run on win32') },
  })
  assert.equal(win.PATH, 'C:\\Windows\\System32')
})

test('resolveNodeBin prioritizes STYX_NODE -> PATH -> bundled and verifies >= 22.13', () => {
  const versions = new Map([
    ['/custom/node-ok', 'v22.13.0'],
    ['/custom/node-old', 'v20.19.0'],
    ['/old/node', 'v22.12.0'],
    ['/good/node', 'v22.15.0'],
    ['/bundled/node', 'v24.0.0'],
  ])
  const fakeOpts = {
    platform: 'linux',
    isExecutable: (p) => versions.has(p),
    probeVersion: (p) => versions.get(p) ?? null,
  }

  // 1. Valid STYX_NODE wins over PATH and bundled
  assert.equal(
    resolveNodeBin({ STYX_NODE: '/custom/node-ok', PATH: '/good' }, { ...fakeOpts, bundledNode: '/bundled/node' }),
    '/custom/node-ok',
  )

  // 2. Unsupported STYX_NODE and old PATH entry are skipped in favor of supported PATH node
  assert.equal(
    resolveNodeBin({ STYX_NODE: '/custom/node-old', PATH: '/old:/good' }, { ...fakeOpts, bundledNode: '/bundled/node' }),
    '/good/node',
  )

  // 3. Falls back to optional bundled runtime path
  assert.equal(
    resolveNodeBin({ PATH: '/old' }, { ...fakeOpts, bundledNode: '/bundled/node' }),
    '/bundled/node',
  )

  // 4. Rejects when nothing meets >= 22.13
  assert.throws(
    () => resolveNodeBin({ STYX_NODE: '/custom/node-old', PATH: '/old' }, fakeOpts),
    /Node\.js >= 22\.13/,
  )

  // 5. Real runtime probe with process.execPath
  assert.equal(resolveNodeBin({ STYX_NODE: process.execPath, PATH: '' }), process.execPath)
})

// --- security.js ---

test('isServerOrigin strictly validates loopback origin and exact port', () => {
  assert.equal(isServerOrigin('http://127.0.0.1:4321', 4321), true)
  assert.equal(isServerOrigin('http://127.0.0.1:4321/?token=abc', 4321), true)
  assert.equal(isServerOrigin('http://localhost:4321/api/state', 4321), true)
  assert.equal(isServerOrigin('http://127.0.0.1:80/foo', 80), true)
  assert.equal(isServerOrigin('http://127.0.0.1/foo', 80), true)

  // Spoofed hosts, wrong ports, wrong schemes, credentials, malformed
  assert.equal(isServerOrigin('http://127.0.0.1.evil.com:4321/', 4321), false)
  assert.equal(isServerOrigin('http://localhost.evil.com:4321/', 4321), false)
  assert.equal(isServerOrigin('http://127.0.0.1:4322/', 4321), false)
  assert.equal(isServerOrigin('https://127.0.0.1:4321/', 4321), false)
  assert.equal(isServerOrigin('http://user@127.0.0.1:4321/', 4321), false)
  assert.equal(isServerOrigin('http://127.0.0.1:4321@evil.com/', 4321), false)
  assert.equal(isServerOrigin('http://[::1]:4321/', 4321), false)
  assert.equal(isServerOrigin('http://0.0.0.0:4321/', 4321), false)
  assert.equal(isServerOrigin('file:///etc/passwd', 4321), false)
  assert.equal(isServerOrigin('not a url', 4321), false)
  assert.equal(isServerOrigin('http://127.0.0.1:4321', 0), false)
  assert.equal(isServerOrigin(null, 4321), false)
})

test('isSafeExternalUrl allows only non-loopback http/https URLs', () => {
  assert.equal(isSafeExternalUrl('https://github.com/styx/styx'), true)
  assert.equal(isSafeExternalUrl('http://example.com/docs?ref=1'), true)

  // Loopback / local addresses rejected
  assert.equal(isSafeExternalUrl('http://127.0.0.1:3000/'), false)
  assert.equal(isSafeExternalUrl('https://127.0.0.2/'), false)
  assert.equal(isSafeExternalUrl('http://127.1/'), false)
  assert.equal(isSafeExternalUrl('http://localhost:8080/'), false)
  assert.equal(isSafeExternalUrl('https://app.localhost/'), false)
  assert.equal(isSafeExternalUrl('http://0.0.0.0:8080/'), false)
  assert.equal(isSafeExternalUrl('http://[::1]:8080/'), false)
  assert.equal(isSafeExternalUrl('http://[::ffff:127.0.0.1]/'), false)

  // Dangerous schemes and malformed URLs rejected
  assert.equal(isSafeExternalUrl('file:///etc/passwd'), false)
  assert.equal(isSafeExternalUrl('javascript:alert(1)'), false)
  assert.equal(isSafeExternalUrl('data:text/html,<script>alert(1)</script>'), false)
  assert.equal(isSafeExternalUrl('smb://fileserver/share'), false)
  assert.equal(isSafeExternalUrl('ftp://example.com/file'), false)
  assert.equal(isSafeExternalUrl('://bad-url'), false)
  assert.equal(isSafeExternalUrl(''), false)
  assert.equal(isSafeExternalUrl(undefined), false)
})

// --- login-terminal.js ---

test('LOGIN_CMDS allowlist rejects unknown and prototype-pollution vendor strings', () => {
  assert.deepEqual(Object.keys(LOGIN_CMDS).sort(), ['agy', 'claude', 'codex', 'opencode'])
  assert.equal(Object.isFrozen(LOGIN_CMDS), true)

  for (const bad of ['bash', 'sh', 'claude; rm -rf /', '__proto__', 'constructor', 'toString', '', null, 123]) {
    assert.throws(() => buildTerminalLaunch(bad, { platform: 'linux', which: () => '/usr/bin/xterm' }), /Unsupported vendor/)
  }
})

test('buildTerminalLaunch builds OS-specific specs for darwin, linux, and win32', () => {
  // macOS: 0700 temp .command script + open -a Terminal
  const dir = mkTmp()
  const mac = buildTerminalLaunch('claude', {
    platform: 'darwin',
    tmpDir: dir,
    env: { PATH: "/opt/homebrew/bin:/usr/bin:/path with 'quote'" },
  })
  assert.equal(mac.cmd, 'open')
  assert.deepEqual(mac.args, ['-a', 'Terminal', mac.scriptPath])
  assert.equal(path.extname(mac.scriptPath), '.command')
  const st = fs.statSync(mac.scriptPath)
  assert.equal(st.mode & 0o777, 0o700)
  const content = fs.readFileSync(mac.scriptPath, 'utf8')
  assert.match(content, /^#!\/bin\/sh/)
  assert.match(content, /'claude' 'auth' 'login'/)

  // Linux: $TERMINAL takes priority, then falls through ordered terminal list
  const withEnvTerm = buildTerminalLaunch('codex', {
    platform: 'linux',
    env: { TERMINAL: 'kitty' },
    which: (name) => (name === 'kitty' || name === 'xterm' ? `/usr/bin/${name}` : null),
  })
  assert.equal(withEnvTerm.cmd, '/usr/bin/kitty')
  assert.deepEqual(withEnvTerm.args, ['--', 'codex', 'login'])

  const gnome = buildTerminalLaunch('opencode', {
    platform: 'linux',
    env: {},
    which: (name) => (name === 'gnome-terminal' ? '/usr/bin/gnome-terminal' : null),
  })
  assert.equal(gnome.cmd, '/usr/bin/gnome-terminal')
  assert.deepEqual(gnome.args, ['--', 'opencode', 'auth', 'login'])

  const wez = buildTerminalLaunch('agy', {
    platform: 'linux',
    env: {},
    which: (name) => (name === 'wezterm' ? '/usr/bin/wezterm' : null),
  })
  assert.equal(wez.cmd, '/usr/bin/wezterm')
  assert.deepEqual(wez.args, ['start', '--', 'agy'])

  assert.throws(
    () => buildTerminalLaunch('claude', { platform: 'linux', env: {}, which: () => null }),
    /No supported terminal emulator/,
  )

  // Windows: wt.exe when present, cmd.exe fallback otherwise
  const winWt = buildTerminalLaunch('codex', {
    platform: 'win32',
    env: {},
    which: (name) => (name === 'wt.exe' ? 'C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe' : null),
  })
  assert.match(winWt.cmd, /wt\.exe$/)
  assert.deepEqual(winWt.args, ['new-tab', '--', 'cmd.exe', '/k', 'codex', 'login'])

  const winCmd = buildTerminalLaunch('claude', {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    which: () => null,
  })
  assert.equal(winCmd.cmd, 'C:\\Windows\\System32\\cmd.exe')
  assert.deepEqual(winCmd.args, ['/c', 'start', '""', 'cmd.exe', '/k', 'claude', 'auth', 'login'])
})

test('launchLoginTerminal returns structured results for success, invalid vendor, and spawn error', async () => {
  const invalid = await launchLoginTerminal('evil-cmd', { platform: 'linux' })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.method, 'terminal')
  assert.match(invalid.error, /Unsupported vendor/)

  let spawned = null
  let unrefCalled = false
  const okRes = await launchLoginTerminal('claude', {
    platform: 'linux',
    env: {},
    which: (name) => (name === 'xterm' ? '/usr/bin/xterm' : null),
    spawn: (cmd, args, opts) => {
      spawned = { cmd, args, opts }
      const fake = new EventEmitter()
      fake.unref = () => { unrefCalled = true }
      queueMicrotask(() => fake.emit('spawn'))
      return fake
    },
  })
  assert.deepEqual(okRes, { ok: true, method: 'terminal' })
  assert.equal(spawned.cmd, '/usr/bin/xterm')
  assert.deepEqual(spawned.args, ['-e', 'claude', 'auth', 'login'])
  assert.equal(spawned.opts.detached, true)
  assert.equal(unrefCalled, true)

  const failRes = await launchLoginTerminal('codex', {
    platform: 'linux',
    env: {},
    which: (name) => (name === 'xterm' ? '/usr/bin/xterm' : null),
    spawn: () => {
      const fake = new EventEmitter()
      fake.unref = () => {}
      queueMicrotask(() => fake.emit('error', new Error('spawn ENOENT')))
      return fake
    },
  })
  assert.equal(failRes.ok, false)
  assert.equal(failRes.method, 'terminal')
  assert.match(failRes.error, /ENOENT/)
})

// --- server.js ---

function writeMockServeScript(dir) {
  const file = path.join(dir, 'mock-styx.mjs')
  const code = `
import http from 'node:http'

const mode = process.env.MOCK_MODE || 'graceful'
const token = process.env.STYX_SERVE_TOKEN || ''
const args = process.argv.slice(2)

if (mode === 'fail-early') {
  console.error('fatal boot error line 1')
  console.error('fatal boot error line 2')
  process.exit(2)
}

if (mode === 'hang-startup') {
  console.error('still starting...')
  setInterval(() => {}, 1000)
} else {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ args, hasToken: Boolean(token) }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      if (req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      if (mode === 'ignore-shutdown') {
        res.writeHead(200)
        res.end('ignored')
        return
      }
      res.writeHead(200, { connection: 'close' })
      res.end('ok')
      server.close(() => process.exit(0))
      server.closeAllConnections?.()
      return
    }
    res.writeHead(404)
    res.end()
  })

  if (mode === 'ignore-shutdown') {
    process.on('SIGTERM', () => {
      console.error('ignored SIGTERM')
    })
  }

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address()
    console.log(JSON.stringify({
      ready: true,
      host: '127.0.0.1',
      port: addr.port,
      url: 'http://127.0.0.1:' + addr.port,
    }))
    if (mode === 'crash-after-ready') {
      for (let i = 1; i <= 60; i++) console.error('stderr-line-' + i)
      setTimeout(() => process.exit(7), 40)
    }
  })
}
`
  fs.writeFileSync(file, code)
  return file
}

test('startStyxServer starts mock serve process, verifies args/token, and shuts down gracefully', async () => {
  const dir = mkTmp()
  const mockBin = writeMockServeScript(dir)
  const token = 'test-secret-token-123'

  const srv = await startStyxServer({
    nodeBin: process.execPath,
    styxBin: mockBin,
    token,
    env: { ...process.env, MOCK_MODE: 'graceful' },
    timeoutMs: 5000,
  })

  let unexpectedCalled = false
  srv.onUnexpectedExit(() => { unexpectedCalled = true })

  assert.equal(srv.host, '127.0.0.1')
  assert.ok(Number.isInteger(srv.port) && srv.port > 0)
  assert.equal(srv.url, `http://127.0.0.1:${srv.port}`)
  assert.equal(srv.token, token)

  const infoRes = await fetch(`${srv.url}/api/info`)
  const info = await infoRes.json()
  assert.deepEqual(info.args, ['serve', '--host', '127.0.0.1', '--port', '0', '--json'])
  assert.equal(info.hasToken, true)

  await srv.shutdown()
  assert.equal(srv.child.exitCode, 0)
  assert.equal(unexpectedCalled, false)
})

test('startStyxServer escalates to SIGKILL when shutdown endpoint and SIGTERM are ignored', async () => {
  const dir = mkTmp()
  const mockBin = writeMockServeScript(dir)

  const srv = await startStyxServer({
    nodeBin: process.execPath,
    styxBin: mockBin,
    token: 'escalate-token',
    env: { ...process.env, MOCK_MODE: 'ignore-shutdown' },
    timeoutMs: 5000,
    shutdownHttpTimeoutMs: 500,
    shutdownGraceMs: 250,
  })

  await srv.shutdown()
  assert.equal(srv.child.signalCode, 'SIGKILL')
})

test('startStyxServer reports unexpected exit with last 50 buffered stderr lines', async () => {
  const dir = mkTmp()
  const mockBin = writeMockServeScript(dir)

  const srv = await startStyxServer({
    nodeBin: process.execPath,
    styxBin: mockBin,
    token: 'crash-token',
    env: { ...process.env, MOCK_MODE: 'crash-after-ready' },
    timeoutMs: 5000,
  })

  const exitInfo = await new Promise((resolve) => srv.onUnexpectedExit(resolve))
  assert.equal(exitInfo.code, 7)
  assert.equal(exitInfo.stderr.length, 50)
  assert.equal(exitInfo.stderr[0], 'stderr-line-11')
  assert.equal(exitInfo.stderr[49], 'stderr-line-60')
})

test('startStyxServer rejects with stderr diagnostics on early exit or startup timeout', async () => {
  const dir = mkTmp()
  const mockBin = writeMockServeScript(dir)

  await assert.rejects(
    () => startStyxServer({
      nodeBin: process.execPath,
      styxBin: mockBin,
      env: { ...process.env, MOCK_MODE: 'fail-early' },
      timeoutMs: 5000,
    }),
    /exited before ready[\s\S]*fatal boot error line 2/,
  )

  await assert.rejects(
    () => startStyxServer({
      nodeBin: process.execPath,
      styxBin: mockBin,
      env: { ...process.env, MOCK_MODE: 'hang-startup' },
      timeoutMs: 250,
    }),
    /Timed out[\s\S]*still starting/,
  )
})

// --- syntax & packaging checks ---

test('desktop main.js, preload.cjs, and lib modules pass node --check syntax verification', () => {
  const files = [
    path.join(DESKTOP, 'main.js'),
    path.join(DESKTOP, 'preload.cjs'),
    path.join(DESKTOP, 'lib', 'env.js'),
    path.join(DESKTOP, 'lib', 'security.js'),
    path.join(DESKTOP, 'lib', 'login-terminal.js'),
    path.join(DESKTOP, 'lib', 'server.js'),
  ]
  for (const file of files) {
    const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    assert.equal(res.status, 0, `node --check failed for ${file}: ${res.stderr}`)
  }
})

test('desktop/package.json and entitlements.mac.plist have required configuration', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'styx-desktop')
  assert.equal(pkg.private, true)
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'main.js')
  assert.equal(pkg.build.appId, 'dev.styx.desktop')
  assert.equal(pkg.build.productName, 'Styx')
  assert.equal(pkg.build.mac.hardenedRuntime, true)
  assert.equal(pkg.build.mac.notarize, false)
  assert.equal(pkg.build.mac.entitlements, 'entitlements.mac.plist')
  assert.ok(Array.isArray(pkg.build.extraResources) && pkg.build.extraResources.length >= 4)

  const plist = fs.readFileSync(path.join(DESKTOP, 'entitlements.mac.plist'), 'utf8')
  assert.match(plist, /<plist version="1\.0">/)
  assert.match(plist, /com\.apple\.security\.network\.client/)
  assert.match(plist, /com\.apple\.security\.network\.server/)
})
