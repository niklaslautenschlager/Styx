import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { spawn, spawnSync } from 'node:child_process'
import YAML from 'yaml'
import { git, tryGit, ID, log, parseJson } from './util.js'
import { openDb, event } from './db.js'
import { loadSectors, loadGrants, allowed } from './sectors.js'
import { install, command } from './vendors.js'
import { rich, setBusy, endTurn } from './render.js'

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

function agent(v, role, prompt, ctx) {
  const { cmd, args, env, outFile } = command(v, role, prompt, ctx)
  if (outFile) fs.rmSync(outFile, { force: true })
  return new Promise((resolve) => {
    let out = ''
    const child = spawn(cmd, args, { cwd: ctx.cwd, env: { ...process.env, ...env, STYX_ROUND: String(ctx.round ?? 0) }, stdio: ['ignore', 'pipe', 'pipe'] })
    kids.add(child)
    setBusy(v, true)
    readline.createInterface({ input: child.stdout }).on('line', (l) => { out += l + '\n'; log(v, l) })
    readline.createInterface({ input: child.stderr }).on('line', (l) => log(v, l, true))
    child.on('error', (e) => { kids.delete(child); setBusy(v, false); log('styx', `${v}: ${e.message}`); resolve({ code: -1, text: '' }) })
    child.on('close', (code) => {
      kids.delete(child)
      setBusy(v, false)
      endTurn(v)
      ctx.drain?.()
      if (code) log('styx', `${v} exited with code ${code}`)
      let text = out
      if (outFile) try { text = fs.readFileSync(outFile, 'utf8') } catch {}
      resolve({ code, text })
    })
  })
}

function commitAll(wt, msg) {
  git(['add', '-A'], wt)
  if (tryGit(['diff', '--cached', '--quiet'], wt).ok) return false
  git([...ID, 'commit', '-q', '--no-verify', '-m', msg], wt)
  return true
}

const P = {
  propose: (goal, me, vendors) =>
    `You are ${me}, one engineer on a council (${vendors.join(', ')}) that will build:\n\n${goal}\n\n` +
    'Inspect this repository READ-ONLY; do not edit anything. Reply with a proposal under 300 words: the architecture, ' +
    'and how to split the work into non-overlapping directory sectors, one per engineer.',
  decide: (goal, vendors, proposals) =>
    `You are the Council Leader. Goal:\n\n${goal}\n\nProposals:\n\n` +
    proposals.map((p, i) => `--- ${vendors[i]} ---\n${p.text.trim() || '(no answer)'}`).join('\n\n') +
    '\n\nDecide the plan. Do not edit files. Reply with ONLY a JSON object in a ```json block:\n' +
    `{"plan": "<markdown plan>", "sectors": {"<vendor>": ["dir/", "file"]}, "tasks": {"<vendor>": "<task>"}}\n` +
    `Every engineer in [${vendors.join(', ')}] needs a task and a sector of repo-relative path prefixes. Sectors must not overlap.`,
  exec: (v, s) =>
    `You are ${v} on the Styx engineering council. Goal:\n\n${s.goal}\n\nPlan:\n\n${s.plan}\n\n` +
    `Your sector (the only paths you may edit): ${s.sectors[v].join(', ')}\n` +
    `Other sectors: ${Object.entries(s.sectors).filter(([k]) => k !== v).map(([k, ps]) => `${k}: ${ps.join(', ')}`).join('; ')}\n\n` +
    `Your task: ${s.tasks[v]}\n\nRules:\n` +
    '- You are in your own git worktree (the current directory). Edits outside your sector are blocked.\n' +
    '- Need a change in another sector? Call the styx MCP tool request_visa (mode "ask_owner" preferred) or send_message.\n' +
    '- Call read_messages before you finish and handle requests addressed to you.\n' +
    '- Do not commit; Styx commits for you. Use your own subagents freely.\n' +
    '- End with a short summary of what you changed.',
  rework: (v, round, feedback) =>
    `You are ${v} on the Styx council, round ${round}. Stay inside your sector; same rules as before.\n\n${feedback}\n\nEnd with a short summary.`,
  review: (round, base) =>
    `You are the Council Leader reviewing round ${round}. The current directory is the integration branch with all sectors merged. ` +
    `Read .styx-review.md (diff stat, test output, problems) and inspect the changes read-only, e.g. git diff ${base}..HEAD. Do not edit. ` +
    'Reply with ONLY a JSON object in a ```json block:\n' +
    '{"approved": true|false, "summary": "<one paragraph>", "rework": {"<vendor>": "<specific instructions>"}}',
}

