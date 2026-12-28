// Shared contract for the DB Studio workbench <-> worker bridge.
export type Engine = 'mysql' | 'postgres' | 'sqlite' | 'ccloud'

/** CCloud quick-query & db-change routing metadata (strictly zero credentials). */
export type CCloudConnectionInfo = {
  repoPath: string
  clusterId: number
  resourceId: number
  psdcloudId?: number
  resourceType: string
  /** Canonical database engine (e.g. MySQL / PolarDB / Oceanbase / EdgeMySQL / PostgreSQL). */
  engine?: string
  env?: string
  isPro?: boolean
  repoName?: string
  appId?: string
  appName?: string
  clusterName?: string
  teamId?: string
  database?: string
  instanceId?: string
}

export type CCloudHandoffResourceType = 'MySQL' | 'PolarDB' | 'Oceanbase' | 'EdgeMySQL' | 'PostgreSQL'

/** Shared v2 `.dbstudio` handoff payload written by CCloud Hub (strictly non-secret metadata). */
export type CCloudHandoff = {
  version: 1
  source: 'ccloud-hub'
  clusterId: number
  resourceId: number
  resourceType: CCloudHandoffResourceType
  engine?: CCloudHandoffResourceType
  database: string
  name?: string
  env?: string
  isPro?: boolean
  host?: string
  port?: number
  appId?: string
  appName?: string
  clusterName?: string
  teamId?: string
  psdcloudId?: number
  instanceId?: string
  requestedAt?: number
}

export type CCloudHandoffResponse =
  | {
      ok: true
      connection: ConnectionMeta
      reused: boolean
      workbenchKey: string
      schema: string
      label: string
      connections: ConnectionMeta[]
      activeId: string | null
    }
  | { ok: false; error: string }

export type CCloudApp = {
  appId?: string
  appName?: string
  clusterId?: number
  psdcloudId?: number
  envType?: string
  envName?: string
  displayName?: string
  teamId?: string
  teamName?: string
  projectId?: string
  projectName?: string
}

export type CCloudCluster = {
  id: number
  name?: string
}

export type CCloudBuildTemplate = {
  id?: string | number
  name?: string
}

export type CCloudConfigResource = {
  resourceType?: string
  clusterId?: number
  resourceId?: number
  name?: string
  identity?: string
  masterHost?: string
  slaveHost?: string
  readHost?: string
  psdcloudId?: number
  teamId?: string
  desc?: string
}

export type CCloudRepoConfig = {
  version?: number
  apps?: CCloudApp[]
  clusters?: CCloudCluster[]
  buildTemplates?: CCloudBuildTemplate[]
  resources?: Record<string, CCloudConfigResource[]>
}

export type CCloudEnvSource = 'runtime' | 'name' | 'host' | 'cluster' | 'unknown'
export type CCloudMatchTier = 'runtime' | 'L0' | 'L1' | 'L2' | 'L3' | 'other'

export type CCloudRuntimeDependency = {
  appId: string
  appName: string
  clusterId: number
  env: string
  envName?: string
  callTypeName: string
  calleeHost: string
  db?: string
  port?: number
}

export type CCloudResourceCandidate = {
  clusterId: number
  resourceId: number
  resourceType: string
  name: string
  masterHost: string
  slaveHost?: string
  readHost?: string
  /** Normalized environment: pro / uat / test / dev / stress / unknown. */
  env: string
  /** Where the resource environment was inferred from. */
  envSource?: CCloudEnvSource
  /** Cluster name from `.ccloud.yml` clusters, when available. */
  clusterName?: string
  /** Matched CCloud appId from `.ccloud.yml` apps, when available. */
  appId?: string
  /** Matched CCloud appName from `.ccloud.yml` apps, when available. */
  appName?: string
  /** Team id from the resource entry, used with clusterId to link `.ccloud.yml` apps. */
  teamId?: string
  psdcloudId?: number
  production: boolean
  identity?: string
  desc?: string
  repoName?: string
  repoPath?: string
}

export type CCloudRankedResource = {
  item: CCloudResourceCandidate
  /** True when the resource belongs to the current workspace project. */
  related: boolean
  score: number
  tier?: CCloudMatchTier
  reasons?: string[]
}

