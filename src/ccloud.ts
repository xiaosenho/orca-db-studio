// CCloud CLI integration: read-only quick queries, local `.ccloud.yml` parsing with mtime cache,
// resource-level environment inference, and 4-layer (L0~L3) smart database recognition.
// All CLI calls use execFile with an argument array, never a shell string.
import { execFile } from 'node:child_process'
import { constants as fsConstants, promises as fsp, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  CCloudApp,
  CCloudCluster,
  CCloudConfigResource,
  CCloudEnvironmentGroup,
  CCloudEnvSource,
  CCloudHistoryEntry,
  CCloudMatchTier,
  CCloudRankedResource,
  CCloudRepoConfig,
  CCloudResourceCandidate,
  CCloudRuntimeDependency,
  Cell
} from './protocol'
import {
  QueryError,
  assertReadOnlyStatement,
  firstKeyword,
  hasExecutableComment,
  sanitizeErrorMessage,
  sanitizeSql,
  type SqlDialect
} from './query'
import { parseYaml } from './yaml'

const execFileAsync = promisify(execFile)
const CLI_TIMEOUT_MS = 60_000
const CLI_MAX_BUFFER = 8 * 1024 * 1024
const BACKEND_ROW_CAP = 1000
const MAX_CONCURRENT_HIGH = 3
const MAX_CONCURRENT_LOW = 1
const LOW_PRIORITY_SPACING_MS = 100

export type CCloudQueryPriority = 'high' | 'low'

type QueuedTask = {
  priority: CCloudQueryPriority
  run: () => Promise<unknown>
  resolve: (value: unknown) => void
  reject: (reason?: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
}

/**
 * Priority-aware bounded concurrency scheduler for CCloud CLI queries:
 * - Foreground ('high') queries run up to MAX_CONCURRENT_HIGH concurrently with zero artificial sleep.
 * - Background ('low') discovery/probe queries yield to queued foreground work and stay throttled so they
 *   never block or rate-limit interactive data/DDL queries.
 */
const highQueue: QueuedTask[] = []
const lowQueue: QueuedTask[] = []
let activeHigh = 0
let activeLow = 0
let lastLowQueryAt = 0
let lowCooldownTimer: NodeJS.Timeout | null = null

function drainCCloudQueue(): void {
  while (activeHigh + activeLow < MAX_CONCURRENT_HIGH && highQueue.length > 0) {
    const task = highQueue.shift()!
    startTask(task)
  }
  // Low-priority tasks only run when no high-priority tasks are waiting and concurrency budget remains.
  if (highQueue.length > 0 || lowQueue.length === 0) return
  if (activeLow >= MAX_CONCURRENT_LOW || activeHigh + activeLow >= Math.max(1, MAX_CONCURRENT_HIGH - 1)) return
  const wait = lastLowQueryAt ? LOW_PRIORITY_SPACING_MS - (Date.now() - lastLowQueryAt) : 0
  if (wait > 0) {
    if (!lowCooldownTimer) {
      lowCooldownTimer = setTimeout(() => {
        lowCooldownTimer = null
        drainCCloudQueue()
      }, wait)
    }
    return
  }
  const task = lowQueue.shift()!
  startTask(task)
}

function startTask(task: QueuedTask): void {
  if (task.onAbort) task.signal?.removeEventListener('abort', task.onAbort)
  if (task.signal?.aborted) {
    task.reject(new QueryError('查询已取消。'))
    drainCCloudQueue()
    return
  }
  if (task.priority === 'high') activeHigh++
  else activeLow++
  Promise.resolve()
    .then(() => task.run())
    .then(
      (value) => task.resolve(value),
      (error) => task.reject(error)
    )
    .finally(() => {
      if (task.priority === 'high') {
        activeHigh = Math.max(0, activeHigh - 1)
      } else {
        activeLow = Math.max(0, activeLow - 1)
        lastLowQueryAt = Date.now()
      }
      drainCCloudQueue()
    })
}

export function enqueueCCloudQuery<T>(
  run: () => Promise<T>,
  options?: { signal?: AbortSignal; priority?: CCloudQueryPriority }
): Promise<T> {
  const signal = options?.signal
  const priority = options?.priority ?? 'high'
  if (signal?.aborted) return Promise.reject(new QueryError('查询已取消。'))
  return new Promise<T>((resolve, reject) => {
    const queue = priority === 'high' ? highQueue : lowQueue
    const task: QueuedTask = {
      priority,
      run: run as () => Promise<unknown>,
      resolve: resolve as (value: unknown) => void,
      reject,
      ...(signal ? { signal } : {})
    }
    if (signal) {
      const onAbort = () => {
        const idx = queue.indexOf(task)
        if (idx >= 0) {
          queue.splice(idx, 1)
          reject(new QueryError('查询已取消。'))
        }
      }
      task.onAbort = onAbort
      signal.addEventListener('abort', onAbort, { once: true })
    }
    queue.push(task)
    drainCCloudQueue()
  })
}

/** SQL-capable resource types eligible for quick query. */
export const CCLOUD_SQL_TYPES = new Set(['MySQL', 'EdgeMySQL', 'Oceanbase', 'PolarDB', 'PostgreSQL'])
const READ_KEYWORDS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH'])

export type AsciiTable = { columns: string[]; rows: Cell[][] }

/** Terminal display width of a Unicode code point (CJK / Fullwidth = 2, combining = 0, others = 1). */
export function charDisplayWidth(codePoint: number): number {
  if (codePoint === 0) return 0
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0
  // Combining diacritical marks & zero-width joiners/formatters
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    codePoint === 0xfeff
  ) {
    return 0
  }
  // East Asian Wide / Fullwidth & common emoji blocks
  if (
    codePoint >= 0x1100 && (
      codePoint <= 0x115f ||
      codePoint === 0x2329 || codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd)
    )
  ) {
    return 2
  }
  return 1
}

export function stringDisplayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    width += charDisplayWidth(ch.codePointAt(0) ?? 0)
  }
  return width
}

/** Slices a table line into cells using terminal display column widths derived from the `+---+` separator. */
function sliceLineByColumnWidths(line: string, colWidths: number[]): string[] {
  const chars = [...line.trimEnd()]
  let charIdx = 0
  // Skip leading whitespace before the first `|`
  while (charIdx < chars.length && chars[charIdx] === ' ') charIdx++
  if (chars[charIdx] === '|') charIdx++

  const cells: string[] = []
  for (let col = 0; col < colWidths.length; col++) {
    // For the final column (e.g. `Comment` in SHOW FULL COLUMNS), slice to the final `|` on the line
    // so pipes or ambiguous-width Unicode punctuation inside comments are never truncated.
    if (col === colWidths.length - 1) {
      let endIdx = chars.length - 1
      while (endIdx >= charIdx && chars[endIdx] === ' ') endIdx--
      if (endIdx >= charIdx && chars[endIdx] === '|') endIdx--
      let collected = chars.slice(charIdx, endIdx + 1).join('')
      if (collected.startsWith(' ')) collected = collected.slice(1)
      if (collected.endsWith(' ')) collected = collected.slice(0, -1)
      cells.push(collected.trimEnd())
      break
    }
    const targetWidth = colWidths[col]
    let collected = ''
    let usedWidth = 0
    while (charIdx < chars.length) {
      const ch = chars[charIdx]
      const w = charDisplayWidth(ch.codePointAt(0) ?? 0)
      if (usedWidth >= targetWidth && ch === '|') {
        charIdx++
        break
      }
      if (usedWidth + w > targetWidth && ch === '|') {
        charIdx++
        break
      }
      collected += ch
      usedWidth += w
      charIdx++
      if (usedWidth >= targetWidth) {
        // Consume any trailing zero-width chars before the `|`
        while (charIdx < chars.length && charDisplayWidth(chars[charIdx].codePointAt(0) ?? 0) === 0) {
          collected += chars[charIdx++]
        }
        // Advance to delimiter `|` if there's slight overflow padding (e.g. narrow/wide mismatch)
        while (charIdx < chars.length && chars[charIdx] !== '|') {
          collected += chars[charIdx++]
        }
        if (chars[charIdx] === '|') charIdx++
        break
      }
    }
    if (collected.startsWith(' ')) collected = collected.slice(1)
    if (collected.endsWith(' ')) collected = collected.slice(0, -1)
    cells.push(collected.trimEnd())
  }
  return cells
}

