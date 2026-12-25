// CCloud CLI integration: read-only quick queries and repo-driven `.ccloud.yml` discovery.
// All CLI calls use execFile with an argument array, never a shell string.
import { execFile } from 'node:child_process'
import { constants as fsConstants, promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type {
  CCloudApp,
  CCloudCluster,
  CCloudConfigResource,
  CCloudRepo,
  CCloudRepoConfig,
  CCloudResourceCandidate,
  Cell
} from './protocol'
import { QueryError, assertReadOnlyStatement, firstKeyword, sanitizeSql } from './query'

const execFileAsync = promisify(execFile)
const CLI_TIMEOUT_MS = 60_000
const CLI_MAX_BUFFER = 8 * 1024 * 1024
const BACKEND_ROW_CAP = 1000

/** SQL-capable resource types eligible for quick query. */
export const CCLOUD_SQL_TYPES = new Set(['MySQL', 'EdgeMySQL', 'Oceanbase', 'PolarDB', 'PostgreSQL'])
const READ_KEYWORDS = new Set(['SELECT', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'WITH'])

export type CCloudHostCalls = {
  call(name: string, params?: unknown): Promise<unknown>
}

export type AsciiTable = { columns: string[]; rows: Cell[][] }

/** Parses the `+---+` / `| ... |` ASCII tables returned by `ccloud-cli resource query`. */
export function parseAsciiTable(text: string): AsciiTable | null {
  if (typeof text !== 'string' || !text.trim()) return null
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const separatorIndex = lines.findIndex((line) => /^\+[-+]+\+$/.test(line.trim()))
  if (separatorIndex < 0) return null
  const separator = lines[separatorIndex].trim()
  const positions = [...separator.matchAll(/\+/g)].map((match) => match.index!)
  if (positions.length < 2) return null
  const sliceCells = (line: string): string[] => {
    const body = line.trimEnd()
    return positions.slice(0, -1).map((start, index) => {
      let cell = body.slice(start + 1, positions[index + 1])
      if (cell.startsWith(' ')) cell = cell.slice(1)
      if (cell.endsWith(' ')) cell = cell.slice(0, -1)
      return cell.trimEnd()
    })
  }
  const headerLine = lines[separatorIndex + 1]
  if (!headerLine || !headerLine.includes('|')) return null
  const columns = sliceCells(headerLine)
  const rows: Cell[][] = []
  for (let i = separatorIndex + 2; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()
    if (/^\+[-+]+\+$/.test(trimmed)) {
      if (rows.length > 0) break
      continue
    }
    if (!trimmed.startsWith('|') || !trimmed.includes('|')) continue
    rows.push(sliceCells(line).map((cell) => (cell === 'NULL' ? null : cell)))
  }
  return { columns, rows }
}

/** CCloud quick query is strictly single-statement SELECT/SHOW/DESCRIBE/EXPLAIN/WITH...SELECT. */
export function assertCCloudReadOnlyStatement(sql: string): void {
  assertReadOnlyStatement(sql, true)
  const clean = sanitizeSql(sql).trim().replace(/;+\s*$/, '')
  const keyword = firstKeyword(clean)
  if (!READ_KEYWORDS.has(keyword)) {
    throw new QueryError(`CCloud 快速查询仅支持只读语句，已拒绝 ${keyword || '此'} 语句。`)
  }
  if (keyword === 'WITH' && !/\bSELECT\b/i.test(clean)) {
    throw new QueryError('CCloud 快速查询仅支持以 SELECT 结尾的 WITH 语句。')
  }
  if (/\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(clean) || /\bFOR\s+(UPDATE|SHARE)\b/i.test(clean)) {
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
  const message = [stderr, error instanceof Error ? error.message : String(error)]
    .filter(Boolean).join(' ').trim()
  return new QueryError(authHint(`CCloud CLI 执行失败：${message.slice(0, 500) || '未知错误'}`))
}

export async function runCCloudCli(args: string[], cwd: string): Promise<string> {
  const binary = await resolveCliBinary()
  try {
    const result = await execFileAsync(binary, args, {
      cwd,
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: CLI_MAX_BUFFER,
      windowsHide: true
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

export async function readCCloudConfig(repoPath: string): Promise<CCloudRepoConfig | null> {
  const parsed = parseCliJson(await runCCloudCli(['config', 'show'], repoPath))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  return parsed as CCloudRepoConfig
}

export type CCloudQueryResult = AsciiTable & { backendTruncated: boolean; rawResult?: string }

/** Runs one read-only SQL statement against a CCloud resource via the local CLI. */
export async function ccloudQuery(options: {
  repoPath: string
  clusterId: number
  resourceId: number
  psdcloudId?: number
  sql: string
}): Promise<CCloudQueryResult> {
  assertCCloudReadOnlyStatement(options.sql)
  const stdout = await runCCloudCli([
    'resource', 'query',
    '--cluster-id', String(options.clusterId),
    '--resource-id', String(options.resourceId),
    ...(options.psdcloudId ? ['--psdcloud-id', String(options.psdcloudId)] : []),
    '--raw-command', options.sql
  ], options.repoPath)
  const parsed = parseCliJson(stdout) as { data?: { querySuccess?: unknown; message?: unknown; result?: unknown } } | null
  const data = parsed?.data
  if (!data || typeof data !== 'object') {
    const detail = stdout.trim().slice(0, 400)
    throw new QueryError(authHint(`CCloud CLI 返回了无法识别的响应${detail ? `：${detail}` : '，请检查 CLI 版本与登录状态。'}`))
  }
  if (data.querySuccess !== true) {
    const message = typeof data.message === 'string' && data.message ? data.message : 'CCloud 查询失败'
    throw new QueryError(authHint(message))
  }
  const rawResult = typeof data.result === 'string' ? data.result : undefined
  const table = rawResult ? parseAsciiTable(rawResult) : null
  if (!table) return { columns: [], rows: [], backendTruncated: false, ...(rawResult ? { rawResult } : {}) }
  const hasLimit = /\bLIMIT\b/i.test(sanitizeSql(options.sql))
  return {
    ...table,
    backendTruncated: table.rows.length >= BACKEND_ROW_CAP && !hasLimit,
    ...(rawResult ? { rawResult } : {})
  }
}

export function normalizeCCloudEnv(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (raw === 'pro' || raw === 'prod' || raw === 'production') return 'pro'
  if (raw === 'fat' || raw === 'test' || raw === 'qa' || raw === 'testing') return 'test'
  if (raw === 'dev' || raw === 'develop' || raw === 'development') return 'dev'
  return raw || 'unknown'
}

export function deriveCCloudEnv(
  config: CCloudRepoConfig,
  clusterId: number
): { env: string; clusterName: string; production: boolean } {
  const cluster = (config.clusters ?? []).find((item: CCloudCluster) => Number(item.id) === clusterId)
  const clusterName = typeof cluster?.name === 'string' ? cluster.name : ''
  const envs = (config.apps ?? [])
    .filter((app: CCloudApp) => Number(app.clusterId) === clusterId)
    .map((app: CCloudApp) => normalizeCCloudEnv(app.envType ?? app.envName ?? ''))
    .filter((env) => env !== 'unknown')
  let env = envs.includes('pro') ? 'pro' : (envs[0] ?? 'unknown')
  if (env === 'unknown') {
    const name = clusterName.toLowerCase()
    if (/生产|(?:^|[^\w])pro(?:d)?(?:[^\w]|$)/.test(name)) env = 'pro'
    else if (/测试|fat|test|qa/.test(name)) env = 'test'
    else if (/开发|dev/.test(name)) env = 'dev'
  }
  const production = env === 'pro' || /生产|(?:^|[^\w])prod(?:uction)?(?:[^\w]|$)/.test(clusterName)
  return { env, clusterName, production }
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
      const key = `${clusterId}:${resourceId}`
      if (seen.has(key)) continue
      seen.add(key)
      const { env, clusterName, production } = deriveCCloudEnv(config, clusterId)
      const name = String(resource.name ?? resource.identity ?? `resource-${resourceId}`)
      candidates.push({
        clusterId,
        resourceId,
        resourceType,
        name,
        masterHost: String(resource.masterHost ?? ''),
        env,
        ...(clusterName ? { clusterName } : {}),
        ...(Number.isInteger(Number(resource.psdcloudId)) && Number(resource.psdcloudId) > 0
          ? { psdcloudId: Number(resource.psdcloudId) }
          : {}),
        production,
        ...(resource.identity ? { identity: String(resource.identity) } : {}),
        repoName,
        repoPath
      })
    }
  }
  const envOrder = (env: string) => (env === 'pro' ? 0 : env === 'test' ? 1 : env === 'dev' ? 2 : 3)
  return candidates.sort((a, b) =>
    envOrder(a.env) - envOrder(b.env) ||
    a.name.localeCompare(b.name) ||
    a.resourceId - b.resourceId
  )
}

/** Discovers local workspaces and projects that contain a `.ccloud.yml` config. */
export async function discoverCCloudRepos(host: CCloudHostCalls): Promise<CCloudRepo[]> {
  const paths: { path: string; name: string; focused: boolean }[] = []
  const add = (rawPath: unknown, rawName: unknown, focused = false) => {
    if (typeof rawPath !== 'string' || !rawPath) return
    const resolved = path.resolve(rawPath)
    if (resolved.includes(`${path.sep}node_modules${path.sep}`)) return
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : path.basename(resolved)
    const existing = paths.find((item) => item.path === resolved)
    if (existing) {
      if (focused) existing.focused = true
      return
    }
    paths.push({ path: resolved, name, focused })
  }
  let focusedId: string | undefined
  try {
    const context = await host.call('workspace.readContext', undefined) as { workspaceId?: string } | null
    focusedId = context?.workspaceId
  } catch { /* best-effort */ }
  try {
    const listing = await host.call('workspace.list', undefined) as {
      workspaces?: { id: string; name: string; project?: string | null; path: string; hostId: string | null }[]
    } | null
    for (const workspace of listing?.workspaces ?? []) {
      if (workspace.hostId !== null && workspace.hostId !== 'local') continue
      add(workspace.path, workspace.name ?? workspace.project, Boolean(focusedId && workspace.id === focusedId))
    }
  } catch { /* best-effort */ }
  try {
    const listing = await host.call('project.list', undefined) as {
      projects?: { id: string; name: string; path: string; hostId: string | null }[]
    } | null
    for (const project of listing?.projects ?? []) {
      if (project.hostId !== null && project.hostId !== 'local') continue
      add(project.path, project.name)
    }
  } catch { /* best-effort */ }
  paths.sort((a, b) => Number(b.focused) - Number(a.focused) || a.name.localeCompare(b.name))
  const candidates: { item: typeof paths[number]; config: CCloudRepoConfig }[] = []
  let cursor = 0
  const workers = Array.from({ length: Math.min(6, paths.length) }, async () => {
    while (cursor < paths.length) {
      const item = paths[cursor++]
      try {
        await fsp.access(path.join(item.path, '.ccloud.yml'))
        const config = await readCCloudConfig(item.path)
        if (config) candidates.push({ item, config })
      } catch { /* ignore repos with missing CLI / invalid config */ }
    }
  })
  await Promise.all(workers)
  return candidates
    .sort((a, b) => paths.indexOf(a.item) - paths.indexOf(b.item))
    .map(({ item, config }) => ({
      path: item.path,
      name: item.name,
      ...(item.focused ? { focused: true } : {}),
      config,
      resources: mapCCloudConfig(config, item.path, item.name)
    }))
}
