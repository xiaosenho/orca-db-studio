// Pure connection metadata helpers. No host APIs, no secrets in stored objects.
import type { CCloudConnectionInfo, ConnectionInput, ConnectionMeta, Engine } from './protocol'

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
  const resourceType = cleanString(v.resourceType, 64)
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
  return {
    ok: true,
    ccloud: {
      repoPath,
      clusterId,
      resourceId,
      ...(psdcloudId !== undefined ? { psdcloudId } : {}),
      resourceType,
      ...(cleanString(v.env, 32) ? { env: cleanString(v.env, 32) } : {}),
      ...(cleanString(v.repoName, 120) ? { repoName: cleanString(v.repoName, 120) } : {})
    }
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
  const production = input.production === true

  let host: string | undefined
  let port: number | undefined
  let database: string | undefined
  let username: string | undefined
  let sqlitePath: string | undefined
  let ccloud: CCloudConnectionInfo | undefined

  if (engine === 'ccloud') {
    const validated = validateCCloudInfo(input.ccloud)
    if (!validated.ok) return validated
    ccloud = validated.ccloud
    host = cleanString(input.host, 255)
    database = cleanString(input.database, 128)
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
  if (meta.engine === 'ccloud') return `${meta.ccloud?.repoName ?? 'CCloud'} / ${meta.ccloud?.resourceType ?? ''} #${meta.ccloud?.resourceId ?? ''}`
  return `${meta.username ?? ''}@${meta.host ?? ''}:${meta.port ?? DEFAULT_PORT[meta.engine]}${meta.database ? '/' + meta.database : ''}`
}

/** Clamps the user-configurable row limit. */
export function clampRowLimit(value: unknown, fallback = 200): number {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(1000, Math.floor(n)))
}
