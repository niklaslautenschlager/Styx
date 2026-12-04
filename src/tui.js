// `styx` with no arguments: splash, ferry animation, then arrow-key menus over the same commands as the CLI.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { R, B, D, PURPLE, WHO, rgb, strip } from './render.js'
import { VENDORS, LEVELS, installed, effortOf, log, git } from './util.js'
import { run, councilDir, precheck } from './run.js'
import { doctor, status, show, exportResult, merge, cleanup, demo } from './commands.js'

const out = process.stdout, stdin = process.stdin
const GREEN = rgb(134, 239, 172)

// ANSI Shadow figlet, shaded light-to-deep purple.
const LOGO = [
  '███████╗████████╗██╗   ██╗██╗  ██╗',
  '██╔════╝╚══██╔══╝╚██╗ ██╔╝╚██╗██╔╝',
  '███████╗   ██║    ╚████╔╝  ╚███╔╝ ',
  '╚════██║   ██║     ╚██╔╝   ██╔██╗ ',
  '███████║   ██║      ██║   ██╔╝ ██╗',
  '╚══════╝   ╚═╝      ╚═╝   ╚═╝  ╚═╝',
]
const SHADES = [[233, 213, 255], [216, 180, 254], [192, 132, 252], [168, 85, 247], [147, 51, 234], [126, 34, 206]]

// Charon, hooded, poling his ferry; a lantern on the bow.
const BOAT = [
  '    ▟▙           ',
  '   ▟██▙      ✦   ',
  '  ╱████      │   ',
  ' ╱▄████▄▄▄▄▄▄▄▄▄ ',
  '╱ ▀▀▀▀▀▀▀▀▀▀▀▀▀  ',
]
const PAINT = { '▟': rgb(139, 122, 170), '▙': rgb(139, 122, 170), '█': rgb(139, 122, 170), '╱': rgb(161, 120, 78), '│': rgb(161, 120, 78), '✦': B + rgb(253, 224, 71), '▄': rgb(120, 78, 48), '▀': rgb(120, 78, 48) }
const paint = (row) => [...row].map((ch) => (PAINT[ch] ? PAINT[ch] + ch + R : ch)).join('')
const WAVES = ['~≈~ ~~≈ ~ ≈~~  ', ' ≈ ~ ≈~~ ~≈ ~ ~']
const water = (w, f, r) => rgb(...(r ? [88, 28, 135] : [124, 58, 237])) + Array.from({ length: w }, (_, i) => WAVES[r][(i + f * (r + 1)) % WAVES[r].length]).join('') + R

function keys(handler) {
  readline.emitKeypressEvents(stdin)
  stdin.setRawMode(true)
  stdin.resume()
  const h = (s, k = {}) => {
    if (k.ctrl && k.name === 'c') { out.write('\x1b[?25h\x1b[?2004l\n'); process.exit(130) }
    handler(s, k)
  }
  stdin.on('keypress', h)
  return () => { stdin.off('keypress', h); stdin.setRawMode(false); stdin.pause() }
}

async function splash() {
  out.write('\n' + LOGO.map((l, i) => `  ${B}${rgb(...SHADES[i])}${l}${R}`).join('\n') + '\n\n')
  const boatW = BOAT[0].length, w = Math.max(boatW + 4, Math.min(out.columns - 4, 60)), h = BOAT.length + 2
  let skip = false
  const done = keys(() => { skip = true })
  out.write('\x1b[?25l' + '\n'.repeat(h))
  const draw = (x, f) => {
    out.write(`\x1b[${h}A`)
    for (const row of BOAT) out.write(`\r\x1b[2K  ${' '.repeat(x)}${paint(row)}\n`)
    for (let r = 0; r < 2; r++) out.write(`\r\x1b[2K  ${water(w, f, r)}\n`)
  }
  const end = w - boatW
  for (let x = 0; x <= end && !skip; x++) { draw(x, x); await sleep(55) }
  draw(end, end)
  done()
  out.write(`\x1b[?25h\n  ${D}the engineering council${R}   ${VENDORS.map((v) => `${WHO[v].c}${WHO[v].g} ${v}${R}`).join('  ')}\n\n`)
}

