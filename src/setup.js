// Setup, system inspection, repo inspection, UI state persistence, and folder autocomplete for `styx serve`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { VENDORS, installed, tryGit } from './util.js'
import { probeSandbox } from './sandbox.js'
import { councilDir } from './run.js'

export const VENDOR_META = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    cmd: 'agy',
    color: '#60a5fa',
    glyph: '◆',
    installUrl: 'https://antigravity.google',
    installCmd: 'npm install -g @google/antigravity',
    loginCmd: 'agy',
    sandboxedNatively: false,
  }),
  claude: Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    cmd: 'claude',
    color: '#d97757',
    glyph: '✻',
    installUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    installCmd: 'npm install -g @anthropic-ai/claude-code',
    loginCmd: 'claude auth login',
    sandboxedNatively: true,
  }),
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    cmd: 'codex',
    color: '#34d399',
    glyph: '◉',
    installUrl: 'https://github.com/openai/codex',
    installCmd: 'npm install -g @openai/codex',
    loginCmd: 'codex login',
    sandboxedNatively: true,
  }),
  opencode: Object.freeze({
    id: 'opencode',
    name: 'OpenCode',
    cmd: 'opencode',
    color: '#f472b6',
    glyph: '▣',
    installUrl: 'https://opencode.ai',
    installCmd: 'curl -fsSL https://opencode.ai/install | bash',
    loginCmd: 'opencode auth login',
    sandboxedNatively: false,
  }),
})

const MAX_RECENT_REPOS = 15
const MAX_DIR_RESULTS = 30

export function uiStatePath() {
  if (process.env.STYX_UI_STATE) return process.env.STYX_UI_STATE
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'styx', 'ui.json')
}

export function loadUiState() {
  const defaults = { recentRepos: [], sandboxAcknowledged: false }
  const file = uiStatePath()
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults
    return {
      ...defaults,
      ...raw,
      recentRepos: Array.isArray(raw.recentRepos)
        ? [...new Set(raw.recentRepos.filter((r) => typeof r === 'string' && r.trim()))].slice(0, MAX_RECENT_REPOS)
        : [],
      sandboxAcknowledged: Boolean(raw.sandboxAcknowledged),
    }
  } catch {
    return defaults
  }
}

export function saveUiState(patch = {}) {
  const cur = loadUiState()
  const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) }
  if (Array.isArray(next.recentRepos)) {
    next.recentRepos = [...new Set(next.recentRepos.filter((r) => typeof r === 'string' && r.trim()))].slice(0, MAX_RECENT_REPOS)
  } else {
    next.recentRepos = cur.recentRepos
  }
  next.sandboxAcknowledged = Boolean(next.sandboxAcknowledged)
  const file = uiStatePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
  return next
}

export function recordRecentRepo(repo) {
  if (typeof repo !== 'string' || !repo.trim()) return loadUiState()
  const cur = loadUiState()
  const recentRepos = [repo, ...cur.recentRepos.filter((r) => r !== repo)].slice(0, MAX_RECENT_REPOS)
  return saveUiState({ recentRepos })
}

// Integration worktrees start without node_modules, so the default test command installs first.
export function defaultTestCmd(repo) {
  try {
    const test = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts?.test
    if (test && !/no test specified/.test(test)) {
      return `${fs.existsSync(path.join(repo, 'package-lock.json')) ? 'npm ci' : 'npm install'} && npm test`
    }
  } catch {}
  return ''
}

function spawnCapture(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let child
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ ok: false, code: -1, stdout: '', stderr: '', timedOut: false, error: e.message })
      return
    }
    const done = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(res)
    }
    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true
          try { child.kill('SIGTERM') } catch {}
          setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 1500).unref()
        }, timeoutMs)
      : null
    timer?.unref?.()

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { if (stdout.length < 256 * 1024) stdout += chunk })
    child.stderr?.on('data', (chunk) => { if (stderr.length < 64 * 1024) stderr += chunk })
    child.on('error', (e) => done({ ok: false, code: -1, stdout, stderr, timedOut, error: e.message }))
    child.on('close', (code) => done({ ok: !timedOut && code === 0, code: code ?? -1, stdout, stderr, timedOut, error: null }))
  })
}

const firstLine = (s) => String(s ?? '').trim().split(/\r?\n/).find((l) => l.trim())?.trim() || null