export async function run(goal, { leader, vendors, testCmd, maxReworks, autoApprove }) {
  const { repo, council } = councilDir()
  fs.mkdirSync(path.join(council, 'worktrees'), { recursive: true })
  ensureExcludes(repo)
  const db = openDb(council)
  const session = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  const base = git(['rev-parse', 'HEAD'], repo)
  if (git(['status', '--porcelain'], repo)) log('styx', 'warning: uncommitted changes in the repo are not included; the council starts from HEAD')
  db.prepare('INSERT INTO sessions(id, goal, leader, base, status) VALUES (?, ?, ?, ?, ?)').run(session, goal, leader, base, 'deliberating')
  fs.writeFileSync(path.join(council, 'current'), session)
  const setStatus = (s) => db.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(s, session)
  const ctxFor = (v, cwd, round) => ({ cwd, round, council, session, worktree: cwd, outFile: path.join(council, `last-${v}.txt`), drain })

  // Border Control feed + hotkeys
  let lastEvent = db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM events').get().m
  const writeGrants = () => fs.writeFileSync(path.join(council, 'grants.json'), JSON.stringify(
    db.prepare("SELECT vendor, paths FROM visas WHERE session = ? AND mode = 'write_lock' AND status = 'approved'").all(session)
      .map((r) => ({ vendor: r.vendor, paths: JSON.parse(r.paths) })), null, 2))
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
    for (const k of kids) k.kill('SIGTERM')
    setStatus('stopped')
    log('styx', 'stopped; worktrees kept in .council/worktrees (styx cleanup removes them)')
    process.exit(130)
  }
  const keys = (buf) => {
    const k = buf.toString()
    if (k === 'a') decide('approved')
    else if (k === 'd') decide('denied')
    else if (k === 'q' || k === '\u0003') quit()
  }
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.on('data', keys)
    if (!rich) log('styx', 'keys: a = approve visa, d = deny visa, q = quit (keeps worktrees)')
  }

  try {
    // 1. Deliberate (read-only, in the repo itself)
    log('council', `session ${session}: deliberating, leader ${leader}`)
    const proposals = await Promise.all(vendors.map((v) => agent(v, 'propose', P.propose(goal, v, vendors), ctxFor(v, repo, 0))))
    const decision = parseJson((await agent(leader, 'decide', P.decide(goal, vendors, proposals), ctxFor(leader, repo, 0))).text)
    const bad = !decision?.plan || vendors.some((v) => !Array.isArray(decision.sectors?.[v]) || !decision.sectors[v].length || !decision.tasks?.[v])
    if (bad) throw new Error('the leader did not return a usable plan (needs plan, sectors and tasks for every vendor)')
    const s = { goal, plan: decision.plan, sectors: Object.fromEntries(vendors.map((v) => [v, decision.sectors[v]])), tasks: decision.tasks }
    fs.writeFileSync(path.join(council, 'plan.md'), s.plan)
    fs.writeFileSync(path.join(council, 'sectors.yaml'), YAML.stringify(s.sectors))
    log('council', `plan locked: ${Object.entries(s.sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)

    // 2. Worktrees
    const branch = (v) => `styx/${session}/${v}`
    const wt = (v) => path.join(council, 'worktrees', v)
    for (const v of [...vendors, 'integration']) {
      fs.rmSync(wt(v), { recursive: true, force: true })
      tryGit(['worktree', 'prune'], repo)
      git(['worktree', 'add', '-q', '-B', branch(v), wt(v), base], repo)
      if (v !== 'integration') install(v, { council, session, worktree: wt(v) })
    }

    // 3. Execute, integrate, review, rework
    setStatus('executing')
    let todo = Object.fromEntries(vendors.map((v) => [v, P.exec(v, s)]))
    for (let round = 1; ; round++) {
      log('council', `round ${round}: ${Object.keys(todo).join(', ')} working`)
      await Promise.all(Object.entries(todo).map(([v, prompt]) => agent(v, 'exec', prompt, ctxFor(v, wt(v), round))))
      for (const v of Object.keys(todo)) commitAll(wt(v), `styx: ${v} round ${round}`)

      // Diplomatic protocol: owners apply requests that arrived after they finished.
      const unread = db.prepare('SELECT recipient, group_concat(sender || \': \' || text, char(10)) AS m FROM messages WHERE session = ? AND read = 0 GROUP BY recipient').all(session)
      if (unread.length) {
        db.prepare('UPDATE messages SET read = 1 WHERE session = ?').run(session)
        log('council', `delivering mail to ${unread.map((u) => u.recipient).join(', ')}`)
        await Promise.all(unread.map((u) => agent(u.recipient, 'exec', P.rework(u.recipient, round, `Council messages for you; apply what is reasonable inside your sector:\n${u.m}`), ctxFor(u.recipient, wt(u.recipient), round))))
        for (const u of unread) commitAll(wt(u.recipient), `styx: ${u.recipient} round ${round} mail`)
      }

      // Integrate: sector compliance (catches shell writes the hook can't see), then merge.
      const problems = {}
      const grants = loadGrants(council), sectors = loadSectors(council)
      git(['reset', '-q', '--hard', base], wt('integration'))
      for (const v of vendors) {
        const foreign = git(['diff', '--name-only', base, branch(v)], repo).split('\n').filter((f) => f && !allowed(v, f, sectors, grants))
        if (foreign.length) { problems[v] = `You changed files outside your sector without a visa; revert them: ${foreign.join(', ')}`; continue }
        const m = tryGit([...ID, 'merge', '-q', '--no-ff', '--no-edit', branch(v)], wt('integration'))
        if (!m.ok) { tryGit(['merge', '--abort'], wt('integration')); problems[v] = `Your branch conflicts with the others on merge:\n${m.out}` }
      }
      for (const [v, p] of Object.entries(problems)) event(db, session, 'border', `${v}: ${p.split('\n')[0]}`)

      let tests = { status: 0, out: '(no --test-cmd given)' }
      if (testCmd) {
        log('styx', `running tests: ${testCmd}`)
        const r = spawnSync('sh', ['-c', testCmd], { cwd: wt('integration'), encoding: 'utf8', maxBuffer: 64 << 20, timeout: 30 * 60e3 })
        tests = { status: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`.split('\n').slice(-200).join('\n') }
        log('styx', `tests ${tests.status === 0 ? 'passed' : `FAILED (exit ${tests.status})`}`)
      }

      const stat = git(['diff', '--stat', base, 'HEAD'], wt('integration'))
      fs.writeFileSync(path.join(wt('integration'), '.styx-review.md'),
        `# Round ${round} review\n\nBase: ${base}\n\n## Diff stat\n\n${stat || '(empty)'}\n\n## Tests (exit ${tests.status})\n\n\`\`\`\n${tests.out}\n\`\`\`\n\n` +
        `## Problems found by Styx\n\n${Object.entries(problems).map(([v, p]) => `- ${v}: ${p}`).join('\n') || 'none'}\n`)
      const review = parseJson((await agent(leader, 'review', P.review(round, base), ctxFor(leader, wt('integration'), round))).text)
        ?? { approved: false, summary: 'The leader review could not be parsed.', rework: {} }
      log('council', `review: ${review.approved ? 'APPROVED' : 'changes requested'} - ${review.summary ?? ''}`)

      const rework = { ...problems }
      for (const [v, text] of Object.entries(review.rework ?? {})) if (vendors.includes(v) && text) rework[v] = rework[v] ? `${rework[v]}\n\n${text}` : text
      if (tests.status !== 0 && !Object.keys(rework).length) for (const v of vendors) rework[v] = 'Integration tests fail.'
      for (const v of Object.keys(rework)) if (tests.status !== 0) rework[v] += `\n\nTest output (${testCmd}):\n${tests.out}`
      const done = review.approved && !Object.keys(rework).length
      db.prepare('INSERT INTO rounds(session, n, result) VALUES (?, ?, ?)').run(session, round, JSON.stringify({ approved: done, tests: tests.status, rework, summary: review.summary }))

      if (done) {
        setStatus('approved')
        log('council', `approved in round ${round}. Integration branch: ${branch('integration')} (merge it yourself when happy)`)
        return true
      }
      if (round > maxReworks) {
        setStatus('failed')
        log('council', `not approved after ${maxReworks} rework round(s). Inspect ${branch('integration')} and .council/state.db`)
        return false
      }
      todo = Object.fromEntries(Object.entries(rework).map(([v, f]) => [v, P.rework(v, round + 1, `Leader feedback:\n${f}`)]))
    }
  } catch (e) {
    setStatus('failed')
    throw e
  } finally {
    clearInterval(poll)
    drain()
    if (process.stdin.isTTY) { process.stdin.setRawMode(false); process.stdin.off('data', keys); process.stdin.pause() }
  }
}
