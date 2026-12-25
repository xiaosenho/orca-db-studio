// SQL safety (read-only enforcement), identifier quoting and payload capping.
import type { Cell, Engine, QueryResult } from './protocol'

export type RawQueryResult = {
  kind: 'rows' | 'write' | 'ok'
  columns: string[]
  rows: unknown[][]
  rowsAffected?: number
  truncated?: boolean
}

export class QueryError extends Error {}

const MAX_PAYLOAD_BYTES = 650 * 1024
const MAX_CELL_CHARS = 1000
const MAX_COLUMNS = 60
const READ_KEYWORDS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH', 'VALUES'])
const SAFE_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo',
  'foreign_key_list', 'database_list', 'user_version', 'schema_version', 'collation_list',
  'compile_options', 'function_list', 'integrity_check', 'quick_check', 'module_list'
])
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|ATTACH|DETACH|VACUUM|REINDEX|COPY|LOAD|CALL|DO|SET|PRAGMA|BEGIN|COMMIT|ROLLBACK|LOCK)\b/i

/** Replaces comments and string-literal bodies with spaces/quotes so keyword checks are safe. */
export function sanitizeSql(sql: string): string {
  let out = ''
  let i = 0
  const n = sql.length
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < n) {
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i++
          break
        }
        if (quote !== '`' && sql[i] === '\\') { i += 2; continue }
        i++
      }
      out += quote + quote
      continue
    }
    if (ch === '$' && next === '$') {
      const tag = '$$'
      i += 2
      while (i < n && sql.slice(i, i + 2) !== tag) i++
      i += 2
      out += "''"
      continue
    }
    out += ch
    i++
  }
  return out
}

export function hasMultipleStatements(sql: string): boolean {
  const clean = sanitizeSql(sql)
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === ';' && clean.slice(i + 1).trim().length > 0) return true
  }
  return false
}

export function firstKeyword(sql: string): string {
  const match = sanitizeSql(sql).trimStart().match(/^([A-Za-z_]+)/)
  return match ? match[1].toUpperCase() : ''
}

/** Throws QueryError when a read-only connection is asked to run a non-read statement. */
export function assertReadOnlyStatement(sql: string, readOnly: boolean): void {
  if (!readOnly) return
  if (!sql.trim()) throw new QueryError('SQL statement is empty.')
  const clean = sanitizeSql(sql).trim().replace(/;+\s*$/, '')
  if (hasMultipleStatements(clean)) {
    throw new QueryError('Read-only connections allow a single read statement at a time.')
  }
  const keyword = firstKeyword(clean)
  if (keyword === 'PRAGMA') {
    const name = clean.slice(6).trim().split(/[\s(=]/)[0].toLowerCase()
    if (!SAFE_PRAGMAS.has(name) || clean.includes('=')) {
      throw new QueryError('Write PRAGMA statements are not allowed on read-only connections.')
    }
    return
  }
  if (!READ_KEYWORDS.has(keyword)) {
    throw new QueryError(`Read-only connections reject ${keyword || 'this'} statements.`)
  }
  // CTEs can contain INSERT / UPDATE / DELETE / MERGE, so scan the whole statement.
  if (keyword === 'WITH' && WRITE_KEYWORDS.test(clean)) {
    throw new QueryError('Data-modifying statements are not allowed on read-only connections.')
  }
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(clean) ||
      /\bFOR\s+(UPDATE|SHARE)\b/i.test(clean) ||
      /\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(clean)) {
    throw new QueryError('Locking or file-writing statements are not allowed on read-only connections.')
  }
}

/** Adds LIMIT to simple SELECTs so large tables are not fully buffered by pg/mysql2. */
export function boundedSql(sql: string, limit: number): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '')
  if (firstKeyword(trimmed) !== 'SELECT') return trimmed
  if (/\bLIMIT\b/i.test(trimmed) || /\bUNION\b/i.test(trimmed) ||
      /\bFOR\s+(UPDATE|SHARE)\b/i.test(trimmed) || /\bINTO\b/i.test(trimmed)) return trimmed
  return `${trimmed} LIMIT ${Math.max(1, Math.floor(limit))}`
}

export function quoteIdent(name: string, engine: Engine): string {
  if (!name || name.includes('\0')) throw new QueryError('Invalid SQL identifier.')
  if (engine === 'mysql' || engine === 'ccloud') return '`' + name.replace(/`/g, '``') + '`'
  return '"' + name.replace(/"/g, '""') + '"'
}

export function quoteTable(schema: string, table: string, engine: Engine): string {
  return `${quoteIdent(schema, engine)}.${quoteIdent(table, engine)}`
}

export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'boolean' || typeof value === 'number') return value
  if (typeof value === 'string') {
    return value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) + '…' : value
  }
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return `<binary ${value.byteLength} bytes>`
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value) ?? String(value)
      return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) + '…' : text
    } catch {
      return '<unserializable>'
    }
  }
  return String(value)
}

/** Cuts a raw result down to a compact JSON payload safely below Orca's 1 MiB response cap. */
export function normalizeResult(raw: RawQueryResult, durationMs: number, options?: {
  limit?: number
  offset?: number
  columnTypes?: string[]
}): QueryResult {
  const seen = new Map<string, number>()
  const columns = raw.columns.slice(0, MAX_COLUMNS).map((col) => {
    const base = String(col ?? '').slice(0, 120) || '(unnamed)'
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count === 0 ? base : `${base}.${count}`
  })
  let notice: string | undefined
  if (raw.columns.length > MAX_COLUMNS) notice = `Showing first ${MAX_COLUMNS} of ${raw.columns.length} columns.`

  const rows: Cell[][] = []
  let bytes = JSON.stringify({ columns }).length + 64
  let truncated = Boolean(raw.truncated)
  for (const row of raw.rows) {
    const cells = row.slice(0, columns.length).map(toCell)
    const size = JSON.stringify(cells).length + 1
    if (bytes + size > MAX_PAYLOAD_BYTES) {
      truncated = true
      notice = 'Result truncated to stay within the panel payload limit.'
      break
    }
    bytes += size
    rows.push(cells)
  }

  return {
    kind: raw.kind,
    columns,
    rows,
    rowCount: rows.length,
    ...(raw.rowsAffected !== undefined ? { rowsAffected: raw.rowsAffected } : {}),
    durationMs,
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
    ...(options?.offset !== undefined ? { offset: options.offset } : {}),
    ...(options?.columnTypes ? { columnTypes: options.columnTypes.slice(0, columns.length) } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(notice ? { notice } : {})
  }
}
