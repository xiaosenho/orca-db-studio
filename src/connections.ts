// Pure connection metadata helpers. No host APIs, no secrets in stored objects.
import type {
  CCloudConnectionInfo,
  CCloudHandoff,
  CCloudHandoffResourceType,
  ConnectionInput,
  ConnectionMeta,
  Engine
} from './protocol'

export const CCLOUD_HANDOFF_SQL_TYPES = [
  'MySQL',
  'PolarDB',
  'Oceanbase',
  'EdgeMySQL',
  'PostgreSQL'
] as const

const CCLOUD_HANDOFF_SQL_TYPE_SET = new Set<string>(CCLOUD_HANDOFF_SQL_TYPES)

export const STORAGE_CONNECTIONS = 'db-studio.connections'
export const STORAGE_ACTIVE = 'db-studio.active'
export const STORAGE_HISTORY = 'db-studio.history'
export const STORAGE_ROW_LIMIT = 'db-studio.rowLimit'
export const SECRET_PREFIX = 'db-studio.password.'

export const DEFAULT_PORT: Record<Engine, number | null> = {
  mysql: 3306,
  postgres: 5432,
  sqlite: null,
  ccloud: null
}

export const COLORS = ['neutral', 'accent', 'success', 'warning', 'danger'] as const

export function secretKey(id: string): string {
  return SECRET_PREFIX + id
}

export function isEngine(value: unknown): value is Engine {
  return value === 'mysql' || value === 'postgres' || value === 'sqlite' || value === 'ccloud'
}

export function validateCCloudInfo(raw: unknown): { ok: true; ccloud: CCloudConnectionInfo } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'CCloud target information is required.' }
  const v = raw as Record<string, unknown>
  const repoPath = cleanString(v.repoPath, 1024)
  const resourceType = cleanStringNoNull(v.resourceType, 64) ?? cleanStringNoNull(v.engine, 64)
  const engine = cleanStringNoNull(v.engine, 64) ?? resourceType
  const clusterId = Number(v.clusterId)
  const resourceId = Number(v.resourceId)
  if (!repoPath || repoPath.includes('\0')) return { ok: false, error: 'CCloud repository path is required.' }
  if (!Number.isInteger(clusterId) || clusterId < 1) return { ok: false, error: 'Invalid CCloud clusterId.' }
  if (!Number.isInteger(resourceId) || resourceId < 1) return { ok: false, error: 'Invalid CCloud resourceId.' }
  if (!resourceType) return { ok: false, error: 'CCloud resource type is required.' }
  const psdcloudId = v.psdcloudId === undefined || v.psdcloudId === null ? undefined : Number(v.psdcloudId)
  if (psdcloudId !== undefined && (!Number.isInteger(psdcloudId) || psdcloudId < 1)) {
    return { ok: false, error: 'Invalid CCloud psdcloudId.' }
  }
  const envRaw = cleanStringNoNull(v.env, 32)
  const env = envRaw ? normalizeCCloudEnvName(envRaw) : undefined
  const isPro = typeof v.isPro === 'boolean'
    ? v.isPro
    : (env === 'pro' ? true : undefined)
  const repoName = cleanStringNoNull(v.repoName, 120)
  const appId = cleanStringNoNull(v.appId, 128)
  const appName = cleanStringNoNull(v.appName, 120)
  const clusterName = cleanStringNoNull(v.clusterName, 120)
  const teamId = cleanStringNoNull(v.teamId, 120)
  const database = cleanStringNoNull(v.database, 128)
  const instanceId = cleanStringNoNull(v.instanceId, 120)
  return {
    ok: true,
    ccloud: {
      repoPath,
      clusterId,
      resourceId,
      ...(psdcloudId !== undefined ? { psdcloudId } : {}),
      resourceType,
      ...(engine ? { engine } : {}),
      ...(env ? { env } : {}),
      ...(isPro !== undefined ? { isPro } : {}),
      ...(repoName ? { repoName } : {}),
      ...(appId ? { appId } : {}),
      ...(appName ? { appName } : {}),
      ...(clusterName ? { clusterName } : {}),
      ...(teamId ? { teamId } : {}),
      ...(database ? { database } : {}),
      ...(instanceId ? { instanceId } : {})
    }
  }
}

function cleanStringNoNull(value: unknown, max = 512): string | undefined {
  const cleaned = cleanString(value, max)
  if (!cleaned || cleaned.includes('\0')) return undefined
  return cleaned
}

/** Normalizes a CCloud environment token (dev / test / uat / pro / stress / unknown). */
export function normalizeCCloudEnvName(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!raw) return 'unknown'
  if (raw === 'pro' || raw === 'prod' || raw === 'production') return 'pro'
  if (raw === 'uat' || raw === 'pre' || raw === 'gray' || raw === 'grey' || raw === 'staging' || raw === 'stage') return 'uat'
  if (raw === 'fat' || raw === 'fatone' || raw === 'test' || raw === 'qa' || raw === 'testing' || raw === 'sit' || /^fat[a-z0-9_-]*$/.test(raw)) return 'test'
  if (raw === 'dev' || raw === 'develop' || raw === 'development' || /^dev[\d_-]*$/.test(raw)) return 'dev'
  if (raw === 'stress' || raw === 'perf' || raw === 'load') return 'stress'
  return raw
}

