import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { extractPaths, shellTargets, verdict } from '../src/guard.js'
import { ownerOf, allowed } from '../src/sectors.js'
import { wiring, reader, openCodeRules } from '../src/vendors.js'
import { mcpCall } from '../src/mcp.js'
import { openDb } from '../src/db.js'
import { parseJson } from '../src/util.js'

const dirs = []
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })))
const council = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-test-'))
  dirs.push(dir)
  const c = path.join(dir, '.council')
  fs.mkdirSync(c)
  fs.writeFileSync(path.join(c, 'sectors.yaml'), 'agy: [web/]\nclaude: [api/, api/shared/x.js]\ncodex: [tests/]\n')
  return c
}

test('extractPaths covers claude, agy and codex payload shapes', () => {
  assert.deepEqual(extractPaths({ file_path: '/w/api/a.js', content: 'x\ny' }), ['/w/api/a.js'])
  assert.deepEqual(extractPaths({ Path: '/w/web/i.html', Content: 'hi', Overwrite: true }), ['/w/web/i.html']) // agy write_file
  const patch = '*** Begin Patch\n*** Update File: api/a.js\n*** Move to: tests/b.js\n*** Add File: web/c.html\n*** End Patch'
  assert.deepEqual(extractPaths({ command: patch }), ['api/a.js', 'tests/b.js', 'web/c.html']) // codex apply_patch
})

test('shellTargets finds common shell writes and ignores quoted text and fd redirects', () => {
  assert.deepEqual(shellTargets('echo y > api/a.js'), ['api/a.js'])
  assert.deepEqual(shellTargets('cat <<EOF >>web/x.html 2>&1'), ['web/x.html'])
  assert.deepEqual(shellTargets('npm test 2> err.log >/dev/null'), ['err.log', '/dev/null'])
  assert.deepEqual(shellTargets('ls | tee -a out.txt && sed -i.bak "s/a/b/" api/b.js'), ['out.txt', 'api/b.js'])
  assert.deepEqual(shellTargets('rm -rf api/old && cp -r src/x api/new; mv a b'), ['api/old', 'api/new', 'b'])
  assert.deepEqual(shellTargets('echo "a > b" && grep -r x . 2>&1 | head'), [])
})

test('ownerOf uses the longest prefix and leaves unowned paths open', () => {
  const s = { agy: ['web/'], claude: ['api/'], codex: ['api/gen/'] }
  assert.equal(ownerOf('api/gen/x.ts', s), 'codex')
  assert.equal(ownerOf('api/x.ts', s), 'claude')
  assert.equal(ownerOf('apix/y', s), null)
  assert.equal(ownerOf('README.md', s), null)
})

