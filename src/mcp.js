// The council bus: a stdio MCP server, one process per vendor, all sharing .council/state.db.
import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { openDb, event } from './db.js'
import { loadSectors, loadGrants, ownerOf } from './sectors.js'
import { VENDORS } from './util.js'

const str = { type: 'string' }
export const TOOLS = [
  {
    name: 'request_visa',
    description: 'Request access to paths in another vendor\'s sector. mode "ask_owner" (default, preferred: no merge conflicts) ' +
      'sends the owner a change request to apply in their own sector. mode "write_lock" asks the council for a write permit that ' +
      'lasts until your turn ends, and waits up to 2.5 minutes for the decision; call it again with the same paths to keep waiting.',
    inputSchema: {
      type: 'object', required: ['paths', 'purpose'],
      properties: { paths: { type: 'array', items: str }, purpose: str, mode: { type: 'string', enum: ['ask_owner', 'write_lock'] } },
    },
  },
  { name: 'send_message', description: `Message another vendor (${VENDORS.join(', ')}) or "all".`, inputSchema: { type: 'object', required: ['to', 'text'], properties: { to: str, text: str } } },
  { name: 'read_messages', description: 'Read your unread council messages and visa requests.', inputSchema: { type: 'object', properties: {} } },
  { name: 'sector_map', description: 'Show who owns which paths, plus active write grants.', inputSchema: { type: 'object', properties: {} } },
]

function tools({ vendor, council, session }) {
  const db = openDb(council)
  const send = (to, text) => db.prepare('INSERT INTO messages(session, sender, recipient, text) VALUES (?, ?, ?, ?)').run(session, vendor, to, text)
  return {
    async request_visa({ paths, purpose, mode = 'ask_owner' }) {
      // Trust boundary: paths come from a model.
      if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== 'string' || !p || path.isAbsolute(p) || p.split('/').includes('..'))) {
        throw new Error('paths must be a non-empty list of repo-relative paths without ".."')
      }
      if (!['ask_owner', 'write_lock'].includes(mode)) throw new Error('mode must be ask_owner or write_lock')
      if (mode === 'write_lock' && vendor === 'opencode') return 'write_lock is not available to opencode: its path rules are fixed for the turn. Use mode "ask_owner".'
      const sectors = loadSectors(council)
      const owners = [...new Set(paths.map((p) => ownerOf(p, sectors)))].filter((o) => o && o !== vendor)
      if (!owners.length) return 'Those paths are not in another vendor\'s sector; no visa needed.'
      const key = JSON.stringify(paths)
      // Asking again for the same paths keeps waiting on the same write_lock visa instead of filing a new one.
      let id = mode === 'write_lock' && db.prepare("SELECT id FROM visas WHERE session = ? AND vendor = ? AND mode = 'write_lock' AND status = 'pending' AND paths = ?").get(session, vendor, key)?.id
      if (!id) {
        id = db.prepare('INSERT INTO visas(session, vendor, paths, purpose, mode, status) VALUES (?, ?, ?, ?, ?, ?)')
          .run(session, vendor, key, purpose, mode, mode === 'ask_owner' ? 'routed' : 'pending').lastInsertRowid
        event(db, session, 'visa', `#${id} ${vendor} -> ${owners.join(',')} [${mode}] ${paths.join(', ')}: ${purpose}`)
      }
      if (mode === 'ask_owner') {
        for (const o of owners) send(o, `[visa #${id}] ${vendor} asks you to change ${paths.join(', ')}: ${purpose}`)
        return `Request #${id} sent to ${owners.join(', ')}; they will apply it in their sector. Carry on with your own work.`
      }
      // agy cuts MCP calls off after 3 minutes and codex after 5, so never block longer than 150 s per call.
      for (let i = 0; i < 150; i++) {
        const { status } = db.prepare('SELECT status FROM visas WHERE id = ?').get(id)
        if (status !== 'pending') return status === 'approved' ? `Visa #${id} approved: you may now edit ${paths.join(', ')} until your turn ends.` : `Visa #${id} denied. Use mode "ask_owner" instead.`
        await sleep(1000)
      }
      return `Visa #${id} is still pending. Call request_visa again with the same paths to keep waiting, or use mode "ask_owner" if it is blocking.`
    },
    send_message({ to, text }) {
      const known = Object.keys(loadSectors(council))
      if (to !== 'all' && !known.includes(to)) throw new Error(`unknown recipient ${to}; use one of ${known.join(', ')} or all`)
      for (const r of to === 'all' ? known.filter((k) => k !== vendor) : [to]) send(r, text)
      event(db, session, 'council', `${vendor} -> ${to}: ${text}`)
      return 'sent'
    },
    read_messages() {
      const rows = db.prepare('SELECT id, sender, text FROM messages WHERE session = ? AND recipient = ? AND read = 0').all(session, vendor)
      db.prepare('UPDATE messages SET read = 1 WHERE session = ? AND recipient = ?').run(session, vendor)
      return rows.length ? rows.map((r) => `from ${r.sender}: ${r.text}`).join('\n') : 'No unread messages.'
    },
    sector_map() {
      return JSON.stringify({ you: vendor, sectors: loadSectors(council), grants: loadGrants(council) }, null, 2)
    },
  }
}

function serve(ctx) {
  const handlers = tools(ctx)
  const reply = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n')
  readline.createInterface({ input: process.stdin }).on('line', async (line) => {
    let msg
    try { msg = JSON.parse(line) } catch { return }
    const { id, method, params } = msg
    if (id === undefined) return // notifications
    if (method === 'initialize') {
      return reply(id, { result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'styx', version: '0.1.0' } } })
    }
    if (method === 'ping') return reply(id, { result: {} })
    if (method === 'tools/list') return reply(id, { result: { tools: TOOLS } })
    if (method === 'tools/call') {
      const fn = handlers[params?.name]
      if (!fn) return reply(id, { error: { code: -32602, message: `unknown tool ${params?.name}` } })
      try {
        reply(id, { result: { content: [{ type: 'text', text: await fn(params.arguments ?? {}) }] } })
      } catch (e) {
        reply(id, { result: { content: [{ type: 'text', text: e.message }], isError: true } })
      }
      return
    }
    reply(id, { error: { code: -32601, message: `method not found: ${method}` } })
  })
}

// Minimal client: used by `styx doctor` and the offline demo agents.
export function mcpCall(argv, method, params) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] })
    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.id !== 2) return
      child.kill()
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    })
    child.on('error', reject)
    const send = (m) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'styx', version: '0.1.0' } } })
    send({ method: 'notifications/initialized' })
    send({ id: 2, method, params })
  })
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { vendor: str, council: str, session: str } })
  serve(values)
}