/** Parses the `+---+` / `| ... |` ASCII tables returned by `ccloud-cli resource query` (CJK & multiline safe). */
export function parseAsciiTable(text: string): AsciiTable | null {
  if (typeof text !== 'string' || !text.trim()) return null
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const separatorIndex = lines.findIndex((line) => /^\+[-+]+\+$/.test(line.trim()))
  if (separatorIndex < 0) return null
  const separator = lines[separatorIndex].trim()
  const positions = [...separator.matchAll(/\+/g)].map((match) => match.index!)
  if (positions.length < 2) return null
  const colWidths = positions.slice(0, -1).map((start, idx) => positions[idx + 1] - start - 1)

  const headerLine = lines[separatorIndex + 1]
  if (!headerLine || !headerLine.includes('|')) return null
  const columns = sliceLineByColumnWidths(headerLine, colWidths)

  // Find header closing separator (normally separatorIndex + 2, unless header wraps).
  let bodyStart = separatorIndex + 2
  while (bodyStart < lines.length && !/^\+[-+]+\+$/.test(lines[bodyStart].trim())) {
    if (lines[bodyStart].trim().startsWith('|')) {
      const extra = sliceLineByColumnWidths(lines[bodyStart], colWidths)
      for (let c = 0; c < columns.length; c++) {
        if (extra[c]) columns[c] = `${columns[c]} ${extra[c]}`.trim()
      }
    }
    bodyStart++
  }
  if (bodyStart < lines.length && /^\+[-+]+\+$/.test(lines[bodyStart].trim())) bodyStart++

  // Check if rows are separated by horizontal `+---+` lines (multiline cell mode) or packed line-by-line.
  const rows: Cell[][] = []
  let currentGroup: string[][] = []
  let sawInnerSeparator = false
  for (let i = bodyStart; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (/^\+[-+]+\+$/.test(trimmed)) {
      if (currentGroup.length > 0) {
        // Peek ahead: if more `|...|` rows follow, this `+---+` is an intra-table row separator.
        const nextContent = lines.slice(i + 1).find((l) => l.trim().length > 0)?.trim() ?? ''
        if (nextContent.startsWith('|')) {
          sawInnerSeparator = true
          // Merge all lines in currentGroup into a single multiline row.
          const merged = columns.map((_, c) => {
            const parts = currentGroup.map((r) => r[c] ?? '')
            while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
            const joined = parts.join('\n')
            return joined === 'NULL' ? null : joined
          })
          rows.push(merged)
          currentGroup = []
          continue
        }
        // Final closing border
        if (sawInnerSeparator) {
          const merged = columns.map((_, c) => {
            const parts = currentGroup.map((r) => r[c] ?? '')
            while (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
            const joined = parts.join('\n')
            return joined === 'NULL' ? null : joined
          })
          rows.push(merged)
        } else {
          for (const rawRow of currentGroup) {
            rows.push(rawRow.map((cell) => (cell === 'NULL' ? null : cell)))
          }
        }
        currentGroup = []
        break
      }
      continue
    }
    if (!trimmed.startsWith('|')) continue
    currentGroup.push(sliceLineByColumnWidths(line, colWidths))
  }
  // If output had no closing border (e.g. truncated), flush remaining rows.
  if (currentGroup.length > 0) {
    for (const rawRow of currentGroup) {
      rows.push(rawRow.map((cell) => (cell === 'NULL' ? null : cell)))
    }
  }
  return { columns, rows }
}

/** CCloud quick query is strictly single-statement SELECT/SHOW/DESCRIBE/EXPLAIN/WITH...SELECT. */
export function assertCCloudReadOnlyStatement(sql: string, dialect: SqlDialect = 'ccloud'): void {
  if (hasExecutableComment(sql, dialect)) {
    throw new QueryError('CCloud 快速查询不允许可执行条件注释 (/*!...*/)。')
  }
  assertReadOnlyStatement(sql, true, dialect)
  const clean = sanitizeSql(sql, dialect).trim().replace(/;+\s*$/, '')
  const keyword = firstKeyword(clean, dialect)
  if (!READ_KEYWORDS.has(keyword)) {
    throw new QueryError(`CCloud 快速查询仅支持只读语句，已拒绝 ${keyword || '此'} 语句。`)
  }
  if (keyword === 'WITH' && !/\bSELECT\b/i.test(clean)) {
    throw new QueryError('CCloud 快速查询仅支持以 SELECT 结尾的 WITH 语句。')
  }
  if (/\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i.test(clean) ||
      /\bFOR\s+(?:NO\s+KEY\s+UPDATE|KEY\s+SHARE|UPDATE|SHARE)\b/i.test(clean) ||
      /\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(clean)) {
    throw new QueryError('CCloud 快速查询不允许写文件或加锁语句。')
  }
}

export async function resolveCliBinary(): Promise<string> {
  const candidates = [
    path.join(homedir(), '.local', 'bin', 'ccloud-cli'),
    '/usr/local/bin/ccloud-cli'
  ]
  for (const candidate of candidates) {
    try {
      await fsp.access(candidate, fsConstants.X_OK)
      return candidate
    } catch { /* try next */ }
  }
  return 'ccloud-cli'
}

function authHint(text: string): string {
  if (/auth|login|credential|unauthorized|token|未登录|登录|认证|凭证/i.test(text)) {
    return `CCloud 登录凭证无效或已过期，请运行 ccloud-cli auth login 后重试。(${text.slice(0, 300)})`
  }
  return text
}

function cliFailure(error: unknown, stderr: string): QueryError {
  if ((error as { name?: string })?.name === 'AbortError') {
    return new QueryError('CCloud 查询已取消。')
  }
  const message = sanitizeErrorMessage([stderr, error instanceof Error ? error.message : String(error)]
    .filter(Boolean).join(' ').trim())
  return new QueryError(authHint(`CCloud CLI 执行失败：${message.slice(0, 500) || '未知错误'}`))
}

export async function runCCloudCli(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  timeoutMs = CLI_TIMEOUT_MS
): Promise<string> {
  const binary = await resolveCliBinary()
  try {
    const result = await execFileAsync(binary, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: CLI_MAX_BUFFER,
      windowsHide: true,
      env: {
        ...process.env,
        CCLOUD_DISABLE_UPDATE_CHECK: '1',
        CI: '1'
      },
      ...(signal ? { signal } : {})
    })
    return result.stdout ?? ''
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? ''
    throw cliFailure(error, stderr)
  }
}

function parseCliJson(stdout: string): unknown {
  const text = stdout.trim()
  if (!text || text === 'null') return null
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
}

type LocalConfigCacheEntry = {
  mtimeMs: number
  size: number
  config: CCloudRepoConfig | null
}
const localConfigCache = new Map<string, LocalConfigCacheEntry>()

export function clearCCloudConfigCache(repoPath?: string): void {
  if (!repoPath) {
    localConfigCache.clear()
    return
  }
  let resolved = path.resolve(repoPath)
  try { resolved = realpathSync(resolved) } catch { /* keep resolved */ }
  localConfigCache.delete(resolved)
  localConfigCache.delete(path.resolve(repoPath))
}

/**
 * Reads and parses a repository's local `.ccloud.yml` directly in Node with `mtimeMs` + `size` caching.
 * Avoids spawning `ccloud-cli config show` subprocesses during dialog/project discovery.
 */
export async function readCCloudConfig(
  repoPath: string,
  options?: { refresh?: boolean }
): Promise<CCloudRepoConfig | null> {
  const filePath = path.join(repoPath, '.ccloud.yml')
  let cacheKey = path.resolve(repoPath)
  try { cacheKey = realpathSync(cacheKey) } catch { /* keep resolved */ }
  let stat: { mtimeMs: number; size: number }
  try {
    stat = await fsp.stat(filePath)
  } catch (error) {
    if ((error as { code?: string })?.code === 'ENOENT') {
      localConfigCache.delete(cacheKey)
      return null
    }
    throw error
  }
  const cached = !options?.refresh ? localConfigCache.get(cacheKey) : undefined
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.config
  }
  const rawText = await fsp.readFile(filePath, 'utf8')
  const parsed = parseYaml(rawText)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new QueryError('.ccloud.yml 格式无效：根节点必须是对象。')
  }
  const config = parsed as CCloudRepoConfig
  localConfigCache.set(cacheKey, { mtimeMs: stat.mtimeMs, size: stat.size, config })
  if (localConfigCache.size > 200) {
    const oldest = localConfigCache.keys().next().value
    if (oldest) localConfigCache.delete(oldest)
  }
  return config
}

/** Extracts the effective LIMIT row count from sanitized SQL (supports `LIMIT n` and MySQL `LIMIT offset, n`). */
export function parseExplicitLimit(sql: string, dialect: SqlDialect = 'ccloud'): number | null {
  const clean = sanitizeSql(sql, dialect)
  const matches = [...clean.matchAll(/\bLIMIT\s+(\d+)(?:\s*,\s*(\d+))?/gi)]
  if (matches.length === 0) return null
  const last = matches[matches.length - 1]
  const count = last[2] !== undefined ? Number(last[2]) : Number(last[1])
  return Number.isFinite(count) ? count : null
}

/** Prevents `--raw-command` values starting with `-` / `--` from being parsed as CLI flags (`-h`/`--help`/INVALID_ARGUMENT). */
export function formatCCloudRawCommand(sql: string): string {
  const trimmed = sql.trimStart()
  return trimmed.startsWith('-') ? ` ${trimmed}` : sql
}

