import { execFileSync } from 'node:child_process'
import { rich, say } from './render.js'

export const VENDORS = ['agy', 'claude', 'codex']

export const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

export function tryGit(args, cwd) {
  try { return { ok: true, out: git(args, cwd) } } catch (e) { return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? ''}` } }
}

// Commits made by Styx itself, not the user.
export const ID = ['-c', 'user.name=Styx', '-c', 'user.email=styx@localhost']

// err: a vendor's stderr (progress noise), shown dimmed in the council room.
export function log(tag, msg, err = false) {
  for (const line of String(msg).split('\n')) rich ? say(tag, line, err) : process.stdout.write(`[${tag.padEnd(7)}] ${line}\n`)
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
