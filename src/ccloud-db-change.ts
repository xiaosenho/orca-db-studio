// CCloud database change pipeline runner & parsers (`sql-audit`, `database-change --yes`,
// `pipeline search`, `pipeline summary`).
// Strictly uses execFile argument arrays (zero shell interpolation), validates dynamic pipeline URLs
// strictly as http(s) (zero hardcoded internal domains), never auto-retries uncertain submissions,
// and never stores or logs credentials.
import { execFile } from 'node:child_process'
import { constants as fsConstants, promises as fsp } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readCCloudConfig, resolveCCloudResourceMetadataFromConfig } from './ccloud'
import {
  CREATE_INDEX_REMINDER,
  containsCreateIndexStatement,
  isCCloudProEnvironment,
  isEligibleDbChangeEngine,
  sanitizeExternalUrl,
  validateDbChangeSubmission
} from './ccloud-sql'
import { normalizeCCloudEnvName } from './connections'
import type {
  CCloudDbChangePipelineItem,
  CCloudDbChangeRoutingMeta,
  CCloudListDbChangePipelinesResult,
  CCloudPipelineNodeSummary,
  CCloudSqlAuditResult,
  CCloudSubmitDbChangeResult,
  ConnectionMeta
} from './protocol'
import { sanitizeErrorMessage } from './query'

export const DEFAULT_DB_CHANGE_TIMEOUT_MS = 45_000
export const DEFAULT_PIPELINE_LIST_TIMEOUT_MS = 16_000
export const DEFAULT_METADATA_LOOKUP_TIMEOUT_MS = 8_000

const MAX_SQL_LENGTH = 1_048_576
const MAX_CLI_BUFFER = 8 * 1024 * 1024
const SAFE_APP_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
const AUTH_REQUIRED_RE =
  /\[AUTH_REQUIRED\]|\bAUTH_REQUIRED\b|请先执行\s+ccloud-cli\s+auth\s+login|当前未登录|登录已失效|登录凭证无效|not logged in|unauthorized/i
const OUTCOME_UNKNOWN_RE = /DATABASE_CHANGE_START_OUTCOME_UNKNOWN/i

export type CCloudExecFileResult = {
  stdout: string
  stderr: string
  exitCode: number
  timedOut?: boolean
  aborted?: boolean
  notFound?: boolean
  errorMessage?: string
}

export type CCloudExecFileRunner = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    timeoutMs: number
    signal?: AbortSignal
    env?: NodeJS.ProcessEnv
  }
) => Promise<CCloudExecFileResult>

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed ? trimmed : null
}

function asFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw.trim())
    return Number.isFinite(n) ? n : null
  }
  return null
}

function asNonNegInt(raw: unknown, fallback = 0): number {
  const n = asFiniteNumber(raw)
  if (n === null || n < 0) return fallback
  return Math.floor(n)
}

export function isCCloudAuthRequired(text: string): boolean {
  return AUTH_REQUIRED_RE.test(text)
}

function extractJsonObject(rawStdout: string): Record<string, unknown> | null {
  const text = rawStdout.trim()
  if (!text) return null
  try {
    const direct = JSON.parse(text)
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct as Record<string, unknown>
    }
  } catch { /* fall back to brace slicing */ }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const sliced = JSON.parse(text.slice(start, end + 1))
    if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
      return sliced as Record<string, unknown>
    }
  } catch { /* invalid json */ }
  return null
}

function extractDataField(rawStdout: string): unknown {
  const root = extractJsonObject(rawStdout)
  if (!root) return null
  return 'data' in root ? root.data : root
}

function formatCliError(stderr: string, stdout: string, fallback: string): string {
  const parsed = extractJsonObject(stdout) ?? extractJsonObject(stderr)
  const structuredMsg =
    asNonEmptyString(parsed?.message) ??
    asNonEmptyString(parsed?.error) ??
    asNonEmptyString((parsed?.data as Record<string, unknown> | undefined)?.message)
  const raw = structuredMsg ?? (stderr.trim() || stdout.trim() || fallback)
  return sanitizeErrorMessage(raw).slice(0, 500) || fallback
}

function buildCliEnv(cliPath?: string | null): NodeJS.ProcessEnv {
  const home = os.homedir()
  const extras = [
    ...(cliPath && path.isAbsolute(cliPath) ? [path.dirname(cliPath)] : []),
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.volta', 'bin')
  ]
  const current = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const merged = [...new Set([...current, ...extras])]
  return {
    ...process.env,
    PATH: merged.join(path.delimiter),
    CCLOUD_DISABLE_UPDATE_CHECK: '1',
    CI: '1'
  }
}

