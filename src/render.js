// Council-room renderer for terminals: one message block per speaker, boxed + highlighted code, a live status line.
import { bus } from './events.js'

const out = process.stdout
export const rich = !!out.isTTY && !process.env.NO_COLOR

export const rgb = (r, g, b) => `\x1b[38;2;${r};${g};${b}m`
export const R = '\x1b[0m', B = '\x1b[1m', D = '\x1b[2m'
export const PURPLE = rgb(168, 85, 247)
// Glyph + colour per vendor, so speakers stay distinct even without colour.
export const WHO = {
  agy: { c: rgb(96, 165, 250), g: '◆' },
  claude: { c: rgb(217, 119, 87), g: '✻' },
  codex: { c: rgb(52, 211, 153), g: '◉' },
  opencode: { c: rgb(244, 114, 182), g: '▣' },
}
const RED = rgb(248, 113, 113), YELLOW = rgb(250, 204, 21), GREEN = rgb(134, 239, 172), ORANGE = rgb(253, 186, 116), LILAC = rgb(196, 181, 253)
const MAX_CODE = 60
const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'

const cols = () => Math.max(40, out.columns || 80)
export const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\t/g, '  ')

const GRAPHEME = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const graphemes = (s) => [...GRAPHEME.segment(s)].map(({ segment, index }) => ({ seg: segment, start: index, end: index + segment.length }))

function isWideCp(cp) {
  return (cp >= 0x1100 && cp <= 0x115f) || cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97c) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1b000 && cp <= 0x1b2ff) ||
    (cp >= 0x1f200 && cp <= 0x1f2ff) || (cp >= 0x20000 && cp <= 0x3fffd)
}

export function charWidth(g) {
  if (!g) return 0
  if (g === '\t') return 2
  if (/^[\p{Cc}\p{Mn}\p{Me}\p{Cf}]+$/u.test(g)) return 0
  if (/^\p{RI}\p{RI}$/u.test(g) || g.includes('\u20E3')) return 2
  if (/\p{Emoji_Presentation}/u.test(g)) return g.includes('\uFE0E') && !g.includes('\uFE0F') ? 1 : 2
  if (/\p{Extended_Pictographic}/u.test(g) && g.includes('\uFE0F')) return 2
  return isWideCp(g.codePointAt(0)) ? 2 : 1
}

export function displayWidth(s) {
  let w = 0
  for (const { segment } of GRAPHEME.segment(strip(String(s)))) w += charWidth(segment)
  return w
}

let status = '', spin = 0, timer = null
const fence = {} // speaker -> { lang, lines } while inside a ``` block
const busy = new Map() // vendor -> turn start, for the elapsed time
const usageTotals = new Map() // vendor -> { inputTokens, outputTokens, costUsd }

// Tabs: the council room plus one hall per vendor. Each keeps its own scrollback; only the viewed one is printed.
const room = {} // vendor -> the tab its current turn speaks in
const buf = {}, last = {} // tab -> rendered lines, tab -> last speaker (one header per run of messages)
let view = 'council'
export const setRoom = (v, r) => { room[v] = r }
const title = (t) => WHO[t] ? `${WHO[t].c}${B}${WHO[t].g} ${t}'s hall${R}` : `${PURPLE}${B}◈ council room${R}`
export function setView(t) {
  if (t === view) return
  view = t
  const rows = Math.max(5, (out.rows || 24) - 3)
  out.write('\x1b[2J\x1b[H' + `${title(t)}  ${D}tab · 0-${Object.keys(room).length} switch${R}\n` + (buf[t] ?? []).slice(-rows).map((l) => l + '\n').join('') + status)
}