/** Maps a CCloud environment name to its connection color token (dev=green, test/fat/fatone/uat=red, pro/prod=blue). */
export function ccloudEnvColor(env?: string | null): (typeof COLORS)[number] {
  const normalized = normalizeCCloudEnvName(env)
  if (normalized === 'dev') return 'success'
  if (normalized === 'test' || normalized === 'uat') return 'danger'
  if (normalized === 'pro') return 'accent'
  return 'neutral'
}

/** Strictly validates a CCloud Hub `.dbstudio` handoff payload and strips all unexpected/secret fields. */
export function validateCCloudHandoff(
  raw: unknown
): { ok: true; handoff: CCloudHandoff } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '无效的 CCloud handoff 数据。' }
  }
  const v = raw as Record<string, unknown>
  if (v.version !== 1) {
    return { ok: false, error: '不支持的 CCloud handoff 版本（仅支持 version = 1）。' }
  }
  if (v.source !== 'ccloud-hub') {
    return { ok: false, error: '不支持的 CCloud handoff 来源（仅支持 ccloud-hub）。' }
  }
  if (typeof v.clusterId !== 'number' || !Number.isSafeInteger(v.clusterId) || v.clusterId <= 0) {
    return { ok: false, error: '无效的 CCloud clusterId（需为正整数）。' }
  }
  if (typeof v.resourceId !== 'number' || !Number.isSafeInteger(v.resourceId) || v.resourceId <= 0) {
    return { ok: false, error: '无效的 CCloud resourceId（需为正整数）。' }
  }
  const rawType = typeof v.resourceType === 'string' ? v.resourceType : (typeof v.engine === 'string' ? v.engine : '')
  if (!rawType || !CCLOUD_HANDOFF_SQL_TYPE_SET.has(rawType)) {
    return { ok: false, error: '不支持的 CCloud 资源类型（仅支持 MySQL/PolarDB/Oceanbase/EdgeMySQL/PostgreSQL）。' }
  }
  const database = cleanStringNoNull(v.database, 128)
  if (!database) {
    return { ok: false, error: 'CCloud handoff 缺少有效的数据库名称（database）。' }
  }

  const name = cleanStringNoNull(v.name, 80)
  const env = cleanStringNoNull(v.env, 32)
  const isPro = typeof v.isPro === 'boolean' ? v.isPro : undefined
  const host = cleanStringNoNull(v.host, 255)
  const port = typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 1 && v.port <= 65535
    ? v.port
    : undefined
  const appId = cleanStringNoNull(v.appId, 128)
  const appName = cleanStringNoNull(v.appName, 120)
  const clusterName = cleanStringNoNull(v.clusterName, 120)
  const teamId = cleanStringNoNull(v.teamId, 120)
  const psdcloudId = typeof v.psdcloudId === 'number' && Number.isSafeInteger(v.psdcloudId) && v.psdcloudId > 0
    ? v.psdcloudId
    : undefined
  const instanceId = cleanStringNoNull(v.instanceId, 120)
  const requestedAt = typeof v.requestedAt === 'number' && Number.isFinite(v.requestedAt) && v.requestedAt > 0
    ? v.requestedAt
    : undefined
  const engine = typeof v.engine === 'string' && CCLOUD_HANDOFF_SQL_TYPE_SET.has(v.engine)
    ? (v.engine as CCloudHandoffResourceType)
    : undefined

  return {
    ok: true,
    handoff: {
      version: 1,
      source: 'ccloud-hub',
      clusterId: v.clusterId,
      resourceId: v.resourceId,
      resourceType: rawType as CCloudHandoffResourceType,
      ...(engine ? { engine } : {}),
      database,
      ...(name ? { name } : {}),
      ...(env ? { env } : {}),
      ...(isPro !== undefined ? { isPro } : {}),
      ...(host ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(appId ? { appId } : {}),
      ...(appName ? { appName } : {}),
      ...(clusterName ? { clusterName } : {}),
      ...(teamId ? { teamId } : {}),
      ...(psdcloudId !== undefined ? { psdcloudId } : {}),
      ...(instanceId ? { instanceId } : {}),
      ...(requestedAt !== undefined ? { requestedAt } : {})
    }
  }
}

