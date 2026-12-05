// `styx` with no arguments: splash, then a prompt like the vendor CLIs. Goals convene the council, follow-ups build on
// the last result, slash commands cover everything the CLI does.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { R, B, D, PURPLE, WHO, rgb, strip, charWidth, displayWidth, graphemes, wrapWithCursor } from './render.js'
import { VENDORS, LEVELS, installed, effortOf, log, git, tryGit } from './util.js'
import { run, councilDir, precheck } from './run.js'
import { doctor, status, show, exportResult, merge, cleanup, demo, update } from './commands.js'
import { openDb } from './db.js'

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
    if (k.ctrl && k.name === 'c') { out.write(`\x1b[?25h\x1b[?2004l\n${D}  the ferry docks. farewell.${R}\n`); process.exit(0) }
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
  out.write('\x1b[?25h\n')
}

// Arrow-key list; collapses to a one-line answer like other CLI prompts.
function select(question, items, { multi = false, initial = 0 } = {}) {
  return new Promise((resolve) => {
    let i = initial, drawn = 0, top = 0
    const picked = new Set(multi ? items.flatMap((it, k) => it.off ? [] : [k]) : [])
    const pad = Math.max(...items.map((it) => displayWidth(it.label))) + 2
    const rows = Math.max(3, (out.rows || 24) - 3) // long lists (OpenCode's models) scroll instead of overflowing the screen
    const draw = () => {
      top = Math.min(Math.max(top, i - rows + 1), i)
      const lines = [`${PURPLE}?${R} ${B}${question}${R}  ${D}${multi ? '↑↓ move · space toggle · enter confirm' : '↑↓ move · enter select · esc back'}${items.length > rows ? ` · ${i + 1}/${items.length}` : ''}${R}`,
        ...items.slice(top, top + rows).map((it, k) => {
          k += top
          const cur = k === i, box = multi ? (picked.has(k) ? `${PURPLE}◼${R} ` : `${D}◻${R} `) : ''
          return `${cur ? `${PURPLE}❯${R}` : ' '} ${box}${cur ? B : ''}${it.label}${R}${it.hint ? `${' '.repeat(Math.max(1, pad - displayWidth(it.label)))}${D}${it.hint}${R}` : ''}`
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

// Line editor behind every text prompt. It takes a paste whole, like the vendor CLIs: readline would submit at the
// paste's first newline and feed the rest to the next questions. A multi-line or long paste shows as
// [Pasted text #1 +12 lines] and is expanded on enter. Keys: ←/→, ctrl/alt+←/→ (word), Home/End (ctrl+a/e),
// backspace/delete, ctrl+u/k/w, ↑↓ history, tab completes. render(text, cursor) -> { lines, row, col }.
const PASTED = /\[Pasted text #(\d+) [^\]]*\]/g
const pasteTokens = (text) => [...text.matchAll(PASTED)].map((m) => ({ start: m.index, end: m.index + m[0].length }))

function prevPos(text, pos) {
  if (pos <= 0) return 0
  const tok = pasteTokens(text).find((t) => t.end === pos)
  if (tok) return tok.start
  const gs = graphemes(text)
  for (let i = gs.length - 1; i >= 0; i--) if (gs[i].start < pos) return gs[i].start
  return 0
}

function nextPos(text, pos) {
  if (pos >= text.length) return text.length
  const tok = pasteTokens(text).find((t) => t.start === pos)
  if (tok) return tok.end
  const gs = graphemes(text)
  for (const g of gs) if (g.start >= pos) return g.end
  return text.length
}

function prevWord(text, pos) {
  let i = pos
  while (i > 0 && /\s/.test(text[i - 1])) i = prevPos(text, i)
  const tok = pasteTokens(text).find((t) => t.end === i)
  if (tok) return tok.start
  while (i > 0 && !/\s/.test(text[i - 1])) {
    if (pasteTokens(text).some((x) => x.end === i)) break
    i = prevPos(text, i)
  }
  return i
}

function nextWord(text, pos) {
  let i = pos
  const tok = pasteTokens(text).find((t) => t.start === i)
  if (tok) i = tok.end
  else while (i < text.length && !/\s/.test(text[i])) i = nextPos(text, i)
  while (i < text.length && /\s/.test(text[i])) i = nextPos(text, i)
  return i
}

const lineCount = (t) => t.split('\n').length
const pastePlaceholder = (t, pastes) => {
  if (lineCount(t) <= 1 && t.length <= 200) return t.replace(/\t/g, '  ')
  let idx = pastes.indexOf(t)
  if (idx === -1) idx = pastes.push(t) - 1
  return `[Pasted text #${idx + 1} ${lineCount(t) > 1 ? `+${lineCount(t)} lines` : `${t.length} chars`}]`
}

export function applyEditKey(state, s, k = {}, { pastes = [], history = [], complete } = {}) {
  const insertAt = (chunk) => {
    state.text = state.text.slice(0, state.cursor) + chunk + state.text.slice(state.cursor)
    state.cursor += chunk.length
  }
  if (k.name === 'paste-start') { state.paste = ''; return false }
  if (k.name === 'paste-end') {
    insertAt(pastePlaceholder((state.paste ?? '').replace(/\r\n?/g, '\n'), pastes))
    state.paste = null
    return true
  }
  if (state.paste !== null) { state.paste += s ?? ''; return false }
  if (k.name === 'left') state.cursor = (k.ctrl || k.meta) ? prevWord(state.text, state.cursor) : prevPos(state.text, state.cursor)
  else if (k.name === 'right') state.cursor = (k.ctrl || k.meta) ? nextWord(state.text, state.cursor) : nextPos(state.text, state.cursor)
  else if (k.meta && k.name === 'b') state.cursor = prevWord(state.text, state.cursor)
  else if (k.meta && k.name === 'f') state.cursor = nextWord(state.text, state.cursor)
  else if (k.name === 'home' || (k.ctrl && k.name === 'a')) state.cursor = 0
  else if (k.name === 'end' || (k.ctrl && k.name === 'e')) state.cursor = state.text.length
  else if (k.name === 'up' && state.h > 0) { state.text = pastePlaceholder(history[--state.h], pastes); state.cursor = state.text.length }
  else if (k.name === 'down' && state.h < history.length) {
    state.text = ++state.h < history.length ? pastePlaceholder(history[state.h], pastes) : ''
    state.cursor = state.text.length
  } else if (k.name === 'tab' && complete) { state.text = complete(state.text); state.cursor = state.text.length }
  else if (k.name === 'backspace') {
    const start = k.meta ? prevWord(state.text, state.cursor) : prevPos(state.text, state.cursor)
    state.text = state.text.slice(0, start) + state.text.slice(state.cursor)
    state.cursor = start
  } else if (k.name === 'delete' || (k.ctrl && k.name === 'd')) {
    const end = nextPos(state.text, state.cursor)
    state.text = state.text.slice(0, state.cursor) + state.text.slice(end)
  } else if (k.ctrl && k.name === 'u') { state.text = state.text.slice(state.cursor); state.cursor = 0 }
  else if (k.ctrl && k.name === 'k') state.text = state.text.slice(0, state.cursor)
  else if (k.ctrl && k.name === 'w') {
    const start = prevWord(state.text, state.cursor)
    state.text = state.text.slice(0, start) + state.text.slice(state.cursor)
    state.cursor = start
  } else if (s && !k.ctrl && !k.meta && s >= ' ') insertAt(s.replace(/\t/g, '  '))
  return true
}

// Measure how a terminal lays out a single wrapped string (wide chars wrap whole to col 0 of the next row).
export function terminalPos(plain, w, cursor = plain.length) {
  w = Math.max(1, w)
  let row = 0, col = 0, curRow = 0, curCol = 0, found = cursor <= 0
  for (const g of graphemes(plain)) {
    const cw = charWidth(g.seg)
    if (col + cw > w && col > 0) { row++; col = 0 }
    if (!found && cursor <= g.start) { curRow = row; curCol = col; found = true }
    col += cw
    if (!found && cursor <= g.end) { curRow = row; curCol = col; found = true }
  }
  if (!found) { curRow = row; curCol = col }
  return { row: curRow, col: curCol, totalRows: row + 1 }
}

// Compute how many terminal rows lie above the cursor after a terminal width change reflows previous lines.
export function reflowedUp(prev, newCols) {
  if (!prev) return 0
  const w = Math.max(1, newCols || 80)
  if (prev.plain !== undefined) return terminalPos(prev.plain, w, prev.plainCursor).row
  let rows = 0
  for (let i = 0; i < prev.row && i < prev.lines.length; i++) {
    rows += Math.max(1, Math.ceil(displayWidth(prev.lines[i]) / w))
  }
  return rows + Math.floor(Math.max(0, prev.col - 1) / w)
}

function editor(render, { required = false, history = [], complete } = {}) {
  return new Promise((resolve) => {
    const pastes = []
    const state = { text: '', cursor: 0, h: history.length, paste: null }
    let up = 0, lastRender = null
    const draw = (fromResize = false) => {
      const clearUp = fromResize ? reflowedUp(lastRender, out.columns || 80) : up
      const r = render(state.text, state.cursor)
      const below = Math.max(0, (r.totalRows ?? r.lines.length) - 1 - r.row)
      out.write(`${clearUp ? `\x1b[${clearUp}A` : ''}\r\x1b[0J${r.lines.join('\n')}${below ? `\x1b[${below}A` : ''}\r${r.col ? `\x1b[${r.col}C` : ''}`)
      up = r.row
      lastRender = r
    }
    const onResize = () => draw(true)
    out.write('\x1b[?2004h\x1b[?25h') // bracketed paste: the terminal marks where a paste starts and ends
    out.on('resize', onResize)
    draw()
    const done = keys((s, k) => {
      if (state.paste === null && (k.name === 'return' || k.name === 'enter')) {
        const a = state.text.replace(PASTED, (m, n) => pastes[n - 1] ?? m).trim()
        if (a || !required) {
          out.off('resize', onResize)
          done()
          out.write(`${up ? `\x1b[${up}A` : ''}\r\x1b[0J\x1b[?2004l`)
          return resolve({ text: a, shown: state.text.trim() })
        }
        return draw()
      }
      if (applyEditKey(state, s, k, { pastes, history, complete })) draw()
    })
  })
}

// One-line question; collapses to "✔ question answer" like select.
export async function ask(question, { def = '', hint = '', required = false } = {}) {
  const head = `${PURPLE}?${R} ${B}${question}${R}${hint || def ? ` ${D}${hint || `(${def})`}${R}` : ''} ${PURPLE}›${R} `
  const headPlain = strip(head)
  const { text, shown } = await editor((t, cur) => {
    const w = Math.max(1, out.columns || 80)
    const plain = headPlain + t
    const plainCursor = headPlain.length + cur
    const pos = terminalPos(plain, w, plainCursor)
    return { lines: [head + t], row: pos.row, col: pos.col, totalRows: pos.totalRows, plain, plainCursor }
  }, { required })
  out.write(`${GREEN}✔${R} ${B}${question}${R} ${shown || def}\n`)
  return text || def
}

// Truncate plain text to fit within maxW display columns (prevents hint/suggestion rows from wrapping below the box).
function truncW(s, maxW) {
  if (displayWidth(s) <= maxW) return s
  let out = '', w = 0
  for (const g of graphemes(s)) {
    const cw = charWidth(g.seg)
    if (w + cw + 1 > maxW) return out + '…'
    out += g.seg
    w += cw
  }
  return out
}

// A rounded box like the vendor CLIs draw; rows may hold colour codes and wide characters.
export const box = (rows, w) => [`${D}╭${'─'.repeat(w + 2)}╮${R}`, ...rows.map((r) => `${D}│${R} ${r}${' '.repeat(Math.max(0, w - displayWidth(r)))} ${D}│${R}`), `${D}╰${'─'.repeat(w + 2)}╯${R}`]
const width = () => Math.max(10, Math.min(out.columns || 80, 110) - 4)
const who = (v) => `${WHO[v].c}${WHO[v].g} ${v}${R}`

const vendorItem = (v) => ({ label: who(v), value: v, ...(installed(v) ? {} : { off: true, hint: 'not installed' }) })

// Integration worktrees start without node_modules, so the default test command installs first.
function testDefault(repo) {
  try {
    const test = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).scripts?.test
    if (test && !/no test specified/.test(test)) return `${fs.existsSync(path.join(repo, 'package-lock.json')) ? 'npm ci' : 'npm install'} && npm test`
  } catch {}
  return ''
}

export async function tui() {
  process.on('exit', () => out.write('\x1b[?25h\x1b[?2004l'))
  let repo = null
  try { ({ repo } = councilDir()) } catch {}
  const cfg = { vendors: VENDORS.filter(installed), leader: '', testCmd: repo ? testDefault(repo) : '', maxReworks: 3, autoApprove: false, autoApprovePlan: false }
  cfg.leader = cfg.vendors.includes('claude') ? 'claude' : cfg.vendors[0] ?? ''
  let last = null // the session a new goal follows up on
  const history = []

  const welcome = () => {
    const at = (k, v) => `  ${D}${k.padEnd(8)}${R} ${v}`
    const branch = repo && (git(['branch', '--show-current'], repo) || 'detached')
    out.write(box([
      `${PURPLE}${B}◈ Styx${R}  ${D}the engineering council${R}`, '',
      at('repo', repo ? `${repo.replace(process.env.HOME ?? '\0', '~')} ${D}·${R} ${branch}` : `${D}not a git repo: cd into one to convene${R}`),
      at('council', cfg.vendors.map((v) => `${who(v)}${v === cfg.leader ? ` ${D}(leader)${R}` : ''}`).join('  ') || `${D}no vendor CLI installed${R}`),
      at('tests', cfg.testCmd || `${D}none${R}`),
      at('rounds', `up to ${cfg.maxReworks} rework${cfg.maxReworks === 1 ? '' : 's'} ${D}·${R} visas: ${cfg.autoApprove ? 'auto-approve' : 'ask me'}`),
    ], width()).join('\n') + `\n  ${D}type a goal and press enter · paste long specs freely · /help for commands${R}\n\n`)
  }

  async function council() {
    const vendors = await select('Who sits on the council?', VENDORS.map(vendorItem), { multi: true })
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
        : await select(`Reasoning level for ${who(v)}`, items, { initial: Math.max(0, items.findIndex((it) => it.value === effortOf(v))) })
      if (level === null) return
      process.env[`STYX_EFFORT_${v.toUpperCase()}`] = level
    }
    const leader = await select('Council Leader', vendors.map(vendorItem), { initial: Math.max(0, vendors.indexOf(cfg.leader)) })
    if (!leader) return
    Object.assign(cfg, { vendors, leader })
  }

  async function settings() {
    const testCmd = await ask('Test command', cfg.testCmd ? { def: cfg.testCmd } : { hint: '(empty: no tests, e.g. npm ci && npm test)' })
    const maxReworks = await select('Max rework rounds', [0, 1, 2, 3, 5].map((n) => ({ label: String(n), value: n })), { initial: [0, 1, 2, 3, 5].indexOf(cfg.maxReworks) })
    if (maxReworks === null) return
    const autoApprove = await select('Write-lock visas', [
      { label: 'Ask me', hint: 'a approve · d deny during the run', value: false },
      { label: 'Auto-approve', hint: 'grant every write_lock request', value: true },
    ], { initial: cfg.autoApprove ? 1 : 0 })
    if (autoApprove === null) return
    const autoApprovePlan = await select('Plan approval', [
      { label: 'Ask before coding', hint: 'accept, edit or reject the plan', value: false },
      { label: 'Auto-approve', hint: 'start coding as soon as the plan is locked', value: true },
    ], { initial: cfg.autoApprovePlan ? 1 : 0 })
    if (autoApprovePlan === null) return
    Object.assign(cfg, { testCmd, maxReworks, autoApprove, autoApprovePlan })
  }

  // Only members that answer sit: not logged in, out of usage or a wrong model would stall the session later.
  async function convene(goal) {
    if (!repo) return log('styx', 'not inside a git repository: cd into the repo the council should work on, then run styx again')
    if (!cfg.vendors.length) return log('styx', 'no vendor CLI installed; /doctor shows what is missing')
    const bad = await precheck(cfg.vendors)
    for (const [v, why] of Object.entries(bad)) log('styx', `${v} can't sit on the council this time: ${why}`)
    const vendors = cfg.vendors.filter((v) => !bad[v])
    if (!vendors.includes(cfg.leader)) return log('styx', `the Leader ${cfg.leader} can't answer; /council to choose another`)
    let includeUncommitted = false
    if (!last && git(['status', '--porcelain'], repo)) {
      const ans = await ask('Include your uncommitted files?', { def: 'Y', hint: '(Y/n)' })
      includeUncommitted = !/^n(o)?$/i.test(ans.trim())
    }
    const onPlan = cfg.autoApprovePlan ? null : async (s) => {
      out.write('\n' + box([
        `${PURPLE}${B}◈ Proposed Plan${R}`, '',
        ...Object.entries(s.sectors).map(([v, ps]) => `  ${who(v)} ${D}→${R} ${ps.join(', ')}  ${D}· ${s.tasks[v]}${R}`),
      ], width()).join('\n') + '\n\n')
      const decision = await select('Approve this plan?', [
        { label: 'Accept', hint: 'start coding now', value: 'accept' },
        { label: 'Edit', hint: 'send revision notes to the Leader', value: 'edit' },
        { label: 'Reject', hint: 'cancel this session', value: 'reject' },
      ])
      if (!decision || decision === 'reject') return { decision: 'reject' }
      if (decision === 'edit') {
        const note = await ask('Revision notes for the Leader', { required: true })
        return { decision: 'edit', note }
      }
      return { decision: 'accept' }
    }
    try {
      await run(goal, { ...cfg, vendors, testCmd: cfg.testCmd || undefined, checked: true, from: last ?? undefined, includeUncommitted, yes: cfg.autoApprovePlan, onPlan })
    } finally {
      const id = openDb(path.join(repo, '.council')).prepare('SELECT id FROM sessions ORDER BY id DESC LIMIT 1').get()?.id
      if (id && tryGit(['rev-parse', '-q', '--verify', `styx/${id}/integration`], repo).ok) last = id
    }
  }

  const COMMANDS = [
    { name: 'council', hint: 'members, OpenCode model, reasoning level, leader', run: async () => { await council(); welcome() } },
    { name: 'settings', hint: 'test command, rework rounds, visa policy', run: async () => { await settings(); welcome() } },
    { name: 'show', hint: 'the plan and diff of a session', run: (arg) => show(arg || (last ?? undefined)) },
    { name: 'export', hint: 'put the latest result into this folder, uncommitted', run: (arg) => exportResult(arg || (last ?? undefined)) },
    { name: 'merge', hint: 'merge the latest result into your branch', run: (arg) => merge(arg || (last ?? undefined)) },
    { name: 'new', hint: 'the next goal starts from your checkout, not the last result', run: () => { last = null; log('styx', 'the next goal starts fresh from your checkout') } },
    { name: 'status', hint: 'recent sessions, plans and pending visas', run: (arg) => status(arg || undefined) },
    { name: 'doctor', hint: 'check CLIs, git, border-guard, MCP bus', run: doctor },
    { name: 'demo', hint: 'offline simulation, no API cost', run: demo },
    { name: 'cleanup', hint: 'remove worktrees and styx/* branches', run: () => { cleanup(); last = null } },
    { name: 'update', hint: 'update Styx itself', run: update },
    { name: 'help', hint: 'commands and keys', run: () => help() },
    { name: 'quit', hint: 'leave Styx' },
  ]
  const matches = (t) => COMMANDS.filter((c) => `/${c.name}`.startsWith(t.split(' ')[0]))
  const help = () => out.write([
    ...COMMANDS.map((c) => `  ${PURPLE}/${c.name.padEnd(9)}${R} ${D}${c.hint}${R}`), '',
    `  ${D}during a session: 0 council room · 1..n a member's hall · tab next · a/d approve/deny a visa · q stop${R}`,
    `  ${D}a goal after a session follows up on its result; /new starts fresh${R}`, '',
  ].join('\n') + '\n')

  const promptBox = (t, cur = t.length) => {
    const cols = Math.max(14, out.columns || 80), w = width(), wrapped = wrapWithCursor(t, w - 2, cur)
    const ph = truncW('Describe what the council should build…', w - 2)
    const rows = wrapped.lines.map((l, i) => `${i ? '  ' : `${PURPLE}❯${R} `}${l || (t ? '' : `${D}${ph}${R}`)}`)
    const hintRaw = last ? `↳ follows up on session ${last} · /export · /merge · /show · /new starts fresh` : '/help for commands · ↑ history · ctrl+c quits'
    const hint = truncW(hintRaw, cols - 3)
    const sugg = /^\/\S*$/.test(t)
      ? matches(t).map((c, i) => `  ${i ? '' : PURPLE}/${c.name.padEnd(9)}${R} ${D}${truncW(c.hint, Math.max(1, cols - 14))}${R}`)
      : []
    return { lines: [...box(rows, w), `  ${D}${hint}${R}`, ...sugg], row: 1 + wrapped.row, col: 4 + wrapped.col }
  }

  await splash()
  welcome()
  for (;;) {
    const { text, shown } = await editor(promptBox, { history, complete: (t) => matches(t)[0] ? `/${matches(t)[0].name}` : t })
    if (!text) continue
    history.push(text)
    out.write(`${PURPLE}❯${R} ${B}${shown}${R}\n\n`)
    try {
      if (!text.startsWith('/')) await convene(text)
      else {
        const [, arg = ''] = text.match(/^\/\S+\s*(.*)$/) ?? []
        const cmd = matches(text)[0]
        if (!cmd) log('styx', `unknown command ${text.split(' ')[0]}; /help lists them`)
        else if (cmd.name === 'quit') break
        else await cmd.run(arg.trim())
      }
    } catch (e) { log('styx', /^stopped/.test(e.message) ? e.message : `error: ${e.message}`) }
    out.write('\n')
  }
  out.write(`${D}  the ferry docks. farewell.${R}\n`)
}
