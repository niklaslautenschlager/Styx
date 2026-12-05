import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { git, tryGit, log, VENDORS } from './util.js'
import { openDb } from './db.js'
import { wiring } from './vendors.js'
import { probeSandbox } from './sandbox.js'
import { mcpCall, TOOLS } from './mcp.js'
import { councilDir, run } from './run.js'

export async function doctor() {
  let ok = true
  const check = (name, pass, detail = '') => { ok &&= pass; log('styx', `${pass ? 'ok  ' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`) }
  const [maj, min] = process.versions.node.split('.').map(Number)
  check('node >= 22.13 (node:sqlite)', maj > 22 || (maj === 22 && min >= 13), process.versions.node)
  const g = spawnSync('git', ['--version'], { encoding: 'utf8' })
  const gv = g.stdout?.match(/(\d+)\.(\d+)/)
  check('git >= 2.30', !!gv && (+gv[1] > 2 || (+gv[1] === 2 && +gv[2] >= 30)), g.stdout?.trim())
  const found = VENDORS.filter((v) => {
    const r = spawnSync(v, ['--version'], { encoding: 'utf8', timeout: 20e3 })
    log('styx', `${r.status === 0 ? 'ok  ' : '--  '} ${v} CLI - ${r.status === 0 ? (r.stdout || r.stderr).trim().split('\n')[0] : 'not installed, can\'t sit on the council'}`)
    return r.status === 0
  })
  check('at least one vendor CLI', found.length > 0)

  // Exercise the real hook and MCP server against a throwaway council.
  const council = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-doctor-'))
  try {
    fs.writeFileSync(path.join(council, 'sectors.yaml'), 'claude: [api/]\ncodex: [tests/]\n')
    const worktree = path.join(council, 'worktrees/codex')
    const { guard, mcp } = wiring('codex', { council, session: 'doctor', worktree })
    const hook = (file) => spawnSync(guard[0], guard.slice(1), { input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: file }, cwd: worktree }), encoding: 'utf8' })
    check('border-guard blocks foreign sector', hook('api/x.js').status === 2)
    check('border-guard allows own sector', hook('tests/x.js').status === 0)
    const list = await Promise.race([mcpCall(mcp, 'tools/list', {}), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 10e3))])
    check('MCP bus handshake', list.tools.length === TOOLS.length, list.tools.map((t) => t.name).join(', '))
  } catch (e) {
    check('MCP bus handshake', false, e.message)
  } finally {
    fs.rmSync(council, { recursive: true, force: true })
  }
  const sb = probeSandbox()
  log('styx', `${sb.ok ? 'ok  ' : '--  '} OS sandbox (agy/opencode) - ${sb.ok ? `${sb.kind} (${sb.reason})` : `${sb.reason}; shell writes checked post-turn`}`)
  const inRepo = tryGit(['rev-parse', '--show-toplevel'])
  log('styx', inRepo.ok ? `repo: ${inRepo.out}` : 'note: not inside a git repo (styx run needs one)')
  return ok
}

