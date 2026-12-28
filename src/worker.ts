// DB Studio worker: all database access happens here; the panel only sends protocol requests.
import { createHash, randomUUID } from 'node:crypto'
import { promises as fsp, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { ConnectionStore } from './connections-store'
import { DEFAULT_PORT, ccloudEnvColor, validateCCloudHandoff, validateConnectionInput } from './connections'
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
  normalizeCCloudEnv,
  readCCloudConfig,
  resolveCCloudResourceMetadataFromConfig,
  runCCloudCli,
  scanLocalConfigClues,
  selectDefaultCCloudEnv
} from './ccloud'
import {
  runCCloudListDbChangePipelines,
  runCCloudSqlAudit,
  runCCloudSubmitDbChange
} from './ccloud-db-change'
import { DriverPool, withDriver } from './drivers'
import type { DriverConfig } from './drivers'
import type {
  CachedSchemaSnapshot,
  CachedTabSnapshot,
  CCloudConfigResponse,
  CCloudHandoffResponse,
  CCloudListDbChangePipelinesResult,
  CCloudProbeMatch,
  CCloudProbeResponse,
  CCloudProject,
  CCloudRankedResource,
  CCloudRepoConfig,
  CCloudResolveResponse,
  CCloudSqlAuditResult,
  CCloudSubmitDbChangeResult,
  ColumnInfo,
  ConnectionInput,
  ConnectionMeta,
  DdlResponse,
  EditResponse,
  FilterSpec,
  QueryHistoryEntry,
  QueryResponse,
  QueryResult,
  SchemaObjects,
  SchemaResponse,
  SessionHydrateResponse,
  SessionSaveInput,
  SortSpec,
  TableDetails,
  TableDetailsResponse,
  TableInfo,
  WorkbenchFileDocument,
  WorkbenchIntent,
  WorkbenchOpenIntent,
  WorkspaceStateResponse,
  WorkspaceUiSnapshot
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
const WORKBENCH_BY_KEY = 'db-studio.workbench.byKey'
const WORKBENCH_FILES_KEY = 'db-studio.workbenchFiles.byKey'
const MAX_PERSISTED_WORKBENCHES = 64
const MIGRATED_KEYS = [
  'db-studio.connections',
  'db-studio.active',
  'db-studio.history',
  'db-studio.rowLimit',
  PINNED_DATABASES_KEY,
  ACTIVE_SCHEMAS_KEY
] as const
const GLOBAL_MIGRATION_FLAG = 'db-studio.globalMigrated'

/** Single-DB engines / pre-bound connections map 1:1 to a single database workbench. */
export function isSingleDbConnection(meta: ConnectionMeta): boolean {
  if (meta.engine === 'sqlite') return true
  if (meta.engine === 'ccloud') {
    return (meta.ccloud?.resourceType ?? '').toLowerCase() !== 'postgresql'
  }
  if (meta.engine === 'mysql' && Boolean(meta.database?.trim())) return true
  return false
}

/** Deterministic unique workbench identity key: `db:<connId>` for single-DB or `db:<connId>::<schema>` for multi-DB. */
export function workbenchKeyFor(connectionId: string, schema?: string | null, singleDb = false): string {
  const cleanConn = connectionId.trim()
  const cleanSchema = (schema ?? '').trim()
  if (singleDb || !cleanSchema) return `db:${cleanConn}`
  return `db:${cleanConn}::${cleanSchema}`
}

const RESERVED_WIN_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/** Produces a clean, human-readable, filesystem-safe filename stem (cross-platform, no traversal). */
export function sanitizeWorkbenchStem(raw: string): string {
  let stem = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 64)
    .trim()
  if (!stem || stem === '.' || stem === '..' || RESERVED_WIN_NAMES.test(stem)) {
    stem = 'database'
  }
  return stem
}

function shortWorkbenchHash(workbenchKey: string): string {
  return createHash('sha256').update(workbenchKey).digest('hex').slice(0, 6)
}

function isSafeWorkbenchFileName(name: unknown): name is string {
  return typeof name === 'string'
    && name.endsWith('.dbstudio')
    && name !== 'workbench.dbstudio'
    && path.basename(name) === name
    && !name.includes('..')
}

/**
 * Generates a clean, human-readable `.dbstudio` filename for a database workbench,
 * disambiguating cleanly by env / connection label / short hash when multiple DBs share a name.
 */
export function workbenchFileNameFor(
  meta: ConnectionMeta,
  schema: string | undefined,
  allConnections: ConnectionMeta[],
  existingMap: Record<string, string> = {}
): { workbenchKey: string; fileName: string; label: string; schema: string } {
  const singleDb = isSingleDbConnection(meta)
  const effectiveSchema = (
    schema?.trim()
    || meta.database?.trim()
    || (meta.engine === 'sqlite' ? 'main' : meta.engine === 'postgres' ? 'public' : '')
  )
  const workbenchKey = workbenchKeyFor(meta.id, effectiveSchema, singleDb)
  const connName = meta.name.trim() || meta.database?.trim() || meta.engine
  const genericSchema = /^(?:public|main)$/i.test(effectiveSchema)
  const label = singleDb
    ? connName
    : (effectiveSchema ? (genericSchema ? `${connName} (${effectiveSchema})` : `${effectiveSchema} · ${connName}`) : connName)

  const existing = existingMap[workbenchKey]
  if (isSafeWorkbenchFileName(existing)) {
    return { workbenchKey, fileName: existing, label, schema: effectiveSchema }
  }

  const claimedLower = new Set<string>()
  for (const [k, v] of Object.entries(existingMap)) {
    if (k !== workbenchKey && typeof v === 'string') claimedLower.add(v.toLowerCase())
  }
  const taken = (stem: string) => claimedLower.has(`${stem}.dbstudio`.toLowerCase())

  const baseRaw = singleDb
    ? connName
    : (effectiveSchema && !genericSchema ? effectiveSchema : `${connName} (${effectiveSchema || 'db'})`)
  const baseStem = sanitizeWorkbenchStem(baseRaw)

  // Detect name collisions among connections so identically named DBs disambiguate cleanly.
  const otherSingleCollisions = singleDb
    ? allConnections.filter((other) =>
        other.id !== meta.id
        && isSingleDbConnection(other)
        && sanitizeWorkbenchStem(other.name.trim() || other.database?.trim() || other.engine).toLowerCase() === baseStem.toLowerCase()
      )
    : []
  const multiNeedsConnDisambig = !singleDb && !genericSchema && (
    allConnections.filter((other) => other.id !== meta.id && !isSingleDbConnection(other)).length > 0
    || taken(baseStem)
  )

  let chosenStem = baseStem
  if (otherSingleCollisions.length > 0 || taken(baseStem)) {
    const disambigHint = meta.ccloud?.env
      ? `[${meta.ccloud.env}]`
      : meta.group?.trim()
        ? `(${meta.group.trim()})`
        : meta.host?.trim()
          ? `(${meta.host.trim()})`
          : ''
    const hintedStem = disambigHint ? sanitizeWorkbenchStem(`${baseRaw} ${disambigHint}`) : ''
    const hintAlsoCollides = hintedStem
      ? taken(hintedStem) || otherSingleCollisions.some((other) => {
          const otherHint = other.ccloud?.env
            ? `[${other.ccloud.env}]`
            : other.group?.trim()
              ? `(${other.group.trim()})`
              : other.host?.trim()
                ? `(${other.host.trim()})`
                : ''
          const otherBase = other.name.trim() || other.database?.trim() || other.engine
          return otherHint && sanitizeWorkbenchStem(`${otherBase} ${otherHint}`).toLowerCase() === hintedStem.toLowerCase()
        })
      : true
    if (hintedStem && !hintAlsoCollides) {
      chosenStem = hintedStem
    } else {
      const hash = shortWorkbenchHash(workbenchKey)
      chosenStem = sanitizeWorkbenchStem(`${(hintedStem || baseStem).slice(0, 56)}-${hash}`)
    }
  } else if (multiNeedsConnDisambig) {
    const withConn = sanitizeWorkbenchStem(`${effectiveSchema} (${connName})`)
    chosenStem = taken(withConn)
      ? sanitizeWorkbenchStem(`${withConn.slice(0, 56)}-${shortWorkbenchHash(workbenchKey)}`)
      : withConn
  }

  if (taken(chosenStem)) {
    chosenStem = sanitizeWorkbenchStem(`${chosenStem.slice(0, 56)}-${shortWorkbenchHash(workbenchKey)}`)
  }
  return { workbenchKey, fileName: `${chosenStem}.dbstudio`, label, schema: effectiveSchema }
}

async function readStorageRecord(storage: OrcaWorkerApi['storage'], key: string): Promise<Record<string, unknown>> {
  try {
    const raw = await storage.get(key)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {}
  } catch {
    return {}
  }
}

async function readWorkbenchFilesMap(storage: OrcaWorkerApi['storage']): Promise<Record<string, string>> {
  const raw = await readStorageRecord(storage, WORKBENCH_FILES_KEY)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

async function readPersistedWorkbench(
  storage: OrcaWorkerApi['storage'],
  workbenchKey: string,
  workspaceId: string
): Promise<unknown | null> {
  if (workbenchKey && !workbenchKey.startsWith('legacy:')) {
    const map = await readStorageRecord(storage, WORKBENCH_BY_KEY)
    if (workbenchKey in map) return map[workbenchKey] ?? null
    return null
  }
  const byKey = await readStorageRecord(storage, WORKBENCH_BY_KEY)
  if (workbenchKey && workbenchKey in byKey) return byKey[workbenchKey] ?? null
  return (await scopedStorage(storage, workspaceId).get(WORKBENCH_KEY)) ?? null
}

async function writePersistedWorkbench(
  storage: OrcaWorkerApi['storage'],
  workbenchKey: string | undefined,
  workspaceId: string,
  file: unknown
): Promise<void> {
  if (workbenchKey && !workbenchKey.startsWith('legacy:')) {
    const map = await readStorageRecord(storage, WORKBENCH_BY_KEY)
    delete map[workbenchKey]
    map[workbenchKey] = file
    const keys = Object.keys(map)
    if (keys.length > MAX_PERSISTED_WORKBENCHES) {
      for (const stale of keys.slice(0, keys.length - MAX_PERSISTED_WORKBENCHES)) {
        delete map[stale]
      }
    }
    await storage.set(WORKBENCH_BY_KEY, map as never)
    return
  }
  await scopedStorage(storage, workspaceId).set(WORKBENCH_KEY, file)
}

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

async function ensureDbStudioDirGitIgnored(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true })
  const ignoreFile = path.join(dir, '.gitignore')
  try {
    await fsp.access(ignoreFile)
  } catch {
    await fsp.writeFile(ignoreFile, '*\n', 'utf8')
  }
}