export type CCloudQueryResult = AsciiTable & { backendTruncated: boolean; rawResult?: string }

/** Runs one read-only SQL statement against a CCloud resource via the local CLI. */
export async function ccloudQuery(options: {
  repoPath: string
  clusterId: number
  resourceId: number
  psdcloudId?: number
  sql: string
  dialect?: SqlDialect
  signal?: AbortSignal
  priority?: CCloudQueryPriority
}): Promise<CCloudQueryResult> {
  const dialect = options.dialect ?? 'ccloud'
  assertCCloudReadOnlyStatement(options.sql, dialect)
  const rawCommand = formatCCloudRawCommand(options.sql)
  const stdout = await enqueueCCloudQuery(() => runCCloudCli([
    'resource', 'query',
    '--cluster-id', String(options.clusterId),
    '--resource-id', String(options.resourceId),
    ...(options.psdcloudId ? ['--psdcloud-id', String(options.psdcloudId)] : []),
    '--raw-command', rawCommand
  ], options.repoPath, options.signal), {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.priority ? { priority: options.priority } : {})
  })
  const parsed = parseCliJson(stdout) as { data?: { querySuccess?: unknown; message?: unknown; result?: unknown } } | null
  const data = parsed?.data
  if (!data || typeof data !== 'object') {
    const detail = sanitizeErrorMessage(stdout.trim()).slice(0, 400)
    throw new QueryError(authHint(`CCloud CLI 返回了无法识别的响应${detail ? `：${detail}` : '，请检查 CLI 版本与登录状态。'}`))
  }
  if (data.querySuccess !== true) {
    const rawMsg = typeof data.message === 'string' && data.message ? sanitizeErrorMessage(data.message) : 'CCloud 查询失败'
    const message = /禁止跨库查询/.test(rawMsg)
      ? `${rawMsg}（CCloud 资源已绑定单库，SQL 中请勿加库名前缀如 db.table 或跨库查询，请直接写表名）`
      : rawMsg
    throw new QueryError(authHint(message))
  }
  const rawResult = typeof data.result === 'string' ? data.result : undefined
  const table = rawResult ? parseAsciiTable(rawResult) : null
  if (!table) return { columns: [], rows: [], backendTruncated: false, ...(rawResult ? { rawResult } : {}) }
  const explicitLimit = parseExplicitLimit(options.sql, dialect)
  const backendTruncated = table.rows.length >= BACKEND_ROW_CAP && (explicitLimit === null || explicitLimit > BACKEND_ROW_CAP)
  return {
    ...table,
    backendTruncated,
    ...(rawResult ? { rawResult } : {})
  }
}

export function normalizeCCloudEnv(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (raw === 'pro' || raw === 'prod' || raw === 'production') return 'pro'
  if (raw === 'uat' || raw === 'pre' || raw === 'gray' || raw === 'grey' || raw === 'staging' || raw === 'stage') return 'uat'
  if (raw === 'fat' || raw === 'fatone' || raw === 'test' || raw === 'qa' || raw === 'testing' || raw === 'sit' || /^fat[a-z0-9_-]*$/.test(raw)) return 'test'
  if (raw === 'dev' || raw === 'develop' || raw === 'development') return 'dev'
  if (raw === 'stress' || raw === 'perf' || raw === 'load') return 'stress'
  return raw || 'unknown'
}

/** Priority 1: infer environment from resource name / identity suffix or boundary tokens. */
function inferEnvFromResourceName(name: string, identity?: string): string | null {
  const combined = `${name} ${identity ?? ''}`.toLowerCase()
  const patterns: Array<[RegExp, string]> = [
    [/(?:^|[_\-.\s])(?:pro|prod|production)(?:$|[_\-.\s\d])/i, 'pro'],
    [/(?:^|[_\-.\s])(?:uat|pre|gray|grey|staging)(?:$|[_\-.\s\d])/i, 'uat'],
    [/(?:^|[_\-.\s])(?:fat|test|qa|sit)(?:$|[_\-.\s\d])/i, 'test'],
    [/(?:^|[_\-.\s])(?:dev|develop)(?:$|[_\-.\s\d])/i, 'dev'],
    [/(?:^|[_\-.\s])(?:stress|perf)(?:$|[_\-.\s\d])/i, 'stress']
  ]
  for (const [re, env] of patterns) {
    if (re.test(combined)) return env
  }
  return null
}

/** Priority 2: infer environment from `masterHost` host-naming patterns. */
function inferEnvFromMasterHost(host: string): string | null {
  const h = host.trim().toLowerCase()
  if (!h) return null
  if (/(?:^|[.\-])(?:dev|develop)(?:[.\-\d]|$)|sr-dev-|mysql\d*-dev-|pg\d*-dev-/.test(h)) return 'dev'
  if (/(?:^|[.\-])(?:fat|test|qa|sit)(?:[.\-\d]|$)|sr-test-|mysql\d*-test|pg\d*-test/.test(h)) return 'test'
  if (/(?:^|[.\-])(?:uat|pre|gray)(?:[.\-\d]|$)|sr-uat-/.test(h)) return 'uat'
  if (/(?:^|[.\-])(?:stress|perf)(?:[.\-\d]|$)/.test(h)) return 'stress'
  if (/(?:^|[.\-])(?:pro|prod|production)(?:[.\-\d]|$)|\.rds\.aliyuncs\.com$|\.polardb\.rds\.aliyuncs\.com$/.test(h)) return 'pro'
  return null
}

/** Cluster-level environment fallback (kept exported for compatibility and Priority 3 fallback). */
export function deriveCCloudEnv(
  config: CCloudRepoConfig,
  clusterId: number,
  teamId?: string
): { env: string; clusterName: string; production: boolean } {
  const cluster = (config.clusters ?? []).find((item: CCloudCluster) => Number(item.id) === clusterId)
  const clusterName = typeof cluster?.name === 'string' ? cluster.name : ''
  const clusterApps = (config.apps ?? []).filter((app: CCloudApp) => Number(app.clusterId) === clusterId)
  const teamMatched = teamId ? clusterApps.filter((app) => String(app.teamId ?? '') === String(teamId)) : []
  const sourceApps = teamMatched.length ? teamMatched : clusterApps
  const envs = [...new Set(
    sourceApps
      .map((app: CCloudApp) => normalizeCCloudEnv(app.envType ?? app.envName ?? ''))
      .filter((env) => env !== 'unknown')
  )]
  let env = envs.includes('pro') ? 'pro' : (envs[0] ?? 'unknown')
  if (env === 'unknown') {
    const name = clusterName.toLowerCase()
    if (/生产|(?:^|[^\w])pro(?:d)?(?:[^\w]|$)/.test(name)) env = 'pro'
    else if (/预发|灰度|uat/.test(name)) env = 'uat'
    else if (/测试|fat|test|qa/.test(name)) env = 'test'
    else if (/开发|dev/.test(name)) env = 'dev'
    else if (/压测|stress/.test(name)) env = 'stress'
  }
  const production = env === 'pro' || /生产|(?:^|[^\w])prod(?:uction)?(?:[^\w]|$)/.test(clusterName)
  return { env, clusterName, production }
}

/**
 * Resource-level environment inference:
 * 1. Resource name / identity suffix (`_dev`, `_fat`, `_test`, `_uat`, `_pro`, `_stress`)
 * 2. `masterHost` naming features (`sr-dev-`, `mysql8-dev-`, `sr-test-`, `mysql8-test`, `rds.aliyuncs.com`)
 * 3. Cluster + team apps environment set + clusterName fallback
 */
export function inferCCloudResourceEnv(
  config: CCloudRepoConfig,
  resource: CCloudConfigResource
): { env: string; envSource: CCloudEnvSource; clusterName: string; production: boolean } {
  const clusterId = Number(resource.clusterId)
  const cluster = (config.clusters ?? []).find((item: CCloudCluster) => Number(item.id) === clusterId)
  const clusterName = typeof cluster?.name === 'string' ? cluster.name : ''
  const name = String(resource.name ?? '')
  const identity = resource.identity ? String(resource.identity) : undefined
  const host = String(resource.masterHost ?? '')

  const byName = inferEnvFromResourceName(name, identity)
  if (byName) {
    return { env: byName, envSource: 'name', clusterName, production: byName === 'pro' }
  }
  const byHost = inferEnvFromMasterHost(host)
  if (byHost) {
    return { env: byHost, envSource: 'host', clusterName, production: byHost === 'pro' }
  }
  const byCluster = deriveCCloudEnv(config, clusterId, resource.teamId ? String(resource.teamId) : undefined)
  return {
    env: byCluster.env,
    envSource: byCluster.env === 'unknown' ? 'unknown' : 'cluster',
    clusterName: byCluster.clusterName,
    production: byCluster.production
  }
}

