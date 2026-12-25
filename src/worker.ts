// DB Studio worker: all database access happens here; the panel only sends protocol requests.
import { randomUUID } from 'node:crypto'
import { promises as fsp, realpathSync } from 'node:fs'
import path from 'node:path'
import { ConnectionStore } from './connections-store'
import { DEFAULT_PORT, validateConnectionInput } from './connections'
import {
  buildCCloudEnvironmentGroups,
  ccloudEnvs,
  ccloudQuery,
  clearCCloudConfigCache,
  clearCCloudObserveCache,
  discoverCCloudRuntimeDependencies,
  extractRepoTableNames,
  getCachedCCloudObserveDeps,
  mapCCloudConfig,
  readCCloudConfig,
  runCCloudCli,
  scanLocalConfigClues,
  selectDefaultCCloudEnv
} from './ccloud'
import { DriverPool, withDriver } from './drivers'
import type { DriverConfig } from './drivers'
import type {
  CCloudConfigResponse,
  CCloudProbeMatch,
  CCloudProbeResponse,
  CCloudProject,
  CCloudRankedResource,
  CCloudRepoConfig,
  CCloudResolveResponse,
  ColumnInfo,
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
import {
  QueryError,
  assertReadOnlyStatement,
  hasMultipleStatements,
  isReadOnlyStatement,
  normalizeResult,
  sanitizeErrorMessage,
  type SqlDialect
} from './query'
import { buildEditStatement, type SqlStatement } from './sqlgen'
import type { OrcaWorkerApi } from 'orca/worker'

const pool = new DriverPool()
const pendingIntents = new Map<string, WorkbenchOpenIntent>()
const probedMatchesCache = new Map<string, Map<string, string[]>>()
let workspaceChangeTimer: NodeJS.Timeout | null = null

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

function refreshFlagFromInput(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false
  return Boolean((raw as { refresh?: unknown }).refresh)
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
type PrefetchedHostRows = {
  context?: FocusedContext | null
  workspaces?: LocalWorkspaceRow[]
  projects?: LocalProjectRow[]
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

function resolveSafe(value: string): string {
  try { return path.resolve(value) } catch { return value }
}

function realpathSafe(value: string): string {
  const resolved = resolveSafe(value)
  try { return realpathSync(resolved) } catch { return resolved }
}

function sameOrInside(candidate: string, parent: string): boolean {
  if (!candidate || !parent) return false
  return candidate === parent || candidate.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`)
}

/** Verifies an explicit path's realpath belongs to one of Orca's known local workspaces or projects. */
function isAllowedProjectPath(
  candidatePath: string,
  localWorkspaces: LocalWorkspaceRow[],
  localProjects: LocalProjectRow[]
): boolean {
  const realCandidate = realpathSafe(candidatePath)
  const roots = [
    ...localWorkspaces.map((row) => realpathSafe(row.path)),
    ...localProjects.map((row) => realpathSafe(row.path))
  ]
  return roots.some((root) => sameOrInside(realCandidate, root))
}

/** Matches a workspace/worktree to its real project via `projectId`, exact realpath or longest ancestor realpath. */
function matchProject(
  projects: LocalProjectRow[],
  projectId: string | null | undefined,
  resolved: string
): LocalProjectRow | undefined {
  if (projectId) {
    const byId = projects.find((item) => item.id === projectId)
    if (byId) return byId
  }
  const realResolved = realpathSafe(resolved)
  const exact = projects.find((item) => realpathSafe(item.path) === realResolved)
  if (exact) return exact
  const ancestors = projects
    .map((item) => ({ item, path: realpathSafe(item.path) }))
    .filter((entry) => sameOrInside(realResolved, entry.path))
    .sort((a, b) => b.path.length - a.path.length)
  return ancestors[0]?.item
}

/**
 * Real repo/project name priority:
 * 1. `project.list[projectId].name`
 * 2. `workspace.project`
 * 3. `path.basename(resolved)`
 * Never uses a branch name as the primary title.
 */
function projectLabel(
  project: LocalProjectRow | undefined,
  workspace: LocalWorkspaceRow | undefined,
  resolved: string
): string {
  return project?.name?.trim()
    || workspace?.project?.trim()
    || path.basename(resolved)
}

function branchHint(row?: LocalWorkspaceRow): string | undefined {
  return row?.branch?.trim() || undefined
}

/** Resolves the explicitly chosen or focused local project; enforces realpath boundary for explicit paths. */
async function resolveOpenedProject(
  orca: OrcaWorkerApi,
  raw?: unknown,
  prefetched?: PrefetchedHostRows
): Promise<{ project: OpenedProject | null; error?: string }> {
  const explicitPath = workspacePathFromInput(raw)
  const context = prefetched?.context !== undefined ? prefetched.context : await focusedContext(orca)
  const workspaceId = explicitPath ? workspaceIdFromInput(raw) : (workspaceIdFromInput(raw) ?? context?.workspaceId)
  const [local, projects] = await Promise.all([
    prefetched?.workspaces !== undefined ? Promise.resolve(prefetched.workspaces) : localWorkspaceRows(orca),
    prefetched?.projects !== undefined ? Promise.resolve(prefetched.projects) : localProjectRows(orca)
  ])

  if (explicitPath) {
    if (!isAllowedProjectPath(explicitPath, local, projects)) {
      return { project: null, error: '拒绝访问：指定路径不属于当前 Orca 已打开的本地工作区或项目。' }
    }
    const resolved = resolveSafe(explicitPath)
    const realResolved = realpathSafe(resolved)
    const match = (workspaceId ? local.find((item) => item.id === workspaceId) : undefined)
      ?? local.find((item) => realpathSafe(item.path) === realResolved)
    const project = matchProject(projects, match?.projectId, resolved)
    return {
      project: {
        path: resolved,
        name: projectLabel(project, match, resolved),
        ...(match?.id ? { id: match.id } : {}),
        ...(branchHint(match) ? { branch: branchHint(match) } : {})
      }
    }
  }

  let match: LocalWorkspaceRow | undefined
  if (workspaceId?.startsWith('project:')) {
    const projectId = workspaceId.slice('project:'.length)
    const proj = projects.find((item) => item.id === projectId)
    if (!proj) return { project: null }
    const resolved = resolveSafe(proj.path)
    return {
      project: {
        path: resolved,
        name: projectLabel(proj, undefined, resolved),
        id: workspaceId
      }
    }
  }
  match = workspaceId ? local.find((item) => item.id === workspaceId) : undefined
  if (!match) return { project: null }
  const resolved = resolveSafe(match.path)
  const project = matchProject(projects, match.projectId, resolved)
  return {
    project: {
      path: resolved,
      name: projectLabel(project, match, resolved),
      id: match.id,
      ...(branchHint(match) ? { branch: branchHint(match) } : {})
    }
  }
}

function focusedBranchFromRows(
  context: FocusedContext | null,
  local: LocalWorkspaceRow[],
  raw?: unknown,
  project?: OpenedProject | null
): string | undefined {
  const explicitPath = workspacePathFromInput(raw)
  const workspaceId = explicitPath ? workspaceIdFromInput(raw) : (workspaceIdFromInput(raw) ?? context?.workspaceId)
  if (!explicitPath && workspaceId && context?.workspaceId === workspaceId && context.branch) return context.branch
  if (project?.branch) return project.branch
  if (project?.id) {
    const row = local.find((item) => item.id === project.id)
    if (row?.branch) return row.branch
  }
  return !explicitPath ? context?.branch : undefined
}

/** Lists local projects whose `.ccloud.yml` exists (focused first), parsed locally with mtime cache. */
async function ccloudProjectsForDialog(
  orca: OrcaWorkerApi,
  raw?: unknown,
  prefetched?: PrefetchedHostRows
): Promise<{ projects: CCloudProject[] }> {
  const refresh = refreshFlagFromInput(raw)
  const context = prefetched?.context !== undefined ? prefetched.context : await focusedContext(orca)
  const contextId = workspaceIdFromInput(raw) ?? context?.workspaceId
  const [local, projects] = await Promise.all([
    prefetched?.workspaces !== undefined ? Promise.resolve(prefetched.workspaces) : localWorkspaceRows(orca),
    prefetched?.projects !== undefined ? Promise.resolve(prefetched.projects) : localProjectRows(orca)
  ])
  const focused = contextId ? local.find((item) => item.id === contextId) : undefined
  const orderedWorkspaces = [...(focused ? [focused] : []), ...local.filter((item) => item !== focused)]

  // Aggregate multiple worktrees of the same project by projectId or realpath; branch names are secondary tags only.
  type Group = { rows: LocalWorkspaceRow[]; project?: LocalProjectRow; focused?: LocalWorkspaceRow }
  const groups = new Map<string, Group>()
  for (const row of orderedWorkspaces) {
    const resolved = resolveSafe(row.path)
    const real = realpathSafe(resolved)
    const project = matchProject(projects, row.projectId, resolved)
    const key = project ? `project:${project.id}` : `real:${real}`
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
      name: projectLabel(group.project, primary, resolved),
      path: resolved,
      ...(branches[0] ? { branch: branches[0] } : {}),
      ...(branches.length > 1 ? { branches } : {}),
      ...(group.project ? { projectId: group.project.id } : {})
    })
  }

  const usedReals = new Set(fromWorkspaces.map((item) => realpathSafe(item.path)))
  const groupedProjectIds = new Set(
    [...groups.values()].map((group) => group.project?.id).filter((id): id is string => Boolean(id))
  )
  const fromProjects: CCloudProject[] = projects
    .filter((item) => {
      if (groupedProjectIds.has(item.id)) return false
      const real = realpathSafe(item.path)
      return !usedReals.has(real) && ![...usedReals].some((used) => sameOrInside(real, used))
    })
    .map((item) => {
      const resolved = resolveSafe(item.path)
      return {
        id: `project:${item.id}`,
        name: projectLabel(item, undefined, resolved),
        path: resolved,
        ...(item.name?.trim() ? { projectId: item.id } : {})
      }
    })

  const unique: CCloudProject[] = []
  const seen = new Set<string>()
  for (const item of [...fromWorkspaces, ...fromProjects]) {
    const key = realpathSafe(item.path)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }

  const result: CCloudProject[] = []
  for (const item of unique) {
    try {
      await fsp.access(path.join(item.path, '.ccloud.yml'))
    } catch {
      continue // skip projects without .ccloud.yml
    }
    try {
      const config = await readCCloudConfig(item.path, { refresh })
      if (!config) continue
      const sqlCount = mapCCloudConfig(config, item.path, item.name).length
      if (sqlCount > 0) {
        result.push({ ...item, resourceCount: sqlCount })
      }
    } catch (error) {
      // Surface broken `.ccloud.yml` explicitly instead of silently dropping the project.
      result.push({ ...item, resourceCount: 0, error: sanitizeErrorMessage(error) })
    }
  }
  return { projects: result }
}

const CCloudConfigMissing = '当前项目未找到 .ccloud.yml，可点击「初始化 .ccloud.yml」或在项目根目录运行 ccloud-cli config init'

async function ccloudConfigForOpenedProject(
  orca: OrcaWorkerApi,
  store: ConnectionStore,
  raw?: unknown,
  resolvedOverride?: { project: OpenedProject | null; error?: string },
  prefetched?: PrefetchedHostRows
): Promise<CCloudConfigResponse> {
  const refresh = refreshFlagFromInput(raw)
  const context = prefetched?.context !== undefined ? prefetched.context : await focusedContext(orca)
  const local = prefetched?.workspaces !== undefined ? prefetched.workspaces : await localWorkspaceRows(orca)
  const projects = prefetched?.projects !== undefined ? prefetched.projects : await localProjectRows(orca)
  const resolved = resolvedOverride ?? await resolveOpenedProject(orca, raw, { context, workspaces: local, projects })
  if (resolved.error) {
    return { path: '', name: '', resources: [], envs: [], error: resolved.error }
  }
  const project = resolved.project
  if (!project) {
    return { path: '', name: '', resources: [], envs: [], error: '未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。' }
  }
  const fail = (error?: string): CCloudConfigResponse => ({
    path: project.path, name: project.name, resources: [], envs: [], ...(error ? { error } : {})
  })
  let config: CCloudRepoConfig | null
  try {
    config = await readCCloudConfig(project.path, { refresh })
  } catch (error) {
    return fail(sanitizeErrorMessage(error))
  }
  if (!config) return fail(CCloudConfigMissing)
  const branch = focusedBranchFromRows(context, local, raw, project)
  const repoKey = realpathSafe(project.path)
  const [history, configClues] = await Promise.all([
    store.ccloudHistory(repoKey).catch(() => []),
    scanLocalConfigClues(project.path).catch(() => [])
  ])
  const probedMatches = probedMatchesCache.get(repoKey)
  const runtimeDeps = getCachedCCloudObserveDeps(project.path)
  const { environments, appNames, resources, recommended, others } = buildCCloudEnvironmentGroups(
    config,
    project.name,
    project.path,
    {
      history,
      configClues,
      ...(probedMatches ? { probedMatches } : {}),
      ...(runtimeDeps.length ? { runtimeDeps } : {})
    }
  )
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
    otherResources: group?.otherResources ?? [],
    recommended,
    others
  }
}

/** Stable read-only resolution of the current workspace's project, environment and primary database (reuses L0~L3 engine). */
async function ccloudResolveForWorkspace(
  orca: OrcaWorkerApi,
  store: ConnectionStore,
  raw?: unknown
): Promise<CCloudResolveResponse> {
  const empty = (error?: string): CCloudResolveResponse => ({
    path: '', name: '', env: 'unknown', envs: [], environments: [],
    primaryDatabase: null, projectDatabases: [], otherResources: [], ...(error ? { error } : {})
  })
  const context = await focusedContext(orca)
  const [local, projects] = await Promise.all([localWorkspaceRows(orca), localProjectRows(orca)])
  const prefetched: PrefetchedHostRows = { context, workspaces: local, projects }
  const resolved = await resolveOpenedProject(orca, raw, prefetched)
  if (resolved.error) return empty(resolved.error)
  if (!resolved.project) return empty('未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。')

  const configResp = await ccloudConfigForOpenedProject(orca, store, raw, resolved, prefetched)
  if (configResp.error) {
    return { ...empty(configResp.error), path: resolved.project.path, name: resolved.project.name }
  }
  const projectDatabases = configResp.projectDatabases ?? []
  const otherResources = configResp.otherResources ?? []
  // Never auto-select a production database.
  const primaryDatabase: CCloudRankedResource | null =
    projectDatabases.find((entry) => !entry.item.production)
    ?? (configResp.recommended ?? []).find((entry) => !entry.item.production)
    ?? null
  return {
    workspaceId: resolved.project.id,
    path: configResp.path,
    name: configResp.name,
    ...(configResp.branch ? { branch: configResp.branch } : {}),
    env: configResp.env ?? 'unknown',
    ...(configResp.envSource ? { envSource: configResp.envSource } : {}),
    envs: configResp.envs,
    environments: configResp.environments ?? [],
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

async function ensureCCloudColumns(
  meta: ConnectionMeta,
  driver: { listTables(schema: string): Promise<TableInfo[]>; describeTable?(schema: string, table: string): Promise<ColumnInfo[]> },
  schema: string,
  table: string
): Promise<ColumnInfo[] | undefined> {
  if (meta.engine !== 'ccloud' || !driver.describeTable) return undefined
  const key = tableCacheKey(meta.id, schema)
  const cached = tableCache.get(key)
  const existing = cached?.tables.find((item) => item.name === table)
  if (existing && existing.columns.length > 0) return existing.columns
  const columns = await driver.describeTable(schema, table)
  if (columns.length) {
    if (cached) {
      cached.tables = cached.tables.map((item) => item.name === table ? { ...item, columns } : item)
      cached.at = Date.now()
    } else {
      tableCache.set(key, { at: Date.now(), tables: [{ schema, name: table, kind: 'table', columns }] })
    }
  }
  return columns
}

async function detailsFor(
  meta: ConnectionMeta,
  driver: {
    listTables(schema: string): Promise<TableInfo[]>
    tableDetails(schema: string, table: string): Promise<TableDetails>
    describeTable?(schema: string, table: string): Promise<ColumnInfo[]>
  },
  schema: string,
  table: string
): Promise<TableDetails> {
  const key = `${meta.id}:${schema}:${table}`
  const hit = tableDetailsCache.get(key)
  if (hit && Date.now() - hit.at < TABLE_CACHE_TTL) return hit.details
  const details = await driver.tableDetails(schema, table)
  // For CCloud lazy tables, also fetch & cache columns when table metadata is inspected.
  if (meta.engine === 'ccloud' && driver.describeTable) {
    try {
      const columns = await ensureCCloudColumns(meta, driver, schema, table)
      if (columns?.length) details.columns = columns
    } catch { /* best-effort */ }
  }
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
  if (workspaceChangeTimer) {
    clearTimeout(workspaceChangeTimer)
    workspaceChangeTimer = null
  }
  await pool.closeAll()
}

function sqlDialectFor(meta: ConnectionMeta): SqlDialect {
  if (meta.engine === 'ccloud') {
    return (meta.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql' ? 'postgres' : 'ccloud'
  }
  return meta.engine
}

function changed(orca: OrcaWorkerApi, connections: ConnectionMeta[], activeId: string | null): void {
  orca.panels.post('db.changed', { connections, activeId })
}

async function resolveConfig(
  store: ConnectionStore,
  connectionId?: string | null
): Promise<{ meta: ConnectionMeta; config: DriverConfig; password?: string }> {
  const list = await store.list()
  const id = connectionId ?? (await store.activeId())
  const meta = list.find((c) => c.id === id)
  if (!meta) throw new QueryError('No active connection. Select or add a connection first.')
  const password = meta.engine === 'ccloud' ? undefined : await store.passwordFor(meta.id)
  return { meta, config: password ? { ...meta, password } : { ...meta }, ...(password ? { password } : {}) }
}

/** True when only display/organizational fields changed on an existing connection (no target/credential change). */
function isMetadataOnlyUpdate(existing: ConnectionMeta, next: ReturnType<typeof validateConnectionInput> & { ok: true }): boolean {
  const c = next.connection
  if (existing.engine !== c.engine) return false
  if ((existing.host ?? '') !== (c.host ?? '')) return false
  if ((existing.port ?? null) !== (c.port ?? null)) return false
  if ((existing.database ?? '') !== (c.database ?? '')) return false
  if ((existing.username ?? '') !== (c.username ?? '')) return false
  if ((existing.sqlitePath ?? '') !== (c.sqlitePath ?? '')) return false
  if (existing.readOnly !== c.readOnly) return false
  if (JSON.stringify(existing.ccloud ?? null) !== JSON.stringify(c.ccloud ?? null)) return false
  return true
}

export default function activate(orca: OrcaWorkerApi): void {
  const store = new ConnectionStore({ storage: orca.storage, secrets: orca.secrets })
  const migration = migrateScopedConnections(orca)

  let cachedState: { at: number; workspaceId?: string; state: WorkspaceStateResponse } | null = null

  orca.panels.handle('db.connections.list', async () => {
    await migration
    return {
      connections: await store.list(),
      activeId: await store.activeId(),
      rowLimit: await store.rowLimit()
    }
  })

  orca.panels.handle('db.connections.test', async ({ connection, id, password, clearPassword }) => {
    const started = Date.now()
    let secret: string | undefined
    try {
      const validated = validateConnectionInput(connection)
      if (!validated.ok) return { ok: false, durationMs: 0, engine: connection.engine, error: validated.error }
      if (validated.connection.engine !== 'ccloud') {
        secret = password ?? (id && !clearPassword ? await store.passwordFor(id) : undefined)
      }
      const config: DriverConfig = {
        ...validated.connection,
        id: id ?? 'test',
        readOnly: validated.connection.readOnly,
        ...(secret ? { password: secret } : {})
      }
      await withDriver(config, (driver) => driver.ping())
      return { ok: true, durationMs: Date.now() - started, engine: validated.connection.engine }
    } catch (error) {
      return {
        ok: false,
        durationMs: Date.now() - started,
        engine: connection.engine,
        error: sanitizeErrorMessage(error, secret ? [secret] : [])
      }
    }
  })

  orca.panels.handle('db.connections.save', async ({ connection, id, password, clearPassword, workspaceId }): Promise<
    { ok: true; connection: ConnectionMeta; reused?: boolean } | { ok: false; error: string }
  > => {
    await migration
    cachedState = null
    let effectivePassword: string | undefined
    try {
      const validated = validateConnectionInput(connection)
      if (!validated.ok) return { ok: false, error: validated.error }
      const existingList = await store.list()

      // Reuse an existing CCloud connection for the same target, preserving user edits to name/group/color/pinned.
      if (validated.connection.engine === 'ccloud' && !id) {
        const target = validated.connection.ccloud
        const existing = target ? existingList.find((item) => {
          if (item.engine !== 'ccloud' || !item.ccloud) return false
          const current = item.ccloud
          return realpathSafe(current.repoPath) === realpathSafe(target.repoPath)
            && current.clusterId === target.clusterId
            && current.resourceId === target.resourceId
            && current.psdcloudId === target.psdcloudId
            && current.resourceType === target.resourceType
        }) : undefined
        if (existing) {
          const mergedInput = {
            ...existing,
            name: validated.connection.name,
            ...(validated.connection.group ? { group: validated.connection.group } : existing.group ? { group: existing.group } : {}),
            color: validated.connection.color ?? existing.color,
            pinned: validated.connection.pinned === true
          }
          const updated = await store.save({ id: existing.id, connection: mergedInput }, randomUUID)
          await store.setActive(updated.id)
          if (workspaceId) await store.setWorkspaceActiveId(workspaceId, updated.id)
          if (target) {
            await store.recordCCloudHistory(realpathSafe(target.repoPath), {
              clusterId: target.clusterId,
              resourceId: target.resourceId,
              ...(target.psdcloudId ? { psdcloudId: target.psdcloudId } : {}),
              resourceType: target.resourceType,
              name: validated.connection.database ?? updated.name,
              env: target.env ?? 'unknown',
              at: Date.now()
            })
          }
          changed(orca, await store.list(), updated.id)
          return { ok: true, connection: updated, reused: true }
        }
      }

      const existing = id ? existingList.find((item) => item.id === id) : undefined
      if (validated.connection.engine !== 'ccloud') {
        effectivePassword = password ?? (id && !clearPassword ? await store.passwordFor(id) : undefined)
      }

      const skipPing = Boolean(
        existing &&
        !password &&
        !clearPassword &&
        isMetadataOnlyUpdate(existing, validated)
      )
      if (!skipPing) {
        const testConfig: DriverConfig = {
          ...validated.connection,
          id: id ?? 'new',
          ...(effectivePassword ? { password: effectivePassword } : {})
        }
        await withDriver(testConfig, (driver) => driver.ping())
      }

      const meta = await store.save({
        id,
        connection: validated.connection,
        ...(validated.connection.engine !== 'ccloud' && password ? { password } : {}),
        ...(clearPassword ? { clearPassword: true } : {})
      }, randomUUID)
      if (!skipPing) {
        await pool.evict(meta.id)
        dropTableCache(meta.id)
      }
      if (meta.engine === 'ccloud' && meta.ccloud) {
        await store.recordCCloudHistory(realpathSafe(meta.ccloud.repoPath), {
          clusterId: meta.ccloud.clusterId,
          resourceId: meta.ccloud.resourceId,
          ...(meta.ccloud.psdcloudId ? { psdcloudId: meta.ccloud.psdcloudId } : {}),
          resourceType: meta.ccloud.resourceType,
          name: meta.database ?? meta.name,
          env: meta.ccloud.env ?? 'unknown',
          at: Date.now()
        })
      }
      if (workspaceId) await store.setWorkspaceActiveId(workspaceId, meta.id)
      changed(orca, await store.list(), await store.activeId())
      return { ok: true, connection: meta }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, effectivePassword ? [effectivePassword] : []) }
    }
  })

  orca.panels.handle('db.connections.delete', async ({ id }) => {
    await migration
    cachedState = null
    await pool.evict(id)
    dropTableCache(id)
    const result = await store.delete(id)
    // Clean stale per-connection UI preferences (active schema & pinned databases).
    try {
      const rawSchemas = await orca.storage.get(ACTIVE_SCHEMAS_KEY)
      if (rawSchemas && typeof rawSchemas === 'object' && !Array.isArray(rawSchemas) && id in (rawSchemas as Record<string, unknown>)) {
        const nextSchemas = { ...(rawSchemas as Record<string, unknown>) }
        delete nextSchemas[id]
        await orca.storage.set(ACTIVE_SCHEMAS_KEY, nextSchemas as never)
      }
      const rawPinned = await orca.storage.get(PINNED_DATABASES_KEY)
      if (Array.isArray(rawPinned)) {
        const prefix = `${id}:`
        const nextPinned = rawPinned.filter((item): item is string => typeof item === 'string' && !item.startsWith(prefix))
        if (nextPinned.length !== rawPinned.length) {
          await orca.storage.set(PINNED_DATABASES_KEY, nextPinned)
          orca.panels.post('db.pinnedDatabases', { keys: nextPinned })
        }
      }
    } catch { /* best-effort cleanup */ }
    changed(orca, result.connections, result.activeId)
    return result
  })

  orca.panels.handle('db.connections.active', async ({ id, workspaceId }) => {
    await migration
    cachedState = null
    const activeId = await store.setActive(id)
    if (workspaceId) await store.setWorkspaceActiveId(workspaceId, activeId)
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
    let secret: string | undefined
    try {
      const resolved = await resolveConfig(store, connectionId)
      const { config, meta } = resolved
      secret = resolved.password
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
        const isCCloudPg = meta.engine === 'ccloud' && (meta.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql'
        // CCloud MySQL-family resources are pre-bound to one single database; never pass display names as cross-DB schema.
        if (meta.engine === 'ccloud' && !isCCloudPg) {
          const fallbackSchema = meta.database || meta.name || 'default'
          const rawTables = (await tablesFor(meta, driver, fallbackSchema, true)).slice(0, 1000)
          const resolvedSchema = driver.resolvedDatabase?.() || rawTables[0]?.schema || fallbackSchema
          const tables = rawTables.map((t) => (t.schema === resolvedSchema ? t : { ...t, schema: resolvedSchema }))
          if (resolvedSchema !== fallbackSchema) {
            tableCache.set(tableCacheKey(meta.id, resolvedSchema), { at: Date.now(), tables })
          }
          const objects = await objectsFor(meta, driver, resolvedSchema, true)
          return { ok: true, schemas: [resolvedSchema], activeSchema: resolvedSchema, tables, objects }
        }
        // Standard MySQL connections configured with a database show that database.
        if (meta.engine === 'mysql' && meta.database) {
          const activeSchema = requestedSchema ?? meta.database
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
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
    }
  })

  orca.panels.handle('db.query', async (rawInput, context): Promise<QueryResponse> => {
    const { connectionId, sql, schema, limit, allowProduction } = rawInput
    const started = Date.now()
    let meta: ConnectionMeta | null = null
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      meta = resolved.meta
      secret = resolved.password
      const dialect = sqlDialectFor(meta)
      if (typeof sql !== 'string' || !sql.trim()) throw new QueryError('Enter a SQL statement to execute.')
      if (hasMultipleStatements(sql, dialect)) throw new QueryError('Run one SQL statement at a time.')
      assertReadOnlyStatement(sql, Boolean(meta.readOnly), dialect)
      if (meta.production && !meta.readOnly && !isReadOnlyStatement(sql, dialect) && !allowProduction) {
        return {
          ok: false,
          error: '当前连接已标记为生产保护（production），执行写入/DDL 语句需要二次确认。',
          durationMs: Date.now() - started,
          needsProductionConfirm: true
        }
      }
      const rowLimit = limit === undefined ? await store.rowLimit() : Math.max(1, Math.min(1000, Math.floor(limit)))
      const result = await pool.run(resolved.config, async (driver) => {
        if (typeof schema === 'string' && schema) await driver.useSchema(schema)
        return driver.query(sql, { rowLimit, signal: context.signal })
      })
      const normalized = normalizeResult(result, Date.now() - started, { limit: rowLimit })
      await recordHistory(store, meta, sql, { ok: true, durationMs: normalized.durationMs })
      return { ok: true, result: normalized }
    } catch (error) {
      const message = sanitizeErrorMessage(error, secret ? [secret] : [])
      if (meta) await recordHistory(store, meta, sql ?? '', { ok: false, durationMs: Date.now() - started, error: message })
      return { ok: false, error: message, durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.table', async (rawInput, context): Promise<QueryResponse> => {
    const { connectionId, schema, table, limit, offset, sort, filters } = rawInput
    const started = Date.now()
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      const { config, meta } = resolved
      secret = resolved.password
      const dialect = sqlDialectFor(meta)
      const rowLimit = Math.max(1, Math.min(1000, Math.floor(limit ?? 50)))
      const rowOffset = Math.max(0, Math.floor(offset ?? 0))
      const result = await pool.run(config, async (driver) => {
        const tables = await tablesFor(meta, driver, schema)
        let info = tables.find((item) => item.name === table)
        if (config.engine === 'ccloud' && (!info || info.columns.length === 0) && driver.describeTable) {
          try {
            const columns = await ensureCCloudColumns(meta, driver, schema, table)
            if (columns?.length) {
              info = info ? { ...info, columns } : { schema, name: table, kind: 'table', columns }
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
        assertReadOnlyStatement(sql, Boolean(config.readOnly), dialect)
        return {
          raw: await driver.query(sql, { rowLimit, signal: context.signal }),
          types: info?.columns.map((column) => column.type),
          columns: info?.columns
        }
      })
      return {
        ok: true,
        result: normalizeResult(result.raw, Date.now() - started, {
          limit: rowLimit,
          offset: rowOffset,
          ...(result.types ? { columnTypes: result.types } : {}),
          ...(result.columns?.length ? { columnInfos: result.columns } : {})
        })
      }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []), durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.ddl', async (rawInput): Promise<DdlResponse> => {
    const { connectionId, schema, table } = rawInput
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      secret = resolved.password
      return await pool.run(resolved.config, async (driver) => ({ ok: true, ddl: await driver.ddl(schema, table) }))
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
    }
  })

  orca.panels.handle('db.tableMeta', async (rawInput): Promise<TableDetailsResponse> => {
    const { connectionId, schema, table } = rawInput
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      secret = resolved.password
      return await pool.run(resolved.config, async (driver) => ({
        ok: true,
        details: await detailsFor(resolved.meta, driver, schema, table)
      }))
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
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
      return { ok: false as const, error: sanitizeErrorMessage(error) }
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
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, input.connectionId)
      const { config, meta } = resolved
      secret = resolved.password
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
        error: sanitizeErrorMessage(error, secret ? [secret] : []),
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

  // Reads local `.ccloud.yml` files with mtimeMs cache (never spawns ccloud-cli subprocesses).
  orca.panels.handle('db.ccloud.projects', async (input): Promise<{ projects: CCloudProject[] }> => {
    await migration
    return ccloudProjectsForDialog(orca, input)
  })

  orca.panels.handle('db.ccloud.config', async (input): Promise<CCloudConfigResponse> => {
    await migration
    return ccloudConfigForOpenedProject(orca, store, input)
  })

  // Non-blocking on-demand APM runtime dependency enrichment (`ccloud-cli observe dependencies`).
  orca.panels.handle('db.ccloud.observe', async (input, context): Promise<CCloudConfigResponse> => {
    await migration
    const resolved = await resolveOpenedProject(orca, input)
    if (resolved.error) {
      return { path: '', name: '', resources: [], envs: [], error: resolved.error }
    }
    const project = resolved.project
    if (!project) {
      return { path: '', name: '', resources: [], envs: [], error: '未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。' }
    }
    let config: CCloudRepoConfig | null
    try {
      config = await readCCloudConfig(project.path, { refresh: refreshFlagFromInput(input) })
    } catch (error) {
      return { path: project.path, name: project.name, resources: [], envs: [], error: sanitizeErrorMessage(error) }
    }
    if (!config) {
      return { path: project.path, name: project.name, resources: [], envs: [], error: CCloudConfigMissing }
    }
    const observe = await discoverCCloudRuntimeDependencies(project.path, config, {
      env: typeof input?.env === 'string' ? input.env : undefined,
      refresh: refreshFlagFromInput(input),
      signal: context.signal
    })
    const enriched = await ccloudConfigForOpenedProject(orca, store, input, resolved)
    const matchedCount = (enriched.recommended ?? []).filter((entry) => entry.tier === 'runtime').length
    return {
      ...enriched,
      observeMeta: {
        queriedApps: observe.queriedApps,
        matchedCount,
        fromCache: observe.fromCache
      }
    }
  })

  // Stable read-only resolution for agents: reuses L0~L3 smart recognition engine.
  orca.panels.handle('db.ccloud.resolve', async (input): Promise<CCloudResolveResponse> => {
    await migration
    return ccloudResolveForWorkspace(orca, store, input)
  })

  // L3 on-demand read-only probe: verifies top non-pro candidates against characteristic repo table names.
  orca.panels.handle('db.ccloud.probe', async (input, context): Promise<CCloudProbeResponse> => {
    await migration
    const resolved = await resolveOpenedProject(orca, input)
    if (resolved.error) return { ok: false, matches: [], probed: 0, repoTables: [], error: resolved.error }
    if (!resolved.project) {
      return { ok: false, matches: [], probed: 0, repoTables: [], error: '未找到当前打开的本地项目。' }
    }
    const project = resolved.project
    const configResp = await ccloudConfigForOpenedProject(orca, store, input, resolved)
    if (configResp.error) {
      return { ok: false, matches: [], probed: 0, repoTables: [], error: configResp.error }
    }
    const repoTables = await extractRepoTableNames(project.path)
    if (repoTables.length === 0) {
      return {
        ok: true,
        matches: [],
        probed: 0,
        repoTables: [],
        error: '未在当前项目代码中提取到特征表名（@TableName / @Table / CREATE TABLE）。'
      }
    }
    const repoTableSet = new Set(repoTables)
    const requestedEnv = typeof input?.env === 'string' && input.env && input.env !== 'non-pro' && input.env !== 'all' && input.env !== 'auto'
      ? input.env
      : undefined
    const maxCandidates = Math.max(1, Math.min(5, Math.floor(input?.maxCandidates ?? 3)))
    const poolCandidates = [...(configResp.recommended ?? []), ...(configResp.others ?? [])]
      .map((entry) => entry.item)
      .filter((item) => !item.production && (!requestedEnv || item.env === requestedEnv))
      .slice(0, maxCandidates)

    const matches: CCloudProbeMatch[] = []
    const repoKey = realpathSafe(project.path)
    const matchMap = probedMatchesCache.get(repoKey) ?? new Map<string, string[]>()

    for (const item of poolCandidates) {
      if (context.signal.aborted) break
      const isPg = item.resourceType.toLowerCase() === 'postgresql'
      try {
        const sql = isPg
          ? `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
          : 'SHOW TABLES'
        const res = await ccloudQuery({
          repoPath: project.path,
          clusterId: item.clusterId,
          resourceId: item.resourceId,
          ...(item.psdcloudId ? { psdcloudId: item.psdcloudId } : {}),
          sql,
          dialect: isPg ? 'postgres' : 'ccloud',
          signal: context.signal
        })
        const dbTables = res.rows.map((row) => String(row[0] ?? '').trim().toLowerCase()).filter(Boolean)
        const matchedTables = dbTables.filter((t) => repoTableSet.has(t))
        if (matchedTables.length > 0) {
          const uid = `${item.clusterId}:${item.resourceId}:${item.psdcloudId ?? ''}`
          matchMap.set(uid, matchedTables)
          matches.push({
            clusterId: item.clusterId,
            resourceId: item.resourceId,
            ...(item.psdcloudId ? { psdcloudId: item.psdcloudId } : {}),
            resourceType: item.resourceType,
            name: item.name,
            env: item.env,
            matchedTables,
            tableCount: dbTables.length
          })
        }
      } catch {
        // Individual candidate unreachable during probe: continue to next candidate.
      }
    }

    matches.sort((a, b) => b.matchedTables.length - a.matchedTables.length || a.name.localeCompare(b.name))
    if (matchMap.size > 0) probedMatchesCache.set(repoKey, matchMap)
    if (matches[0]) {
      const top = matches[0]
      await store.recordCCloudHistory(repoKey, {
        clusterId: top.clusterId,
        resourceId: top.resourceId,
        ...(top.psdcloudId ? { psdcloudId: top.psdcloudId } : {}),
        resourceType: top.resourceType,
        name: top.name,
        env: top.env,
        at: Date.now()
      })
      cachedState = null
    }
    return { ok: true, matches, probed: poolCandidates.length, repoTables }
  })

  // Lightweight workspace state: fetches host lists ONCE, parses local YAML from cache, never spawns CLI or writes disk.
  const computeWorkspaceState = async (workspaceId?: string, override?: FocusedContext): Promise<WorkspaceStateResponse> => {
    await migration
    const [context, workspaces, projects, connections, activeId] = await Promise.all([
      override ? Promise.resolve(override) : focusedContext(orca),
      localWorkspaceRows(orca),
      localProjectRows(orca),
      store.list(),
      store.activeId()
    ])
    const id = workspaceId ?? context?.workspaceId
    const scope = id ? { workspaceId: id } : undefined
    const prefetched: PrefetchedHostRows = { context, workspaces, projects }
    const [resolved, projectList, workspaceActiveConnectionId] = await Promise.all([
      resolveOpenedProject(orca, scope, prefetched),
      ccloudProjectsForDialog(orca, scope, prefetched),
      id ? store.workspaceActiveId(id) : Promise.resolve(null)
    ])
    const ccloudConfig = await ccloudConfigForOpenedProject(orca, store, scope, resolved, prefetched)
    return {
      workspaceId: id,
      branch: context?.branch,
      displayName: context?.displayName,
      workspaceActiveConnectionId,
      ccloudConfig,
      ccloudProjects: projectList.projects,
      connections,
      activeId
    }
  }

  const stateForWorkspace = async (workspaceId?: string): Promise<WorkspaceStateResponse> => {
    if (cachedState && cachedState.workspaceId === workspaceId && Date.now() - cachedState.at < 3000) {
      return cachedState.state
    }
    const state = await computeWorkspaceState(workspaceId)
    cachedState = { at: Date.now(), workspaceId, state }
    return state
  }

  orca.panels.handle('db.workspace.state', async (input): Promise<WorkspaceStateResponse> => {
    return stateForWorkspace(workspaceIdFromInput(input))
  })

  // Deduplicated & debounced workspace event listener: terminal open/close/rename in the SAME workspace
  // is ignored completely, eliminating request storms and rate-limit exhaustion.
  let seenInitialContext = false
  let lastWorkspaceKey = ''
  orca.events.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId ?? ''
    const branch = context?.branch ?? ''
    const key = `${id}|${branch}`
    if (!seenInitialContext) {
      seenInitialContext = true
      lastWorkspaceKey = key
      cachedState = null
      return
    }
    if (!id || key === lastWorkspaceKey) return
    lastWorkspaceKey = key
    cachedState = null
    if (workspaceChangeTimer) clearTimeout(workspaceChangeTimer)
    const payload = {
      workspaceId: id,
      ...(context?.branch ? { branch: context.branch } : {}),
      ...(context?.displayName ? { displayName: context.displayName } : {})
    }
    workspaceChangeTimer = setTimeout(() => {
      workspaceChangeTimer = null
      orca.panels.post('db.workspaceChanged', payload)
    }, 80)
    if (typeof workspaceChangeTimer.unref === 'function') workspaceChangeTimer.unref()
  })
  orca.events.on('workspace.created', () => { cachedState = null })
  orca.events.on('workspace.removed', () => { cachedState = null })

  // Explicit write-to-disk user action only; runs `ccloud-cli config init` inside a validated local project.
  orca.panels.handle('db.ccloud.init', async (input): Promise<CCloudConfigResponse> => {
    await migration
    cachedState = null
    const resolved = await resolveOpenedProject(orca, input)
    if (resolved.error) {
      return { path: '', name: '', resources: [], envs: [], error: resolved.error }
    }
    const project = resolved.project
    if (!project) {
      return { path: '', name: '', resources: [], envs: [], error: '未找到当前打开的本地项目，请先在 Orca 打开一个项目或文件夹。' }
    }
    try {
      await runCCloudCli(['config', 'init'], project.path)
      clearCCloudConfigCache(project.path)
      clearCCloudObserveCache(project.path)
    } catch (error) {
      return { path: project.path, name: project.name, resources: [], envs: [], error: sanitizeErrorMessage(error) }
    }
    return ccloudConfigForOpenedProject(orca, store, { ...input, refresh: true }, resolved)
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
export { DriverPool, registerDriver, withDriver } from './drivers'
export { SqliteDriver } from './drivers/sqlite'
