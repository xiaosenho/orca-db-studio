// Connection metadata (orca.storage) and passwords (orca.secrets) live strictly apart.
import {
  STORAGE_ACTIVE,
  STORAGE_CONNECTIONS,
  STORAGE_HISTORY,
  STORAGE_ROW_LIMIT,
  clampRowLimit,
  secretKey,
  validateConnectionInput
} from './connections'
import type {
  ConnectionInput,
  ConnectionMeta,
  QueryHistoryEntry
} from './protocol'

type StorageLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}
type SecretsLike = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export type StoreServices = { storage: StorageLike; secrets: SecretsLike }
export type SaveRequest = {
  id?: string
  connection: ConnectionInput
  password?: string
  clearPassword?: boolean
}

export class ConnectionStore {
  constructor(private readonly services: StoreServices) {}

  async list(): Promise<ConnectionMeta[]> {
    const value = await this.services.storage.get(STORAGE_CONNECTIONS)
    if (!Array.isArray(value)) return []
    return value.filter(isConnectionMeta)
  }

  async activeId(): Promise<string | null> {
    const value = await this.services.storage.get(STORAGE_ACTIVE)
    return typeof value === 'string' ? value : null
  }

  async setActive(id: string | null): Promise<string | null> {
    const list = await this.list()
    const next = id && list.some((c) => c.id === id) ? id : null
    await this.services.storage.set(STORAGE_ACTIVE, next)
    return next
  }

  async rowLimit(): Promise<number> {
    return clampRowLimit(await this.services.storage.get(STORAGE_ROW_LIMIT))
  }

  async setRowLimit(limit: number): Promise<number> {
    const next = clampRowLimit(limit)
    await this.services.storage.set(STORAGE_ROW_LIMIT, next)
    return next
  }

  async passwordFor(id: string): Promise<string | undefined> {
    const secret = await this.services.secrets.get(secretKey(id))
    return secret ?? undefined
  }

  async history(): Promise<QueryHistoryEntry[]> {
    const value = await this.services.storage.get(STORAGE_HISTORY)
    if (!Array.isArray(value)) return []
    return value.filter(isHistoryEntry).slice(0, 50)
  }

  async addHistory(entry: QueryHistoryEntry): Promise<QueryHistoryEntry[]> {
    const entries = [{ ...entry, sql: entry.sql.slice(0, 4000) }, ...(await this.history())].slice(0, 50)
    await this.services.storage.set(STORAGE_HISTORY, entries)
    return entries
  }

  /** Never writes a password into storage; secrets are keyed by connection id. */
  async save(request: SaveRequest, makeId: () => string): Promise<ConnectionMeta> {
    const validated = validateConnectionInput(request.connection)
    if (!validated.ok) throw new Error(validated.error)

    const list = await this.list()
    let id = request.id
    if (id) {
      if (!list.some((c) => c.id === id)) throw new Error('Connection not found.')
    } else {
      id = makeId()
    }

    const meta: ConnectionMeta = { ...validated.connection, id }
    const next = list.some((c) => c.id === id)
      ? list.map((c) => (c.id === id ? meta : c))
      : [...list, meta]
    await this.services.storage.set(STORAGE_CONNECTIONS, next)

    if (request.password) {
      await this.services.secrets.set(secretKey(id), request.password)
    } else if (request.clearPassword) {
      await this.services.secrets.delete(secretKey(id))
    }

    const currentActive = await this.activeId()
    if (!currentActive || !next.some((c) => c.id === currentActive)) {
      await this.services.storage.set(STORAGE_ACTIVE, id)
    }
    return meta
  }

  async delete(id: string): Promise<{ connections: ConnectionMeta[]; activeId: string | null }> {
    const list = await this.list()
    const next = list.filter((c) => c.id !== id)
    await this.services.storage.set(STORAGE_CONNECTIONS, next)
    await this.services.secrets.delete(secretKey(id))
    const active = await this.activeId()
    const activeId = active === id ? (next[0]?.id ?? null) : active
    await this.services.storage.set(STORAGE_ACTIVE, activeId)
    return { connections: next, activeId }
  }
}

const ENGINES = new Set(['mysql', 'postgres', 'sqlite', 'ccloud'])

function isConnectionMeta(value: unknown): value is ConnectionMeta {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.id === 'string' && ENGINES.has(String(v.engine)) &&
    typeof v.name === 'string' && typeof v.readOnly === 'boolean' &&
    !('password' in v)
}

function isHistoryEntry(value: unknown): value is QueryHistoryEntry {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.sql === 'string' && typeof v.at === 'number' && typeof v.ok === 'boolean'
}
