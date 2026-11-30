// Offline stand-in for agy/claude/codex used by `styx demo`: same process contract, zero API cost.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { mcpCall } from './mcp.js'

const [v, role] = process.argv.slice(2)
const round = Number(process.env.STYX_ROUND) || 1
const FILES = { agy: 'web/index.html', claude: 'api/server.js', codex: 'tests/api.test.js' }
const json = (o) => console.log('```json\n' + JSON.stringify(o, null, 2) + '\n```')

if (role === 'propose') console.log(`${v}: web/ for agy, api/ for claude, tests/ for codex.`)

if (role === 'decide') {
  json({
    plan: '# Plan\n\n- agy: static page in web/\n- claude: HTTP API in api/\n- codex: tests in tests/',
    sectors: { agy: ['web/'], claude: ['api/'], codex: ['tests/'] },
    tasks: { agy: 'Build web/index.html', claude: 'Build api/server.js', codex: 'Write tests/api.test.js' },
  })
}

if (role === 'review') {
  json(round < 2
    ? { approved: false, summary: 'Solid start; the API lacks a health route.', rework: { claude: 'Add a /health route to api/server.js.' } }
    : { approved: true, summary: 'All sectors integrate and tests pass.', rework: {} })
}

if (role === 'exec') {
  fs.mkdirSync(path.dirname(FILES[v]), { recursive: true })
  fs.appendFileSync(FILES[v], `// ${v}, round ${round}\n`)
  console.log(`Edited \`${FILES[v]}\`:`)
  console.log(v === 'agy' ? '```html\n<h1>Styx</h1>\n<script src="/api/app.js"></script>\n```'
    : v === 'claude' ? '```js\n// the API\nexport const app = (req, res) => res.end(JSON.stringify({ ok: true, round: ' + round + ' }))\n```'
    : '```diff\n+import { app } from "../api/server.js"\n+test("ok", () => assert.ok(app))\n-// TODO\n```')
  if (v === 'codex' && round === 1) {
    const guard = JSON.parse(process.env.STYX_GUARD)
    const patch = '*** Begin Patch\n*** Update File: api/server.js\n*** End Patch'
    const r = spawnSync(guard[0], guard.slice(1), { input: JSON.stringify({ tool_name: 'apply_patch', tool_input: { command: ['apply_patch', patch] }, cwd: process.cwd() }), encoding: 'utf8' })
    console.log(`apply_patch api/server.js -> border-guard exit ${r.status}: ${r.stderr}`)
    const res = await mcpCall(JSON.parse(process.env.STYX_MCP), 'tools/call', {
      name: 'request_visa', arguments: { paths: ['api/server.js'], purpose: 'export the app so tests can import it', mode: 'ask_owner' },
    })
    console.log(`request_visa -> ${res.content[0].text}`)
  }
  console.log(`summary: ${v} done`)
}
