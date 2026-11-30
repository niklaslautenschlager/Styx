import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { extractPaths, verdict } from '../src/guard.js'
import { ownerOf } from '../src/sectors.js'
import { wiring } from '../src/vendors.js'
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
  assert.deepEqual(extractPaths({ TargetFile: '/w/web/i.html', CodeContent: 'hi' }), ['/w/web/i.html'])
  const patch = '*** Begin Patch\n*** Update File: api/a.js\n*** Move to: tests/b.js\n*** Add File: web/c.html\n*** End Patch'
  assert.deepEqual(extractPaths({ command: ['apply_patch', patch] }), ['api/a.js', 'tests/b.js', 'web/c.html'])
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
})

test('guard speaks both hook dialects and fails closed', () => {
  const c = council(), worktree = path.join(c, 'worktrees/agy')
  const hook = (vendor, payload) => {
    const { guard } = wiring(vendor, { council: c, session: 's', worktree })
    return spawnSync(guard[0], guard.slice(1), { input: payload, encoding: 'utf8' })
  }
  const agy = hook('agy', JSON.stringify({ toolCall: { name: 'write_to_file', args: { TargetFile: path.join(worktree, 'api/x.js') } }, cwd: worktree }))
  assert.equal(JSON.parse(agy.stdout).decision, 'deny')
  const ok = hook('agy', JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'ls' } }, cwd: worktree }))
  assert.equal(JSON.parse(ok.stdout).decision, 'allow')
  const claude = hook('claude', JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: 'web/x.html' }, cwd: worktree }))
  assert.equal(claude.status, 2)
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
})

test('parseJson takes the last json block or bare object', () => {
  assert.deepEqual(parseJson('a\n```json\n{"a":1}\n```\nb\n```json\n{"b":2}\n```'), { b: 2 })
  assert.deepEqual(parseJson('Sure: {"approved": true} done'), { approved: true })
  assert.equal(parseJson('no json here'), null)
})

test('styx demo runs the full council loop offline', () => {
  const bin = fileURLToPath(new URL('../bin/styx.js', import.meta.url))
  const r = spawnSync(process.execPath, ['--no-warnings', bin, 'demo'], { encoding: 'utf8', timeout: 60e3 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /BLOCKED: api\/server.js is in claude's sector/)
  assert.match(r.stdout, /delivering mail to claude/)
  assert.match(r.stdout, /round 2: claude working/)
  const repo = r.stdout.match(/demo repo kept at (\S+)/)[1]
  const branch = r.stdout.match(/Integration branch: (\S+)/)[1]
  const files = spawnSync('git', ['ls-tree', '-r', '--name-only', branch], { cwd: repo, encoding: 'utf8' }).stdout.split('\n')
  assert.deepEqual(files.filter(Boolean).sort(), ['README.md', 'api/server.js', 'tests/api.test.js', 'web/index.html'])
  fs.rmSync(repo, { recursive: true, force: true })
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
