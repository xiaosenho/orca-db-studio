// MySQL driver using `mysql2/promise` (pure JS, bundled into dist/worker.mjs).
import { createConnection, type Connection, type FieldPacket, type RowDataPacket } from 'mysql2/promise'
import type { ColumnInfo, TableInfo } from '../protocol'
import { QueryError, boundedSql, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])

type TableRow = {
  TABLE_NAME: string
  TABLE_TYPE: string
}

type ColumnRow = {
  TABLE_NAME: string
  COLUMN_NAME: string
  COLUMN_TYPE: string
  IS_NULLABLE: string
  COLUMN_KEY: string
  COLUMN_COMMENT?: string
  COLUMN_DEFAULT?: string | null
  EXTRA?: string
}

export class MysqlDriver implements DatabaseDriver {
  readonly engine = 'mysql' as const
  private connection: Connection | null = null
  private readOnly = false

  async connect(config: DriverConfig): Promise<void> {
    this.readOnly = Boolean(config.readOnly)
    const connection = await createConnection({
      host: config.host,
      port: config.port ?? 3306,
      user: config.username,
      password: config.password,
      database: config.database,
      connectTimeout: 8000
    })
    this.connection = connection
    if (this.readOnly) {
      await connection.query('SET SESSION TRANSACTION READ ONLY')
      await connection.query('START TRANSACTION')
    }
  }

  async ping(): Promise<void> {
    await this.requireConnection().query('SELECT 1')
  }

  async listSchemas(): Promise<string[]> {
    const [rows] = await this.requireConnection().query<RowDataPacket[]>('SHOW DATABASES')
    return rows
      .map((row) => String(Object.values(row)[0] ?? ''))
      .filter((name) => name && !SYSTEM_SCHEMAS.has(name.toLowerCase()))
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const connection = this.requireConnection()
    // Joining information_schema.TABLES and COLUMNS is extremely slow on some MySQL 5.7
    // servers (several seconds); two single-table queries against COLUMNS/TABLES are ~40ms.
    const [tableResult] = await connection.query(
      `SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES ` +
      `WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
      [schema]
    )
    const tableRows = tableResult as unknown as TableRow[]
    const [columnResult] = await connection.query(
      `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT, ` +
      `COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS ` +
      `WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      [schema]
    )
    const columnRows = columnResult as unknown as ColumnRow[]
    const tables = new Map<string, TableInfo>()
    for (const row of tableRows) {
      tables.set(row.TABLE_NAME, {
        schema,
        name: row.TABLE_NAME,
        kind: row.TABLE_TYPE === 'VIEW' ? 'view' : 'table',
        columns: []
      })
    }
    for (const row of columnRows) {
      let table = tables.get(row.TABLE_NAME)
      if (!table) {
        table = { schema, name: row.TABLE_NAME, kind: 'table', columns: [] }
        tables.set(row.TABLE_NAME, table)
      }
      const column: ColumnInfo = {
        name: row.COLUMN_NAME,
        type: row.COLUMN_TYPE,
        nullable: row.IS_NULLABLE === 'YES',
        key: row.COLUMN_KEY === 'PRI' ? 'PK' : row.COLUMN_KEY === 'UNI' ? 'UNI' : '',
        ...(row.COLUMN_COMMENT ? { comment: row.COLUMN_COMMENT } : {}),
        defaultValue: row.COLUMN_DEFAULT ?? null,
        autoIncrement: /auto_increment/i.test(row.EXTRA ?? '')
      }
      table.columns.push(column)
    }
    return [...tables.values()]
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    const [result, fields] = await this.requireConnection().query(boundedSql(sql, options.rowLimit + 1))
    const fieldList = fields as FieldPacket[]
    if (!Array.isArray(fieldList) || fieldList.length === 0) {
      const affected = (result as { affectedRows?: number }).affectedRows
      return { kind: 'write', columns: [], rows: [], rowsAffected: affected ?? 0 }
    }
    const columns = fieldList.map((field) => field.name)
    const all = result as RowDataPacket[]
    const truncated = all.length > options.rowLimit
    const rows = (truncated ? all.slice(0, options.rowLimit) : all).map((row) =>
      columns.map((name) => row[name] ?? null)
    )
    return { kind: 'rows', columns, rows, truncated }
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    const [result] = await this.requireConnection().execute(sql, params as (string | number | boolean | null)[])
    return (result as { affectedRows?: number }).affectedRows ?? 0
  }

  async beginTransaction(): Promise<void> {
    await this.requireConnection().query('START TRANSACTION')
  }

  async commit(): Promise<void> {
    await this.requireConnection().query('COMMIT')
  }

  async rollback(): Promise<void> {
    await this.requireConnection().query('ROLLBACK')
  }

  async ddl(schema: string, table: string): Promise<string> {
    const [rows] = await this.requireConnection().query<RowDataPacket[]>(
      `SHOW CREATE TABLE ${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}`
    )
    const row = rows[0] as Record<string, string> | undefined
    return row ? Object.values(row).slice(1).join('\n') : `-- DDL not available for ${table}`
  }

  tableSelectSql(schema: string, table: string, limit: number, offset: number, options?: TableQueryOptions): string {
    return buildTableSelectSql('mysql', schema, table, {
      limit,
      offset,
      ...(options ?? {}),
      columns: options?.columns ?? []
    })
  }

  quoteIdent(name: string): string {
    return quoteIdent(name, 'mysql')
  }

  async close(): Promise<void> {
    const connection = this.connection
    this.connection = null
    if (!connection) return
    try {
      if (this.readOnly) await connection.query('ROLLBACK')
    } catch { /* transaction already ended */ }
    try { await connection.end() } catch { /* already ended */ }
  }

  private requireConnection(): Connection {
    if (!this.connection) throw new QueryError('MySQL connection is not open.')
    return this.connection
  }
}
