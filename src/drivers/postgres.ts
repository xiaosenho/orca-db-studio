// PostgreSQL driver using `pg` (pure JS, bundled into dist/worker.mjs).
import { Client } from 'pg'
import type { ColumnInfo, TableInfo } from '../protocol'
import { QueryError, boundedSql, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

type PgColumnRow = {
  table_name: string
  table_type: string
  column_name: string
  data_type: string
  udt_name: string
  is_nullable: string
  column_default: string | null
}

export class PostgresDriver implements DatabaseDriver {
  readonly engine = 'postgres' as const
  private client: Client | null = null
  private readOnly = false

  async connect(config: DriverConfig): Promise<void> {
    this.readOnly = Boolean(config.readOnly)
    const client = new Client({
      host: config.host,
      port: config.port ?? 5432,
      database: config.database || config.username,
      user: config.username,
      password: config.password,
      connectionTimeoutMillis: 8000,
      query_timeout: 20000
    })
    await client.connect()
    this.client = client
    if (this.readOnly) await client.query('BEGIN TRANSACTION READ ONLY')
  }

  async ping(): Promise<void> {
    await this.requireClient().query('SELECT 1')
  }

  async listSchemas(): Promise<string[]> {
    const result = await this.requireClient().query<{ schema_name: string }>(
      `SELECT schema_name FROM information_schema.schemata ` +
      `WHERE schema_name NOT IN ('pg_catalog', 'information_schema') AND schema_name NOT LIKE 'pg_toast%' ` +
      `ORDER BY schema_name`
    )
    return result.rows.map((row) => row.schema_name)
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const client = this.requireClient()
    const [columnsResult, pkResult] = await Promise.all([
      client.query<PgColumnRow>(
        `SELECT t.table_name, t.table_type, c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default ` +
        `FROM information_schema.tables t ` +
        `JOIN information_schema.columns c ` +
        `  ON c.table_schema = t.table_schema AND c.table_name = t.table_name ` +
        `WHERE t.table_schema = $1 ORDER BY t.table_name, c.ordinal_position`,
        [schema]
      ),
      client.query<{ table_name: string; column_name: string }>(
        `SELECT c.relname AS table_name, a.attname AS column_name ` +
        `FROM pg_index i ` +
        `JOIN pg_class c ON c.oid = i.indrelid ` +
        `JOIN pg_namespace n ON n.oid = c.relnamespace ` +
        `JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey) ` +
        `WHERE n.nspname = $1 AND i.indisprimary`,
        [schema]
      )
    ])

    const keys = new Set(pkResult.rows.map((r) => `${r.table_name}.${r.column_name}`))
    const tables = new Map<string, TableInfo>()
    for (const row of columnsResult.rows) {
      let table = tables.get(row.table_name)
      if (!table) {
        table = {
          schema,
          name: row.table_name,
          kind: row.table_type === 'VIEW' ? 'view' : 'table',
          columns: []
        }
        tables.set(row.table_name, table)
      }
      const key = keys.has(`${row.table_name}.${row.column_name}`) ? 'PK' : ''
      const column: ColumnInfo = {
        name: row.column_name,
        type: row.udt_name || row.data_type,
        nullable: row.is_nullable === 'YES',
        key,
        defaultValue: row.column_default ?? null,
        autoIncrement: /nextval\(/i.test(row.column_default ?? '')
      }
      table.columns.push(column)
    }
    return [...tables.values()]
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    const client = this.requireClient()
    const text = boundedSql(sql, options.rowLimit + 1)
    const result = await client.query({ text, rowMode: 'array' })
    const columns = (result.fields ?? []).map((field) => field.name)
    if (columns.length === 0) {
      return { kind: 'write', columns: [], rows: [], rowsAffected: result.rowCount ?? 0 }
    }
    const all = result.rows as unknown[][]
    const truncated = all.length > options.rowLimit
    return {
      kind: 'rows',
      columns,
      rows: truncated ? all.slice(0, options.rowLimit) : all,
      truncated
    }
  }

  async execute(sql: string, params: unknown[] = []): Promise<number> {
    const result = await this.requireClient().query(sql, params)
    return result.rowCount ?? 0
  }

  async beginTransaction(): Promise<void> {
    await this.requireClient().query('BEGIN')
  }

  async commit(): Promise<void> {
    await this.requireClient().query('COMMIT')
  }

  async rollback(): Promise<void> {
    await this.requireClient().query('ROLLBACK')
  }

  async ddl(schema: string, table: string): Promise<string> {
    // Postgres has no built-in CREATE TABLE printer; reconstruct a readable definition
    // from information_schema (types, nullability, defaults, primary key).
    const columns = await this.listTables(schema)
    const info = columns.find((item) => item.name === table)
    if (!info) return `-- DDL not available for ${table}`
    const lines = info.columns.map((column) => {
      const parts = [`  ${this.quoteIdent(column.name)} ${column.type}`]
      if (!column.nullable) parts.push('NOT NULL')
      if (column.defaultValue) parts.push(`DEFAULT ${column.defaultValue}`)
      if (column.key === 'PK') parts.push('PRIMARY KEY')
      return parts.join(' ')
    })
    return `CREATE TABLE ${quoteIdent(schema, 'postgres')}.${quoteIdent(table, 'postgres')} (\n${lines.join(',\n')}\n);`
  }

  tableSelectSql(schema: string, table: string, limit: number, offset: number, options?: TableQueryOptions): string {
    return buildTableSelectSql('postgres', schema, table, {
      limit,
      offset,
      ...(options ?? {}),
      columns: options?.columns ?? []
    })
  }

  quoteIdent(name: string): string {
    return quoteIdent(name, 'postgres')
  }

  async close(): Promise<void> {
    const client = this.client
    this.client = null
    if (!client) return
    try {
      if (this.readOnly) await client.query('ROLLBACK')
    } catch { /* transaction already ended */ }
    try { await client.end() } catch { /* already ended */ }
  }

  private requireClient(): Client {
    if (!this.client) throw new QueryError('PostgreSQL connection is not open.')
    return this.client
  }
}