export type CCloudEnvironmentGroup = {
  env: string
  projectDatabases: CCloudRankedResource[]
  otherResources: CCloudRankedResource[]
}

export type CCloudHistoryEntry = {
  clusterId: number
  resourceId: number
  psdcloudId?: number
  resourceType?: string
  name: string
  env: string
  at: number
}

/** Local project with a `.ccloud.yml`, listed when the connection dialog selects CCloud CLI. */
export type CCloudProject = {
  id: string
  name: string
  path: string
  /** Branch of the primary worktree, shown as a secondary hint only. */
  branch?: string
  /** Distinct branches of the merged worktrees, shown as secondary hints only. */
  branches?: string[]
  /** Real project id from `project.list` when known. */
  projectId?: string
  /** Number of SQL-capable resources discovered in `.ccloud.yml`. */
  resourceCount?: number
  /** Parse/read error when `.ccloud.yml` exists but cannot be parsed. */
  error?: string
}

/** Config of the explicitly chosen project, resolved on demand in the connection dialog. */
export type CCloudConfigResponse = {
  path: string
  name: string
  resources: CCloudResourceCandidate[]
  /** Normalized environments present among the SQL-capable resources. */
  envs: string[]
  /** Environment selected for 'auto' from the focused branch (never pro). */
  env?: string
  /** Where the default environment came from. */
  envSource?: 'branch' | 'default'
  /** Focused branch used to derive the default environment. */
  branch?: string
  /** appName values from `.ccloud.yml` apps, used to rank project-related databases. */
  appNames?: string[]
  /** Project -> environment -> databases mapping derived from the team/cluster `.ccloud.yml`. */
  environments?: CCloudEnvironmentGroup[]
  /** Ranked databases of the current project in the selected environment. */
  projectDatabases?: CCloudRankedResource[]
  /** Other visible resources in the selected environment. */
  otherResources?: CCloudRankedResource[]
  /** Unified ranked recommendations across all environments (runtime + L0~L3). */
  recommended?: CCloudRankedResource[]
  /** Remaining team/cluster visible SQL resources across all environments. */
  others?: CCloudRankedResource[]
  /** APM runtime dependency discovery metadata when observe ran. */
  observeMeta?: {
    queriedApps: number
    matchedCount: number
    fromCache: boolean
  }
  error?: string
}

/** Stable read-only resolution for agents: project, environment and primary DB of the current workspace. */
export type CCloudResolveResponse = {
  workspaceId?: string
  path: string
  name: string
  branch?: string
  env: string
  envSource?: 'branch' | 'default'
  envs: string[]
  environments: CCloudEnvironmentGroup[]
  primaryDatabase: CCloudRankedResource | null
  projectDatabases: CCloudRankedResource[]
  otherResources: CCloudRankedResource[]
  error?: string
}

export type CCloudProbeMatch = {
  clusterId: number
  resourceId: number
  psdcloudId?: number
  resourceType: string
  name: string
  env: string
  matchedTables: string[]
  tableCount: number
}

export type CCloudProbeResponse = {
  ok: boolean
  matches: CCloudProbeMatch[]
  probed: number
  repoTables: string[]
  error?: string
}

/** Refreshed state for the focused workspace, reused by the panel on workspace.changed. */
export type WorkspaceStateResponse = {
  workspaceId?: string
  branch?: string
  displayName?: string
  workbenchPath?: string
  /** Connection bound to this workspace, if previously selected here. */
  workspaceActiveConnectionId?: string | null
  ccloudConfig: CCloudConfigResponse
  ccloudProjects: CCloudProject[]
  connections: ConnectionMeta[]
  activeId: string | null
}

/** Stored connection metadata. Passwords are NEVER part of this type. */
export type ConnectionMeta = {
  id: string
  engine: Engine
  name: string
  group?: string
  color?: string
  host?: string
  port?: number
  database?: string
  username?: string
  sqlitePath?: string
  readOnly: boolean
  /** Pin at the top of the connection tree. */
  pinned?: boolean
  /** Extra guard: grid/SQL writes need an explicit acknowledgement. */
  production?: boolean
  /** Set only for CCloud quick-query connections; never contains credentials. */
  ccloud?: CCloudConnectionInfo
}

