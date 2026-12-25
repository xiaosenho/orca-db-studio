// Read-only CCloud quick-query driver executed through the local `ccloud-cli` binary.
import { ccloudQuery, type CCloudQueryResult } from '../ccloud'
import type {
  ColumnInfo,
  SchemaObjects,
  TableDetails,
  TableIndexInfo,
  TableInfo
} from '../protocol'
import { QueryError, quoteIdent } from '../query'
import { buildTableSelectSql } from '../sqlgen'
import type { RawQueryResult } from '../query'
import type { DatabaseDriver, DriverConfig, QueryDriverOptions, TableQueryOptions } from './types'

const SYSTEM_SCHEMAS = new Set(['information_schema', 'mysql', 'performance_schema', 'sys'])
const MAX_DESCRIBE_TABLES = 60
const DESCRIBE_CONCURRENCY = 6

async function mapWithConcurrency<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++]
      await fn(item)
    }
  })
  await Promise.all(workers)
}

function resultColumn(result: CCloudQueryResult, names: string[]): number {
  return result.columns.findIndex((column) => names.includes(column.toLowerCase()))
}

/** CCloud CLI truncates wide cell values (e.g. SHOW CREATE TABLE) to ~67 chars. */
function truncatedWideCell(tableText: string): boolean {
  return /\+[-]{60,}\+/.test(tableText)
}

function emptyObjects(): SchemaObjects {
  return { procedures: [], functions: [], triggers: [], events: [] }
}

export class CCloudDriver implements DatabaseDriver {
  readonly engine = 'ccloud' as const
  private config: DriverConfig | null = null
  private currentSchema = ''

  async connect(config: DriverConfig): Promise<void> {
    if (config.engine !== 'ccloud' || !config.ccloud) {
      throw new QueryError('CCloud 连接缺少仓库或资源信息，请从 CCloud 资源列表重新连接。')
    }
    this.config = config
    this.currentSchema = config.database ?? ''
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

  private run(sql: string): Promise<CCloudQueryResult> {
    return ccloudQuery({ ...this.target(), sql })
  }

  async ping(): Promise<void> {
    await this.run('SELECT 1')
  }

  async useSchema(schema: string): Promise<void> {
    // CCloud quick queries are stateless: schema-qualified SQL is used where needed.
    this.currentSchema = schema
  }

  async listSchemas(): Promise<string[]> {
    const result = await this.run('SHOW DATABASES')
    const column = Math.max(0, resultColumn(result, ['database']))
    return result.rows
      .map((row) => String(row[column] ?? '').trim())
      .filter((name) => name && !SYSTEM_SCHEMAS.has(name.toLowerCase()))
  }

  async listTables(schema: string): Promise<TableInfo[]> {
    const target = schema || this.currentSchema
    let rows: (string | number | boolean | null)[][] = []
    let hasType = false
    let loaded = false
    if (target) {
      try {
        const result = await this.run(`SHOW FULL TABLES FROM ${quoteIdent(target, 'mysql')}`)
        rows = result.rows
        hasType = resultColumn(result, ['table_type']) >= 0
        loaded = true
      } catch { /* try SHOW TABLES FROM */ }
      if (!loaded) {
        try {
          rows = (await this.run(`SHOW TABLES FROM ${quoteIdent(target, 'mysql')}`)).rows
          loaded = true
        } catch { /* fall back to the resource's default database */ }
      }
    }
    if (!loaded) {
      rows = (await this.run('SHOW TABLES')).rows
    }
    const tables: TableInfo[] = rows
      .map((row) => String(row[0] ?? '').trim())
      .filter(Boolean)
      .map((name, index) => ({
        schema: target,
        name,
        kind: hasType && /view/i.test(String(rows[index][1] ?? '')) ? 'view' as const : 'table' as const,
        columns: []
      }))
    const described = tables.slice(0, MAX_DESCRIBE_TABLES)
    await mapWithConcurrency(described, DESCRIBE_CONCURRENCY, async (table) => {
      try {
        table.columns = await this.describeColumns(target, table.name)
      } catch {
        // Metadata unavailable for this table; browsing still works via SELECT *.
      }
    })
    return tables
  }

  private async describeColumns(schema: string, table: string): Promise<ColumnInfo[]> {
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
    const result = await this.run(sql)
    const truncated = result.backendTruncated || result.rows.length > options.rowLimit
    return {
      kind: 'rows',
      columns: result.columns,
      rows: result.rows.slice(0, options.rowLimit),
      truncated
    }
  }

  async ddl(schema: string, table: string): Promise<string> {
    const raw = await this.run('SHOW CREATE TABLE ' + (
      schema ? `${quoteIdent(schema, 'mysql')}.${quoteIdent(table, 'mysql')}` : quoteIdent(table, 'mysql')
    ))
    const ddlIdx = raw.columns.findIndex((column) => /create (table|view)/i.test(column))
    const ddl = ddlIdx >= 0 ? String(raw.rows[0]?.[ddlIdx] ?? '') : ''
    const looksComplete = /CREATE\s+(?:TABLE|VIEW)/i.test(ddl) && /[;)]\s*$/.test(ddl)
    if (!looksComplete || truncatedWideCell(raw.rawResult ?? '')) {
      throw new QueryError('CCloud CLI 会截断 SHOW CREATE TABLE 输出，无法提供完整 DDL；请使用 DESCRIBE 或只读 SQL 查看表结构。')
    }
    return ddl
  }

  async tableDetails(schema: string, table: string): Promise<TableDetails> {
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
    return buildTableSelectSql('mysql', schema, table, {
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
    return quoteIdent(name, 'mysql')
  }

  async close(): Promise<void> {
    // Stateless CLI process per query; nothing to release.
  }
}