const ENV_DISPLAY_ORDER = ['test', 'dev', 'uat', 'stress', 'unknown', 'pro'] as const

function envSortOrder(env: string): number {
  const idx = ENV_DISPLAY_ORDER.indexOf(env as (typeof ENV_DISPLAY_ORDER)[number])
  return idx < 0 ? 50 : idx
}

/** Selects the best matching CCloud app from `.ccloud.yml` for a given resource (non-secret metadata only). */
function matchAppForResource(
  config: CCloudRepoConfig,
  clusterId: number,
  env: string,
  teamId?: string
): { appId?: string; appName?: string } {
  const apps = (config.apps ?? []).filter((app: CCloudApp) => Number(app.clusterId) === clusterId)
  if (!apps.length) return {}
  const teamMatched = teamId ? apps.filter((app) => String(app.teamId ?? '') === String(teamId)) : []
  const pool = teamMatched.length ? teamMatched : apps
  const envMatched = env && env !== 'unknown'
    ? pool.filter((app) => normalizeCCloudEnv(app.envType ?? app.envName ?? app.displayName ?? '') === env)
    : []
  const picked = envMatched[0] ?? pool[0]
  if (!picked) return {}
  const appId = typeof picked.appId === 'string' && picked.appId.trim() ? picked.appId.trim() : undefined
  const appName = typeof picked.appName === 'string' && picked.appName.trim() ? picked.appName.trim() : undefined
  return { ...(appId ? { appId } : {}), ...(appName ? { appName } : {}) }
}

/** Resolves non-secret routing metadata for a `(clusterId, resourceId)` pair from a local `.ccloud.yml`. */
export function resolveCCloudResourceMetadataFromConfig(
  config: CCloudRepoConfig,
  target: { clusterId: number; resourceId: number; env?: string; teamId?: string }
): {
  appId?: string
  appName?: string
  clusterName?: string
  teamId?: string
  env?: string
  isPro?: boolean
  database?: string
  engine?: string
  psdcloudId?: number
} {
  const cluster = (config.clusters ?? []).find((item: CCloudCluster) => Number(item.id) === target.clusterId)
  const clusterName = typeof cluster?.name === 'string' && cluster.name.trim() ? cluster.name.trim() : undefined

  let matchedResource: CCloudConfigResource | undefined
  let matchedGroupType: string | undefined
  if (config.resources && typeof config.resources === 'object') {
    for (const [groupName, list] of Object.entries(config.resources)) {
      if (!Array.isArray(list)) continue
      const hit = list.find((res) =>
        Number(res.clusterId) === target.clusterId && Number(res.resourceId) === target.resourceId
      )
      if (hit) {
        matchedResource = hit
        matchedGroupType = groupName
        break
      }
    }
  }

  let env = target.env && target.env !== 'unknown' ? normalizeCCloudEnv(target.env) : undefined
  let isPro = env === 'pro'
  let resolvedClusterName = clusterName
  if (matchedResource) {
    const inferred = inferCCloudResourceEnv(config, matchedResource)
    if (!env && inferred.env !== 'unknown') env = inferred.env
    isPro = isPro || inferred.production
    if (!resolvedClusterName && inferred.clusterName) resolvedClusterName = inferred.clusterName
  } else if (!env) {
    const byCluster = deriveCCloudEnv(config, target.clusterId, target.teamId)
    if (byCluster.env !== 'unknown') env = byCluster.env
    isPro = isPro || byCluster.production
    if (!resolvedClusterName && byCluster.clusterName) resolvedClusterName = byCluster.clusterName
  }

  const teamId = (matchedResource?.teamId ? String(matchedResource.teamId).trim() : undefined) || target.teamId
  const appMatch = matchAppForResource(config, target.clusterId, env ?? 'unknown', teamId)
  const database = (typeof matchedResource?.identity === 'string' && matchedResource.identity.trim())
    || (typeof matchedResource?.name === 'string' && matchedResource.name.trim())
    || undefined
  const engine = (typeof matchedResource?.resourceType === 'string' && matchedResource.resourceType.trim())
    || (matchedGroupType && CCLOUD_SQL_TYPES.has(matchedGroupType) ? matchedGroupType : undefined)
  const psdcloudNum = Number(matchedResource?.psdcloudId)
  const psdcloudId = Number.isInteger(psdcloudNum) && psdcloudNum > 0 ? psdcloudNum : undefined

  return {
    ...(appMatch.appId ? { appId: appMatch.appId } : {}),
    ...(appMatch.appName ? { appName: appMatch.appName } : {}),
    ...(resolvedClusterName ? { clusterName: resolvedClusterName } : {}),
    ...(teamId ? { teamId } : {}),
    ...(env ? { env } : {}),
    ...(isPro ? { isPro: true } : {}),
    ...(database ? { database } : {}),
    ...(engine ? { engine } : {}),
    ...(psdcloudId !== undefined ? { psdcloudId } : {})
  }
}

/** Extracts read-only SQL-capable candidates from a repo's `.ccloud.yml`. */
export function mapCCloudConfig(
  config: CCloudRepoConfig,
  repoPath: string,
  repoName: string
): CCloudResourceCandidate[] {
  const groups = config.resources
  if (!groups || typeof groups !== 'object') return []
  const candidates: CCloudResourceCandidate[] = []
  const seen = new Set<string>()
  for (const [groupName, resources] of Object.entries(groups)) {
    if (!Array.isArray(resources)) continue
    for (const resource of resources as CCloudConfigResource[]) {
      const resourceType = String(resource.resourceType ?? groupName ?? '')
      if (!CCLOUD_SQL_TYPES.has(resourceType)) continue
      const clusterId = Number(resource.clusterId)
      const resourceId = Number(resource.resourceId)
      if (!Number.isInteger(clusterId) || !Number.isInteger(resourceId)) continue
      const psdcloudId = Number.isInteger(Number(resource.psdcloudId)) && Number(resource.psdcloudId) > 0
        ? Number(resource.psdcloudId)
        : undefined
      const key = `${clusterId}:${resourceId}:${psdcloudId ?? ''}:${resourceType}`
      if (seen.has(key)) continue
      seen.add(key)
      const { env, envSource, clusterName, production } = inferCCloudResourceEnv(config, resource)
      const teamId = resource.teamId ? String(resource.teamId) : undefined
      const appMatch = matchAppForResource(config, clusterId, env, teamId)
      const name = String(resource.name ?? resource.identity ?? `resource-${resourceId}`)
      candidates.push({
        clusterId,
        resourceId,
        resourceType,
        name,
        masterHost: String(resource.masterHost ?? ''),
        ...(resource.slaveHost ? { slaveHost: String(resource.slaveHost) } : {}),
        ...(resource.readHost ? { readHost: String(resource.readHost) } : {}),
        env,
        envSource,
        ...(clusterName ? { clusterName } : {}),
        ...(appMatch.appId ? { appId: appMatch.appId } : {}),
        ...(appMatch.appName ? { appName: appMatch.appName } : {}),
        ...(psdcloudId !== undefined ? { psdcloudId } : {}),
        production,
        ...(resource.identity ? { identity: String(resource.identity) } : {}),
        ...(resource.desc ? { desc: String(resource.desc) } : {}),
        ...(teamId ? { teamId } : {}),
        repoName,
        repoPath
      })
    }
  }
  return candidates.sort((a, b) =>
    envSortOrder(a.env) - envSortOrder(b.env) ||
    a.name.localeCompare(b.name) ||
    a.resourceId - b.resourceId
  )
}

/** Normalized environments that have SQL-capable resources, in display order (non-pro first, pro last). */
export function ccloudEnvs(resources: CCloudResourceCandidate[]): string[] {
  const found = new Set(resources.map((item) => normalizeCCloudEnv(item.env)))
  return [...found].sort((a, b) => envSortOrder(a) - envSortOrder(b) || a.localeCompare(b))
}

/** Maps a focused branch to a CCloud environment; production/main/master never auto-select pro. */
export function deriveCCloudEnvFromBranch(branch?: string): 'dev' | 'test' | 'uat' | 'pro' | undefined {
  const raw = (branch ?? '').trim().toLowerCase()
  if (!raw) return undefined
  if (/(?:^|[/\W_-])dev(?:[/\W_-]|$)|develop|development|开发/.test(raw)) return 'dev'
  if (/(?:^|[/\W_-])(?:uat|pre|gray)(?:[/\W_-]|$)|预发/.test(raw)) return 'uat'
  if (/(?:^|[/\W_-])(?:fat|test|qa|sit)(?:[/\W_-]|$)|testing|测试/.test(raw)) return 'test'
  if (/(?:^|[/\W_-])(?:pro|prod|production|master|main)(?:[/\W_-]|$)|生产/.test(raw)) return 'pro'
  return undefined
}

