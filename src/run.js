import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import YAML from 'yaml'
import { git, tryGit, ID, log, parseJson, VENDORS } from './util.js'
import { createBus, bus as globalBus } from './events.js'
import { openDb, event, recordUsage, sessionUsage } from './db.js'
import { loadSectors, allowed, ownerOf } from './sectors.js'
import { command, reader } from './vendors.js'
import { rich, setView, elapsed, formatUsage, createTerminalSubscriber } from './render.js'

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

const defaultKids = new Set()
const activeControllers = new Set()
const activePortLocks = new Set()
// Each agent (and test run) runs in its own process group, so stopping it also stops its shells and subagents.
const killGroup = (pid, sig = 'SIGTERM') => {
  if (!pid) return
  try {
    if (process.platform === 'win32') process.kill(pid, sig)
    else process.kill(-pid, sig)
  } catch {}
}
const stopKids = (set, sig = 'SIGTERM') => { for (const k of set) killGroup(k.pid, sig) }
const releaseLocks = (locks = activePortLocks) => {
  for (const f of [...locks]) {
    try { fs.unlinkSync(f) } catch {}
    activePortLocks.delete(f)
  }
}
process.on('exit', () => {
  stopKids(defaultKids)
  for (const c of activeControllers) try { c.stop() } catch {}
  releaseLocks()
})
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
export function runTests(cmd, cwd, { timeout = 30 * 60e3, kids = defaultKids, isStopping = () => false, emit = (ev) => globalBus.emit(ev) } = {}) {
  if (isStopping()) return Promise.reject(new Error('stopped'))
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    kids.add(child)
    emit({ type: 'busy', vendor: 'tests', busy: true, role: 'tests', startedAt: Date.now() })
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
      emit({ type: 'busy', vendor: 'tests', busy: false, role: 'tests' })
      fn()
    }
    const timer = timeout && setTimeout(() => {
      timedOut = true
      push(`test command timed out after ${Math.round(timeout / 1000)}s`)
      killGroup(child.pid, 'SIGTERM')
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), 5000).unref()
    }, timeout)
    child.on('error', (e) => finish(() => { push(e.message); resolve({ status: 1, out: tail.join('\n') }) }))
    child.on('close', (code, signal) => finish(() => {
      if (isStopping()) return reject(new Error('stopped'))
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
export function prepareDeps(repo, iw, testCmd, state, emit = null) {
  const say = (msg) => log('styx', msg, false, emit)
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
    say('reusing node_modules from repo (lockfile unchanged)')
  }

  let effectiveCmd = testCmd
  const m = testCmd && testCmd.match(JS_INSTALL_PREFIX)
  if (m && iwHash && state.nodeHash === iwHash && fs.existsSync(iwPath)) {
    effectiveCmd = m[1]
    say('reusing node_modules (lockfile unchanged, skipping install)')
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

function mergeUsage(acc, delta) {
  if (!delta) return acc
  if (delta.cumulative) {
    return {
      inputTokens: delta.inputTokens,
      outputTokens: delta.outputTokens,
      cacheReadTokens: delta.cacheReadTokens,
      cacheWriteTokens: delta.cacheWriteTokens,
      reasoningTokens: delta.reasoningTokens,
      costUsd: delta.costUsd ?? acc?.costUsd ?? null,
      model: delta.model || acc?.model || null,
    }
  }
  if (!acc) return { ...delta }
  return {
    inputTokens: acc.inputTokens + delta.inputTokens,
    outputTokens: acc.outputTokens + delta.outputTokens,
    cacheReadTokens: acc.cacheReadTokens + delta.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens + delta.cacheWriteTokens,
    reasoningTokens: acc.reasoningTokens + delta.reasoningTokens,
    costUsd: typeof delta.costUsd === 'number' ? (acc.costUsd ?? 0) + delta.costUsd : acc.costUsd,
    model: delta.model || acc.model || null,
  }
}

// Spawn one vendor CLI turn, streaming events and collecting final prose, usage and web sources.
export function spawnAgent(v, role, prompt, ctx) {
  const kids = ctx.kids ?? defaultKids
  const isStopping = ctx.isStopping ?? (() => !!ctx.signal?.aborted)
  const emit = ctx.emit ?? ((ev) => globalBus.emit(ev))
  const room = role === 'exec' ? v : 'council'
  const emitLine = (vendor, msg, dim = false) => {
    for (const line of String(msg).split('\n')) {
      emit({ type: 'line', vendor, room: vendor === v ? room : 'council', text: line, dim, role })
      ctx.onLine?.(line, dim)
    }
  }
  if (isStopping()) return Promise.reject(new Error('stopped'))
  const { cmd, args, env } = command(v, role, prompt, ctx)
  const read = reader(v)
  return new Promise((resolve, reject) => {
    let text = '', final = '', usage = null, errorLine = ''
    const sources = []
    const child = spawn(cmd, args, {
      cwd: ctx.worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, STYX_ROUND: String(ctx.round ?? 0), STYX_VENDOR: v, PORT: String(ctx.port ?? portOf(v)) },
    })
    kids.add(child)
    const onAbort = () => killGroup(child.pid, 'SIGTERM')
    ctx.signal?.addEventListener('abort', onAbort, { once: true })
    // Deliberation and review happen in the council room; exec turns in the vendor's own hall.
    emit({ type: 'room', vendor: v, room })
    const t0 = Date.now()
    emit({ type: 'busy', vendor: v, busy: true, role, startedAt: t0 })
    const timer = ctx.timeout && setTimeout(() => killGroup(child.pid, 'SIGTERM'), ctx.timeout)
    readline.createInterface({ input: child.stdout }).on('line', (l) => {
      let e = null
      try { e = JSON.parse(l) } catch {}
      if (!e || typeof e !== 'object') { text += l + '\n'; return emitLine(v, l, false) } // plain output: fake agents, CLI errors
      const r = read(e)
      for (const [t, dim] of r.lines ?? []) {
        if (!dim) text += t + '\n'
        else if (/^error:/i.test(t)) errorLine = t
        emitLine(v, t, !!dim)
      }
      if (r.final) final = r.final
      if (r.usage) usage = mergeUsage(usage, r.usage)
      if (r.sources?.length) sources.push(...r.sources)
    })
    readline.createInterface({ input: child.stderr }).on('line', (l) => {
      if (NOISE.test(l)) return
      if (l.trim()) errorLine = l.trim()
      emitLine(v, l, true)
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', onAbort)
      kids.delete(child)
      emit({ type: 'busy', vendor: v, busy: false, role })
      emitLine('styx', `${v}: ${e.message}`)
      resolve({ code: -1, text: '', usage, sources, durationMs: Date.now() - t0, errorLine: e.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      ctx.signal?.removeEventListener('abort', onAbort)
      kids.delete(child)
      const durationMs = Date.now() - t0
      emit({ type: 'busy', vendor: v, busy: false, role })
      emit({ type: 'turn-end', vendor: v, role, round: ctx.round ?? 0, code, durationMs, ...(usage ? { usage } : {}) })
      if (role !== 'ping' && !ctx.quietDone) emitLine(v, `${role} turn done in ${elapsed(durationMs)}`, true)
      ctx.drain?.()
      if (isStopping()) return reject(new Error('stopped'))
      if (code) emitLine('styx', `${v} exited with code ${code}`)
      resolve({ code, text: final || text, usage, sources, durationMs, errorLine })
    })
  })
}

// Every member must answer a one-line prompt before anything starts: catches a missing login, an exhausted usage
// limit or an OpenCode model that doesn't exist. Returns { vendor: reason } for the ones that failed.
export async function precheck(vendors, { onResult, effort, opencodeModel, emit, signal } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-ping-'))
  try {
    log('council', `checking that every member answers: ${vendors.join(', ')}`, false, emit)
    const bad = {}
    await Promise.all(vendors.map(async (v) => {
      const r = await spawnAgent(v, 'ping', 'Reply with exactly: OK', {
        worktree: dir, council: dir, session: 'ping', timeout: 120e3, effort, opencodeModel, emit, signal,
      })
      const ok = r.code === 0 && !!r.text.trim()
      const detail = r.errorLine ? `: ${r.errorLine.slice(0, 140)}` : ''
      const reason = ok ? null : r.code === null ? 'no answer within 2 minutes' : r.code ? `exited with code ${r.code}${detail}` : 'gave no answer'
      if (!ok) bad[v] = reason
      onResult?.(v, { ok, reason, durationMs: r.durationMs })
    }))
    return bad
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
  userRevise: (s, note, vendors) =>
    `You are the Council Leader. Your proposed plan for:\n\n${s.goal}\n\n${planJson(s)}\n\nThe user requested changes before coding begins:\n\n${note}\n\n` +
    'Revise the plan to satisfy the user\'s request. Do not edit files. Reply with ONLY the updated JSON object in a ```json block:\n' +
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

// Interactive TTY fallback for plan approval when running `styx run` directly in a terminal without --yes.
async function promptPlanTty(s) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const askLine = (q) => new Promise((res) => rl.question(q, res))
  try {
    process.stdout.write(`\n--- Proposed Plan ---\n${s.plan.trim()}\n\nSectors:\n` +
      Object.entries(s.sectors).map(([k, ps]) => `  ${k}: ${ps.join(', ')} — ${s.tasks[k]}`).join('\n') + '\n\n')
    const ans = (await askLine('Approve plan? [a]ccept / [e]dit / [r]eject (a): ')).trim().toLowerCase()
    if (ans === 'r' || ans === 'reject') return { decision: 'reject', note: '' }
    if (ans === 'e' || ans === 'edit') {
      const note = (await askLine('What should the Leader change? ')).trim()
      return note ? { decision: 'edit', note } : { decision: 'accept', note: '' }
    }
    return { decision: 'accept', note: '' }
  } finally { rl.close() }
}

// Create and start a council session, returning a SessionController that emits structured events and accepts
// stop(), decideVisa(), and decidePlan() calls programmatically (for CLI, TUI, styx serve, and Electron).
export function createSession(goal, opts = {}) {
  const {
    leader, vendors, testCmd, maxReworks = 3, autoApprove = false, checked = false, from,
    includeUncommitted = false, cwd = process.cwd(), effort, opencodeModel,
    yes = false, onPlan = null, awaitPlanApproval = false,
    interactive = false, attachTerminal = false,
  } = opts
  const session = new Date().toISOString().replace(/\D/g, '').slice(0, 17) // with ms: quick follow-ups get distinct ids
  const sessionBus = createBus()
  const unsubTerminal = attachTerminal ? sessionBus.subscribe(createTerminalSubscriber()) : () => {}
  const ring = []
  let seq = 0
  const kids = new Set()
  const stopAbort = new AbortController()
  let stopping = false
  let curStatus = 'starting'
  let curRound = 0
  let curPlan = null
  let pendingPlan = null
  let planWaiter = null
  let busyState = {}
  let latestUsage = { byVendor: {}, total: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null, partialCost: false, durationMs: 0, turns: 0 } }
  let repo = null, council = null, db = null, base = null, effectiveBase = null
  let decideVisaImpl = () => ({ ok: false, error: 'session not initialized' })

  const emit = (ev) => {
    const full = { session, seq: ++seq, ts: Date.now(), ...ev }
    if (full.type === 'busy') {
      if (full.busy) busyState[full.vendor] = full.startedAt ?? full.ts
      else delete busyState[full.vendor]
    }
    ring.push(full)
    if (ring.length > 5000) ring.shift()
    sessionBus.emit(full)
    return full
  }
  const emitCouncil = (text, extra = {}) => emit({ type: 'council', text, ...extra })
  const emitBorder = (text, extra = {}) => emit({ type: 'border', text, ...extra })
  const emitStyx = (text, dim = false) => emit({ type: 'line', vendor: 'styx', room: 'council', text, dim })

  const stop = () => {
    if (stopping) return
    stopping = true
    emitStyx('stopping the council; work so far stays on its branches')
    if (planWaiter) { const w = planWaiter; planWaiter = null; pendingPlan = null; w({ decision: 'reject', stopped: true }) }
    try { stopAbort.abort() } catch {}
    stopKids(kids)
    setTimeout(() => stopKids(kids, 'SIGKILL'), 5000).unref()
  }

  const decidePlan = (decision, note = '') => {
    if (!['accept', 'edit', 'reject'].includes(decision)) return { ok: false, error: 'decision must be accept, edit or reject' }
    if (!planWaiter) return { ok: false, error: 'no plan awaiting approval' }
    const w = planWaiter
    planWaiter = null
    pendingPlan = null
    w({ decision, note: String(note ?? '') })
    return { ok: true }
  }

  const subscribe = (fn, { replay = false, afterSeq = 0 } = {}) => {
    if (replay) {
      for (const ev of ring) {
        if (ev.seq > afterSeq) { try { fn(ev) } catch {} }
      }
    }
    return sessionBus.subscribe(fn)
  }

  const getSnapshot = () => {
    let pendingVisas = []
    if (db) {
      try {
        pendingVisas = db.prepare("SELECT id, vendor, paths, purpose, mode, status, created FROM visas WHERE session = ? AND status = 'pending' ORDER BY id")
          .all(session).map((v) => ({ ...v, paths: JSON.parse(v.paths) }))
      } catch {}
    }
    return {
      id: session, repo, goal, leader, vendors, status: curStatus, round: curRound,
      busy: { ...busyState }, plan: curPlan, pendingPlan, pendingVisas, usage: latestUsage,
      base: effectiveBase, branch: curRound ? `styx/${session}/integration` : null, lastSeq: seq,
    }
  }

  const controller = {
    id: session,
    get repo() { return repo },
    goal, leader, vendors,
    subscribe, stop,
    decideVisa: (status, visaId) => decideVisaImpl(status, visaId),
    decidePlan, getSnapshot,
    promise: null,
  }
  activeControllers.add(controller)

  controller.promise = (async () => {
    let poll = null, drain = () => {}, releasePorts = () => {}, depState = { symlinks: new Set() }
    let detachKeys = () => {}, made = false, rounds = 0, finalOk = false, finalErr = null
    let setStatus = (s) => { curStatus = s }
    let branch = (v) => `styx/${session}/${v}`
    let wt = (v) => path.join(council, 'worktrees', v)
    let markers = () => false
    try {
      const resolved = councilDir(cwd)
      repo = resolved.repo
      council = resolved.council
      if (!checked) {
        const bad = await precheck(vendors, { effort, opencodeModel, emit, signal: stopAbort.signal })
        if (stopping) throw new Error('stopped')
        if (Object.keys(bad).length) throw new Error(`not every member can work: ${Object.entries(bad).map(([v, r]) => `${v} ${r}`).join('; ')}`)
      }
      fs.mkdirSync(path.join(council, 'worktrees'), { recursive: true })
      ensureExcludes(repo)
      db = openDb(council)
      const prev = from && db.prepare('SELECT goal, base FROM sessions WHERE id = ?').get(from)
      const prevResult = prev && tryGit(['rev-parse', '-q', '--verify', `styx/${from}/integration`], repo)
      if (from && !prevResult?.ok) throw new Error(`session ${from} has no result to follow up on (styx cleanup deletes it)`)
      const head = tryGit(['rev-parse', '-q', '--verify', 'HEAD'], repo)
      const dirty = !prev && !!git(['status', '--porcelain'], repo)
      if (prev) {
        base = prevResult.out
        emitCouncil(`following up on session ${from}: the council starts from its result`, { phase: 'init' })
      } else if (dirty && includeUncommitted) {
        base = snapshotWorktree(repo, head.ok ? head.out : null)
        emitCouncil('including uncommitted working tree files (your checkout stays untouched)', { phase: 'init' })
      } else {
        base = head.ok ? head.out : git([...ID, 'commit-tree', git(['mktree'], repo), '-m', 'styx: empty start'], repo)
        if (dirty) emitStyx(`warning: uncommitted changes in the repo are not included (pass --include-uncommitted to include them); the council starts from ${head.ok ? 'HEAD' : 'an empty folder (no commits yet)'}`)
      }
      effectiveBase = prev?.base ?? base
      db.prepare('INSERT INTO sessions(id, goal, leader, base, status) VALUES (?, ?, ?, ?, ?)').run(session, goal, leader, effectiveBase, 'deliberating')
      let workGoal = prev ? `Follow-up to the earlier goal "${prev.goal}", whose result is already in this repository:\n\n${goal}` : goal
      setStatus = (s, detail) => {
        curStatus = s
        if (db) try { db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(s, session) } catch {}
        emit({ type: 'status', status: s, round: curRound, ...(detail ? { detail } : {}) })
      }
      setStatus('deliberating')

      let ports = Object.fromEntries(vendors.map((v) => [v, portOf(v)]))
      const send = (fromV, to, text) => db.prepare('INSERT INTO messages(session, sender, recipient, text) VALUES (?, ?, ?, ?)').run(session, fromV, to, text)

      // Border Control feed + hotkeys. Grants last until the holder's turn ends ('expired' still counts for its edits).
      let lastEvent = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get().m
      const grantsIn = (statuses) => db.prepare(`SELECT vendor, paths FROM visas WHERE session = ? AND mode = 'write_lock' AND status IN (${statuses})`)
        .all(session).map((r) => ({ vendor: r.vendor, paths: JSON.parse(r.paths) }))
      const writeGrants = () => fs.writeFileSync(path.join(council, 'grants.json'), JSON.stringify(grantsIn("'approved'"), null, 2))
      const expire = (v) => {
        const changed = db.prepare("UPDATE visas SET status = 'expired' WHERE session = ? AND vendor = ? AND mode = 'write_lock' AND status = 'approved'").run(session, v).changes
        if (changed) writeGrants()
      }
      writeGrants()

      const decide = (status, visaId = null) => {
        if (!['approved', 'denied'].includes(status)) return { ok: false, error: 'status must be approved or denied' }
        const visa = visaId != null
          ? db.prepare("SELECT id, vendor, paths, purpose, mode FROM visas WHERE session = ? AND id = ? AND status = 'pending'").get(session, Number(visaId))
          : db.prepare("SELECT id, vendor, paths, purpose, mode FROM visas WHERE session = ? AND status = 'pending' ORDER BY id").get(session)
        if (!visa) {
          if (visaId == null) emitBorder('no pending write_lock visa')
          return { ok: false, error: 'no pending write_lock visa' }
        }
        db.prepare('UPDATE visas SET status = ? WHERE id = ?').run(status, visa.id)
        writeGrants()
        const paths = JSON.parse(visa.paths)
        const text = `visa #${visa.id} for ${visa.vendor} ${status}: ${paths.join(', ')}`
        event(db, session, 'border', text)
        emit({ type: 'visa', id: visa.id, vendor: visa.vendor, paths, purpose: visa.purpose, mode: visa.mode, status, text })
        return { ok: true, visa: { ...visa, paths, status } }
      }
      decideVisaImpl = decide

      drain = () => {
        for (const e of db.prepare('SELECT id, kind, text FROM events WHERE id > ? AND session = ? ORDER BY id').all(lastEvent, session)) {
          lastEvent = e.id
          if (e.kind === 'council') {
            const m = e.text.match(/^(\w+) -> (\S+): ([\s\S]*)$/)
            emitCouncil(e.text, m ? { from: m[1], to: m[2], message: m[3] } : {})
          } else if (e.kind === 'visa') {
            const vm = e.text.match(/^#(\d+)/)
            const row = vm && db.prepare('SELECT id, vendor, paths, purpose, mode, status FROM visas WHERE id = ?').get(Number(vm[1]))
            if (row) emit({ type: 'visa', id: row.id, vendor: row.vendor, paths: JSON.parse(row.paths), purpose: row.purpose, mode: row.mode, status: row.status, text: e.text })
            else emitBorder(e.text)
          } else {
            if (!/^visa #\d+ for \S+ (approved|denied):/.test(e.text)) emitBorder(e.text)
          }
        }
        if (autoApprove && db.prepare("SELECT 1 FROM visas WHERE session = ? AND status = 'pending'").get(session)) decide('approved')
      }
      poll = setInterval(drain, 500)

      const ctxFor = (v, round, worktree = wt(v)) => ({
        worktree, round, council, session, drain, port: ports[v],
        effort, opencodeModel, kids, isStopping: () => stopping, signal: stopAbort.signal, emit,
      })

      const runAgent = async (v, role, prompt, ctx) => {
        const res = await spawnAgent(v, role, prompt, ctx)
        if (res.usage && role !== 'ping') {
          recordUsage(db, { session, round: ctx.round ?? 0, vendor: v, role, ...res.usage, durationMs: res.durationMs })
          latestUsage = sessionUsage(db, session)
          emit({ type: 'usage', vendor: v, role, round: ctx.round ?? 0, ...res.usage, totals: latestUsage.byVendor, total: latestUsage.total })
        }
        return res
      }

      // Tabs: 0 is the council room, 1..n each member's hall; Tab cycles.
      const tabs = ['council', ...vendors]
      let tab = 0
      const keys = (buf) => {
        const k = buf.toString()
        if (rich && (k === '\t' || tabs[k])) setView(tabs[tab = k === '\t' ? (tab + 1) % tabs.length : Number(k)])
        else if (k === 'a') decide('approved')
        else if (k === 'd') decide('denied')
        else if (k === 'q' || k === '\u0003') stop()
      }
      const attachKeys = () => {
        if (!interactive || !process.stdin.isTTY) return
        process.stdin.setRawMode(true)
        process.stdin.on('data', keys)
        process.stdin.resume()
      }
      detachKeys = () => {
        if (!interactive || !process.stdin.isTTY) return
        process.stdin.setRawMode(false)
        process.stdin.off('data', keys)
        process.stdin.pause()
      }
      if (interactive) {
        attachKeys()
        if (process.stdin.isTTY && !rich) emitStyx('keys: a = approve visa, d = deny visa, q = stop')
        process.once('SIGINT', stop)
        process.once('SIGTERM', stop)
      }

      // Hard border: changes the hook could not see (shell writes) are reverted on the branch and forwarded to the owner.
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
      markers = (v) => merging(v) && git(['diff', '--name-only', '--diff-filter=U'], wt(v)).split('\n').filter(Boolean)
        .some((f) => { try { return /^(<{7}|>{7})( |$)/m.test(fs.readFileSync(path.join(wt(v), f), 'utf8')) } catch { return false } })
      const endTurnOf = (v, msg) => {
        if (markers(v)) event(db, session, 'border', `${v} left conflict markers; nothing committed`)
        else { commitAll(wt(v), msg); police(v) }
        expire(v)
        drain()
      }
      const discardPlanningWrites = (vs) => {
        for (const v of vs) {
          if (!git(['status', '--porcelain'], wt(v))) continue
          emitBorder(`${v} changed files while planning; discarded`, { vendor: v, kind: 'planning-dirty' })
          git(['reset', '-q', '--hard'], wt(v))
          git(['clean', '-qfd'], wt(v))
        }
      }

      ;({ ports, release: releasePorts } = await allocatePorts(vendors))
      // 0. Worktrees: every agent works in a Styx worktree, even when it only reads; your checkout is never touched.
      for (const v of [...vendors, 'integration']) {
        fs.rmSync(wt(v), { recursive: true, force: true })
        tryGit(['worktree', 'prune'], repo)
        git(['worktree', 'add', '-q', '-B', branch(v), wt(v), base], repo)
      }
      made = true

      // 1. Deliberate, read-only: the leader drafts, the others object, the leader revises. Nobody codes before lock.
      const askPlan = async (prompt, label) => {
        let res = parsePlan((await runAgent(leader, 'plan', prompt, ctxFor(leader, 0))).text, workGoal, vendors)
        if (!res.ok) {
          emitCouncil(`${leader}'s ${label} was not usable (${res.error}); retrying once`)
          const retryPrompt = `${prompt}\n\nYour previous reply was not usable: ${res.error}. Reply with ONLY the JSON object in a \`\`\`json block.`
          res = parsePlan((await runAgent(leader, 'plan', retryPrompt, ctxFor(leader, 0))).text, workGoal, vendors)
        }
        return res
      }
      emitCouncil(`session ${session}: ${leader} drafts the plan`, { phase: 'deliberating' })
      const draft = await askPlan(P.draft(workGoal, leader, vendors), 'draft')
      if (!draft.ok) throw new Error(`${leader} did not return a usable plan (${draft.error})`)
      let s = draft.plan
      let revision = 1
      emit({ type: 'plan', status: 'draft', revision, ...s })
      const others = vendors.filter((v) => v !== leader)
      if (others.length) {
        emitCouncil(`draft: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}; ${others.join(', ')} review it`)
        const replies = await Promise.all(others.map((v) => runAgent(v, 'consult', P.consult(v, leader, s), ctxFor(v, 0))))
        const objections = others.map((v, i) => [v, parseJson(replies[i].text)]).filter(([, r]) => r?.agree === false && r.objections).map(([v, r]) => [v, String(r.objections)])
        if (objections.length) {
          emitCouncil(`objections from ${objections.map(([v]) => v).join(', ')}; ${leader} revises the plan`)
          const rev = await askPlan(P.revise(s, objections, vendors), 'revision')
          if (rev.ok) { s = rev.plan; revision++; emit({ type: 'plan', status: 'revised', revision, ...s }) }
          else emitCouncil(`the revision was not usable (${rev.error}); keeping the draft`)
        }
      }
      discardPlanningWrites(vendors)

      // 1b. Optional human plan approval gate (#26)
      const needsApproval = !yes && (typeof onPlan === 'function' || awaitPlanApproval || (interactive && process.stdin.isTTY))
      if (needsApproval) {
        for (;;) {
          if (stopping) throw new Error('stopped')
          pendingPlan = { revision, ...s }
          setStatus('awaiting-plan')
          let planPromise = null
          if (awaitPlanApproval && typeof onPlan !== 'function') {
            planPromise = new Promise((res) => { planWaiter = res })
          }
          emit({ type: 'plan', status: 'pending-approval', revision, ...s })
          let choice
          if (typeof onPlan === 'function') {
            detachKeys()
            try { choice = await onPlan(s, controller) } finally { attachKeys() }
          } else if (planPromise) {
            choice = await planPromise
          } else {
            detachKeys()
            try { choice = await promptPlanTty(s) } finally { attachKeys() }
          }
          pendingPlan = null
          if (stopping || choice?.stopped) throw new Error('stopped')
          const dec = choice?.decision ?? 'accept'
          if (dec === 'accept') break
          if (dec === 'reject') {
            setStatus('rejected')
            emit({ type: 'plan', status: 'rejected', revision, ...s, note: choice?.note ?? '' })
            emitCouncil('plan rejected; ending session')
            return false
          }
          if (dec === 'edit') {
            setStatus('deliberating')
            emitCouncil(`revising plan based on user feedback: ${choice.note}`)
            const rev = await askPlan(P.userRevise(s, choice.note || 'Please improve the plan.', vendors), 'user revision')
            discardPlanningWrites([leader])
            if (rev.ok) { s = rev.plan; revision++; emit({ type: 'plan', status: 'revised', revision, ...s, note: choice.note }) }
            else emitCouncil(`the revision was not usable (${rev.error}); keeping the previous plan`)
          }
        }
      }

      curPlan = { ...s }
      fs.writeFileSync(path.join(council, 'plan.md'), s.plan)
      fs.writeFileSync(path.join(council, 'sectors.yaml'), YAML.stringify(s.sectors))
      db.prepare('UPDATE sessions SET plan = ?, sectors = ?, tasks = ? WHERE id = ?')
        .run(s.plan, JSON.stringify(s.sectors), JSON.stringify(s.tasks), session)
      emit({ type: 'plan', status: 'locked', revision, ...s })
      emitCouncil(`plan locked: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)

      // 2. Execute, integrate, review, rework
      setStatus('executing')
      const iw = wt('integration')
      let todo = Object.fromEntries(vendors.map((v) => [v, P.exec(v, s, ports[v])]))
      for (let round = 1; ; round++) {
        rounds = round
        curRound = round
        emitCouncil(`round ${round}: ${Object.keys(todo).join(', ')} working`, { phase: 'executing', round })
        await Promise.all(Object.entries(todo).map(([v, prompt]) => runAgent(v, 'exec', prompt, ctxFor(v, round))))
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
          emitCouncil(`delivering mail${pass > 1 ? ` (pass ${pass})` : ''} to ${unread.map((u) => u.recipient).join(', ')}`, { phase: 'mail', round })
          await Promise.all(unread.map((u) => runAgent(u.recipient, 'exec', P.rework(u.recipient, round, `Council messages for you; apply what is reasonable inside your sector:\n${u.m}`), ctxFor(u.recipient, round))))
          for (const u of unread) endTurnOf(u.recipient, `styx: ${u.recipient} round ${round} mail${pass > 1 ? ` ${pass}` : ''}`)
        }
        const leftover = db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE session = ? AND read = 0 AND recipient IN (${vPlaceholders})`).get(session, ...vendors).n
        if (leftover) emitCouncil(`mail delivery capped after ${MAX_MAIL_PASSES} passes (${leftover} unread message${leftover === 1 ? '' : 's'} left)`)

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
        drain()

        let tests = { status: 0, out: '(no --test-cmd given)' }
        if (testCmd) {
          const deps = prepareDeps(repo, iw, testCmd, depState, emit)
          emitStyx(`running tests: ${deps.effectiveCmd}`)
          tests = await runTests(deps.effectiveCmd, iw, { kids, isStopping: () => stopping, emit })
          deps.record(tests.status)
          emitStyx(`tests ${tests.status === 0 ? 'passed' : `FAILED (exit ${tests.status})`}`)
        }

        // The leader gets the diff itself (agy can't run git read-only), capped for huge rounds.
        setStatus('reviewing')
        const stat = git(['diff', '--stat', base, 'HEAD'], iw), diff = git(['diff', base, 'HEAD'], iw).split('\n'), MAX = 3000
        fs.writeFileSync(path.join(iw, '.styx-review.md'),
          `# Round ${round} review\n\nBase: ${base}\n\n## Diff stat\n\n${stat || '(empty)'}\n\n## Tests (exit ${tests.status})\n\n\`\`\`\n${tests.out}\n\`\`\`\n\n` +
          `## Problems found by Styx\n\n${[...Object.entries(problems), ...Object.entries(notes)].map(([v, p]) => `- ${v}: ${p}`).join('\n') || 'none'}\n\n` +
          `## Diff\n\n\`\`\`diff\n${diff.slice(0, MAX).join('\n')}${diff.length > MAX ? `\n… ${diff.length - MAX} more lines: git diff ${base}..HEAD` : ''}\n\`\`\`\n`)
        const reviewPrompt = P.review(round, base)
        let rev = parseReview((await runAgent(leader, 'review', reviewPrompt, ctxFor(leader, round, iw))).text)
        if (!rev.ok) {
          emitCouncil(`${leader}'s review was not usable (${rev.error}); retrying once`)
          const retryPrompt = `${reviewPrompt}\n\nYour previous reply was not usable: ${rev.error}. Reply with ONLY the JSON object in a \`\`\`json block.`
          rev = parseReview((await runAgent(leader, 'review', retryPrompt, ctxFor(leader, round, iw))).text)
        }
        const review = rev.ok ? rev.review : { approved: false, summary: `The leader review could not be parsed (${rev.error}).`, rework: {} }
        emitCouncil(`review: ${review.approved ? 'APPROVED' : 'changes requested'} - ${review.summary ?? ''}`, { phase: 'reviewing', round })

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
          emitCouncil(`approved in round ${round}`)
          finalOk = true
          return true
        }
        if (!rev.ok && !Object.keys(rework).length) {
          setStatus('failed')
          emitCouncil(`${leader} did not return a usable review after retry (${rev.error}); stopping instead of burning an empty rework round`)
          return false
        }
        if (round > maxReworks) {
          setStatus('failed')
          emitCouncil(`not approved after ${maxReworks} rework round(s); details in .council/state.db`)
          return false
        }
        setStatus('executing')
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
      finalErr = stopping ? `stopped; the work so far is on the ${branch('*')} branches` : e.message
      setStatus(stopping ? 'stopped' : 'failed')
      throw stopping ? new Error(finalErr) : e
    } finally {
      if (poll) clearInterval(poll)
      try { drain() } catch {}
      releasePorts()
      for (const sym of depState.symlinks) try { if (isSymlink(sym)) fs.unlinkSync(sym) } catch {}
      if (interactive) {
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
        detachKeys()
        if (rich) setView('council')
      }
      if (made) {
        if (stopping) for (const v of vendors) try { if (!markers(v)) commitAll(wt(v), `styx: ${v} stopped`) } catch {}
        for (const v of [...vendors, 'integration']) if (!tryGit(['worktree', 'remove', '--force', '--force', wt(v)], repo).ok) fs.rmSync(wt(v), { recursive: true, force: true })
        tryGit(['worktree', 'prune'], repo)
      }
      if (latestUsage.total.turns) {
        const parts = Object.entries(latestUsage.byVendor).map(([v, u]) => `${v} ${formatUsage(u)}`).filter((x) => x.trim())
        emitStyx(`usage: total ${formatUsage(latestUsage.total)}${parts.length ? ` (${parts.join(', ')})` : ''}`)
      }
      if (rounds) {
        const into = git(['branch', '--show-current'], repo) || 'HEAD'
        emitCouncil(`result: branch ${branch('integration')}. styx show ${session} to read it, styx export ${session} to put the files in this folder, styx merge ${session} to merge it into ${into}`)
      }
      emit({
        type: 'session-end', status: curStatus, ok: finalOk, rounds,
        ...(rounds ? { branch: branch('integration') } : {}),
        base: effectiveBase, usage: latestUsage, ...(finalErr ? { error: finalErr } : {}),
      })
      if (db) { try { db.close() } catch {}; db = null }
      activeControllers.delete(controller)
      unsubTerminal()
    }
  })()

  return controller
}

// Backwards-compatible CLI/TUI entry point.
export async function run(goal, opts = {}) {
  return createSession(goal, { interactive: true, attachTerminal: true, ...opts }).promise
}
