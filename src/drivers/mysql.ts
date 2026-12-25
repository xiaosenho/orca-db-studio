// MySQL driver using `mysql2/promise` (pure JS, bundled into dist/worker.mjs).
import { createConnection, type Connection, type FieldPacket, type RowDataPacket } from 'mysql2/promise'
import type { ColumnInfo, SchemaObjects, TableDetails, TableForeignKeyInfo, TableIndexInfo, TableInfo } from '../protocol'
import { QueryError, boundedSql, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])
const MYSQL_QUERY_TIMEOUT_MS = 20_000

type TableRow = {
  TABLE_NAME: string
  TABLE_TYPE: string
  TABLE_COMMENT?: string
}

type ColumnRow = {
  TABLE_NAME: string
  COLUMN_NAME: string
  COLUMN_TYPE: string
  IS_NULLABLE: string
  COLUMN_KEY: string
  COLUMN_COMMENT?: string
  COLUMN_DEFAULT?: string | null
  COLLATION_NAME?: string | null
  EXTRA?: string
}

export class MysqlDriver implements DatabaseDriver {
  readonly engine = 'mysql' as const
  private connection: Connection | null = null
  private readOnly = false
  private currentSchema = ''

  async connect(config: DriverConfig): Promise<void> {
    this.readOnly = Boolean(config.readOnly)
    const connection = await createConnection({
      host: config.host,
      port: config.port ?? 3306,
      user: config.username,
      password: config.password,
      database: config.database,
      connectTimeout: 8000,
      // Keep DATE/DATETIME/TIMESTAMP as MySQL strings so grid edits round-trip
      // without JS Date.toISOString() producing an invalid "…T…Z" value.
      dateStrings: true
    })
    this.connection = connection
    this.currentSchema = config.database ?? ''
    // Session-level read-only only: do NOT open a long-running transaction that freezes snapshots or holds locks.
    if (this.readOnly) {
      await connection.query('SET SESSION TRANSACTION READ ONLY')
    }
  }

  async useSchema(schema: string): Promise<void> {
    if (!schema || schema === this.currentSchema) return
    await this.requireConnection().query(`USE ${quoteIdent(schema, 'mysql')}`)
    this.currentSchema = schema
  }

  async ping(): Promise<void> {
    await this.requireConnection().query({ sql: 'SELECT 1', timeout: 8000 })
  }

