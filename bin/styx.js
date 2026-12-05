#!/usr/bin/env -S node --no-warnings
import { parseArgs } from 'node:util'
import { VENDORS, installed, setEffort } from '../src/util.js'
import { run } from '../src/run.js'
import { doctor, status, show, exportResult, merge, cleanup, demo, update } from '../src/commands.js'

const USAGE = `usage:
  styx                             interactive menu (in a terminal)
  styx doctor                      check CLIs, git, border-guard and MCP bus
  styx demo                        offline simulation with fake agents
  styx run "<goal>" [--leader claude] [--vendors agy,claude,codex,opencode]
           [--test-cmd "npm test"] [--max-reworks 3] [--auto-approve] [--export]
           [--include-uncommitted] [--opencode-model provider/model]
           [--effort high | claude=max,codex=low] [--continue <session>]
           (default vendors: the installed ones; effort: low|medium|high|xhigh|max, opencode: its model's variants)
  styx status [session]            recent sessions, rounds, pending visas (or one session's plan)
  styx show [session]              the council's result (latest session by default)
  styx export [session]            write that result into this folder as uncommitted files
  styx merge [session]             merge that result into your current branch
  styx cleanup                     remove Styx worktrees and styx/* branches
  styx update                      update Styx itself to the newest version`

const { values: o, positionals: [cmd, ...rest] } = parseArgs({
  allowPositionals: true,
  options: {
    leader: { type: 'string', default: 'claude' },
    vendors: { type: 'string', default: VENDORS.filter(installed).join(',') },
    'opencode-model': { type: 'string' },
    continue: { type: 'string' },
    effort: { type: 'string' },
    'test-cmd': { type: 'string' },
    'max-reworks': { type: 'string', default: '3' },
    'auto-approve': { type: 'boolean', default: false },
    'include-uncommitted': { type: 'boolean', default: false },
    export: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
})

const die = (msg) => { console.error(msg); process.exit(2) }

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
  else if (cmd === 'run') {
    const goal = rest.join(' ').trim()
    const vendors = o.vendors.split(',').map((s) => s.trim()).filter(Boolean)
    const maxReworks = Number(o['max-reworks'])
    if (!goal) die('styx run needs a goal')
    if (!vendors.length || vendors.some((v) => !VENDORS.includes(v))) die(`--vendors must be from ${VENDORS.join(', ')}`)
    if (!vendors.includes(o.leader)) die('--leader must be one of the --vendors')
    if (!Number.isInteger(maxReworks) || maxReworks < 0) die('--max-reworks must be a whole number >= 0')
    if (o['opencode-model']) process.env.STYX_OPENCODE_MODEL = o['opencode-model']
    if (o.effort) setEffort(o.effort)
    const ok = await run(goal, { leader: o.leader, vendors, testCmd: o['test-cmd'], maxReworks, autoApprove: o['auto-approve'], from: o.continue, includeUncommitted: o['include-uncommitted'] })
    process.exitCode = ok && (!o.export || exportResult()) ? 0 : 1
  } else die(USAGE)
} catch (e) {
  console.error(`styx: ${e.message}`)
  process.exitCode = 1
}
