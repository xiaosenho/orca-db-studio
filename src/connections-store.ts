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
  CCloudHistoryEntry,
  ConnectionInput,
  ConnectionMeta,
  QueryHistoryEntry
} from './protocol'
import { sanitizeSqlForHistory } from './query'

export const STORAGE_WORKSPACE_ACTIVE = 'db-studio.workspaceActiveConnection'
export const STORAGE_CCLOUD_HISTORY = 'db-studio.ccloudHistory'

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

  async workspaceActiveId(workspaceId: string): Promise<string | null> {
    if (!workspaceId) return null
    const raw = await this.services.storage.get(STORAGE_WORKSPACE_ACTIVE)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const candidate = (raw as Record<string, unknown>)[workspaceId]
    if (typeof candidate !== 'string' || !candidate) return null
    const list = await this.list()
    return list.some((c) => c.id === candidate) ? candidate : null
  }

  async setWorkspaceActiveId(workspaceId: string, connectionId: string | null): Promise<void> {
    if (!workspaceId) return
    const raw = await this.services.storage.get(STORAGE_WORKSPACE_ACTIVE)
    const map: Record<string, string> = {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'string' && v) map[k] = v
      }
    }
    if (connectionId) map[workspaceId] = connectionId
    else delete map[workspaceId]
    await this.services.storage.set(STORAGE_WORKSPACE_ACTIVE, map)
  }

  async ccloudHistory(repoKey: string): Promise<CCloudHistoryEntry[]> {
    if (!repoKey) return []
    const raw = await this.services.storage.get(STORAGE_CCLOUD_HISTORY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const entries = (raw as Record<string, unknown>)[repoKey]
    if (!Array.isArray(entries)) return []
    return entries.filter(isCCloudHistoryEntry)
  }

  async recordCCloudHistory(repoKey: string, entry: CCloudHistoryEntry): Promise<void> {
    if (!repoKey) return
    const raw = await this.services.storage.get(STORAGE_CCLOUD_HISTORY)
    const map: Record<string, CCloudHistoryEntry[]> = {}
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (Array.isArray(v)) map[k] = v.filter(isCCloudHistoryEntry)
      }
    }
    const existing = map[repoKey] ?? []
    const deduped = existing.filter((item) => !(
      item.clusterId === entry.clusterId &&
      item.resourceId === entry.resourceId &&
      item.psdcloudId === entry.psdcloudId
    ))
    map[repoKey] = [entry, ...deduped].slice(0, 12)
    await this.services.storage.set(STORAGE_CCLOUD_HISTORY, map)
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
    const safeSql = sanitizeSqlForHistory(entry.sql)
    const entries = [{ ...entry, sql: safeSql }, ...(await this.history())].slice(0, 50)
    await this.services.storage.set(STORAGE_HISTORY, entries)
    return entries
  }

  /** Never writes a password into storage; secrets are keyed by connection id and cleared for CCloud. */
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

    if (meta.engine === 'ccloud') {
      // CCloud quick-query connections never store DB passwords; clean any stale secret.
      await this.services.secrets.delete(secretKey(id))
    } else if (request.password) {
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
    // Deleting the active connection clears selection instead of auto-selecting & reloading the first remaining DB.
    // Deleting an unselected connection leaves the active selection untouched.
    const activeId = active === id
      ? null
      : (active && next.some((c) => c.id === active) ? active : null)
    await this.services.storage.set(STORAGE_ACTIVE, activeId)
    // Clean any workspace bindings pointing to the deleted connection.
    const rawBindings = await this.services.storage.get(STORAGE_WORKSPACE_ACTIVE)
    if (rawBindings && typeof rawBindings === 'object' && !Array.isArray(rawBindings)) {
      const map = { ...(rawBindings as Record<string, unknown>) }
      let mutated = false
      for (const [ws, connId] of Object.entries(map)) {
        if (connId === id) { delete map[ws]; mutated = true }
      }
      if (mutated) await this.services.storage.set(STORAGE_WORKSPACE_ACTIVE, map)
    }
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

function isCCloudHistoryEntry(value: unknown): value is CCloudHistoryEntry {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.clusterId === 'number' && typeof v.resourceId === 'number' &&
    typeof v.name === 'string' && typeof v.env === 'string' && typeof v.at === 'number'
}