export async function resolveCCloudPipelineCli(): Promise<string> {
  const home = os.homedir()
  const candidates = [
    path.join(home, '.local', 'bin', 'ccloud-cli'),
    '/opt/homebrew/bin/ccloud-cli',
    '/usr/local/bin/ccloud-cli'
  ]
  for (const candidate of candidates) {
    try {
      await fsp.access(candidate, process.platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK)
      return candidate
    } catch { /* try next */ }
  }
  return 'ccloud-cli'
}

export const defaultCCloudExecFileRunner: CCloudExecFileRunner = (file, args, options) => {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ stdout: '', stderr: '', exitCode: 1, aborted: true, errorMessage: 'aborted' })
      return
    }
    execFile(
      file,
      [...args],
      {
        ...(options.cwd ? { cwd: options.cwd } : {}),
        timeout: options.timeoutMs,
        signal: options.signal,
        env: options.env,
        maxBuffer: MAX_CLI_BUFFER,
        windowsHide: true
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 })
          return
        }
        const errObj = err as NodeJS.ErrnoException & {
          killed?: boolean
          code?: string | number
        }
        const notFound = errObj.code === 'ENOENT'
        const aborted = Boolean(options.signal?.aborted) || errObj.code === 'ABORT_ERR'
        const timedOut = !aborted && !notFound && (errObj.killed === true || errObj.code === 'ETIMEDOUT')
        const exitCode = typeof errObj.code === 'number' ? errObj.code : notFound ? 127 : 1
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode,
          ...(timedOut ? { timedOut: true } : {}),
          ...(aborted ? { aborted: true } : {}),
          ...(notFound ? { notFound: true } : {}),
          errorMessage: errObj.message
        })
      }
    )
  })
}

async function withTempSqlFile<T>(sql: string, fn: (sqlFilePath: string) => Promise<T>): Promise<T> {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'db-studio-ccloud-sql-'))
  const sqlFilePath = path.join(tmpDir, 'change.sql')
  try {
    await fsp.writeFile(sqlFilePath, sql, { encoding: 'utf8', mode: 0o600 })
    return await fn(sqlFilePath)
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Resolves complete non-secret CCloud routing metadata for a CCloud connection:
 * 1. Reads persisted `meta.ccloud` fields
 * 2. Smoothly enriches missing fields (`appId`, `appName`, `clusterName`, `teamId`, `env`, `database`, `engine`)
 *    from local `.ccloud.yml` (pure-fs, mtime cached)
 * 3. Optional read-only CLI lookup fallback (`ccloud-cli app detail`) when `allowCliLookup` is true
 *    and `appId` is known while `appName`/`clusterName` is still missing.
 */
export async function resolveCCloudRoutingMeta(
  meta: ConnectionMeta,
  options?: {
    allowCliLookup?: boolean
    cliPath?: string
    execFileRunner?: CCloudExecFileRunner
    signal?: AbortSignal
  }
): Promise<CCloudDbChangeRoutingMeta> {
  const info = meta.ccloud!
  let appId = asNonEmptyString(info.appId)
  let appName = asNonEmptyString(info.appName)
  let clusterName = asNonEmptyString(info.clusterName)
  let teamId = asNonEmptyString(info.teamId)
  let env = normalizeCCloudEnvName(info.env)
  let isPro = isCCloudProEnvironment({ env, isPro: info.isPro, production: meta.production })
  let database = asNonEmptyString(info.database) ?? asNonEmptyString(meta.database) ?? asNonEmptyString(meta.name) ?? ''
  let engine = asNonEmptyString(info.engine) ?? asNonEmptyString(info.resourceType) ?? ''
  let psdcloudId = isPositiveInt(info.psdcloudId) ? info.psdcloudId : null

  const needsConfigEnrich = !appId || !appName || !clusterName || !teamId || env === 'unknown' || !database
  if (needsConfigEnrich && info.repoPath) {
    try {
      const cfg = await readCCloudConfig(info.repoPath)
      if (cfg) {
        const fromCfg = resolveCCloudResourceMetadataFromConfig(cfg, {
          clusterId: info.clusterId,
          resourceId: info.resourceId,
          ...(env !== 'unknown' ? { env } : {}),
          ...(teamId ? { teamId } : {})
        })
        if (!appId && fromCfg.appId) appId = fromCfg.appId
        if (!appName && fromCfg.appName) appName = fromCfg.appName
        if (!clusterName && fromCfg.clusterName) clusterName = fromCfg.clusterName
        if (!teamId && fromCfg.teamId) teamId = fromCfg.teamId
        if (env === 'unknown' && fromCfg.env) env = fromCfg.env
        if (fromCfg.isPro) isPro = true
        if (!database && fromCfg.database) database = fromCfg.database
        if (!engine && fromCfg.engine) engine = fromCfg.engine
        if (!psdcloudId && fromCfg.psdcloudId) psdcloudId = fromCfg.psdcloudId
      }
    } catch { /* local .ccloud.yml absent or unreadable: degrade smoothly */ }
  }

  if (options?.allowCliLookup && (!appName || !clusterName) && appId && SAFE_APP_ID_RE.test(appId)) {
    try {
      const runner = options.execFileRunner ?? defaultCCloudExecFileRunner
      const cliPath = options.cliPath ?? (await resolveCCloudPipelineCli())
      const res = await runner(
        cliPath,
        ['app', 'detail', '--app-id', appId, '--cluster-id', String(info.clusterId), '--request-timeout', '8'],
        {
          timeoutMs: DEFAULT_METADATA_LOOKUP_TIMEOUT_MS,
          signal: options.signal,
          env: buildCliEnv(cliPath)
        }
      )
      if (res.exitCode === 0) {
        const data = extractDataField(res.stdout)
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          const rec = data as Record<string, unknown>
          if (!appName) appName = asNonEmptyString(rec.appName ?? rec.name)
          if (!clusterName) clusterName = asNonEmptyString(rec.clusterName)
          if (!teamId) teamId = asNonEmptyString(rec.teamId)
        }
      }
    } catch { /* read-only enrichment is strictly best-effort */ }
  }

  const missingFields: string[] = []
  if (!clusterName) missingFields.push('clusterName')
  if (!appName && !appId) missingFields.push('appName')
  if (!database) missingFields.push('database')
  if (env === 'unknown') missingFields.push('env')

  return {
    appId,
    appName,
    clusterId: info.clusterId,
    clusterName,
    env,
    isPro,
    resourceId: info.resourceId,
    database,
    engine,
    teamId,
    psdcloudId,
    missingFields
  }
}

