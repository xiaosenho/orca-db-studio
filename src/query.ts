// SQL safety (read-only enforcement), identifier quoting, error/history sanitization and payload capping.
import type { Cell, Engine, QueryResult } from './protocol'

export type SqlDialect = Engine | 'standard'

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
const EXPLAIN_READ_TARGETS = new Set(['SELECT', 'WITH', 'VALUES', 'TABLE', 'SHOW'])
const SAFE_PRAGMAS = new Set([
  'table_info', 'table_xinfo', 'table_list', 'index_list', 'index_info', 'index_xinfo',
  'foreign_key_list', 'database_list', 'user_version', 'schema_version', 'collation_list',
  'compile_options', 'function_list', 'integrity_check', 'quick_check', 'module_list'
])
const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|REPLACE|MERGE|GRANT|REVOKE|ATTACH|DETACH|VACUUM|REINDEX|COPY|LOAD|CALL|DO|SET|PRAGMA|BEGIN|COMMIT|ROLLBACK|LOCK|EXECUTE|PREPARE|DEALLOCATE|RENAME|FLUSH|RESET|PURGE|KILL|SHUTDOWN|INSTALL|UNINSTALL|OPTIMIZE|REPAIR|IMPORT)\b/i
const LOCKING_OR_FILE_PATTERN = /\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bFOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i

function isMysqlLike(dialect: SqlDialect): boolean {
  return dialect === 'mysql' || dialect === 'ccloud'
}

function isPostgresLike(dialect: SqlDialect): boolean {
  return dialect === 'postgres' || dialect === 'standard'
}

function readDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null
  if (sql[index + 1] === '$') return '$$'
  const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(sql.slice(index))
  return match ? match[0] : null
}

/** Returns true when the SQL contains a MySQL executable conditional comment (`/*!...` + `* /`). */
export function hasExecutableComment(sql: string, dialect: SqlDialect = 'standard'): boolean {
  let i = 0
  const n = sql.length
  const mysql = isMysqlLike(dialect)
  const pg = isPostgresLike(dialect)
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
    if (ch === '-' && next === '-' && (i + 2 === n || /\s/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== '\n') i++
      continue
    }
    if (mysql && ch === '#') {
      while (i < n && sql[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      if (sql[i + 2] === '!') return true
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      const prev = i > 0 ? sql[i - 1] : ''
      const prevPrev = i > 1 ? sql[i - 2] : ''
      const pgEscape = pg && quote === "'" && (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(prevPrev)
      const allowBackslash = (mysql && quote !== '`') || pgEscape
      i++
      while (i < n) {
        if (allowBackslash && sql[i] === '\\') { i += 2; continue }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    if (pg && ch === '$') {
      const tag = readDollarTag(sql, i)
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? n : end + tag.length
        continue
      }
    }
    i++
  }
  return false
}

/**
 * Replaces comments and string-literal bodies with spaces/empty quotes so keyword & multi-statement
 * checks cannot be bypassed.
 *
 * Security guarantees:
 * - PG/SQLite standard strings do NOT treat `\` as an escape character (only PG `E'...'` does).
 * - PostgreSQL tagged dollar quotes (`$tag$...$tag$`) and `$$...$$` are handled.
 * - `--` is only a comment when followed by whitespace or end-of-input (fixes `SELECT 1--1; DROP TABLE t`).
 * - MySQL `#` line comments are supported for MySQL/CCloud dialects.
 * - MySQL executable conditional comments (`/*!...` / `/*!50000 ...`) are EXPANDED into visible SQL
 *   rather than silently stripped, so hidden write keywords or stacked statements are always caught.
 */
export function sanitizeSql(sql: string, dialect: SqlDialect = 'standard'): string {
  let out = ''
  let i = 0
  const n = sql.length
  const mysql = isMysqlLike(dialect)
  const pg = isPostgresLike(dialect)
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
    // `--` is only a line comment when followed by whitespace or EOF.
    if (ch === '-' && next === '-' && (i + 2 === n || /\s/.test(sql[i + 2]))) {
      while (i < n && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (mysql && ch === '#') {
      while (i < n && sql[i] !== '\n') i++
      out += ' '
      continue
    }
    if (ch === '/' && next === '*') {
      if (sql[i + 2] === '!') {
        // Expand executable conditional comment body so keywords inside are scanned.
        i += 3
        while (i < n && /[0-9]/.test(sql[i])) i++
        const end = sql.indexOf('*/', i)
        const inner = end < 0 ? sql.slice(i) : sql.slice(i, end)
        out += ' ' + sanitizeSql(inner, dialect) + ' '
        i = end < 0 ? n : end + 2
        continue
      }
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i = i < n ? i + 2 : n
      out += ' '
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      const prev = i > 0 ? sql[i - 1] : ''
      const prevPrev = i > 1 ? sql[i - 2] : ''
      const pgEscape = pg && quote === "'" && (prev === 'E' || prev === 'e') && !/[A-Za-z0-9_$]/.test(prevPrev)
      const allowBackslash = (mysql && quote !== '`') || pgEscape
      i++
      while (i < n) {
        if (allowBackslash && sql[i] === '\\') { i += 2; continue }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) { i += 2; continue }
          i++
          break
        }
        i++
      }
      out += quote + quote
      continue
    }
    if (pg && ch === '$') {
      const tag = readDollarTag(sql, i)
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end < 0 ? n : end + tag.length
        out += "''"
        continue
      }
    }
    out += ch
    i++
  }
  return out
}

export function hasMultipleStatements(sql: string, dialect: SqlDialect = 'standard'): boolean {
  const clean = sanitizeSql(sql, dialect)
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === ';' && clean.slice(i + 1).trim().length > 0) return true
  }
  return false
}

