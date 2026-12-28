// Browser- and worker-safe helpers for CCloud database change pipeline flows.
// Zero node:* imports, zero hardcoded internal domains or URLs.

export type CCloudSqlDialect = 'ccloud' | 'mysql' | 'postgres' | 'sqlite' | 'standard'

export const CCLOUD_DB_CHANGE_ENGINES = ['MySQL', 'Oceanbase', 'PolarDB'] as const
export type CCloudDbChangeEngine = (typeof CCLOUD_DB_CHANGE_ENGINES)[number]

const CCLOUD_DB_CHANGE_ENGINE_MAP: Record<string, CCloudDbChangeEngine> = {
  mysql: 'MySQL',
  oceanbase: 'Oceanbase',
  polardb: 'PolarDB'
}

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/
const WRITE_VERB_SET = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'ALTER',
  'CREATE',
  'DROP',
  'TRUNCATE',
  'REPLACE'
])
const EMBEDDED_WRITE_RE = /\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|TRUNCATE|REPLACE(?!\s*\())\b/i
const CREATE_INDEX_RE = /\bCREATE\s+(?:UNIQUE\s+|FULLTEXT\s+|SPATIAL\s+)?INDEX\b/i
const MAX_DB_CHANGE_SQL_LENGTH = 1_048_576
const MAX_VERIFY_STEP_LENGTH = 1000

function isMysqlLike(dialect: CCloudSqlDialect): boolean {
  return dialect === 'mysql' || dialect === 'ccloud'
}

function isPostgresLike(dialect: CCloudSqlDialect): boolean {
  return dialect === 'postgres' || dialect === 'standard'
}

function readDollarTag(sql: string, index: number): string | null {
  if (sql[index] !== '$') return null
  if (sql[index + 1] === '$') return '$$'
  const match = /^\$[A-Za-z_][A-Za-z0-9_]*\$/.exec(sql.slice(index))
  return match ? match[0] : null
}

/**
 * Strips comments and string-literal bodies while expanding MySQL executable conditional comments
 * (`/*!...* /`) so write SQL and CREATE INDEX detection cannot be bypassed or fooled by literals.
 */