export type ConnectionInput = Omit<ConnectionMeta, 'id'>

export type ColumnInfo = {
  name: string
  type: string
  nullable: boolean
  key: string
  comment?: string
  defaultValue?: string | null
  autoIncrement?: boolean
  collation?: string
}

export type TableInfo = {
  schema: string
  name: string
  kind: 'table' | 'view'
  columns: ColumnInfo[]
  comment?: string
  rowCount?: number
}

export type TableIndexInfo = {
  name: string
  columns: string[]
  unique: boolean
  primary?: boolean
  type?: string
  comment?: string
  /** Optional prefix lengths (MySQL Sub_part) keyed by column name. */
  columnParts?: Record<string, number>
}

export type TableForeignKeyInfo = {
  name: string
  columns: string[]
  refSchema?: string
  refTable: string
  refColumns: string[]
}

export type TableTriggerInfo = {
  name: string
  timing?: string
  event?: string
  statement?: string
}

export type TablePartitionInfo = {
  name: string
  method?: string
  expression?: string
  rows?: number
}

export type TableDetails = {
  indexes: TableIndexInfo[]
  foreignKeys: TableForeignKeyInfo[]
  triggers: TableTriggerInfo[]
  partitions: TablePartitionInfo[]
  /** Populated when lazy column discovery (e.g. CCloud) describes the table on demand. */
  columns?: ColumnInfo[]
}

export type Cell = string | number | boolean | null
export type QueryResult = {
  kind: 'rows' | 'write' | 'ok'
  columns: string[]
  rows: Cell[][]
  rowCount: number
  rowsAffected?: number
  durationMs: number
  limit?: number
  offset?: number
  truncated?: boolean
  notice?: string
  /** Column types in the same order as `columns` (when the worker knows them). */
  columnTypes?: string[]
  /** Full column metadata returned when lazy table discovery runs (e.g. CCloud). */
  columnInfos?: ColumnInfo[]
}

export type QueryResponse =
  | { ok: true; result: QueryResult }
  | { ok: false; error: string; durationMs: number; needsProductionConfirm?: boolean }

export type QueryHistoryEntry = {
  id: string
  connectionId: string | null
  connectionName: string
  sql: string
  at: number
  ok: boolean
  durationMs: number
  error?: string
}

export type SchemaObjectInfo = { name: string; detail?: string }

export type SchemaObjects = {
  procedures: SchemaObjectInfo[]
  functions: SchemaObjectInfo[]
  triggers: SchemaObjectInfo[]
  events: SchemaObjectInfo[]
}

export type SchemaResponse =
  | { ok: true; schemas: string[]; activeSchema: string; tables: TableInfo[]; objects?: SchemaObjects }
  | { ok: false; error: string }

export type ConnectionTestResponse = {
  ok: boolean
  durationMs: number
  engine: Engine
  error?: string
}

export type SortSpec = { column: string; dir: 'asc' | 'desc' }
export type FilterOp = 'eq' | 'neq' | 'contains' | 'startsWith' | 'gt' | 'gte' | 'lt' | 'lte' | 'isNull' | 'notNull'
export type FilterSpec = { column: string; op: FilterOp; value?: string }

/** A pending grid edit. `key` is the original primary-key row used for WHERE. */
export type RowEdit =
  | { kind: 'insert'; tempId: string; values: Record<string, Cell> }
  | { kind: 'update'; tempId: string; key: Record<string, Cell>; values: Record<string, Cell> }
  | { kind: 'delete'; tempId: string; key: Record<string, Cell> }

export type EditRequest = {
  connectionId?: string | null
  schema: string
  table: string
  edits: RowEdit[]
  /** 'preview' generates SQL without executing; 'commit' runs one transaction. */
  mode?: 'preview' | 'commit'
  /** Required once for a connection marked `production`. */
  allowProduction?: boolean
}

