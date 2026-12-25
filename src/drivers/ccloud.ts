// Read-only CCloud quick-query driver executed through the local `ccloud-cli` binary.
// Supports both MySQL-family (MySQL/EdgeMySQL/Oceanbase/PolarDB) and PostgreSQL resources.
import { ccloudQuery, type CCloudQueryResult } from '../ccloud'
import type {
  ColumnInfo,
  SchemaObjects,
  TableDetails,
  TableIndexInfo,
  TableInfo
} from '../protocol'
import { QueryError, quoteIdent } from '../query'
import { buildTableSelectSql, sqlString } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys', 'pg_catalog'])

function resultColumn(result: CCloudQueryResult, names: string[]): number {
  return result.columns.findIndex((column) => names.includes(column.toLowerCase()))
}

/** Detects genuine CLI truncation markers (`...` / `…`) or unbalanced parentheses in CREATE TABLE output. */
export function isDdlTruncated(ddl: string): boolean {
  const trimmed = ddl.trim()
  if (!trimmed) return true
  if (/(?:\.\.\.|…)\s*$/.test(trimmed)) return true
  if (!/CREATE\s+(?:DEFINER\s*=\s*\S+\s+)?(?:ALGORITHM\s*=\s*\S+\s+)?(?:SQL\s+SECURITY\s+\S+\s+)?(?:OR\s+REPLACE\s+)?(?:TEMPORARY\s+)?(?:TABLE|VIEW)/i.test(trimmed)) {
    return true
  }
  // Check balanced parentheses outside single/double/backtick quotes.
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (quote) {
      if (ch === '\\' && quote !== '`') { i++; continue }
      if (ch === quote) {
        if (trimmed[i + 1] === quote) { i++; continue }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '(') depth++
    else if (ch === ')') depth--
  }
  return quote !== null || depth !== 0
}

function emptyObjects(): SchemaObjects {
  return { procedures: [], functions: [], triggers: [], events: [] }
}

export class CCloudDriver implements DatabaseDriver {
  readonly engine = 'ccloud' as const
  private config: DriverConfig | null = null
  private currentSchema = ''

