// PostgreSQL driver using `pg` (pure JS, bundled into dist/worker.mjs).
import { Client } from 'pg'
import type { ColumnInfo, SchemaObjects, TableDetails, TableForeignKeyInfo, TableIndexInfo, TableInfo } from '../protocol'
import { QueryError, boundedSql, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

type PgColumnRow = {
  table_name: string
  table_type: string
  table_comment: string | null
  column_name: string
  data_type: string
  udt_name: string
  is_nullable: string
  column_default: string | null
  column_comment: string | null
}

export class PostgresDriver implements DatabaseDriver {
  readonly engine = 'postgres' as const
  private client: Client | null = null
  private readOnly = false
  private currentSchema = 'public'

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
    // Session-level read-only default: avoids long-running transactions, error poisoning, and stale snapshots.
    if (this.readOnly) {
      await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY')
    }
  }

  async useSchema(schema: string): Promise<void> {
    if (!schema || schema === this.currentSchema) return
    await this.requireClient().query(`SET search_path TO ${quoteIdent(schema, 'postgres')}`)
    this.currentSchema = schema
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
        `SELECT t.table_name, t.table_type, td.description AS table_comment, ` +
        `c.column_name, c.data_type, c.udt_name, c.is_nullable, c.column_default, d.description AS column_comment ` +
        `FROM information_schema.tables t ` +
        `JOIN information_schema.columns c ` +
        `  ON c.table_schema = t.table_schema AND c.table_name = t.table_name ` +
        `LEFT JOIN pg_namespace n ON n.nspname = t.table_schema ` +
        `LEFT JOIN pg_class cls ON cls.relnamespace = n.oid AND cls.relname = t.table_name ` +
        `LEFT JOIN pg_description td ON td.objoid = cls.oid AND td.objsubid = 0 ` +
        `LEFT JOIN pg_attribute a ON a.attrelid = cls.oid AND a.attname = c.column_name AND NOT a.attisdropped ` +
        `LEFT JOIN pg_description d ON d.objoid = cls.oid AND d.objsubid = a.attnum ` +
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
        const tableComment = row.table_comment ? String(row.table_comment).trim() : ''
        table = {
          schema,
          name: row.table_name,
          kind: String(row.table_type ?? '').toUpperCase().includes('VIEW') ? 'view' : 'table',
          ...(tableComment ? { comment: tableComment } : {}),
          columns: []
        }
        tables.set(row.table_name, table)
      }
      const key = keys.has(`${row.table_name}.${row.column_name}`) ? 'PK' : ''
      const comment = row.column_comment ? String(row.column_comment).trim() : ''
      const column: ColumnInfo = {
        name: row.column_name,
        type: row.udt_name || row.data_type,
        nullable: row.is_nullable === 'YES',
        key,
        ...(comment ? { comment } : {}),
        defaultValue: row.column_default ?? null,
        autoIncrement: /nextval\(/i.test(row.column_default ?? '')
      }
      table.columns.push(column)
    }
    return [...tables.values()]
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    if (options.signal?.aborted) throw new QueryError('查询已取消。')
    const client = this.requireClient()
    const text = boundedSql(sql, options.rowLimit + 1, 'postgres')
    const onAbort = () => {
      // Ending the connection releases any stalled backend query; DriverPool evicts terminated connections.
      void this.close()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const result = await client.query({ text, rowMode: 'array' })
      if (options.signal?.aborted) throw new QueryError('查询已取消。')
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
    } catch (error) {
      if (options.signal?.aborted) throw new QueryError('查询已取消。')
      throw error
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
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

  async tableDetails(schema: string, table: string): Promise<TableDetails> {
    const client = this.requireClient()
    const [indexResult, fkResult, triggerResult] = await Promise.all([
      client.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2 ORDER BY indexname`,
        [schema, table]
      ),
      client.query<{ constraint_name: string; column_name: string; ref_schema: string; ref_table: string; ref_column: string }>(
        `SELECT tc.constraint_name, kcu.column_name, ccu.table_schema AS ref_schema, ccu.table_name AS ref_table, ccu.column_name AS ref_column ` +
        `FROM information_schema.table_constraints tc ` +
        `JOIN information_schema.key_column_usage kcu ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema ` +
        `JOIN information_schema.constraint_column_usage ccu ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema ` +
        `WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = $1 AND tc.table_name = $2 ` +
        `ORDER BY tc.constraint_name, kcu.ordinal_position`,
        [schema, table]
      ),
      client.query<{ trigger_name: string; action_timing: string; event_manipulation: string }>(
        `SELECT trigger_name, action_timing, event_manipulation FROM information_schema.triggers ` +
        `WHERE event_object_schema = $1 AND event_object_table = $2 ORDER BY trigger_name`,
        [schema, table]
      )
    ])
    const indexes: TableIndexInfo[] = indexResult.rows.map((row) => {
      const columnsMatch = /\(([^)]+)\)/.exec(row.indexdef)
      const methodMatch = /\bUSING\s+([a-zA-Z0-9_]+)/i.exec(row.indexdef)
      const parsed = (columnsMatch?.[1] ?? '')
        .split(',')
        .map((part) => part.trim().replace(/^[a-zA-Z_][\w]*\./, '').replace(/"/g, ''))
        .filter(Boolean)
      return {
        name: row.indexname,
        columns: parsed,
        unique: /CREATE\s+UNIQUE\s+INDEX/i.test(row.indexdef),
        primary: /PRIMARY KEY/i.test(row.indexdef) || /_pkey$/.test(row.indexname),
        ...(methodMatch?.[1] ? { type: methodMatch[1].toUpperCase() } : {})
      }
    })
    const fks = new Map<string, TableForeignKeyInfo>()
    for (const row of fkResult.rows) {
      let entry = fks.get(row.constraint_name)
      if (!entry) {
        entry = { name: row.constraint_name, columns: [], refSchema: row.ref_schema, refTable: row.ref_table, refColumns: [] }
        fks.set(row.constraint_name, entry)
      }
      entry.columns.push(row.column_name)
      entry.refColumns.push(row.ref_column)
    }
    const triggers = triggerResult.rows.map((row) => ({
      name: row.trigger_name,
      timing: row.action_timing,
      event: row.event_manipulation
    }))
    return { indexes, foreignKeys: [...fks.values()], triggers, partitions: [] }
  }

  async schemaObjects(schema: string): Promise<SchemaObjects> {
    const client = this.requireClient()
    const [routineResult, triggerResult] = await Promise.all([
      client.query<{ routine_name: string; routine_type: string }>(
        `SELECT routine_name, routine_type FROM information_schema.routines WHERE routine_schema = $1 ORDER BY routine_name`,
        [schema]
      ),
      client.query<{ trigger_name: string; action_timing: string; event_manipulation: string }>(
        `SELECT trigger_name, action_timing, event_manipulation FROM information_schema.triggers WHERE trigger_schema = $1 ORDER BY trigger_name`,
        [schema]
      )
    ])
    const procedures: SchemaObjects['procedures'] = []
    const functions: SchemaObjects['functions'] = []
    for (const row of routineResult.rows) {
      if (row.routine_type === 'FUNCTION') functions.push({ name: row.routine_name })
      else procedures.push({ name: row.routine_name })
    }
    const triggers = triggerResult.rows.map((row) => ({
      name: row.trigger_name,
      detail: `${row.action_timing} ${row.event_manipulation}`
    }))
    return { procedures, functions, triggers, events: [] }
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
    try { await client.end() } catch { /* already ended */ }
  }

  private requireClient(): Client {
    if (!this.client) throw new QueryError('PostgreSQL connection is not open.')
    return this.client
  }
}
