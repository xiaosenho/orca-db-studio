// DB Studio worker: all database access happens here; the panel only sends protocol requests.
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { ConnectionStore } from './connections-store'
import { DEFAULT_PORT, validateConnectionInput } from './connections'
import { DriverPool, withDriver } from './drivers'
import type { DriverConfig } from './drivers'
import type {
  ConnectionMeta,
  DdlResponse,
  EditResponse,
  QueryHistoryEntry,
  QueryResponse,
  SchemaObjects,
  SchemaResponse,
  TableDetails,
  TableDetailsResponse,
  TableInfo,
  WorkbenchIntent,
  WorkbenchOpenIntent
} from './protocol'
import { QueryError, assertReadOnlyStatement, hasMultipleStatements, normalizeResult } from './query'
import { buildEditStatement, type SqlStatement } from './sqlgen'
import type { OrcaWorkerApi } from 'orca/worker'

const pool = new DriverPool()
let pendingIntent: WorkbenchOpenIntent | null = null

async function resolveWorkbenchFile(orca: OrcaWorkerApi): Promise<{ workspaceId: string; path: string; relativePath: string }> {
  const context = await orca.host.call('workspace.readContext', undefined) as { workspaceId?: string } | null
  const listing = await orca.host.call('workspace.list', undefined)
  const local = listing.workspaces.filter((item) => item.hostId === null || item.hostId === 'local')
  const workspace = (context?.workspaceId ? local.find((item) => item.id === context.workspaceId) : undefined) ?? local[0]
  if (!workspace) {
    throw new QueryError('没有可用的本地工作区。请先在 Orca 打开一个项目或文件夹，再打开查询工作台。')
  }
  const relativePath = path.join('.orca', 'db-studio', 'workbench.dbstudio')
  const dir = path.join(workspace.path, '.orca', 'db-studio')
  const file = path.join(dir, 'workbench.dbstudio')
  await fsp.mkdir(dir, { recursive: true })
  try {
    await fsp.access(file)
  } catch {
    await fsp.writeFile(file, JSON.stringify({ version: 1, tabs: [], activeTabId: null }, null, 2), 'utf8')
  }
  return { workspaceId: workspace.id, path: file, relativePath }
}
const tableCache = new Map<string, { at: number; tables: TableInfo[] }>()
const tableDetailsCache = new Map<string, { at: number; details: TableDetails }>()
const schemaObjectsCache = new Map<string, { at: number; objects: SchemaObjects }>()
const TABLE_CACHE_TTL = 60_000
const PINNED_DATABASES_KEY = 'db-studio.pinnedDatabases'
const ACTIVE_SCHEMAS_KEY = 'db-studio.activeSchemas'

function emptyObjects(): SchemaObjects {
  return { procedures: [], functions: [], triggers: [], events: [] }
}

function tableCacheKey(connectionId: string, schema: string): string {
  return `${connectionId}:${schema}`
}

function dropTableCache(connectionId: string): void {
  for (const key of [...tableCache.keys()]) {
    if (key.startsWith(`${connectionId}:`)) tableCache.delete(key)
  }
  for (const key of [...tableDetailsCache.keys()]) {
    if (key.startsWith(`${connectionId}:`)) tableDetailsCache.delete(key)
  }
  for (const key of [...schemaObjectsCache.keys()]) {
    if (key.startsWith(`${connectionId}:`)) schemaObjectsCache.delete(key)
  }
}

async function tablesFor(
  meta: ConnectionMeta,
  driver: { listTables(schema: string): Promise<TableInfo[]> },
  schema: string,
  force = false
): Promise<TableInfo[]> {
  const key = tableCacheKey(meta.id, schema)
  const hit = tableCache.get(key)
  if (!force && hit && Date.now() - hit.at < TABLE_CACHE_TTL) return hit.tables
  const tables = await driver.listTables(schema)
  tableCache.set(key, { at: Date.now(), tables })
  if (tableCache.size > 100) {
    const oldest = [...tableCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) tableCache.delete(oldest[0])
  }
  if (force) {
    for (const mapKey of [...tableDetailsCache.keys()]) {
      if (mapKey.startsWith(`${meta.id}:${schema}:`)) tableDetailsCache.delete(mapKey)
    }
  }
  return tables
}

async function detailsFor(
  meta: ConnectionMeta,
  driver: { tableDetails(schema: string, table: string): Promise<TableDetails> },
  schema: string,
  table: string
): Promise<TableDetails> {
  const key = `${meta.id}:${schema}:${table}`
  const hit = tableDetailsCache.get(key)
  if (hit && Date.now() - hit.at < TABLE_CACHE_TTL) return hit.details
  const details = await driver.tableDetails(schema, table)
  tableDetailsCache.set(key, { at: Date.now(), details })
  if (tableDetailsCache.size > 300) {
    const oldest = [...tableDetailsCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) tableDetailsCache.delete(oldest[0])
  }
  return details
}

