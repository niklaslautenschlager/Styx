// border-guard: PreToolUse hook shared by agy (JSON decision on stdout) and claude/codex (exit 2 + stderr).
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { loadSectors, loadGrants, allowed, ownerOf } from './sectors.js'
import { openDb, event } from './db.js'

const WRITE = /write|edit|patch|replace|create|delete|remove|move|rename|notebook|sed/i
const SHELL = /^(bash|run_command|shell|exec_command|local_shell)$/i
export const PROTECTED = ['.agents/plugins/styx', '.styx-review.md']

export function extractPaths(input) {
  const out = []
  const walk = (v, key = '') => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) out.push((m[1] ?? m[2]).trim())
      if (/(path|file)s?$/i.test(key) && v && !v.includes('\n')) out.push(v.replace(/^file:\/\//, ''))
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, key))
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, k)
  }
  walk(input)
  return [...new Set(out)]
}

// shortcut: catches the common shell writes (redirects, tee, sed -i, rm/touch/mkdir/truncate, cp/mv targets) as
// written, ignoring cd and variables; whatever slips through is reverted by the post-turn sector check in run.js.
export function shellTargets(cmd) {
  const s = String(cmd).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""') // quoted text is data, not a target
  const out = [...s.matchAll(/(?<![<>])(?:\d|&)?>>?\|?\s*([^\s;&|<>()]+)/g)].map((m) => m[1])
  for (const seg of s.split(/&&|\|\||[;|\n]/)) {
    const [cmd0, ...args] = seg.trim().split(/\s+/)
    const files = args.filter((a) => !a.startsWith('-') && !/[<>]/.test(a))
    if (/^(tee|rm|rmdir|touch|mkdir|truncate)$/.test(cmd0)) out.push(...files)
    else if (/^(cp|mv|ln|install)$/.test(cmd0) && files.length > 1) out.push(files.at(-1))
    else if (cmd0 === 'sed' && args.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a))) out.push(files.at(-1))
  }
  return [...new Set(out.filter((p) => p && p !== '""' && !p.startsWith('&')))]
}

const outside = (rel) => rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)

export function verdict({ vendor, worktree, council, cwd, files, readonly }) {
  const sectors = loadSectors(council), grants = loadGrants(council), repo = path.dirname(council)
  for (const f of files) {
    const abs = path.resolve(cwd, f), rel = path.relative(worktree, abs)
    if (outside(rel)) {
      if (!outside(path.relative(repo, abs))) return `${abs} is outside your worktree (${worktree}). Edit only inside your own worktree.`
      continue // outside the repo entirely (e.g. /tmp) is not Styx's business
    }
    if (readonly) return `${rel}: this is a read-only phase (planning or review). Do not edit files; reply with text only.`
    if (PROTECTED.some((p) => rel === p || rel.startsWith(p + '/'))) return `${rel} is Styx wiring and must not be edited.`
    if (!allowed(vendor, rel, sectors, grants)) {
      return `${rel} is in ${ownerOf(rel, sectors)}'s sector. Use the styx MCP tool request_visa ` +
        `(mode "ask_owner" asks the owner to make the change; "write_lock" asks for a temporary permit).`
    }
  }
  return null
}

function main() {
  const { values: a } = parseArgs({ options: { vendor: { type: 'string' }, worktree: { type: 'string' }, council: { type: 'string' }, session: { type: 'string' }, readonly: { type: 'boolean' } } })
  let reason = null
  try {
    const p = JSON.parse(fs.readFileSync(0, 'utf8') || '{}')
    const name = p.tool_name ?? p.toolCall?.name ?? '', input = p.tool_input ?? p.toolCall?.args ?? {}
    const files = SHELL.test(name) ? shellTargets(input.command ?? input.CommandLine ?? '')
      : WRITE.test(name) && !/styx/i.test(name) ? extractPaths(input) : []
    if (files.length) reason = verdict({ ...a, cwd: p.cwd || a.worktree, files })
  } catch (e) {
    reason = `border-guard failed closed: ${e.message}` // never let a broken guard wave edits through
  }
  if (reason) try { event(openDb(a.council), a.session, 'border', `${a.vendor} BLOCKED: ${reason}`) } catch {}
  if (a.vendor === 'agy') process.stdout.write(JSON.stringify(reason ? { decision: 'deny', reason } : { decision: 'allow' }))
  else if (reason) { process.stderr.write(reason); process.exitCode = 2 }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main()