function printPlan(s) {
  if (!s.plan && !s.sectors) return
  if (s.sectors) {
    try {
      const sectors = JSON.parse(s.sectors)
      log('styx', `sectors: ${Object.entries(sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)
    } catch {}
  }
  if (s.tasks) {
    try {
      const tasks = JSON.parse(s.tasks)
      for (const [k, t] of Object.entries(tasks)) log('styx', `  task (${k}): ${t}`)
    } catch {}
  }
  if (s.plan) log('styx', `plan:\n${s.plan.trimEnd()}`)
}

export function status(id) {
  const { council } = councilDir()
  if (!fs.existsSync(path.join(council, 'state.db'))) return log('styx', 'no Styx sessions in this repo')
  const db = openDb(council)
  const rows = id
    ? [db.prepare('SELECT * FROM sessions WHERE id = ?').get(id)].filter(Boolean)
    : db.prepare('SELECT * FROM sessions ORDER BY created DESC, id DESC LIMIT 5').all()
  if (id && !rows.length) throw new Error(`no session ${id}`)
  for (const s of rows) {
    log('styx', `${s.id}  ${s.status.padEnd(12)} leader=${s.leader}  ${s.goal}`)
    if (s.sectors && !id) {
      try {
        const sectors = JSON.parse(s.sectors)
        log('styx', `    sectors: ${Object.entries(sectors).map(([k, ps]) => `${k} -> ${ps.join(', ')}`).join(' | ')}`)
      } catch {}
    }
    if (tryGit(['rev-parse', '--verify', '-q', `styx/${s.id}/integration`]).ok) log('styx', `    result: styx/${s.id}/integration (styx show ${s.id} · styx merge ${s.id})`)
    for (const r of db.prepare('SELECT n, result FROM rounds WHERE session = ? ORDER BY n').all(s.id)) {
      const x = JSON.parse(r.result)
      log('styx', `    round ${r.n}: ${x.approved ? 'approved' : `rework ${Object.keys(x.rework).join(', ') || '-'}`}, tests exit ${x.tests}`)
    }
    for (const v of db.prepare("SELECT id, vendor, paths, mode FROM visas WHERE session = ? AND status = 'pending'").all(s.id)) {
      log('border', `    pending visa #${v.id} ${v.vendor} [${v.mode}] ${JSON.parse(v.paths).join(', ')}`)
    }
    if (id) printPlan(s)
  }
}

// A session from state.db: the given id, else the latest one that got to work (a session stopped while planning has no result).
function sessionOf(id) {
  const { repo, council } = councilDir()
  if (!fs.existsSync(path.join(council, 'state.db'))) throw new Error('no Styx sessions in this repo')
  const db = openDb(council)
  const s = id ? db.prepare('SELECT * FROM sessions WHERE id = ?').get(id)
    : db.prepare('SELECT * FROM sessions s WHERE EXISTS (SELECT 1 FROM rounds r WHERE r.session = s.id) ORDER BY id DESC LIMIT 1').get()
  if (!s) throw new Error(id ? `no session ${id}` : 'no Styx session in this repo has a result yet')
  const branch = `styx/${s.id}/integration`
  if (!tryGit(['rev-parse', '--verify', '-q', branch], repo).ok) throw new Error(`${branch} is gone (styx cleanup deletes it)`)
  return { ...s, repo, branch }
}

// The council's result: stored plan, diff stat and full diff against the commit the session started from.
export function show(id) {
  const s = sessionOf(id)
  log('styx', `session ${s.id} (${s.status}): ${s.goal}`)
  log('styx', `${s.branch} vs ${s.base.slice(0, 10)}; styx merge ${s.id} brings it into your branch`)
  printPlan(s)
  spawnSync('git', ['diff', '--stat', '--patch', s.base, s.branch], { cwd: s.repo, stdio: 'inherit' })
}

// Brings the result into the current branch: a fast-forward when HEAD is still the session's base.
export function merge(id) {
  const s = sessionOf(id)
  const into = git(['branch', '--show-current'], s.repo) || 'HEAD'
  const r = tryGit(['merge', '--no-edit', s.branch], s.repo)
  if (!r.ok) {
    if (/CONFLICT/.test(r.out)) tryGit(['merge', '--abort'], s.repo) // only our own merge; never abort one the user had going
    const dirtyTip = /would be overwritten by merge/i.test(r.out)
      ? `\nTip: if this session started with --include-uncommitted, run \`styx export ${s.id}\` to apply the council's changes directly onto your uncommitted files (or commit/stash first).`
      : ''
    log('styx', `could not merge ${s.branch} into ${into}:\n${r.out.trim()}${dirtyTip}`)
    return false
  }
  log('styx', `merged ${s.branch} into ${into}: the council's work is now in your checkout`)
  return true
}

// Writes the result into the folder as plain uncommitted files: no commit, no branch switch. Files already as in the
// result (an earlier export, even a partial one) are left alone; the rest is all or nothing, so files you changed
// yourself are never overwritten.
export function exportResult(id) {
  const s = sessionOf(id)
  const at = (args, input) => spawnSync('git', args, { cwd: s.repo, input, encoding: 'utf8' })
  const changed = at(['diff', '--name-only', '--no-renames', '-z', s.base, s.branch]).stdout.split('\0').filter(Boolean)
  if (!changed.length) return log('styx', `session ${s.id} changed nothing`), true
  const done = (f) => {
    const want = at(['rev-parse', '-q', '--verify', `${s.branch}:${f}`]).stdout.trim() // empty: the result deletes f
    const here = fs.existsSync(path.join(s.repo, f))
    return want ? here && at(['hash-object', '--', f]).stdout.trim() === want : !here
  }
  const todo = changed.filter((f) => !done(f))
  if (!todo.length) return log('styx', `session ${s.id}'s result is already in ${s.repo}`), true
  const patch = at(['diff', '--binary', '--no-renames', s.base, s.branch, '--', ...todo]).stdout
  const r = at(['apply'], patch)
  if (r.status) {
    log('styx', `could not export session ${s.id}; nothing was written:\n${r.stderr.trim()}\n` +
      'Some of those files differ from where the council started (your own edits?). Commit or stash them, or use styx merge.')
    return false
  }
  log('styx', `session ${s.id}'s result is now in ${s.repo} (uncommitted):\n${spawnSync('git', ['diff', '--stat', s.base, s.branch], { cwd: s.repo, encoding: 'utf8' }).stdout.trimEnd()}`)
  return true
}

// Updates this Styx install (a git clone) to the newest commit of its branch; npm install only when dependencies changed.
export function update() {
  const home = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '')
  const top = tryGit(['rev-parse', '--show-toplevel'], home)
  if (!top.ok || path.resolve(top.out) !== home) {
    log('styx', `${home} is not a git clone, so it can't update itself. Reinstall: git clone https://github.com/niklaslautenschlager/Styx`)
    return false
  }
  if (git(['status', '--porcelain', '--untracked-files=no'], home)) return log('styx', `${home} has local changes; commit or stash them, then update`), false
  const before = git(['rev-parse', 'HEAD'], home)
  const r = tryGit(['pull', '--ff-only', '-q'], home)
  if (!r.ok) return log('styx', `update failed:\n${r.out.trim()}`), false
  const after = git(['rev-parse', 'HEAD'], home)
  if (before === after) return log('styx', `already up to date (${after.slice(0, 7)})`), true
  if (git(['diff', '--name-only', before, after, '--', 'package.json', 'package-lock.json'], home)) {
    log('styx', 'dependencies changed: npm install')
    if (spawnSync('npm', ['install', '--no-fund', '--no-audit'], { cwd: home, stdio: 'inherit' }).status) return log('styx', `npm install failed; run it in ${home}`), false
  }
  log('styx', `updated ${before.slice(0, 7)} -> ${after.slice(0, 7)}:\n${git(['log', '--oneline', '--no-decorate', `${before}..${after}`], home)}`)
  return true
}