test('verdict: own sector, foreign sector, grants, other worktrees, wiring files', () => {
  const c = council(), wt = path.join(c, 'worktrees/codex')
  const v = (files, cwd = wt) => verdict({ vendor: 'codex', worktree: wt, council: c, cwd, files })
  assert.equal(v(['tests/a.js', 'README.md', '/tmp/scratch.txt']), null)
  assert.match(v(['api/a.js']), /claude's sector/)
  assert.match(v([path.join(c, 'worktrees/claude/api/a.js')]), /outside your worktree/)
  assert.match(v([path.join(path.dirname(c), 'api/a.js')]), /outside your worktree/)
  assert.match(v(['.agents/plugins/styx/hooks.json']), /Styx wiring/)
  fs.writeFileSync(path.join(c, 'grants.json'), JSON.stringify([{ vendor: 'codex', paths: ['api/a.js'] }]))
  assert.equal(v(['api/a.js']), null)
  assert.match(v(['api/b.js']), /claude's sector/)
  const ro = (files) => verdict({ vendor: 'codex', worktree: wt, council: c, cwd: wt, files, readonly: true })
  assert.match(ro(['tests/a.js']), /read-only phase/)
  assert.equal(ro(['/tmp/notes.md']), null)
})

test('sectors accept globs next to prefixes', () => {
  const s = { codex: ['src/**/*.test.js'], claude: ['src/'] }
  assert.equal(ownerOf('src/api/a.test.js', s), 'codex')
  assert.equal(ownerOf('src/api/a.js', s), 'claude')
  assert.equal(allowed('codex', 'src/a.test.js', s, []), true)
  assert.equal(allowed('codex', 'src/a.js', s, [{ vendor: 'codex', paths: ['src/*.js'] }]), true)
})

test('opencode gets the sector map as path rules, most specific last', () => {
  const council = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-oc-'))
  fs.writeFileSync(path.join(council, 'sectors.yaml'), 'claude: [src/]\nopencode: [src/web/, docs]\n')
  const { edit, external_directory } = openCodeRules('opencode', { council })
  assert.equal(external_directory, 'deny')
  assert.deepEqual(Object.entries(edit).slice(0, 7), [['*', 'allow'], ['src/**', 'deny'], ['src', 'deny'], ['docs/**', 'allow'], ['docs', 'allow'], ['src/web/**', 'allow'], ['src/web', 'allow']])
  assert.equal(edit['.styx-review.md'], 'deny')
  assert.deepEqual(openCodeRules('opencode', { council, readonly: true }).edit, { '*': 'deny' })
  fs.rmSync(council, { recursive: true, force: true })
})

test('--effort sets each CLI\'s own reasoning flag', async () => {
  const { setEffort } = await import('../src/util.js')
  const { command } = await import('../src/vendors.js')
  const council = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-eff-'))
  fs.writeFileSync(path.join(council, 'sectors.yaml'), '{}\n')
  spawnSync('git', ['init', '-q'], { cwd: council }) // agy's wiring checks the worktree's tracked files
  const keep = { ...process.env }
  try {
    process.env.STYX_OPENCODE_MODEL = 'opencode/deepseek'
    setEffort('high,codex=max,opencode=thinking')
    const args = (v) => command(v, 'consult', 'hi', { council, session: 's', worktree: council }).args.join(' ')
    assert.match(args('claude'), /--effort high/)
    assert.match(args('agy'), /--effort high/)
    assert.match(args('codex'), /model_reasoning_effort="max"/)
    assert.match(args('opencode'), /-m opencode\/deepseek#thinking/)
    assert.throws(() => setEffort('claude=turbo'), /claude takes/)
    assert.throws(() => setEffort('gpt=high'), /unknown vendor/)
  } finally {
    process.env = keep
    fs.rmSync(council, { recursive: true, force: true })
  }
})

test('guard speaks both hook dialects and fails closed', () => {
  const c = council(), worktree = path.join(c, 'worktrees/agy')
  const hook = (vendor, payload) => {
    const { guard } = wiring(vendor, { council: c, session: 's', worktree })
    return spawnSync(guard[0], guard.slice(1), { input: payload, encoding: 'utf8' })
  }
  // Payload shapes as recorded from the live CLIs.
  const agy = hook('agy', JSON.stringify({ toolCall: { name: 'write_file', args: { Path: path.join(worktree, 'api/x.js'), Content: 'x' } }, cwd: worktree }))
  assert.equal(JSON.parse(agy.stdout).decision, 'deny')
  const ok = hook('agy', JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls > web/list.txt' } }, cwd: worktree }))
  assert.equal(JSON.parse(ok.stdout).decision, 'allow')
  const shell = hook('agy', JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'echo y > api/shell.js' } }, cwd: worktree }))
  assert.equal(JSON.parse(shell.stdout).decision, 'deny')
  const sed = hook('agy', JSON.stringify({ toolCall: { name: 'sed_file', args: { Path: 'api/x.js' } }, cwd: worktree }))
  assert.equal(JSON.parse(sed.stdout).decision, 'deny')
  const claude = hook('claude', JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'web/x.html' }, cwd: worktree }))
  assert.equal(claude.status, 2)
  const codex = hook('codex', JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'sed -i s/a/b/ web/x.html' }, cwd: worktree }))
  assert.equal(codex.status, 2)
  assert.equal(hook('claude', 'not json').status, 2)
})

