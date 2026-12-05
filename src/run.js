import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import YAML from 'yaml'
import { git, tryGit, ID, log, parseJson, VENDORS } from './util.js'
import { openDb, event } from './db.js'
import { loadSectors, allowed, ownerOf } from './sectors.js'
import { command, reader } from './vendors.js'
import { rich, setBusy, endTurn, setRoom, setView, elapsed } from './render.js'

const EXCLUDES = ['.council/', '.agents/plugins/styx/', '.styx-review.md']

export function councilDir(cwd = process.cwd()) {
  const repo = git(['rev-parse', '--show-toplevel'], cwd)
  return { repo, council: path.join(repo, '.council') }
}

// Styx files must never land in commits; info/exclude is shared by every worktree.
function ensureExcludes(repo) {
  const file = path.join(git(['rev-parse', '--git-common-dir'], repo), 'info/exclude')
  const abs = path.resolve(repo, file)
  const have = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''
  const missing = EXCLUDES.filter((e) => !have.split('\n').includes(e))
  if (missing.length) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.appendFileSync(abs, (have && !have.endsWith('\n') ? '\n' : '') + missing.join('\n') + '\n') }
}

const kids = new Set()
const activePortLocks = new Set()
// Each agent (and test run) runs in its own process group, so stopping it also stops its shells and subagents.
const stopAll = (sig = 'SIGTERM') => { for (const k of kids) try { process.kill(-k.pid, sig) } catch {} }
const releaseLocks = (locks = activePortLocks) => {
  for (const f of [...locks]) {
    try { fs.unlinkSync(f) } catch {}
    activePortLocks.delete(f)
  }
}
// Set by q: every running and later agent/test turn rejects, so run() unwinds instead of the process exiting.
let stopping = false
process.on('exit', () => { stopAll(); releaseLocks() })
const NOISE = /^Reading additional input from stdin/ // codex says this even with stdin closed

// Fallback deterministic port block per vendor (used when no session ports are allocated).
export const portOf = (v) => 4100 + 100 * Math.max(0, VENDORS.indexOf(v))

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function portFreeOn(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', (e) => resolve(e.code !== 'EADDRINUSE'))
    srv.once('listening', () => srv.close(() => resolve(true)))
    srv.listen(port, host)
  })
}

async function portFree(port) {
  return (await portFreeOn(port, '127.0.0.1')) && (await portFreeOn(port, '::1'))
}

// Allocate a collision-free 100-port block per vendor for a session using atomic lockfiles + live port probes.
export async function allocatePorts(vendors) {
  const locks = []
  const ports = {}
  const tryLock = (base) => {
    const file = path.join(os.tmpdir(), `styx-port-${base}.lock`)
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
    fs.writeFileSync(tmp, String(process.pid))
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          // Hard link publishes the populated file atomically (no empty-file window for concurrent readers).
          fs.linkSync(tmp, file)
          return file
        } catch (e) {
          if (e.code !== 'EEXIST') return null
          try {
            const raw = fs.readFileSync(file, 'utf8').trim()
            const owner = Number(raw)
            if (!raw || !Number.isInteger(owner) || owner <= 0 || pidAlive(owner)) return null
            fs.unlinkSync(file)
          } catch { return null }
        }
      }
      return null
    } finally {
      try { fs.unlinkSync(tmp) } catch {}
    }
  }
  let candidate = 4100
  for (const v of vendors) {
    let picked = null
    while (candidate <= 60000) {
      const base = candidate
      candidate += 100
      const lock = tryLock(base)
      if (!lock) continue
      if (await portFree(base)) {
        locks.push(lock)
        activePortLocks.add(lock)
        picked = base
        break
      }
      try { fs.unlinkSync(lock) } catch {}
    }
    ports[v] = picked ?? portOf(v)
  }
  return { ports, release: () => releaseLocks(locks) }
}