export function cleanup() {
  const { repo, council } = councilDir()
  const dir = path.join(council, 'worktrees')
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const r = tryGit(['worktree', 'remove', '--force', path.join(dir, name)], repo)
    if (!r.ok) fs.rmSync(path.join(dir, name), { recursive: true, force: true })
    log('styx', `removed worktree ${name}`)
  }
  tryGit(['worktree', 'prune'], repo)
  const branches = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads/styx/'], repo).split('\n').filter(Boolean)
  for (const b of branches) {
    const r = tryGit(['branch', '-D', b], repo)
    log('styx', r.ok ? `deleted branch ${b}` : `kept ${b}: ${r.out.trim()}`)
  }
  log('styx', 'state.db, plan.md and sectors.yaml are kept in .council/')
}

export async function demo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-demo-'))
  git(['init', '-q', '-b', 'main'], dir)
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n')
  git(['add', '.'], dir)
  git(['-c', 'user.name=Styx', '-c', 'user.email=styx@localhost', 'commit', '-qm', 'init'], dir)
  log('styx', `offline demo in ${dir} (fake agents, no API calls)`)
  const cwd = process.cwd()
  process.env.STYX_FAKE = '1'
  process.chdir(dir)
  try {
    return await run('Build a tiny API with a web page and tests', {
      leader: 'claude', vendors: ['agy', 'claude', 'codex'], maxReworks: 2, autoApprove: true,
      testCmd: 'test -f api/server.js && test -f web/index.html && test -f tests/api.test.js',
    })
  } finally { // the TUI keeps running afterwards: don't leave it in fake mode or the temp repo
    delete process.env.STYX_FAKE
    process.chdir(cwd)
    log('styx', `demo repo kept at ${dir}`)
  }
}