// Arrow-key list; collapses to a one-line answer like other CLI prompts.
function select(question, items, { multi = false, initial = 0 } = {}) {
  return new Promise((resolve) => {
    let i = initial, drawn = 0, top = 0
    const picked = new Set(multi ? items.flatMap((it, k) => it.off ? [] : [k]) : [])
    const pad = Math.max(...items.map((it) => strip(it.label).length)) + 2
    const rows = Math.max(3, (out.rows || 24) - 3) // long lists (OpenCode's models) scroll instead of overflowing the screen
    const draw = () => {
      top = Math.min(Math.max(top, i - rows + 1), i)
      const lines = [`${PURPLE}?${R} ${B}${question}${R}  ${D}${multi ? '↑↓ move · space toggle · enter confirm' : '↑↓ move · enter select · esc back'}${items.length > rows ? ` · ${i + 1}/${items.length}` : ''}${R}`,
        ...items.slice(top, top + rows).map((it, k) => {
          k += top
          const cur = k === i, box = multi ? (picked.has(k) ? `${PURPLE}◼${R} ` : `${D}◻${R} `) : ''
          return `${cur ? `${PURPLE}❯${R}` : ' '} ${box}${cur ? B : ''}${it.label}${R}${it.hint ? `${' '.repeat(pad - strip(it.label).length)}${D}${it.hint}${R}` : ''}`
        })]
      out.write((drawn ? `\x1b[${drawn}A` : '') + lines.map((l) => `\r\x1b[2K${l}\n`).join(''))
      drawn = lines.length
    }
    const finish = (value, label) => {
      done()
      out.write(`\x1b[${drawn}A\x1b[0J\x1b[?25h`)
      if (value !== null) out.write(`${GREEN}✔${R} ${B}${question}${R} ${label}\n`)
      resolve(value)
    }
    out.write('\x1b[?25l')
    draw()
    const done = keys((s, k) => {
      if (k.name === 'up' || s === 'k') i = (i + items.length - 1) % items.length
      else if (k.name === 'down' || s === 'j') i = (i + 1) % items.length
      else if (multi && k.name === 'space') picked.has(i) ? picked.delete(i) : picked.add(i)
      else if (k.name === 'return') {
        if (!multi) return finish(items[i].value, items[i].label)
        if (!picked.size) return
        const ks = [...picked].sort()
        return finish(ks.map((x) => items[x].value), ks.map((x) => items[x].label).join(', '))
      } else if (k.name === 'escape' || s === 'q') return finish(null)
      draw()
    })
  })
}