/** Detects and strictly validates `ccloudHandoff` on a parsed `.dbstudio` JSON object. */
export function extractCCloudHandoffFromDocument(
  raw: unknown
):
  | { present: false }
  | { present: true; ok: true; handoff: CCloudHandoff; dbKey?: string }
  | { present: true; ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { present: false }
  const doc = raw as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(doc, 'ccloudHandoff') || doc.ccloudHandoff === undefined) {
    return { present: false }
  }
  const validated = validateCCloudHandoff(doc.ccloudHandoff)
  if (!validated.ok) return { present: true, ok: false, error: validated.error }
  const dbKey = cleanStringNoNull(doc.dbKey, 256)
  return {
    present: true,
    ok: true,
    handoff: validated.handoff,
    ...(dbKey ? { dbKey } : {})
  }
}

function cleanString(value: unknown, max = 512): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, max) : undefined
}

/** Strips unknown fields and any password-like property; returns a validation error or clean metadata. */
export function validateConnectionInput(
  raw: unknown
): { ok: true; connection: ConnectionInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Connection details are required.' }
  const input = raw as Record<string, unknown>
  if (!isEngine(input.engine)) return { ok: false, error: 'Engine must be mysql, postgres, sqlite or ccloud.' }

  const name = cleanString(input.name, 80)
  if (!name) return { ok: false, error: 'Connection name is required.' }

  const engine = input.engine
  const group = cleanString(input.group, 40)
  const color = COLORS.includes(input.color as (typeof COLORS)[number])
    ? (input.color as string)
    : 'neutral'
  // CCloud quick query is always strictly read-only and never stores DB credentials.
  const readOnly = engine === 'ccloud' ? true : input.readOnly === true
  const pinned = input.pinned === true
  let production = input.production === true

  let host: string | undefined
  let port: number | undefined
  let database: string | undefined
  let username: string | undefined
  let sqlitePath: string | undefined
  let ccloud: CCloudConnectionInfo | undefined

  if (engine === 'ccloud') {
    const validated = validateCCloudInfo(input.ccloud)
    if (!validated.ok) return validated
    host = cleanString(input.host, 255)
    database = cleanString(input.database, 128) ?? validated.ccloud.database
    const isPro = validated.ccloud.isPro === true || production || normalizeCCloudEnvName(validated.ccloud.env) === 'pro'
    if (isPro) production = true
    ccloud = {
      ...validated.ccloud,
      ...(database ? { database } : {}),
      ...(validated.ccloud.engine ? {} : { engine: validated.ccloud.resourceType }),
      ...(isPro ? { isPro: true } : {})
    }
    if (input.port !== undefined && input.port !== null && input.port !== '') {
      const portValue = Number(input.port)
      if (Number.isInteger(portValue) && portValue >= 1 && portValue <= 65535) {
        port = portValue
      }
    }
  } else if (engine === 'sqlite') {
    sqlitePath = cleanString(input.sqlitePath, 1024)
    if (!sqlitePath) return { ok: false, error: 'SQLite file path is required (use :memory: for a temp database).' }
    if (sqlitePath.includes('\0')) return { ok: false, error: 'Invalid SQLite file path.' }
  } else {
    host = cleanString(input.host, 255)
    username = cleanString(input.username, 128)
    database = cleanString(input.database, 128)
    if (!host) return { ok: false, error: 'Host is required.' }
    if (!username) return { ok: false, error: 'Username is required.' }

    const portValue = input.port === undefined || input.port === null || input.port === ''
      ? DEFAULT_PORT[engine]
      : Number(input.port)
    if (!Number.isInteger(portValue) || (portValue as number) < 1 || (portValue as number) > 65535) {
      return { ok: false, error: 'Port must be an integer between 1 and 65535.' }
    }
    port = portValue as number
  }

  const connection: ConnectionInput = {
    engine,
    name,
    color,
    readOnly,
    ...(pinned ? { pinned: true } : {}),
    ...(production ? { production: true } : {}),
    ...(group ? { group } : {}),
    ...(host ? { host } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(database ? { database } : {}),
    ...(username ? { username } : {}),
    ...(sqlitePath ? { sqlitePath } : {}),
    ...(ccloud ? { ccloud } : {})
  }
  return { ok: true, connection }
}

/** Builds a driver config from metadata plus an in-memory password (never persisted as metadata). */
export function withPassword(meta: ConnectionMeta, password?: string): ConnectionMeta & { password?: string } {
  return password ? { ...meta, password } : { ...meta }
}

export function defaultConnectionLabel(meta: ConnectionMeta): string {
  if (meta.engine === 'sqlite') return meta.sqlitePath ?? meta.name
  if (meta.engine === 'ccloud') return `${meta.ccloud?.appName ?? meta.ccloud?.repoName ?? 'CCloud'} / ${meta.ccloud?.resourceType ?? ''} #${meta.ccloud?.resourceId ?? ''}`
  return `${meta.username ?? ''}@${meta.host ?? ''}:${meta.port ?? DEFAULT_PORT[meta.engine]}${meta.database ? '/' + meta.database : ''}`
}

/** Clamps the user-configurable row limit. */
export function clampRowLimit(value: unknown, fallback = 200): number {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(1000, Math.floor(n)))
}
