// Shared contract for the DB Studio panel <-> worker bridge.
export type Engine = 'mysql' | 'postgres' | 'sqlite'

/** Stored connection metadata. Passwords are NEVER part of this type. */
export type ConnectionMeta = {
  id: string
  engine: Engine
  name: string
  group?: string
  color?: string
  host?: string
  port?: number
  database?: string
  username?: string
  sqlitePath?: string
  readOnly: boolean
}

export type ConnectionInput = Omit<ConnectionMeta, 'id'>

export type ColumnInfo = {
  name: string
  type: string
  nullable: boolean
  key: string
}

export type TableInfo = {
  schema: string
  name: string
  kind: 'table' | 'view'
  columns: ColumnInfo[]
}

export type Cell = string | number | boolean | null
export type QueryResult = {
  kind: 'rows' | 'write' | 'ok'
  columns: string[]
  rows: Cell[][]
  rowCount: number
  rowsAffected?: number
  durationMs: number
  limit?: number
  offset?: number
  truncated?: boolean
  notice?: string
}

export type QueryResponse = { ok: true; result: QueryResult } | { ok: false; error: string; durationMs: number }

export type QueryHistoryEntry = {
  id: string
  connectionId: string | null
  connectionName: string
  sql: string
  at: number
  ok: boolean
  durationMs: number
  error?: string
}

export type SchemaResponse =
  | { ok: true; schemas: string[]; activeSchema: string; tables: TableInfo[] }
  | { ok: false; error: string }

export type ConnectionTestResponse = {
  ok: boolean
  durationMs: number
  engine: Engine
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'db.connections.list': {
      output: { connections: ConnectionMeta[]; activeId: string | null; rowLimit: number }
    }
    'db.connections.test': {
      input: { connection: ConnectionInput; password?: string }
      output: ConnectionTestResponse
    }
    'db.connections.save': {
      input: { connection: ConnectionInput; id?: string; password?: string; clearPassword?: boolean }
      output: { ok: true; connection: ConnectionMeta } | { ok: false; error: string }
    }
    'db.connections.delete': {
      input: { id: string }
      output: { connections: ConnectionMeta[]; activeId: string | null }
    }
    'db.connections.active': {
      input: { id: string | null }
      output: { activeId: string | null }
    }
    'db.limit.set': {
      input: { limit: number }
      output: { rowLimit: number }
    }
    'db.schema': {
      input: { connectionId?: string | null; schema?: string }
      output: SchemaResponse | { ok: false; error: string }
    }
    'db.query': {
      input: { connectionId?: string | null; sql: string; limit?: number }
      output: QueryResponse
    }
    'db.table': {
      input: {
        connectionId?: string | null
        schema: string
        table: string
        limit?: number
        offset?: number
      }
      output: QueryResponse
    }
    'db.history': {
      output: { entries: QueryHistoryEntry[] }
    }
  }

  interface PluginPanelEvents {
    'db.changed': { connections: ConnectionMeta[]; activeId: string | null }
  }
}