/** Branch-aware 'auto' default: prefer the branch's non-pro env, then test -> dev -> uat -> any non-pro; never pro. */
export function selectDefaultCCloudEnv(resources: CCloudResourceCandidate[], branch?: string): string {
  const envs = ccloudEnvs(resources)
  const nonPro = envs.filter((env) => env !== 'pro')
  const branchEnv = deriveCCloudEnvFromBranch(branch)
  if (branchEnv && branchEnv !== 'pro' && nonPro.includes(branchEnv)) return branchEnv
  if (nonPro.includes('test')) return 'test'
  if (nonPro.includes('dev')) return 'dev'
  if (nonPro.includes('uat')) return 'uat'
  return nonPro[0] ?? 'unknown'
}

// ---------------------------------------------------------------- L1 Static Config Scanner ----------------------------------------------------------------

export type LocalConfigClue = {
  file: string
  hosts: string[]
  databases: string[]
}

const CONFIG_DIRS = ['', 'src/main/resources', 'config', 'configs', 'conf', 'deploy']
const CONFIG_FILE_RE = /^(?:(?:application|bootstrap)(?:-[\w.-]+)?\.(?:ya?ml|properties)|\.env(?:\.[\w.-]+)?)$/i
const MAX_CONFIG_FILE_BYTES = 256 * 1024

function stripUrlCredentials(text: string): string {
  return text.replace(/([a-z0-9+.-]+:\/\/)([^@/\s]+)@/gi, '$1')
}

