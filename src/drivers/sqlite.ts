// SQLite driver backed by Node's built-in node:sqlite (no native addons).
import type { ColumnInfo, SchemaObjects, TableDetails, TableForeignKeyInfo, TableIndexInfo, TableInfo } from '../protocol'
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
  setReturnArrays?(enabled: boolean): void
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown> | unknown[]>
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

  async useSchema(_schema: string): Promise<void> {
    // SQLite queries are qualified with their attached schema already.
  }

  async ping(): Promise<void> {
    this.requireDb().prepare('SELECT 1 AS ok').iterate().next()
  }

  async listSchemas(): Promise<string[]> {
    const rows = [...this.requireDb().prepare('PRAGMA database_list').iterate()] as Record<string, unknown>[]
    return rows.map((row) => String(row.name ?? '')).filter(Boolean)
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const db = this.requireDb()
    const masterTable = `${quoteIdent(schema, 'sqlite')}.sqlite_master`
    const rows = [...db.prepare(
      `SELECT name, type FROM ${masterTable} ` +
      `WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name`
    ).iterate()] as Record<string, unknown>[]
    return rows.map((row) => {
      const name = String(row.name)
      const kind = row.type === 'view' ? 'view' : 'table'
      return { schema, name, kind, columns: this.inspectColumns(schema, name) }
    })
  }

  async tableDetails(schema: string, table: string): Promise<TableDetails> {
    const db = this.requireDb()
    const quotedSchema = quoteIdent(schema, 'sqlite')
    const indexRows = [...db.prepare(`PRAGMA ${quotedSchema}.index_list(${quoteIdent(table, 'sqlite')})`).iterate()] as Record<string, unknown>[]
    const indexes: TableIndexInfo[] = indexRows.map((row) => {
      const name = String(row.name ?? '')
      let columns: string[] = []
      try {
        columns = ([...db.prepare(`PRAGMA ${quotedSchema}.index_info(${quoteIdent(name, 'sqlite')})`).iterate()] as Record<string, unknown>[])
          .map((info) => String(info.name ?? ''))
          .filter(Boolean)
      } catch { /* auto index or virtual table */ }
      return {
        name,
        columns,
        unique: Boolean(Number(row.unique ?? 0)),
        ...(row.origin === 'pk' ? { primary: true } : {}),
        ...(row.origin ? { type: String(row.origin) } : {})
      }
    })
    const fkRows = [...db.prepare(`PRAGMA ${quotedSchema}.foreign_key_list(${quoteIdent(table, 'sqlite')})`).iterate()] as Record<string, unknown>[]
    const fks = new Map<string, TableForeignKeyInfo>()
    for (const row of fkRows) {
      const name = `fk_${String(row.id ?? '0')}`
      let entry = fks.get(name)
      if (!entry) {
        entry = { name, columns: [], refTable: String(row.table ?? ''), refColumns: [] }
        fks.set(name, entry)
      }
      if (row.from !== null && row.from !== undefined) entry.columns.push(String(row.from))
      if (row.to !== null && row.to !== undefined) entry.refColumns.push(String(row.to))
    }
    const triggerRows = [...db.prepare(
      `SELECT name, sql FROM ${quotedSchema}.sqlite_master WHERE type = 'trigger' AND tbl_name = ? ORDER BY name`
    ).iterate(table)] as Record<string, unknown>[]
    const triggers = triggerRows.map((row) => {
      const sql = String(row.sql ?? '')
      const timing = /before\s+(insert|update|delete)/i.exec(sql)?.[1]
      const event = /\s(before|after|instead of)\s+(insert|update|delete)/i.exec(sql)?.[2]
      return {
        name: String(row.name ?? ''),
        ...(timing ? { timing: timing.toUpperCase() } : {}),
        ...(event ? { event: event.toUpperCase() } : {}),
        ...(sql ? { statement: sql.slice(0, 200) } : {})
      }
    })
    return { indexes, foreignKeys: [...fks.values()], triggers, partitions: [] }
  }

  async schemaObjects(schema: string): Promise<SchemaObjects> {
    const db = this.requireDb()
    const quotedSchema = quoteIdent(schema, 'sqlite')
    const rows = [...db.prepare(
      `SELECT name, sql FROM ${quotedSchema}.sqlite_master WHERE type = 'trigger' ORDER BY name`
    ).iterate()] as Record<string, unknown>[]
    return {
      procedures: [],
      functions: [],
      triggers: rows.map((row) => ({ name: String(row.name ?? ''), detail: 'TRIGGER' })),
      events: []
    }
  }

  private inspectColumns(schema: string, table: string): ColumnInfo[] {
    const stmt = this.requireDb().prepare(
      `PRAGMA ${quoteIdent(schema, 'sqlite')}.table_xinfo(${quoteIdent(table, 'sqlite')})`
    )
    return ([...stmt.iterate()] as Record<string, unknown>[])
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
    if (options.signal?.aborted) throw new QueryError('查询已取消。')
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
    const useArrays = typeof stmt.setReturnArrays === 'function'
    if (useArrays) stmt.setReturnArrays!(true)
    const rows: unknown[][] = []
    let truncated = false
    for (const row of stmt.iterate()) {
      if (options.signal?.aborted) throw new QueryError('查询已取消。')
      if (rows.length >= options.rowLimit) {
        truncated = true
        break
      }
      if (useArrays && Array.isArray(row)) {
        rows.push(columns.map((_, index) => row[index] ?? null))
      } else {
        const record = row as Record<string, unknown>
        rows.push(columns.map((name) => record[name] ?? null))
      }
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
