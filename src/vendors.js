// How each native CLI is launched, wired to the border guard + MCP bus, and how its JSONL stream is read.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, shq, effortOf } from './util.js'
import { loadSectors, norm } from './sectors.js'
import { PROTECTED } from './guard.js'
import { wrapSandbox } from './sandbox.js'

const SRC = path.dirname(fileURLToPath(import.meta.url))
const node = (script, args) => [process.execPath, '--no-warnings', path.join(SRC, script), ...args]
export const PLUGIN = '.agents/plugins/styx'

export function wiring(v, { council, session, worktree, readonly }) {
  const guard = node('guard.js', ['--vendor', v, '--worktree', worktree, '--council', council, '--session', session, ...(readonly ? ['--readonly'] : [])])
  const mcp = node('mcp.js', ['--vendor', v, '--council', council, '--session', session])
  return { guard, guardCmd: guard.map(shq).join(' '), mcp }
}

const writeJson = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)) }

// agy reads hooks/MCP only from a workspace plugin; it is rewritten before every run so the guard knows the role.
function install(worktree, guardCmd, mcp) {
  if (git(['ls-files', PLUGIN], worktree)) throw new Error(`this repo tracks ${PLUGIN}; Styx needs that path for agy's wiring`)
  const dir = path.join(worktree, PLUGIN)
  writeJson(path.join(dir, 'plugin.json'), { name: 'styx' })
  writeJson(path.join(dir, 'hooks.json'), { 'styx-border-guard': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: guardCmd, timeout: 30 }] }] } })
  writeJson(path.join(dir, 'mcp_config.json'), { mcpServers: { styx: { command: mcp[0], args: mcp.slice(1) } } })
}

// Claude's own Bash sandbox: writes only inside the worktree, network only to package registries, no unsandboxed retry.
const SANDBOX = {
  enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
  network: { allowedDomains: ['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'crates.io', 'static.crates.io', 'index.crates.io', 'proxy.golang.org', 'sum.golang.org', 'github.com', 'codeload.github.com', 'objects.githubusercontent.com'] },
}

// OpenCode 2.x has no pre-tool hook, so the sector map becomes its path rules. Last match wins: longer prefixes go
// last, like ownerOf. shortcut: OpenCode wildcards know only * and ?; brace/bracket sector globs fall to the post-turn check.
export function openCodeRules(v, { council, readonly }) {
  const edit = { '*': readonly ? 'deny' : 'allow' }
  if (!readonly) {
    const entries = Object.entries(loadSectors(council)).flatMap(([o, ps]) => (ps ?? []).map((p) => [norm(p), o]))
    for (const [p, o] of entries.sort((a, b) => a[0].length - b[0].length)) edit[p] = edit[`${p}/**`] = o === v ? 'allow' : 'deny'
    for (const p of PROTECTED) edit[p] = edit[`${p}/**`] = 'deny'
  }
  return { edit, external_directory: 'deny' }
}

// role: ping | plan | consult | review are read-only; exec edits inside the vendor's worktree. ping runs in a temp dir.
export function command(v, role, prompt, ctx) {
  const readonly = role !== 'exec'
  const { guard, guardCmd, mcp } = wiring(v, { ...ctx, readonly })
  const effort = effortOf(v)
  if (process.env.STYX_FAKE) {
    return { cmd: process.execPath, args: ['--no-warnings', path.join(SRC, 'fake-agent.js'), v, role, prompt], env: { STYX_GUARD: JSON.stringify(guard), STYX_MCP: JSON.stringify(mcp) } }
  }
  if (v === 'claude') {
    return {
      cmd: 'claude',
      args: ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...(effort ? ['--effort', effort] : []), ...(readonly
        ? ['--permission-mode', 'plan']
        : ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,mcp__styx',
            '--settings', JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: guardCmd }] }] }, sandbox: SANDBOX }),
            '--mcp-config', JSON.stringify({ mcpServers: { styx: { command: mcp[0], args: mcp.slice(1) } } })])],
    }
  }
  if (v === 'codex') {
    return {
      cmd: 'codex',
      args: ['exec', '--json', '--skip-git-repo-check', ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
        ...(readonly
          ? ['-s', 'read-only']
          // Inline -c values are TOML; JSON strings and string arrays are valid TOML.
          : ['-s', 'workspace-write', '--dangerously-bypass-hook-trust',
              '-c', `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(guardCmd)},timeout=30}]}]`,
              '-c', `mcp_servers.styx.command=${JSON.stringify(mcp[0])}`, '-c', `mcp_servers.styx.args=${JSON.stringify(mcp.slice(1))}`,
              '-c', 'mcp_servers.styx.default_tools_approval_mode="approve"']),
        prompt],
    }
  }
  if (v === 'agy') {
    if (role !== 'ping') install(ctx.worktree, guardCmd, mcp)
    // Not --mode plan: it answers with a pointer to a plan artifact instead of the reply. Not --sandbox: headless agy
    // ends the turn with no answer on the first permission it can't ask for. Wrap with an OS sandbox (bwrap / sandbox-exec)
    // when available so shell writes cannot escape the worktree; read-only roles also rely on the --readonly guard.
    return wrapSandbox(v, {
      cmd: 'agy',
      args: ['-p', prompt, '--output-format', 'stream-json', '--dangerously-skip-permissions', ...(effort ? ['--effort', effort] : [])],
    }, { ...ctx, readonly, role })
  }
  if (v === 'opencode') {
    const config = { permission: openCodeRules(v, { ...ctx, readonly }), ...(readonly ? {} : { mcp: { styx: { type: 'local', command: mcp } } }) }
    // The level is a variant of the chosen model (model#variant), so it needs an explicit model.
    const model = process.env.STYX_OPENCODE_MODEL && process.env.STYX_OPENCODE_MODEL + (effort ? `#${effort}` : '')
    // --standalone: a private server that reads this config, not the shared background service. --auto approves
    // everything the rules don't deny. Wrap with an OS sandbox so shell writes cannot escape the worktree/sector.
    return wrapSandbox(v, {
      cmd: 'opencode',
      args: ['run', '--standalone', '--auto', '--archived', '--format', 'json', ...(model ? ['-m', model] : []), prompt],
      env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
    }, { ...ctx, readonly, role })
  }
  throw new Error(`unknown vendor ${v}`)
}

