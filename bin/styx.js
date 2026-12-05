#!/usr/bin/env -S node --no-warnings
import { parseArgs } from 'node:util'
import { VENDORS, installed, setEffort } from '../src/util.js'
import { run } from '../src/run.js'
import { doctor, status, show, exportResult, merge, cleanup, demo, update } from '../src/commands.js'
import { formatUsage } from '../src/render.js'

const USAGE = `usage:
  styx                             interactive menu (in a terminal)
  styx doctor                      check CLIs, git, border-guard and MCP bus
  styx demo                        offline simulation with fake agents
  styx run "<goal>" [--leader claude] [--vendors agy,claude,codex,opencode]
           [--test-cmd "npm test"] [--max-reworks 3] [--auto-approve] [--yes|-y]
           [--export] [--include-uncommitted] [--opencode-model provider/model]
           [--effort high | claude=max,codex=low] [--continue <session>]
           (default vendors: the installed ones; effort: low|medium|high|xhigh|max, opencode: its model's variants)
  styx ask "<question>" [--quick] [--no-critique] [--vendors ...] [--leader ...]
           [--continue <thread|last>] [--effort ...] [--opencode-model ...] [--json]
  styx serve [--port 4731] [--host 127.0.0.1] [--repo <path>] [--ui-dir <path>] [--json]
  styx status [session]            recent sessions, rounds, pending visas (or one session's plan)
  styx show [session]              the council's result (latest session by default)
  styx export [session]            write that result into this folder as uncommitted files
  styx merge [session]             merge that result into your current branch
  styx cleanup                     remove Styx worktrees and styx/* branches
  styx update                      update Styx itself to the newest version`