// Snapshot the user's working tree (tracked + untracked, minus .gitignore and info/exclude) into a commit without
// touching the user's index, checkout or branch.
export function snapshotWorktree(repo, parent = null) {
  const idx = path.join(os.tmpdir(), `styx-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const env = { ...process.env, GIT_INDEX_FILE: idx }
  try {
    // Seed from parent so tracked-but-gitignored files are preserved by `git add -A`.
    if (parent) execFileSync('git', ['read-tree', parent], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
    execFileSync('git', ['add', '-A'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const tree = execFileSync('git', ['write-tree'], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    return git([...ID, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'styx: working tree snapshot'], repo)
  } finally {
    try { fs.unlinkSync(idx) } catch {}
  }
}

// Async test runner: keeps the event loop responsive (spinner, tabs, visas, q to stop) and retains the last 200 lines.
export function runTests(cmd, cwd, { timeout = 30 * 60e3 } = {}) {
  if (stopping) return Promise.reject(new Error('stopped'))
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    kids.add(child)
    setBusy('tests', true)
    const tail = []
    const push = (l) => { tail.push(l); if (tail.length > 200) tail.shift() }
    const feed = (stream) => {
      let rem = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        const parts = (rem + chunk).split('\n')
        rem = parts.pop()
        for (const l of parts) push(l.replace(/\r$/, ''))
      })
      stream.on('end', () => { if (rem) push(rem.replace(/\r$/, '')) })
    }
    feed(child.stdout)
    feed(child.stderr)
    let timedOut = false, settled = false
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      kids.delete(child)
      setBusy('tests', false)
      fn()
    }
    const timer = timeout && setTimeout(() => {
      timedOut = true
      push(`test command timed out after ${Math.round(timeout / 1000)}s`)
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
      setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 5000).unref()
    }, timeout)
    child.on('error', (e) => finish(() => { push(e.message); resolve({ status: 1, out: tail.join('\n') }) }))
    child.on('close', (code, signal) => finish(() => {
      if (stopping) return reject(new Error('stopped'))
      if (signal && !timedOut) push(`test command killed by signal ${signal}`)
      resolve({ status: timedOut ? 1 : (code ?? 1), out: tail.join('\n') })
    }))
  })
}

const DEP_DIRS = ['node_modules', '.venv', 'venv', 'target']
const NODE_MANIFESTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']
const JS_INSTALL_PREFIX = /^\s*(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|yarn\s+install|bun\s+(?:install|i))(?:\s+--?[a-zA-Z0-9=_-]+)*\s*(?:&&|;)\s*([\s\S]+)$/
const ANY_JS_INSTALL = /\b(?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|yarn(?:\s+install)?|bun\s+(?:install|i))\b/

function hashManifests(dir, names) {
  const h = crypto.createHash('sha256')
  let found = 0
  for (const name of names) {
    const p = path.join(dir, name)
    if (!fs.existsSync(p)) continue
    found++
    h.update(`${name}\0`)
    h.update(fs.readFileSync(p))
    h.update('\0')
  }
  return found ? h.digest('hex') : null
}

const isSymlink = (p) => { try { return fs.lstatSync(p).isSymbolicLink() } catch { return false } }

// Reuse repo node_modules when lockfiles match and skip redundant installs across rounds without ever mutating repo/.
export function prepareDeps(repo, iw, testCmd, state) {
  const unlinkSafe = (p) => {
    if (isSymlink(p)) { try { fs.unlinkSync(p) } catch {} }
    state.symlinks.delete(p)
  }
  const iwPath = path.join(iw, 'node_modules'), repoPath = path.join(repo, 'node_modules')
  const iwHash = hashManifests(iw, NODE_MANIFESTS), repoHash = hashManifests(repo, NODE_MANIFESTS)
  if (state.nodeHash && state.nodeHash !== iwHash) {
    unlinkSafe(iwPath)
    state.nodeHash = null
  }
  if (!fs.existsSync(iwPath) && !isSymlink(iwPath) && fs.existsSync(repoPath) && iwHash && iwHash === repoHash) {
    fs.symlinkSync(repoPath, iwPath, 'dir')
    state.symlinks.add(iwPath)
    state.nodeHash = iwHash
    log('styx', 'reusing node_modules from repo (lockfile unchanged)')
  }

  let effectiveCmd = testCmd
  const m = testCmd && testCmd.match(JS_INSTALL_PREFIX)
  if (m && iwHash && state.nodeHash === iwHash && fs.existsSync(iwPath)) {
    effectiveCmd = m[1]
    log('styx', 'reusing node_modules (lockfile unchanged, skipping install)')
  } else if (testCmd && ANY_JS_INSTALL.test(testCmd)) {
    // Never let any package-manager install run through a symlink pointing at the user's repo/node_modules.
    unlinkSafe(iwPath)
  }
  return {
    effectiveCmd,
    record: (status) => {
      if (iwHash && fs.existsSync(iwPath) && (status === 0 || fs.existsSync(path.join(iwPath, '.package-lock.json')))) {
        state.nodeHash = iwHash
      }
    },
  }
}

function agent(v, role, prompt, ctx) {
  if (stopping) return Promise.reject(new Error('stopped'))
  const { cmd, args, env } = command(v, role, prompt, ctx)
  const read = reader(v)
  return new Promise((resolve, reject) => {
    let text = '', final = ''
    const child = spawn(cmd, args, {
      cwd: ctx.worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, STYX_ROUND: String(ctx.round ?? 0), STYX_VENDOR: v, PORT: String(ctx.port ?? portOf(v)) },
    })
    kids.add(child)
    // Deliberation and review happen in the council room; exec turns in the vendor's own hall.
    setRoom(v, role === 'exec' ? v : 'council')
    setBusy(v, true)
    const t0 = Date.now()
    const timer = ctx.timeout && setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM') } catch {} }, ctx.timeout)
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let e = null
      try { e = JSON.parse(l) } catch {}
      if (!e || typeof e !== 'object') { text += l + '\n'; return log(v, l) } // plain output: fake agents, CLI errors
      const r = read(e)
      for (const [t, dim] of r.lines ?? []) { if (!dim) text += t + '\n'; log(v, t, dim) }
      if (r.final) final = r.final
    })
    readline.createInterface({ input: child.stderr }).on('line', (l) => NOISE.test(l) || log(v, l, true))
    child.on('error', (e) => { clearTimeout(timer); kids.delete(child); setBusy(v, false); log('styx', `${v}: ${e.message}`); resolve({ code: -1, text: '' }) })
    child.on('close', (code) => {
      clearTimeout(timer)
      kids.delete(child)
      setBusy(v, false)
      endTurn(v)
      if (role !== 'ping') log(v, `${role} turn done in ${elapsed(Date.now() - t0)}`, true)
      ctx.drain?.()
      if (stopping) return reject(new Error('stopped'))
      if (code) log('styx', `${v} exited with code ${code}`)
      resolve({ code, text: final || text })
    })
  })
}

// Every member must answer a one-line prompt before anything starts: catches a missing login, an exhausted usage
// limit or an OpenCode model that doesn't exist. Returns { vendor: reason } for the ones that failed.
export async function precheck(vendors) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-ping-'))
  try {
    log('council', `checking that every member answers: ${vendors.join(', ')}`)
    const res = await Promise.all(vendors.map((v) => agent(v, 'ping', 'Reply with exactly: OK', { worktree: dir, council: dir, session: 'ping', timeout: 120e3 })))
    return Object.fromEntries(vendors.flatMap((v, i) => {
      const { code, text } = res[i]
      if (code === 0 && text.trim()) return []
      return [[v, code === null ? 'no answer within 2 minutes' : code ? `exited with code ${code}` : 'gave no answer']]
    }))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

function commitAll(wt, msg) {
  git(['add', '-A'], wt)
  if (tryGit(['diff', '--cached', '--quiet'], wt).ok) return false
  git([...ID, 'commit', '-q', '--no-verify', '-m', msg], wt)
  return true
}

const SHAPE = '{"plan": "<markdown plan>", "sectors": {"<engineer>": ["dir/", "file", "src/**/*.test.js"]}, "tasks": {"<engineer>": "<task>"}}\n'
const RULES = (vendors) => `Every engineer in [${vendors.join(', ')}] needs a task and a sector of repo-relative path prefixes or globs. ` +
  'Sectors must not overlap. Give each file several engineers may need (package.json, lockfiles, shared config) to exactly one sector; ' +
  'the others ask its owner for changes.'
const planJson = (s) => '```json\n' + JSON.stringify({ plan: s.plan, sectors: s.sectors, tasks: s.tasks }, null, 2) + '\n```'

const P = {
  draft: (goal, leader, vendors) =>
    `You are ${leader}, Council Leader of an engineering council (${vendors.join(', ')}) that will build:\n\n${goal}\n\n` +
    'Inspect this repository READ-ONLY (do not edit anything) and draft the plan. Reply with ONLY a JSON object in a ```json block:\n' +
    SHAPE + RULES(vendors),
  consult: (v, leader, s) =>
    `You are ${v} on an engineering council. The Council Leader ${leader} drafted this plan for:\n\n${s.goal}\n\n${planJson(s)}\n\n` +
    'Nobody writes code until the plan is locked. Check the draft against the repository READ-ONLY (do not edit anything) ' +
    'and reply with ONLY a JSON object in a ```json block:\n' +
    '{"agree": true|false, "objections": "<concrete changes you need to the plan, your sector or your task; empty if you agree>"}',
  revise: (s, objections, vendors) =>
    `You are the Council Leader. Your draft plan for:\n\n${s.goal}\n\n${planJson(s)}\n\nObjections from the council:\n\n` +
    objections.map(([v, o]) => `--- ${v} ---\n${o}`).join('\n\n') +
    '\n\nRevise the plan where they are right. Do not edit files. Reply with ONLY the final JSON object in a ```json block:\n' +
    SHAPE + RULES(vendors),
  exec: (v, s, port = portOf(v)) =>
    `You are ${v} on the Styx engineering council. Goal:\n\n${s.goal}\n\nPlan:\n\n${s.plan}\n\n` +
    `Your sector (the only paths you may edit): ${s.sectors[v].join(', ')}\n` +
    `Other sectors: ${Object.entries(s.sectors).filter(([k]) => k !== v).map(([k, ps]) => `${k}: ${ps.join(', ')}`).join('; ') || 'none'}\n\n` +
    `Your task: ${s.tasks[v]}\n\nRules:\n` +
    '- You are in your own git worktree (the current directory); the others work in parallel in theirs. Edits outside your sector are ' +
    'blocked, and Styx reverts any that slip through (e.g. shell writes) after your turn.\n' +
    '- Need a change in another sector? Call the styx MCP tool request_visa (mode "ask_owner" preferred) or send_message.\n' +
    '- Call read_messages before you finish and handle requests addressed to you.\n' +
    `- If you start a server, use port ${port}-${port + 99} ($PORT is ${port}).\n` +
    '- Do not commit; Styx commits for you. Use your own subagents freely.\n' +
    '- End with a short summary of what you changed.',
  rework: (v, round, feedback) =>
    `You are ${v} on the Styx council, round ${round}. Stay inside your sector; same rules as before.\n\n${feedback}\n\nEnd with a short summary.`,
  review: (round, base) =>
    `You are the Council Leader reviewing round ${round}. The current directory is the integration branch with all sectors merged. ` +
    `Read .styx-review.md (tests, problems and the diff) and inspect the code read-only, e.g. git diff ${base}..HEAD. Do not edit. ` +
    'Reply with ONLY a JSON object in a ```json block:\n' +
    '{"approved": true|false, "summary": "<one paragraph>", "rework": {"<vendor>": "<specific instructions>"}}',
}

// A usable plan gives every member a sector (a non-empty list of paths) and a task. Returns { ok, plan, error }.
export function parsePlan(text, goal, vendors) {
  const d = parseJson(text)
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, error: 'could not parse a JSON object from your reply' }
  const errs = []
  if (typeof d.plan !== 'string' || !d.plan.trim()) errs.push('missing "plan" string')
  for (const v of vendors) {
    if (!Array.isArray(d.sectors?.[v]) || !d.sectors[v].length || !d.sectors[v].every((p) => typeof p === 'string' && p.trim())) {
      errs.push(`missing sectors for ${v}`)
    }
    if ((typeof d.tasks?.[v] !== 'string' && typeof d.tasks?.[v] !== 'number') || !String(d.tasks[v]).trim()) {
      errs.push(`missing task for ${v}`)
    }
  }
  if (errs.length) return { ok: false, error: errs.join('; ') }
  return {
    ok: true,
    plan: {
      goal,
      plan: d.plan,
      sectors: Object.fromEntries(vendors.map((v) => [v, d.sectors[v]])),
      tasks: Object.fromEntries(vendors.map((v) => [v, String(d.tasks[v])])),
    },
  }
}