  async listSchemas(): Promise<string[]> {
    const [rows] = await this.requireConnection().query<RowDataPacket[]>({ sql: 'SHOW DATABASES', timeout: MYSQL_QUERY_TIMEOUT_MS })
    return rows
      .map((row) => String(Object.values(row)[0] ?? ''))
      .filter((name) => name && !SYSTEM_SCHEMAS.has(name.toLowerCase()))
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const connection = this.requireConnection()
    // Joining information_schema.TABLES and COLUMNS is extremely slow on some MySQL 5.7
    // servers (several seconds); two single-table queries against COLUMNS/TABLES are ~40ms.
    const [tableResult] = await connection.query(
      {
        sql: `SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT FROM information_schema.TABLES ` +
          `WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema]
    )
    const tableRows = tableResult as unknown as TableRow[]
    const [columnResult] = await connection.query(
      {
        sql: `SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT, ` +
          `COLUMN_DEFAULT, COLLATION_NAME, EXTRA FROM information_schema.COLUMNS ` +
          `WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME, ORDINAL_POSITION`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema]
    )
    const columnRows = columnResult as unknown as ColumnRow[]
    const tables = new Map<string, TableInfo>()
    for (const row of tableRows) {
      const tableComment = row.TABLE_COMMENT !== undefined && row.TABLE_COMMENT !== null
        ? String(row.TABLE_COMMENT).trim()
        : ''
      tables.set(row.TABLE_NAME, {
        schema,
        name: row.TABLE_NAME,
        kind: String(row.TABLE_TYPE ?? '').toUpperCase().includes('VIEW') ? 'view' : 'table',
        ...(tableComment ? { comment: tableComment } : {}),
        columns: []
      })
    }
    for (const row of columnRows) {
      let table = tables.get(row.TABLE_NAME)
      if (!table) {
        table = { schema, name: row.TABLE_NAME, kind: 'table', columns: [] }
        tables.set(row.TABLE_NAME, table)
      }
      const colComment = row.COLUMN_COMMENT !== undefined && row.COLUMN_COMMENT !== null
        ? String(row.COLUMN_COMMENT).trim()
        : ''
      const collation = row.COLLATION_NAME !== undefined && row.COLLATION_NAME !== null
        ? String(row.COLLATION_NAME).trim()
        : ''
      const column: ColumnInfo = {
        name: row.COLUMN_NAME,
        type: row.COLUMN_TYPE,
        nullable: row.IS_NULLABLE === 'YES',
        key: row.COLUMN_KEY === 'PRI' ? 'PK' : row.COLUMN_KEY === 'UNI' ? 'UNI' : row.COLUMN_KEY === 'MUL' ? 'MUL' : '',
        ...(colComment ? { comment: colComment } : {}),
        ...(collation ? { collation } : {}),
        defaultValue: row.COLUMN_DEFAULT ?? null,
        autoIncrement: /auto_increment/i.test(row.EXTRA ?? '')
      }
      table.columns.push(column)
    }
    return [...tables.values()]
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    if (options.signal?.aborted) throw new QueryError('查询已取消。')
    const connection = this.requireConnection()
    const onAbort = () => {
      try { connection.destroy() } catch { /* ignore */ }
      this.connection = null
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      // rowsAsArray preserves positional columns even when JOINs return duplicate column names.
      const [result, fields] = await connection.query({
        sql: boundedSql(sql, options.rowLimit + 1, 'mysql'),
        rowsAsArray: true,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      })
      if (options.signal?.aborted) throw new QueryError('查询已取消。')
      const fieldList = fields as FieldPacket[]
      if (!Array.isArray(fieldList) || fieldList.length === 0) {
        const affected = (result as { affectedRows?: number }).affectedRows
        return { kind: 'write', columns: [], rows: [], rowsAffected: affected ?? 0 }
      }
      const columns = fieldList.map((field) => field.name)
      const all = result as unknown as unknown[][]
      const truncated = all.length > options.rowLimit
      const rows = (truncated ? all.slice(0, options.rowLimit) : all).map((row) =>
        columns.map((_, index) => row[index] ?? null)
      )
      return { kind: 'rows', columns, rows, truncated }
    } catch (error) {
      if (options.signal?.aborted) throw new QueryError('查询已取消。')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    const [result] = await this.requireConnection().execute(
      { sql, timeout: MYSQL_QUERY_TIMEOUT_MS },
      params as (string | number | boolean | null)[]
    )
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
    const [rows] = await this.requireConnection().query<RowDataPacket[]>({
      sql: `SHOW CREATE TABLE ${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}`,
      timeout: MYSQL_QUERY_TIMEOUT_MS
    })
    const row = rows[0] as Record<string, string> | undefined
    return row ? Object.values(row).slice(1).join('\n') : `-- DDL not available for ${table}`
  }

  async tableDetails(schema: string, table: string): Promise<TableDetails> {
    const connection = this.requireConnection()
    const [indexRows] = await connection.query(
      {
        sql: `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, SEQ_IN_INDEX, SUB_PART, INDEX_TYPE, INDEX_COMMENT FROM information_schema.STATISTICS ` +
          `WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema, table]
    )
    const indexes = new Map<string, TableIndexInfo>()
    for (const raw of indexRows as unknown as Record<string, unknown>[]) {
      const name = String(raw.INDEX_NAME ?? '')
      if (!name) continue
      const comment = raw.INDEX_COMMENT ? String(raw.INDEX_COMMENT).trim() : ''
      let entry = indexes.get(name)
      if (!entry) {
        entry = {
          name,
          columns: [],
          unique: Number(raw.NON_UNIQUE ?? 1) === 0,
          primary: name === 'PRIMARY',
          ...(raw.INDEX_TYPE ? { type: String(raw.INDEX_TYPE) } : {}),
          ...(comment ? { comment } : {})
        }
        indexes.set(name, entry)
      } else if (comment && !entry.comment) {
        entry.comment = comment
      }
      const column = raw.COLUMN_NAME
      if (column !== null && column !== undefined) {
        const colName = String(column)
        if (!entry.columns.includes(colName)) entry.columns.push(colName)
        const subPart = raw.SUB_PART !== null && raw.SUB_PART !== undefined ? Number(raw.SUB_PART) : Number.NaN
        if (Number.isFinite(subPart) && subPart > 0) {
          entry.columnParts = { ...(entry.columnParts ?? {}), [colName]: Math.floor(subPart) }
        }
      }
    }
    const [fkRows] = await connection.query(
      {
        sql: `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME ` +
          `FROM information_schema.KEY_COLUMN_USAGE ` +
          `WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL ` +
          `ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema, table]
    )
    const fks = new Map<string, TableForeignKeyInfo>()
    for (const raw of fkRows as unknown as Record<string, unknown>[]) {
      const name = String(raw.CONSTRAINT_NAME ?? '')
      if (!name) continue
      let entry = fks.get(name)
      if (!entry) {
        entry = {
          name,
          columns: [],
          refTable: String(raw.REFERENCED_TABLE_NAME ?? ''),
          refColumns: [],
          ...(raw.REFERENCED_TABLE_SCHEMA ? { refSchema: String(raw.REFERENCED_TABLE_SCHEMA) } : {})
        }
        fks.set(name, entry)
      }
      const col = raw.COLUMN_NAME
      const refCol = raw.REFERENCED_COLUMN_NAME
      if (col !== null && col !== undefined) entry.columns.push(String(col))
      if (refCol !== null && refCol !== undefined) entry.refColumns.push(String(refCol))
    }
    const [triggerRows] = await connection.query(
      {
        sql: `SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT FROM information_schema.TRIGGERS ` +
          `WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema, table]
    )
    const triggers = (triggerRows as unknown as Record<string, unknown>[]).map((raw) => ({
      name: String(raw.TRIGGER_NAME ?? ''),
      timing: raw.ACTION_TIMING ? String(raw.ACTION_TIMING) : undefined,
      event: raw.EVENT_MANIPULATION ? String(raw.EVENT_MANIPULATION) : undefined,
      statement: raw.ACTION_STATEMENT ? String(raw.ACTION_STATEMENT).slice(0, 200) : undefined
    }))
    const [partitionRows] = await connection.query(
      {
        sql: `SELECT PARTITION_NAME, PARTITION_METHOD, PARTITION_EXPRESSION, TABLE_ROWS FROM information_schema.PARTITIONS ` +
          `WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND PARTITION_NAME IS NOT NULL ` +
          `ORDER BY PARTITION_ORDINAL_POSITION`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema, table]
    )
    const partitions = (partitionRows as unknown as Record<string, unknown>[]).map((raw) => ({
      name: String(raw.PARTITION_NAME ?? ''),
      method: raw.PARTITION_METHOD ? String(raw.PARTITION_METHOD) : undefined,
      expression: raw.PARTITION_EXPRESSION ? String(raw.PARTITION_EXPRESSION) : undefined,
      rows: raw.TABLE_ROWS === null || raw.TABLE_ROWS === undefined ? undefined : Number(raw.TABLE_ROWS)
    }))
    return {
      indexes: [...indexes.values()],
      foreignKeys: [...fks.values()],
      triggers,
      partitions
    }
  }

