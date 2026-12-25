// Shared contract for the DB Studio workbench <-> worker bridge.
export type Engine = 'mysql' | 'postgres' | 'sqlite' | 'ccloud'

/** CCloud quick-query target resolved from a local repository's `.ccloud.yml`. */
export type CCloudConnectionInfo = {
  repoPath: string
  clusterId: number
  resourceId: number
  psdcloudId?: number
  resourceType: string
  env?: string
  repoName?: string
}

export type CCloudApp = {
  appId?: string
  appName?: string
  clusterId?: number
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

export type CCloudConfigResource = {
  resourceType?: string
  clusterId?: number
  resourceId?: number
  name?: string
  identity?: string
  masterHost?: string
  psdcloudId?: number
  teamId?: string
  desc?: string
}

export type CCloudRepoConfig = {
  version?: number
  apps?: CCloudApp[]
  clusters?: CCloudCluster[]
  resources?: Record<string, CCloudConfigResource[]>
}

export type CCloudResourceCandidate = {
  clusterId: number
  resourceId: number
  resourceType: string
  name: string
  masterHost: string
  /** Normalized environment: pro / test / dev / unknown. */
  env: string
  /** Cluster name from `.ccloud.yml` clusters, when available. */
  clusterName?: string
  /** Team id from the resource entry, used with clusterId to link `.ccloud.yml` apps. */
  teamId?: string
  psdcloudId?: number
  production: boolean
  identity?: string
  repoName?: string
  repoPath?: string
}

export type CCloudRankedResource = {
  item: CCloudResourceCandidate
  /** True when the resource belongs to the current workspace project. */
  related: boolean
  score: number
}

export type CCloudEnvironmentGroup = {
  env: string
  projectDatabases: CCloudRankedResource[]
  otherResources: CCloudRankedResource[]
}

/** Local project with a `.ccloud.yml`, listed only when the connection dialog selects CCloud CLI. */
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

/** Refreshed state for the focused workspace, reused by the panel on workspace.changed. */
export type WorkspaceStateResponse = {
  workspaceId?: string
  branch?: string
  displayName?: string
  workbenchPath?: string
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
  /** Extra guard: grid writes need an explicit acknowledgement. */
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
}

export type QueryResponse = { ok: true; result: QueryResult } | { ok: false; error: string; durationMs: number }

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
  | { kind: 'query'; connectionId?: string | null; sql?: string }
  | { kind: 'table'; connectionId?: string | null; schema: string; table: string }
  | { kind: 'ddl'; connectionId?: string | null; schema: string; table: string }

export type WorkbenchOpenIntent = WorkbenchIntent & { id: string; workspaceId?: string }

export type OpenWorkbenchResponse =
  | { ok: true; path: string; workspaceId: string }
  | { ok: false; error: string }

declare module 'orca' {
  interface PluginRequests {
    'db.connections.list': {
      output: { connections: ConnectionMeta[]; activeId: string | null; rowLimit: number }
    }
    'db.connections.test': {
      input: { connection: ConnectionInput; password?: string }
      output: ConnectionTestResponse
    }
    'db.connections.save': {
      input: { connection: ConnectionInput; id?: string; password?: string; clearPassword?: boolean }
      output: { ok: true; connection: ConnectionMeta; reused?: boolean } | { ok: false; error: string }
    }
    'db.connections.delete': {
      input: { id: string }
      output: { connections: ConnectionMeta[]; activeId: string | null }
    }
    'db.connections.active': {
      input: { id: string | null }
      output: { activeId: string | null }
    }
    'db.limit.set': {
      input: { limit: number }
      output: { rowLimit: number }
    }
    'db.schema': {
      input: { connectionId?: string | null; schema?: string }
      output: SchemaResponse | { ok: false; error: string }
    }
    'db.query': {
      input: { connectionId?: string | null; sql: string; schema?: string; limit?: number }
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
      }
      output: QueryResponse
    }
    'db.ddl': {
      input: { connectionId?: string | null; schema: string; table: string }
      output: DdlResponse
    }
    'db.tableMeta': {
      input: { connectionId?: string | null; schema: string; table: string }
      output: TableDetailsResponse
    }
    'db.openWorkbench': {
      input: { intent?: WorkbenchIntent; workspaceId?: string }
      output: OpenWorkbenchResponse
    }
    'db.takeOpenIntent': {
      input: { workspaceId?: string } | undefined
      output: WorkbenchOpenIntent | null
    }
    'db.ackOpenIntent': {
      input: { id: string; workspaceId?: string }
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
      input: { workspaceId?: string } | undefined
      output: { file: unknown }
    }
    'db.workbench.save': {
      input: { file: unknown; workspaceId?: string }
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
      input: { workspaceId?: string } | undefined
      output: { projects: CCloudProject[] }
    }
    'db.ccloud.config': {
      input: { workspaceId?: string; path?: string } | undefined
      output: CCloudConfigResponse
    }
    'db.ccloud.init': {
      input: { workspaceId?: string; path?: string } | undefined
      output: CCloudConfigResponse
    }
    'db.ccloud.resolve': {
      input: { workspaceId?: string; path?: string } | undefined
      output: CCloudResolveResponse
    }
    'db.workspace.state': {
      input: { workspaceId?: string } | undefined
      output: WorkspaceStateResponse
    }
  }

  interface PluginPanelEvents {
    'db.changed': { connections: ConnectionMeta[]; activeId: string | null }
    'db.openIntent': WorkbenchOpenIntent
    'db.pinnedDatabases': { keys: string[] }
    'db.workspaceChanged': { workspaceId?: string; branch?: string; displayName?: string; workbenchPath?: string }
  }
}
