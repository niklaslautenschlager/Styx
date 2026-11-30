// How each native CLI is launched and wired to the border guard + MCP bus.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { shq } from './util.js'

const SRC = path.dirname(fileURLToPath(import.meta.url))
const node = (script, args) => [process.execPath, '--no-warnings', path.join(SRC, script), ...args]

export function wiring(v, { council, session, worktree }) {
  const guard = node('guard.js', ['--vendor', v, '--worktree', worktree, '--council', council, '--session', session])
  const mcp = node('mcp.js', ['--vendor', v, '--council', council, '--session', session])
  return { guard, guardCmd: guard.map(shq).join(' '), mcp }
}

const writeJson = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2)) }

// agy reads hooks/MCP from a workspace plugin; claude and codex get them as flags in command().
export function install(v, ctx) {
  const { guardCmd, mcp } = wiring(v, ctx)
  if (v === 'agy') {
    const dir = path.join(ctx.worktree, '.agents/plugins/styx')
    writeJson(path.join(dir, 'plugin.json'), { name: 'styx' })
    writeJson(path.join(dir, 'hooks.json'), { 'styx-border-guard': { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: guardCmd, timeout: 30 }] }] } })
    writeJson(path.join(dir, 'mcp_config.json'), { mcpServers: { styx: { command: mcp[0], args: mcp.slice(1) } } })
  }
}

// role: propose | decide | review run read-only; exec edits inside the vendor's worktree.
export function command(v, role, prompt, ctx) {
  const { guard, guardCmd, mcp } = wiring(v, ctx)
  if (process.env.STYX_FAKE) {
    return { cmd: process.execPath, args: ['--no-warnings', path.join(SRC, 'fake-agent.js'), v, role, prompt], env: { STYX_GUARD: JSON.stringify(guard), STYX_MCP: JSON.stringify(mcp) } }
  }
  const exec = role === 'exec'
  if (v === 'claude') {
    return {
      cmd: 'claude',
      args: exec
        ? ['-p', prompt, '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash,mcp__styx',
            '--settings', JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: guardCmd }] }] } }),
            '--mcp-config', JSON.stringify({ mcpServers: { styx: { command: mcp[0], args: mcp.slice(1) } } })]
        : ['-p', prompt, '--permission-mode', 'plan'],
    }
  }
  if (v === 'codex') {
    return {
      cmd: 'codex',
      outFile: ctx.outFile, // codex streams progress on stdout too; -o holds just the final message
      args: ['exec', '--skip-git-repo-check', '-o', ctx.outFile,
        ...(exec
          // Inline -c values are TOML; JSON strings and string arrays are valid TOML.
          ? ['-s', 'workspace-write', '--dangerously-bypass-hook-trust',
              '-c', `hooks.PreToolUse=[{hooks=[{type="command",command=${JSON.stringify(guardCmd)},timeout=30}]}]`,
              '-c', `mcp_servers.styx.command=${JSON.stringify(mcp[0])}`, '-c', `mcp_servers.styx.args=${JSON.stringify(mcp.slice(1))}`,
              '-c', 'mcp_servers.styx.default_tools_approval_mode="approve"']
          : ['-s', 'read-only']),
        prompt],
    }
  }
  if (v === 'agy') return { cmd: 'agy', args: ['-p', prompt, ...(exec ? ['--dangerously-skip-permissions'] : ['--mode', 'plan'])] }
  throw new Error(`unknown vendor ${v}`)
}
