// Pure connection metadata helpers. No host APIs, no secrets in stored objects.
import type { ConnectionInput, ConnectionMeta, Engine } from './protocol'

export const STORAGE_CONNECTIONS = 'db-studio.connections'
export const STORAGE_ACTIVE = 'db-studio.active'
export const STORAGE_HISTORY = 'db-studio.history'
export const STORAGE_ROW_LIMIT = 'db-studio.rowLimit'
export const SECRET_PREFIX = 'db-studio.password.'

export const DEFAULT_PORT: Record<Engine, number | null> = {
  mysql: 3306,
  postgres: 5432,
  sqlite: null
}

export const COLORS = ['neutral', 'accent', 'success', 'warning', 'danger'] as const

export function secretKey(id: string): string {
  return SECRET_PREFIX + id
}

export function isEngine(value: unknown): value is Engine {
  return value === 'mysql' || value === 'postgres' || value === 'sqlite'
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
  if (!isEngine(input.engine)) return { ok: false, error: 'Engine must be mysql, postgres or sqlite.' }

  const name = cleanString(input.name, 80)
  if (!name) return { ok: false, error: 'Connection name is required.' }

  const engine = input.engine
  const group = cleanString(input.group, 40)
  const color = COLORS.includes(input.color as (typeof COLORS)[number])
    ? (input.color as string)
    : 'neutral'
  const readOnly = input.readOnly === true
  const pinned = input.pinned === true
  const production = input.production === true

  let host: string | undefined
  let port: number | undefined
  let database: string | undefined
  let username: string | undefined
  let sqlitePath: string | undefined

  if (engine === 'sqlite') {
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
    ...(sqlitePath ? { sqlitePath } : {})
  }
  return { ok: true, connection }
}

/** Builds a driver config from metadata plus an in-memory password (never persisted as metadata). */
export function withPassword(meta: ConnectionMeta, password?: string): ConnectionMeta & { password?: string } {
  return password ? { ...meta, password } : { ...meta }
}

export function defaultConnectionLabel(meta: ConnectionMeta): string {
  if (meta.engine === 'sqlite') return meta.sqlitePath ?? meta.name
  return `${meta.username ?? ''}@${meta.host ?? ''}:${meta.port ?? DEFAULT_PORT[meta.engine]}${meta.database ? '/' + meta.database : ''}`
}

/** Clamps the user-configurable row limit. */
export function clampRowLimit(value: unknown, fallback = 200): number {
  if (value === null || value === undefined || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(1, Math.min(1000, Math.floor(n)))
}