// A usable review has a boolean "approved" and an optional object "rework". Returns { ok, review, error }.
export function parseReview(text) {
  const d = parseJson(text)
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, error: 'could not parse a JSON object from your reply' }
  if (typeof d.approved !== 'boolean') return { ok: false, error: 'missing boolean "approved" field' }
  if (d.rework != null && (typeof d.rework !== 'object' || Array.isArray(d.rework))) {
    return { ok: false, error: '"rework" must be an object mapping vendor names to instructions' }
  }
  return { ok: true, review: { approved: d.approved, summary: typeof d.summary === 'string' ? d.summary : '', rework: d.rework ?? {} } }
}

// from: a session id to follow up on. The council starts from that session's result, and the new session keeps its
// base, so show, export and merge carry both.
export async function run(goal, { leader, vendors, testCmd, maxReworks, autoApprove, checked, from, includeUncommitted = false }) {
  stopping = false
  const { repo, council } = councilDir()
  if (!checked) {
    const bad = await precheck(vendors)
    if (Object.keys(bad).length) throw new Error(`not every member can work: ${Object.entries(bad).map(([v, r]) => `${v} ${r}`).join('; ')}`)
  }
  fs.mkdirSync(path.join(council, 'worktrees'), { recursive: true })
  ensureExcludes(repo)
  const db = openDb(council)
  const session = new Date().toISOString().replace(/\D/g, '').slice(0, 17) // with ms: quick follow-ups get distinct ids
  const prev = from && db.prepare('SELECT goal, base FROM sessions WHERE id = ?').get(from)
  const prevResult = prev && tryGit(['rev-parse', '-q', '--verify', `styx/${from}/integration`], repo)
  if (from && !prevResult?.ok) throw new Error(`session ${from} has no result to follow up on (styx cleanup deletes it)`)
  // A repo without commits gets an empty root commit to start from (unless snapshotting the working tree); the user's branch is left unborn.
  const head = tryGit(['rev-parse', '-q', '--verify', 'HEAD'], repo)
  const dirty = !prev && !!git(['status', '--porcelain'], repo)
  let base
  if (prev) {
    base = prevResult.out
    log('council', `following up on session ${from}: the council starts from its result`)
  } else if (dirty && includeUncommitted) {
    base = snapshotWorktree(repo, head.ok ? head.out : null)
    log('council', 'including uncommitted working tree files (your checkout stays untouched)')
  } else {
    base = head.ok ? head.out : git([...ID, 'commit-tree', git(['mktree'], repo), '-m', 'styx: empty start'], repo)
    if (dirty) log('styx', `warning: uncommitted changes in the repo are not included (pass --include-uncommitted to include them); the council starts from ${head.ok ? 'HEAD' : 'an empty folder (no commits yet)'}`)
  }
  db.prepare('INSERT INTO sessions(id, goal, leader, base, status) VALUES (?, ?, ?, ?, ?)').run(session, goal, leader, prev?.base ?? base, 'deliberating')
  if (prev) goal = `Follow-up to the earlier goal "${prev.goal}", whose result is already in this repository:\n\n${goal}`
  const setStatus = (s) => db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(s, session)
  let ports = Object.fromEntries(vendors.map((v) => [v, portOf(v)])), releasePorts = () => {}
  const depState = { symlinks: new Set() }
  const branch = (v) => `styx/${session}/${v}`
  const wt = (v) => path.join(council, 'worktrees', v)
  const ctxFor = (v, round, worktree = wt(v)) => ({ worktree, round, council, session, drain, port: ports[v] })
  const send = (from, to, text) => db.prepare('INSERT INTO messages(session, sender, recipient, text) VALUES (?, ?, ?, ?)').run(session, from, to, text)

  // Border Control feed + hotkeys. Grants last until the holder's turn ends ('expired' still counts for its edits).
  let lastEvent = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get().m
  const grantsIn = (statuses) => db.prepare(`SELECT vendor, paths FROM visas WHERE session = ? AND mode = 'write_lock' AND status IN (${statuses})`)
    .all(session).map((r) => ({ vendor: r.vendor, paths: JSON.parse(r.paths) }))
  const writeGrants = () => fs.writeFileSync(path.join(council, 'grants.json'), JSON.stringify(grantsIn("'approved'"), null, 2))
  const expire = (v) => db.prepare("UPDATE visas SET status = 'expired' WHERE session = ? AND vendor = ? AND mode = 'write_lock' AND status = 'approved'").run(session, v).changes && writeGrants()
  writeGrants()
  const decide = (status) => {
    const visa = db.prepare("SELECT id, vendor, paths FROM visas WHERE session = ? AND status = 'pending' ORDER BY id").get(session)
    if (!visa) return log('border', 'no pending write_lock visa')
    db.prepare('UPDATE visas SET status = ? WHERE id = ?').run(status, visa.id)
    writeGrants()
    event(db, session, 'border', `visa #${visa.id} for ${visa.vendor} ${status}: ${JSON.parse(visa.paths).join(', ')}`)
  }
  const drain = () => {
    for (const e of db.prepare('SELECT id, kind, text FROM events WHERE id > ? AND session = ? ORDER BY id').all(lastEvent, session)) {
      lastEvent = e.id
      log(e.kind === 'council' ? 'council' : 'border', e.text)
    }
    if (autoApprove && db.prepare("SELECT 1 FROM visas WHERE session = ? AND status = 'pending'").get(session)) decide('approved')
  }
  const poll = setInterval(drain, 500)
  const quit = () => {
    if (stopping) return
    stopping = true
    log('styx', 'stopping the council; work so far stays on its branches')
    stopAll()
    setTimeout(() => stopAll('SIGKILL'), 5000).unref()
  }
  // Tabs: 0 is the council room, 1..n each member's hall; Tab cycles.
  const tabs = ['council', ...vendors]
  let tab = 0
  const keys = (buf) => {
    const k = buf.toString()
    if (rich && (k === '\t' || tabs[k])) setView(tabs[tab = k === '\t' ? (tab + 1) % tabs.length : Number(k)])
    else if (k === 'a') decide('approved')
    else if (k === 'd') decide('denied')
    else if (k === 'q' || k === '\u0003') quit()
  }
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.on('data', keys)
    process.stdin.resume() // the TUI's menus pause stdin, and a paused stream stays paused when a listener is added
    if (!rich) log('styx', 'keys: a = approve visa, d = deny visa, q = stop')
  }
  process.once('SIGINT', quit)
  process.once('SIGTERM', quit)

  // Hard border: changes the hook could not see (shell writes) are reverted on the branch and forwarded to the owner.
  // ref is what a branch is checked against: base, or the others' work Styx merged in to resolve a conflict.
  const ref = Object.fromEntries(vendors.map((v) => [v, base]))
  const notes = {}
  const police = (v) => {
    const sectors = loadSectors(council), grants = grantsIn("'approved', 'expired'")
    const foreign = git(['diff', '--name-only', '--no-renames', ref[v], 'HEAD'], wt(v)).split('\n').filter((f) => f && !allowed(v, f, sectors, grants))
    if (!foreign.length) return
    const byOwner = Object.groupBy(foreign, (f) => ownerOf(f, sectors))
    for (const [owner, files] of Object.entries(byOwner)) {
      const diff = git(['diff', '--no-renames', ref[v], 'HEAD', '--', ...files], wt(v))
      send(v, owner, `[styx] ${v} changed ${files.join(', ')} in your sector without a visa; Styx reverted it. ` +
        `Their change, apply what makes sense:\n\`\`\`diff\n${diff.slice(0, 8000)}\n\`\`\``)
    }
    for (const f of foreign) if (!tryGit(['checkout', ref[v], '--', f], wt(v)).ok) git(['rm', '-q', '-f', '--', f], wt(v))
    commitAll(wt(v), `styx: revert ${v}'s out-of-sector changes`)
    notes[v] = `Styx reverted your changes outside your sector (${foreign.join(', ')}) and forwarded them to the owners. Use request_visa instead.`
    event(db, session, 'border', `${v}: reverted out-of-sector changes to ${foreign.join(', ')}; forwarded to ${Object.keys(byOwner).join(', ')}`)
  }
  const merging = (v) => tryGit(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt(v)).ok
  // A conflict the vendor left unresolved stays uncommitted (and mid-merge) until a later turn resolves it.
  const markers = (v) => merging(v) && git(['diff', '--name-only', '--diff-filter=U'], wt(v)).split('\n').filter(Boolean)
    .some((f) => { try { return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(path.join(wt(v), f), 'utf8')) } catch { return false } })
  const endTurnOf = (v, msg) => {
    if (markers(v)) event(db, session, 'border', `${v} left conflict markers; nothing committed`)
    else { commitAll(wt(v), msg); police(v) }
    expire(v)
    drain()
  }

  let made = false, rounds = 0
  try {
    ;({ ports, release: releasePorts } = await allocatePorts(vendors))
    // 0. Worktrees: every agent works in a Styx worktree, even when it only reads; your checkout is never touched.
    for (const v of [...vendors, 'integration']) {
      fs.rmSync(wt(v), { recursive: true, force: true })
      tryGit(['worktree', 'prune'], repo)
      git(['worktree', 'add', '-q', '-B', branch(v), wt(v), base], repo)
    }
    made = true

    // 1. Deliberate, read-only: the leader drafts, the others object, the leader locks. Nobody codes before that.
    const askPlan = async (prompt, label) => {
      let res = parsePlan((await agent(leader, 'plan', prompt, ctxFor(leader, 0))).text, goal, vendors)
      if (!res.ok) {
        log('council', `${leader}'s ${label} was not usable (${res.error}); retrying once`)
        const retryPrompt = `${prompt}\n\nYour previous reply was not usable: ${res.error}. Reply with ONLY the JSON object in a \`\`\`json block.`
        res = parsePlan((await agent(leader, 'plan', retryPrompt, ctxFor(leader, 0))).text, goal, vendors)
      }
      return res
    }
    log('council', `session ${session}: ${leader} drafts the plan`)
    const draft = await askPlan(P.draft(goal, leader, vendors), 'draft')
    if (!draft.ok) throw new Error(`${leader} did not return a usable plan (${draft.error})`)
    let s = draft.plan
    const others = vendors.filter((v) => v !== leader)
    if (others.length) {
      log('council', `draft: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}; ${others.join(', ')} review it`)
      const replies = await Promise.all(others.map((v) => agent(v, 'consult', P.consult(v, leader, s), ctxFor(v, 0))))
      // shortcut: one negotiation round (draft, objections, revision); loop here if plans need more back and forth.
      const objections = others.map((v, i) => [v, parseJson(replies[i].text)]).filter(([, r]) => r?.agree === false && r.objections).map(([v, r]) => [v, String(r.objections)])
      if (objections.length) {
        log('council', `objections from ${objections.map(([v]) => v).join(', ')}; ${leader} revises the plan`)
        const rev = await askPlan(P.revise(s, objections, vendors), 'revision')
        if (rev.ok) s = rev.plan
        else log('council', `the revision was not usable (${rev.error}); keeping the draft`)
      }
    }
    for (const v of vendors) {
      if (!git(['status', '--porcelain'], wt(v))) continue
      log('border', `${v} changed files while planning; discarded`)
      git(['reset', '-q', '--hard'], wt(v))
      git(['clean', '-qfd'], wt(v))
    }
    fs.writeFileSync(path.join(council, 'plan.md'), s.plan)
    fs.writeFileSync(path.join(council, 'sectors.yaml'), YAML.stringify(s.sectors))
    db.prepare('UPDATE sessions SET plan = ?, sectors = ?, tasks = ? WHERE id = ?')
      .run(s.plan, JSON.stringify(s.sectors), JSON.stringify(s.tasks), session)
    log('council', `plan locked: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)

    // 2. Execute, integrate, review, rework
    setStatus('executing')
    const iw = wt('integration')
    let todo = Object.fromEntries(vendors.map((v) => [v, P.exec(v, s, ports[v])]))
    for (let round = 1; ; round++) {
      rounds = round
      log('council', `round ${round}: ${Object.keys(todo).join(', ')} working`)
      await Promise.all(Object.entries(todo).map(([v, prompt]) => agent(v, 'exec', prompt, ctxFor(v, round))))
      for (const v of Object.keys(todo)) endTurnOf(v, `styx: ${v} round ${round}`)

      // Diplomatic protocol: loop until no unread mail remains (including mail sent during a mail turn), capped against ping-pong.
      const MAX_MAIL_PASSES = 4
      const vPlaceholders = vendors.map(() => '?').join(', ')
      for (let pass = 1; pass <= MAX_MAIL_PASSES; pass++) {
        const rows = db.prepare(`SELECT id, recipient, sender, text FROM messages WHERE session = ? AND read = 0 AND recipient IN (${vPlaceholders}) ORDER BY id`).all(session, ...vendors)
        if (!rows.length) break
        const idPlaceholders = rows.map(() => '?').join(', ')
        db.prepare(`UPDATE messages SET read = 1 WHERE id IN (${idPlaceholders})`).run(...rows.map((r) => r.id))
        const byRecipient = new Map()
        for (const r of rows) {
          const list = byRecipient.get(r.recipient) ?? []
          list.push(`${r.sender}: ${r.text}`)
          byRecipient.set(r.recipient, list)
        }
        const unread = [...byRecipient.entries()].map(([recipient, msgs]) => ({ recipient, m: msgs.join('\n') }))
        log('council', `delivering mail${pass > 1 ? ` (pass ${pass})` : ''} to ${unread.map((u) => u.recipient).join(', ')}`)
        await Promise.all(unread.map((u) => agent(u.recipient, 'exec', P.rework(u.recipient, round, `Council messages for you; apply what is reasonable inside your sector:\n${u.m}`), ctxFor(u.recipient, round))))
        for (const u of unread) endTurnOf(u.recipient, `styx: ${u.recipient} round ${round} mail${pass > 1 ? ` ${pass}` : ''}`)
      }
      const leftover = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE session = ? AND read = 0 AND recipient IN (${vPlaceholders})`).get(session, ...vendors).n
      if (leftover) log('council', `mail delivery capped after ${MAX_MAIL_PASSES} passes (${leftover} unread message${leftover === 1 ? '' : 's'} left)`)

      // Integrate. A conflict goes back to its vendor: Styx merges the others' work into that vendor's worktree to resolve.
      const problems = {}
      git(['reset', '-q', '--hard', base], iw)
      git(['clean', '-qfd', ...DEP_DIRS.flatMap((d) => ['-e', d])], iw)
      for (const v of vendors) {
        const m = tryGit([...ID, 'merge', '-q', '--no-ff', '--no-edit', branch(v)], iw)
        if (m.ok) continue
        const files = git(['diff', '--name-only', '--diff-filter=U'], iw).split('\n').filter(Boolean)
        tryGit(['merge', '--abort'], iw)
        if (!merging(v)) { ref[v] = git(['rev-parse', 'HEAD'], iw); tryGit([...ID, 'merge', '-q', '--no-edit', ref[v]], wt(v)) }
        problems[v] = `Your branch conflicts with the others' work in ${files.join(', ') || 'the merge'}. Styx merged their work into your worktree: ` +
          'resolve the conflict markers there, keeping both sides\' intent, and do not undo their changes.'
      }
      for (const [v, p] of Object.entries(problems)) event(db, session, 'border', `${v}: ${p.split('. ')[0]}`)

      let tests = { status: 0, out: '(no --test-cmd given)' }
      if (testCmd) {
        const deps = prepareDeps(repo, iw, testCmd, depState)
        log('styx', `running tests: ${deps.effectiveCmd}`)
        tests = await runTests(deps.effectiveCmd, iw)
        deps.record(tests.status)
        log('styx', `tests ${tests.status === 0 ? 'passed' : `FAILED (exit ${tests.status})`}`)
      }

      // The leader gets the diff itself (agy can't run git read-only), capped for huge rounds.
      const stat = git(['diff', '--stat', base, 'HEAD'], iw), diff = git(['diff', base, 'HEAD'], iw).split('\n'), MAX = 3000
      fs.writeFileSync(path.join(iw, '.styx-review.md'),
        `# Round ${round} review\n\nBase: ${base}\n\n## Diff stat\n\n${stat || '(empty)'}\n\n## Tests (exit ${tests.status})\n\n\`\`\`\n${tests.out}\n\`\`\`\n\n` +
        `## Problems found by Styx\n\n${[...Object.entries(problems), ...Object.entries(notes)].map(([v, p]) => `- ${v}: ${p}`).join('\n') || 'none'}\n\n` +
        `## Diff\n\n\`\`\`diff\n${diff.slice(0, MAX).join('\n')}${diff.length > MAX ? `\n… ${diff.length - MAX} more lines: git diff ${base}..HEAD` : ''}\n\`\`\`\n`)
      const reviewPrompt = P.review(round, base)
      let rev = parseReview((await agent(leader, 'review', reviewPrompt, ctxFor(leader, round, iw))).text)
      if (!rev.ok) {
        log('council', `${leader}'s review was not usable (${rev.error}); retrying once`)
        const retryPrompt = `${reviewPrompt}\n\nYour previous reply was not usable: ${rev.error}. Reply with ONLY the JSON object in a \`\`\`json block.`
        rev = parseReview((await agent(leader, 'review', retryPrompt, ctxFor(leader, round, iw))).text)
      }
      const review = rev.ok ? rev.review : { approved: false, summary: `The leader review could not be parsed (${rev.error}).`, rework: {} }
      log('council', `review: ${review.approved ? 'APPROVED' : 'changes requested'} - ${review.summary ?? ''}`)

      const rework = { ...problems }
      for (const [v, text] of Object.entries(review.rework ?? {})) if (vendors.includes(v) && text) rework[v] = rework[v] ? `${rework[v]}\n\n${text}` : String(text)
      if (tests.status !== 0 && !Object.keys(rework).length) for (const v of vendors) rework[v] = 'Integration tests fail.'
      for (const v of Object.keys(rework)) {
        if (tests.status !== 0) rework[v] += `\n\nTest output (${testCmd}):\n${tests.out}`
        if (notes[v]) rework[v] += `\n\n${notes[v]}`
      }
      for (const v in notes) delete notes[v]
      const done = review.approved === true && !Object.keys(rework).length
      db.prepare('INSERT INTO rounds(session, n, result) VALUES (?, ?, ?)').run(session, round, JSON.stringify({ approved: done, tests: tests.status, rework, summary: review.summary }))

      if (done) {
        setStatus('approved')
        log('council', `approved in round ${round}`)
        return true
      }
      if (!rev.ok && !Object.keys(rework).length) {
        setStatus('failed')
        log('council', `${leader} did not return a usable review after retry (${rev.error}); stopping instead of burning an empty rework round`)
        return false
      }
      if (round > maxReworks) {
        setStatus('failed')
        log('council', `not approved after ${maxReworks} rework round(s); details in .council/state.db`)
        return false
      }
      // Rework starts from the merged result, so each vendor sees, and can test against, the others' work.
      const head = git(['rev-parse', 'HEAD'], iw)
      for (const v of Object.keys(rework)) {
        if (merging(v)) continue // mid-conflict: already has their work
        if (tryGit([...ID, 'merge', '-q', '--no-edit', head], wt(v)).ok) { ref[v] = head; rework[v] += `\n\nYour worktree now holds the whole council's merged work from round ${round}.` }
        else tryGit(['merge', '--abort'], wt(v))
      }
      todo = Object.fromEntries(Object.entries(rework).map(([v, f]) => [v, P.rework(v, round + 1, `Leader feedback:\n${f}`)]))
    }
  } catch (e) {
    setStatus(stopping ? 'stopped' : 'failed')
    throw stopping ? new Error(`stopped; the work so far is on the ${branch('*')} branches`) : e
  } finally {
    clearInterval(poll)
    drain()
    releasePorts()
    for (const sym of depState.symlinks) try { if (isSymlink(sym)) fs.unlinkSync(sym) } catch {}
    process.off('SIGINT', quit)
    process.off('SIGTERM', quit)
    if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.off('data', keys); process.stdin.pause() }
    if (rich) setView('council') // results and menus follow in the council room
    if (made) {
      // Stopped mid-turn: keep what the agents had written so far on their branches.
      if (stopping) for (const v of vendors) try { if (!markers(v)) commitAll(wt(v), `styx: ${v} stopped`) } catch {}
      // The branches hold all the work; the checkouts were only scaffolding.
      for (const v of [...vendors, 'integration']) if (!tryGit(['worktree', 'remove', '--force', '--force', wt(v)], repo).ok) fs.rmSync(wt(v), { recursive: true, force: true })
      tryGit(['worktree', 'prune'], repo)
    }
    if (rounds) {
      const into = git(['branch', '--show-current'], repo) || 'HEAD'
      log('council', `result: branch ${branch('integration')}. styx show ${session} to read it, styx export ${session} to put the files in this folder, styx merge ${session} to merge it into ${into}`)
    }
  }
}
