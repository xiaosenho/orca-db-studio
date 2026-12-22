// Shared fixture for tests: a real temporary SQLite database on disk.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type TempSqlite = { path: string; cleanup: () => void }

export function createTempSqlite(readOnly = false): TempSqlite {
  const dir = mkdtempSync(join(tmpdir(), 'db-studio-test-'))
  const path = join(dir, 'test.db')
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      active INTEGER DEFAULT 1
    );
    CREATE VIEW active_users AS SELECT id, name FROM users WHERE active = 1;
    INSERT INTO users (id, name, email, active) VALUES
      (1, 'Ada', 'ada@example.com', 1),
      (2, 'Grace', 'grace@example.com', 1),
      (3, 'Alan', NULL, 0);
  `)
  db.close()
  if (readOnly) {
    // SQLite read-only files must be readable by the OS; default mode is fine here.
  }
  return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

export const fixtureConnection = (path: string, readOnly = false) => ({
  id: 'fixture',
  engine: 'sqlite' as const,
  name: 'Test SQLite',
  color: 'accent',
  sqlitePath: path,
  readOnly
})