export function firstKeyword(sql: string, dialect: SqlDialect = 'standard'): string {
  const match = sanitizeSql(sql, dialect).trimStart().match(/^([A-Za-z_]+)/)
  return match ? match[1].toUpperCase() : ''
}

/** Strips EXPLAIN header and options (ANALYZE, VERBOSE, FORMAT=..., ( ... )) to inspect the target statement. */
function explainInnerStatement(clean: string): string {
  let rest = clean.replace(/^EXPLAIN\b/i, '').trimStart()
  // PostgreSQL parenthesized options: EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT ...
  if (rest.startsWith('(')) {
    let depth = 0
    let idx = 0
    while (idx < rest.length) {
      if (rest[idx] === '(') depth++
      else if (rest[idx] === ')') {
        depth--
        if (depth === 0) { idx++; break }
      }
      idx++
    }
    rest = rest.slice(idx).trimStart()
  }
  // Unparenthesized EXPLAIN modifiers (MySQL/PG/SQLite: QUERY PLAN, ANALYZE, VERBOSE, EXTENDED, PARTITIONS, FORMAT=...)
  let changed = true
  while (changed) {
    changed = false
    const mod = rest.match(/^(?:QUERY\s+PLAN|ANALYZE|ANALYSE|VERBOSE|EXTENDED|PARTITIONS|FORMAT\s*=\s*[A-Za-z_]+|FOR\s+CONNECTION\s+\d+)\b/i)
    if (mod) {
      rest = rest.slice(mod[0].length).trimStart()
      changed = true
    }
  }
  return rest
}

/** Returns true if a single SQL statement is read-only under the given dialect. */
export function isReadOnlyStatement(sql: string, dialect: SqlDialect = 'standard'): boolean {
  try {
    assertReadOnlyStatement(sql, true, dialect)
    return true
  } catch {
    return false
  }
}

/** Throws QueryError when a read-only connection is asked to run a non-read statement. */
export function assertReadOnlyStatement(sql: string, readOnly: boolean, dialect: SqlDialect = 'standard'): void {
  if (!readOnly) return
  if (!sql.trim()) throw new QueryError('SQL statement is empty.')
  if (hasExecutableComment(sql, dialect)) {
    throw new QueryError('Read-only connections reject executable conditional comments (/*!...*/).')
  }
  if (hasMultipleStatements(sql, dialect)) {
    throw new QueryError('Read-only connections allow a single read statement at a time.')
  }
  const clean = sanitizeSql(sql, dialect).trim().replace(/;+\s*$/, '')
  if (hasMultipleStatements(clean, dialect)) {
    throw new QueryError('Read-only connections allow a single read statement at a time.')
  }
  const keyword = firstKeyword(clean, dialect)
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
  if (keyword === 'EXPLAIN') {
    if (WRITE_KEYWORDS.test(clean)) {
      throw new QueryError('Read-only connections reject EXPLAIN on write or DDL statements.')
    }
    const inner = explainInnerStatement(clean)
    const innerKeyword = firstKeyword(inner, dialect)
    if (!EXPLAIN_READ_TARGETS.has(innerKeyword)) {
      throw new QueryError(`Read-only connections reject EXPLAIN ${innerKeyword || 'this'} statements.`)
    }
    if (LOCKING_OR_FILE_PATTERN.test(inner)) {
      throw new QueryError('Locking or file-writing statements are not allowed on read-only connections.')
    }
    return
  }
  // CTEs can contain INSERT / UPDATE / DELETE / MERGE, so scan the whole statement.
  if (keyword === 'WITH' && WRITE_KEYWORDS.test(clean)) {
    throw new QueryError('Data-modifying statements are not allowed on read-only connections.')
  }
  if (keyword === 'SELECT' && /\bINTO\s+(?:TEMP|TEMPORARY|UNLOGGED|TABLE)\b/i.test(clean)) {
    throw new QueryError('SELECT INTO table creation is not allowed on read-only connections.')
  }
  if (LOCKING_OR_FILE_PATTERN.test(clean)) {
    throw new QueryError('Locking or file-writing statements are not allowed on read-only connections.')
  }
}