test('write_lock visa waits for a decision, then the guard honours the grant', async () => {
  const c = council(), db = openDb(c), worktree = path.join(c, 'worktrees/codex')
  const { mcp } = wiring('codex', { council: c, session: 's', worktree })
  const pending = mcpCall(mcp, 'tools/call', { name: 'request_visa', arguments: { paths: ['api/a.js'], purpose: 'fix import', mode: 'write_lock' } })
  let visa
  while (!(visa = db.prepare("SELECT id FROM visas WHERE status = 'pending'").get())) await new Promise((r) => setTimeout(r, 50))
  db.prepare("UPDATE visas SET status = 'approved' WHERE id = ?").run(visa.id)
  fs.writeFileSync(path.join(c, 'grants.json'), JSON.stringify([{ vendor: 'codex', paths: ['api/a.js'] }]))
  assert.match((await pending).content[0].text, /approved/)
  assert.equal(verdict({ vendor: 'codex', worktree, council: c, cwd: worktree, files: ['api/a.js'] }), null)

  const bad = await mcpCall(mcp, 'tools/call', { name: 'request_visa', arguments: { paths: ['../etc/passwd'], purpose: 'x' } })
  assert.equal(bad.isError, true)

  // Calling again for the same paths keeps waiting on the same visa (agy and codex cut long MCP calls off).
  const ask = () => mcpCall(mcp, 'tools/call', { name: 'request_visa', arguments: { paths: ['api/b.js'], purpose: 'again', mode: 'write_lock' } })
  const first = ask()
  while (!(visa = db.prepare("SELECT id FROM visas WHERE status = 'pending'").get())) await new Promise((r) => setTimeout(r, 50))
  const second = ask()
  await new Promise((r) => setTimeout(r, 1500))
  db.prepare("UPDATE visas SET status = 'denied' WHERE id = ?").run(visa.id)
  for (const r of await Promise.all([first, second])) assert.match(r.content[0].text, new RegExp(`Visa #${visa.id} denied`))
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM visas WHERE paths = '[\"api/b.js\"]'").get().n, 1)
})

test('readers turn each CLI stream into prose, dim tool lines and the final answer', () => {
  const feed = (v, events) => { const r = reader(v), out = { lines: [], final: null }; for (const e of events) { const x = r(e); out.lines.push(...(x.lines ?? [])); if (x.final) out.final = x.final } return out }
  // Lines recorded from claude 2.1.333, codex 0.172.0 and agy 1.5.20.
  const claude = feed('claude', [
    { type: 'system', subtype: 'init' },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls -la' } }] } },
    { type: 'result', subtype: 'success', result: 'pong' },
  ])
  assert.deepEqual(claude, { lines: [['Looking.'], ['Bash ls -la', true]], final: 'pong' })
  const codex = feed('codex', [
    { type: 'thread.started' },
    { type: 'item.completed', item: { type: 'error', message: '`--dangerously-bypass-hook-trust` is enabled.' } },
    { type: 'item.started', item: { type: 'command_execution', command: "/bin/bash -lc 'cat a.txt'" } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: '/w/b.txt', kind: 'add' }] } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'pong' } },
  ])
  assert.deepEqual(codex, { lines: [['$ cat a.txt', true], ['add /w/b.txt', true], ['pong']], final: 'pong' })
  const su = (o) => ({ event: 'step_update', step_update: o })
  const agy = feed('agy', [
    su({ state: 'ACTIVE', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { Path: '/w/api/x.js' } } }),
    su({ state: 'ERROR', step_type: 'tool', tool_name: 'write_file', tool_info: { error: { message: 'denied by pre-tool hook' } } }),
    su({ state: 'ACTIVE', step_type: 'agent_response', text_delta: 'po' }),
    su({ state: 'DONE', step_type: 'agent_response', text_delta: 'ng\n' }),
    { event: 'result', result: { status: 'SUCCESS', response: 'pong' } },
  ])
  assert.deepEqual(agy, { lines: [['write_file /w/api/x.js', true], ['write_file: denied by pre-tool hook', true], ['pong']], final: 'pong' })
  // opencode 2.4.2
  const part = (type, p) => ({ type, sessionID: 's', part: { type: type === 'tool_use' ? 'tool' : type, ...p } })
  const opencode = feed('opencode', [
    part('step_start', {}),
    part('tool_use', { tool: 'write', state: { status: 'error', input: { path: 'api/x.js', content: '1' }, error: 'Permission denied: edit' } }),
    part('tool_use', { tool: 'execute', state: { status: 'completed', input: { code: 'return await tools.styx.sector_map()' }, output: '{}' } }),
    part('text', { text: 'pong' }),
    part('step_finish', { reason: 'stop' }),
    { type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: nope/nope' } },
  ])
  assert.deepEqual(opencode, { lines: [['write api/x.js', true], ['write: Permission denied: edit', true], ['execute return await tools.styx.sector_map()', true], ['pong'], ['error: Model unavailable: nope/nope', true]], final: 'pong' })
})

