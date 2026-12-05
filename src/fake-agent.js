// Offline stand-in for agy/claude/codex used by `styx demo`: same process contract, zero API cost.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { mcpCall } from './mcp.js'

const [v, role, prompt] = process.argv.slice(2)
const round = Number(process.env.STYX_ROUND) || 1
const FILES = { agy: 'web/index.html', claude: 'api/server.js', codex: 'tests/api.test.js', opencode: 'docs/guide.md' }
const seated = Object.keys(FILES).filter((x) => prompt.includes(x)) // only the vendors on this council
const json = (o) => console.log('```json\n' + JSON.stringify(o, null, 2) + '\n```')

const emitUsage = (inputTokens = 400, outputTokens = 160, costUsd = 0.004) => {
  const c = process.env.STYX_FAKE_PARTIAL_COST && v === 'codex' ? null : costUsd
  console.log(JSON.stringify({ type: 'styx_usage', usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: c, model: `fake-${v}` } }))
}

if (role === 'ping') { if (process.env.STYX_FAKE_DOWN === v) process.exit(1); console.log('OK') } // DOWN: a vendor that can't answer

if (role === 'ask') {
  if (process.env.STYX_FAKE_DOWN === v) process.exit(1)
  if (process.env.STYX_FAKE_ASK_SLOW) await new Promise((r) => setTimeout(r, Number(process.env.STYX_FAKE_ASK_SLOW)))
  const follow = prompt.includes('Prior conversation:') ? ' Building on the earlier consensus,' : ''
  console.log(`**${v} answer:**${follow} For this question, the recommended approach is to start simple and measure first. See [Styx Guide — ${v}](https://example.com/${v}/guide).`)
  emitUsage(420, 180, 0.0042)
}

if (role === 'critique') {
  if (process.env.STYX_FAKE_DOWN === v) process.exit(1)
  const tone = process.env.STYX_FAKE_ASK_DISAGREE && v === 'codex'
    ? 'I strongly disagree with the other members: edge cases around concurrency need stricter locking.'
    : `Peer answers are solid; ${v} adds that error handling and observability should be tested up front.`
  console.log(tone)
  emitUsage(310, 120, 0.0031)
}

if (role === 'synthesize') {
  if (process.env.STYX_FAKE_BAD_SYNTHESIS && !prompt.includes('Your previous reply was not usable')) {
    console.log('Here is my plain-text summary without JSON.')
    process.exit(0)
  }
  const disagree = !!process.env.STYX_FAKE_ASK_DISAGREE
  json({
    answer: `## Consensus\n\nStart simple, measure early, and verify edge cases with automated tests.${prompt.includes('Prior conversation:') ? ' This continues from our prior discussion.' : ''}`,
    agreement: disagree ? 52 : 88,
    agreement_summary: disagree ? 'Members split on how aggressively to enforce concurrency locking.' : 'Members largely agreed on the core approach with complementary details.',
    dissent: disagree ? [{ vendor: 'codex', point: 'Prefers stricter concurrency locking from day one.' }] : [],
    sources: [{ title: 'Styx Reference', url: 'https://example.com/styx/reference' }],
  })
  emitUsage(600, 240, 0.006)
}

if (role === 'plan') {
  if (process.env.STYX_FAKE_BAD_PLAN && !prompt.includes('Your previous reply was not usable')) {
    console.log('Oops, partial draft:')
    json({ plan: '# Incomplete', sectors: { [v]: ['api/'] }, tasks: { [v]: 'only me' } })
    process.exit(0)
  }
  console.log(prompt.includes('Objections') ? 'Fair point from codex; tests/ stays read-only on api/.' : 'Drafting: web/, api/ and tests/.')
  const tag = process.env.STYX_FAKE_PLAN_TAG ? `\n\nTag: ${process.env.STYX_FAKE_PLAN_TAG}` : ''
  json({
    plan: `# Plan\n\n- agy: static page in web/\n- claude: HTTP API in api/\n- codex: tests in tests/\n\n\`\`\`sh\nnpm test\n\`\`\`${tag}`,
    sectors: Object.fromEntries(seated.map((x) => [x, [FILES[x].split('/')[0] + '/']])),
    tasks: Object.fromEntries(seated.map((x) => [x, `Build ${FILES[x]}`])),
  })
}

if (role === 'consult') {
  json(v === 'codex'
    ? { agree: false, objections: 'tests/ must import the API; claude should export the app from api/server.js.' }
    : { agree: true, objections: '' })
}

