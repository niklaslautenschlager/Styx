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
      ts TEXT DEFAULT CURRENT_TIMESTAMP);`)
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