async function objectsFor(
  meta: ConnectionMeta,
  driver: { schemaObjects(schema: string): Promise<SchemaObjects> },
  schema: string,
  force = false
): Promise<SchemaObjects> {
  const key = `${meta.id}:${schema}`
  const hit = schemaObjectsCache.get(key)
  if (!force && hit && Date.now() - hit.at < TABLE_CACHE_TTL) return hit.objects
  try {
    const objects = await driver.schemaObjects(schema)
    schemaObjectsCache.set(key, { at: Date.now(), objects })
    return objects
  } catch {
    return emptyObjects()
  }
}

export async function deactivate(): Promise<void> {
  await pool.closeAll()
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 600) || 'Unknown database error.'
}

function changed(orca: OrcaWorkerApi, connections: ConnectionMeta[], activeId: string | null): void {
  orca.panels.post('db.changed', { connections, activeId })
}

async function resolveConfig(
  orca: OrcaWorkerApi,
  store: ConnectionStore,
  connectionId?: string | null
): Promise<{ meta: ConnectionMeta; config: DriverConfig }> {
  const list = await store.list()
  const id = connectionId ?? (await store.activeId())
  const meta = list.find((c) => c.id === id)
  if (!meta) throw new QueryError('No active connection. Select or add a connection first.')
  const password = await store.passwordFor(meta.id)
  return { meta, config: password ? { ...meta, password } : { ...meta } }
}