export function buildDatabaseChangeCliArgs(
  action: 'sql-audit' | 'database-change',
  params: {
    clusterId: number
    resourceId: number
    sqlFilePath: string
    needDbaApproval?: boolean
    needVerify?: boolean
    verifyStep?: string
  }
): string[] {
  const args: string[] = [
    'pipeline',
    action,
    '--cluster-id',
    String(params.clusterId),
    '--resource-id',
    String(params.resourceId),
    '--sql-file',
    params.sqlFilePath
  ]
  if (params.needDbaApproval === true) {
    args.push('--need-dba-approval')
  }
  if (params.needVerify === true) {
    args.push('--need-verify')
    const step = params.verifyStep?.trim()
    if (step) {
      args.push('--verify-step', step)
    }
  }
  if (action === 'database-change') {
    args.push('--yes')
  }
  args.push('--request-timeout', '30')
  return args
}

function collectStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim())
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      const msg =
        asNonEmptyString(rec.message) ??
        asNonEmptyString(rec.errorMessage) ??
        asNonEmptyString(rec.advice) ??
        asNonEmptyString(rec.reason) ??
        asNonEmptyString(rec.summary)
      const level = asNonEmptyString(rec.level ?? rec.severity ?? rec.errorLevel)
      if (msg) {
        out.push(level ? `[${level}] ${msg}` : msg)
      }
    }
  }
  return out
}