function extractCluesFromText(text: string): { hosts: Set<string>; databases: Set<string> } {
  const hosts = new Set<string>()
  const databases = new Set<string>()
  const safe = stripUrlCredentials(text)

  // JDBC & standard DB URLs: jdbc:mysql://host:3306/db_name?..., postgresql://host/db
  for (const match of safe.matchAll(/(?:jdbc:)?(?:mysql|mariadb|postgresql|postgres|oceanbase|polardb):\/\/([a-zA-Z0-9._-]+)(?::\d+)?\/([a-zA-Z0-9_-]+)/gi)) {
    const host = match[1]?.toLowerCase()
    const db = match[2]?.toLowerCase()
    if (host && host !== 'localhost' && host !== '127.0.0.1' && !host.startsWith('$')) hosts.add(host)
    if (db && !db.startsWith('$')) databases.add(db)
  }

  // Key-value lines in .yml / .properties / .env (strictly skip password/secret/token keys!)
  for (const rawLine of safe.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    if (/pass|pwd|secret|token|key/i.test(line.split(/[:=]/)[0] ?? '')) continue
    const hostMatch = line.match(/(?:^|[.\s_])(?:db|mysql|postgres|pg|datasource|database)[._-]?(?:host|hostname|addr)\s*[:=]\s*['"]?([a-zA-Z0-9][a-zA-Z0-9._-]{3,})['"]?/i)
    if (hostMatch?.[1]) {
      const h = hostMatch[1].toLowerCase()
      if (h !== 'localhost' && h !== '127.0.0.1' && h.includes('.')) hosts.add(h)
    }
    const dbMatch = line.match(/(?:^|[.\s_])(?:db|mysql|postgres|pg|datasource)[._-]?(?:name|database|schema)\s*[:=]\s*['"]?([a-zA-Z][a-zA-Z0-9_-]{2,})['"]?/i)
    if (dbMatch?.[1]) {
      databases.add(dbMatch[1].toLowerCase())
    }
  }
  return { hosts, databases }
}

/**
 * L1 read-only static config scanner: extracts ONLY explicit hostnames & database names from local
 * `application*.{yml,properties}` / `bootstrap*.yml` / `.env*`. Never reads, logs, or returns passwords.
 */
export async function scanLocalConfigClues(repoPath: string): Promise<LocalConfigClue[]> {
  if (!repoPath) return []
  const clues: LocalConfigClue[] = []
  const dirsToCheck = new Set<string>(CONFIG_DIRS)

  // Also check 1-level sub-modules (e.g. `<module>/src/main/resources`) for multi-module repos.
  try {
    const topEntries = await fsp.readdir(repoPath, { withFileTypes: true })
    let moduleCount = 0
    for (const entry of topEntries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist') continue
      if (++moduleCount > 24) break
      dirsToCheck.add(path.join(entry.name, 'src', 'main', 'resources'))
    }
  } catch { /* ignore */ }

  let scannedFiles = 0
  for (const relDir of dirsToCheck) {
    const fullDir = relDir ? path.join(repoPath, relDir) : repoPath
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fsp.readdir(fullDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !CONFIG_FILE_RE.test(entry.name)) continue
      if (++scannedFiles > 40) break
      const fullFile = path.join(fullDir, entry.name)
      try {
        const stat = await fsp.stat(fullFile)
        if (stat.size > MAX_CONFIG_FILE_BYTES) continue
        const content = await fsp.readFile(fullFile, 'utf8')
        const { hosts, databases } = extractCluesFromText(content)
        if (hosts.size > 0 || databases.size > 0) {
          clues.push({
            file: relDir ? path.posix.join(relDir.replace(/\\/g, '/'), entry.name) : entry.name,
            hosts: [...hosts],
            databases: [...databases]
          })
        }
      } catch { /* unreadable config file is ignored */ }
    }
  }
  return clues
}

// ---------------------------------------------------------------- L3 Repo Table Name Extractor ----------------------------------------------------------------

const CODE_FILE_RE = /\.(?:java|kt|ts|tsx|js|go|py|sql|prisma|xml)$/i
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'target', 'out', '.orca', 'vendor', '.venv'])

/** Extracts characteristic table names from the local repository for L3 on-demand read-only verification. */
export async function extractRepoTableNames(repoPath: string, maxTables = 30): Promise<string[]> {
  if (!repoPath) return []
  const tables = new Set<string>()
  const queue: Array<{ dir: string; depth: number }> = [{ dir: repoPath, depth: 0 }]
  let scannedFiles = 0
  const maxFiles = 250

  while (queue.length > 0 && scannedFiles < maxFiles && tables.size < maxTables) {
    const current = queue.shift()!
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (scannedFiles >= maxFiles || tables.size >= maxTables) break
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.') && current.depth < 6) {
          queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 })
        }
        continue
      }
      if (!entry.isFile() || !CODE_FILE_RE.test(entry.name)) continue
      scannedFiles++
      const full = path.join(current.dir, entry.name)
      try {
        const stat = await fsp.stat(full)
        if (stat.size > 200 * 1024) continue
        const text = await fsp.readFile(full, 'utf8')
        const patterns = [
          /@TableName\s*\(\s*(?:value\s*=\s*)?["'`]([a-zA-Z_][a-zA-Z0-9_]{2,63})["'`]/g,
          /@Table\s*\([^)]*name\s*=\s*["'`]([a-zA-Z_][a-zA-Z0-9_]{2,63})["'`]/g,
          /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:[`"][a-zA-Z0-9_]+[`"]\.)?[`"]?([a-zA-Z_][a-zA-Z0-9_]{2,63})[`"]?/gi,
          /@@map\s*\(\s*["']([a-zA-Z_][a-zA-Z0-9_]{2,63})["']\s*\)/g,
          /__tablename__\s*=\s*["']([a-zA-Z_][a-zA-Z0-9_]{2,63})["']/g
        ]
        for (const re of patterns) {
          for (const m of text.matchAll(re)) {
            const tbl = m[1]?.toLowerCase()
            if (tbl && tbl.length >= 3 && !/^(?:table|dual|test|temp|tmp|users?)$/i.test(tbl)) {
              tables.add(tbl)
              if (tables.size >= maxTables) break
            }
          }
        }
      } catch { /* skip unreadable file */ }
    }
  }
  return [...tables]
}

// ---------------------------------------------------------------- APM Runtime Dependency Discovery (observe dependencies) ----------------------------------------------------------------

const OBSERVE_TIMEOUT_MS = 15_000
const OBSERVE_CACHE_TTL_MS = 15 * 60 * 1000
const OBSERVE_EMPTY_TTL_MS = 3 * 60 * 1000
const OBSERVE_CONCURRENCY = 3
const OBSERVE_WINDOW_HOURS = 48
const OBSERVE_MAX_APPS = 8

const SQL_CALL_TYPES = new Set([
  'MYSQL', 'MARIADB', 'POSTGRES', 'POSTGRESQL', 'PG', 'POLARDB', 'OCEANBASE', 'TIDB', 'EDGEMYSQL', 'SQL', 'JDBC'
])
const NON_SQL_CALL_TYPES = new Set([
  'REDIS', 'KAFKA', 'ROCKETMQ', 'RABBITMQ', 'MQ', 'MONGO', 'MONGODB', 'ES', 'ELASTICSEARCH',
  'DUBBO', 'HTTP', 'HTTPS', 'GRPC', 'RPC', 'THRIFT', 'MEMCACHED', 'OSS', 'S3', 'MINIO', 'NACOS', 'ZK', 'ZOOKEEPER'
])

type ObserveAppCacheEntry = {
  repoKey: string
  at: number
  ttl: number
  deps: CCloudRuntimeDependency[]
}
const observeAppCache = new Map<string, ObserveAppCacheEntry>()

function canonicalRepoKey(repoPath: string): string {
  const resolved = path.resolve(repoPath)
  try { return realpathSync(resolved) } catch { return resolved }
}

function observeAppCacheKey(repoKey: string, clusterId: number, appId: string, psdcloudId?: number): string {
  return `${repoKey}|${clusterId}|${appId}|${psdcloudId ?? ''}`
}

export function clearCCloudObserveCache(repoPath?: string): void {
  if (!repoPath) {
    observeAppCache.clear()
    return
  }
  const key = canonicalRepoKey(repoPath)
  for (const [entryKey, entry] of [...observeAppCache.entries()]) {
    if (entry.repoKey === key) observeAppCache.delete(entryKey)
  }
}

/** Returns all fresh cached runtime dependencies for a repository (0 CLI calls). */
export function getCachedCCloudObserveDeps(repoPath: string, now = Date.now()): CCloudRuntimeDependency[] {
  const key = canonicalRepoKey(repoPath)
  const out: CCloudRuntimeDependency[] = []
  for (const [entryKey, entry] of [...observeAppCache.entries()]) {
    if (entry.repoKey !== key) continue
    if (now - entry.at >= entry.ttl) {
      observeAppCache.delete(entryKey)
      continue
    }
    out.push(...entry.deps)
  }
  return out
}

/** Normalizes a host string by stripping protocol, path, port and lowercasing. */
export function normalizeHostName(raw: string | undefined | null): string {
  if (!raw || typeof raw !== 'string') return ''
  let value = raw.trim().toLowerCase()
  if (!value) return ''
  value = value.replace(/^[a-z0-9+.-]+:\/\//, '')
  const slash = value.indexOf('/')
  if (slash >= 0) value = value.slice(0, slash)
  const at = value.lastIndexOf('@')
  if (at >= 0) value = value.slice(at + 1)
  // Strip `:port` (IPv4/domain; ignore bare IPv6 without brackets)
  const colon = value.lastIndexOf(':')
  if (colon > 0 && /^\d+$/.test(value.slice(colon + 1)) && !value.includes(']')) {
    value = value.slice(0, colon)
  }
  return value.trim()
}

function appEnvForObserve(app: CCloudApp): string {
  return normalizeCCloudEnv(app.envType ?? app.envName ?? app.displayName ?? '')
}

function isCanonicalEnvName(app: CCloudApp): boolean {
  const raw = (app.envName ?? app.envType ?? '').trim().toLowerCase()
  return raw === 'fat' || raw === 'test' || raw === 'dev' || raw === 'uat' || raw === 'pro' || raw === 'prod'
}

function appBackendPriority(appName: string): number {
  const lower = appName.toLowerCase()
  if (/(?:provider|dubbo|core|service|server|dao|repo|data)/.test(lower)) return 0
  if (/(?:consumer|worker|schedule|job|task|sync)/.test(lower)) return 1
  if (/(?:api|bff|gateway|web|admin)/.test(lower)) return 2
  return 3
}

/**
 * Selects up to `maxApps` apps to query via `observe dependencies`, matching the active env filter,
 * deduplicating secondary sub-envs (e.g. preferring `fat` over `fatone` for the same appName),
 * and prioritizing backend/data-access services.
 */
export function selectAppsForObserve(
  apps: CCloudApp[],
  envFilter?: string,
  maxApps = OBSERVE_MAX_APPS
): CCloudApp[] {
  const valid = apps.filter((app) =>
    typeof app.appId === 'string' && app.appId.trim().length > 0 &&
    Number.isInteger(Number(app.clusterId)) && Number(app.clusterId) > 0
  )
  const filter = (envFilter ?? 'non-pro').trim().toLowerCase()
  const filtered = valid.filter((app) => {
    const env = appEnvForObserve(app)
    if (!filter || filter === 'all') return true
    if (filter === 'non-pro' || filter === 'auto') return env !== 'pro'
    return env === filter
  })

  const scored = filtered.map((app) => {
    const env = appEnvForObserve(app)
    const canonical = isCanonicalEnvName(app) ? 0 : 1
    const envRank = envSortOrder(env)
    const roleRank = appBackendPriority(app.appName ?? '')
    return { app, env, canonical, envRank, roleRank }
  })
  scored.sort((a, b) =>
    a.canonical - b.canonical ||
    a.envRank - b.envRank ||
    a.roleRank - b.roleRank ||
    String(a.app.appName ?? '').localeCompare(String(b.app.appName ?? ''))
  )

  // Prefer one canonical app per (appName, normalizedEnv) before adding sub-env variants.
  const primaryByEnv = new Map<string, CCloudApp[]>()
  const secondary: CCloudApp[] = []
  const seenGroup = new Set<string>()
  const seenAppId = new Set<string>()
  for (const entry of scored) {
    const appId = entry.app.appId!.trim()
    const idKey = `${entry.app.clusterId}:${appId}`
    if (seenAppId.has(idKey)) continue
    seenAppId.add(idKey)
    const groupKey = `${(entry.app.appName ?? appId).trim().toLowerCase()}|${entry.env}`
    if (!seenGroup.has(groupKey)) {
      seenGroup.add(groupKey)
      const list = primaryByEnv.get(entry.env) ?? []
      list.push(entry.app)
      primaryByEnv.set(entry.env, list)
    } else {
      secondary.push(entry.app)
    }
  }
  const primary: CCloudApp[] = []
  const envQueues = [...primaryByEnv.entries()]
    .sort((a, b) => envSortOrder(a[0]) - envSortOrder(b[0]) || a[0].localeCompare(b[0]))
    .map(([, list]) => [...list])
  // Round-robin across environments so `all` / `non-pro` cover every active env (e.g. test + dev + pro) within maxApps.
  let remaining = true
  while (remaining) {
    remaining = false
    for (const queue of envQueues) {
      const next = queue.shift()
      if (next) {
        primary.push(next)
        remaining = true
      }
    }
  }
  return [...primary, ...secondary].slice(0, Math.max(1, maxApps))
}

function isSqlDependency(callTypeName: string, db: string): boolean {
  const upper = callTypeName.trim().toUpperCase()
  if (SQL_CALL_TYPES.has(upper)) return true
  if (NON_SQL_CALL_TYPES.has(upper)) return false
  return Boolean(db)
}

function formatRfc3339Utc(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/** Fetches APM runtime SQL dependencies for a single app with 15-minute TTL caching and silent error fallback. */
export async function fetchAppRuntimeDependencies(
  repoPath: string,
  app: CCloudApp,
  options?: { refresh?: boolean; signal?: AbortSignal; now?: number; timeoutMs?: number }
): Promise<{ deps: CCloudRuntimeDependency[]; fromCache: boolean }> {
  const appId = app.appId?.trim() ?? ''
  const clusterId = Number(app.clusterId)
  if (!appId || !Number.isInteger(clusterId) || clusterId < 1) {
    return { deps: [], fromCache: true }
  }
  const psdcloudId = Number.isInteger(Number(app.psdcloudId)) && Number(app.psdcloudId) > 0
    ? Number(app.psdcloudId)
    : undefined
  const repoKey = canonicalRepoKey(repoPath)
  const key = observeAppCacheKey(repoKey, clusterId, appId, psdcloudId)
  const now = options?.now ?? Date.now()

  if (!options?.refresh) {
    const cached = observeAppCache.get(key)
    if (cached && now - cached.at < cached.ttl) {
      return { deps: cached.deps, fromCache: true }
    }
  }
  if (options?.signal?.aborted) {
    throw new QueryError('运行态依赖查询已取消。')
  }

  const endTime = formatRfc3339Utc(now)
  const startTime = formatRfc3339Utc(now - OBSERVE_WINDOW_HOURS * 3600 * 1000)
  const args = [
    'observe', 'dependencies',
    '--cluster-id', String(clusterId),
    '--app-id', appId,
    ...(psdcloudId ? ['--psdcloud-id', String(psdcloudId)] : []),
    '--start-time', startTime,
    '--end-time', endTime,
    '--request-timeout', String(Math.max(1, Math.round((options?.timeoutMs ?? OBSERVE_TIMEOUT_MS) / 1000)))
  ]

  let stdout: string
  try {
    stdout = await runCCloudCli(args, repoPath, options?.signal, options?.timeoutMs ?? OBSERVE_TIMEOUT_MS)
  } catch (error) {
    if (options?.signal?.aborted) throw error
    observeAppCache.set(key, { repoKey, at: now, ttl: OBSERVE_EMPTY_TTL_MS, deps: [] })
    return { deps: [], fromCache: false }
  }

  const parsed = parseCliJson(stdout) as {
    data?: {
      appName?: unknown
      dependencies?: Array<{
        callTypeName?: unknown
        calleeHost?: unknown
        db?: unknown
        calleeMetadata?: { host?: unknown; db?: unknown; port?: unknown; clusterId?: unknown } | null
      }>
    }
  } | null

  const rawDeps = Array.isArray(parsed?.data?.dependencies) ? parsed!.data!.dependencies! : []
  const appName = (typeof parsed?.data?.appName === 'string' && parsed.data.appName.trim())
    || app.appName?.trim()
    || appId
  const env = appEnvForObserve(app)
  const envName = (app.envName ?? app.envType ?? '').trim() || undefined

  const deps: CCloudRuntimeDependency[] = []
  const seenDep = new Set<string>()
  for (const dep of rawDeps) {
    const callTypeName = typeof dep.callTypeName === 'string' ? dep.callTypeName.trim() : ''
    const dbRaw = (typeof dep.db === 'string' && dep.db.trim())
      || (typeof dep.calleeMetadata?.db === 'string' && dep.calleeMetadata.db.trim())
      || ''
    if (!isSqlDependency(callTypeName, dbRaw)) continue
    const hostRaw = (typeof dep.calleeHost === 'string' && dep.calleeHost.trim())
      || (typeof dep.calleeMetadata?.host === 'string' && dep.calleeMetadata.host.trim())
      || ''
    const calleeHost = normalizeHostName(hostRaw)
    if (!calleeHost) continue
    const portNum = Number(dep.calleeMetadata?.port)
    const port = Number.isInteger(portNum) && portNum > 0 ? portNum : undefined
    const depKey = `${calleeHost}|${dbRaw.toLowerCase()}|${callTypeName.toUpperCase()}`
    if (seenDep.has(depKey)) continue
    seenDep.add(depKey)
    deps.push({
      appId,
      appName,
      clusterId,
      env,
      ...(envName ? { envName } : {}),
      callTypeName: callTypeName || 'SQL',
      calleeHost,
      ...(dbRaw ? { db: dbRaw } : {}),
      ...(port ? { port } : {})
    })
  }

  observeAppCache.set(key, {
    repoKey,
    at: now,
    ttl: deps.length > 0 ? OBSERVE_CACHE_TTL_MS : OBSERVE_EMPTY_TTL_MS,
    deps
  })
  if (observeAppCache.size > 400) {
    const oldest = [...observeAppCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) observeAppCache.delete(oldest[0])
  }
  return { deps, fromCache: false }
}

/**
 * Discovers APM runtime SQL dependencies for a repository's `.ccloud.yml` apps with bounded concurrency,
 * TTL caching, AbortSignal cancellation, and silent fallback on cold/unreachable apps.
 */
export async function discoverCCloudRuntimeDependencies(
  repoPath: string,
  config: CCloudRepoConfig,
  options?: { env?: string; refresh?: boolean; signal?: AbortSignal; maxApps?: number; concurrency?: number; now?: number; timeoutMs?: number }
): Promise<{ dependencies: CCloudRuntimeDependency[]; queriedApps: number; fromCache: boolean }> {
  const apps = selectAppsForObserve(config.apps ?? [], options?.env, options?.maxApps ?? OBSERVE_MAX_APPS)
  if (apps.length === 0) {
    return { dependencies: getCachedCCloudObserveDeps(repoPath, options?.now), queriedApps: 0, fromCache: true }
  }
  const concurrency = Math.max(1, Math.min(OBSERVE_CONCURRENCY, options?.concurrency ?? OBSERVE_CONCURRENCY))
  let nextIdx = 0
  let anyLiveQuery = false

  const worker = async (): Promise<void> => {
    while (nextIdx < apps.length) {
      if (options?.signal?.aborted) return
      const app = apps[nextIdx++]
      const res = await fetchAppRuntimeDependencies(repoPath, app, options)
      if (!res.fromCache) anyLiveQuery = true
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, apps.length) }, () => worker()))
  return {
    dependencies: getCachedCCloudObserveDeps(repoPath, options?.now),
    queriedApps: apps.length,
    fromCache: !anyLiveQuery
  }
}

// ---------------------------------------------------------------- L0/L1/L2 Smart Recognition Engine ----------------------------------------------------------------

const CCLOUD_STOP_TOKENS = new Set([
  'seewo', 'cvte', 'server', 'service', 'services', 'app', 'apps', 'api', 'backend', 'admin',
  'web', 'client', 'system', 'core', 'common', 'base', 'cloud', 'paas', 'mysql', 'polardb', 'postgres',
  'dev', 'test', 'fat', 'pro', 'prod', 'uat', 'pre', 'sit', 'stress', 'master', 'slave', 'rds',
  '服务', '系统', '平台', '应用', '管理', '测试', '开发', '生产', '后端', '前端', '数据库'
])

function stemToken(token: string): string {
  if (/[\u4e00-\u9fff]/.test(token)) return token
  if (token.length > 4 && token.endsWith('ies')) return token.slice(0, -3) + 'y'
  if (token.length > 4 && token.endsWith('es') && !/(?:ses|xes|zes|ches|shes)$/.test(token)) return token
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1)
  return token
}

function ccloudNormalize(text: string): string {
  return text.toLowerCase().replace(/seewo[\s_-]*/g, '').replace(/[^a-z0-9\u4e00-\u9fff]/g, '')
}

/** Splits camelCase, snake_case, kebab-case and CJK words, applies light stemming and stop-word filtering. */
export function ccloudTokens(text: string): string[] {
  const splitCamel = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
  const raw = splitCamel
    .toLowerCase()
    .replace(/seewo[\s_-]*/g, ' ')
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
  const out = new Set<string>()
  for (const part of raw) {
    if (!part) continue
    const stemmed = stemToken(part)
    const minLen = /[\u4e00-\u9fff]/.test(stemmed) ? 2 : 3
    if (stemmed.length >= minLen && !CCLOUD_STOP_TOKENS.has(stemmed) && !CCLOUD_STOP_TOKENS.has(part)) {
      out.add(stemmed)
    }
  }
  return [...out]
}

function appKey(app: CCloudApp): string {
  return `${app.teamId ?? ''}|${app.clusterId ?? ''}`
}

function resourceKey(resource: CCloudResourceCandidate): string {
  return `${resource.teamId ?? ''}|${resource.clusterId}`
}

export type RecognitionOptions = {
  history?: CCloudHistoryEntry[]
  configClues?: LocalConfigClue[]
  probedMatches?: Map<string, string[]>
  runtimeDeps?: CCloudRuntimeDependency[]
}

function candidateUid(item: Pick<CCloudResourceCandidate, 'clusterId' | 'resourceId' | 'psdcloudId'>): string {
  return `${item.clusterId}:${item.resourceId}:${item.psdcloudId ?? ''}`
}

function calibrateEnvFromDeps(deps: CCloudRuntimeDependency[]): string | null {
  const known = deps.map((d) => normalizeCCloudEnv(d.env)).filter((e) => e !== 'unknown')
  if (known.length === 0) return null
  if (known.includes('pro')) return 'pro'
  return known.sort((a, b) => envSortOrder(a) - envSortOrder(b) || a.localeCompare(b))[0] ?? null
}

/**
 * Builds a project -> environment -> databases mapping using the 5-layer smart recognition pipeline:
 * - runtime: APM `observe dependencies` exact calleeHost (+ db) matching & mixed-cluster env calibration
 * - L0: History memory (last used DB for this repo/env)
 * - L1: Local static config clues (exact host/dbName from application*.yml / .env*)
 * - L2: Structured scoring (repoName + apps[].projectName/appName + buildTemplates[].name + resource.desc
 *       + teamId cardinality weighting so small dedicated teams outrank large shared teams)
 * - L3: Optional probed table-name matches
 */
export function buildCCloudEnvironmentGroups(
  config: CCloudRepoConfig,
  projectName: string,
  repoPath: string,
  options: RecognitionOptions = {}
): {
  environments: CCloudEnvironmentGroup[]
  appNames: string[]
  resources: CCloudResourceCandidate[]
  recommended: CCloudRankedResource[]
  others: CCloudRankedResource[]
} {
  const rawCandidates = mapCCloudConfig(config, repoPath, projectName)
  const runtimeDeps = options.runtimeDeps ?? []

  // Match runtime APM dependencies first so mixed-cluster env calibration applies before grouping.
  const runtimeHitsByUid = new Map<string, { deps: CCloudRuntimeDependency[]; exactDbMatch: boolean }>()
  const candidates: CCloudResourceCandidate[] = rawCandidates.map((item) => {
    if (runtimeDeps.length === 0) return item
    const hosts = new Set(
      [item.masterHost, item.slaveHost, item.readHost].map(normalizeHostName).filter(Boolean)
    )
    if (hosts.size === 0) return item
    const names = new Set(
      [item.name, item.identity].map((v) => (v ?? '').trim().toLowerCase()).filter(Boolean)
    )
    const matched: CCloudRuntimeDependency[] = []
    let exactDbMatch = false
    for (const dep of runtimeDeps) {
      const depHost = normalizeHostName(dep.calleeHost)
      if (!depHost || !hosts.has(depHost)) continue
      const depDb = (dep.db ?? '').trim().toLowerCase()
      if (depDb) {
        if (!names.has(depDb)) continue
        exactDbMatch = true
        matched.push(dep)
      } else {
        matched.push(dep)
      }
    }
    if (matched.length === 0) return item
    runtimeHitsByUid.set(candidateUid(item), { deps: matched, exactDbMatch })
    const calibratedEnv = calibrateEnvFromDeps(matched)
    if (calibratedEnv) {
      return {
        ...item,
        env: calibratedEnv,
        envSource: 'runtime',
        production: calibratedEnv === 'pro'
      }
    }
    return item
  })

  const apps = config.apps ?? []
  const buildTemplates = config.buildTemplates ?? []
  const appNames = [...new Set(apps.map((app) => app.appName?.trim()).filter((name): name is string => Boolean(name)))]

  const workspaceTokens = ccloudTokens(`${projectName} ${path.basename(repoPath)}`)
  const projectApps = workspaceTokens.length
    ? apps.filter((app) =>
        ccloudTokens(`${app.projectName ?? ''} ${app.appName ?? ''} ${app.displayName ?? ''}`)
          .some((token) => workspaceTokens.includes(token))
      )
    : []

  const templateTokens = buildTemplates.flatMap((tpl) => ccloudTokens(tpl.name ?? ''))
  const appSource = projectApps.length ? projectApps : apps
  const appTextTokens = appSource.flatMap((app) => ccloudTokens(`${app.projectName ?? ''} ${app.appName ?? ''} ${app.displayName ?? ''}`))
  const similarityTokens = [...new Set([...workspaceTokens, ...appTextTokens, ...templateTokens])]

  // Count how many SQL resources belong to each teamId to attenuate large shared public teams.
  const teamResourceCounts = new Map<string, number>()
  for (const item of candidates) {
    if (item.teamId) {
      teamResourceCounts.set(item.teamId, (teamResourceCounts.get(item.teamId) ?? 0) + 1)
    }
  }

  const allAppKeys = new Set(apps.map(appKey))
  const allClusterIds = new Set(apps.map((app) => app.clusterId).filter((id): id is number => Number.isInteger(id)))
  const projectAppKeys = new Set(projectApps.map(appKey))
  const projectClusterIds = new Set(projectApps.map((app) => app.clusterId).filter((id): id is number => Number.isInteger(id)))
  const projectTeamIds = new Set(projectApps.map((app) => app.teamId).filter((id): id is string => Boolean(id)))

  const historyByUid = new Map<string, CCloudHistoryEntry>()
  for (const entry of options.history ?? []) {
    historyByUid.set(candidateUid(entry), entry)
  }
  const clues = options.configClues ?? []
  const probedMatches = options.probedMatches ?? new Map<string, string[]>()

  const ranked: CCloudRankedResource[] = candidates.map((item) => {
    const uid = candidateUid(item)
    const reasons: string[] = []
    let tier: CCloudMatchTier = 'other'
    let score = 0

    // Highest priority: APM runtime dependency exact match
    const runtimeHit = runtimeHitsByUid.get(uid)
    if (runtimeHit && runtimeHit.deps.length > 0) {
      tier = 'runtime'
      const sameCluster = runtimeHit.deps.some((d) => d.clusterId === item.clusterId)
      score += (runtimeHit.exactDbMatch ? 900 : 720) + (sameCluster ? 20 : 0)
      const seenLabels = new Set<string>()
      for (const dep of runtimeHit.deps) {
        const envTag = dep.envName || dep.env
        const label = `运行态依赖 · ${dep.appName}${envTag && envTag !== 'unknown' ? ` (${envTag})` : ''}${dep.db ? ` · ${dep.db}` : ''}`
        if (seenLabels.has(label)) continue
        seenLabels.add(label)
        reasons.push(label)
        if (seenLabels.size >= 2) break
      }
    }

    // L0: History memory
    const hist = historyByUid.get(uid)
    if (hist) {
      if (tier === 'other') tier = 'L0'
      score += 500
      reasons.push('上次使用')
    }

    // L3: Probed table-name verification
    const matchedTables = probedMatches.get(uid)
    if (matchedTables && matchedTables.length > 0) {
      if (tier === 'other') tier = 'L3'
      score += 360 + Math.min(matchedTables.length, 10) * 15
      reasons.push(`表名核验命中: ${matchedTables.slice(0, 3).join(', ')}`)
    }

    // L1: Local static config exact clues (host / dbName)
    const itemNameLower = item.name.toLowerCase()
    const itemIdLower = (item.identity ?? '').toLowerCase()
    const itemHostLower = item.masterHost.toLowerCase()
    let l1Hit = false
    for (const clue of clues) {
      const dbHit = clue.databases.some((db) => db === itemNameLower || (itemIdLower && db === itemIdLower))
      const hostHit = Boolean(itemHostLower) && clue.hosts.some((h) => h === itemHostLower)
      if (dbHit || hostHit) {
        l1Hit = true
        if (tier === 'other') tier = 'L1'
        score += (dbHit ? 220 : 0) + (hostHit ? 140 : 0)
        const tag = dbHit && hostHit ? '库名+主机' : dbHit ? '库名' : '主机'
        reasons.push(`配置命中 ${clue.file} (${tag})`)
        break
      }
    }

    // L2: Structured scoring (name/identity/desc/host tokens + teamId cardinality weighting)
    const haystack = ccloudNormalize(`${item.name} ${item.identity ?? ''} ${item.desc ?? ''} ${item.masterHost}`)
    const matchedTokens = similarityTokens.filter((token) => haystack.includes(token))
    const workspaceHits = workspaceTokens.filter((token) => haystack.includes(token))
    const nameScore = matchedTokens.length + workspaceHits.length
    if (matchedTokens.length > 0) {
      if (tier === 'other') tier = 'L2'
      score += 100 + nameScore * 18
      reasons.push(`名称匹配: ${matchedTokens.slice(0, 3).join(', ')}`)
    }

    const key = resourceKey(item)
    const teamClusterLink = allAppKeys.has(key)
    const clusterLink = allClusterIds.has(item.clusterId)
    const exactTeamClusterLink = Boolean(item.teamId) && projectAppKeys.has(key)
    const projectLink = exactTeamClusterLink || projectClusterIds.has(item.clusterId)
    const teamSize = item.teamId ? (teamResourceCounts.get(item.teamId) ?? 1) : 999
    // Small dedicated business teams (<= 12 DBs) with exact (teamId, clusterId) link to the project's app;
    // large shared teams (> 12 DBs) or mere shared clusterId alone must NOT falsely flood recommendations.
    const teamWeight = teamSize <= 6 ? 12 : teamSize <= 15 ? 7 : teamSize <= 35 ? 3 : 0
    if (item.teamId && projectTeamIds.has(item.teamId) && teamWeight > 0) {
      score += teamWeight
      if (matchedTokens.length === 0 && !l1Hit && !hist && teamSize <= 12 && exactTeamClusterLink) {
        if (tier === 'other') tier = 'L2'
        score += 60
        reasons.push('专属团队关联')
      }
    } else if (projectLink) {
      score += 5
    } else if (teamClusterLink) {
      score += 3
    } else if (clusterLink) {
      score += 1
    }

    const related = tier !== 'other' || (matchedTokens.length > 0) || (projectApps.length > 0 && exactTeamClusterLink && teamSize <= 12)
    if (related && tier === 'other') tier = 'L2'
    if (item.production) score -= 25

    return { item, related, score, tier, reasons }
  })

  // Non-production always sorts before production; within that, higher score and env priority win.
  const compare = (a: CCloudRankedResource, b: CCloudRankedResource) =>
    Number(a.item.production) - Number(b.item.production) ||
    b.score - a.score ||
    envSortOrder(a.item.env) - envSortOrder(b.item.env) ||
    a.item.name.localeCompare(b.item.name) ||
    a.item.resourceId - b.item.resourceId

  const environments: CCloudEnvironmentGroup[] = ccloudEnvs(candidates).map((env) => {
    const inEnv = ranked.filter((entry) => entry.item.env === env)
    return {
      env,
      projectDatabases: inEnv.filter((entry) => entry.related).sort(compare),
      otherResources: inEnv.filter((entry) => !entry.related).sort(compare)
    }
  })

  const recommended = ranked.filter((entry) => entry.related).sort(compare)
  const others = ranked.filter((entry) => !entry.related).sort(compare)
  return { environments, appNames, resources: candidates, recommended, others }
}