export type EditResponse =
  | {
      ok: true
      mode: 'preview' | 'commit'
      /** Human-readable, safely escaped SQL (same statements that are executed). */
      sql: string[]
      rowsAffected: number
      durationMs: number
    }
  | { ok: false; error: string; sql?: string[] }

export type DdlResponse = { ok: true; ddl: string } | { ok: false; error: string }
export type TableDetailsResponse = { ok: true; details: TableDetails } | { ok: false; error: string }

export type WorkbenchIntent =
  | { kind: 'database'; connectionId?: string | null; schema?: string }
  | { kind: 'query'; connectionId?: string | null; schema?: string; sql?: string }
  | { kind: 'table'; connectionId?: string | null; schema: string; table: string }
  | { kind: 'ddl'; connectionId?: string | null; schema: string; table: string }

export type WorkbenchOpenIntent = WorkbenchIntent & {
  id: string
  workspaceId?: string
  workbenchKey?: string
}

export type OpenWorkbenchResponse =
  | { ok: true; path: string; relativePath: string; workspaceId: string; workbenchKey: string; label?: string }
  | { ok: false; error: string }

/** Persisted per-database workbench descriptor & tab metadata (stored in `.dbstudio` / `orca.storage`). */
export type WorkbenchTabMeta = {
  id: string
  kind: 'query' | 'table'
  title: string
  connectionId: string | null
  sql?: string
  schema?: string
  table?: string
  sort?: SortSpec[]
  filters?: Record<string, string>
  offset?: number
  pageSize?: number
}

export type WorkbenchFileDocument = {
  version: 1 | 2
  dbKey?: string
  ccloudHandoff?: CCloudHandoff
  workbenchKey?: string
  connectionId?: string | null
  schema?: string
  label?: string
  engine?: Engine
  tabs: WorkbenchTabMeta[]
  activeTabId: string | null
  rowLimit?: number
  ddlDialog?: { schema: string; table: string; connectionId: string | null } | null
}

/** Live UI tab snapshot kept in worker memory so panel unmount/remount hydrates with 0 DB/CLI queries. */
export type CachedTabSnapshot = {
  id: string
  kind: 'query' | 'table'
  title: string
  connectionId: string | null
  sql?: string
  schema?: string
  schemas?: string[]
  tables?: TableInfo[]
  rawResult?: QueryResult | null
  table?: string
  columns?: ColumnInfo[]
  offset?: number
  offsetStack?: number[]
  pageSize?: number
  result?: QueryResult | null
  error?: string | null
  sort?: SortSpec[]
  filters?: Record<string, string>
  selected?: { row: number; col: number } | null
}

export type CachedDdlDialogSnapshot = {
  schema: string
  table: string
  text: string
  connectionId: string | null
}

export type WorkspaceUiSnapshot = {
  version: 1
  workspaceId: string
  workbenchKey?: string
  updatedAt: number
  activeId?: string | null
  tabs?: CachedTabSnapshot[]
  activeTabId?: string | null
  rowLimit?: number
  selectedTable?: { schema: string; table: string; connectionId: string | null } | null
  expanded?: string[]
  search?: string
  sidebarCollapsed?: boolean
  splitSidebar?: number
  splitPane?: number
  ddlDialog?: CachedDdlDialogSnapshot | null
}

export type CachedSchemaSnapshot = {
  schemas: string[]
  activeSchema: string
  tables: TableInfo[]
  objects: SchemaObjects
  at: number
}

export type SessionHydrateResponse = {
  workspaceId: string
  workbenchKey?: string
  branch?: string
  displayName?: string
  connections: ConnectionMeta[]
  activeId: string | null
  workspaceActiveConnectionId: string | null
  rowLimit: number
  pinnedDatabases: string[]
  history: QueryHistoryEntry[]
  schemasByConn: Record<string, CachedSchemaSnapshot>
  tableDetails: Record<string, TableDetails>
  ui: WorkspaceUiSnapshot | null
  workbenchFile: unknown | null
  ccloudConfig?: CCloudConfigResponse
  ccloudProjects?: CCloudProject[]
  /** True when the worker already holds a live UI or schema cache for this workspace/workbench (zero reload needed). */
  hydrated: boolean
}