export function parseSqlAuditOutput(rawStdout: string, sql = ''): CCloudSqlAuditResult {
  const hasCreateIndexWarning = containsCreateIndexStatement(sql)
  const localNotices = hasCreateIndexWarning ? [CREATE_INDEX_REMINDER] : []
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: true,
      passed: null,
      summary: 'SQL 预审已返回结果',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      error: null
    }
  }

  const rec = data as Record<string, unknown>
  const warnings: string[] = [
    ...collectStringList(rec.warnings),
    ...collectStringList(rec.errors),
    ...collectStringList(rec.risks)
  ]
  const details: string[] = [
    ...collectStringList(rec.details),
    ...collectStringList(rec.results),
    ...collectStringList(rec.items),
    ...collectStringList(rec.auditItems),
    ...collectStringList(rec.statements)
  ]

  const templateCode = asNonEmptyString(rec.templateCode)
  const autoApproval =
    typeof rec.autoApproval === 'boolean'
      ? rec.autoApproval
      : typeof rec.needDbaApproval === 'boolean'
        ? !rec.needDbaApproval
        : null
  const affectedRows = asFiniteNumber(rec.affectedRows ?? rec.estimateAffectedRows)
  const sqlType = asNonEmptyString(rec.sqlType ?? rec.operationType)

  if (templateCode) details.unshift(`模板: ${templateCode}`)
  if (sqlType) details.push(`语句类型: ${sqlType}`)
  if (affectedRows !== null) details.push(`预估影响行数: ${affectedRows}`)
  if (autoApproval !== null) {
    details.push(autoApproval ? '审批判定: 可自动审批' : '审批判定: 需人工/DBA审批')
  }

  let passed: boolean | null = null
  if (typeof rec.passed === 'boolean') passed = rec.passed
  else if (typeof rec.pass === 'boolean') passed = rec.pass
  else if (typeof rec.success === 'boolean') passed = rec.success
  else {
    const status = asNonEmptyString(rec.status ?? rec.auditStatus ?? rec.result ?? rec.auditResult)?.toUpperCase()
    if (status) {
      if (status.includes('PASS') || status === 'SUCCESS' || status === 'OK') passed = true
      else if (status.includes('FAIL') || status.includes('REJECT') || status.includes('ERROR')) passed = false
    }
  }

  const explicitSummary =
    asNonEmptyString(rec.summary) ??
    asNonEmptyString(rec.message) ??
    asNonEmptyString(rec.infoTip) ??
    asNonEmptyString(rec.auditSummary)

  const summary =
    explicitSummary ??
    (passed === true
      ? 'SQL 预审通过'
      : passed === false
        ? 'SQL 预审未通过，请查看风险提示'
        : warnings.length > 0
          ? `SQL 预审返回 ${warnings.length} 条提示`
          : 'SQL 预审完成')

  return {
    ok: true,
    passed,
    summary,
    warnings: [...new Set(warnings)].slice(0, 12),
    details: [...new Set(details)].slice(0, 12),
    localNotices,
    hasCreateIndexWarning,
    error: null
  }
}

export function parseDatabaseChangeOutput(rawStdout: string): CCloudSubmitDbChangeResult {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      ok: false,
      outcome: 'outcome_unknown',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: '返回结构无法解析（outcome_unknown），禁止自动重试，请点击「查询流水线状态」只读确认。',
      message: '变更发起结果未知，已锁定重试，请只读查询流水线状态。',
      retryBlocked: true
    }
  }

  const rec = data as Record<string, unknown>
  const psdcloudId = asFiniteNumber(rec.psdcloudId)
  const pipelineId = asFiniteNumber(rec.pipelineId)
  const currentSeq = asFiniteNumber(rec.currentSeq)
  const pipelineState = asNonEmptyString(rec.pipelineState ?? rec.state)
  const templateCode = asNonEmptyString(rec.templateCode)
  const rawResultState = asNonEmptyString(rec.resultState)?.toUpperCase() ?? ''
  const warning = asNonEmptyString(rec.warning)
  // Dynamic external URL ONLY from CLI output, strictly validated as http:/https:.
  const pipelineUrl = sanitizeExternalUrl(rec.pipelineUrl)

  if (rawResultState === 'STARTED_UNCONFIRMED') {
    return {
      ok: true,
      outcome: 'started_unconfirmed',
      psdcloudId: isPositiveInt(psdcloudId) ? psdcloudId : null,
      pipelineId: isPositiveInt(pipelineId) ? pipelineId : null,
      pipelineState,
      templateCode,
      pipelineUrl,
      currentSeq,
      warning:
        warning ??
        '变更流水线已发起但后置状态确认失败（STARTED_UNCONFIRMED），已禁止重试，请点击「查询流水线状态」只读核验。',
      message: isPositiveInt(pipelineId)
        ? `变更流水线 #${pipelineId} 已发起（状态待确认，已禁止重试）`
        : '变更流水线已发起（STARTED_UNCONFIRMED，已禁止重试）',
      retryBlocked: true
    }
  }

  if (OUTCOME_UNKNOWN_RE.test(rawResultState) || OUTCOME_UNKNOWN_RE.test(rawStdout)) {
    return {
      ok: false,
      outcome: 'outcome_unknown',
      psdcloudId: isPositiveInt(psdcloudId) ? psdcloudId : null,
      pipelineId: isPositiveInt(pipelineId) ? pipelineId : null,
      pipelineState,
      templateCode,
      pipelineUrl,
      currentSeq,
      warning:
        warning ??
        '变更发起结果未知（DATABASE_CHANGE_START_OUTCOME_UNKNOWN），禁止自动或重复发起，请先只读查询流水线确认。',
      message: '发起结果未知（DATABASE_CHANGE_START_OUTCOME_UNKNOWN），已锁定重试，请只读查询流水线状态。',
      retryBlocked: true
    }
  }

  return {
    ok: true,
    outcome: 'started_confirmed',
    psdcloudId: isPositiveInt(psdcloudId) ? psdcloudId : null,
    pipelineId: isPositiveInt(pipelineId) ? pipelineId : null,
    pipelineState: pipelineState ?? 'RUNNING',
    templateCode,
    pipelineUrl,
    currentSeq,
    warning,
    message: isPositiveInt(pipelineId)
      ? `已发起数据库变更流水线 #${pipelineId}`
      : '已发起数据库变更流水线',
    retryBlocked: false
  }
}

