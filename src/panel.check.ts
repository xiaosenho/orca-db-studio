import { defineCheck } from 'orca/testing'
import { STORAGE_ACTIVE, STORAGE_CONNECTIONS } from './connections'
import type { ConnectionMeta, QueryResult } from './protocol'

const demo: ConnectionMeta = {
  id: 'demo-sqlite',
  engine: 'sqlite',
  name: 'Demo SQLite',
  group: 'Local',
  color: 'accent',
  sqlitePath: '/tmp/demo.db',
  readOnly: false
}

const tableResult: QueryResult = {
  kind: 'rows',
  columns: ['id', 'name', 'email', 'role'],
  rows: [
    [1, 'Ada Lovelace', 'ada@example.com', 'admin'],
    [2, 'Grace Hopper', 'grace@example.com', 'engineer'],
    [3, 'Alan Turing', 'alan@example.com', 'engineer']
  ],
  rowCount: 3,
  durationMs: 2,
  limit: 50,
  offset: 0
}

const schema = {
  ok: true as const,
  schemas: ['main'],
  activeSchema: 'main',
  tables: [
    {
      schema: 'main',
      name: 'users',
      kind: 'table' as const,
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, key: 'PK' },
        { name: 'name', type: 'TEXT', nullable: false, key: '' },
        { name: 'email', type: 'TEXT', nullable: true, key: '' },
        { name: 'role', type: 'TEXT', nullable: true, key: '' }
      ]
    },
    {
      schema: 'main',
      name: 'active_users',
      kind: 'view' as const,
      columns: [{ name: 'name', type: 'TEXT', nullable: true, key: '' }]
    }
  ]
}

export default defineCheck({
  empty: {},
  connected: {
    storage: { [STORAGE_CONNECTIONS]: [demo], [STORAGE_ACTIVE]: demo.id },
    requests: {
      'db.schema': schema,
      'db.table': { ok: true, result: tableResult },
      'db.history': {
        entries: [
          { id: 'q1', connectionId: demo.id, connectionName: demo.name, sql: 'SELECT * FROM users;', at: 1730000000000, ok: true, durationMs: 2 }
        ]
      }
    }
  },
  sql_result: {
    storage: { [STORAGE_CONNECTIONS]: [demo], [STORAGE_ACTIVE]: demo.id },
    persisted: { plugin: { 'db.tab': 'sql', 'db.sql': 'SELECT * FROM users;' } },
    requests: {
      'db.schema': schema,
      'db.table': { ok: true, result: tableResult },
      'db.query': { ok: true, result: { ...tableResult, limit: 200 } },
      'db.history': { entries: [] }
    }
  },
  query_error: {
    storage: { [STORAGE_CONNECTIONS]: [{ ...demo, readOnly: true }], [STORAGE_ACTIVE]: demo.id },
    persisted: { plugin: { 'db.tab': 'sql', 'db.sql': 'DELETE FROM users;' } },
    requests: {
      'db.schema': { ...schema, tables: [] },
      'db.query': { ok: false, error: 'Read-only connections reject DELETE statements.', durationMs: 0 },
      'db.history': { entries: [] }
    }
  }
})