export type CCloudDbChangeRoutingMeta = {
  appId: string | null
  appName: string | null
  clusterId: number
  clusterName: string | null
  env: string
  isPro: boolean
  resourceId: number
  database: string
  engine: string
  teamId: string | null
  psdcloudId: number | null
  missingFields: string[]
}

export type CCloudSqlAuditInput = {
  connectionId?: string | null
  sql: string
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
}

export type CCloudSqlAuditResult = {
  ok: boolean
  passed: boolean | null
  summary: string
  warnings: string[]
  details: string[]
  localNotices: string[]
  hasCreateIndexWarning: boolean
  authRequired?: boolean
  cliMissing?: boolean
  routingMeta?: CCloudDbChangeRoutingMeta
  error?: string | null
}

export type CCloudDbChangeOutcome =
  | 'started_confirmed'
  | 'started_unconfirmed'
  | 'outcome_unknown'
  | 'failed'

export type CCloudSubmitDbChangeInput = {
  connectionId?: string | null
  sql: string
  confirmed: boolean
  needDbaApproval?: boolean
  needVerify?: boolean
  verifyStep?: string
}

export type CCloudSubmitDbChangeResult = {
  ok: boolean
  outcome: CCloudDbChangeOutcome
  psdcloudId: number | null
  pipelineId: number | null
  pipelineState: string | null
  templateCode: string | null
  pipelineUrl: string | null
  currentSeq: number | null
  warning: string | null
  message: string
  retryBlocked: boolean
  authRequired?: boolean
  cliMissing?: boolean
  routingMeta?: CCloudDbChangeRoutingMeta
}

export type CCloudPipelineNodeSummary = {
  title: string
  state: string | null
  processorName: string | null
  nodeId: number | null
}

export type CCloudDbChangePipelineItem = {
  psdcloudId: number
  pipelineId: number
  name: string
  teamId: string | null
  teamName: string | null
  templateName: string | null
  templateCode: string | null
  state: string
  currentSeq: number | null
  currentNode: CCloudPipelineNodeSummary | null
  updateTime: string | null
  pipelineUrl: string | null
  source: 'db-change' | 'summary'
}

export type CCloudListDbChangePipelinesInput = {
  connectionId?: string | null
  pipelineId?: number | null
  psdcloudId?: number | null
  size?: number
}

export type CCloudListDbChangePipelinesResult = {
  ok: boolean
  pipelines: CCloudDbChangePipelineItem[]
  routingMeta?: CCloudDbChangeRoutingMeta
  authRequired?: boolean
  cliMissing?: boolean
  error?: string | null
}

export type SessionSaveInput = {
  workspaceId?: string
  workbenchKey?: string
  surface?: 'navigator' | 'workbench'
  patch: Partial<Omit<WorkspaceUiSnapshot, 'version' | 'workspaceId' | 'updatedAt'>>
}