export async function inspectSystem() {
  const [maj, min] = process.versions.node.split('.').map(Number)
  const node = {
    version: process.versions.node,
    ok: maj > 22 || (maj === 22 && min >= 13),
  }

  const [gitRes, ghRes, vendorList] = await Promise.all([
    spawnCapture('git', ['--version'], 5000),
    installed('gh') ? spawnCapture('gh', ['--version'], 5000) : Promise.resolve(null),
    Promise.all(VENDORS.map(async (v) => {
      const meta = VENDOR_META[v]
      const isInstalled = installed(v)
      if (!isInstalled) {
        return { ...meta, installed: false, version: null }
      }
      const r = await spawnCapture(v, ['--version'], 8000)
      const ver = r.ok ? firstLine(r.stdout || r.stderr) : null
      return { ...meta, installed: true, ok: r.ok, version: ver, ...(r.ok ? {} : { error: r.timedOut ? 'timed out' : firstLine(r.stderr || r.error) || `exit ${r.code}` }) }
    })),
  ])

  const gitVerStr = firstLine(gitRes.stdout || gitRes.stderr)
  const gv = gitVerStr?.match(/(\d+)\.(\d+)/)
  const git = {
    installed: gitRes.ok,
    ok: gitRes.ok && !!gv && (+gv[1] > 2 || (+gv[1] === 2 && +gv[2] >= 30)),
    version: gitVerStr,
  }

  const gh = ghRes
    ? { installed: true, ok: ghRes.ok, version: firstLine(ghRes.stdout || ghRes.stderr) }
    : { installed: false, ok: false, version: null }

  const sandbox = probeSandbox(process.platform, { fresh: true })
  const installedVendors = vendorList.filter((v) => v.installed).map((v) => v.id)

  return {
    platform: process.platform,
    arch: process.arch,
    node,
    git,
    gh,
    sandbox,
    vendors: vendorList,
    installedVendors,
  }
}

function expandHome(p) {
  if (!p) return ''
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), p.slice(2))
  }
  return p
}

export function inspectRepo(dir) {
  if (typeof dir !== 'string' || !dir.trim()) {
    return { ok: false, error: 'directory path is required' }
  }
  if (dir.includes('\0')) {
    return { ok: false, error: 'invalid directory path' }
  }
  const resolved = path.resolve(expandHome(dir.trim()))
  let stat
  try {
    stat = fs.statSync(resolved)
  } catch {
    return { ok: false, error: `path does not exist: ${resolved}` }
  }
  if (!stat.isDirectory()) {
    return { ok: false, error: `not a directory: ${resolved}` }
  }
  let repo
  try {
    ;({ repo } = councilDir(resolved))
  } catch {
    return { ok: false, error: `not a git repository: ${resolved}` }
  }
  const head = tryGit(['rev-parse', '-q', '--verify', 'HEAD'], repo)
  const hasCommits = head.ok
  const branchRaw = tryGit(['branch', '--show-current'], repo).out
  const branch = branchRaw || (hasCommits ? 'HEAD' : '')
  const dirty = Boolean(tryGit(['status', '--porcelain'], repo).out)
  return {
    ok: true,
    repo,
    branch,
    dirty,
    hasCommits,
    defaultTestCmd: defaultTestCmd(repo),
  }
}

export function listDirs(prefix = '') {
  if (typeof prefix !== 'string' || prefix.includes('\0')) return []
  const raw = prefix.trim()
  let baseDir
  let partial = ''
  if (!raw) {
    baseDir = os.homedir()
  } else {
    const expanded = expandHome(raw)
    const endsWithSep = expanded.endsWith('/') || expanded.endsWith(path.sep)
    if (endsWithSep) {
      baseDir = path.resolve(expanded)
      partial = ''
    } else {
      const resolved = path.resolve(expanded)
      baseDir = path.dirname(resolved)
      partial = path.basename(resolved)
    }
  }

  let entries
  try {
    entries = fs.readdirSync(baseDir, { withFileTypes: true })
  } catch {
    return []
  }

  const showHidden = partial.startsWith('.')
  const lowerPartial = partial.toLowerCase()
  const out = []

  for (const entry of entries) {
    const name = entry.name
    if (!showHidden && name.startsWith('.')) continue
    if (partial && !name.toLowerCase().startsWith(lowerPartial)) continue
    const full = path.join(baseDir, name)
    let isDir = entry.isDirectory()
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory() } catch { isDir = false }
    }
    if (isDir) out.push(full)
  }

  out.sort((a, b) => a.localeCompare(b))
  return out.slice(0, MAX_DIR_RESULTS)
}

export async function listOpenCodeModels() {
  if (!installed('opencode')) return []
  const r = await spawnCapture('opencode', ['models'], 20000)
  if (!r.ok) return []
  return r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^\S+\/\S+$/.test(l))
}