async function resolveWorkbenchFile(
  orca: OrcaWorkerApi,
  store: ConnectionStore,
  options: { preferredWorkspaceId?: string; connectionId?: string | null; schema?: string } = {}
): Promise<{ workspaceId: string; path: string; relativePath: string; workbenchKey: string; label?: string }> {
  const listing = await orca.host.call('workspace.list', undefined)
  const local = listing.workspaces.filter((item) => item.hostId === null || item.hostId === 'local')
  let contextId = options.preferredWorkspaceId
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
  const dir = path.join(workspace.path, '.orca', 'db-studio')
  await ensureDbStudioDirGitIgnored(dir)

  const connections = await store.list()
  const targetConnId = options.connectionId ?? (await store.activeId())
  const meta = targetConnId ? connections.find((c) => c.id === targetConnId) : undefined

  if (!meta) {
    const relativePath = path.join('.orca', 'db-studio', 'workbench.dbstudio')
    const file = path.join(dir, 'workbench.dbstudio')
    const workbenchKey = `legacy:${workspace.id}`
    try {
      await fsp.access(file)
    } catch {
      await fsp.writeFile(file, JSON.stringify({ version: 1, tabs: [], activeTabId: null }, null, 2), 'utf8')
    }
    return { workspaceId: workspace.id, path: file, relativePath, workbenchKey }
  }

  let savedSchema: string | undefined
  try {
    const rawSchemas = await orca.storage.get(ACTIVE_SCHEMAS_KEY)
    if (rawSchemas && typeof rawSchemas === 'object' && !Array.isArray(rawSchemas)) {
      const candidate = (rawSchemas as Record<string, unknown>)[meta.id]
      if (typeof candidate === 'string' && candidate.trim()) savedSchema = candidate.trim()
    }
  } catch { /* best-effort */ }

  const resolvedSchemaHint = options.schema?.trim()
    || schemasListCache.get(meta.id)?.activeSchema
    || savedSchema
    || meta.database?.trim()
    || undefined

  const existingMap = await readWorkbenchFilesMap(orca.storage)
  const assigned = workbenchFileNameFor(meta, resolvedSchemaHint, connections, existingMap)
  if (existingMap[assigned.workbenchKey] !== assigned.fileName) {
    existingMap[assigned.workbenchKey] = assigned.fileName
    await orca.storage.set(WORKBENCH_FILES_KEY, existingMap as never)
  }

  const relativePath = path.join('.orca', 'db-studio', assigned.fileName)
  const file = path.join(dir, assigned.fileName)
  let needsWrite = false
  try {
    const rawText = await fsp.readFile(file, 'utf8')
    const parsed = JSON.parse(rawText) as { workbenchKey?: string }
    if (!parsed || parsed.workbenchKey !== assigned.workbenchKey) needsWrite = true
  } catch {
    needsWrite = true
  }
  if (needsWrite) {
    const descriptor: WorkbenchFileDocument = {
      version: 2,
      workbenchKey: assigned.workbenchKey,
      connectionId: meta.id,
      ...(assigned.schema ? { schema: assigned.schema } : {}),
      label: assigned.label,
      engine: meta.engine,
      tabs: [],
      activeTabId: null,
      rowLimit: await store.rowLimit()
    }
    await fsp.writeFile(file, JSON.stringify(descriptor, null, 2), 'utf8')
  }
  return {
    workspaceId: workspace.id,
    path: file,
    relativePath,
    workbenchKey: assigned.workbenchKey,
    label: assigned.label
  }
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
const columnCache = new Map<string, { at: number; columns: ColumnInfo[]; hasFullMeta: boolean }>()
const tableDetailsCache = new Map<string, { at: number; details: TableDetails }>()
const schemaObjectsCache = new Map<string, { at: number; objects: SchemaObjects }>()
const ddlCache = new Map<string, { at: number; ddl: string }>()
const schemasListCache = new Map<string, { at: number; schemas: string[]; activeSchema?: string }>()
const inFlightSchemaRequests = new Map<string, Promise<SchemaResponse | { ok: false; error: string }>>()
const tableResultCache = new Map<string, {
  at: number
  connectionId: string
  schema: string
  table: string
  offset: number
  limit: number
  result: QueryResult
  columns?: ColumnInfo[]
}>()
const queryResultCache = new Map<string, {
  at: number
  connectionId: string
  sql: string
  schema: string
  result: QueryResult
}>()
const navigatorUiSnapshots = new Map<string, WorkspaceUiSnapshot>()
const workbenchUiSnapshots = new Map<string, WorkspaceUiSnapshot>()
const workspaceStateCache = new Map<string, { at: number; state: WorkspaceStateResponse }>()
const METADATA_CACHE_TTL = 5 * 60 * 1000
const RESULT_CACHE_TTL = 10 * 60 * 1000
const WORKSPACE_STATE_CACHE_TTL = 5 * 60 * 1000
const MAX_UI_SNAPSHOTS = 48
const MAX_TABLE_RESULTS = 120
const MAX_QUERY_RESULTS = 80

function canonicalFilterKey(filters?: FilterSpec[] | Record<string, string>): string {
  if (!filters) return ''
  if (Array.isArray(filters)) {
    return JSON.stringify(
      [...filters]
        .map((f) => ({ column: f.column, op: f.op, value: f.value ?? '' }))
        .sort((a, b) => a.column.localeCompare(b.column) || a.op.localeCompare(b.op))
    )
  }
  const entries = Object.entries(filters)
    .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
    .sort(([a], [b]) => a.localeCompare(b))
  return entries.length ? JSON.stringify(entries) : ''
}

function canonicalSortKey(sort?: SortSpec[]): string {
  if (!sort?.length) return ''
  return JSON.stringify(sort.map((s) => ({ column: s.column, dir: s.dir })))
}

function tableResultCacheKey(
  connectionId: string,
  schema: string,
  table: string,
  offset: number,
  limit: number,
  sort?: SortSpec[],
  filters?: FilterSpec[] | Record<string, string>
): string {
  return JSON.stringify([connectionId, schema, table, offset, limit, canonicalSortKey(sort), canonicalFilterKey(filters)])
}

function cacheTableResult(entry: {
  connectionId: string
  schema: string
  table: string
  offset: number
  limit: number
  sort?: SortSpec[]
  filters?: FilterSpec[]
  result: QueryResult
  columns?: ColumnInfo[]
}): void {
  const key = tableResultCacheKey(entry.connectionId, entry.schema, entry.table, entry.offset, entry.limit, entry.sort, entry.filters)
  tableResultCache.delete(key)
  tableResultCache.set(key, {
    at: Date.now(),
    connectionId: entry.connectionId,
    schema: entry.schema,
    table: entry.table,
    offset: entry.offset,
    limit: entry.limit,
    result: entry.result,
    ...(entry.columns?.length ? { columns: entry.columns } : {})
  })
  // Also index under empty-filter/raw-record match when filters are empty so UI Record<string,string> lookups always hit!
  if (!entry.filters?.length) {
    const simpleKey = tableResultCacheKey(entry.connectionId, entry.schema, entry.table, entry.offset, entry.limit, entry.sort, {})
    if (simpleKey !== key) {
      tableResultCache.delete(simpleKey)
      tableResultCache.set(simpleKey, tableResultCache.get(key)!)
    }
  }
  while (tableResultCache.size > MAX_TABLE_RESULTS) {
    const oldest = tableResultCache.keys().next().value
    if (!oldest) break
    tableResultCache.delete(oldest)
  }
}

function findCachedTableResult(
  connectionId: string,
  schema: string,
  table: string,
  offset: number,
  limit: number,
  sort?: SortSpec[],
  filters?: Record<string, string>
): { result: QueryResult; columns?: ColumnInfo[] } | null {
  const hasFilters = Boolean(filters && Object.values(filters).some((v) => typeof v === 'string' && v.trim().length > 0))
  const exactKey = tableResultCacheKey(connectionId, schema, table, offset, limit, sort, hasFilters ? filters : undefined)
  const exact = tableResultCache.get(exactKey)
  if (exact && isFresh(exact.at, RESULT_CACHE_TTL)) {
    return { result: exact.result, ...(exact.columns ? { columns: exact.columns } : {}) }
  }
  // Fallback: match the latest cached result for this exact (connectionId, schema, table, offset, limit) when filters are empty.
  if (!hasFilters && !sort?.length) {
    let best: { at: number; result: QueryResult; columns?: ColumnInfo[] } | null = null
    for (const entry of tableResultCache.values()) {
      if (
        isFresh(entry.at, RESULT_CACHE_TTL)
        && entry.connectionId === connectionId
        && entry.schema === schema
        && entry.table === table
        && entry.offset === offset
        && entry.limit === limit
      ) {
        if (!best || entry.at > best.at) best = entry
      }
    }
    if (best) return { result: best.result, ...(best.columns ? { columns: best.columns } : {}) }
  }
  return null
}

function dropTableResultCache(connectionId: string, schema?: string, table?: string): void {
  for (const [key, entry] of [...tableResultCache.entries()]) {
    if (entry.connectionId !== connectionId) continue
    if (schema && entry.schema !== schema) continue
    if (table && entry.table !== table) continue
    tableResultCache.delete(key)
  }
  if (!table) {
    for (const [key, entry] of [...queryResultCache.entries()]) {
      if (entry.connectionId === connectionId) queryResultCache.delete(key)
    }
  }
}

function workbenchKeyFromInput(raw?: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = (raw as { workbenchKey?: unknown }).workbenchKey
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function resolveSnapshotKey(workbenchKey: string | undefined, workspaceId: string): string {
  return workbenchKey || `legacy:${workspaceId}`
}

function setBoundedSnapshot(map: Map<string, WorkspaceUiSnapshot>, key: string, snap: WorkspaceUiSnapshot): void {
  map.delete(key)
  map.set(key, snap)
  while (map.size > MAX_UI_SNAPSHOTS) {
    const oldest = map.keys().next().value
    if (!oldest) break
    map.delete(oldest)
  }
}

/** Eagerly stores a completed db.table result right inside the worker's workbench snapshot (0 reliance on pagehide!). */
function upsertWorkbenchTableResult(
  workbenchKey: string | undefined,
  tabId: string | undefined,
  payload: {
    connectionId: string
    schema: string
    table: string
    offset: number
    limit: number
    sort?: SortSpec[]
    result: QueryResult
    columns?: ColumnInfo[]
  }
): void {
  if (!workbenchKey) return
  const existing = workbenchUiSnapshots.get(workbenchKey)
  const tabs = existing?.tabs ? [...existing.tabs] : []
  const idx = tabId
    ? tabs.findIndex((t) => t.id === tabId)
    : tabs.findIndex((t) => t.kind === 'table' && t.connectionId === payload.connectionId && t.schema === payload.schema && t.table === payload.table)
  if (idx >= 0) {
    const current = tabs[idx]
    tabs[idx] = {
      ...current,
      result: payload.result,
      error: null,
      offset: payload.offset,
      pageSize: payload.limit,
      ...(payload.sort ? { sort: payload.sort } : {}),
      ...(payload.columns?.length ? { columns: payload.columns } : {})
    }
  } else {
    const newId = tabId || `t-${payload.table}`
    tabs.push({
      id: newId,
      kind: 'table',
      title: payload.table,
      connectionId: payload.connectionId,
      schema: payload.schema,
      table: payload.table,
      columns: payload.columns ?? [],
      offset: payload.offset,
      offsetStack: [],
      pageSize: payload.limit,
      result: payload.result,
      error: null,
      sort: payload.sort ?? [],
      filters: {}
    })
  }
  const activeTabId = existing?.activeTabId ?? tabId ?? tabs[tabs.length - 1]?.id ?? null
  setBoundedSnapshot(workbenchUiSnapshots, workbenchKey, {
    version: 1,
    workspaceId: existing?.workspaceId ?? 'default',
    workbenchKey,
    ...(existing ?? {}),
    activeId: existing?.activeId ?? payload.connectionId,
    tabs,
    activeTabId,
    updatedAt: Date.now()
  })
}

/** Eagerly stores a completed db.query result right inside the worker's workbench snapshot. */
function upsertWorkbenchQueryResult(
  workbenchKey: string | undefined,
  tabId: string | undefined,
  payload: {
    connectionId: string
    sql: string
    schema: string
    result: QueryResult
  }
): void {
  if (!workbenchKey) return
  const cacheKey = tabId ? `${workbenchKey}::${tabId}` : `${workbenchKey}::${payload.connectionId}::${payload.schema}::${payload.sql}`
  queryResultCache.delete(cacheKey)
  queryResultCache.set(cacheKey, { at: Date.now(), ...payload })
  while (queryResultCache.size > MAX_QUERY_RESULTS) {
    const oldest = queryResultCache.keys().next().value
    if (!oldest) break
    queryResultCache.delete(oldest)
  }
  const existing = workbenchUiSnapshots.get(workbenchKey)
  const tabs = existing?.tabs ? [...existing.tabs] : []
  const idx = tabId
    ? tabs.findIndex((t) => t.id === tabId)
    : tabs.findIndex((t) => t.kind === 'query' && t.connectionId === payload.connectionId && t.sql === payload.sql)
  if (idx >= 0) {
    const current = tabs[idx]
    tabs[idx] = {
      ...current,
      sql: payload.sql,
      ...(payload.schema ? { schema: payload.schema } : {}),
      rawResult: payload.result,
      result: payload.result,
      error: null
    }
    setBoundedSnapshot(workbenchUiSnapshots, workbenchKey, {
      ...existing!,
      tabs,
      updatedAt: Date.now()
    })
  }
}

function pickRicherColumns(primary?: ColumnInfo[], fallback?: ColumnInfo[]): ColumnInfo[] | undefined {
  if (!primary?.length) return fallback?.length ? fallback : primary
  if (!fallback?.length) return primary
  const primaryComments = primary.filter((c) => Boolean(c.comment)).length
  const fallbackComments = fallback.filter((c) => Boolean(c.comment)).length
  if (fallbackComments > primaryComments) return fallback
  return primary
}

/** Merges incoming UI tabs without clobbering already-cached results with null from stale in-flight saves. */
function mergeCachedTabs(
  existingTabs: CachedTabSnapshot[] | undefined,
  incomingTabs: CachedTabSnapshot[] | undefined,
  workbenchKey?: string
): CachedTabSnapshot[] | undefined {
  if (!incomingTabs) return existingTabs
  const existingById = new Map((existingTabs ?? []).map((tab) => [tab.id, tab]))
  return incomingTabs.map((tab) => {
    const prev = existingById.get(tab.id)
    if (tab.kind === 'table') {
      const mergedCols = pickRicherColumns(tab.columns, prev?.columns)
      if (tab.result || tab.error) {
        return mergedCols && mergedCols !== tab.columns ? { ...tab, columns: mergedCols } : tab
      }
      if (
        prev?.kind === 'table'
        && prev.result
        && prev.connectionId === tab.connectionId
        && prev.schema === tab.schema
        && prev.table === tab.table
        && (prev.offset ?? 0) === (tab.offset ?? 0)
        && (prev.pageSize ?? 100) === (tab.pageSize ?? 100)
        && canonicalSortKey(prev.sort) === canonicalSortKey(tab.sort)
        && canonicalFilterKey(prev.filters) === canonicalFilterKey(tab.filters)
      ) {
        return { ...tab, result: prev.result, columns: mergedCols }
      }
      if (tab.connectionId && tab.schema && tab.table) {
        const hit = findCachedTableResult(
          tab.connectionId,
          tab.schema,
          tab.table,
          tab.offset ?? 0,
          tab.pageSize ?? 100,
          tab.sort,
          tab.filters
        )
        if (hit) {
          const cols = pickRicherColumns(mergedCols, hit.columns)
          return {
            ...tab,
            result: hit.result,
            ...(cols?.length ? { columns: cols } : {})
          }
        }
      }
      return mergedCols && mergedCols !== tab.columns ? { ...tab, columns: mergedCols } : tab
    }
    // Query tab: preserve cached result if SQL matches and incoming has no result/error.
    if (!tab.result && !tab.error) {
      if (prev?.kind === 'query' && prev.result && prev.sql === tab.sql && prev.connectionId === tab.connectionId) {
        return { ...tab, result: prev.result, rawResult: prev.rawResult ?? prev.result }
      }
      if (workbenchKey) {
        const qHit = queryResultCache.get(`${workbenchKey}::${tab.id}`)
        if (qHit && isFresh(qHit.at, RESULT_CACHE_TTL) && qHit.sql === tab.sql && qHit.connectionId === tab.connectionId) {
          return { ...tab, result: qHit.result, rawResult: qHit.result }
        }
      }
    }
    return tab
  })
}

function hydrateTabsFromResultCache(tabs: CachedTabSnapshot[], workbenchKey?: string): CachedTabSnapshot[] {
  return tabs.map((tab) => {
    if (tab.kind === 'table' && !tab.result && !tab.error && tab.connectionId && tab.schema && tab.table) {
      const hit = findCachedTableResult(
        tab.connectionId,
        tab.schema,
        tab.table,
        tab.offset ?? 0,
        tab.pageSize ?? 100,
        tab.sort,
        tab.filters
      )
      if (hit) {
        return {
          ...tab,
          result: hit.result,
          ...(hit.columns?.length && !tab.columns?.length ? { columns: hit.columns } : {})
        }
      }
    } else if (tab.kind === 'query' && !tab.result && !tab.error && workbenchKey) {
      const qHit = queryResultCache.get(`${workbenchKey}::${tab.id}`)
      if (qHit && isFresh(qHit.at, RESULT_CACHE_TTL) && qHit.sql === tab.sql && qHit.connectionId === tab.connectionId) {
        return { ...tab, result: qHit.result, rawResult: qHit.result }
      }
    }
    return tab
  })
}

function emptyObjects(): SchemaObjects {
  return { procedures: [], functions: [], triggers: [], events: [] }
}

function tableCacheKey(connectionId: string, schema: string): string {
  return `${connectionId}:${schema}`
}

function tableItemCacheKey(connectionId: string, schema: string, table: string): string {
  return `${connectionId}:${schema}:${table}`
}

function dropTableCache(connectionId: string): void {
  const prefix = `${connectionId}:`
  schemasListCache.delete(connectionId)
  for (const key of [...inFlightSchemaRequests.keys()]) {
    if (key.startsWith(prefix)) inFlightSchemaRequests.delete(key)
  }
  dropTableResultCache(connectionId)
  for (const key of [...tableCache.keys()]) {
    if (key.startsWith(prefix)) tableCache.delete(key)
  }
  for (const key of [...columnCache.keys()]) {
    if (key.startsWith(prefix)) columnCache.delete(key)
  }
  for (const key of [...tableDetailsCache.keys()]) {
    if (key.startsWith(prefix)) tableDetailsCache.delete(key)
  }
  for (const key of [...schemaObjectsCache.keys()]) {
    if (key.startsWith(prefix)) schemaObjectsCache.delete(key)
  }
  for (const key of [...ddlCache.keys()]) {
    if (key.startsWith(prefix)) ddlCache.delete(key)
  }
}

function dropSchemaSubCaches(connectionId: string, schema: string): void {
  const prefix = `${connectionId}:${schema}:`
  for (const key of [...columnCache.keys()]) {
    if (key.startsWith(prefix)) columnCache.delete(key)
  }
  for (const key of [...tableDetailsCache.keys()]) {
    if (key.startsWith(prefix)) tableDetailsCache.delete(key)
  }
  for (const key of [...ddlCache.keys()]) {
    if (key.startsWith(prefix)) ddlCache.delete(key)
  }
}

function isFresh(at: number, ttl = METADATA_CACHE_TTL): boolean {
  return Date.now() - at < ttl
}

function cachedColumnsFor(
  connectionId: string,
  schema: string,
  table: string,
  requireFullMeta = false
): ColumnInfo[] | undefined {
  const colHit = columnCache.get(tableItemCacheKey(connectionId, schema, table))
  if (colHit && isFresh(colHit.at) && colHit.columns.length > 0) {
    if (!requireFullMeta || colHit.hasFullMeta) return colHit.columns
  }
  const listHit = tableCache.get(tableCacheKey(connectionId, schema))
  if (listHit && isFresh(listHit.at)) {
    const found = listHit.tables.find((item) => item.name === table)
    if (found && found.columns.length > 0) {
      if (!requireFullMeta || !colHit || colHit.hasFullMeta) return found.columns
    }
  }
  const detailHit = tableDetailsCache.get(tableItemCacheKey(connectionId, schema, table))
  if (detailHit && isFresh(detailHit.at) && detailHit.details.columns?.length) {
    if (!requireFullMeta || !colHit || colHit.hasFullMeta) return detailHit.details.columns
  }
  return undefined
}

function cacheColumnsFor(
  connectionId: string,
  schema: string,
  table: string,
  columns: ColumnInfo[],
  hasFullMeta = true
): void {
  if (!columns.length) return
  const itemKey = tableItemCacheKey(connectionId, schema, table)
  const existingCol = columnCache.get(itemKey)
  // Never overwrite fresh full-metadata columns (with Comment/Collation) with a degraded DESCRIBE fallback!
  if (existingCol && isFresh(existingCol.at) && existingCol.hasFullMeta && !hasFullMeta) {
    return
  }
  columnCache.delete(itemKey)
  columnCache.set(itemKey, { at: Date.now(), columns, hasFullMeta })
  if (columnCache.size > 500) {
    const oldest = columnCache.keys().next().value
    if (oldest) columnCache.delete(oldest)
  }
  // Update tableCache ONLY if a full table list is already cached (never poison tableCache with a 1-table entry).
  const key = tableCacheKey(connectionId, schema)
  const cached = tableCache.get(key)
  if (cached) {
    cached.tables = cached.tables.map((item) => item.name === table ? { ...item, columns } : item)
  }
  const detailHit = tableDetailsCache.get(itemKey)
  if (detailHit && isFresh(detailHit.at) && hasFullMeta) {
    detailHit.details = { ...detailHit.details, columns }
  }
}

function mergeCachedColumnsIntoTables(connectionId: string, schema: string, tables: TableInfo[]): TableInfo[] {
  return tables.map((table) => {
    if (table.columns.length > 0) return table
    const colHit = columnCache.get(tableItemCacheKey(connectionId, schema, table.name))
    if (colHit && isFresh(colHit.at) && colHit.columns.length > 0) {
      return { ...table, columns: colHit.columns }
    }
    return table
  })
}

function cachedDetailsFor(connectionId: string, schema: string, table: string): TableDetails | undefined {
  const hit = tableDetailsCache.get(tableItemCacheKey(connectionId, schema, table))
  return hit && isFresh(hit.at) ? hit.details : undefined
}

function cacheDetailsFor(connectionId: string, schema: string, table: string, details: TableDetails): void {
  const key = tableItemCacheKey(connectionId, schema, table)
  tableDetailsCache.set(key, { at: Date.now(), details })
  if (tableDetailsCache.size > 300) {
    const oldest = [...tableDetailsCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) tableDetailsCache.delete(oldest[0])
  }
}

function cacheDdlFor(connectionId: string, schema: string, table: string, ddl: string): void {
  const key = tableItemCacheKey(connectionId, schema, table)
  ddlCache.set(key, { at: Date.now(), ddl })
  if (ddlCache.size > 300) {
    const oldest = [...ddlCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) ddlCache.delete(oldest[0])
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
  if (!force && hit && isFresh(hit.at)) return mergeCachedColumnsIntoTables(meta.id, schema, hit.tables)
  if (force) {
    dropSchemaSubCaches(meta.id, schema)
  }
  const tables = mergeCachedColumnsIntoTables(meta.id, schema, await driver.listTables(schema))
  tableCache.set(key, { at: Date.now(), tables })
  if (tableCache.size > 100) {
    const oldest = [...tableCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) tableCache.delete(oldest[0])
  }
  return tables
}

async function ensureCCloudColumns(
  meta: ConnectionMeta,
  driver: {
    listTables(schema: string): Promise<TableInfo[]>
    describeTable?(schema: string, table: string): Promise<ColumnInfo[]>
    hasFullColumnMetadata?(schema: string, table: string): boolean
  },
  schema: string,
  table: string,
  force = false
): Promise<ColumnInfo[] | undefined> {
  if (meta.engine !== 'ccloud' || !driver.describeTable) return undefined
  if (!force) {
    const cached = cachedColumnsFor(meta.id, schema, table, true)
    if (cached?.length) return cached
  }
  const columns = await driver.describeTable(schema, table)
  if (columns.length) {
    const hasFullMeta = driver.hasFullColumnMetadata ? driver.hasFullColumnMetadata(schema, table) : true
    cacheColumnsFor(meta.id, schema, table, columns, hasFullMeta)
  }
  return columns
}

async function detailsFor(
  meta: ConnectionMeta,
  driver: {
    listTables(schema: string): Promise<TableInfo[]>
    tableDetails(schema: string, table: string): Promise<TableDetails>
    describeTable?(schema: string, table: string): Promise<ColumnInfo[]>
    hasFullColumnMetadata?(schema: string, table: string): boolean
  },
  schema: string,
  table: string,
  force = false
): Promise<TableDetails> {
  const key = tableItemCacheKey(meta.id, schema, table)
  const hit = tableDetailsCache.get(key)
  if (!force && hit && isFresh(hit.at)) return hit.details
  if (meta.engine === 'ccloud' && driver.describeTable) {
    // Run SHOW INDEX and lazy SHOW FULL COLUMNS in parallel when full-metadata columns are not yet cached.
    const existingCols = !force ? cachedColumnsFor(meta.id, schema, table, true) : undefined
    const [details, columns] = await Promise.all([
      driver.tableDetails(schema, table),
      existingCols?.length
        ? Promise.resolve(existingCols)
        : ensureCCloudColumns(meta, driver, schema, table, force).catch(() => undefined)
    ])
    const merged: TableDetails = columns?.length ? { ...details, columns } : details
    cacheDetailsFor(meta.id, schema, table, merged)
    return merged
  }
  const details = await driver.tableDetails(schema, table)
  cacheDetailsFor(meta.id, schema, table, details)
  return details
}

async function ddlFor(
  meta: ConnectionMeta,
  driver: {
    ddl(schema: string, table: string, options?: import('./drivers/types').DdlDriverOptions): Promise<string>
  },
  schema: string,
  table: string,
  force = false
): Promise<string> {
  const key = tableItemCacheKey(meta.id, schema, table)
  const hit = ddlCache.get(key)
  if (!force && hit && isFresh(hit.at)) return hit.ddl
  const prefetchedColumns = !force ? cachedColumnsFor(meta.id, schema, table) : undefined
  const prefetchedDetails = !force ? cachedDetailsFor(meta.id, schema, table) : undefined
  const ddl = await driver.ddl(schema, table, {
    ...(prefetchedColumns?.length ? { columns: prefetchedColumns } : {}),
    ...(prefetchedDetails ? { details: prefetchedDetails } : {}),
    onDiscovered: ({ columns, details }) => {
      if (columns?.length) cacheColumnsFor(meta.id, schema, table, columns)
      if (details) {
        const merged = columns?.length ? { ...details, columns } : details
        cacheDetailsFor(meta.id, schema, table, merged)
      }
    }
  })
  cacheDdlFor(meta.id, schema, table, ddl)
  return ddl
}

async function objectsFor(
  meta: ConnectionMeta,
  driver: { schemaObjects(schema: string): Promise<SchemaObjects> },
  schema: string,
  force = false
): Promise<SchemaObjects> {
  const key = `${meta.id}:${schema}`
  const hit = schemaObjectsCache.get(key)
  if (!force && hit && isFresh(hit.at)) return hit.objects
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
  tableCache.clear()
  columnCache.clear()
  tableDetailsCache.clear()
  schemaObjectsCache.clear()
  ddlCache.clear()
  schemasListCache.clear()
  inFlightSchemaRequests.clear()
  tableResultCache.clear()
  queryResultCache.clear()
  navigatorUiSnapshots.clear()
  workbenchUiSnapshots.clear()
  workspaceStateCache.clear()
  pendingIntents.clear()
  probedMatchesCache.clear()
  await pool.closeAll()
}

function sqlDialectFor(meta: ConnectionMeta): SqlDialect {
  if (meta.engine === 'ccloud') {
    return (meta.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql' ? 'postgres' : 'ccloud'
  }
  return meta.engine
}

function changed(
  orca: OrcaWorkerApi,
  connections: ConnectionMeta[],
  activeId: string | null,
  reason?: 'save' | 'delete' | 'active'
): void {
  orca.panels.post('db.changed', { connections, activeId, ...(reason ? { reason } : {}) })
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
    { ok: true; connection: ConnectionMeta; reused?: boolean; connections?: ConnectionMeta[]; activeId?: string | null } | { ok: false; error: string }
  > => {
    await migration
    workspaceStateCache.clear()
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
          const mergedCCloud = target && existing.ccloud
            ? {
                ...existing.ccloud,
                ...(target.appId && !existing.ccloud.appId ? { appId: target.appId } : {}),
                ...(target.appName && !existing.ccloud.appName ? { appName: target.appName } : {}),
                ...(target.clusterName && !existing.ccloud.clusterName ? { clusterName: target.clusterName } : {}),
                ...(target.teamId && !existing.ccloud.teamId ? { teamId: target.teamId } : {}),
                ...(target.database && !existing.ccloud.database ? { database: target.database } : {}),
                ...(target.engine && !existing.ccloud.engine ? { engine: target.engine } : {}),
                ...(target.isPro ? { isPro: true } : {})
              }
            : existing.ccloud
          const mergedInput = {
            ...existing,
            name: validated.connection.name,
            ...(validated.connection.group ? { group: validated.connection.group } : existing.group ? { group: existing.group } : {}),
            color: validated.connection.color ?? existing.color,
            pinned: validated.connection.pinned === true,
            ...(mergedCCloud ? { ccloud: mergedCCloud } : {})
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
          const connections = await store.list()
          changed(orca, connections, updated.id, 'save')
          return { ok: true, connection: updated, reused: true, connections, activeId: updated.id }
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
      const [connections, activeId] = await Promise.all([store.list(), store.activeId()])
      changed(orca, connections, activeId, 'save')
      return { ok: true, connection: meta, connections, activeId }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, effectivePassword ? [effectivePassword] : []) }
    }
  })

  orca.panels.handle('db.connections.delete', async ({ id }) => {
    await migration
    workspaceStateCache.clear()
    await pool.evict(id)
    dropTableCache(id)
    const connWbPrefix = `db:${id}`
    const isDeletedWorkbenchKey = (key: string) => key === connWbPrefix || key.startsWith(`${connWbPrefix}::`)
    // Clean deleted connection references out of in-memory UI snapshots & pending intents.
    for (const snap of navigatorUiSnapshots.values()) {
      if (snap.activeId === id) snap.activeId = null
      if (snap.selectedTable?.connectionId === id) snap.selectedTable = null
      if (snap.expanded?.length) {
        snap.expanded = snap.expanded.filter((key) =>
          key !== `c:${id}` && !key.startsWith(`s:${id}:`) && !key.startsWith(`dc:${id}:`) &&
          !key.startsWith(`t:${id}:`) && !key.startsWith(`tc:${id}:`)
        )
      }
    }
    for (const [key, snap] of [...workbenchUiSnapshots.entries()]) {
      if (isDeletedWorkbenchKey(key)) {
        workbenchUiSnapshots.delete(key)
        continue
      }
      if (snap.activeId === id) snap.activeId = null
      if (snap.selectedTable?.connectionId === id) snap.selectedTable = null
      if (snap.ddlDialog?.connectionId === id) snap.ddlDialog = null
    }
    for (const [key, intent] of [...pendingIntents.entries()]) {
      if (isDeletedWorkbenchKey(key) || intent.connectionId === id) pendingIntents.delete(key)
    }
    const result = await store.delete(id)
    // Clean stale per-connection UI preferences & per-DB workbench mappings.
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
      const wbByKey = await readStorageRecord(orca.storage, WORKBENCH_BY_KEY)
      let wbByKeyChanged = false
      for (const key of Object.keys(wbByKey)) {
        if (isDeletedWorkbenchKey(key)) { delete wbByKey[key]; wbByKeyChanged = true }
      }
      if (wbByKeyChanged) await orca.storage.set(WORKBENCH_BY_KEY, wbByKey as never)

      const wbFiles = await readWorkbenchFilesMap(orca.storage)
      let wbFilesChanged = false
      for (const key of Object.keys(wbFiles)) {
        if (isDeletedWorkbenchKey(key)) { delete wbFiles[key]; wbFilesChanged = true }
      }
      if (wbFilesChanged) await orca.storage.set(WORKBENCH_FILES_KEY, wbFiles as never)
    } catch { /* best-effort cleanup */ }
    changed(orca, result.connections, result.activeId, 'delete')
    return result
  })

  orca.panels.handle('db.connections.active', async ({ id, workspaceId }) => {
    await migration
    workspaceStateCache.clear()
    const activeId = await store.setActive(id)
    if (workspaceId) await store.setWorkspaceActiveId(workspaceId, activeId)
    changed(orca, await store.list(), activeId, 'active')
    return { activeId }
  })

  orca.panels.handle('db.limit.set', async ({ limit }) => {
    await migration
    return { rowLimit: await store.setRowLimit(limit) }
  })

  orca.panels.handle('db.schema', async (rawInput): Promise<SchemaResponse | { ok: false; error: string }> => {
    const { connectionId, schema, refresh } = (rawInput ?? {}) as { connectionId?: string | null; schema?: string; refresh?: boolean }
    const forceRefresh = Boolean(refresh)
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
      const isCCloudPg = meta.engine === 'ccloud' && (meta.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql'
      // Fast path: serve directly from 5-minute TTL cache when not explicitly refreshed (0 DB/CLI queries!).
      if (!forceRefresh) {
        const cachedList = schemasListCache.get(meta.id)
        if (cachedList && isFresh(cachedList.at)) {
          const cachedActive = (meta.engine === 'ccloud' && !isCCloudPg)
            ? (cachedList.activeSchema || cachedList.schemas[0])
            : (requestedSchema && cachedList.schemas.includes(requestedSchema)
                ? requestedSchema
                : (savedSchema && cachedList.schemas.includes(savedSchema) ? savedSchema : (cachedList.activeSchema || cachedList.schemas[0])))
          if (cachedActive) {
            const cachedTables = tableCache.get(tableCacheKey(meta.id, cachedActive))
            if (cachedTables && isFresh(cachedTables.at)) {
              const cachedObj = schemaObjectsCache.get(`${meta.id}:${cachedActive}`)
              const ordered = [cachedActive, ...cachedList.schemas.filter((name) => name !== cachedActive)].slice(0, 300)
              return {
                ok: true,
                schemas: ordered,
                activeSchema: cachedActive,
                tables: cachedTables.tables.slice(0, 1000),
                objects: (cachedObj && isFresh(cachedObj.at)) ? cachedObj.objects : emptyObjects()
              }
            }
          }
        }
      }
      if (forceRefresh) {
        dropTableCache(meta.id)
      }
      const flightKey = `${meta.id}:${requestedSchema ?? ''}`
      if (!forceRefresh) {
        const existingFlight = inFlightSchemaRequests.get(flightKey)
        if (existingFlight) return await existingFlight
      }
      const runLoad = pool.run(config, async (driver) => {
        // CCloud MySQL-family resources are pre-bound to one single database; never pass display names as cross-DB schema.
        if (meta.engine === 'ccloud' && !isCCloudPg) {
          const fallbackSchema = meta.database || meta.name || 'default'
          const rawTables = (await tablesFor(meta, driver, fallbackSchema, forceRefresh)).slice(0, 1000)
          const resolvedSchema = driver.resolvedDatabase?.() || rawTables[0]?.schema || fallbackSchema
          const tables = mergeCachedColumnsIntoTables(
            meta.id,
            resolvedSchema,
            rawTables.map((t) => (t.schema === resolvedSchema ? t : { ...t, schema: resolvedSchema }))
          )
          if (resolvedSchema !== fallbackSchema) {
            tableCache.set(tableCacheKey(meta.id, resolvedSchema), { at: Date.now(), tables })
          }
          schemasListCache.set(meta.id, { at: Date.now(), schemas: [resolvedSchema], activeSchema: resolvedSchema })
          const objects = await objectsFor(meta, driver, resolvedSchema, forceRefresh)
          return { ok: true as const, schemas: [resolvedSchema], activeSchema: resolvedSchema, tables, objects }
        }
        // Standard MySQL connections configured with a database show that database.
        if (meta.engine === 'mysql' && meta.database) {
          const activeSchema = requestedSchema ?? meta.database
          const tables = (await tablesFor(meta, driver, activeSchema, forceRefresh)).slice(0, 1000)
          const objects = await objectsFor(meta, driver, activeSchema, forceRefresh)
          schemasListCache.set(meta.id, { at: Date.now(), schemas: [activeSchema], activeSchema })
          return { ok: true as const, schemas: [activeSchema], activeSchema, tables, objects }
        }
        const cachedSchemas = !forceRefresh ? schemasListCache.get(meta.id) : undefined
        const schemas = (cachedSchemas && isFresh(cachedSchemas.at)) ? cachedSchemas.schemas : await driver.listSchemas()
        const configured = meta.engine === 'sqlite' ? 'main' : 'public'
        const preferred = requestedSchema
          ?? (savedSchema && schemas.includes(savedSchema) ? savedSchema : undefined)
          ?? (configured && schemas.includes(configured) ? configured : schemas[0])
        const activeSchema = preferred && schemas.includes(preferred) ? preferred : schemas[0]
        if (!activeSchema) return { ok: true as const, schemas: [], activeSchema: '', tables: [] }
        const ordered = [activeSchema, ...schemas.filter((name) => name !== activeSchema)].slice(0, 300)
        schemasListCache.set(meta.id, { at: Date.now(), schemas: ordered, activeSchema })
        const tables = (await tablesFor(meta, driver, activeSchema, forceRefresh)).slice(0, 1000)
        const objects = await objectsFor(meta, driver, activeSchema, forceRefresh)
        return { ok: true as const, schemas: ordered, activeSchema, tables, objects }
      })
      if (!forceRefresh) inFlightSchemaRequests.set(flightKey, runLoad)
      try {
        return await runLoad
      } finally {
        if (inFlightSchemaRequests.get(flightKey) === runLoad) {
          inFlightSchemaRequests.delete(flightKey)
        }
      }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
    }
  })

  orca.panels.handle('db.query', async (rawInput, context): Promise<QueryResponse> => {
    const { connectionId, sql, schema, limit, allowProduction, workbenchKey, tabId } = rawInput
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
      if (/\b(?:CREATE|ALTER|DROP|RENAME|ATTACH|DETACH)\b/i.test(sql)) {
        dropTableCache(meta.id)
      } else if (!isReadOnlyStatement(sql, dialect)) {
        dropTableResultCache(meta.id)
      }
      // Eagerly persist result in worker memory BEFORE returning so abrupt iframe teardown never loses rows!
      if (workbenchKey) {
        upsertWorkbenchQueryResult(workbenchKey, tabId, {
          connectionId: meta.id,
          sql,
          schema: typeof schema === 'string' ? schema : '',
          result: normalized
        })
      }
      await recordHistory(store, meta, sql, { ok: true, durationMs: normalized.durationMs })
      return { ok: true, result: normalized }
    } catch (error) {
      const message = sanitizeErrorMessage(error, secret ? [secret] : [])
      if (meta) await recordHistory(store, meta, sql ?? '', { ok: false, durationMs: Date.now() - started, error: message })
      return { ok: false, error: message, durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.table', async (rawInput, context): Promise<QueryResponse> => {
    const { connectionId, schema, table, limit, offset, sort, filters, workbenchKey, tabId } = rawInput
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
        if (config.engine === 'ccloud') {
          // Never spawn a wasted SHOW FULL TABLES on cold db.table for CCloud (listTables returns columns: []).
          let columns = cachedColumnsFor(meta.id, schema, table, true)
          const needsColumnWhitelist = Boolean(sort?.length || filters?.length)
          if (!columns?.length && driver.describeTable) {
            if (needsColumnWhitelist) {
              try {
                columns = await ensureCCloudColumns(meta, driver, schema, table)
              } catch { /* fall through */ }
              const sql = driver.tableSelectSql(schema, table, rowLimit + 1, rowOffset, {
                ...(sort ? { sort } : {}),
                ...(filters ? { filters } : {}),
                columns: columns?.map((column) => column.name) ?? []
              })
              assertReadOnlyStatement(sql, Boolean(config.readOnly), dialect)
              return {
                raw: await driver.query(sql, { rowLimit, signal: context.signal }),
                types: columns?.map((column) => column.type),
                columns
              }
            }
            // No sort/filters: run SHOW FULL COLUMNS and SELECT * in parallel so cold table open takes ~1 RTT instead of 2!
            const sql = driver.tableSelectSql(schema, table, rowLimit + 1, rowOffset, { columns: [] })
            assertReadOnlyStatement(sql, Boolean(config.readOnly), dialect)
            const [described, raw] = await Promise.all([
              ensureCCloudColumns(meta, driver, schema, table).catch(() => undefined),
              driver.query(sql, { rowLimit, signal: context.signal })
            ])
            columns = described
            return {
              raw,
              types: columns?.map((column) => column.type),
              columns
            }
          }
          const sql = driver.tableSelectSql(schema, table, rowLimit + 1, rowOffset, {
            ...(sort ? { sort } : {}),
            ...(filters ? { filters } : {}),
            columns: columns?.map((column) => column.name) ?? []
          })
          assertReadOnlyStatement(sql, Boolean(config.readOnly), dialect)
          return {
            raw: await driver.query(sql, { rowLimit, signal: context.signal }),
            types: columns?.map((column) => column.type),
            columns
          }
        }
        const tables = await tablesFor(meta, driver, schema)
        const info = tables.find((item) => item.name === table)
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
      const normalized = normalizeResult(result.raw, Date.now() - started, {
        limit: rowLimit,
        offset: rowOffset,
        ...(result.types ? { columnTypes: result.types } : {}),
        ...(result.columns?.length ? { columnInfos: result.columns } : {})
      })
      // Eagerly cache rows in worker memory AND update the workbench snapshot BEFORE returning
      // so abrupt iframe teardown (no pagehide) still restores exact rows with 0 DB/CLI queries!
      cacheTableResult({
        connectionId: meta.id,
        schema,
        table,
        offset: rowOffset,
        limit: rowLimit,
        ...(sort ? { sort } : {}),
        ...(filters ? { filters } : {}),
        result: normalized,
        ...(result.columns?.length ? { columns: result.columns } : {})
      })
      if (workbenchKey) {
        upsertWorkbenchTableResult(workbenchKey, tabId, {
          connectionId: meta.id,
          schema,
          table,
          offset: rowOffset,
          limit: rowLimit,
          ...(sort ? { sort } : {}),
          result: normalized,
          ...(result.columns?.length ? { columns: result.columns } : {})
        })
      }
      return { ok: true, result: normalized }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []), durationMs: Date.now() - started }
    }
  })

  orca.panels.handle('db.ddl', async (rawInput): Promise<DdlResponse> => {
    const { connectionId, schema, table, refresh, workbenchKey } = rawInput
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      secret = resolved.password
      let ddl: string
      const cached = !refresh ? ddlCache.get(tableItemCacheKey(resolved.meta.id, schema, table)) : undefined
      if (cached && isFresh(cached.at)) {
        ddl = cached.ddl
      } else {
        ddl = await pool.run(resolved.config, (driver) => ddlFor(resolved.meta, driver, schema, table, Boolean(refresh)))
      }
      if (workbenchKey) {
        const existing = workbenchUiSnapshots.get(workbenchKey)
        if (existing) {
          setBoundedSnapshot(workbenchUiSnapshots, workbenchKey, {
            ...existing,
            ddlDialog: { schema, table, text: ddl, connectionId: resolved.meta.id },
            updatedAt: Date.now()
          })
        }
      }
      return { ok: true, ddl }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
    }
  })

  orca.panels.handle('db.tableMeta', async (rawInput): Promise<TableDetailsResponse> => {
    const { connectionId, schema, table, refresh } = rawInput
    let secret: string | undefined
    await migration
    try {
      const resolved = await resolveConfig(store, connectionId)
      secret = resolved.password
      if (!refresh) {
        const hit = tableDetailsCache.get(tableItemCacheKey(resolved.meta.id, schema, table))
        if (hit && isFresh(hit.at)) return { ok: true, details: hit.details }
      }
      return await pool.run(resolved.config, async (driver) => ({
        ok: true,
        details: await detailsFor(resolved.meta, driver, schema, table, Boolean(refresh))
      }))
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error, secret ? [secret] : []) }
    }
  })

  orca.panels.handle('db.openWorkbench', async (input) => {
    await migration
    try {
      const intent = input?.intent as WorkbenchIntent | undefined
      const intentConnId = intent?.connectionId ?? input?.connectionId
      const intentSchema = (intent && 'schema' in intent ? intent.schema : undefined) ?? input?.schema
      const file = await resolveWorkbenchFile(orca, store, {
        preferredWorkspaceId: input?.workspaceId,
        connectionId: intentConnId,
        schema: intentSchema
      })
      if (intent) {
        const withId = {
          ...intent,
          id: randomUUID(),
          workspaceId: file.workspaceId,
          workbenchKey: file.workbenchKey
        } as WorkbenchOpenIntent
        pendingIntents.set(file.workbenchKey, withId)
        await orca.host.call('editor.open', { workspaceId: file.workspaceId, path: file.relativePath })
        orca.panels.post('db.openIntent', withId)
      } else {
        await orca.host.call('editor.open', { workspaceId: file.workspaceId, path: file.relativePath })
      }
      return {
        ok: true as const,
        workspaceId: file.workspaceId,
        path: file.path,
        relativePath: file.relativePath,
        workbenchKey: file.workbenchKey,
        ...(file.label ? { label: file.label } : {})
      }
    } catch (error) {
      return { ok: false as const, error: sanitizeErrorMessage(error) }
    }
  })

  orca.panels.handle('db.takeOpenIntent', async (rawInput) => {
    const wbKey = workbenchKeyFromInput(rawInput)
    if (wbKey) {
      const intent = pendingIntents.get(wbKey) ?? null
      pendingIntents.delete(wbKey)
      return intent
    }
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    const legacyKey = `legacy:${workspaceId}`
    const intent = pendingIntents.get(legacyKey) ?? pendingIntents.get(workspaceId) ?? null
    pendingIntents.delete(legacyKey)
    pendingIntents.delete(workspaceId)
    return intent
  })

  orca.panels.handle('db.ackOpenIntent', async (rawInput) => {
    const wbKey = workbenchKeyFromInput(rawInput)
    if (wbKey) {
      if (pendingIntents.get(wbKey)?.id === rawInput.id) pendingIntents.delete(wbKey)
      return { ok: true as const }
    }
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    const legacyKey = `legacy:${workspaceId}`
    if (pendingIntents.get(legacyKey)?.id === rawInput.id) pendingIntents.delete(legacyKey)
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
          dropTableResultCache(meta.id, input.schema, input.table)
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
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    const wbKey = workbenchKeyFromInput(rawInput) ?? `legacy:${workspaceId}`
    const value = await readPersistedWorkbench(orca.storage, wbKey, workspaceId)
    return { file: value ?? null }
  })

  orca.panels.handle('db.workbench.save', async (rawInput) => {
    const workspaceId = await resolveWorkspaceId(orca, rawInput)
    const wbKey = workbenchKeyFromInput(rawInput)
    const file = rawInput.file
    if (!file || typeof file !== 'object' || !Array.isArray((file as { tabs?: unknown[] }).tabs)) {
      throw new QueryError('Invalid workbench state.')
    }
    await writePersistedWorkbench(orca.storage, wbKey, workspaceId, file)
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
          signal: context.signal,
          priority: 'low'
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
      workspaceStateCache.clear()
    }
    return { ok: true, matches, probed: poolCandidates.length, repoTables }
  })

  // Idempotent CCloud Hub `.dbstudio` handoff ingestion: strictly validates, strips secrets/unknown fields,
  // upserts a read-only CCloud connection without clobbering caches or open tabs, and broadcasts `db.changed`.
  orca.panels.handle('db.ccloud.handoff', async (rawInput): Promise<CCloudHandoffResponse> => {
    await migration
    try {
      const validated = validateCCloudHandoff(rawInput?.handoff)
      if (!validated.ok) return { ok: false, error: validated.error }
      const handoff = validated.handoff

      const normDb = (value?: string | null) => (value ?? '').trim().toLowerCase()
      const targetDb = normDb(handoff.database)
      const existingList = await store.list()
      const existing =
        existingList.find((item) =>
          item.engine === 'ccloud'
          && item.ccloud?.clusterId === handoff.clusterId
          && item.ccloud?.resourceId === handoff.resourceId
          && (
            normDb(item.database) === targetDb
            || normDb(schemasListCache.get(item.id)?.activeSchema) === targetDb
          )
        )
        ?? existingList.find((item) =>
          item.engine === 'ccloud'
          && item.ccloud?.clusterId === handoff.clusterId
          && item.ccloud?.resourceId === handoff.resourceId
          && !normDb(item.database)
        )

      let repoPath = existing?.ccloud?.repoPath?.trim()
      if (!repoPath) {
        const wsId = workspaceIdFromInput(rawInput)
        const local = await localWorkspaceRows(orca)
        const match = (wsId ? local.find((row) => row.id === wsId) : undefined) ?? local[0]
        repoPath = match?.path?.trim() || homedir()
      }

      // Smoothly enrich missing non-secret routing metadata (`appId`, `appName`, `clusterName`, `teamId`, `psdcloudId`)
      // from local `.ccloud.yml` when available (pure-fs, mtime cached, zero CLI spawns).
      let cfgMeta: ReturnType<typeof resolveCCloudResourceMetadataFromConfig> = {}
      if (repoPath) {
        try {
          const localCfg = await readCCloudConfig(repoPath)
          if (localCfg) {
            cfgMeta = resolveCCloudResourceMetadataFromConfig(localCfg, {
              clusterId: handoff.clusterId,
              resourceId: handoff.resourceId,
              ...(handoff.env ? { env: handoff.env } : existing?.ccloud?.env ? { env: existing.ccloud.env } : {}),
              ...(handoff.teamId ? { teamId: handoff.teamId } : existing?.ccloud?.teamId ? { teamId: existing.ccloud.teamId } : {})
            })
          }
        } catch { /* local .ccloud.yml absent or unreadable */ }
      }

      const normalizedEnv = handoff.env
        ? normalizeCCloudEnv(handoff.env)
        : (existing?.ccloud?.env && existing.ccloud.env !== 'unknown'
            ? normalizeCCloudEnv(existing.ccloud.env)
            : (cfgMeta.env ?? 'unknown'))
      const envColor = ccloudEnvColor(normalizedEnv)
      const envGroup = `CCloud · ${normalizedEnv}`
      const isProduction = Boolean(
        existing?.production ||
        handoff.isPro === true ||
        existing?.ccloud?.isPro === true ||
        cfgMeta.isPro === true ||
        normalizedEnv === 'pro'
      )

      const mergedAppId = handoff.appId ?? existing?.ccloud?.appId ?? cfgMeta.appId
      const mergedAppName = handoff.appName ?? existing?.ccloud?.appName ?? cfgMeta.appName
      const mergedClusterName = handoff.clusterName ?? existing?.ccloud?.clusterName ?? cfgMeta.clusterName
      const mergedTeamId = handoff.teamId ?? existing?.ccloud?.teamId ?? cfgMeta.teamId
      const mergedPsdcloudId = handoff.psdcloudId ?? existing?.ccloud?.psdcloudId ?? cfgMeta.psdcloudId
      const mergedEngine = handoff.engine ?? handoff.resourceType

      const fallbackName = handoff.name
        || (normalizedEnv !== 'unknown' ? `${handoff.database} (${normalizedEnv})` : handoff.database)

      let meta: ConnectionMeta
      let mutated = false

      if (existing) {
        const existingGroup = existing.group?.trim()
        const nextGroup = existingGroup && existingGroup !== 'CCloud · unknown' ? existingGroup : envGroup
        const nextColor = existing.color && existing.color !== 'neutral' ? existing.color : envColor
        const nextInput: ConnectionInput = {
          engine: 'ccloud',
          name: existing.name.trim() || fallbackName,
          color: nextColor,
          readOnly: true,
          ...(existing.pinned ? { pinned: true } : {}),
          ...(isProduction ? { production: true } : {}),
          group: nextGroup,
          ...(handoff.host || existing.host ? { host: handoff.host ?? existing.host } : {}),
          ...(handoff.port !== undefined ? { port: handoff.port } : existing.port !== undefined ? { port: existing.port } : {}),
          database: handoff.database,
          ccloud: {
            repoPath,
            clusterId: handoff.clusterId,
            resourceId: handoff.resourceId,
            ...(mergedPsdcloudId ? { psdcloudId: mergedPsdcloudId } : {}),
            resourceType: handoff.resourceType,
            engine: mergedEngine,
            env: normalizedEnv,
            ...(isProduction ? { isPro: true } : {}),
            ...(existing.ccloud?.repoName ? { repoName: existing.ccloud.repoName } : {}),
            ...(mergedAppId ? { appId: mergedAppId } : {}),
            ...(mergedAppName ? { appName: mergedAppName } : {}),
            ...(mergedClusterName ? { clusterName: mergedClusterName } : {}),
            ...(mergedTeamId ? { teamId: mergedTeamId } : {}),
            database: handoff.database,
            ...(handoff.instanceId || existing.ccloud?.instanceId ? { instanceId: handoff.instanceId ?? existing.ccloud?.instanceId } : {})
          }
        }
        const validatedConn = validateConnectionInput(nextInput)
        if (!validatedConn.ok) return { ok: false, error: validatedConn.error }
        const candidateMeta: ConnectionMeta = { ...validatedConn.connection, id: existing.id }
        mutated = JSON.stringify(existing) !== JSON.stringify(candidateMeta)
        if (mutated) {
          meta = await store.save({ id: existing.id, connection: validatedConn.connection }, randomUUID)
          workspaceStateCache.clear()
          const targetChanged =
            (existing.ccloud?.resourceType ?? '') !== (meta.ccloud?.resourceType ?? '')
            || (normDb(existing.database) !== '' && normDb(existing.database) !== normDb(meta.database))
          if (targetChanged) {
            await pool.evict(meta.id)
            dropTableCache(meta.id)
          }
        } else {
          meta = existing
        }
      } else {
        const nextInput: ConnectionInput = {
          engine: 'ccloud',
          name: fallbackName,
          color: envColor,
          readOnly: true,
          ...(isProduction ? { production: true } : {}),
          group: envGroup,
          ...(handoff.host ? { host: handoff.host } : {}),
          ...(handoff.port !== undefined ? { port: handoff.port } : {}),
          database: handoff.database,
          ccloud: {
            repoPath,
            clusterId: handoff.clusterId,
            resourceId: handoff.resourceId,
            ...(mergedPsdcloudId ? { psdcloudId: mergedPsdcloudId } : {}),
            resourceType: handoff.resourceType,
            engine: mergedEngine,
            env: normalizedEnv,
            ...(isProduction ? { isPro: true } : {}),
            ...(mergedAppId ? { appId: mergedAppId } : {}),
            ...(mergedAppName ? { appName: mergedAppName } : {}),
            ...(mergedClusterName ? { clusterName: mergedClusterName } : {}),
            ...(mergedTeamId ? { teamId: mergedTeamId } : {}),
            database: handoff.database,
            ...(handoff.instanceId ? { instanceId: handoff.instanceId } : {})
          }
        }
        meta = await store.save({ connection: nextInput }, randomUUID)
        workspaceStateCache.clear()
        mutated = true
      }

      const [connections, activeId] = await Promise.all([store.list(), store.activeId()])
      if (mutated) {
        changed(orca, connections, activeId, 'save')
      }

      const singleDb = isSingleDbConnection(meta)
      const effectiveSchema = handoff.database
        || meta.database?.trim()
        || ((meta.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql' ? 'public' : '')
      const workbenchKey = workbenchKeyFor(meta.id, effectiveSchema, singleDb)
      const connName = meta.name.trim() || meta.database?.trim() || meta.engine
      const genericSchema = /^(?:public|main)$/i.test(effectiveSchema)
      const label = singleDb
        ? connName
        : (effectiveSchema ? (genericSchema ? `${connName} (${effectiveSchema})` : `${effectiveSchema} · ${connName}`) : connName)

      return {
        ok: true,
        connection: meta,
        reused: Boolean(existing),
        workbenchKey,
        schema: effectiveSchema,
        label,
        connections,
        activeId
      }
    } catch (error) {
      return { ok: false, error: sanitizeErrorMessage(error) }
    }
  })

  // --- CCloud Database Change Pipeline RPCs (CCloud-only; strictly reject non-CCloud connections) ---

  orca.panels.handle('db.ccloud.sqlAudit', async (rawInput, context): Promise<CCloudSqlAuditResult> => {
    await migration
    try {
      const resolved = await resolveConfig(store, rawInput?.connectionId)
      if (resolved.meta.engine !== 'ccloud' || !resolved.meta.ccloud) {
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
      return await runCCloudSqlAudit({
        meta: resolved.meta,
        sql: typeof rawInput?.sql === 'string' ? rawInput.sql : '',
        ...(rawInput?.needDbaApproval === true ? { needDbaApproval: true } : {}),
        ...(rawInput?.needVerify === true
          ? {
              needVerify: true,
              ...(typeof rawInput.verifyStep === 'string' ? { verifyStep: rawInput.verifyStep } : {})
            }
          : {}),
        signal: context.signal
      })
    } catch (error) {
      const msg = sanitizeErrorMessage(error)
      return {
        ok: false,
        passed: null,
        summary: 'SQL 预审失败',
        warnings: [msg],
        details: [],
        localNotices: [],
        hasCreateIndexWarning: false,
        error: msg
      }
    }
  })

  orca.panels.handle('db.ccloud.submitDbChange', async (rawInput, context): Promise<CCloudSubmitDbChangeResult> => {
    await migration
    try {
      const resolved = await resolveConfig(store, rawInput?.connectionId)
      if (resolved.meta.engine !== 'ccloud' || !resolved.meta.ccloud) {
        return {
          ok: false,
          outcome: 'failed',
          psdcloudId: null,
          pipelineId: null,
          pipelineState: null,
          templateCode: null,
          pipelineUrl: null,
          currentSeq: null,
          warning: null,
          message: '仅 CCloud 来源数据库连接支持发起数据库变更流水线。',
          retryBlocked: false
        }
      }
      return await runCCloudSubmitDbChange({
        meta: resolved.meta,
        sql: typeof rawInput?.sql === 'string' ? rawInput.sql : '',
        confirmed: rawInput?.confirmed === true,
        ...(rawInput?.needDbaApproval === true ? { needDbaApproval: true } : {}),
        ...(rawInput?.needVerify === true
          ? {
              needVerify: true,
              ...(typeof rawInput.verifyStep === 'string' ? { verifyStep: rawInput.verifyStep } : {})
            }
          : {}),
        signal: context.signal
      })
    } catch (error) {
      return {
        ok: false,
        outcome: 'failed',
        psdcloudId: null,
        pipelineId: null,
        pipelineState: null,
        templateCode: null,
        pipelineUrl: null,
        currentSeq: null,
        warning: null,
        message: sanitizeErrorMessage(error),
        retryBlocked: false
      }
    }
  })

  orca.panels.handle('db.ccloud.listDbChangePipelines', async (rawInput, context): Promise<CCloudListDbChangePipelinesResult> => {
    await migration
    try {
      const resolved = await resolveConfig(store, rawInput?.connectionId)
      if (resolved.meta.engine !== 'ccloud' || !resolved.meta.ccloud) {
        return {
          ok: false,
          pipelines: [],
          error: '仅 CCloud 来源数据库连接支持查询数据库变更流水线。'
        }
      }
      return await runCCloudListDbChangePipelines({
        meta: resolved.meta,
        pipelineId: typeof rawInput?.pipelineId === 'number' ? rawInput.pipelineId : null,
        psdcloudId: typeof rawInput?.psdcloudId === 'number' ? rawInput.psdcloudId : null,
        size: typeof rawInput?.size === 'number' ? rawInput.size : undefined,
        signal: context.signal
      })
    } catch (error) {
      return {
        ok: false,
        pipelines: [],
        error: sanitizeErrorMessage(error)
      }
    }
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

  const stateForWorkspace = async (workspaceId?: string, refresh = false): Promise<WorkspaceStateResponse> => {
    const cacheKey = workspaceId ?? '__focused__'
    if (!refresh) {
      const hit = workspaceStateCache.get(cacheKey)
      if (hit && isFresh(hit.at, WORKSPACE_STATE_CACHE_TTL)) {
        return hit.state
      }
    }
    const state = await computeWorkspaceState(workspaceId)
    workspaceStateCache.set(cacheKey, { at: Date.now(), state })
    if (workspaceStateCache.size > MAX_UI_SNAPSHOTS) {
      const oldest = [...workspaceStateCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (oldest) workspaceStateCache.delete(oldest[0])
    }
    return state
  }

  orca.panels.handle('db.workspace.state', async (input): Promise<WorkspaceStateResponse> => {
    return stateForWorkspace(workspaceIdFromInput(input), refreshFlagFromInput(input))
  })

  // Zero-query instant hydration for panel/editor mount & tab/page switch round-trips.
  // Reads ONLY worker memory caches + plugin storage — never runs CCloud CLI or DB queries!
  orca.panels.handle('db.session.hydrate', async (input): Promise<SessionHydrateResponse> => {
    await migration
    const workspaceId = await resolveWorkspaceId(orca, input)
    const surface = input?.surface ?? (input?.workbenchKey ? 'workbench' : 'navigator')
    const requestedWbKey = workbenchKeyFromInput(input)
    const snapshotKey = surface === 'workbench' ? resolveSnapshotKey(requestedWbKey, workspaceId) : workspaceId
    const [connections, globalActiveId, rowLimit, pinnedRaw, history, workspaceActiveConnectionId, workbenchFile] = await Promise.all([
      store.list(),
      store.activeId(),
      store.rowLimit(),
      orca.storage.get(PINNED_DATABASES_KEY),
      store.history(),
      workspaceId && workspaceId !== 'default' ? store.workspaceActiveId(workspaceId) : Promise.resolve(null),
      surface === 'workbench'
        ? readPersistedWorkbench(orca.storage, snapshotKey, workspaceId)
        : scopedStorage(orca.storage, workspaceId).get(WORKBENCH_KEY)
    ])
    const validIds = new Set(connections.map((c) => c.id))
    const pinnedDatabases = Array.isArray(pinnedRaw)
      ? pinnedRaw.filter((item): item is string => typeof item === 'string')
      : []

    const schemasByConn: Record<string, CachedSchemaSnapshot> = {}
    for (const conn of connections) {
      const listHit = schemasListCache.get(conn.id)
      if (!listHit || !isFresh(listHit.at)) continue
      const activeSchema = listHit.activeSchema || listHit.schemas[0] || ''
      const tablesHit = activeSchema ? tableCache.get(tableCacheKey(conn.id, activeSchema)) : undefined
      if (!tablesHit || !isFresh(tablesHit.at)) continue
      const objHit = schemaObjectsCache.get(`${conn.id}:${activeSchema}`)
      schemasByConn[conn.id] = {
        schemas: [...listHit.schemas],
        activeSchema,
        tables: mergeCachedColumnsIntoTables(conn.id, activeSchema, tablesHit.tables.slice(0, 1000)),
        objects: (objHit && isFresh(objHit.at)) ? objHit.objects : emptyObjects(),
        at: Math.min(listHit.at, tablesHit.at)
      }
    }

    const tableDetails: Record<string, TableDetails> = {}
    for (const [key, entry] of tableDetailsCache.entries()) {
      if (!isFresh(entry.at)) continue
      const connId = key.split(':')[0] ?? ''
      if (!validIds.has(connId)) continue
      tableDetails[key] = entry.details
    }

    const rawUi = surface === 'workbench'
      ? (workbenchUiSnapshots.get(snapshotKey) ?? null)
      : (navigatorUiSnapshots.get(workspaceId) ?? null)
    const hydratedTabs = rawUi?.tabs ? hydrateTabsFromResultCache(rawUi.tabs, snapshotKey) : undefined
    const ui: WorkspaceUiSnapshot | null = rawUi
      ? {
          ...rawUi,
          ...(hydratedTabs ? { tabs: hydratedTabs } : {}),
          ...(rawUi.activeId && !validIds.has(rawUi.activeId) ? { activeId: null } : {}),
          ...(rawUi.selectedTable?.connectionId && !validIds.has(rawUi.selectedTable.connectionId) ? { selectedTable: null } : {}),
          ...(rawUi.ddlDialog?.connectionId && !validIds.has(rawUi.ddlDialog.connectionId) ? { ddlDialog: null } : {})
        }
      : null

    const cachedWsState = workspaceStateCache.get(workspaceId)
    const wsState = cachedWsState && isFresh(cachedWsState.at, WORKSPACE_STATE_CACHE_TTL) ? cachedWsState.state : undefined
    // For a scoped per-DB workbench, pin activeId strictly to its bound connectionId (never cross-contaminate!).
    // Otherwise respect explicit cleared selection (null) after deleting the active connection; never auto-fallback to connections[0].
    const scopedConnId = typeof input?.connectionId === 'string' && input.connectionId ? input.connectionId : null
    const effectiveActiveId = scopedConnId
      ? (validIds.has(scopedConnId) ? scopedConnId : null)
      : (ui?.activeId !== undefined)
        ? (ui.activeId && validIds.has(ui.activeId) ? ui.activeId : null)
        : (workspaceActiveConnectionId && validIds.has(workspaceActiveConnectionId))
          ? workspaceActiveConnectionId
          : (globalActiveId && validIds.has(globalActiveId) ? globalActiveId : null)

    return {
      workspaceId,
      ...(surface === 'workbench' ? { workbenchKey: snapshotKey } : {}),
      ...(wsState?.branch ? { branch: wsState.branch } : {}),
      ...(wsState?.displayName ? { displayName: wsState.displayName } : {}),
      connections,
      activeId: effectiveActiveId,
      workspaceActiveConnectionId: workspaceActiveConnectionId && validIds.has(workspaceActiveConnectionId) ? workspaceActiveConnectionId : null,
      rowLimit,
      pinnedDatabases,
      history,
      schemasByConn,
      tableDetails,
      ui,
      workbenchFile: workbenchFile ?? null,
      ...(wsState?.ccloudConfig ? { ccloudConfig: wsState.ccloudConfig } : {}),
      ...(wsState?.ccloudProjects ? { ccloudProjects: wsState.ccloudProjects } : {}),
      hydrated: Boolean(ui || Object.keys(schemasByConn).length > 0)
    }
  })

  // Saves live UI state (open tabs, results, SQL draft, expanded nodes, DDL dialog) into worker memory.
  orca.panels.handle('db.session.save', async (input: SessionSaveInput) => {
    const workspaceId = await resolveWorkspaceId(orca, input)
    const surface = input?.surface ?? (input?.workbenchKey ? 'workbench' : 'navigator')
    const patch = input?.patch && typeof input.patch === 'object' ? input.patch : {}
    if (surface === 'navigator') {
      const existing = navigatorUiSnapshots.get(workspaceId)
      const next: WorkspaceUiSnapshot = {
        version: 1,
        workspaceId,
        ...(existing ?? {}),
        ...patch,
        updatedAt: Date.now()
      }
      setBoundedSnapshot(navigatorUiSnapshots, workspaceId, next)
      return { ok: true as const }
    }
    const wbKey = resolveSnapshotKey(workbenchKeyFromInput(input), workspaceId)
    const existing = workbenchUiSnapshots.get(wbKey)
    const mergedTabs = mergeCachedTabs(existing?.tabs, patch.tabs, wbKey)
    const next: WorkspaceUiSnapshot = {
      version: 1,
      workspaceId,
      workbenchKey: wbKey,
      ...(existing ?? {}),
      ...patch,
      ...(mergedTabs !== undefined ? { tabs: mergedTabs } : {}),
      updatedAt: Date.now()
    }
    setBoundedSnapshot(workbenchUiSnapshots, wbKey, next)
    return { ok: true as const }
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
      return
    }
    if (!id || key === lastWorkspaceKey) return
    lastWorkspaceKey = key
    workspaceStateCache.delete('__focused__')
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
  orca.events.on('workspace.created', () => { workspaceStateCache.clear() })
  orca.events.on('workspace.removed', () => { workspaceStateCache.clear() })

  // Explicit write-to-disk user action only; runs `ccloud-cli config init` inside a validated local project.
  orca.panels.handle('db.ccloud.init', async (input): Promise<CCloudConfigResponse> => {
    await migration
    workspaceStateCache.clear()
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