test('parseJson takes the last json block or bare object', () => {
  assert.deepEqual(parseJson('a\n```json\n{"a":1}\n```\nb\n```json\n{"b":2}\n```'), { b: 2 })
  const plan = { plan: '# Plan\n\n```sh\nnpm test\n```', sectors: {} } // fences inside the JSON string
  assert.deepEqual(parseJson('Here:\n```json\n' + JSON.stringify(plan, null, 2) + '\n```\nDone.'), plan)
  assert.deepEqual(parseJson('Sure: {"approved": true} done'), { approved: true })
  assert.equal(parseJson('no json here'), null)
})

test('styx demo runs the full council loop offline', () => {
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const r = spawnSync(process.execPath, ['--no-warnings', bin, 'demo'], { encoding: 'utf8', timeout: 60e3 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const out = r.stdout
  assert.ok(out.indexOf('claude drafts the plan') < out.indexOf('codex review it'), 'the leader plans before anyone else speaks')
  assert.match(out, /objections from codex; claude revises the plan/)
  assert.ok(out.indexOf('plan locked') < out.indexOf('round 1:'), 'nobody works before the plan is locked')
  assert.match(out, /BLOCKED: api\/server.js is in claude's sector/)
  assert.match(out, /agy: reverted out-of-sector changes to api\/app.js; forwarded to claude/)
  assert.match(out, /delivering mail to claude/)
  assert.match(out, /codex: Your branch conflicts with the others' work in README.md/)
  assert.match(out, /round 2: codex, claude working/)
  assert.match(out, /codex left conflict markers; nothing committed/)
  assert.match(out, /round 3: codex working[\s\S]*approved in round 3/)
  const repo = out.match(/demo repo kept at (\S+)/)[1]
  const branch = out.match(/result: branch (\S+)\./)[1]
  const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
  const files = ['README.md', 'api/server.js', 'tests/api.test.js', 'web/index.html']
  assert.deepEqual(git('ls-tree', '-r', '--name-only', branch).stdout.split('\n').filter(Boolean).sort(), files)
  assert.equal(git('worktree', 'list').stdout.trim().split('\n').length, 1, 'worktrees are removed after the run')
  assert.match(git('ls-tree', '-r', '--name-only', branch.replace('integration', 'claude')).stdout, /web\/index.html/, 'rework starts from the merged result')
  assert.deepEqual(git('show', `${branch}:README.md`).stdout.split('\n').sort(), ['', '# demo', 'Page: web/index.html', 'Tests: tests/api.test.js'], 'codex resolved the conflict keeping both sides')
  const styx = (...a) => spawnSync(process.execPath, ['--no-warnings', bin, ...a], { cwd: repo, encoding: 'utf8' })
  assert.match(styx('show').stdout, /api\/server.js/)
  assert.equal(styx('export').status, 0)
  assert.equal(fs.readFileSync(path.join(repo, 'web/index.html'), 'utf8'), git('show', `${branch}:web/index.html`).stdout, 'export writes the files into the folder')
  assert.match(git('status', '--porcelain').stdout, /^\?\? api\/$/m, 'exported files stay uncommitted')
  assert.match(styx('export').stdout, /already in/)
  fs.writeFileSync(path.join(repo, 'README.md'), 'my own edit\n')
  assert.equal(styx('export').status, 1, 'export refuses to overwrite the user\'s edits')
  git('reset', '-q', '--hard'); git('clean', '-fdq')
  assert.equal(styx('merge').status, 0)
  assert.deepEqual(git('ls-files').stdout.split('\n').filter(Boolean).sort(), files, 'the result lands in the user\'s branch')
  fs.rmSync(repo, { recursive: true, force: true })
})

test('styx run works in a fresh repo without commits', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-empty-'))
  const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const styx = (...a) => spawnSync(process.execPath, ['--no-warnings', bin, ...a], { cwd: repo, encoding: 'utf8', timeout: 60e3, env: { ...process.env, STYX_FAKE: '1' } })
  const r = styx('run', 'Build it', '--vendors', 'agy,claude,codex', '--auto-approve', '--export', '--max-reworks', '2', '--test-cmd', 'test -f api/server.js')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.ok(fs.existsSync(path.join(repo, 'api/server.js')), 'exported into the folder')
  assert.equal(git('rev-parse', '-q', '--verify', 'HEAD').status, 1, 'the user\'s branch is still unborn')
  git('clean', '-fdq')
  assert.equal(styx('merge').status, 0)
  assert.match(git('ls-files').stdout, /api\/server.js/, 'merge into an unborn branch')
  fs.rmSync(repo, { recursive: true, force: true })
})

test('export finishes a partial export; a vendor that cannot answer stops the run before planning', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-partial-'))
  dirs.push(repo)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const styx = (env, ...a) => spawnSync(process.execPath, ['--no-warnings', bin, ...a], { cwd: repo, encoding: 'utf8', timeout: 60e3, env: { ...process.env, STYX_FAKE: '1', ...env } })
  assert.equal(styx({}, 'run', 'Build it', '--vendors', 'agy,claude,codex', '--auto-approve', '--export').status, 0)
  fs.rmSync(path.join(repo, 'api'), { recursive: true }) // only part of the result is in the folder now
  const r = styx({}, 'export')
  assert.equal(r.status, 0, r.stdout)
  assert.ok(fs.existsSync(path.join(repo, 'api/server.js')))
  const down = styx({ STYX_FAKE_DOWN: 'codex' }, 'run', 'Build more', '--vendors', 'agy,claude,codex')
  assert.equal(down.status, 1)
  assert.match(down.stderr, /not every member can work: codex exited with code 1/)
  assert.doesNotMatch(down.stdout, /drafts the plan/)
  assert.match(styx({}, 'export').stdout, /already in/, 'the stopped session has no result; export still means the last one')
})

test('renderer wraps at word boundaries and highlights code tokens', async () => {
  const { wrap, hl, strip } = await import('../src/render.js')
  assert.deepEqual(wrap('aaa bbb ccc', 7), ['aaa bbb', 'ccc'])
  assert.deepEqual(wrap('x'.repeat(10), 4), ['xxxx', 'xxxx', 'xx'])
  const js = hl('const s = "a // b" // note', 'js')
  assert.equal(strip(js), 'const s = "a // b" // note')
  assert.match(js, /\x1b\[2m\/\/ note/) // only the real comment is dimmed
  assert.match(hl('+added', 'diff'), /^\x1b\[38;2;134;239;172m\+added/)
})

test('styx update pulls the newest commit into its own clone', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-update-'))
  dirs.push(root)
  const src = fileURLToPath(new URL('..', import.meta.url))
  const git = (cwd, ...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' })
  const [origin, install, dev] = ['origin.git', 'install', 'dev'].map((d) => path.join(root, d))
  git(root, 'init', '-q', '--bare', '-b', 'main', origin)
  fs.mkdirSync(install)
  for (const f of ['bin', 'src', 'package.json']) fs.cpSync(path.join(src, f), path.join(install, f), { recursive: true })
  fs.symlinkSync(path.join(src, 'node_modules'), path.join(install, 'node_modules'))
  fs.writeFileSync(path.join(install, '.gitignore'), 'node_modules\n')
  git(install, 'init', '-q', '-b', 'main'); git(install, 'add', '.'); git(install, 'commit', '-qm', 'v1')
  git(install, 'remote', 'add', 'origin', origin); git(install, 'push', '-q', '-u', 'origin', 'main')
  git(root, 'clone', '-q', origin, dev)
  fs.writeFileSync(path.join(dev, 'NEWS'), 'new\n')
  git(dev, 'add', '.'); git(dev, 'commit', '-qm', 'v2'); git(dev, 'push', '-q')
  const styx = () => spawnSync(process.execPath, ['--no-warnings', path.join(install, 'bin/styx.js'), 'update'], { cwd: root, encoding: 'utf8' })
  const r = styx()
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /updated \w+ -> \w+:[\s\S]*v2/)
  assert.ok(fs.existsSync(path.join(install, 'NEWS')))
  assert.match(styx().stdout, /already up to date/)
  fs.writeFileSync(path.join(install, 'package.json'), '{}')
  assert.equal(styx().status, 1, 'local changes block the update')
})

test('stopping a run unwinds it: agents killed, worktrees removed, work kept on the branches', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'styx-stop-'))
  dirs.push(repo)
  const git = (...a) => spawnSync('git', a, { cwd: repo, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, ['--no-warnings', bin, 'run', 'Build it', '--vendors', 'agy,claude,codex'], { cwd: repo, env: { ...process.env, STYX_FAKE: '1', STYX_FAKE_SLOW: '20000' } })
  let outText = '', errText = ''
  child.stdout.on('data', (d) => { outText += d; if (/round 1: /.test(outText) && !child.signalled) { child.signalled = true; setTimeout(() => child.kill('SIGINT'), 300) } })
  child.stderr.on('data', (d) => { errText += d })
  const code = await new Promise((r) => child.on('close', r))
  assert.equal(code, 1, outText + errText)
  assert.match(errText, /stopped; the work so far is on the styx\/\d+\/\* branches/)
  assert.equal(git('worktree', 'list').stdout.trim().split('\n').length, 1, 'worktrees removed')
  const db = openDb(path.join(repo, '.council'))
  assert.equal(db.prepare('SELECT status FROM sessions').get().status, 'stopped')
  assert.match(git('branch').stdout, /styx\/\d+\/claude/)
  // A follow-up on the stopped session starts from its (empty) result and keeps the session's base.
  const id = db.prepare('SELECT id FROM sessions').get().id
  const r = spawnSync(process.execPath, ['--no-warnings', bin, 'run', 'Finish it', '--vendors', 'agy,claude,codex', '--auto-approve', '--continue', id], { cwd: repo, encoding: 'utf8', timeout: 60e3, env: { ...process.env, STYX_FAKE: '1' } })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, new RegExp(`following up on session ${id}`))
  const [a, b] = db.prepare('SELECT base FROM sessions ORDER BY id').all()
  assert.equal(a.base, b.base, 'a follow-up keeps the base, so export carries both sessions')
})