const one = (s, n = 140) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const ARG = ['command', 'CommandLine', 'file_path', 'Path', 'path', 'TargetFile', 'pattern', 'Pattern', 'Query', 'query', 'url', 'ToolName', 'code', 'description']
const tool = (name, input) => one(`${name} ${ARG.map((k) => input?.[k]).find((x) => typeof x === 'string') ?? ''}`)

// One JSONL event -> { lines: [[text, dim]], final }. Prose is shown normally, tool calls as one dim line each.
// Everything else (banners, echoed prompts, usage, hook events) is dropped.
export function reader(v) {
  let said = ''
  return (e) => {
    if (v === 'claude') {
      if (e.type === 'assistant') return { lines: (e.message?.content ?? []).flatMap((c) => c.type === 'text' ? [[c.text]] : c.type === 'tool_use' ? [[tool(c.name, c.input), true]] : []) }
      if (e.type === 'result') return { final: e.result ?? '', lines: e.is_error ? [[`error: ${one(e.result || e.subtype, 400)}`, true]] : [] }
    }
    if (v === 'codex') {
      const it = e.item ?? {}
      if (e.type === 'item.completed' && it.type === 'agent_message') return { lines: [[it.text]], final: it.text }
      if (e.type === 'item.started' && it.type === 'command_execution') return { lines: [[`$ ${one(it.command.replace(/^\S+ -lc (['"])([\s\S]*)\1$/, '$2'))}`, true]] }
      if (e.type === 'item.completed' && it.type === 'file_change') return { lines: (it.changes ?? []).map((c) => [`${c.kind} ${c.path}`, true]) }
      if (e.type === 'item.started' && it.type === 'mcp_tool_call') return { lines: [[tool(`${it.server}.${it.tool}`, it.arguments), true]] }
      if (it.type === 'error' && !/hook-trust/.test(it.message)) return { lines: [[one(it.message, 400), true]] }
      if (e.type === 'turn.failed' || e.type === 'error') return { lines: [[`error: ${one(e.error?.message ?? e.message, 400)}`, true]] }
    }
    if (v === 'agy') {
      const s = e.step_update
      if (s?.step_type === 'agent_response') {
        said += s.text_delta ?? ''
        if (s.state === 'ACTIVE') return {}
        const t = said.trim()
        said = ''
        return { lines: t ? [[t]] : [] }
      }
      if (s?.step_type === 'tool' && s.state === 'ACTIVE') return { lines: [[tool(s.tool_name, s.tool_info?.parameters), true]] }
      if (s?.step_type === 'tool' && s.state === 'ERROR') return { lines: [[`${s.tool_name}: ${one(s.tool_info?.error?.message, 400)}`, true]] }
      if (e.event === 'result') return { final: e.result?.response ?? '', lines: e.result?.status === 'SUCCESS' ? [] : [[`agy: ${e.result?.status}`, true]] }
    }
    if (v === 'opencode') {
      const p = e.part ?? {}, st = p.state ?? {}
      if (e.type === 'text') return { lines: [[p.text]], final: p.text }
      if (e.type === 'tool_use') return { lines: [[tool(p.tool, st.input), true], ...(st.status === 'error' ? [[`${p.tool}: ${one(st.error, 400)}`, true]] : [])] }
      if (e.type === 'error') return { lines: [[`error: ${one(e.error?.message ?? e.error?.type, 400)}`, true]] }
    }
    return {}
  }
}
