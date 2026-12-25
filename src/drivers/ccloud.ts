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
import type { DatabaseDriver, DdlDriverOptions, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys', 'pg_catalog'])

function resultColumn(result: CCloudQueryResult, names: string[]): number {
  return result.columns.findIndex((column) => names.includes(column.toLowerCase()))
}

/**
 * Unescapes structural literal `\r\n`, `\n`, `\r`, and `\t` returned by `ccloud-cli` inside
 * `SHOW CREATE TABLE` cells into real newlines and clean 2-space indentation, while strictly
 * preserving content inside SQL quotes (`'...'`, `"..."`, `` `...` ``) so string comments remain valid SQL.
 */
export function normalizeCCloudDdl(ddl: string): string {
  if (!ddl) return ''
  let out = ''
  let quote: string | null = null
  for (let i = 0; i < ddl.length; i++) {
    const ch = ddl[i]
    if (quote) {
      out += ch
      if (ch === '\\' && quote !== '`' && i + 1 < ddl.length) {
        out += ddl[i + 1]
        i++
        continue
      }
      if (ch === quote) {
        if (ddl[i + 1] === quote) {
          out += ddl[i + 1]
          i++
          continue
        }
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      continue
    }
    if (ch === '\\') {
      const next = ddl[i + 1]
      if (next === 'r' && ddl[i + 2] === '\\' && ddl[i + 3] === 'n') {
        out += '\n'
        i += 3
        if (ddl[i + 1] === ' ' && ddl[i + 2] && ddl[i + 2] !== ' ' && ddl[i + 2] !== '\t' && ddl[i + 2] !== ')') {
          out += '  '
          i += 1
        }
        continue
      }
      if (next === 'n' || next === 'r') {
        out += '\n'
        i += 1
        if (ddl[i + 1] === ' ' && ddl[i + 2] && ddl[i + 2] !== ' ' && ddl[i + 2] !== '\t' && ddl[i + 2] !== ')') {
          out += '  '
          i += 1
        }
        continue
      }
      if (next === 't') {
        out += '  '
        i += 1
        continue
      }
    }
    if (ch === '\r') {
      out += '\n'
      if (ddl[i + 1] === '\n') i++
      continue
    }
    if (ch === '\t') {
      out += '  '
      continue
    }
    out += ch
  }
  return out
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
  private boundDatabase = ''
  private fullMetaTables = new Set<string>()

  resolvedDatabase(): string | undefined {
    return this.boundDatabase || undefined
  }

  hasFullColumnMetadata(schema: string, table: string): boolean {
    const key = `${schema || this.currentSchema}:${table}`
    return this.fullMetaTables.has(key)
  }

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
    // CCloud MySQL-family resources are pre-bound to one single database; cross-DB queries are rejected.
    try {
      const current = await this.run('SELECT DATABASE()')
      const db = String(current.rows[0]?.[0] ?? '').trim()
      if (db && !SYSTEM_SCHEMAS.has(db.toLowerCase())) {
        this.boundDatabase = db
        return [db]
      }
    } catch { /* fall back to SHOW DATABASES if SELECT DATABASE() is unavailable */ }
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

    // CCloud MySQL-family resources are bound to one DB and reject cross-DB queries (and display names
    // in `.ccloud.yml` such as "EN5主服务" may differ from the real DB name). Always run unqualified
    // SHOW FULL TABLES / SHOW TABLES and extract the true database name from `Tables_in_<db>`.
    let result: CCloudQueryResult
    let hasType = false
    try {
      result = await this.run('SHOW FULL TABLES')
      hasType = resultColumn(result, ['table_type']) >= 0
    } catch {
      result = await this.run('SHOW TABLES')
    }
    const headerMatch = /^Tables_in_(.+)$/i.exec(result.columns[0] ?? '')
    if (headerMatch?.[1]) {
      this.boundDatabase = headerMatch[1].trim()
    }
    const resolvedSchema = this.boundDatabase || target

    // Filter rows BEFORE mapping so table_type column stays aligned with table name.
    const validRows = result.rows.filter((row) => String(row[0] ?? '').trim().length > 0)
    return validRows.map((row) => ({
      schema: resolvedSchema,
      name: String(row[0] ?? '').trim(),
      kind: hasType && /view/i.test(String(row[1] ?? '')) ? 'view' as const : 'table' as const,
      columns: []
    }))
  }

  async describeTable(schema: string, table: string): Promise<ColumnInfo[]> {
    return this.describeColumns(schema || this.currentSchema, table)
  }

  private async describeColumns(schema: string, table: string): Promise<ColumnInfo[]> {
    const metaKey = `${schema || this.currentSchema}:${table}`
    if (this.isPostgres()) {
      const pgSchema = schema || 'public'
      const [colRes, pkRes] = await Promise.all([
        this.run(
          `SELECT c.column_name, c.udt_name, c.data_type, c.is_nullable, c.column_default, d.description AS column_comment ` +
          `FROM information_schema.columns c ` +
          `LEFT JOIN pg_namespace n ON n.nspname = c.table_schema ` +
          `LEFT JOIN pg_class cls ON cls.relnamespace = n.oid AND cls.relname = c.table_name ` +
          `LEFT JOIN pg_attribute a ON a.attrelid = cls.oid AND a.attname = c.column_name AND NOT a.attisdropped ` +
          `LEFT JOIN pg_description d ON d.objoid = cls.oid AND d.objsubid = a.attnum ` +
          `WHERE c.table_schema = ${sqlString(pgSchema, 'postgres')} AND c.table_name = ${sqlString(table, 'postgres')} ` +
          `ORDER BY c.ordinal_position`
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
      const commentIdx = resultColumn(colRes, ['column_comment', 'comment', 'description'])
      const pkSet = new Set(pkRes.rows.map((r) => String(r[0] ?? '').trim()).filter(Boolean))
      if (commentIdx >= 0) this.fullMetaTables.add(metaKey)
      else this.fullMetaTables.delete(metaKey)
      return colRes.rows.map((row) => {
        const name = String(row[nameIdx] ?? '').trim()
        const type = String((udtIdx >= 0 && row[udtIdx]) || (dataIdx >= 0 && row[dataIdx]) || '')
        const def = defIdx >= 0 && row[defIdx] !== null && row[defIdx] !== undefined ? String(row[defIdx]) : null
        const comment = commentIdx >= 0 && row[commentIdx] !== null && row[commentIdx] !== undefined
          ? String(row[commentIdx]).trim()
          : ''
        return {
          name,
          type,
          nullable: nullIdx >= 0 ? String(row[nullIdx] ?? '').toUpperCase() === 'YES' : true,
          key: pkSet.has(name) ? 'PK' : '',
          ...(comment ? { comment } : {}),
          defaultValue: def,
          autoIncrement: /nextval\(/i.test(def ?? '')
        }
      }).filter((col) => col.name)
    }

    // Never qualify MySQL CCloud SHOW FULL COLUMNS / DESCRIBE with `schema`.`table` — CCloud rejects it as "禁止跨库查询".
    // Use `SHOW FULL COLUMNS FROM` (same single CLI call as DESCRIBE) so Comment & Collation are populated;
    // keep backward-compatible parsing for DESCRIBE-shaped rows and fall back to DESCRIBE if needed.
    const quotedTable = quoteIdent(table, 'mysql')
    let result: CCloudQueryResult
    try {
      result = await this.run(`SHOW FULL COLUMNS FROM ${quotedTable}`)
      if (resultColumn(result, ['field']) < 0) {
        result = await this.run(`DESCRIBE ${quotedTable}`)
      }
    } catch {
      result = await this.run(`DESCRIBE ${quotedTable}`)
    }
    const fieldIdx = resultColumn(result, ['field'])
    if (fieldIdx < 0) throw new QueryError(`SHOW FULL COLUMNS ${table} 未返回字段信息。`)
    const typeIdx = resultColumn(result, ['type'])
    const collationIdx = resultColumn(result, ['collation'])
    const nullIdx = resultColumn(result, ['null'])
    const keyIdx = resultColumn(result, ['key'])
    const defaultIdx = resultColumn(result, ['default'])
    const extraIdx = resultColumn(result, ['extra'])
    const commentIdx = resultColumn(result, ['comment'])
    if (commentIdx >= 0) this.fullMetaTables.add(metaKey)
    else this.fullMetaTables.delete(metaKey)
    const cell = (row: (string | number | boolean | null)[], idx: number): string =>
      idx >= 0 && row[idx] !== null && row[idx] !== undefined ? String(row[idx]) : ''
    const columns: ColumnInfo[] = []
    for (const row of result.rows) {
      const name = cell(row, fieldIdx).trim()
      const type = cell(row, typeIdx).trim()
      const comment = cell(row, commentIdx).trim()
      // Handle wrapped multiline comment continuation rows when ASCII output lacks inner row borders.
      if (!name && !type && !cell(row, nullIdx).trim() && comment && columns.length > 0) {
        const prev = columns[columns.length - 1]
        prev.comment = prev.comment ? `${prev.comment}\n${comment}` : comment
        continue
      }
      if (!name) continue
      const collation = cell(row, collationIdx).trim()
      const rawKey = cell(row, keyIdx).toUpperCase()
      columns.push({
        name,
        type,
        nullable: cell(row, nullIdx).toUpperCase() === 'YES',
        key: rawKey === 'PRI' ? 'PK' : rawKey === 'UNI' ? 'UNI' : rawKey === 'MUL' ? 'MUL' : '',
        ...(comment ? { comment } : {}),
        ...(collation && collation.toUpperCase() !== 'NULL' ? { collation } : {}),
        defaultValue: defaultIdx >= 0 && row[defaultIdx] !== null && row[defaultIdx] !== undefined ? cell(row, defaultIdx) : null,
        autoIncrement: /auto_increment/i.test(cell(row, extraIdx))
      })
    }
    return columns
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

  async ddl(schema: string, table: string, options?: DdlDriverOptions): Promise<string> {
    if (this.isPostgres()) {
      const pgSchema = schema || this.currentSchema || 'public'
      const columns = options?.columns?.length ? options.columns : await this.describeColumns(pgSchema, table)
      if (!options?.columns?.length && columns.length > 0) {
        options?.onDiscovered?.({ columns })
      }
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
    // Never qualify MySQL CCloud SHOW CREATE TABLE with `schema`.`table` (triggers "禁止跨库查询").
    const quotedTable = quoteIdent(table, 'mysql')
    let ddl = ''
    try {
      const raw = await this.run(`SHOW CREATE TABLE ${quotedTable}`)
      const ddlIdx = raw.columns.findIndex((column) => /create (table|view)/i.test(column))
      const rawDdl = ddlIdx >= 0 ? String(raw.rows[0]?.[ddlIdx] ?? '') : ''
      ddl = normalizeCCloudDdl(rawDdl)
    } catch {
      ddl = ''
    }
    // Only fall back to DESCRIBE + SHOW INDEX when SHOW CREATE TABLE is actually truncated/incomplete or fails.
    if (!isDdlTruncated(ddl)) {
      return ddl
    }
    // Reconstruct full DDL via DESCRIBE + SHOW INDEX: reuse any pre-cached metadata and run missing ones in parallel.
    try {
      const hasCachedColumns = Boolean(options?.columns?.length)
      const hasCachedDetails = Boolean(options?.details)
      const [columns, details] = await Promise.all([
        hasCachedColumns ? Promise.resolve(options!.columns!) : this.describeColumns('', table),
        hasCachedDetails
          ? Promise.resolve(options!.details!)
          : this.tableDetails('', table).catch(() => ({
              indexes: [], foreignKeys: [], triggers: [], partitions: []
            }))
      ])
      if (columns.length > 0) {
        if (!hasCachedColumns || !hasCachedDetails) {
          options?.onDiscovered?.({
            ...(!hasCachedColumns ? { columns } : {}),
            ...(!hasCachedDetails ? { details } : {})
          })
        }
        const lines = columns.map((column) => {
          const parts = [`  ${quoteIdent(column.name, 'mysql')} ${column.type || 'text'}`]
          if (!column.nullable) parts.push('NOT NULL')
          if (column.defaultValue !== null && column.defaultValue !== undefined) {
            const def = column.defaultValue
            parts.push(
              /^(?:CURRENT_TIMESTAMP(?:\(\d*\))?|NULL)$/i.test(def)
                ? `DEFAULT ${def}`
                : `DEFAULT ${sqlString(def, 'mysql')}`
            )
          }
          if (column.autoIncrement) parts.push('AUTO_INCREMENT')
          if (column.comment) parts.push(`COMMENT ${sqlString(column.comment, 'mysql')}`)
          return parts.join(' ')
        })
        const pkCols = details.indexes.find((idx) => idx.primary)?.columns
          ?? columns.filter((col) => col.key === 'PK').map((col) => col.name)
        if (pkCols.length > 0) {
          lines.push(`  PRIMARY KEY (${pkCols.map((c) => quoteIdent(c, 'mysql')).join(', ')})`)
        }
        for (const idx of details.indexes) {
          if (idx.primary || idx.columns.length === 0) continue
          const kind = idx.unique ? 'UNIQUE KEY' : 'KEY'
          lines.push(`  ${kind} ${quoteIdent(idx.name, 'mysql')} (${idx.columns.map((c) => quoteIdent(c, 'mysql')).join(', ')})`)
        }
        return `-- 注意：CCloud CLI 截断了 SHOW CREATE TABLE 输出，以下结构由 DESCRIBE 与 SHOW INDEX 还原（不含表注释/外键/存储引擎选项）\nCREATE TABLE ${quotedTable} (\n${lines.join(',\n')}\n);`
      }
    } catch { /* fall through to explicit truncation error */ }
    throw new QueryError('CCloud CLI 截断了 SHOW CREATE TABLE 输出，无法提供完整 DDL；请使用 DESCRIBE 或只读 SQL 查看表结构。')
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
        const methodMatch = /\bUSING\s+([a-zA-Z0-9_]+)/i.exec(def)
        const columns = (colsMatch?.[1] ?? '')
          .split(',')
          .map((part) => part.trim().replace(/^[a-zA-Z_][\w]*\./, '').replace(/"/g, ''))
          .filter(Boolean)
        return {
          name,
          columns,
          unique: /CREATE\s+UNIQUE\s+INDEX/i.test(def),
          primary: /PRIMARY KEY/i.test(def) || /_pkey$/.test(name),
          ...(methodMatch?.[1] ? { type: methodMatch[1].toUpperCase() } : {})
        }
      }).filter((idx) => idx.name)
      return { indexes, foreignKeys: [], triggers: [], partitions: [] }
    }

    // Never qualify MySQL CCloud SHOW INDEX with `schema`.`table` — CCloud rejects it as "禁止跨库查询".
    const result = await this.run(`SHOW INDEX FROM ${quoteIdent(table, 'mysql')}`)
    const keyIdx = resultColumn(result, ['key_name'])
    const columnIdx = resultColumn(result, ['column_name'])
    const seqIdx = resultColumn(result, ['seq_in_index'])
    const subPartIdx = resultColumn(result, ['sub_part'])
    const uniqueIdx = resultColumn(result, ['non_unique'])
    const typeIdx = resultColumn(result, ['index_type'])
    const indexCommentIdx = resultColumn(result, ['index_comment'])
    const commentIdx = resultColumn(result, ['comment'])
    if (keyIdx < 0 || columnIdx < 0) {
      throw new QueryError(`SHOW INDEX FROM ${table} 未返回索引信息。`)
    }
    type RawIndexGroup = {
      entry: TableIndexInfo
      orderedCols: Array<{ seq: number; order: number; name: string; subPart?: number }>
    }
    const groups = new Map<string, RawIndexGroup>()
    result.rows.forEach((row, rowIndex) => {
      const name = String(row[keyIdx] ?? '').trim()
      if (!name) return
      let group = groups.get(name)
      const rawIndexComment = indexCommentIdx >= 0 && row[indexCommentIdx] !== null && row[indexCommentIdx] !== undefined
        ? String(row[indexCommentIdx]).trim()
        : ''
      const rawFallbackComment = commentIdx >= 0 && row[commentIdx] !== null && row[commentIdx] !== undefined
        ? String(row[commentIdx]).trim()
        : ''
      const comment = rawIndexComment || (rawFallbackComment && rawFallbackComment.toLowerCase() !== 'disabled' ? rawFallbackComment : '')
      if (!group) {
        const entry: TableIndexInfo = {
          name,
          columns: [],
          unique: uniqueIdx >= 0 && String(row[uniqueIdx] ?? '1').trim() === '0',
          primary: name === 'PRIMARY',
          ...(typeIdx >= 0 && row[typeIdx] ? { type: String(row[typeIdx]).trim() } : {}),
          ...(comment ? { comment } : {})
        }
        group = { entry, orderedCols: [] }
        groups.set(name, group)
      } else if (comment && !group.entry.comment) {
        group.entry.comment = comment
      }
      const column = String(row[columnIdx] ?? '').trim()
      if (!column) return
      const seqNum = seqIdx >= 0 ? Number(row[seqIdx]) : Number.NaN
      const seq = Number.isFinite(seqNum) ? seqNum : rowIndex + 1
      const subPartNum = subPartIdx >= 0 && row[subPartIdx] !== null && row[subPartIdx] !== ''
        ? Number(row[subPartIdx])
        : Number.NaN
      const subPart = Number.isFinite(subPartNum) && subPartNum > 0 ? Math.floor(subPartNum) : undefined
      group.orderedCols.push({ seq, order: rowIndex, name: column, ...(subPart ? { subPart } : {}) })
    })
    const indexes: TableIndexInfo[] = []
    for (const { entry, orderedCols } of groups.values()) {
      orderedCols.sort((a, b) => a.seq - b.seq || a.order - b.order)
      const parts: Record<string, number> = {}
      for (const col of orderedCols) {
        if (!entry.columns.includes(col.name)) entry.columns.push(col.name)
        if (col.subPart) parts[col.name] = col.subPart
      }
      if (Object.keys(parts).length > 0) entry.columnParts = parts
      indexes.push(entry)
    }
    return { indexes, foreignKeys: [], triggers: [], partitions: [] }
  }

  async schemaObjects(_schema: string): Promise<SchemaObjects> {
    return emptyObjects()
  }

  tableSelectSql(schema: string, table: string, limit: number, offset: number, options?: TableQueryOptions): string {
    // CCloud MySQL-family rejects `schema`.`table` with "禁止跨库查询"; keep schema only for PostgreSQL.
    const effectiveSchema = this.isPostgres() ? schema : ''
    return buildTableSelectSql(this.dialectEngine(), effectiveSchema, table, {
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