  async schemaObjects(schema: string): Promise<SchemaObjects> {
    const connection = this.requireConnection()
    const [routineRows] = await connection.query(
      {
        sql: `SELECT ROUTINE_NAME, ROUTINE_TYPE FROM information_schema.ROUTINES ` +
          `WHERE ROUTINE_SCHEMA = ? ORDER BY ROUTINE_NAME`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema]
    )
    const procedures: SchemaObjects['procedures'] = []
    const functions: SchemaObjects['functions'] = []
    for (const raw of routineRows as unknown as Record<string, unknown>[]) {
      const name = String(raw.ROUTINE_NAME ?? '')
      if (!name) continue
      if (String(raw.ROUTINE_TYPE ?? '').toUpperCase() === 'FUNCTION') functions.push({ name })
      else procedures.push({ name })
    }
    const [triggerRows] = await connection.query(
      {
        sql: `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, EVENT_MANIPULATION, ACTION_TIMING FROM information_schema.TRIGGERS ` +
          `WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema]
    )
    const triggers = (triggerRows as unknown as Record<string, unknown>[]).map((raw) => ({
      name: String(raw.TRIGGER_NAME ?? ''),
      detail: [
        raw.ACTION_TIMING ? String(raw.ACTION_TIMING) : '',
        raw.EVENT_MANIPULATION ? String(raw.EVENT_MANIPULATION) : '',
        raw.EVENT_OBJECT_TABLE ? `on ${String(raw.EVENT_OBJECT_TABLE)}` : ''
      ].filter(Boolean).join(' ')
    }))
    const [eventRows] = await connection.query(
      {
        sql: `SELECT EVENT_NAME, EVENT_TYPE, STATUS FROM information_schema.EVENTS ` +
          `WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`,
        timeout: MYSQL_QUERY_TIMEOUT_MS
      },
      [schema]
    )
    const events = (eventRows as unknown as Record<string, unknown>[]).map((raw) => ({
      name: String(raw.EVENT_NAME ?? ''),
      detail: [raw.EVENT_TYPE ? String(raw.EVENT_TYPE) : '', raw.STATUS ? String(raw.STATUS) : ''].filter(Boolean).join(' ')
    }))
    return { procedures, functions, triggers, events }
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
    try { await connection.end() } catch { /* already ended */ }
  }

  private requireConnection(): Connection {
    if (!this.connection) throw new QueryError('MySQL connection is not open.')
    return this.connection
  }
}
