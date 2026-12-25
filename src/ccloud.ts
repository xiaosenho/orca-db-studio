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
const QUERY_SPACING_MS = 150

/** Single-worker queue with spacing so quick queries never burst the CCloud API. */
let queryQueue: Promise<void> = Promise.resolve()
let lastQueryAt = 0

function enqueueQuery<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const queued = queryQueue.then(async () => {
    if (signal?.aborted) throw new QueryError('查询已取消。')
    const wait = QUERY_SPACING_MS - (Date.now() - lastQueryAt)
    if (lastQueryAt && wait > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, wait)
        const onAbort = () => {
          clearTimeout(timer)
          reject(new QueryError('查询已取消。'))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (signal?.aborted) throw new QueryError('查询已取消。')
    try {
      return await run()
    } finally {
      lastQueryAt = Date.now()
    }
  })
  queryQueue = queued.then(() => undefined, () => undefined)
  return queued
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

export async function runCCloudCli(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const binary = await resolveCliBinary()
  try {
    const result = await execFileAsync(binary, args, {
      cwd,
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: CLI_MAX_BUFFER,
      windowsHide: true,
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
}): Promise<CCloudQueryResult> {
  const dialect = options.dialect ?? 'ccloud'
  assertCCloudReadOnlyStatement(options.sql, dialect)
  const rawCommand = formatCCloudRawCommand(options.sql)
  const stdout = await enqueueQuery(() => runCCloudCli([
    'resource', 'query',
    '--cluster-id', String(options.clusterId),
    '--resource-id', String(options.resourceId),
    ...(options.psdcloudId ? ['--psdcloud-id', String(options.psdcloudId)] : []),
    '--raw-command', rawCommand
  ], options.repoPath, options.signal), options.signal)
  const parsed = parseCliJson(stdout) as { data?: { querySuccess?: unknown; message?: unknown; result?: unknown } } | null
  const data = parsed?.data
  if (!data || typeof data !== 'object') {
    const detail = sanitizeErrorMessage(stdout.trim()).slice(0, 400)
    throw new QueryError(authHint(`CCloud CLI 返回了无法识别的响应${detail ? `：${detail}` : '，请检查 CLI 版本与登录状态。'}`))
  }
  if (data.querySuccess !== true) {
    const message = typeof data.message === 'string' && data.message ? sanitizeErrorMessage(data.message) : 'CCloud 查询失败'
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
  if (raw === 'fat' || raw === 'test' || raw === 'qa' || raw === 'testing' || raw === 'sit') return 'test'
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
      const name = String(resource.name ?? resource.identity ?? `resource-${resourceId}`)
      candidates.push({
        clusterId,
        resourceId,
        resourceType,
        name,
        masterHost: String(resource.masterHost ?? ''),
        env,
        envSource,
        ...(clusterName ? { clusterName } : {}),
        ...(psdcloudId !== undefined ? { psdcloudId } : {}),
        production,
        ...(resource.identity ? { identity: String(resource.identity) } : {}),
        ...(resource.desc ? { desc: String(resource.desc) } : {}),
        ...(resource.teamId ? { teamId: String(resource.teamId) } : {}),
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
}

function candidateUid(item: Pick<CCloudResourceCandidate, 'clusterId' | 'resourceId' | 'psdcloudId'>): string {
  return `${item.clusterId}:${item.resourceId}:${item.psdcloudId ?? ''}`
}

/**
 * Builds a project -> environment -> databases mapping using the 4-layer smart recognition pipeline:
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
  const candidates = mapCCloudConfig(config, repoPath, projectName)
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

    // L0: History memory
    const hist = historyByUid.get(uid)
    if (hist) {
      tier = 'L0'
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