// Text prompt that takes a paste whole, like the vendor CLIs: readline would submit at the paste's first newline and
// feed the rest to the next questions. A multi-line or long paste shows as [Pasted text #1 +12 lines] and is expanded
// on enter. Editing is type, backspace (a placeholder goes at once) and ctrl+u.
const PASTED = /\[Pasted text #(\d+) [^\]]*\]/g
export function ask(question, { def = '', hint = '', required = false } = {}) {
  return new Promise((resolve) => {
    const head = `${PURPLE}?${R} ${B}${question}${R}${hint || def ? ` ${D}${hint || `(${def})`}${R}` : ''} ${PURPLE}›${R} `
    const pastes = []
    let text = '', paste = null, rows = 1
    const draw = () => {
      out.write((rows > 1 ? `\x1b[${rows - 1}A` : '') + `\r\x1b[0J${head}${text}`)
      rows = Math.max(1, Math.ceil((strip(head).length + text.length) / Math.max(1, out.columns || 80)))
    }
    out.write('\x1b[?2004h') // bracketed paste: the terminal marks where a paste starts and ends
    draw()
    const done = keys((s, k) => {
      if (k.name === 'paste-start') return void (paste = '')
      if (k.name === 'paste-end') {
        const t = paste.replace(/\r\n?/g, '\n'), lines = t.split('\n').length
        paste = null
        if (lines > 1 || t.length > 200) text += `[Pasted text #${pastes.push(t)} ${lines > 1 ? `+${lines} lines` : `${t.length} chars`}]`
        else text += t
      } else if (paste !== null) return void (paste += s ?? '')
      else if (k.name === 'return' || k.name === 'enter') {
        const a = text.replace(PASTED, (m, n) => pastes[n - 1] ?? m).trim()
        if (a || !required) {
          done()
          out.write('\x1b[?2004l\n')
          return resolve(a || def)
        }
      } else if (k.name === 'backspace') text = text.replace(/\[Pasted text #\d+ [^\]]*\]$|[\s\S]$/, '')
      else if (k.ctrl && k.name === 'u') text = ''
      else if (s && !k.ctrl && !k.meta && s >= ' ') text += s
      draw()
    })
  })
}

const vendorItem = (v) => ({ label: `${WHO[v].c}${WHO[v].g} ${v}${R}`, value: v, ...(installed(v) ? {} : { off: true, hint: 'not installed' }) })

// Integration worktrees start without node_modules, so the default test command installs first.
function testDefault(repo) {
  try {
    const test = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts?.test
    if (test && !/no test specified/.test(test)) return `${fs.existsSync(path.join(repo, 'package-lock.json')) ? 'npm ci' : 'npm install'} && npm test`
  } catch {}
  return ''
}

async function convene() {
  let repo
  try { ({ repo } = councilDir()) } catch { return log('styx', 'not inside a git repository: cd into the repo the council should work on, then run styx again') }
  const goal = await ask('Goal for the council', { required: true })
  let vendors = await select('Who sits on the council?', VENDORS.map(vendorItem), { multi: true })
  if (!vendors) return
  if (vendors.includes('opencode')) {
    const cur = process.env.STYX_OPENCODE_MODEL ?? ''
    const models = (spawnSync('opencode', ['models'], { encoding: 'utf8', timeout: 60e3 }).stdout ?? '').split('\n').filter((l) => /^\S+\/\S+$/.test(l))
    const model = models.length
      ? await select('OpenCode model', [{ label: 'default', hint: 'OpenCode\'s own setting', value: '' }, ...models.map((m) => ({ label: m, value: m }))], { initial: models.indexOf(cur) + 1 })
      : await ask('OpenCode model', { def: cur, hint: cur ? '' : '(provider/model, empty: OpenCode\'s default)' })
    if (model === null) return
    process.env.STYX_OPENCODE_MODEL = model
  }
  const items = [{ label: 'default', hint: 'the CLI\'s own setting', value: '' }, ...LEVELS.map((l) => ({ label: l, value: l }))]
  const all = await select('Reasoning level', [...items, { label: 'per member', hint: 'pick one for each', value: 'each' }])
  if (all === null) return
  for (const v of vendors) {
    if (v === 'opencode' && !process.env.STYX_OPENCODE_MODEL) continue // a level is a variant of an explicit model
    const level = all !== 'each' ? all : v === 'opencode'
      ? await ask('OpenCode reasoning variant', { def: effortOf(v), hint: effortOf(v) ? '' : '(e.g. high or max; empty: default)' })
      : await select(`Reasoning level for ${WHO[v].c}${WHO[v].g} ${v}${R}`, items, { initial: Math.max(0, items.findIndex((it) => it.value === effortOf(v))) })
    if (level === null) return
    process.env[`STYX_EFFORT_${v.toUpperCase()}`] = level
  }
  // Only members that answer can sit: not logged in, out of usage or a wrong model would stall the session later.
  const bad = await precheck(vendors)
  for (const [v, why] of Object.entries(bad)) log('styx', `${v} can't sit on the council: ${why}`)
  vendors = vendors.filter((v) => !bad[v])
  if (!vendors.length) return
  const leader = await select('Council Leader', vendors.map(vendorItem), { initial: Math.max(0, vendors.indexOf('claude')) })
  if (!leader) return
  const def = testDefault(repo)
  const testCmd = await ask('Test command', def ? { def } : { hint: '(empty: no tests, e.g. npm ci && npm test)' })
  const maxReworks = await select('Max rework rounds', [0, 1, 2, 3, 5].map((n) => ({ label: String(n), value: n })), { initial: 3 })
  if (maxReworks === null) return
  const autoApprove = await select('Write-lock visas', [
    { label: 'Ask me', hint: 'a approve · d deny during the run', value: false },
    { label: 'Auto-approve', hint: 'grant every write_lock request', value: true },
  ])
  if (autoApprove === null) return
  if (await run(goal, { leader, vendors, testCmd: testCmd || undefined, maxReworks, autoApprove, checked: true })) await result()
}

// The latest result: into the folder, merged, or shown first.
async function result() {
  const into = git(['branch', '--show-current']) || 'HEAD'
  for (;;) {
    const now = await select('Get the result', [
      { label: 'Into this folder', hint: 'styx export: plain files, nothing committed', value: 'export' },
      { label: `Merge into ${into}`, hint: 'styx merge: a git merge', value: 'merge' },
      { label: 'Show the diff first', hint: 'styx show', value: 'show' },
      { label: 'Not now', hint: 'later: Result in the main menu', value: null },
    ])
    if (now !== 'show') return now === 'export' ? exportResult() : now && merge()
    show()
  }
}

const MENU = [
  { label: 'Convene the council', hint: 'run a session on this repo', value: convene },
  { label: 'Result', hint: 'show, export or merge the latest session', value: result },
  { label: 'Status', hint: 'recent sessions and pending visas', value: status },
  { label: 'Doctor', hint: 'check CLIs, git, border-guard, MCP bus', value: doctor },
  { label: 'Demo', hint: 'offline simulation, no API cost', value: demo },
  { label: 'Cleanup', hint: 'remove worktrees and styx/* branches', value: cleanup },
  { label: 'Quit', value: null },
]

export async function tui() {
  process.on('exit', () => out.write('\x1b[?25h'))
  await splash()
  for (;;) {
    const action = await select('What shall the ferryman do?', MENU)
    if (!action) break
    try { await action() } catch (e) { log('styx', `error: ${e.message}`) }
    out.write(`\n${D}${'─'.repeat(Math.min(out.columns, 60))}${R}\n\n`)
  }
  out.write(`${D}  the ferry docks. farewell.${R}\n`)
}