if (role === 'review') {
  if (process.env.STYX_FAKE_BAD_REVIEW && !prompt.includes('Your previous reply was not usable')) {
    console.log('Looks good overall, no JSON here.')
    process.exit(0)
  }
  const ok = process.env.STYX_FAKE_APPROVE_R1 ? true : round >= 2
  json(!ok
    ? { approved: false, summary: 'Solid start; the API lacks a health route.', rework: { claude: 'Add a /health route to api/server.js.' } }
    : { approved: true, summary: 'All sectors integrate and tests pass.', rework: {} })
}

if (role === 'exec') {
  if (process.env.STYX_FAKE_SLOW) await new Promise((r) => setTimeout(r, Number(process.env.STYX_FAKE_SLOW))) // tests stop a run mid-turn
  fs.mkdirSync(path.dirname(FILES[v]), { recursive: true })
  fs.appendFileSync(FILES[v], `// ${v}, round ${round}\n`)
  console.log(`Edited \`${FILES[v]}\`:`)
  console.log(v === 'agy' ? '```html\n<h1>Styx</h1>\n<script src="/api/app.js"></script>\n```'
    : v === 'claude' ? '```js\n// the API\nexport const app = (req, res) => res.end(JSON.stringify({ ok: true, round: ' + round + ' }))\n```'
    : '```diff\n+import { app } from "../api/server.js"\n+test("ok", () => assert.ok(app))\n-// TODO\n```')
  const fresh = round === 1 && !prompt.includes('Council messages')
  // README.md is in no sector: agy and codex both add a line, so codex's branch conflicts at integration.
  if (fresh && v !== 'claude') fs.appendFileSync('README.md', v === 'agy' ? 'Page: web/index.html\n' : 'Tests: tests/api.test.js\n')
  if (prompt.includes('conflict markers') && round >= 3) { // ignores the conflict once, then keeps both sides
    fs.writeFileSync('README.md', fs.readFileSync('README.md', 'utf8').replace(/^(<<<<<<<|=======|>>>>>>>).*\n/gm, ''))
    console.log('Resolved the README.md conflict, keeping both lines.')
  }
  if (v === 'agy' && fresh) {
    // A shell write the hook can't see: Styx must revert it after the turn and forward it to claude.
    fs.mkdirSync('api', { recursive: true })
    fs.writeFileSync('api/app.js', 'export const page = true\n')
    console.log('$ echo "export const page = true" > api/app.js')
  }
  if (v === 'codex' && round === 1) {
    const guard = JSON.parse(process.env.STYX_GUARD)
    const patch = '*** Begin Patch\n*** Update File: api/server.js\n*** End Patch'
    const r = spawnSync(guard[0], guard.slice(1), { input: JSON.stringify({ tool_name: 'apply_patch', tool_input: { command: patch }, cwd: process.cwd() }), encoding: 'utf8' })
    console.log(`apply_patch api/server.js -> border-guard exit ${r.status}: ${r.stderr}`)
    const res = await mcpCall(JSON.parse(process.env.STYX_MCP), 'tools/call', {
      name: 'request_visa', arguments: { paths: ['api/server.js'], purpose: 'export the app so tests can import it', mode: 'ask_owner' },
    })
    console.log(`request_visa -> ${res.content[0].text}`)
  }
  if (prompt.includes('Council messages')) {
    if (process.env.STYX_FAKE_CHAIN_MAIL && v === 'claude') {
      await mcpCall(JSON.parse(process.env.STYX_MCP), 'tools/call', { name: 'send_message', arguments: { to: 'agy', text: 'please add web/from-mail.txt' } })
    }
    if (process.env.STYX_FAKE_CHAIN_MAIL && v === 'agy') {
      fs.writeFileSync('web/from-mail.txt', 'received mail in pass 2\n')
    }
    if (process.env.STYX_FAKE_PINGPONG && (v === 'claude' || v === 'agy')) {
      const other = v === 'claude' ? 'agy' : 'claude'
      await mcpCall(JSON.parse(process.env.STYX_MCP), 'tools/call', { name: 'send_message', arguments: { to: other, text: 'ping' } })
    }
  }
  if (process.env.STYX_FAKE_SEE_FILE && v === 'agy' && fresh) {
    const f = process.env.STYX_FAKE_SEE_FILE
    fs.writeFileSync('web/saw.txt', fs.existsSync(f) ? `saw:${fs.readFileSync(f, 'utf8').trim()}\n` : 'missing\n')
  }
  console.log(`summary: ${v} done`)
  if (process.env.STYX_FAKE_USAGE) emitUsage(500, 220, 0.005)
}