export function stripSqlCommentsAndLiterals(
  sql: string,
  dialect: CCloudSqlDialect = 'ccloud'
): string {
  if (!sql) return ''
  let out = ''
  let i = 0
  const n = sql.length
  const mysql = isMysqlLike(dialect)
  const pg = isPostgresLike(dialect)
  while (i < n) {
    const ch = sql[i]
    const next = sql[i + 1]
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
        i += 3
        while (i < n && /[0-9]/.test(sql[i])) i++
        const end = sql.indexOf('*/', i)
        const inner = end < 0 ? sql.slice(i) : sql.slice(i, end)
        out += ' ' + stripSqlCommentsAndLiterals(inner, dialect) + ' '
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

export type WriteSqlDetection = {
  isWrite: boolean
  keyword: string | null
}

/** Extracts inner SQL bodies from MySQL executable conditional comments (`/*!...* /`). */
function extractExecutableComments(sql: string, dialect: CCloudSqlDialect): string[] {
  const bodies: string[] = []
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
      if (sql[i + 2] === '!') {
        i += 3
        while (i < n && /[0-9]/.test(sql[i])) i++
        const end = sql.indexOf('*/', i)
        const inner = end < 0 ? sql.slice(i) : sql.slice(i, end)
        bodies.push(inner)
        i = end < 0 ? n : end + 2
        continue
      }
      i += 2
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++
      i = i < n ? i + 2 : n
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
  return bodies
}

/**
 * Detects whether SQL contains a write / DDL statement
 * (`INSERT` / `UPDATE` / `DELETE` / `ALTER` / `CREATE` / `DROP` / `TRUNCATE` / `REPLACE`),
 * ignoring SQL comments and string literals, expanding MySQL executable comments,
 * and avoiding false positives on `SHOW CREATE TABLE` or `SELECT REPLACE(...)`.
 */
export function detectWriteSqlStatement(
  sql: string,
  dialect: CCloudSqlDialect = 'ccloud'
): WriteSqlDetection {
  if (typeof sql !== 'string' || !sql.trim()) {
    return { isWrite: false, keyword: null }
  }
  // Inspect executable conditional comment bodies (`/*!50000 ... */`) directly.
  for (const body of extractExecutableComments(sql, dialect)) {
    const cleanBody = stripSqlCommentsAndLiterals(body, dialect)
    const hit = EMBEDDED_WRITE_RE.exec(cleanBody)
    if (hit?.[1]) {
      return { isWrite: true, keyword: hit[1].toUpperCase() }
    }
  }
  const clean = stripSqlCommentsAndLiterals(sql, dialect)
  const statements = clean.split(';').map((part) => part.trim()).filter(Boolean)
  for (const stmt of statements) {
    const firstMatch = /^([A-Za-z_]+)/.exec(stmt)
    const first = firstMatch ? firstMatch[1].toUpperCase() : ''
    if (!first) continue
    if (WRITE_VERB_SET.has(first)) {
      return { isWrite: true, keyword: first }
    }
    if (first === 'WITH' || first === 'EXPLAIN') {
      const embedded = EMBEDDED_WRITE_RE.exec(stmt)
      if (embedded?.[1]) {
        return { isWrite: true, keyword: embedded[1].toUpperCase() }
      }
    }
  }
  return { isWrite: false, keyword: null }
}

/**
 * Detects `CREATE [UNIQUE|FULLTEXT|SPATIAL] INDEX` outside comments and string literals.
 * CCloud database-change rejects standalone `CREATE INDEX` in favor of `ALTER TABLE ... ADD INDEX`.
 */
export function containsCreateIndexStatement(
  sql: string,
  dialect: CCloudSqlDialect = 'ccloud'
): boolean {
  if (typeof sql !== 'string' || !sql.trim()) return false
  const clean = stripSqlCommentsAndLiterals(sql, dialect)
  return CREATE_INDEX_RE.test(clean)
}

export const CREATE_INDEX_REMINDER =
  '检测到 CREATE INDEX 语句：CCloud 数据库变更流水线不支持独立的 CREATE INDEX，建议改写为 ALTER TABLE <表名> ADD [UNIQUE] INDEX <索引名> (<列名>);'

/** Normalizes a CCloud engine name if eligible for `pipeline sql-audit` / `pipeline database-change`. */
export function normalizeDbChangeEngine(engine?: string | null): CCloudDbChangeEngine | null {
  if (typeof engine !== 'string') return null
  const key = engine.trim().toLowerCase()
  return CCLOUD_DB_CHANGE_ENGINE_MAP[key] ?? null
}

/**
 * Eligible engines for CCloud `pipeline sql-audit` & `pipeline database-change`:
 * ONLY `MySQL`, `Oceanbase`, and `PolarDB`. Excludes `EdgeMySQL`, `PostgreSQL`, `Redis`, etc.
 */
export function isEligibleDbChangeEngine(engine?: string | null): boolean {
  return normalizeDbChangeEngine(engine) !== null
}

/** Strict PRO environment check across `isPro`, `production`, and normalized `env`. */
export function isCCloudProEnvironment(params: {
  env?: string | null
  isPro?: boolean
  production?: boolean
}): boolean {
  if (params.isPro === true || params.production === true) return true
  const raw = (params.env ?? '').trim().toLowerCase()
  if (!raw) return false
  return raw === 'pro' || raw === 'prod' || raw === 'production' || /^(?:pro|prod|production)(?:[-_.\s\d]|$)/.test(raw)
}

/**
 * Validates that an external URL returned by the local CLI is strictly `http:` or `https:`,
 * free of control characters and embedded credentials. Never synthesizes fallback domains.
 */
export function sanitizeExternalUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return null
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
  if (!parsed.hostname) return null
  if (parsed.username || parsed.password) return null
  return parsed.toString()
}

export type DbChangeValidationResult =
  | {
      ok: true
      sql: string
      needDbaApproval: boolean
      needVerify: boolean
      verifyStep?: string
    }
  | { ok: false; error: string }

/**
 * Shared validation guard for `db.ccloud.submitDbChange` (enforced both in UI and worker):
 * - Non-empty SQL (<= 1 MiB)
 * - Explicit `confirmed === true`
 * - Positive integer `clusterId` and `resourceId`
 * - Eligible engine (`MySQL` / `Oceanbase` / `PolarDB`)
 * - PRO environment requires `needDbaApproval === true` AND non-empty `verifyStep`
 */
export function validateDbChangeSubmission(params: {
  sql: unknown
  confirmed: unknown
  clusterId: unknown
  resourceId: unknown
  engine?: string | null
  isPro: boolean
  needDbaApproval?: unknown
  needVerify?: unknown
  verifyStep?: unknown
}): DbChangeValidationResult {
  if (typeof params.clusterId !== 'number' || !Number.isInteger(params.clusterId) || params.clusterId <= 0) {
    return { ok: false, error: '当前 CCloud 连接缺少有效的 clusterId，请先从 .ccloud.yml 或 CCloud Hub 重新导入连接。' }
  }
  if (typeof params.resourceId !== 'number' || !Number.isInteger(params.resourceId) || params.resourceId <= 0) {
    return { ok: false, error: '当前 CCloud 连接缺少有效的 resourceId，请先从 .ccloud.yml 或 CCloud Hub 重新导入连接。' }
  }
  if (!isEligibleDbChangeEngine(params.engine)) {
    const label = params.engine?.trim() || '未知引擎'
    return {
      ok: false,
      error: `仅 MySQL / Oceanbase / PolarDB 支持发起数据库变更流水线，当前引擎（${label}）暂不支持。`
    }
  }
  const sql = typeof params.sql === 'string' ? params.sql.trim() : ''
  if (!sql) {
    return { ok: false, error: '变更 SQL 不能为空，请先填写待变更的 SQL 语句。' }
  }
  if (sql.length > MAX_DB_CHANGE_SQL_LENGTH) {
    return { ok: false, error: '变更 SQL 超过 1 MB 上限，请拆分后提交。' }
  }
  if (params.confirmed !== true) {
    return { ok: false, error: '发起数据库变更流水线前必须完成显式二次确认。' }
  }

  const needDbaApproval = params.needDbaApproval === true
  const rawVerifyStep = typeof params.verifyStep === 'string' ? params.verifyStep.trim() : ''
  if (rawVerifyStep && CONTROL_CHARS_RE.test(rawVerifyStep.replace(/[\r\n\t]/g, ''))) {
    return { ok: false, error: '验证步骤（verifyStep）包含非法控制字符。' }
  }
  if (rawVerifyStep.length > MAX_VERIFY_STEP_LENGTH) {
    return { ok: false, error: `验证步骤（verifyStep）长度不能超过 ${MAX_VERIFY_STEP_LENGTH} 字符。` }
  }

  if (params.isPro) {
    if (!needDbaApproval) {
      return { ok: false, error: 'PRO 生产环境发起变更必须勾选 DBA 审批（--need-dba-approval）。' }
    }
    if (params.needVerify === false || !rawVerifyStep) {
      return { ok: false, error: 'PRO 生产环境发起变更必须填写验证步骤（verifyStep）。' }
    }
    return {
      ok: true,
      sql,
      needDbaApproval: true,
      needVerify: true,
      verifyStep: rawVerifyStep
    }
  }

  const needVerify = params.needVerify === true || Boolean(rawVerifyStep)
  return {
    ok: true,
    sql,
    needDbaApproval,
    needVerify,
    ...(needVerify && rawVerifyStep ? { verifyStep: rawVerifyStep } : {})
  }
}