function parsePipelineNode(raw: unknown): CCloudPipelineNodeSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const n = raw as Record<string, unknown>
  const title = asNonEmptyString(n.title ?? n.name)
  if (!title) return null
  return {
    title,
    state: asNonEmptyString(n.state),
    processorName: asNonEmptyString(n.processorName),
    nodeId: asFiniteNumber(n.nodeId)
  }
}

export function parsePipelineSummaryRecord(
  rec: Record<string, unknown>,
  source: CCloudDbChangePipelineItem['source'],
  fallbackPsdcloudId?: number | null
): CCloudDbChangePipelineItem | null {
  const psdcloudId = asFiniteNumber(rec.psdcloudId) ?? fallbackPsdcloudId ?? null
  const pipelineId = asFiniteNumber(rec.pipelineId)
  if (!isPositiveInt(psdcloudId) || !isPositiveInt(pipelineId)) return null
  const name = asNonEmptyString(rec.name) ?? `流水线 #${pipelineId}`
  const state = (asNonEmptyString(rec.state ?? rec.pipelineState) ?? 'UNKNOWN').toUpperCase()
  const pipelineUrl = sanitizeExternalUrl(rec.pipelineUrl)
  return {
    psdcloudId,
    pipelineId,
    name,
    teamId: asNonEmptyString(rec.teamId),
    teamName: asNonEmptyString(rec.teamName),
    templateName: asNonEmptyString(rec.templateName),
    templateCode: asNonEmptyString(rec.templateCode),
    state,
    currentSeq: asFiniteNumber(rec.currentSeq),
    currentNode: parsePipelineNode(rec.currentNode),
    updateTime: asNonEmptyString(rec.updateTime),
    pipelineUrl,
    source
  }
}

export function parsePipelineSearchOutput(rawStdout: string): {
  count: number
  items: CCloudDbChangePipelineItem[]
} {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { count: 0, items: [] }
  }
  const rec = data as Record<string, unknown>
  const count = asNonNegInt(rec.count, 0)
  const rows = Array.isArray(rec.data) ? rec.data : []
  const items: CCloudDbChangePipelineItem[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const item = parsePipelineSummaryRecord(row as Record<string, unknown>, 'db-change')
    if (item) items.push(item)
  }
  return { count, items }
}

export function parsePipelineSummaryOutput(
  rawStdout: string,
  fallbackPsdcloudId?: number | null
): CCloudDbChangePipelineItem | null {
  const data = extractDataField(rawStdout)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  return parsePipelineSummaryRecord(data as Record<string, unknown>, 'summary', fallbackPsdcloudId)
}