  private isPostgres(): boolean {
    return (this.config?.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql'
  }

  private dialectEngine(): 'mysql' | 'postgres' {
    return this.isPostgres() ? 'postgres' : 'mysql'
  }

  async connect(config: DriverConfig): Promise<void> {
    if (config.engine !== 'ccloud' || !config.ccloud) {
      throw new QueryError('CCloud 连接缺少仓库或资源信息，请从 CCloud 资源列表重新连接。')
    }
    this.config = config
    this.currentSchema = config.database ?? (this.isPostgres() ? 'public' : '')
  }

  private target(): { repoPath: string; clusterId: number; resourceId: number; psdcloudId?: number } {
    const ccloud = this.config?.ccloud
    if (!ccloud) throw new QueryError('CCloud 连接尚未初始化。')
    return {
      repoPath: ccloud.repoPath,
      clusterId: ccloud.clusterId,
      resourceId: ccloud.resourceId,
      ...(ccloud.psdcloudId ? { psdcloudId: ccloud.psdcloudId } : {})
    }
  }

  private run(sql: string, signal?: AbortSignal): Promise<CCloudQueryResult> {
    return ccloudQuery({
      ...this.target(),
      sql,
      dialect: this.isPostgres() ? 'postgres' : 'ccloud',
      ...(signal ? { signal } : {})
    })
  }

  async ping(): Promise<void> {
    await this.run('SELECT 1')
  }

  async useSchema(schema: string): Promise<void> {
    // CCloud quick queries are stateless: schema-qualified SQL is used where needed.
    this.currentSchema = schema
  }

  async listSchemas(): Promise<string[]> {
    if (this.isPostgres()) {
      const result = await this.run(
        `SELECT schema_name FROM information_schema.schemata ` +
        `WHERE schema_name NOT IN ('pg_catalog', 'information_schema') AND schema_name NOT LIKE 'pg_toast%' ` +
        `ORDER BY schema_name`
      )
      const col = Math.max(0, resultColumn(result, ['schema_name']))
      return result.rows.map((row) => String(row[col] ?? '').trim()).filter(Boolean)
    }
    const result = await this.run('SHOW DATABASES')
    const column = Math.max(0, resultColumn(result, ['database']))
    return result.rows
      .map((row) => String(row[column] ?? '').trim())
      .filter((name) => name && !SYSTEM_SCHEMAS.has(name.toLowerCase()))
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const target = schema || this.currentSchema
    if (this.isPostgres()) {
      const pgSchema = target || 'public'
      const result = await this.run(
        `SELECT table_name, table_type FROM information_schema.tables ` +
        `WHERE table_schema = ${sqlString(pgSchema, 'postgres')} ORDER BY table_name`
      )
      const nameIdx = Math.max(0, resultColumn(result, ['table_name']))
      const typeIdx = resultColumn(result, ['table_type'])
      return result.rows
        .map((row) => ({
          name: String(row[nameIdx] ?? '').trim(),
          type: typeIdx >= 0 ? String(row[typeIdx] ?? '') : ''
        }))
        .filter((entry) => Boolean(entry.name))
        .map((entry) => ({
          schema: pgSchema,
          name: entry.name,
          kind: /view/i.test(entry.type) ? 'view' as const : 'table' as const,
          columns: []
        }))
    }

    let rows: (string | number | boolean | null)[][] = []
    let hasType = false
    if (target) {
      let lastError: unknown = null
      let loaded = false
      try {
        const result = await this.run(`SHOW FULL TABLES FROM ${quoteIdent(target, 'mysql')}`)
        rows = result.rows
        hasType = resultColumn(result, ['table_type']) >= 0
        loaded = true
      } catch (error) {
        lastError = error
      }
      if (!loaded) {
        try {
          rows = (await this.run(`SHOW TABLES FROM ${quoteIdent(target, 'mysql')}`)).rows
          loaded = true
        } catch (error) {
          lastError = error
        }
      }
      // Never silently fall back to another database when an explicit schema failed.
      if (!loaded) {
        throw lastError instanceof Error ? lastError : new QueryError(`无法读取数据库 ${target} 的表列表。`)
      }
    } else {
      rows = (await this.run('SHOW TABLES')).rows
    }

    // Filter rows BEFORE mapping so table_type column stays aligned with table name.
    const validRows = rows.filter((row) => String(row[0] ?? '').trim().length > 0)
    return validRows.map((row) => ({
      schema: target,
      name: String(row[0] ?? '').trim(),
      kind: hasType && /view/i.test(String(row[1] ?? '')) ? 'view' as const : 'table' as const,
      columns: []
    }))
  }

  async describeTable(schema: string, table: string): Promise<ColumnInfo[]> {
    return this.describeColumns(schema || this.currentSchema, table)
  }

  private async describeColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    if (this.isPostgres()) {
      const pgSchema = schema || 'public'
      const [colRes, pkRes] = await Promise.all([
        this.run(
          `SELECT column_name, udt_name, data_type, is_nullable, column_default ` +
          `FROM information_schema.columns ` +
          `WHERE table_schema = ${sqlString(pgSchema, 'postgres')} AND table_name = ${sqlString(table, 'postgres')} ` +
          `ORDER BY ordinal_position`
        ),
        this.run(
          `SELECT a.attname AS column_name FROM pg_index i ` +
          `JOIN pg_class c ON c.oid = i.indrelid ` +
          `JOIN pg_namespace n ON n.oid = c.relnamespace ` +
          `JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey) ` +
          `WHERE n.nspname = ${sqlString(pgSchema, 'postgres')} AND c.relname = ${sqlString(table, 'postgres')} AND i.indisprimary`
        ).catch(() => ({ columns: [], rows: [], backendTruncated: false }))
      ])
      const nameIdx = resultColumn(colRes, ['column_name'])
      if (nameIdx < 0) throw new QueryError(`无法获取 PostgreSQL 表 ${table} 的字段信息。`)
      const udtIdx = resultColumn(colRes, ['udt_name'])
      const dataIdx = resultColumn(colRes, ['data_type'])
      const nullIdx = resultColumn(colRes, ['is_nullable'])
      const defIdx = resultColumn(colRes, ['column_default'])
      const pkSet = new Set(pkRes.rows.map((r) => String(r[0] ?? '').trim()).filter(Boolean))
      return colRes.rows.map((row) => {
        const name = String(row[nameIdx] ?? '').trim()
        const type = String((udtIdx >= 0 && row[udtIdx]) || (dataIdx >= 0 && row[dataIdx]) || '')
        const def = defIdx >= 0 && row[defIdx] !== null && row[defIdx] !== undefined ? String(row[defIdx]) : null
        return {
          name,
          type,
          nullable: nullIdx >= 0 ? String(row[nullIdx] ?? '').toUpperCase() === 'YES' : true,
          key: pkSet.has(name) ? 'PK' : '',
          defaultValue: def,
          autoIncrement: /nextval\(/i.test(def ?? '')
        }
      }).filter((col) => col.name)
    }

    const qualified = schema
      ? `${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}`
      : quoteIdent(table, 'mysql')
    const result = await this.run(`DESCRIBE ${qualified}`)
    const fieldIdx = resultColumn(result, ['field'])
    if (fieldIdx < 0) throw new QueryError(`DESCRIBE ${table} 未返回字段信息。`)
    const typeIdx = resultColumn(result, ['type'])
    const nullIdx = resultColumn(result, ['null'])
    const keyIdx = resultColumn(result, ['key'])
    const defaultIdx = resultColumn(result, ['default'])
    const extraIdx = resultColumn(result, ['extra'])
    const cell = (row: (string | number | boolean | null)[], idx: number): string =>
      idx >= 0 && row[idx] !== null && row[idx] !== undefined ? String(row[idx]) : ''
    return result.rows.map((row) => ({
      name: cell(row, fieldIdx),
      type: cell(row, typeIdx),
      nullable: cell(row, nullIdx).toUpperCase() === 'YES',
      key: cell(row, keyIdx).toUpperCase() === 'PRI'
        ? 'PK'
        : cell(row, keyIdx).toUpperCase() === 'UNI' ? 'UNI' : '',
      defaultValue: defaultIdx >= 0 && row[defaultIdx] !== null ? cell(row, defaultIdx) : null,
      autoIncrement: /auto_increment/i.test(cell(row, extraIdx))
    })).filter((column) => column.name)
  }

  async query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult> {
    const result = await this.run(sql, options.signal)
    const truncated = result.backendTruncated || result.rows.length > options.rowLimit
    return {
      kind: 'rows',
      columns: result.columns,
      rows: result.rows.slice(0, options.rowLimit),
      truncated
    }
  }

  async ddl(schema: string, table: string): Promise<string> {
    if (this.isPostgres()) {
      const pgSchema = schema || this.currentSchema || 'public'
      const columns = await this.describeColumns(pgSchema, table)
      if (columns.length === 0) return `-- DDL not available for ${table}`
      const lines = columns.map((column) => {
        const parts = [`  ${quoteIdent(column.name, 'postgres')} ${column.type}`]
        if (!column.nullable) parts.push('NOT NULL')
        if (column.defaultValue) parts.push(`DEFAULT ${column.defaultValue}`)
        if (column.key === 'PK') parts.push('PRIMARY KEY')
        return parts.join(' ')
      })
      return `CREATE TABLE ${quoteIdent(pgSchema, 'postgres')}.${quoteIdent(table, 'postgres')} (\n${lines.join(',\n')}\n);`
    }
    const raw = await this.run('SHOW CREATE TABLE ' + (
      schema ? `${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}` : quoteIdent(table, 'mysql')
    ))
    const ddlIdx = raw.columns.findIndex((column) => /create (table|view)/i.test(column))
    const ddl = ddlIdx >= 0 ? String(raw.rows[0]?.[ddlIdx] ?? '') : ''
    if (isDdlTruncated(ddl)) {
      throw new QueryError('CCloud CLI 截断了 SHOW CREATE TABLE 输出，无法提供完整 DDL；请使用 DESCRIBE 或只读 SQL 查看表结构。')
    }
    return ddl
  }

  async tableDetails(schema: string, table: string): Promise<TableDetails> {
    if (this.isPostgres()) {
      const pgSchema = schema || this.currentSchema || 'public'
      const result = await this.run(
        `SELECT indexname, indexdef FROM pg_indexes ` +
        `WHERE schemaname = ${sqlString(pgSchema, 'postgres')} AND tablename = ${sqlString(table, 'postgres')} ` +
        `ORDER BY indexname`
      )
      const nameIdx = Math.max(0, resultColumn(result, ['indexname']))
      const defIdx = resultColumn(result, ['indexdef'])
      const indexes: TableIndexInfo[] = result.rows.map((row) => {
        const name = String(row[nameIdx] ?? '').trim()
        const def = defIdx >= 0 ? String(row[defIdx] ?? '') : ''
        const colsMatch = /\(([^)]+)\)/.exec(def)
        const columns = (colsMatch?.[1] ?? '')
          .split(',')
          .map((part) => part.trim().replace(/^[a-zA-Z_][\w]*\./, '').replace(/"/g, ''))
          .filter(Boolean)
        return {
          name,
          columns,
          unique: /CREATE\s+UNIQUE\s+INDEX/i.test(def),
          primary: /PRIMARY KEY/i.test(def) || /_pkey$/.test(name)
        }
      }).filter((idx) => idx.name)
      return { indexes, foreignKeys: [], triggers: [], partitions: [] }
    }

    const qualified = schema
      ? `${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}`
      : quoteIdent(table, 'mysql')
    const result = await this.run(`SHOW INDEX FROM ${qualified}`)
    const keyIdx = resultColumn(result, ['key_name'])
    const columnIdx = resultColumn(result, ['column_name'])
    const uniqueIdx = resultColumn(result, ['non_unique'])
    const typeIdx = resultColumn(result, ['index_type'])
    if (keyIdx < 0 || columnIdx < 0) {
      throw new QueryError(`SHOW INDEX FROM ${table} 未返回索引信息。`)
    }
    const indexes = new Map<string, TableIndexInfo>()
    for (const row of result.rows) {
      const name = String(row[keyIdx] ?? '').trim()
      if (!name) continue
      let entry = indexes.get(name)
      if (!entry) {
        entry = {
          name,
          columns: [],
          unique: uniqueIdx >= 0 && String(row[uniqueIdx] ?? '1').trim() === '0',
          primary: name === 'PRIMARY',
          ...(typeIdx >= 0 && row[typeIdx] ? { type: String(row[typeIdx]) } : {})
        }
        indexes.set(name, entry)
      }
      const column = String(row[columnIdx] ?? '').trim()
      if (column && !entry.columns.includes(column)) entry.columns.push(column)
    }
    return { indexes: [...indexes.values()], foreignKeys: [], triggers: [], partitions: [] }
  }

  async schemaObjects(_schema: string): Promise<SchemaObjects> {
    return emptyObjects()
  }

  tableSelectSql(schema: string, table: string, limit: number, offset: number, options?: TableQueryOptions): string {
    return buildTableSelectSql(this.dialectEngine(), schema, table, {
      limit,
      offset,
      ...(options ?? {}),
      columns: options?.columns ?? []
    })
  }

  async execute(): Promise<number> {
    throw new QueryError('CCloud 快速查询为只读连接，不支持写入。')
  }

  async beginTransaction(): Promise<void> {
    throw new QueryError('CCloud 快速查询为只读连接，不支持事务。')
  }

  async commit(): Promise<void> {
    throw new QueryError('CCloud 快速查询为只读连接，不支持事务。')
  }

  async rollback(): Promise<void> {
    throw new QueryError('CCloud 快速查询为只读连接，不支持事务。')
  }

  quoteIdent(name: string): string {
    return quoteIdent(name, this.dialectEngine())
  }

  async close(): Promise<void> {
    // Stateless CLI process per query; nothing to release.
  }
}