declare module 'orca' {
  interface PluginRequests {
    'db.connections.list': {
      output: { connections: ConnectionMeta[]; activeId: string | null; rowLimit: number }
    }
    'db.connections.test': {
      input: { connection: ConnectionInput; id?: string; password?: string; clearPassword?: boolean }
      output: ConnectionTestResponse
    }
    'db.connections.save': {
      input: { connection: ConnectionInput; id?: string; password?: string; clearPassword?: boolean; workspaceId?: string }
      output: { ok: true; connection: ConnectionMeta; reused?: boolean; connections?: ConnectionMeta[]; activeId?: string | null } | { ok: false; error: string }
    }
    'db.connections.delete': {
      input: { id: string }
      output: { connections: ConnectionMeta[]; activeId: string | null }
    }
    'db.connections.active': {
      input: { id: string | null; workspaceId?: string }
      output: { activeId: string | null }
    }
    'db.limit.set': {
      input: { limit: number }
      output: { rowLimit: number }
    }
    'db.schema': {
      input: { connectionId?: string | null; schema?: string; refresh?: boolean }
      output: SchemaResponse | { ok: false; error: string }
    }
    'db.query': {
      input: {
        connectionId?: string | null
        sql: string
        schema?: string
        limit?: number
        allowProduction?: boolean
        workbenchKey?: string
        tabId?: string
      }
      output: QueryResponse
    }
    'db.table': {
      input: {
        connectionId?: string | null
        schema: string
        table: string
        limit?: number
        offset?: number
        sort?: SortSpec[]
        filters?: FilterSpec[]
        workbenchKey?: string
        tabId?: string
      }
      output: QueryResponse
    }
    'db.ddl': {
      input: {
        connectionId?: string | null
        schema: string
        table: string
        refresh?: boolean
        workbenchKey?: string
      }
      output: DdlResponse
    }
    'db.tableMeta': {
      input: { connectionId?: string | null; schema: string; table: string; refresh?: boolean }
      output: TableDetailsResponse
    }
    'db.openWorkbench': {
      input: { intent?: WorkbenchIntent; workspaceId?: string; connectionId?: string | null; schema?: string }
      output: OpenWorkbenchResponse
    }
    'db.takeOpenIntent': {
      input: { workspaceId?: string; workbenchKey?: string } | undefined
      output: WorkbenchOpenIntent | null
    }
    'db.ackOpenIntent': {
      input: { id: string; workspaceId?: string; workbenchKey?: string }
      output: { ok: true }
    }
    'db.edits': {
      input: EditRequest
      output: EditResponse
    }
    'db.history': {
      output: { entries: QueryHistoryEntry[] }
    }
    'db.workbench.load': {
      input: { workspaceId?: string; workbenchKey?: string } | undefined
      output: { file: unknown }
    }
    'db.workbench.save': {
      input: { file: unknown; workspaceId?: string; workbenchKey?: string }
      output: { ok: true }
    }
    'db.pinnedDatabases.list': {
      output: { keys: string[] }
    }
    'db.pinnedDatabases.toggle': {
      input: { key: string }
      output: { keys: string[]; pinned: boolean }
    }
    'db.ccloud.projects': {
      input: { workspaceId?: string; refresh?: boolean } | undefined
      output: { projects: CCloudProject[] }
    }
    'db.ccloud.config': {
      input: { workspaceId?: string; path?: string; refresh?: boolean } | undefined
      output: CCloudConfigResponse
    }
    'db.ccloud.observe': {
      input: { workspaceId?: string; path?: string; env?: string; refresh?: boolean } | undefined
      output: CCloudConfigResponse
    }
    'db.ccloud.init': {
      input: { workspaceId?: string; path?: string } | undefined
      output: CCloudConfigResponse
    }
    'db.ccloud.resolve': {
      input: { workspaceId?: string; path?: string; refresh?: boolean } | undefined
      output: CCloudResolveResponse
    }
    'db.ccloud.probe': {
      input: { workspaceId?: string; path?: string; env?: string; maxCandidates?: number } | undefined
      output: CCloudProbeResponse
    }
    'db.ccloud.handoff': {
      input: { handoff: unknown; dbKey?: unknown; workspaceId?: string }
      output: CCloudHandoffResponse
    }
    'db.ccloud.sqlAudit': {
      input: CCloudSqlAuditInput
      output: CCloudSqlAuditResult
    }
    'db.ccloud.submitDbChange': {
      input: CCloudSubmitDbChangeInput
      output: CCloudSubmitDbChangeResult
    }
    'db.ccloud.listDbChangePipelines': {
      input: CCloudListDbChangePipelinesInput
      output: CCloudListDbChangePipelinesResult
    }
    'db.workspace.state': {
      input: { workspaceId?: string; refresh?: boolean } | undefined
      output: WorkspaceStateResponse
    }
    'db.session.hydrate': {
      input: {
        workspaceId?: string
        workbenchKey?: string
        connectionId?: string | null
        schema?: string
        surface?: 'navigator' | 'workbench'
      } | undefined
      output: SessionHydrateResponse
    }
    'db.session.save': {
      input: SessionSaveInput
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'db.changed': { connections: ConnectionMeta[]; activeId: string | null; reason?: 'save' | 'delete' | 'active' }
    'db.openIntent': WorkbenchOpenIntent
    'db.pinnedDatabases': { keys: string[] }
    'db.workspaceChanged': { workspaceId?: string; branch?: string; displayName?: string }
  }
}
