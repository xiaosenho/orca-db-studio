// DB Studio worker: all database access happens here; the panel only sends protocol requests.
import { randomUUID } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { ConnectionStore } from './connections-store'
import { DEFAULT_PORT, validateConnectionInput } from './connections'
import {
  buildCCloudEnvironmentGroups, ccloudEnvs, mapCCloudConfig, readCCloudConfig, runCCloudCli, selectDefaultCCloudEnv
} from './ccloud'
import { DriverPool, withDriver } from './drivers'
import type { DriverConfig } from './drivers'
import type {
  CCloudConfigResponse,
  CCloudProject,
  CCloudRankedResource,
  CCloudRepoConfig,
  CCloudResolveResponse,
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
  WorkbenchOpenIntent,
  WorkspaceStateResponse
} from './protocol'
import { QueryError, assertReadOnlyStatement, hasMultipleStatements, normalizeResult } from './query'
import { buildEditStatement, type SqlStatement } from './sqlgen'
import type { OrcaWorkerApi } from 'orca/worker'

const pool = new DriverPool()
const pendingIntents = new Map<string, WorkbenchOpenIntent>()

type ScopedStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

function scopedStorage(base: OrcaWorkerApi['storage'], workspaceId: string): ScopedStorage {
  const mapKey = (key: string) => `${key}.byWorkspace`
  const readMap = async (key: string): Promise<Record<string, unknown>> => {
    const value = await base.get(mapKey(key))
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {}
  }
  return {
    async get(key) {
      const map = await readMap(key)
      return map[workspaceId]
    },
    async set(key, value) {
      const map = await readMap(key)
      map[workspaceId] = value
      await base.set(mapKey(key), map as never)
    },
    async delete(key) {
      const map = await readMap(key)
      delete map[workspaceId]
      await base.set(mapKey(key), map as never)
    }
  }
}

function workspaceIdFromInput(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = (raw as { workspaceId?: unknown }).workspaceId
  return typeof value === 'string' && value ? value : undefined
}