export async function runCCloudSqlAudit(params: {
  meta: ConnectionMeta
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
  cliPath?: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: CCloudExecFileRunner
}): Promise<CCloudSqlAuditResult> {
  if (params.meta.engine !== 'ccloud' || !params.meta.ccloud) {
    return {
      ok: false,
      passed: null,
      summary: '非 CCloud 连接已拒绝',
      warnings: [],
      details: [],
      localNotices: [],
      hasCreateIndexWarning: false,
      error: '仅 CCloud 来源数据库连接支持数据库变更流水线预审。'
    }
  }

  const routingMeta = await resolveCCloudRoutingMeta(params.meta, {
    signal: params.signal,
    cliPath: params.cliPath,
    execFileRunner: params.execFileRunner
  })
  const cleanSql = typeof params.sql === 'string' ? params.sql.trim() : ''
  const hasCreateIndexWarning = containsCreateIndexStatement(cleanSql)
  const localNotices = hasCreateIndexWarning ? [CREATE_INDEX_REMINDER] : []

  if (!isPositiveInt(routingMeta.clusterId) || !isPositiveInt(routingMeta.resourceId)) {
    return {
      ok: false,
      passed: null,
      summary: '路由元数据不完整',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      routingMeta,
      error: '当前 CCloud 连接缺少有效的 clusterId 或 resourceId。'
    }
  }
  if (!isEligibleDbChangeEngine(routingMeta.engine)) {
    return {
      ok: false,
      passed: null,
      summary: '不支持的数据库引擎',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      routingMeta,
      error: `仅 MySQL / Oceanbase / PolarDB 支持 SQL 预审，当前引擎（${routingMeta.engine || '未知'}）暂不支持。`
    }
  }
  if (!cleanSql) {
    return {
      ok: false,
      passed: null,
      summary: 'SQL 不能为空',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      routingMeta,
      error: '请输入要预审的变更 SQL 语句。'
    }
  }
  if (cleanSql.length > MAX_SQL_LENGTH) {
    return {
      ok: false,
      passed: null,
      summary: 'SQL 超过长度限制',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      routingMeta,
      error: '变更 SQL 超过 1 MB 上限。'
    }
  }

  const verifyStep = typeof params.verifyStep === 'string' ? params.verifyStep.trim() : ''
  if (params.needVerify === true && !verifyStep) {
    return {
      ok: false,
      passed: null,
      summary: '缺少验收步骤',
      warnings: [],
      details: [],
      localNotices,
      hasCreateIndexWarning,
      routingMeta,
      error: '勾选「执行后验证」时必须填写非空的验收步骤（verifyStep）。'
    }
  }

  const runner = params.execFileRunner ?? defaultCCloudExecFileRunner
  const cliPath = params.cliPath ?? (await resolveCCloudPipelineCli())

  return await withTempSqlFile(cleanSql, async (sqlFilePath) => {
    const args = buildDatabaseChangeCliArgs('sql-audit', {
      clusterId: routingMeta.clusterId,
      resourceId: routingMeta.resourceId,
      sqlFilePath,
      ...(params.needDbaApproval === true ? { needDbaApproval: true } : {}),
      ...(params.needVerify === true ? { needVerify: true, verifyStep } : {})
    })
    const res = await runner(cliPath, args, {
      cwd: params.meta.ccloud?.repoPath,
      timeoutMs: params.timeoutMs ?? DEFAULT_DB_CHANGE_TIMEOUT_MS,
      signal: params.signal,
      env: buildCliEnv(cliPath)
    })

    if (res.notFound) {
      return {
        ok: false,
        passed: null,
        summary: '未检测到 ccloud-cli',
        warnings: [],
        details: [],
        localNotices,
        hasCreateIndexWarning,
        cliMissing: true,
        routingMeta,
        error: '未检测到本地 ccloud-cli，请先安装并执行 ccloud-cli auth login。'
      }
    }
    if (res.aborted || params.signal?.aborted) {
      return {
        ok: false,
        passed: null,
        summary: 'SQL 预审已取消',
        warnings: [],
        details: [],
        localNotices,
        hasCreateIndexWarning,
        routingMeta,
        error: 'SQL 预审已取消。'
      }
    }
    const combined = `${res.stderr}\n${res.stdout}`
    if (res.exitCode !== 0 && isCCloudAuthRequired(combined)) {
      return {
        ok: false,
        passed: null,
        summary: 'ccloud-cli 未登录',
        warnings: [],
        details: [],
        localNotices,
        hasCreateIndexWarning,
        authRequired: true,
        routingMeta,
        error: '[AUTH_REQUIRED] ccloud-cli 登录已失效或未登录，请先在终端执行 ccloud-cli auth login。'
      }
    }
    if (res.exitCode !== 0) {
      const msg = res.timedOut
        ? 'SQL 预审超时，请稍后重试。'
        : formatCliError(res.stderr, res.stdout, res.errorMessage ?? 'SQL 预审失败')
      return {
        ok: false,
        passed: false,
        summary: 'SQL 预审失败',
        warnings: [msg],
        details: [],
        localNotices,
        hasCreateIndexWarning,
        routingMeta,
        error: msg
      }
    }
    return {
      ...parseSqlAuditOutput(res.stdout, cleanSql),
      routingMeta
    }
  })
}

