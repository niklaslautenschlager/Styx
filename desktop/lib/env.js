// Node version checks, login-shell PATH hydration, and Node >= 22.13 discovery.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const MIN_MAJOR = 22
const MIN_MINOR = 13
const PATH_SENTINEL = '__STYX_PATH__'

export function parseNodeVersion(str) {
  if (typeof str !== 'string') return null
  const m = str.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?(?:[-+].*)?$/)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) }
}

export function isSupportedNode(str) {
  const v = parseNodeVersion(str)
  if (!v) return false
  return v.major > MIN_MAJOR || (v.major === MIN_MAJOR && v.minor >= MIN_MINOR)
}

function mergePosixPaths(...parts) {
  const seen = new Set()
  const out = []
  for (const part of parts) {
    if (!part) continue
    const items = Array.isArray(part) ? part : String(part).split(':')
    for (const raw of items) {
      const entry = raw.trim()
      if (!entry || seen.has(entry)) continue
      seen.add(entry)
      out.push(entry)
    }
  }
  return out.join(':')
}

function defaultReadLoginPath(env, { platform, timeoutMs }) {
  const shell = env.SHELL || (platform === 'darwin' ? '/bin/zsh' : '/bin/sh')
  const isFish = path.basename(shell) === 'fish'
  const cmd = isFish
    ? `printf '${PATH_SENTINEL}%s${PATH_SENTINEL}' (string join : $PATH)`
    : `printf '${PATH_SENTINEL}%s${PATH_SENTINEL}' "$PATH"`
  const res = spawnSync(shell, ['-ilc', cmd], {
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return null
  const m = res.stdout.match(new RegExp(`${PATH_SENTINEL}([\\s\\S]*?)${PATH_SENTINEL}`))
  return m?.[1]?.trim() || null
}

export function hydratePath(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform
  const next = { ...env }
  if (platform === 'win32') return next

  const homeDir = opts.homeDir ?? next.HOME ?? os.homedir()
  const timeoutMs = opts.timeoutMs ?? 2000
  const fallbackDirs = ['/opt/homebrew/bin', '/usr/local/bin', path.join(homeDir, '.local', 'bin')]
  const readLoginPath = opts.readLoginPath ?? defaultReadLoginPath

  let shellPath = null
  try {
    shellPath = readLoginPath(next, { platform, timeoutMs })
  } catch {
    shellPath = null
  }

  next.PATH = shellPath
    ? mergePosixPaths(shellPath, next.PATH, fallbackDirs)
    : mergePosixPaths(fallbackDirs, next.PATH)
  return next
}

function defaultIsExecutable(filePath, platform) {
  try {
    if (!fs.statSync(filePath).isFile()) return false
    if (platform === 'win32') return true
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultProbeVersion(binPath) {
  const res = spawnSync(binPath, ['--version'], {
    encoding: 'utf8',
    timeout: 3000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.error || res.status !== 0) return null
  return res.stdout?.trim() || null
}

export function resolveNodeBin(env = process.env, opts = {}) {
  const platform = opts.platform ?? process.platform
  const isExecutable = opts.isExecutable ?? defaultIsExecutable
  const probeVersion = opts.probeVersion ?? defaultProbeVersion
  const bundledNode = opts.bundledNode ?? env?.STYX_BUNDLED_NODE

  const pathSep = platform === 'win32' ? ';' : ':'
  const pathKey = platform === 'win32' ? (env?.PATH ?? env?.Path ?? '') : (env?.PATH ?? '')
  const exeName = platform === 'win32' ? 'node.exe' : 'node'

  const candidates = []
  const seen = new Set()
  const add = (binPath, source) => {
    if (!binPath || typeof binPath !== 'string') return
    const trimmed = binPath.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    candidates.push({ path: trimmed, source })
  }

  add(env?.STYX_NODE, 'STYX_NODE')
  for (const dir of String(pathKey).split(pathSep)) {
    const clean = dir.trim()
    if (clean) add(path.join(clean, exeName), 'PATH')
  }
  add(bundledNode, 'bundled')

  const checked = []
  for (const c of candidates) {
    if (!isExecutable(c.path, platform)) {
      if (c.source !== 'PATH') checked.push(`${c.source}=${c.path} (not executable)`)
      continue
    }
    const ver = probeVersion(c.path)
    if (isSupportedNode(ver)) return c.path
    checked.push(`${c.path} (${ver ?? 'unknown version'})`)
  }

  const detail = checked.length ? ` Checked: ${checked.join(', ')}.` : ''
  throw new Error(`Node.js >= ${MIN_MAJOR}.${MIN_MINOR} is required to run Styx.${detail}`)
}