function endsWithOpenLineComment(sql: string, dialect: SqlDialect): boolean {
  const lastNewline = sql.lastIndexOf('\n')
  const tail = lastNewline < 0 ? sql : sql.slice(lastNewline + 1)
  // Re-scan just the final line with dialect awareness to see if it ends inside `-- ` or `#`.
  const mysql = isMysqlLike(dialect)
  const pg = isPostgresLike(dialect)
  let i = 0
  const n = tail.length
  while (i < n) {
    const ch = tail[i]
    const next = tail[i + 1]
    if (ch === '-' && next === '-' && (i + 2 === n || /\s/.test(tail[i + 2]))) return true
    if (mysql && ch === '#') return true
    if (ch === '/' && next === '*') {
      const end = tail.indexOf('*/', i + 2)
      if (end < 0) return false
      i = end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      const prev = i > 0 ? tail[i - 1] : ''
      const pgEscape = pg && quote === "'" && (prev === 'E' || prev === 'e')
      const allowBackslash = (mysql && quote !== '`') || pgEscape
      i++
      while (i < n) {
        if (allowBackslash && tail[i] === '\\') { i += 2; continue }
        if (tail[i] === quote) {
          if (tail[i + 1] === quote) { i += 2; continue }
          i++
          break
        }
        i++
      }
      continue
    }
    i++
  }
  return false
}

/** Adds LIMIT to simple SELECTs so large tables are not fully buffered by pg/mysql2. */
export function boundedSql(sql: string, limit: number, dialect: SqlDialect = 'standard'): string {
  const trimmed = sql.trim().replace(/;+\s*$/, '')
  const clean = sanitizeSql(trimmed, dialect)
  if (firstKeyword(clean, dialect) !== 'SELECT') return trimmed
  if (/\bLIMIT\b/i.test(clean) || /\bFETCH\s+(?:FIRST|NEXT)\b/i.test(clean) ||
      /\b(?:UNION|INTERSECT|EXCEPT)\b/i.test(clean) ||
      /\bFOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i.test(clean) ||
      /\bINTO\b/i.test(clean)) {
    return trimmed
  }
  const sep = endsWithOpenLineComment(trimmed, dialect) ? '\n' : ' '
  return `${trimmed}${sep}LIMIT ${Math.max(1, Math.floor(limit))}`
}

export function quoteIdent(name: string, engine: Engine): string {
  if (!name || name.includes('\0')) throw new QueryError('Invalid SQL identifier.')
  if (engine === 'mysql' || engine === 'ccloud') return '`' + name.replace(/`/g, '``') + '`'
  return '"' + name.replace(/"/g, '""') + '"'
}

export function quoteTable(schema: string, table: string, engine: Engine): string {
  return `${quoteIdent(schema, engine)}.${quoteIdent(table, engine)}`
}

/** Strips sensitive credentials/tokens from error messages before returning to the panel or logs. */
export function sanitizeErrorMessage(error: unknown, secrets: string[] = []): string {
  let text = error instanceof Error ? error.message : String(error)
  for (const secret of secrets) {
    if (secret && secret.length >= 2) {
      text = text.split(secret).join('***')
    }
  }
  text = text
    .replace(/(https?|mysql2?|postgres(?:ql)?|redis):\/\/([^:@/\s]+):([^@/\s]+)@/gi, '$1://$2:***@')
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token)\s*([=:])\s*('[^']*'|"[^"]*"|\S+)/gi, '$1$2***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***')
  return text.slice(0, 600) || 'Unknown database error.'
}

/** Redacts inline credentials from SQL statements before saving to query history. */
export function sanitizeSqlForHistory(sql: string): string {
  return sql
    .replace(/\b(IDENTIFIED\s+(?:WITH\s+\S+\s+)?BY)\s+'(?:''|[^'])*'/gi, "$1 '***'")
    .replace(/\b(PASSWORD)\s*(?:=\s*)?'(?:''|[^'])*'/gi, "$1 '***'")
    .replace(/\b(SECRET|TOKEN)\s*=\s*'(?:''|[^'])*'/gi, "$1='***'")
    .slice(0, 4000)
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
  columnInfos?: import('./protocol').ColumnInfo[]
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
    ...(options?.columnInfos ? { columnInfos: options.columnInfos.slice(0, columns.length) } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(notice ? { notice } : {})
  }
}