const { values: o, positionals: [cmd, ...rest] } = parseArgs({
  allowPositionals: true,
  options: {
    leader: { type: 'string' },
    vendors: { type: 'string' },
    'opencode-model': { type: 'string' },
    continue: { type: 'string' },
    effort: { type: 'string' },
    'test-cmd': { type: 'string' },
    'max-reworks': { type: 'string', default: '3' },
    'auto-approve': { type: 'boolean', default: false },
    'include-uncommitted': { type: 'boolean', default: false },
    yes: { type: 'boolean', short: 'y', default: false },
    export: { type: 'boolean', default: false },
    quick: { type: 'boolean', default: false },
    'no-critique': { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    port: { type: 'string' },
    host: { type: 'string', default: '127.0.0.1' },
    repo: { type: 'string' },
    'ui-dir': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
})

const die = (msg) => { console.error(msg); process.exit(2) }
const defaultVendors = () => {
  const found = VENDORS.filter(installed)
  return found.length ? found : process.env.STYX_FAKE ? ['agy', 'claude', 'codex'] : []
}

try {
  if (!cmd && !o.help && process.stdin.isTTY && process.stdout.isTTY) await (await import('../src/tui.js')).tui()
  else if (o.help || !cmd) console.log(USAGE)
  else if (cmd === 'doctor') process.exitCode = (await doctor()) ? 0 : 1
  else if (cmd === 'demo') process.exitCode = (await demo()) ? 0 : 1
  else if (cmd === 'status') status(rest[0])
  else if (cmd === 'show') show(rest[0])
  else if (cmd === 'export') process.exitCode = exportResult(rest[0]) ? 0 : 1
  else if (cmd === 'merge') process.exitCode = merge(rest[0]) ? 0 : 1
  else if (cmd === 'cleanup') cleanup()
  else if (cmd === 'update') process.exitCode = update() ? 0 : 1
  else if (cmd === 'ask') {
    const question = rest.join(' ').trim()
    if (!question) die('styx ask needs a question')
    const vendors = o.vendors ? o.vendors.split(',').map((s) => s.trim()).filter(Boolean) : defaultVendors()
    if (!vendors.length || vendors.some((v) => !VENDORS.includes(v))) die(`--vendors must be from ${VENDORS.join(', ')}`)
    const leader = o.leader || (vendors.includes('claude') ? 'claude' : vendors[0])
    if (!vendors.includes(leader)) die('--leader must be one of the --vendors')
    if (o['opencode-model']) process.env.STYX_OPENCODE_MODEL = o['opencode-model']
    if (o.effort) setEffort(o.effort)
    const { ask, latestThreadId } = await import('../src/ask.js')
    const { openAskDb } = await import('../src/db.js')
    const db = openAskDb()
    const threadId = o.continue === 'last' ? latestThreadId(db) : o.continue || null
    const emit = o.json ? () => {} : (ev) => {
      if (ev.type === 'ask.stage') process.stderr.write(`[council] stage: ${ev.stage} (${ev.vendors.join(', ')})\n`)
      else if (ev.type === 'ask.member.done') process.stderr.write(`[${ev.vendor.padEnd(7)}] ${ev.stage} ${ev.status} (${Math.round((ev.durationMs || 0) / 1000)}s)\n`)
    }
    const res = await ask(question, { vendors, leader, quick: o.quick, skipCritique: o['no-critique'], threadId, emit, db })
    if (o.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + '\n')
    } else {
      const syn = res.synthesis
      if (syn?.agreement != null) process.stdout.write(`\nAgreement: ${syn.agreement}% (${syn.agreementLabel})${syn.agreementSummary ? ` — ${syn.agreementSummary}` : ''}\n`)
      const fallback = Object.entries(res.answers ?? {}).map(([v, a]) => `## ${v}\n\n${a.text || a.error || ''}`).join('\n\n')
      process.stdout.write(`\n${syn?.answer ?? fallback}\n`)
      if (syn?.dissent?.length) {
        process.stdout.write('\nDissent:\n' + syn.dissent.map((d) => `- ${d.vendor}: ${d.point}`).join('\n') + '\n')
      }
      if (res.sources?.length) {
        process.stdout.write('\nSources:\n' + res.sources.map((s) => `- ${s.title || s.domain}: ${s.url}`).join('\n') + '\n')
      }
      const u = formatUsage(res.usage?.total)
      if (u) process.stdout.write(`\nUsage: ${u}\n`)
      process.stdout.write(`\nThread: ${res.threadId} (follow up: styx ask --continue ${res.threadId} "...")\n`)
    }
    process.exitCode = res.status === 'done' ? 0 : 1
  } else if (cmd === 'serve') {
    const port = o.port !== undefined ? Number(o.port) : 4731
    if (!Number.isInteger(port) || port < 0 || port > 65535) die('--port must be 0..65535')
    const { startServer } = await import('../src/serve.js')
    const srv = await startServer({ host: o.host, port, defaultRepo: o.repo || null, uiDir: o['ui-dir'] })
    if (o.json) process.stdout.write(JSON.stringify({ ready: true, host: srv.host, port: srv.port, url: srv.url }) + '\n')
    else console.log(`Styx server listening at ${srv.url}/?token=${srv.token}`)
    const shutdown = async () => { await srv.close(); process.exit(0) }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  } else if (cmd === 'run') {
    const goal = rest.join(' ').trim()
    const vendors = o.vendors ? o.vendors.split(',').map((s) => s.trim()).filter(Boolean) : defaultVendors()
    const leader = o.leader || (vendors.includes('claude') ? 'claude' : vendors[0])
    const maxReworks = Number(o['max-reworks'])
    if (!goal) die('styx run needs a goal')
    if (!vendors.length || vendors.some((v) => !VENDORS.includes(v))) die(`--vendors must be from ${VENDORS.join(', ')}`)
    if (!vendors.includes(leader)) die('--leader must be one of the --vendors')
    if (!Number.isInteger(maxReworks) || maxReworks < 0) die('--max-reworks must be a whole number >= 0')
    if (o['opencode-model']) process.env.STYX_OPENCODE_MODEL = o['opencode-model']
    if (o.effort) setEffort(o.effort)
    const ok = await run(goal, {
      leader, vendors, testCmd: o['test-cmd'], maxReworks, autoApprove: o['auto-approve'],
      from: o.continue, includeUncommitted: o['include-uncommitted'], yes: o.yes,
    })
    process.exitCode = ok && (!o.export || exportResult()) ? 0 : 1
  } else die(USAGE)
} catch (e) {
  console.error(`styx: ${e.message}`)
  process.exitCode = 1
}