// Prints above the status line, then redraws it.
const write = (lines, tab = 'council') => {
  const b = buf[tab] ??= []
  b.push(...lines)
  if (b.length > 3000) b.splice(0, b.length - 3000)
  if (tab === view) out.write('\r\x1b[2K' + lines.map((l) => l + '\n').join('') + status)
}
export const elapsed = (ms) => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` }

export function wrapWithCursor(s, w, cursor = s.length) {
  w = Math.max(1, w)
  const gs = graphemes(s)
  const gw = gs.map((g) => charWidth(g.seg))
  const meta = []
  let i = 0
  while (i < gs.length) {
    const startIdx = i
    let lineW = 0, lastSpaceIdx = -1, lastSpaceW = 0
    let hardNewline = false, consumedSpace = false
    while (i < gs.length) {
      if (gs[i].seg === '\n') { hardNewline = true; break }
      if (lineW + gw[i] <= w) {
        if (gs[i].seg === ' ') { lastSpaceIdx = i; lastSpaceW = lineW }
        lineW += gw[i]
        i++
      } else {
        if (gs[i].seg === ' ') { consumedSpace = true; break }
        if (i === startIdx) { i++; break }
        if (lastSpaceIdx >= startIdx && lastSpaceW >= w / 2) {
          i = lastSpaceIdx
          consumedSpace = true
          break
        }
        break
      }
    }
    const start = gs[startIdx].start
    const end = i > startIdx ? gs[i - 1].end : start
    meta.push({ text: s.slice(start, end), start, end, consumedSpace, hardNewline })
    if (hardNewline || consumedSpace) i++
    if ((hardNewline || consumedSpace) && i === gs.length) {
      meta.push({ text: '', start: s.length, end: s.length, consumedSpace: false, hardNewline: false })
    }
  }
  if (!meta.length) meta.push({ text: '', start: 0, end: 0, consumedSpace: false, hardNewline: false })
  let row = meta.length - 1, col = displayWidth(meta.at(-1).text)
  for (let r = 0; r < meta.length; r++) {
    const m = meta[r]
    const last = r === meta.length - 1
    if (cursor >= m.start && (cursor < m.end || (cursor === m.end && (last || m.hardNewline || m.consumedSpace)))) {
      row = r
      col = displayWidth(s.slice(m.start, cursor))
      break
    }
  }
  return { lines: meta.map((m) => m.text), row, col }
}

export const wrap = (s, w) => wrapWithCursor(String(s), w).lines

const md = (s) => s
  .replace(/^#{1,6} (.*)$/, `${B}$1${R}`)
  .replace(/^(\s*)[-*] /, '$1• ')
  .replace(/\*\*([^*]+)\*\*/g, `${B}$1${R}`)
  .replace(/`([^`]+)`/g, `${LILAC}$1${R}`)

const KW = 'const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|import|from|export|default|class|extends|new|async|await|try|catch|finally|throw|def|lambda|self|elif|pass|with|as|in|of|not|and|or|fn|pub|struct|impl|use|mod|match|enum|type|interface|package|func|defer|true|false|null|undefined|None|True|False|nil'
export function hl(s, lang = '') {
  if (/^(diff|patch)$/.test(lang)) return (s[0] === '+' ? GREEN : s[0] === '-' ? RED : s.startsWith('@@') ? LILAC : '') + s + R
  const hash = /^(py|python|sh|bash|zsh|shell|console|yaml|yml|toml|rb|ruby)$/.test(lang) ? '|#.*$' : ''
  const re = new RegExp(`(\\/\\/.*$${hash}|\\/\\*.*?\\*\\/)|("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\`(?:[^\`\\\\]|\\\\.)*\`)|(\\b\\d+(?:\\.\\d+)?\\b)|\\b(${KW})\\b`, 'g')
  return s.replace(re, (m, c, str, n) => (c ? D : str ? GREEN : n ? ORANGE : LILAC) + m + R)
}

const header = (tag, extra = '') => ['', `${WHO[tag].c}${B}${WHO[tag].g} ${tag}${R}${extra}`]

function block(tag, { lang, lines }) {
  const bar = `${WHO[tag].c}│${R} `, w = Math.min(cols(), 110) - 10, nw = String(Math.min(lines.length, MAX_CODE)).length
  const tab = room[tag] ?? 'council'
  const res = last[tab] === tag ? [] : header(tag)
  last[tab] = tag
  res.push(`${bar}${D}╭─ ${lang || 'code'} ${'─'.repeat(Math.max(0, w - lang.length))}${R}`)
  lines.slice(0, MAX_CODE).forEach((l, i) => wrap(l, w).forEach((piece, j) =>
    res.push(`${bar}${D}│ ${(j ? '' : String(i + 1)).padStart(nw)}${R}  ${hl(piece, lang)}`)))
  if (lines.length > MAX_CODE) res.push(`${bar}${D}│ … ${lines.length - MAX_CODE} more lines${R}`)
  res.push(`${bar}${D}╰${'─'.repeat(w + 3)}${R}`)
  write(res, tab)
}

function system(tag, text) {
  const w = cols() - 4
  const chat = tag === 'council' && text.match(new RegExp(`^(${Object.keys(WHO).join('|')}) -> (\\S+): ([\\s\\S]*)$`))
  if (chat) { // a vendor speaking in the council room
    const [, from, to, msg] = chat
    write([...header(from, ` ${D}→ ${to}${R}`), ...wrap(msg, w).map((p) => `${WHO[from].c}│${R} ${md(p)}`)])
  } else if (tag === 'council') write(['', ...wrap(text, w).map((p, i) => `${PURPLE}${B}${i ? ' ' : '◈'}${R} ${PURPLE}${p}${R}`)])
  else if (tag === 'border') {
    const visa = /^#\d+|^visa #/.test(text)
    write(wrap(text, w).map((p, i) => `${visa ? YELLOW : RED}${i ? ' ' : visa ? '⇄' : '⊘'} ${p}${R}`))
  } else write(wrap(text, w).map((p) => `${D}· ${p}${R}`))
  last.council = null
}

export function say(tag, text, err = false) {
  text = strip(String(text))
  if (!WHO[tag]) return system(tag, text)
  const open = fence[tag]
  if (!err && /^\s*```/.test(text)) {
    if (open) { delete fence[tag]; return block(tag, open) }
    fence[tag] = { lang: text.trim().slice(3).trim(), lines: [] }
    return
  }
  if (open && !err) return void open.lines.push(text)
  const tab = room[tag] ?? 'council'
  const res = last[tab] === tag ? [] : header(tag)
  last[tab] = tag
  for (const p of wrap(text, cols() - 4)) res.push(`${WHO[tag].c}│${R} ${err ? D + p + R : md(p)}`)
  write(res, tab)
}

// An agent exited: flush a code block it never closed.
export function endTurn(tag) {
  if (rich && fence[tag]) { block(tag, fence[tag]); delete fence[tag] }
}

export function formatTokens(n) {
  if (!n) return '0'
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n)
}

export function formatUsage(u) {
  if (!u) return ''
  const tok = (u.inputTokens || 0) + (u.outputTokens || 0)
  const parts = []
  if (typeof u.costUsd === 'number') parts.push(`$${u.costUsd < 0.01 ? u.costUsd.toFixed(4) : u.costUsd.toFixed(2)}${u.partialCost ? '+' : ''}`)
  if (tok) parts.push(`${formatTokens(tok)} tok`)
  return parts.join(' · ')
}

function drawStatus() {
  const who = [...busy].map(([v, t0]) => {
    const st = WHO[v] ?? { c: PURPLE, g: '◈' }
    const u = usageTotals.get(v)
    const uStr = u ? ` ${D}(${formatUsage(u)})${R}` : ''
    return `${st.c}${st.g} ${v}${R} ${D}${elapsed(Date.now() - t0)}${R}${uStr}`
  }).join('  ')
  const hint = `${view === 'council' ? 'council' : `${view}'s hall`} · tab view · a/d visa · q stop`
  // One row only: a wrapped status line can't be cleared with \r\x1b[2K.
  status = busy.size
    ? `${PURPLE}${FRAMES[spin++ % FRAMES.length]}${R} ${who}${displayWidth(who) + hint.length + 4 < cols() ? `  ${D}${hint}${R}` : ''}`
    : ''
  out.write('\r\x1b[2K' + status)
}

export function setBusy(v, on) {
  if (!rich) return
  on ? busy.set(v, Date.now()) : busy.delete(v)
  if (busy.size && !timer) timer = setInterval(drawStatus, 80)
  if (!busy.size) { clearInterval(timer); timer = null }
  drawStatus()
}

export function createTerminalSubscriber({ stream = out, isRich = rich } = {}) {
  return (ev) => {
    if (!ev || typeof ev !== 'object') return
    if (ev.type === 'room') { if (isRich) setRoom(ev.vendor, ev.room); return }
    if (ev.type === 'busy') { if (isRich) setBusy(ev.vendor, !!ev.busy); return }
    if (ev.type === 'turn-end') { if (isRich) endTurn(ev.vendor); return }
    if (ev.type === 'usage') {
      if (ev.vendor && ev.totals?.[ev.vendor]) usageTotals.set(ev.vendor, ev.totals[ev.vendor])
      else if (ev.vendor) usageTotals.set(ev.vendor, ev)
      if (isRich && busy.size) drawStatus()
      return
    }
    if (ev.type === 'session-end') { usageTotals.clear(); return }
    if (ev.type === 'line' || ev.type === 'council' || ev.type === 'border' || ev.type === 'visa') {
      const tag = ev.type === 'line' ? (ev.vendor || 'styx') : ev.type === 'council' ? 'council' : 'border'
      const text = String(ev.text ?? '')
      for (const line of text.split('\n')) {
        if (isRich) say(tag, line, !!ev.dim)
        else stream.write(`[${tag.padEnd(7)}] ${line}\n`)
      }
    }
  }
}

export const attachTerminal = (targetBus = bus, opts = {}) => targetBus.subscribe(createTerminalSubscriber(opts))
attachTerminal(bus)