export async function runCCloudSubmitDbChange(params: {
  meta: ConnectionMeta
  sql: string
  confirmed: boolean
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
  cliPath?: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: CCloudExecFileRunner
}): Promise<CCloudSubmitDbChangeResult> {
  const fail = (
    message: string,
    extra?: Partial<CCloudSubmitDbChangeResult>
  ): CCloudSubmitDbChangeResult => ({
    ok: false,
    outcome: 'failed',
    psdcloudId: null,
    pipelineId: null,
    pipelineState: null,
    templateCode: null,
    pipelineUrl: null,
    currentSeq: null,
    warning: null,
    message,
    retryBlocked: false,
    ...extra
  })

  if (params.meta.engine !== 'ccloud' || !params.meta.ccloud) {
    return fail('仅 CCloud 来源数据库连接支持发起数据库变更流水线。')
  }

  const routingMeta = await resolveCCloudRoutingMeta(params.meta, {
    signal: params.signal,
    cliPath: params.cliPath,
    execFileRunner: params.execFileRunner
  })

  const validation = validateDbChangeSubmission({
    sql: params.sql,
    confirmed: params.confirmed,
    clusterId: routingMeta.clusterId,
    resourceId: routingMeta.resourceId,
    engine: routingMeta.engine,
    isPro: routingMeta.isPro,
    needDbaApproval: params.needDbaApproval,
    needVerify: params.needVerify,
    verifyStep: params.verifyStep
  })
  if (!validation.ok) {
    return fail(validation.error, { routingMeta })
  }

  const runner = params.execFileRunner ?? defaultCCloudExecFileRunner
  const cliPath = params.cliPath ?? (await resolveCCloudPipelineCli())

  // Execute ONCE; NEVER automatically retry database-change submissions.
  return await withTempSqlFile(validation.sql, async (sqlFilePath) => {
    const args = buildDatabaseChangeCliArgs('database-change', {
      clusterId: routingMeta.clusterId,
      resourceId: routingMeta.resourceId,
      sqlFilePath,
      ...(validation.needDbaApproval === true ? { needDbaApproval: true } : {}),
      ...(validation.needVerify === true
        ? { needVerify: true, ...(validation.verifyStep ? { verifyStep: validation.verifyStep } : {}) }
        : {})
    })

    const res = await runner(cliPath, args, {
      cwd: params.meta.ccloud?.repoPath,
      timeoutMs: params.timeoutMs ?? DEFAULT_DB_CHANGE_TIMEOUT_MS,
      signal: params.signal,
      env: buildCliEnv(cliPath)
    })

    if (res.notFound) {
      return fail('未检测到本地 ccloud-cli，请先安装并执行 ccloud-cli auth login。', {
        cliMissing: true,
        routingMeta
      })
    }

    if (res.aborted || params.signal?.aborted) {
      return {
        ok: false,
        outcome: 'outcome_unknown',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: '请求已中止，后端可能已受理；禁止自动重试，请点击「查询流水线状态」只读核验。',
        message: '请求已中止（状态未知，已锁定重试，请只读查询流水线状态）。',
        retryBlocked: true,
        routingMeta
      }
    }

    const combined = `${res.stderr}\n${res.stdout}`
    if (res.exitCode !== 0 && isCCloudAuthRequired(combined)) {
      return fail('[AUTH_REQUIRED] ccloud-cli 登录已失效或未登录，请先在终端执行 ccloud-cli auth login。', {
        authRequired: true,
        routingMeta
      })
    }

    if (OUTCOME_UNKNOWN_RE.test(combined) || res.timedOut) {
      return {
        ok: false,
        outcome: 'outcome_unknown',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: res.timedOut
          ? '发起变更请求超时（结果未知），已禁止重试，请点击「查询流水线状态」只读确认。'
          : '后端返回 DATABASE_CHANGE_START_OUTCOME_UNKNOWN，已禁止重试，请点击「查询流水线状态」只读确认。',
        message: res.timedOut
          ? '发起变更超时（状态未知，已禁止重试）'
          : 'DATABASE_CHANGE_START_OUTCOME_UNKNOWN（已禁止重试，请只读查询流水线状态）',
        retryBlocked: true,
        routingMeta
      }
    }

    if (res.exitCode !== 0) {
      return fail(
        formatCliError(res.stderr, res.stdout, res.errorMessage ?? '发起数据库变更流水线失败'),
        { routingMeta }
      )
    }

    return {
      ...parseDatabaseChangeOutput(res.stdout),
      routingMeta
    }
  })
}

