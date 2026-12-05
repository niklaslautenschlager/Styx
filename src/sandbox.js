// OS-level filesystem sandbox for vendors whose shell isn't sandboxed (agy, opencode):
// bubblewrap (bwrap) on Linux, sandbox-exec (Seatbelt) on macOS. Restricts writes to the vendor's own worktree,
// .council/state.db (needed by MCP/guard), temp dirs, and the vendor CLI's own state/cache directories.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadSectors, norm } from './sectors.js'
import { PROTECTED } from './guard.js'
import { log } from './util.js'

const GLOB = /[*?[\]{}]/
const COUNCIL_PROTECTED = ['plan.md', 'sectors.yaml', 'grants.json']
export const EPHEMERAL_ROLES = new Set(['ping', 'ask', 'critique', 'synthesize'])

const real = (p) => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }

function vendorStateDirs(v) {
  const home = os.homedir()
  const xdg = (env, rel) => process.env[env] || path.join(home, rel)
  if (v === 'agy') return [path.join(home, '.gemini'), xdg('XDG_CACHE_HOME', '.cache'), xdg('XDG_STATE_HOME', '.local/state')]
  if (v === 'opencode') {
    return [
      path.join(xdg('XDG_DATA_HOME', '.local/share'), 'opencode'),
      path.join(xdg('XDG_STATE_HOME', '.local/state'), 'opencode'),
      path.join(xdg('XDG_CACHE_HOME', '.cache'), 'opencode'),
      path.join(xdg('XDG_CONFIG_HOME', '.config'), 'opencode'),
    ]
  }
  return []
}

// Sector overlay rules inside a worktree ordered from shortest (broadest) to longest (most specific),
// so nested sectors (e.g. claude: [src/], opencode: [src/web/]) lock src/ ro and re-open src/web/ rw.
export function sectorOverlays(v, { worktree, council, onlyExisting = true }) {
  let sectors
  try { sectors = loadSectors(council) } catch { return [] }
  const entries = []
  for (const [owner, ps] of Object.entries(sectors)) {
    for (const raw of ps ?? []) {
      const p = norm(raw)
      if (!p || p === '.' || GLOB.test(p)) continue
      const abs = path.join(worktree, p)
      if (onlyExisting && !fs.existsSync(abs)) continue
      entries.push({ p, abs, own: owner === v })
    }
  }
  entries.sort((a, b) => a.p.length - b.p.length)
  // Emit foreign ro entries, plus any own entry nested inside a foreign ancestor.
  const foreigns = []
  const out = []
  for (const e of entries) {
    if (!e.own) {
      foreigns.push(e.p)
      out.push(e)
    } else if (foreigns.some((fp) => e.p.startsWith(fp + '/'))) {
      out.push(e)
    }
  }
  return out
}

const inside = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// Build bwrap argv for Linux. Order matters: later binds override earlier ones.
export function bwrapArgs(v, cmd, args, { worktree, council, readonly, role }) {
  const repo = EPHEMERAL_ROLES.has(role) ? null : real(path.dirname(council))
  const cDir = real(council)
  const wt = real(worktree)
  const res = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--die-with-parent']
  const seen = new Set()
  const add = (flag, p) => {
    const abs = real(p)
    if (!fs.existsSync(abs)) return
    const key = `${flag}:${abs}`
    if (seen.has(key)) return
    seen.add(key)
    res.push(flag, abs, abs)
  }
  // Temp dirs first so a repo inside /tmp gets locked down by the repo ro-bind below.
  for (const d of ['/tmp', os.tmpdir()]) add('--bind', d)
  for (const d of vendorStateDirs(v)) {
    if (!repo || !inside(repo, real(d))) add('--bind', d)
  }
  if (repo) {
    add('--ro-bind', repo)
    // OpenCode in readonly mode has no MCP/guard, so keep .council/ completely read-only for it.
    if (!(readonly && v === 'opencode')) {
      add('--bind', cDir)
      for (const f of COUNCIL_PROTECTED) add('--ro-bind', path.join(cDir, f))
      add('--ro-bind', path.join(cDir, 'worktrees'))
    }
  }
  if (!readonly) {
    add('--bind', wt)
    for (const p of PROTECTED) add('--ro-bind', path.join(wt, p))
    if (v === 'opencode') {
      for (const e of sectorOverlays(v, { worktree: wt, council: cDir, onlyExisting: true })) {
        add(e.own ? '--bind' : '--ro-bind', e.abs)
      }
    }
  } else {
    add('--ro-bind', wt)
  }
  res.push('--', cmd, ...args)
  return res
}

const sbplQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

// Build macOS sandbox-exec (Seatbelt) profile restricting file writes. Later rules override earlier ones.
export function seatbeltProfile(v, { worktree, council, readonly, role }) {
  const repo = EPHEMERAL_ROLES.has(role) ? null : real(path.dirname(council))
  const cDir = real(council)
  const wt = real(worktree)
  const lines = ['(version 1)', '(allow default)', '(deny file-write*)']
  const baseAllow = [...new Set(['/tmp', '/private/tmp', real(os.tmpdir()), '/dev', ...vendorStateDirs(v).map(real)])]
    .filter((d) => !repo || !inside(repo, d))
  if (baseAllow.length) lines.push('(allow file-write*', ...baseAllow.map((d) => `  (subpath ${sbplQuote(d)})`), ')')
  if (repo) lines.push(`(deny file-write* (subpath ${sbplQuote(repo)}))`)
  const extraAllow = []
  if (repo && !(readonly && v === 'opencode')) {
    for (const f of ['state.db', 'state.db-wal', 'state.db-shm', 'state.db-journal']) {
      extraAllow.push(`  (literal ${sbplQuote(path.join(cDir, f))})`)
    }
  }
  if (!readonly) extraAllow.push(`  (subpath ${sbplQuote(wt)})`)
  if (extraAllow.length) lines.push('(allow file-write*', ...extraAllow, ')')
  if (readonly) {
    lines.push(`(deny file-write* (subpath ${sbplQuote(wt)}))`)
  } else {
    const prot = PROTECTED.map((p) => `  (subpath ${sbplQuote(path.join(wt, p))})`)
    if (prot.length) lines.push('(deny file-write*', ...prot, ')')
    if (v === 'opencode') {
      // Seatbelt matches non-existent subpaths too, so even round-1 foreign sectors are locked before creation.
      for (const e of sectorOverlays(v, { worktree: wt, council: cDir, onlyExisting: false })) {
        lines.push(`(${e.own ? 'allow' : 'deny'} file-write* (subpath ${sbplQuote(real(e.abs))}))`)
      }
    }
  }
  return lines.join('\n')
}

let probed = null
export function probeSandbox(platform = process.platform, { fresh = false } = {}) {
  if (!fresh && probed && platform === process.platform) return probed
  let res = { ok: false, kind: null, reason: `unsupported platform ${platform}` }
  if (platform === 'linux') {
    const r = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', 'true'], { encoding: 'utf8', timeout: 5000 })
    res = r.status === 0
      ? { ok: true, kind: 'bwrap', reason: 'bubblewrap' }
      : { ok: false, kind: 'bwrap', reason: (r.error?.code === 'ENOENT' ? 'bwrap not installed' : (r.stderr || r.error?.message || 'bwrap failed').trim().split('\n')[0]) }
  } else if (platform === 'darwin') {
    const r = spawnSync('sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], { encoding: 'utf8', timeout: 5000 })
    res = r.status === 0
      ? { ok: true, kind: 'sandbox-exec', reason: 'Seatbelt' }
      : { ok: false, kind: 'sandbox-exec', reason: (r.stderr || r.error?.message || 'sandbox-exec failed').trim().split('\n')[0] }
  }
  if (platform === process.platform) probed = res
  return res
}

let warned = false
export function wrapSandbox(v, spec, ctx) {
  if (process.env.STYX_SANDBOX === '0') return spec
  const p = probeSandbox()
  if (!p.ok) {
    if (!warned && !EPHEMERAL_ROLES.has(ctx.role)) {
      warned = true
      log('styx', `note: OS sandbox unavailable for ${v} (${p.reason}); shell writes are checked after the turn`, false, ctx.emit ?? null)
    }
    return spec
  }
  if (p.kind === 'bwrap') {
    for (const d of vendorStateDirs(v)) { try { fs.mkdirSync(d, { recursive: true }) } catch {} }
    return { ...spec, cmd: 'bwrap', args: bwrapArgs(v, spec.cmd, spec.args, ctx) }
  }
  if (p.kind === 'sandbox-exec') return { ...spec, cmd: 'sandbox-exec', args: ['-p', seatbeltProfile(v, ctx), spec.cmd, ...spec.args] }
  return spec
}