export default function activate(orca: OrcaWorkerApi): void {
  const store = new ConnectionStore({ storage: orca.storage, secrets: orca.secrets })

  orca.panels.handle('db.connections.list', async () => ({
    connections: await store.list(),
    activeId: await store.activeId(),
    rowLimit: await store.rowLimit()
  }))

  orca.panels.handle('db.connections.test', async ({ connection, password }) => {
    const started = Date.now()
    try {
      // Validate first, then connect using the draft password (never stored).
      const validated = validateConnectionInput(connection)
      if (!validated.ok) return { ok: false, durationMs: 0, engine: connection.engine, error: validated.error }
      const config: DriverConfig = { ...validated.connection, id: 'test', readOnly: validated.connection.readOnly, ...(password ? { password } : {}) }
      await withDriver(config, (driver) => driver.ping())
      return { ok: true, durationMs: Date.now() - started, engine: validated.connection.engine }
    } catch (error) {
      return { ok: false, durationMs: Date.now() - started, engine: connection.engine, error: safeError(error) }
    }
  })

  orca.panels.handle('db.connections.save', async ({ connection, id, password, clearPassword }): Promise<
    { ok: true; connection: ConnectionMeta } | { ok: false; error: string }
  > => {
    try {
      // Test before saving so saved connections are known to be reachable.
      const validated = validateConnectionInput(connection)
      if (!validated.ok) return { ok: false, error: validated.error }
      const testConfig: DriverConfig = {
        ...validated.connection,
        id: id ?? 'new',
        ...(password ? { password } : {})
      }
      await withDriver(testConfig, (driver) => driver.ping())
      const meta = await store.save({ id, connection, password, clearPassword }, randomUUID)
      await pool.evict(meta.id)
      dropTableCache(meta.id)
      changed(orca, await store.list(), await store.activeId())
      return { ok: true, connection: meta }
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.connections.delete', async ({ id }) => {
    await pool.evict(id)
    dropTableCache(id)
    const result = await store.delete(id)
    changed(orca, result.connections, result.activeId)
    return result
  })

  orca.panels.handle('db.connections.active', async ({ id }) => {
    const activeId = await store.setActive(id)
    changed(orca, await store.list(), activeId)
    return { activeId }
  })

  orca.panels.handle('db.limit.set', async ({ limit }) => ({ rowLimit: await store.setRowLimit(limit) }))

  orca.panels.handle('db.schema', async (rawInput): Promise<SchemaResponse | { ok: false; error: string }> => {
    const { connectionId, schema } = (rawInput ?? {}) as { connectionId?: string | null; schema?: string }
    try {
      const { config, meta } = await resolveConfig(orca, store, connectionId)
      const requestedSchema = typeof schema === 'string' && schema ? schema : undefined
      let savedSchema: string | undefined
      try {
        const raw = await orca.storage.get(ACTIVE_SCHEMAS_KEY)
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          const candidate = (raw as Record<string, unknown>)[meta.id]
          if (typeof candidate === 'string') savedSchema = candidate
        }
      } catch { /* best-effort */ }
      if (requestedSchema) {
        try {
          const raw = await orca.storage.get(ACTIVE_SCHEMAS_KEY)
          const map: Record<string, string> = {}
          if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
            for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
              if (typeof value === 'string') map[key] = value
            }
          }
          map[meta.id] = requestedSchema
          await orca.storage.set(ACTIVE_SCHEMAS_KEY, map)
        } catch { /* best-effort */ }
      }
      return await pool.run(config, async (driver) => {
        // A MySQL connection is bound to one database: show only the chosen database.
        if (meta.engine === 'mysql' && meta.database) {
          const activeSchema = meta.database
          const tables = (await tablesFor(meta, driver, activeSchema, true)).slice(0, 200)
          const objects = await objectsFor(meta, driver, activeSchema, true)
          return { ok: true, schemas: [activeSchema], activeSchema, tables, objects }
        }
        const schemas = await driver.listSchemas()
        const configured = meta.engine === 'sqlite' ? 'main' : 'public'
        const preferred = requestedSchema
          ?? (savedSchema && schemas.includes(savedSchema) ? savedSchema : undefined)
          ?? (configured && schemas.includes(configured) ? configured : schemas[0])
        const activeSchema = preferred && schemas.includes(preferred) ? preferred : schemas[0]
        if (!activeSchema) return { ok: true, schemas: [], activeSchema: '', tables: [] }
        const ordered = [activeSchema, ...schemas.filter((name) => name !== activeSchema)].slice(0, 300)
        const tables = (await tablesFor(meta, driver, activeSchema, true)).slice(0, 200)
        const objects = await objectsFor(meta, driver, activeSchema, true)
        return { ok: true, schemas: ordered, activeSchema, tables, objects }
      })
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.query', async ({ connectionId, sql, limit }): Promise<QueryResponse> => {
    const started = Date.now()
    let meta: ConnectionMeta | null = null
    try {
      const resolved = await resolveConfig(orca, store, connectionId)
      meta = resolved.meta
      if (typeof sql !== 'string' || !sql.trim()) throw new QueryError('Enter a SQL statement to execute.')
      if (hasMultipleStatements(sql)) throw new QueryError('Run one SQL statement at a time.')
      assertReadOnlyStatement(sql, Boolean(meta.readOnly))
      const rowLimit = limit === undefined ? await store.rowLimit() : Math.max(1, Math.min(1000, Math.floor(limit)))
      const result = await pool.run(resolved.config, (driver) =>
        driver.query(sql, { rowLimit })
      )
      const normalized = normalizeResult(result, Date.now() - started, { limit: rowLimit })
      await recordHistory(store, meta, sql, { ok: true, durationMs: normalized.durationMs })
      return { ok: true, result: normalized }
    } catch (error) {
      const message = safeError(error)
      if (meta) await recordHistory(store, meta, sql ?? '', { ok: false, durationMs: Date.now() - started, error: message })
      return { ok: false, error: message, durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.table', async ({ connectionId, schema, table, limit, offset, sort, filters }): Promise<QueryResponse> => {
    const started = Date.now()
    try {
      const { config, meta } = await resolveConfig(orca, store, connectionId)
      const rowLimit = Math.max(1, Math.min(1000, Math.floor(limit ?? 50)))
      const rowOffset = Math.max(0, Math.floor(offset ?? 0))
      const result = await pool.run(config, async (driver) => {
        const tables = await tablesFor(meta, driver, schema)
        const info = tables.find((item) => item.name === table)
        const sql = driver.tableSelectSql(schema, table, rowLimit + 1, rowOffset, {
          ...(sort ? { sort } : {}),
          ...(filters ? { filters } : {}),
          columns: info?.columns.map((column) => column.name) ?? []
        })
        assertReadOnlyStatement(sql, Boolean(config.readOnly))
        return {
          raw: await driver.query(sql, { rowLimit }),
          types: info?.columns.map((column) => column.type)
        }
      })
      return {
        ok: true,
        result: normalizeResult(result.raw, Date.now() - started, {
          limit: rowLimit,
          offset: rowOffset,
          ...(result.types ? { columnTypes: result.types } : {})
        })
      }
    } catch (error) {
      return { ok: false, error: safeError(error), durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.ddl', async ({ connectionId, schema, table }): Promise<DdlResponse> => {
    try {
      const { config } = await resolveConfig(orca, store, connectionId)
      return await pool.run(config, async (driver) => ({ ok: true, ddl: await driver.ddl(schema, table) }))
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.tableMeta', async ({ connectionId, schema, table }): Promise<TableDetailsResponse> => {
    try {
      const { config, meta } = await resolveConfig(orca, store, connectionId)
      return await pool.run(config, async (driver) => ({
        ok: true,
        details: await detailsFor(meta, driver, schema, table)
      }))
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.openWorkbench', async (input) => {
    try {
      const file = await resolveWorkbenchFile(orca)
      const intent = input?.intent as WorkbenchIntent | undefined
      if (intent) {
        const withId = { ...intent, id: randomUUID() } as WorkbenchOpenIntent
        pendingIntent = withId
        await orca.host.call('editor.open', { workspaceId: file.workspaceId, path: file.relativePath })
        orca.panels.post('db.openIntent', withId)
      } else {
        await orca.host.call('editor.open', { workspaceId: file.workspaceId, path: file.relativePath })
      }
      return { ok: true as const, workspaceId: file.workspaceId, path: file.path }
    } catch (error) {
      return { ok: false as const, error: safeError(error) }
    }
  })

  orca.panels.handle('db.takeOpenIntent', async () => {
    const intent = pendingIntent
    pendingIntent = null
    return intent
  })

  orca.panels.handle('db.ackOpenIntent', async ({ id }) => {
    if (pendingIntent?.id === id) pendingIntent = null
    return { ok: true as const }
  })

  orca.panels.handle('db.edits', async (input): Promise<EditResponse> => {
    const started = Date.now()
    let statements: SqlStatement[] = []
    try {
      const { config, meta } = await resolveConfig(orca, store, input.connectionId)
      if (meta.readOnly) throw new QueryError('This connection is read-only; edits are disabled.')
      if (meta.production && !input.allowProduction) {
        throw new QueryError('This connection is marked production. Confirm the write to allow it.')
      }
      if (!Array.isArray(input.edits) || input.edits.length === 0) {
        throw new QueryError('No pending edits to apply.')
      }
      if (input.edits.length > 1000) throw new QueryError('Too many edits in one commit (limit 1000).')
      const mode = input.mode === 'preview' ? 'preview' : 'commit'
      return await pool.run(config, async (driver) => {
        const tables = await tablesFor(meta, driver, input.schema)
        const info = tables.find((item) => item.name === input.table && item.kind === 'table')
        if (!info) throw new QueryError('Table not found or is a view; edits are disabled.')
        statements = input.edits.map((edit) =>
          buildEditStatement(config.engine, input.schema, input.table, edit, info.columns)
        )
        const sql = statements.map((statement) => statement.preview)
        if (mode === 'preview') {
          return { ok: true, mode, sql, rowsAffected: 0, durationMs: Date.now() - started }
        }
        let rowsAffected = 0
        await driver.beginTransaction()
        try {
          for (const statement of statements) {
            rowsAffected += await driver.execute(statement.text, statement.params)
          }
          await driver.commit()
        } catch (error) {
          try { await driver.rollback() } catch { /* transaction already ended */ }
          throw error
        }
        return { ok: true, mode, sql, rowsAffected, durationMs: Date.now() - started }
      })
    } catch (error) {
      return {
        ok: false,
        error: safeError(error),
        ...(statements.length ? { sql: statements.map((statement) => statement.preview) } : {})
      }
    }
  })

  orca.panels.handle('db.history', async () => ({ entries: await store.history() }))

  orca.panels.handle('db.pinnedDatabases.list', async () => {
    const value = await orca.storage.get(PINNED_DATABASES_KEY)
    return { keys: Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [] }
  })

  orca.panels.handle('db.pinnedDatabases.toggle', async ({ key }) => {
    const value = await orca.storage.get(PINNED_DATABASES_KEY)
    const keys = new Set(Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
    const pinned = !keys.has(key)
    if (pinned) keys.add(key)
    else keys.delete(key)
    const next = [...keys]
    await orca.storage.set(PINNED_DATABASES_KEY, next)
    orca.panels.post('db.pinnedDatabases', { keys: next })
    return { keys: next, pinned }
  })
}

async function recordHistory(
  store: ConnectionStore,
  meta: ConnectionMeta,
  sql: string,
  fields: { ok: boolean; durationMs: number; error?: string }
): Promise<void> {
  const entry: QueryHistoryEntry = {
    id: randomUUID(),
    connectionId: meta.id,
    connectionName: meta.name,
    sql,
    at: Date.now(),
    ...fields
  }
  try {
    await store.addHistory(entry)
  } catch {
    // History is best-effort; never fail a query because history could not be saved.
  }
}

export { ConnectionStore, DEFAULT_PORT }
// Named exports let unit tests exercise the exact bundled drivers and query helpers.
export { assertReadOnlyStatement, boundedSql, normalizeResult, quoteTable } from './query'
export { withDriver } from './drivers'
export { SqliteDriver } from './drivers/sqlite'