export async function runCCloudListDbChangePipelines(params: {
  meta: ConnectionMeta
  pipelineId?: number | null
  psdcloudId?: number | null
  size?: number
  cliPath?: string
  signal?: AbortSignal
  timeoutMs?: number
  execFileRunner?: CCloudExecFileRunner
}): Promise<CCloudListDbChangePipelinesResult> {
  if (params.meta.engine !== 'ccloud' || !params.meta.ccloud) {
    return {
      ok: false,
      pipelines: [],
      error: '仅 CCloud 来源数据库连接支持查询数据库变更流水线。'
    }
  }

  const runner = params.execFileRunner ?? defaultCCloudExecFileRunner
  const cliPath = params.cliPath ?? (await resolveCCloudPipelineCli())
  const routingMeta = await resolveCCloudRoutingMeta(params.meta, {
    allowCliLookup: true,
    cliPath,
    execFileRunner: runner,
    signal: params.signal
  })
  const env = buildCliEnv(cliPath)
  const timeoutMs = params.timeoutMs ?? DEFAULT_PIPELINE_LIST_TIMEOUT_MS
  const items: CCloudDbChangePipelineItem[] = []
  const seenIds = new Set<number>()

  // 1. Optional exact summary lookup when caller tracks a specific submitted pipelineId.
  const targetPipelineId = isPositiveInt(params.pipelineId) ? params.pipelineId : null
  const targetPsdcloudId = isPositiveInt(params.psdcloudId)
    ? params.psdcloudId
    : routingMeta.psdcloudId ?? routingMeta.clusterId

  if (targetPipelineId && isPositiveInt(targetPsdcloudId)) {
    const summaryRes = await runner(
      cliPath,
      [
        'pipeline',
        'summary',
        '--psdcloud-id',
        String(targetPsdcloudId),
        '--pipeline-id',
        String(targetPipelineId),
        '--request-timeout',
        '12'
      ],
      { cwd: params.meta.ccloud.repoPath, timeoutMs, signal: params.signal, env }
    )
    if (summaryRes.notFound) {
      return {
        ok: false,
        pipelines: [],
        routingMeta,
        cliMissing: true,
        error: '未检测到本地 ccloud-cli，请先安装并执行 ccloud-cli auth login。'
      }
    }
    const summaryCombined = `${summaryRes.stderr}\n${summaryRes.stdout}`
    if (summaryRes.exitCode !== 0 && isCCloudAuthRequired(summaryCombined)) {
      return {
        ok: false,
        pipelines: [],
        routingMeta,
        authRequired: true,
        error: '[AUTH_REQUIRED] ccloud-cli 登录已失效或未登录，请先在终端执行 ccloud-cli auth login。'
      }
    }
    if (summaryRes.exitCode === 0) {
      const summaryItem = parsePipelineSummaryOutput(summaryRes.stdout, targetPsdcloudId)
      if (summaryItem) {
        items.push(summaryItem)
        seenIds.add(summaryItem.pipelineId)
      }
    }
  }

  // 2. Read-only `pipeline search` for database-change pipelines.
  const size = Math.max(1, Math.min(50, Math.floor(params.size ?? 10)))
  const searchArgs: string[] = [
    'pipeline',
    'search',
    '--relations',
    'CREATED_BY_ME',
    '--template-codes',
    'DATABASE_CHANGE,ALIYUN_DATABASE_CHANGE'
  ]
  if (routingMeta.teamId) {
    searchArgs.push('--team-ids', routingMeta.teamId)
  } else if (routingMeta.database) {
    searchArgs.push('--name', routingMeta.database)
  } else if (isPositiveInt(routingMeta.resourceId)) {
    searchArgs.push('--name', String(routingMeta.resourceId))
  }
  searchArgs.push('--size', String(size), '--request-timeout', '12')

  const searchRes = await runner(cliPath, searchArgs, {
    cwd: params.meta.ccloud.repoPath,
    timeoutMs,
    signal: params.signal,
    env
  })

  if (searchRes.notFound) {
    return {
      ok: false,
      pipelines: items,
      routingMeta,
      cliMissing: true,
      error: '未检测到本地 ccloud-cli，请先安装并执行 ccloud-cli auth login。'
    }
  }
  if (searchRes.aborted || params.signal?.aborted) {
    return { ok: false, pipelines: items, routingMeta, error: '查询流水线状态已取消。' }
  }
  const combined = `${searchRes.stderr}\n${searchRes.stdout}`
  if (searchRes.exitCode !== 0 && isCCloudAuthRequired(combined)) {
    return {
      ok: false,
      pipelines: items,
      routingMeta,
      authRequired: true,
      error: '[AUTH_REQUIRED] ccloud-cli 登录已失效或未登录，请先在终端执行 ccloud-cli auth login。'
    }
  }
  if (searchRes.exitCode !== 0) {
    if (items.length > 0) {
      return { ok: true, pipelines: items, routingMeta, error: null }
    }
    return {
      ok: false,
      pipelines: [],
      routingMeta,
      error: searchRes.timedOut
        ? '查询数据库变更流水线超时。'
        : formatCliError(searchRes.stderr, searchRes.stdout, searchRes.errorMessage ?? '查询数据库变更流水线失败')
    }
  }

  const parsed = parsePipelineSearchOutput(searchRes.stdout)
  for (const item of parsed.items) {
    if (seenIds.has(item.pipelineId)) continue
    seenIds.add(item.pipelineId)
    items.push(item)
  }

  return {
    ok: true,
    pipelines: items,
    routingMeta,
    error: null
  }
}
