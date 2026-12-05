// Strict allowlisted vendor login terminal launcher across macOS, Linux, and Windows.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const LOGIN_CMDS = Object.freeze({
  agy: Object.freeze(['agy']),
  claude: Object.freeze(['claude', 'auth', 'login']),
  codex: Object.freeze(['codex', 'login']),
  opencode: Object.freeze(['opencode', 'auth', 'login']),
})

const LINUX_TERMINALS = Object.freeze([
  'x-terminal-emulator',
  'gnome-terminal',
  'konsole',
  'xfce4-terminal',
  'kitty',
  'alacritty',
  'wezterm',
  'xterm',
])

function shq(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`
}

function isExecutableFile(filePath, platform) {
  try {
    if (!fs.statSync(filePath).isFile()) return false
    if (platform === 'win32') return true
    fs.accessSync(filePath, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

function defaultWhich(bin, env = process.env, platform = process.platform) {
  if (typeof bin !== 'string' || !bin.trim()) return null
  const name = bin.trim()
  if (name.includes('/') || name.includes('\\')) {
    return isExecutableFile(name, platform) ? name : null
  }
  const sep = platform === 'win32' ? ';' : ':'
  const pathVal = platform === 'win32' ? (env?.PATH ?? env?.Path ?? '') : (env?.PATH ?? '')
  const exts = platform === 'win32'
    ? (path.extname(name) ? [''] : (env?.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : ['']

  for (const dir of String(pathVal).split(sep)) {
    const cleanDir = dir.trim()
    if (!cleanDir) continue
    for (const ext of exts) {
      const candidate = path.join(cleanDir, name + ext)
      if (isExecutableFile(candidate, platform)) return candidate
    }
  }
  return null
}

function linuxTerminalArgs(termPath, argv) {
  const base = path.basename(termPath)
  if (base === 'gnome-terminal' || base === 'kitty') return ['--', ...argv]
  if (base === 'xfce4-terminal') return ['-x', ...argv]
  if (base === 'wezterm') return ['start', '--', ...argv]
  return ['-e', ...argv]
}

export function buildTerminalLaunch(vendor, opts = {}) {
  if (typeof vendor !== 'string' || !Object.hasOwn(LOGIN_CMDS, vendor)) {
    throw new Error(`Unsupported vendor for login terminal: ${String(vendor)}`)
  }

  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const which = opts.which ?? defaultWhich
  const argv = [...LOGIN_CMDS[vendor]]

  if (platform === 'darwin') {
    const tmpDir = opts.tmpDir ?? os.tmpdir()
    const name = `styx-login-${vendor}-${crypto.randomBytes(6).toString('hex')}.command`
    const scriptPath = path.join(tmpDir, name)
    const lines = [
      '#!/bin/sh',
      `rm -f ${shq(scriptPath)}`,
      ...(env?.PATH ? [`export PATH=${shq(env.PATH)}`] : []),
      argv.map(shq).join(' '),
      'status=$?',
      'printf "\\nDone (exit %d). You can close this window.\\n" "$status"',
      '',
    ]
    fs.writeFileSync(scriptPath, lines.join('\n'), { mode: 0o700 })
    fs.chmodSync(scriptPath, 0o700)
    return { cmd: 'open', args: ['-a', 'Terminal', scriptPath], scriptPath }
  }

  if (platform === 'linux') {
    const candidates = []
    if (typeof env?.TERMINAL === 'string' && env.TERMINAL.trim()) {
      candidates.push(env.TERMINAL.trim())
    }
    candidates.push(...LINUX_TERMINALS)

    for (const term of candidates) {
      const resolved = which(term, env, platform)
      if (resolved) {
        return { cmd: resolved, args: linuxTerminalArgs(resolved, argv) }
      }
    }
    throw new Error('No supported terminal emulator found on PATH.')
  }

  if (platform === 'win32') {
    const wt = which('wt.exe', env, platform) || which('wt', env, platform)
    if (wt) {
      return { cmd: wt, args: ['new-tab', '--', 'cmd.exe', '/k', ...argv] }
    }
    const comspec = env?.ComSpec || 'cmd.exe'
    return { cmd: comspec, args: ['/c', 'start', '""', 'cmd.exe', '/k', ...argv] }
  }

  throw new Error(`Unsupported platform for login terminal: ${platform}`)
}

export async function launchLoginTerminal(vendor, opts = {}) {
  let spec
  try {
    spec = buildTerminalLaunch(vendor, opts)
  } catch (err) {
    return { ok: false, method: 'terminal', error: err.message }
  }

  const spawnFn = opts.spawn ?? spawn
  try {
    const child = spawnFn(spec.cmd, spec.args, {
      env: opts.env ?? process.env,
      detached: true,
      stdio: 'ignore',
    })

    if (typeof child?.once === 'function') {
      await new Promise((resolve, reject) => {
        const onSpawn = () => {
          child.removeListener?.('error', onError)
          resolve()
        }
        const onError = (err) => {
          child.removeListener?.('spawn', onSpawn)
          reject(err)
        }
        child.once('spawn', onSpawn)
        child.once('error', onError)
      })
    }

    child?.unref?.()
    return { ok: true, method: 'terminal' }
  } catch (err) {
    if (spec.scriptPath) {
      try { fs.rmSync(spec.scriptPath, { force: true }) } catch {}
    }
    return { ok: false, method: 'terminal', error: err?.message || String(err) }
  }
}
