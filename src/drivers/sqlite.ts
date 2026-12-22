// SQLite driver backed by Node's built-in node:sqlite (no native addons).
import type { ColumnInfo, TableInfo } from '../protocol'
import { QueryError, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'
import type { RawQueryResult } from '../query'

type SqliteDatabase = {
  exec(sql: string): unknown
  prepare(sql: string): SqliteStatement
  close(): void
}
type SqliteStatement = {
  columns(): { name: string }[]
  iterate(): IterableIterator<Record<string, unknown>>
  get(...params: unknown[]): unknown
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
}

async function loadSqlite(): Promise<{ DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase }> {
  try {
    return await import('node:sqlite')
  } catch (error) {
    throw new QueryError(
      'node:sqlite is unavailable in this Node runtime (requires Node 22.5+ with SQLite support). ' +
      (error instanceof Error ? error.message : String(error))
    )
  }
}

export class SqliteDriver implements DatabaseDriver {
  readonly engine = 'sqlite' as const
  private db: SqliteDatabase | null = null

  async connect(config: DriverConfig): Promise<void> {
    const path = config.sqlitePath
    if (!path) throw new QueryError('SQLite file path is required.')
    const { DatabaseSync } = await loadSqlite()
    this.db = new DatabaseSync(path, { readOnly: config.readOnly })
    this.ping()
  }

  async ping(): Promise<void> {
    this.requireDb().prepare('SELECT 1 AS ok').iterate().next()
  }

  async listSchemas(): Promise<string[]> {
    const rows = [...this.requireDb().prepare('PRAGMA database_list').iterate()]
    return rows.map((row) => String(row.name ?? '')).filter(Boolean)
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const db = this.requireDb()
    const masterTable = `${quoteIdent(schema, 'sqlite')}.sqlite_master`
    const rows = [...db.prepare(
      `SELECT name, type FROM ${masterTable} ` +
      `WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`
    ).iterate()]
    return rows.map((row) => {
      const name = String(row.name)
      const kind = row.type === 'view' ? 'view' : 'table'
      return { schema, name, kind, columns: this.inspectColumns(schema, name) }
    })
  }

  private inspectColumns(schema: string, table: string): ColumnInfo[] {
    const stmt = this.requireDb().prepare(
      `PRAGMA ${quoteIdent(schema, 'sqlite')}.table_xinfo(${quoteIdent(table, 'sqlite')})`
    )
    return [...stmt.iterate()]
      .filter((row) => Number(row.hidden ?? 0) === 0)
      .map((row) => {
        const pk = Number(row.pk ?? 0)
        const notnull = Number(row.notnull ?? 0)
        const type = String(row.type ?? '').toUpperCase() || 'ANY'
        const defaultValue = row.dflt_value === null || row.dflt_value === undefined
          ? null
          : String(row.dflt_value)
        return {
          name: String(row.name ?? ''),
          type,
          nullable: notnull === 0 && pk === 0,
          key: pk > 0 ? 'PK' : '',
          defaultValue,
          autoIncrement: pk > 0 && type === 'INTEGER'
        }
      })
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    const db = this.requireDb()
    const stmt = db.prepare(sql)
    const columns = stmt.columns().map((col) => col.name)
    if (columns.length === 0) {
      const info = stmt.run()
      return {
        kind: 'write',
        columns: [],
        rows: [],
        rowsAffected: Number(info.changes ?? 0)
      }
    }
    const rows: unknown[][] = []
    let truncated = false
    for (const row of stmt.iterate()) {
      if (rows.length >= options.rowLimit) {
        truncated = true
        break
      }
      rows.push(columns.map((name) => row[name] ?? null))
    }
    return { kind: 'rows', columns, rows, truncated }
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    const result = this.requireDb().prepare(sql).run(...params)
    return Number(result.changes ?? 0)
  }

  async beginTransaction(): Promise<void> {
    this.requireDb().exec('BEGIN')
  }

  async commit(): Promise<void> {
    this.requireDb().exec('COMMIT')
  }

  async rollback(): Promise<void> {
    this.requireDb().exec('ROLLBACK')
  }

  async ddl(schema: string, table: string): Promise<string> {
    const row = this.requireDb().prepare(
      `SELECT sql FROM ${quoteIdent(schema, 'sqlite')}.sqlite_master WHERE type IN ('table','view') AND name = ?`
    ).get(table) as { sql?: string } | undefined
    return row?.sql ? String(row.sql) : `-- DDL not available for ${table}`
  }

  tableSelectSql(schema: string, table: string, limit: number, offset: number, options?: TableQueryOptions): string {
    return buildTableSelectSql('sqlite', schema, table, {
      limit,
      offset,
      ...(options ?? {}),
      columns: options?.columns ?? []
    })
  }

  quoteIdent(name: string): string {
    return quoteIdent(name, 'sqlite')
  }

  async close(): Promise<void> {
    if (this.db) {
      try { this.db.close() } catch { /* already closed */ }
      this.db = null
    }
  }

  private requireDb(): SqliteDatabase {
    if (!this.db) throw new QueryError('SQLite connection is not open.')
    return this.db
  }
}
