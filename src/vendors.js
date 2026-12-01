// How each native CLI is launched, wired to the border guard + MCP bus, and how its JSONL stream is read.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { git, shq } from './util.js'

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

// role: plan | consult | review are read-only; exec edits inside the vendor's worktree.
export function command(v, role, prompt, ctx) {
  const readonly = role !== 'exec'
  const { guard, guardCmd, mcp } = wiring(v, { ...ctx, readonly })
  if (process.env.STYX_FAKE) {
    return { cmd: process.execPath, args: ['--no-warnings', path.join(SRC, 'fake-agent.js'), v, role, prompt], env: { STYX_GUARD: JSON.stringify(guard), STYX_MCP: JSON.stringify(mcp) } }
  }
  if (v === 'claude') {
    return {
      cmd: 'claude',
      args: ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...(readonly
        ? ['--permission-mode', 'plan']
        : ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,mcp__styx',
            '--settings', JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: guardCmd }] }] }, sandbox: SANDBOX }),
            '--mcp-config', JSON.stringify({ mcpServers: { styx: { command: mcp[0], args: mcp.slice(1) } } })])],
    }
  }
  if (v === 'codex') {
    return {
      cmd: 'codex',
      args: ['exec', '--json', '--skip-git-repo-check',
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
    install(ctx.worktree, guardCmd, mcp)
    // Not --mode plan: it answers with a pointer to a plan artifact instead of the reply. Not --sandbox: headless agy
    // ends the turn with no answer on the first permission it can't ask for. Read-only roles rely on the --readonly guard.
    return { cmd: 'agy', args: ['-p', prompt, '--output-format', 'stream-json', '--dangerously-skip-permissions'] }
  }
  throw new Error(`unknown vendor ${v}`)
}

const one = (s, n = 140) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s }
const ARG = ['command', 'CommandLine', 'file_path', 'Path', 'path', 'TargetFile', 'pattern', 'Pattern', 'Query', 'query', 'url', 'ToolName', 'description']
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
    return {}
  }
}