function workspacePathFromInput(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = (raw as { path?: unknown }).path
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

type FocusedContext = { workspaceId?: string; branch?: string; displayName?: string }

async function focusedContext(orca: OrcaWorkerApi): Promise<FocusedContext | null> {
  try {
    const context = await orca.host.call('workspace.readContext', undefined) as {
      workspaceId?: string; branch?: string; displayName?: string
    } | null
    return context
  } catch { /* best-effort */ }
  return null
}

async function focusedWorkspaceId(orca: OrcaWorkerApi, raw?: unknown): Promise<string | undefined> {
  const provided = workspaceIdFromInput(raw)
  if (provided) return provided
  return (await focusedContext(orca))?.workspaceId
}

async function localWorkspaceRows(orca: OrcaWorkerApi): Promise<LocalWorkspaceRow[]> {
  try {
    const listing = await orca.host.call('workspace.list', undefined) as { workspaces?: LocalWorkspaceRow[] } | null
    return (listing?.workspaces ?? []).filter((item) =>
      typeof item.path === 'string' && item.path &&
      (item.hostId === null || item.hostId === undefined || item.hostId === 'local')
    )
  } catch { /* best-effort */ }
  return []
}

async function resolveWorkspaceId(orca: OrcaWorkerApi, raw?: unknown): Promise<string> {
  const provided = workspaceIdFromInput(raw)
  if (provided) return provided
  try {
    const context = await orca.host.call('workspace.readContext', undefined) as { workspaceId?: string } | null
    if (context?.workspaceId) return context.workspaceId
  } catch { /* fall through */ }
  try {
    const listing = await orca.host.call('workspace.list', undefined)
    const local = listing.workspaces.find((item) => item.hostId === null || item.hostId === 'local')
    if (local) return local.id
  } catch { /* fall through */ }
  return 'default'
}

const PINNED_DATABASES_KEY = 'db-studio.pinnedDatabases'
const ACTIVE_SCHEMAS_KEY = 'db-studio.activeSchemas'
const WORKBENCH_KEY = 'db-studio.workbench'
const MIGRATED_KEYS = [
  'db-studio.connections',
  'db-studio.active',
  'db-studio.history',
  'db-studio.rowLimit',
  PINNED_DATABASES_KEY,
  ACTIVE_SCHEMAS_KEY
] as const
const GLOBAL_MIGRATION_FLAG = 'db-studio.globalMigrated'

/** One-time migration of v0.6.x `<key>.byWorkspace` maps into global connection keys. */
async function migrateScopedConnections(orca: OrcaWorkerApi): Promise<void> {
  try {
    if (await orca.storage.get(GLOBAL_MIGRATION_FLAG)) return
    await migrateScopedConnectionsInner(orca)
  } catch { /* migration is best-effort */ }
}

async function migrateScopedConnectionsInner(orca: OrcaWorkerApi): Promise<void> {
  let contextId: string | undefined
  try {
    const context = await orca.host.call('workspace.readContext', undefined) as { workspaceId?: string } | null
    contextId = context?.workspaceId
  } catch { /* best-effort */ }
  for (const key of MIGRATED_KEYS) {
    const mapKey = `${key}.byWorkspace`
    const raw = await orca.storage.get(mapKey)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const map = raw as Record<string, unknown>
    const ids = [
      ...(contextId && Object.prototype.hasOwnProperty.call(map, contextId) ? [contextId] : []),
      ...Object.keys(map).filter((id) => id !== contextId)
    ]
    const value = ids
      .map((id) => map[id])
      .find((candidate) => candidate !== null && candidate !== undefined && !(Array.isArray(candidate) && candidate.length === 0))
    if (value !== undefined) {
      await orca.storage.set(key, value as never)
      await orca.storage.delete(mapKey)
    }
  }
  await orca.storage.set(GLOBAL_MIGRATION_FLAG, true)
  await orca.storage.delete('db-studio.legacyScoped')
}

async function resolveWorkbenchFile(orca: OrcaWorkerApi, preferredWorkspaceId?: string): Promise<{ workspaceId: string; path: string; relativePath: string }> {
  const listing = await orca.host.call('workspace.list', undefined)
  const local = listing.workspaces.filter((item) => item.hostId === null || item.hostId === 'local')
  let contextId = preferredWorkspaceId
  if (!contextId) {
    try {
      const context = await orca.host.call('workspace.readContext', undefined) as { workspaceId?: string } | null
      contextId = context?.workspaceId
    } catch { /* best-effort */ }
  }
  const workspace = (contextId ? local.find((item) => item.id === contextId) : undefined) ?? local[0]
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

type LocalWorkspaceRow = {
  id: string
  name?: string
  project?: string | null
  projectId?: string | null
  path: string
  branch?: string | null
  hostId?: string | null
}
type LocalProjectRow = { id: string; name?: string; path: string; hostId?: string | null }
type OpenedProject = { path: string; name: string; id?: string; branch?: string }
type ConfigCache = Map<string, Promise<CCloudRepoConfig | null>>

async function localProjectRows(orca: OrcaWorkerApi): Promise<LocalProjectRow[]> {
  try {
    const listing = await orca.host.call('project.list', undefined) as { projects?: LocalProjectRow[] } | null
    return (listing?.projects ?? []).filter((item) =>
      typeof item.path === 'string' && item.path &&
      (item.hostId === null || item.hostId === undefined || item.hostId === 'local')
    )
  } catch { /* best-effort */ }
  return []
}

function resolveSafe(value: string): string {
  try { return path.resolve(value) } catch { return value }
}

function sameOrInside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`)
}

/** Matches a workspace/worktree to its real project via `projectId`, exact path or longest ancestor path. */
function matchProject(
  projects: LocalProjectRow[],
  projectId: string | null | undefined,
  resolved: string
): LocalProjectRow | undefined {
  if (projectId) {
    const byId = projects.find((item) => item.id === projectId)
    if (byId) return byId
  }
  const exact = projects.find((item) => resolveSafe(item.path) === resolved)
  if (exact) return exact
  const ancestors = projects
    .map((item) => ({ item, path: resolveSafe(item.path) }))
    .filter((entry) => sameOrInside(resolved, entry.path))
    .sort((a, b) => b.path.length - a.path.length)
  return ancestors[0]?.item
}

/** Real project name from project.list, then focused workspace displayName, then path basename. Never a branch name. */
function projectLabel(
  project: LocalProjectRow | undefined,
  context: FocusedContext | null,
  workspaceId: string | undefined,
  resolved: string
): string {
  return project?.name?.trim()
    || (context && context.workspaceId === workspaceId ? context.displayName?.trim() : '')
    || path.basename(resolved)
}

function branchHint(row?: LocalWorkspaceRow): string | undefined {
  return row?.branch?.trim() || row?.name?.trim() || undefined
}

/** Resolves the explicitly chosen or focused local project; never falls back to an arbitrary workspace. */
async function resolveOpenedProject(orca: OrcaWorkerApi, raw?: unknown): Promise<OpenedProject | null> {
  const explicitPath = workspacePathFromInput(raw)
  const context = await focusedContext(orca)
  const workspaceId = explicitPath ? undefined : (workspaceIdFromInput(raw) ?? context?.workspaceId)
  const [local, projects] = await Promise.all([localWorkspaceRows(orca), localProjectRows(orca)])
  let match: LocalWorkspaceRow | undefined
  let resolved: string
  if (explicitPath) {
    resolved = resolveSafe(explicitPath)
    match = local.find((item) => resolveSafe(item.path) === resolved)
  } else {
    match = workspaceId ? local.find((item) => item.id === workspaceId) : undefined
    if (!match) return null
    resolved = resolveSafe(match.path)
  }
  const project = matchProject(projects, match?.projectId, resolved)
  return {
    path: resolved,
    name: projectLabel(project, context, match?.id, resolved),
    ...(match?.id ? { id: match.id } : {}),
    ...(branchHint(match) ? { branch: branchHint(match) } : {})
  }
}

async function focusedBranch(orca: OrcaWorkerApi, raw?: unknown, project?: OpenedProject | null): Promise<string | undefined> {
  const context = await focusedContext(orca)
  const explicitPath = workspacePathFromInput(raw)
  const workspaceId = explicitPath ? undefined : (workspaceIdFromInput(raw) ?? context?.workspaceId)
  if (!explicitPath && workspaceId && context?.workspaceId === workspaceId && context.branch) return context.branch
  if (project?.id) {
    const local = await localWorkspaceRows(orca)
    const row = local.find((item) => item.id === project.id)
    if (row?.branch) return row.branch
  }
  return !explicitPath ? context?.branch : undefined
}

function cachedConfigShow(repoPath: string, cache?: ConfigCache): Promise<CCloudRepoConfig | null> {
  if (!cache) return readCCloudConfig(repoPath)
  const key = resolveSafe(repoPath)
  let promise = cache.get(key)
  if (!promise) {
    promise = readCCloudConfig(repoPath)
    cache.set(key, promise)
  }
  return promise
}

/** Lists local projects whose `.ccloud.yml` has SQL-capable resources (focused first). Explicit dialog action only. */
async function ccloudProjectsForDialog(
  orca: OrcaWorkerApi,
  raw?: unknown,
  cache?: ConfigCache
): Promise<{ projects: CCloudProject[] }> {
  const context = await focusedContext(orca)
  const contextId = workspaceIdFromInput(raw) ?? context?.workspaceId
  const [local, projects] = await Promise.all([localWorkspaceRows(orca), localProjectRows(orca)])
  const focused = contextId ? local.find((item) => item.id === contextId) : undefined
  const orderedWorkspaces = [...(focused ? [focused] : []), ...local.filter((item) => item !== focused)]

  // Merge worktrees of the same project into one dropdown entry; branch names are hints only.
  type Group = { rows: LocalWorkspaceRow[]; project?: LocalProjectRow; focused?: LocalWorkspaceRow }
  const groups = new Map<string, Group>()
  for (const row of orderedWorkspaces) {
    const resolved = resolveSafe(row.path)
    const project = matchProject(projects, row.projectId, resolved)
    const key = project ? `project:${project.id}` : `path:${resolved}`
    const group = groups.get(key) ?? { rows: [], project }
    group.rows.push(row)
    if (row.id === contextId) group.focused = row
    groups.set(key, group)
  }
  const fromWorkspaces: CCloudProject[] = []
  for (const group of groups.values()) {
    const primary = group.focused ?? group.rows[0]
    const resolved = resolveSafe(primary.path)
    const branches = [...new Set(group.rows.map(branchHint).filter((branch): branch is string => Boolean(branch)))]
    fromWorkspaces.push({
      id: group.focused ? group.focused.id : (group.project ? `project:${group.project.id}` : primary.id),
      name: projectLabel(group.project, context, group.focused?.id ?? primary.id, resolved),
      path: resolved,
      ...(branches[0] ? { branch: branches[0] } : {}),
      ...(branches.length > 1 ? { branches } : {}),
      ...(group.project ? { projectId: group.project.id } : {})
    })
  }
  const workspacePaths = new Set(fromWorkspaces.map((item) => item.path))
  const groupedProjectIds = new Set(
    [...groups.values()].map((group) => group.project?.id).filter((id): id is string => Boolean(id))
  )
  const fromProjects: CCloudProject[] = projects
    .filter((item) => {
      if (groupedProjectIds.has(item.id)) return false
      const resolved = resolveSafe(item.path)
      return !workspacePaths.has(resolved) && ![...workspacePaths].some((used) => sameOrInside(resolved, used))
    })
    .map((item) => {
      const resolved = resolveSafe(item.path)
      return {
        id: `project:${item.id}`,
        name: projectLabel(item, null, undefined, resolved),
        path: resolved,
        ...(item.name?.trim() ? { projectId: item.id } : {})
      }
    })
  const candidates = [...fromWorkspaces, ...fromProjects]
  const unique: CCloudProject[] = []
  const seen = new Set<string>()
  for (const item of candidates) {
    if (seen.has(item.path)) continue
    seen.add(item.path)
    unique.push(item)
  }
  const withConfig: CCloudProject[] = []
  for (const item of unique) {
    try {
      await fsp.access(path.join(item.path, '.ccloud.yml'))
    } catch {
      continue // skip projects without .ccloud.yml
    }
    withConfig.push(item)
  }
  const result: CCloudProject[] = []
  const concurrency = 4
  for (let i = 0; i < withConfig.length; i += concurrency) {
    const batch = withConfig.slice(i, i + concurrency)
    const answers = await Promise.all(batch.map(async (item) => {
      try {
        const config = await cachedConfigShow(item.path, cache)
        if (!config) return null
        return mapCCloudConfig(config, item.path, item.name).length > 0 ? item : null
      } catch {
        return null // unreadable or invalid config; never offer an unusable project
      }
    }))
    for (const answer of answers) if (answer) result.push(answer)
  }
  return { projects: result }
}

const CCloudConfigMissing = '当前项目未找到 .ccloud.yml，可在项目根目录运行 ccloud-cli config init'

async function ccloudConfigForOpenedProject(
  orca: OrcaWorkerApi,
  raw?: unknown,
  resolved?: OpenedProject | null,
  cache?: ConfigCache
): Promise<CCloudConfigResponse> {
  const project = resolved === undefined ? await resolveOpenedProject(orca, raw) : resolved
  if (!project) {
    return { path: '', name: '', resources: [], envs: [], error: '未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。' }
  }
  const fail = (error?: string): CCloudConfigResponse => ({
    path: project.path, name: project.name, resources: [], envs: [], ...(error ? { error } : {})
  })
  try {
    await fsp.access(path.join(project.path, '.ccloud.yml'))
  } catch {
    return fail(CCloudConfigMissing)
  }
  let config: CCloudRepoConfig | null
  try {
    config = await cachedConfigShow(project.path, cache)
  } catch (error) {
    return fail(safeError(error))
  }
  if (!config) return fail(CCloudConfigMissing)
  const branch = await focusedBranch(orca, raw, project)
  const { environments, appNames, resources } = buildCCloudEnvironmentGroups(config, project.name, project.path)
  const env = selectDefaultCCloudEnv(resources, branch)
  const group = environments.find((entry) => entry.env === env)
  return {
    path: project.path,
    name: project.name,
    resources,
    envs: ccloudEnvs(resources),
    env,
    envSource: branch ? 'branch' : 'default',
    ...(branch ? { branch } : {}),
    ...(appNames.length ? { appNames } : {}),
    environments,
    projectDatabases: group?.projectDatabases ?? [],
    otherResources: group?.otherResources ?? []
  }
}

/** Stable read-only resolution of the current workspace's project, environment and primary database. */
async function ccloudResolveForWorkspace(orca: OrcaWorkerApi, raw?: unknown): Promise<CCloudResolveResponse> {
  const empty = (error?: string): CCloudResolveResponse => ({
    path: '', name: '', env: 'unknown', envs: [], environments: [],
    primaryDatabase: null, projectDatabases: [], otherResources: [], ...(error ? { error } : {})
  })
  const project = await resolveOpenedProject(orca, raw)
  if (!project) return empty('未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。')
  let config: CCloudRepoConfig | null
  try {
    await fsp.access(path.join(project.path, '.ccloud.yml'))
    config = await readCCloudConfig(project.path)
  } catch (error) {
    return { ...empty(safeError(error)), path: project.path, name: project.name }
  }
  if (!config) return { ...empty(CCloudConfigMissing), path: project.path, name: project.name }
  const branch = await focusedBranch(orca, raw, project)
  const { environments, resources } = buildCCloudEnvironmentGroups(config, project.name, project.path)
  const env = selectDefaultCCloudEnv(resources, branch)
  const group = environments.find((entry) => entry.env === env)
  const projectDatabases = group?.projectDatabases ?? []
  const otherResources = group?.otherResources ?? []
  // Never auto-select a production database.
  const primaryDatabase: CCloudRankedResource | null = projectDatabases.find((entry) => !entry.item.production) ?? null
  return {
    workspaceId: project.id,
    path: project.path,
    name: project.name,
    ...(branch ? { branch } : {}),
    env,
    envSource: branch ? 'branch' : 'default',
    envs: ccloudEnvs(resources),
    environments,
    primaryDatabase,
    projectDatabases,
    otherResources
  }
}

const tableCache = new Map<string, { at: number; tables: TableInfo[] }>()
const tableDetailsCache = new Map<string, { at: number; details: TableDetails }>()
const schemaObjectsCache = new Map<string, { at: number; objects: SchemaObjects }>()
const TABLE_CACHE_TTL = 60_000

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
  const migration = migrateScopedConnections(orca)

  orca.panels.handle('db.connections.list', async () => {
    await migration
    return {
      connections: await store.list(),
      activeId: await store.activeId(),
      rowLimit: await store.rowLimit()
    }
  })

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
    { ok: true; connection: ConnectionMeta; reused?: boolean } | { ok: false; error: string }
  > => {
    await migration
    cachedState = null
    try {
      // Test before saving so saved connections are known to be reachable.
      const validated = validateConnectionInput(connection)
      if (!validated.ok) return { ok: false, error: validated.error }
      // Reuse an existing CCloud connection for the same target instead of adding a duplicate row or pinging.
      if (validated.connection.engine === 'ccloud' && !id) {
        const target = validated.connection.ccloud
        const existing = target ? (await store.list()).find((item) => {
          if (item.engine !== 'ccloud' || !item.ccloud) return false
          const current = item.ccloud
          let samePath = false
          try {
            samePath = path.resolve(current.repoPath) === path.resolve(target.repoPath)
          } catch { /* invalid path can never match */ }
          return samePath
            && current.clusterId === target.clusterId
            && current.resourceId === target.resourceId
            && current.psdcloudId === target.psdcloudId
        }) : undefined
        if (existing) {
          await store.setActive(existing.id)
          changed(orca, await store.list(), existing.id)
          return { ok: true, connection: existing, reused: true }
        }
      }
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
    await migration
    cachedState = null
    await pool.evict(id)
    dropTableCache(id)
    const result = await store.delete(id)
    changed(orca, result.connections, result.activeId)
    return result
  })

  orca.panels.handle('db.connections.active', async ({ id }) => {
    await migration
    cachedState = null
    const activeId = await store.setActive(id)
    changed(orca, await store.list(), activeId)
    return { activeId }
  })

  orca.panels.handle('db.limit.set', async ({ limit }) => {
    await migration
    return { rowLimit: await store.setRowLimit(limit) }
  })

  orca.panels.handle('db.schema', async (rawInput): Promise<SchemaResponse | { ok: false; error: string }> => {
    const { connectionId, schema } = (rawInput ?? {}) as { connectionId?: string | null; schema?: string }
    await migration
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
        // MySQL and CCloud connections are bound to one database: show only that database.
        if ((meta.engine === 'mysql' || meta.engine === 'ccloud') && meta.database) {
          const activeSchema = meta.database
          const tables = (await tablesFor(meta, driver, activeSchema, true)).slice(0, 1000)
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
        const tables = (await tablesFor(meta, driver, activeSchema, true)).slice(0, 1000)
        const objects = await objectsFor(meta, driver, activeSchema, true)
        return { ok: true, schemas: ordered, activeSchema, tables, objects }
      })
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.query', async (rawInput): Promise<QueryResponse> => {
    const { connectionId, sql, schema, limit } = rawInput
    const started = Date.now()
    let meta: ConnectionMeta | null = null
    await migration
    try {
      const resolved = await resolveConfig(orca, store, connectionId)
      meta = resolved.meta
      if (typeof sql !== 'string' || !sql.trim()) throw new QueryError('Enter a SQL statement to execute.')
      if (hasMultipleStatements(sql)) throw new QueryError('Run one SQL statement at a time.')
      assertReadOnlyStatement(sql, Boolean(meta.readOnly))
      const rowLimit = limit === undefined ? await store.rowLimit() : Math.max(1, Math.min(1000, Math.floor(limit)))
      const result = await pool.run(resolved.config, async (driver) => {
        if (typeof schema === 'string' && schema) await driver.useSchema(schema)
        return driver.query(sql, { rowLimit })
      })
      const normalized = normalizeResult(result, Date.now() - started, { limit: rowLimit })
      await recordHistory(store, meta, sql, { ok: true, durationMs: normalized.durationMs })
      return { ok: true, result: normalized }
    } catch (error) {
      const message = safeError(error)
      if (meta) await recordHistory(store, meta, sql ?? '', { ok: false, durationMs: Date.now() - started, error: message })
      return { ok: false, error: message, durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.table', async (rawInput): Promise<QueryResponse> => {
    const { connectionId, schema, table, limit, offset, sort, filters } = rawInput
    const started = Date.now()
    await migration
    try {
      const { config, meta } = await resolveConfig(orca, store, connectionId)
      const rowLimit = Math.max(1, Math.min(1000, Math.floor(limit ?? 50)))
      const rowOffset = Math.max(0, Math.floor(offset ?? 0))
      const result = await pool.run(config, async (driver) => {
        const tables = await tablesFor(meta, driver, schema)
        let info = tables.find((item) => item.name === table)
        if (config.engine === 'ccloud' && info && info.columns.length === 0 && driver.describeTable) {
          try {
            const columns = await driver.describeTable(schema, table)
            if (columns.length) {
              info = { ...info, columns }
              const key = tableCacheKey(meta.id, schema)
              const cached = tableCache.get(key)
              if (cached) {
                cached.tables = cached.tables.map((item) => item.name === table ? { ...item, columns } : item)
                cached.at = Date.now()
              } else {
                tableCache.set(key, { at: Date.now(), tables: [info] })
              }
            }
          } catch {
            // Metadata unavailable for this table; data still loads via SELECT *.
          }
        }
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

  orca.panels.handle('db.ddl', async (rawInput): Promise<DdlResponse> => {
    const { connectionId, schema, table } = rawInput
    await migration
    try {
      const { config } = await resolveConfig(orca, store, connectionId)
      return await pool.run(config, async (driver) => ({ ok: true, ddl: await driver.ddl(schema, table) }))
    } catch (error) {
      return { ok: false, error: safeError(error) }
    }
  })

  orca.panels.handle('db.tableMeta', async (rawInput): Promise<TableDetailsResponse> => {
    const { connectionId, schema, table } = rawInput
    await migration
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
      const file = await resolveWorkbenchFile(orca, input?.workspaceId)
      const intent = input?.intent as WorkbenchIntent | undefined
      if (intent) {
        const withId = { ...intent, id: randomUUID(), workspaceId: file.workspaceId } as WorkbenchOpenIntent
        pendingIntents.set(file.workspaceId, withId)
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

  orca.panels.handle('db.takeOpenIntent', async (rawInput) => {
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    const intent = pendingIntents.get(workspaceId) ?? null
    pendingIntents.delete(workspaceId)
    return intent
  })

  orca.panels.handle('db.ackOpenIntent', async (rawInput) => {
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    if (pendingIntents.get(workspaceId)?.id === rawInput.id) pendingIntents.delete(workspaceId)
    return { ok: true as const }
  })

  orca.panels.handle('db.edits', async (input): Promise<EditResponse> => {
    const started = Date.now()
    let statements: SqlStatement[] = []
    await migration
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

  orca.panels.handle('db.workbench.load', async (rawInput) => {
    const storage = scopedStorage(orca.storage, await resolveWorkspaceId(orca, rawInput))
    const value = await storage.get(WORKBENCH_KEY)
    return { file: value ?? null }
  })

  orca.panels.handle('db.workbench.save', async (rawInput) => {
    const storage = scopedStorage(orca.storage, await resolveWorkspaceId(orca, rawInput))
    const file = rawInput.file
    if (!file || typeof file !== 'object' || !Array.isArray((file as { tabs?: unknown[] }).tabs)) {
      throw new QueryError('Invalid workbench state.')
    }
    await storage.set(WORKBENCH_KEY, file)
    return { ok: true as const }
  })

  orca.panels.handle('db.history', async () => {
    await migration
    return { entries: await store.history() }
  })

  orca.panels.handle('db.pinnedDatabases.list', async () => {
    await migration
    const value = await orca.storage.get(PINNED_DATABASES_KEY)
    return { keys: Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [] }
  })

  orca.panels.handle('db.pinnedDatabases.toggle', async ({ key }) => {
    await migration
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

  // Explicit user action from the connection dialog only; reads `.ccloud.yml` of local projects to keep SQL-capable ones.
  orca.panels.handle('db.ccloud.projects', async (input): Promise<{ projects: CCloudProject[] }> => {
    await migration
    return ccloudProjectsForDialog(orca, input)
  })

  orca.panels.handle('db.ccloud.config', async (input): Promise<CCloudConfigResponse> => {
    await migration
    return ccloudConfigForOpenedProject(orca, input)
  })

  // Stable read-only resolution for agents: no manual DB selection required.
  orca.panels.handle('db.ccloud.resolve', async (input): Promise<CCloudResolveResponse> => {
    await migration
    return ccloudResolveForWorkspace(orca, input)
  })

  const computeWorkspaceState = async (workspaceId?: string, override?: FocusedContext): Promise<WorkspaceStateResponse> => {
    await migration
    const context = override ?? await focusedContext(orca)
    const id = workspaceId ?? context?.workspaceId
    const scope = id ? { workspaceId: id } : undefined
    const cache: ConfigCache = new Map()
    const [resolved, projectList, connections, activeId] = await Promise.all([
      resolveOpenedProject(orca, scope),
      ccloudProjectsForDialog(orca, scope, cache),
      store.list(),
      store.activeId()
    ])
    const ccloudConfig = await ccloudConfigForOpenedProject(orca, scope, resolved, cache)
    let workbenchPath: string | undefined
    try {
      workbenchPath = (await resolveWorkbenchFile(orca, id)).path
    } catch { /* best-effort */ }
    return {
      workspaceId: id,
      branch: context?.branch,
      displayName: context?.displayName,
      workbenchPath,
      ccloudConfig,
      ccloudProjects: projectList.projects,
      connections,
      activeId
    }
  }
  let cachedState: { at: number; workspaceId?: string; state: WorkspaceStateResponse } | null = null
  const stateForWorkspace = async (workspaceId?: string): Promise<WorkspaceStateResponse> => {
    if (cachedState && cachedState.workspaceId === workspaceId && Date.now() - cachedState.at < 5000) {
      return cachedState.state
    }
    const state = await computeWorkspaceState(workspaceId)
    cachedState = { at: Date.now(), workspaceId, state }
    return state
  }
  orca.panels.handle('db.workspace.state', async (input): Promise<WorkspaceStateResponse> => {
    return stateForWorkspace(workspaceIdFromInput(input))
  })

  let refreshChain: Promise<void> = Promise.resolve()
  let seenInitialContext = false
  orca.events.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId
    // The first delivery is the current context on subscribe, not a focus change.
    if (!seenInitialContext) {
      seenInitialContext = true
      cachedState = null
      return Promise.resolve()
    }
    cachedState = null
    refreshChain = refreshChain.then(async () => {
      const state = await computeWorkspaceState(id, {
        workspaceId: id,
        branch: context?.branch,
        displayName: context?.displayName
      })
      cachedState = { at: Date.now(), workspaceId: id, state }
      orca.panels.post('db.workspaceChanged', {
        workspaceId: id ?? state.workspaceId,
        branch: state.branch,
        displayName: state.displayName,
        workbenchPath: state.workbenchPath
      })
    }).catch(() => { /* workspace refresh is best-effort */ })
    return refreshChain
  })
  orca.events.on('workspace.created', () => { cachedState = null })
  orca.events.on('workspace.removed', () => { cachedState = null })

  // Explicit user action from the connection dialog only; writes `.ccloud.yml` in the opened project.
  orca.panels.handle('db.ccloud.init', async (input): Promise<CCloudConfigResponse> => {
    await migration
    cachedState = null
    const project = await resolveOpenedProject(orca, input)
    if (!project) {
      return { path: '', name: '', resources: [], envs: [], error: '未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。' }
    }
    try {
      await runCCloudCli(['config', 'init'], project.path)
    } catch (error) {
      return { path: project.path, name: project.name, resources: [], envs: [], error: safeError(error) }
    }
    return ccloudConfigForOpenedProject(orca, input, project)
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
