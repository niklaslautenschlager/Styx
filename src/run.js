import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawn, spawnSync } from 'node:child_process'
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
// Each agent runs in its own process group, so stopping it also stops its shells and subagents.
const stopAll = (sig = 'SIGTERM') => { for (const k of kids) try { process.kill(-k.pid, sig) } catch {} }
// Set by q: every running and later agent turn rejects, so run() unwinds instead of the process exiting.
let stopping = false
process.on('exit', stopAll)
const NOISE = /^Reading additional input from stdin/ // codex says this even with stdin closed

// Each vendor gets its own port block, so dev servers in parallel worktrees don't collide.
export const portOf = (v) => 4100 + 100 * VENDORS.indexOf(v)

function agent(v, role, prompt, ctx) {
  if (stopping) return Promise.reject(new Error('stopped'))
  const { cmd, args, env } = command(v, role, prompt, ctx)
  const read = reader(v)
  return new Promise((resolve, reject) => {
    let text = '', final = ''
    const child = spawn(cmd, args, {
      cwd: ctx.worktree, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, STYX_ROUND: String(ctx.round ?? 0), STYX_VENDOR: v, PORT: String(portOf(v)) },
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
  exec: (v, s) =>
    `You are ${v} on the Styx engineering council. Goal:\n\n${s.goal}\n\nPlan:\n\n${s.plan}\n\n` +
    `Your sector (the only paths you may edit): ${s.sectors[v].join(', ')}\n` +
    `Other sectors: ${Object.entries(s.sectors).filter(([k]) => k !== v).map(([k, ps]) => `${k}: ${ps.join(', ')}`).join('; ') || 'none'}\n\n` +
    `Your task: ${s.tasks[v]}\n\nRules:\n` +
    '- You are in your own git worktree (the current directory); the others work in parallel in theirs. Edits outside your sector are ' +
    'blocked, and Styx reverts any that slip through (e.g. shell writes) after your turn.\n' +
    '- Need a change in another sector? Call the styx MCP tool request_visa (mode "ask_owner" preferred) or send_message.\n' +
    '- Call read_messages before you finish and handle requests addressed to you.\n' +
    `- If you start a server, use port ${portOf(v)}-${portOf(v) + 99} ($PORT is ${portOf(v)}).\n` +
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

// A usable plan gives every member a sector (a list of paths) and a task.
function planOf(text, goal, vendors) {
  const d = parseJson(text)
  const ok = typeof d?.plan === 'string' && vendors.every((v) =>
    Array.isArray(d.sectors?.[v]) && d.sectors[v].length && d.sectors[v].every((p) => typeof p === 'string') && d.tasks?.[v])
  return ok ? { goal, plan: d.plan, sectors: Object.fromEntries(vendors.map((v) => [v, d.sectors[v]])), tasks: Object.fromEntries(vendors.map((v) => [v, String(d.tasks[v])])) } : null
}

// from: a session id to follow up on. The council starts from that session's result, and the new session keeps its
// base, so show, export and merge carry both.
export async function run(goal, { leader, vendors, testCmd, maxReworks, autoApprove, checked, from }) {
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
  // A repo without commits gets an empty root commit to start from; the user's branch is left unborn.
  const head = tryGit(['rev-parse', '-q', '--verify', 'HEAD'], repo)
  const base = prev ? prevResult.out : head.ok ? head.out : git([...ID, 'commit-tree', git(['mktree'], repo), '-m', 'styx: empty start'], repo)
  if (prev) log('council', `following up on session ${from}: the council starts from its result`)
  else if (git(['status', '--porcelain'], repo)) log('styx', `warning: uncommitted changes in the repo are not included; the council starts from ${head.ok ? 'HEAD' : 'an empty folder (no commits yet)'}`)
  db.prepare('INSERT INTO sessions(id, goal, leader, base, status) VALUES (?, ?, ?, ?, ?)').run(session, goal, leader, prev?.base ?? base, 'deliberating')
  if (prev) goal = `Follow-up to the earlier goal "${prev.goal}", whose result is already in this repository:\n\n${goal}`
  const setStatus = (s) => db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(s, session)
  const branch = (v) => `styx/${session}/${v}`
  const wt = (v) => path.join(council, 'worktrees', v)
  const ctxFor = (v, round, worktree = wt(v)) => ({ worktree, round, council, session, drain })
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
    // 0. Worktrees: every agent works in a Styx worktree, even when it only reads; your checkout is never touched.
    for (const v of [...vendors, 'integration']) {
      fs.rmSync(wt(v), { recursive: true, force: true })
      tryGit(['worktree', 'prune'], repo)
      git(['worktree', 'add', '-q', '-B', branch(v), wt(v), base], repo)
    }
    made = true

    // 1. Deliberate, read-only: the leader drafts, the others object, the leader locks. Nobody codes before that.
    log('council', `session ${session}: ${leader} drafts the plan`)
    let s = planOf((await agent(leader, 'plan', P.draft(goal, leader, vendors), ctxFor(leader, 0))).text, goal, vendors)
    if (!s) throw new Error(`${leader} did not return a usable plan (needs plan, sectors and tasks for every member)`)
    const others = vendors.filter((v) => v !== leader)
    if (others.length) {
      log('council', `draft: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}; ${others.join(', ')} review it`)
      const replies = await Promise.all(others.map((v) => agent(v, 'consult', P.consult(v, leader, s), ctxFor(v, 0))))
      // shortcut: one negotiation round (draft, objections, revision); loop here if plans need more back and forth.
      const objections = others.map((v, i) => [v, parseJson(replies[i].text)]).filter(([, r]) => r?.agree === false && r.objections).map(([v, r]) => [v, String(r.objections)])
      if (objections.length) {
        log('council', `objections from ${objections.map(([v]) => v).join(', ')}; ${leader} revises the plan`)
        s = planOf((await agent(leader, 'plan', P.revise(s, objections, vendors), ctxFor(leader, 0))).text, goal, vendors) ??
          (log('council', 'the revision was not usable; keeping the draft'), s)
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
    log('council', `plan locked: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)

    // 2. Execute, integrate, review, rework
    setStatus('executing')
    const iw = wt('integration')
    let todo = Object.fromEntries(vendors.map((v) => [v, P.exec(v, s)]))
    for (let round = 1; ; round++) {
      rounds = round
      log('council', `round ${round}: ${Object.keys(todo).join(', ')} working`)
      await Promise.all(Object.entries(todo).map(([v, prompt]) => agent(v, 'exec', prompt, ctxFor(v, round))))
      for (const v of Object.keys(todo)) endTurnOf(v, `styx: ${v} round ${round}`)

      // Diplomatic protocol: owners apply requests that arrived after they finished.
      const unread = db.prepare('SELECT recipient, group_concat(sender || \': \' || text, char(10)) AS m FROM messages WHERE session = ? AND read = 0 GROUP BY recipient').all(session)
      if (unread.length) {
        db.prepare('UPDATE messages SET read = 1 WHERE session = ?').run(session)
        log('council', `delivering mail to ${unread.map((u) => u.recipient).join(', ')}`)
        await Promise.all(unread.map((u) => agent(u.recipient, 'exec', P.rework(u.recipient, round, `Council messages for you; apply what is reasonable inside your sector:\n${u.m}`), ctxFor(u.recipient, round))))
        for (const u of unread) endTurnOf(u.recipient, `styx: ${u.recipient} round ${round} mail`)
      }

      // Integrate. A conflict goes back to its vendor: Styx merges the others' work into that vendor's worktree to resolve.
      const problems = {}
      git(['reset', '-q', '--hard', base], iw)
      git(['clean', '-qfd'], iw)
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
        log('styx', `running tests: ${testCmd}`)
        const r = spawnSync('sh', ['-c', testCmd], { cwd: iw, encoding: 'utf8', maxBuffer: 64 << 20, timeout: 30 * 60e3 })
        tests = { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.split('\n').slice(-200).join('\n') }
        log('styx', `tests ${tests.status === 0 ? 'passed' : `FAILED (exit ${tests.status})`}`)
      }

      // The leader gets the diff itself (agy can't run git read-only), capped for huge rounds.
      const stat = git(['diff', '--stat', base, 'HEAD'], iw), diff = git(['diff', base, 'HEAD'], iw).split('\n'), MAX = 3000
      fs.writeFileSync(path.join(iw, '.styx-review.md'),
        `# Round ${round} review\n\nBase: ${base}\n\n## Diff stat\n\n${stat || '(empty)'}\n\n## Tests (exit ${tests.status})\n\n\`\`\`\n${tests.out}\n\`\`\`\n\n` +
        `## Problems found by Styx\n\n${[...Object.entries(problems), ...Object.entries(notes)].map(([v, p]) => `- ${v}: ${p}`).join('\n') || 'none'}\n\n` +
        `## Diff\n\n\`\`\`diff\n${diff.slice(0, MAX).join('\n')}${diff.length > MAX ? `\n… ${diff.length - MAX} more lines: git diff ${base}..HEAD` : ''}\n\`\`\`\n`)
      const review = parseJson((await agent(leader, 'review', P.review(round, base), ctxFor(leader, round, iw))).text)
        ?? { approved: false, summary: 'The leader review could not be parsed.', rework: {} }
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
