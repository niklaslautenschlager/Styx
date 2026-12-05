import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export function openDb(council) {
  const db = new DatabaseSync(path.join(council, 'state.db'))
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, goal TEXT, leader TEXT, base TEXT, status TEXT,
      created TEXT DEFAULT CURRENT_TIMESTAMP, plan TEXT, sectors TEXT, tasks TEXT);
    CREATE TABLE IF NOT EXISTS rounds(session TEXT, n INTEGER, result TEXT);
    CREATE TABLE IF NOT EXISTS visas(id INTEGER PRIMARY KEY, session TEXT, vendor TEXT, paths TEXT, purpose TEXT,
      mode TEXT, status TEXT DEFAULT 'pending', created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, session TEXT, sender TEXT, recipient TEXT, text TEXT,
      read INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, session TEXT, kind TEXT, text TEXT,
      ts TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, session TEXT NOT NULL, round INTEGER NOT NULL,
      vendor TEXT NOT NULL, role TEXT NOT NULL, model TEXT, input_tokens INTEGER DEFAULT 0,
      output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0,
      reasoning_tokens INTEGER DEFAULT 0, cost_usd REAL, duration_ms INTEGER DEFAULT 0,
      ts TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE INDEX IF NOT EXISTS idx_usage_session ON usage(session);`)
  const cols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name))
  for (const col of ['plan', 'sectors', 'tasks']) {
    if (!cols.has(col)) {
      try { db.exec(`ALTER TABLE sessions ADD COLUMN ${col} TEXT`) } catch (e) {
        if (!/duplicate column/i.test(e.message)) throw e
      }
    }
  }
  return db
}

export const event = (db, session, kind, text) =>
  db.prepare('INSERT INTO events(session, kind, text) VALUES (?, ?, ?)').run(session, kind, text)

export function recordUsage(db, { session, round = 0, vendor, role, model = null, inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, reasoningTokens = 0, costUsd = null, durationMs = 0 }) {
  db.prepare(`INSERT INTO usage(session, round, vendor, role, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(session, round, vendor, role, model, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, costUsd, durationMs)
}

export function sessionUsage(db, session) {
  const rows = db.prepare('SELECT vendor, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, cost_usd, duration_ms FROM usage WHERE session = ?').all(session)
  const byVendor = {}
  const total = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null, partialCost: false, durationMs: 0, turns: 0 }
  for (const r of rows) {
    const v = byVendor[r.vendor] ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: null, partialCost: false, durationMs: 0, turns: 0, model: null }
    v.inputTokens += r.input_tokens || 0
    v.outputTokens += r.output_tokens || 0
    v.cacheReadTokens += r.cache_read_tokens || 0
    v.cacheWriteTokens += r.cache_write_tokens || 0
    v.reasoningTokens += r.reasoning_tokens || 0
    v.durationMs += r.duration_ms || 0
    v.turns++
    if (r.model) v.model = r.model
    if (typeof r.cost_usd === 'number') v.costUsd = (v.costUsd ?? 0) + r.cost_usd
    else v.partialCost = true

    total.inputTokens += r.input_tokens || 0
    total.outputTokens += r.output_tokens || 0
    total.cacheReadTokens += r.cache_read_tokens || 0
    total.cacheWriteTokens += r.cache_write_tokens || 0
    total.reasoningTokens += r.reasoning_tokens || 0
    total.durationMs += r.duration_ms || 0
    total.turns++
    if (typeof r.cost_usd === 'number') total.costUsd = (total.costUsd ?? 0) + r.cost_usd
    else total.partialCost = true
  }
  return { byVendor, total }
}

export function defaultAskDbPath() {
  if (process.env.STYX_ASK_DB) return process.env.STYX_ASK_DB
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(base, 'styx', 'ask.db')
}

export function openAskDb(dbPath = defaultAskDbPath()) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec(`
    PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS ask_threads(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      vendors TEXT NOT NULL,
      leader TEXT NOT NULL,
      created TEXT DEFAULT CURRENT_TIMESTAMP,
      updated TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS ask_turns(
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      question TEXT NOT NULL,
      vendors TEXT NOT NULL,
      leader TEXT NOT NULL,
      quick INTEGER DEFAULT 0,
      skip_critique INTEGER DEFAULT 0,
      status TEXT NOT NULL,
      answers TEXT,
      critiques TEXT,
      synthesis TEXT,
      sources TEXT,
      usage TEXT,
      error TEXT,
      created TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ask_turns_thread ON ask_turns(thread_id, seq);`)
  const askCols = new Set(db.prepare('PRAGMA table_info(ask_turns)').all().map((c) => c.name))
  if (!askCols.has('error')) {
    try { db.exec('ALTER TABLE ask_turns ADD COLUMN error TEXT') } catch (e) {
      if (!/duplicate column/i.test(e.message)) throw e
    }
  }
  return db
}
