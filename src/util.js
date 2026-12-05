import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { bus } from './events.js'

export const VENDORS = ['agy', 'claude', 'codex', 'opencode']
export const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
export const effortOf = (v) => process.env[`STYX_EFFORT_${v.toUpperCase()}`] || ''
// "--effort high" sets every vendor, "--effort claude=max,codex=low" single ones; OpenCode takes its model's variant names.
export function setEffort(spec) {
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const [v, level] = part.includes('=') ? part.split('=').map((s) => s.trim()) : [null, part]
    if (v && !VENDORS.includes(v)) throw new Error(`--effort: unknown vendor ${v}`)
    for (const x of v ? [v] : VENDORS) {
      if (x !== 'opencode' && !LEVELS.includes(level)) { if (v) throw new Error(`--effort: ${x} takes ${LEVELS.join('|')}`); continue }
      process.env[`STYX_EFFORT_${x.toUpperCase()}`] = level
    }
  }
}
export function installed(v) {
  const envPath = process.env.PATH ?? process.env.Path ?? ''
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  return dirs.some((d) => exts.some((ext) => fs.existsSync(path.join(d, v + ext))))
}

export const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export function tryGit(args, cwd) {
  try { return { ok: true, out: git(args, cwd) } } catch (e) { return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` } }
}

// Commits made by Styx itself, not the user.
export const ID = ['-c', 'user.name=Styx', '-c', 'user.email=styx@localhost']

// err: a vendor's stderr (progress noise), shown dimmed in the council room.
export function log(tag, msg, err = false, emit = null) {
  const send = emit ?? (bus.size ? (ev) => bus.emit(ev) : null)
  for (const line of String(msg).split('\n')) {
    if (send) send({ type: 'line', session: null, seq: 0, ts: Date.now(), vendor: tag, room: 'council', text: line, dim: !!err })
    else process.stdout.write(`[${tag.padEnd(7)}] ${line}\n`)
  }
}

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

// Agents wrap JSON in prose; take the last ```json block, else the outermost braces. Fences must sit on their own
// line: a plan's markdown may hold ``` inside a JSON string, never at a line start.
export function parseJson(text) {
  const block = [...text.matchAll(/^```(?:json)?[ \t]*\n([\s\S]*?)\n```/gm)].at(-1)?.[1]
  for (const raw of [block, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    try { if (raw) return JSON.parse(raw) } catch {}
  }
  return null
}
