// DB Studio workbench: one HTML/JS app for the sidebar panel and the .dbstudio editor tab.
// All database access goes through orca.plugin.request to the trusted worker.
import './styles.css'
import { createEditor, syncOrcaTypography, watchOrcaTypography, type EditorHandle } from './editor'
import {
  attr, ccloudEnvColorToken, ccloudEnvTone, ccloudGroupEnvTone, ccloudProjectHint, ccloudTieredResources, copyText,
  defaultCCloudProjectId, esc, mergeColumnInfoLists, parseFilter, request, saveFile, shapeResult, toast, uid, toCsv,
  toJson, toSqlInserts, parseCsv, parseJsonRows
} from './util'
import { extractCCloudHandoffFromDocument } from '../connections'
import {
  CREATE_INDEX_REMINDER,
  containsCreateIndexStatement,
  detectWriteSqlStatement,
  isCCloudProEnvironment,
  isEligibleDbChangeEngine,
  sanitizeExternalUrl,
  validateDbChangeSubmission
} from '../ccloud-sql'
import type {
  CachedTabSnapshot, Cell, CCloudConfigResponse, CCloudDbChangePipelineItem, CCloudDbChangeRoutingMeta,
  CCloudProject, CCloudRankedResource, CCloudResourceCandidate, CCloudSqlAuditResult, CCloudSubmitDbChangeResult,
  ColumnInfo, ConnectionMeta, Engine, FilterSpec, QueryHistoryEntry, QueryResult, RowEdit, SchemaObjects,
  SessionHydrateResponse, SortSpec, TableDetails, TableIndexInfo, TableInfo, WorkbenchFileDocument,
  WorkbenchIntent, WorkbenchOpenIntent, WorkspaceUiSnapshot
} from '../protocol'

type FormDraft = {
  engine: Engine
  name: string
  group: string
  color: string
  host: string
  port: string
  database: string
  username: string
  password: string
  sqlitePath: string
  ccloudProject: string
  ccloudEnv: string
  ccloudDbFilter: string
  ccloudResource: string
  readOnly: boolean
  pinned: boolean
  production: boolean
}

type DraftRow = {
  tempId: string
  kind: 'insert' | 'update'
  key: Record<string, Cell>
  values: Record<string, Cell>
}

type BaseTab = {
  id: string
  title: string
  connectionId: string | null
  result: QueryResult | null
  error: string | null
  sort: SortSpec[]
  filters: Record<string, string>
  running: boolean
  loadId: number
  selected: { row: number; col: number } | null
}
type CCloudDbChangeState = {
  expanded: boolean
  sql: string
  needDbaApproval: boolean
  needVerify: boolean
  verifyStep: string
  auditing: boolean
  auditResult: CCloudSqlAuditResult | null
  submitting: boolean
  submitResult: CCloudSubmitDbChangeResult | null
  uncertainLocked: boolean
  checkedAfterLock: boolean
  loadingPipelines: boolean
  pipelines: CCloudDbChangePipelineItem[]
  pipelinesError: string | null
  pipelinesLoaded: boolean
  routingMeta: CCloudDbChangeRoutingMeta | null
}

type QueryTab = BaseTab & {
  kind: 'query'
  sql: string
  schema: string
  schemas: string[]
  tables: TableInfo[]
  rawResult: QueryResult | null
  dbChange?: CCloudDbChangeState
}
type TableTab = BaseTab & {
  kind: 'table'
  schema: string
  table: string
  columns: ColumnInfo[]
  offset: number
  offsetStack: number[]
  pageSize: number
  drafts: Map<string, DraftRow>
  deleted: Set<string>
  nextTemp: number
}
type Tab = QueryTab | TableTab

type ConnSchemaState = {
  schemas: string[]
  activeSchema: string
  tables: TableInfo[]
  objects: SchemaObjects
  loading: boolean
  error?: string
}

type Dialog =
  | {
      kind: 'connection'
      id?: string
      draft: FormDraft
      notice?: string
      ccloudConfig?: CCloudConfigResponse
      ccloudProjects?: CCloudProject[]
      ccloudLoading?: boolean
      ccloudObserving?: boolean
      ccloudObserveNote?: string
      ccloudProbing?: boolean
      userPickedProject?: boolean
      configLoadToken?: number
      workspaceNotice?: { workspaceId: string; name: string; path: string }
    }
  | { kind: 'history' }
  | { kind: 'ddl'; schema: string; table: string; connectionId: string | null; text: string; loading: boolean }
  | { kind: 'export'; tabId: string; format: 'csv' | 'json' | 'sql' }
  | { kind: 'import'; tabId: string; text: string; columns: string[]; rows: Cell[][]; message: string }
  | { kind: 'transfer'; tabId: string; target: string; targetTable: string; targetTables: TableInfo[]; loading: boolean; message: string }
  | { kind: 'confirm'; title: string; message: string; sql?: string[]; confirmText: string }
  | {
      kind: 'ccloud-db-change-confirm'
      tabId: string
      connectionId: string
      targetSummary: string
      isPro: boolean
      sql: string
      needDbaApproval: boolean
      needVerify: boolean
      verifyStep: string
      auditSummary: string | null
      auditPassed: boolean | null
      acknowledged: boolean
    }
  | { kind: 'value'; title: string; value: string }
  | { kind: 'about' }

type State = {
  connections: ConnectionMeta[]
  activeId: string | null
  rowLimit: number
  schemasByConn: Record<string, ConnSchemaState>
  tabs: Tab[]
  activeTabId: string | null
  history: QueryHistoryEntry[]
  expanded: Set<string>
  search: string
  sidebarCollapsed: boolean
  splitSidebar: number
  splitPane: number
  dialog: Dialog | null
  busy: boolean
  bootLoading: string | null
  editorMode: boolean
  selectedTable: { schema: string; table: string; connectionId: string | null } | null
  tableDetails: Record<string, TableDetails>
  tableDetailsLoading: Set<string>
  tableDetailsErrors: Record<string, string>
  pinnedDatabases: Set<string>
}

type WorkbenchFile = WorkbenchFileDocument

type WorkbenchScope = {
  workbenchKey: string
  connectionId: string
  schema: string
  label: string
  engine?: Engine
}

const EMPTY_OBJECTS: SchemaObjects = { procedures: [], functions: [], triggers: [], events: [] }

const DEFAULT_DRAFT: FormDraft = {
  engine: 'sqlite', name: '', group: '', color: 'accent', host: 'localhost', port: '3306',
  database: '', username: '', password: '', sqlitePath: '',
  ccloudProject: '', ccloudEnv: 'non-pro', ccloudDbFilter: '', ccloudResource: '',
  readOnly: false, pinned: false, production: false
}

const state: State = {
  connections: [], activeId: null, rowLimit: 200,
  schemasByConn: {}, tabs: [], activeTabId: null,
  history: [], expanded: new Set(), search: '', sidebarCollapsed: false,
  splitSidebar: 268, splitPane: 0.42, dialog: null, busy: false, bootLoading: null, editorMode: false, selectedTable: null,
  tableDetails: {}, tableDetailsLoading: new Set(), tableDetailsErrors: {},
  pinnedDatabases: new Set()
}

const IS_NAVIGATOR = (globalThis as { __DB_MODE__?: string }).__DB_MODE__ === 'navigator'
const editors = new Map<string, EditorHandle>()
let persist: ((value: WorkbenchFile, immediate?: boolean) => void) | null = null
let pendingWorkbench: WorkbenchFile | null = null
let pendingWorkbenchWorkspaceId = ''
let pendingWorkbenchKey = ''
let saveTimer = 0
let sessionSaveTimer = 0
let pendingSessionWorkspaceId = ''
let pendingSessionWorkbenchKey = ''
let confirmAction: (() => void) | null = null
let uiReady = false
let frameWorkspaceId = ''
let workbenchScope: WorkbenchScope | null = null
let lastIntentId = ''
let workspaceSwitchTimer = 0
let workspaceLoadToken = 0
const schemaLoadTokens = new Map<string, number>()
const inFlightSchemaLoads = new Map<string, Promise<void>>()
const queuedIntents: WorkbenchOpenIntent[] = []

function activeWorkbenchKey(): string {
  if (workbenchScope?.workbenchKey) return workbenchScope.workbenchKey
  return frameWorkspaceId ? `legacy:${frameWorkspaceId}` : 'legacy:default'
}

function isSingleDbMeta(meta: ConnectionMeta): boolean {
  if (meta.engine === 'sqlite') return true
  if (meta.engine === 'ccloud') return (meta.ccloud?.resourceType ?? '').toLowerCase() !== 'postgresql'
  if (meta.engine === 'mysql' && Boolean(meta.database?.trim())) return true
  return false
}

function emptySchemaState(): ConnSchemaState {
  return { schemas: [], activeSchema: '', tables: [], objects: { ...EMPTY_OBJECTS }, loading: false }
}

function schemaStateFor(connectionId: string | null | undefined): ConnSchemaState {
  if (!connectionId) return emptySchemaState()
  return state.schemasByConn[connectionId] ?? emptySchemaState()
}

function activeSchemaState(): ConnSchemaState {
  return schemaStateFor(state.activeId)
}

function q<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id) as T | null
  if (!element) throw new Error(`Missing element #${id}`)
  return element
}

function activeTab(): Tab | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId) ?? null
}

function activeConnection(): ConnectionMeta | null {
  return state.connections.find((connection) => connection.id === state.activeId) ?? null
}

function connectionFor(tab: Tab): ConnectionMeta | null {
  return state.connections.find((connection) => connection.id === tab.connectionId) ?? null
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tableKey(schema: string, name: string): string {
  return `${schema}.${name}`
}

function sortIndicator(sort: SortSpec[], column: string): string {
  const found = sort.find((item) => item.column === column)
  return found ? (found.dir === 'asc' ? '▲' : '▼') : ''
}

function loadingHtml(label: string, detail?: string): string {
  return `
    <div class="loading-state" role="status" aria-live="polite">
      <div class="loading-spinner" aria-hidden="true"></div>
      <div class="loading-copy">
        <div class="loading-label">${esc(label)}</div>
        ${detail ? `<div class="loading-detail">${esc(detail)}</div>` : ''}
      </div>
      <div class="loading-skeleton" aria-hidden="true">
        <div class="loading-skeleton-row"></div><div class="loading-skeleton-row"></div>
        <div class="loading-skeleton-row"></div><div class="loading-skeleton-row"></div>
        <div class="loading-skeleton-row"></div>
      </div>
    </div>`
}

function tableLoadingLabel(schema: string, table: string): string {
  return `正在加载 ${schema}.${table} 的数据…`
}

function tabLoadingLabel(tab: Tab): string {
  return tab.kind === 'table'
    ? tableLoadingLabel(tab.schema, tab.table)
    : '正在执行查询…'
}

function intentLoadingLabel(intent: WorkbenchOpenIntent): string {
  if (intent.kind === 'table') return tableLoadingLabel(intent.schema, intent.table)
  if (intent.kind === 'ddl') return `正在加载 ${intent.schema}.${intent.table} 的 DDL…`
  return '正在初始化工作台…'
}

function ccloudResourceKey(item: CCloudResourceCandidate): string {
  return `${item.clusterId}:${item.resourceId}:${item.psdcloudId ?? ''}:${item.resourceType}`
}

function ccloudTieredForDraft(draft: FormDraft, config: CCloudConfigResponse | null) {
  return ccloudTieredResources(
    config,
    draft.ccloudEnv || 'non-pro',
    config?.name ?? '',
    config?.appNames ?? [],
    draft.ccloudDbFilter
  )
}

function ccloudSelectedResource(draft: FormDraft, config: CCloudConfigResponse | null): CCloudResourceCandidate | null {
  const { recommended, others } = ccloudTieredForDraft(draft, config)
  const all = [...recommended, ...others]
  return all.find((entry) => ccloudResourceKey(entry.item) === draft.ccloudResource)?.item
    ?? recommended.find((entry) => !entry.item.production)?.item
    ?? all.find((entry) => !entry.item.production)?.item
    ?? all[0]?.item ?? null
}

function draftFrom(meta: ConnectionMeta): FormDraft {
  return {
    engine: meta.engine,
    name: meta.name,
    group: meta.group ?? '',
    color: meta.color ?? 'accent',
    host: meta.host ?? 'localhost',
    port: String(meta.port ?? (meta.engine === 'postgres' ? 5432 : 3306)),
    database: meta.database ?? '',
    username: meta.username ?? '',
    password: '',
    sqlitePath: meta.sqlitePath ?? '',
    ccloudProject: '',
    ccloudEnv: meta.ccloud?.env ?? 'non-pro',
    ccloudDbFilter: '',
    ccloudResource: meta.ccloud
      ? `${meta.ccloud.clusterId}:${meta.ccloud.resourceId}:${meta.ccloud.psdcloudId ?? ''}:${meta.ccloud.resourceType}`
      : '',
    readOnly: meta.readOnly,
    pinned: meta.pinned === true,
    production: meta.production === true
  }
}

function buildConnectionInput(draft: FormDraft, ccloudConfig: CCloudConfigResponse | null = null) {
  if (draft.engine === 'ccloud') {
    const resource = ccloudSelectedResource(draft, ccloudConfig)
    if (!ccloudConfig || !resource) throw new Error('请先选择项目，并在其 .ccloud.yml 中选择一个数据库')
    const env = resource.env || 'unknown'
    const envColor = ccloudEnvColorToken(env)
    return {
      engine: 'ccloud' as const,
      name: draft.name.trim() || resource.name,
      color: draft.color === DEFAULT_DRAFT.color ? envColor : draft.color,
      readOnly: true,
      pinned: draft.pinned,
      production: Boolean(resource.production || env === 'pro'),
      ...(draft.group.trim() ? { group: draft.group } : { group: `CCloud · ${env}` }),
      host: resource.masterHost,
      database: resource.identity?.trim() || resource.name,
      ccloud: {
        repoPath: ccloudConfig.path,
        clusterId: resource.clusterId,
        resourceId: resource.resourceId,
        ...(resource.psdcloudId ? { psdcloudId: resource.psdcloudId } : {}),
        resourceType: resource.resourceType,
        engine: resource.resourceType,
        env,
        ...(resource.production || env === 'pro' ? { isPro: true } : {}),
        repoName: ccloudConfig.name,
        ...(resource.appId ? { appId: resource.appId } : {}),
        ...(resource.appName ? { appName: resource.appName } : {}),
        ...(resource.clusterName ? { clusterName: resource.clusterName } : {}),
        ...(resource.teamId ? { teamId: resource.teamId } : {}),
        database: resource.identity?.trim() || resource.name
      }
    }
  }
  const port = draft.port.trim() === '' ? undefined : Number(draft.port)
  return {
    engine: draft.engine,
    name: draft.name,
    color: draft.color,
    readOnly: draft.readOnly,
    pinned: draft.pinned,
    production: draft.production,
    ...(draft.group.trim() ? { group: draft.group } : {}),
    ...(draft.engine === 'sqlite'
      ? { sqlitePath: draft.sqlitePath }
      : { host: draft.host, ...(port !== undefined ? { port } : {}), database: draft.database, username: draft.username })
  }
}

function workbenchFile(): WorkbenchFile {
  const ddlMeta = state.dialog?.kind === 'ddl'
    ? { schema: state.dialog.schema, table: state.dialog.table, connectionId: state.dialog.connectionId }
    : null
  return {
    version: workbenchScope ? 2 : 1,
    ...(workbenchScope
      ? {
          workbenchKey: workbenchScope.workbenchKey,
          connectionId: workbenchScope.connectionId,
          ...(workbenchScope.schema ? { schema: workbenchScope.schema } : {}),
          label: workbenchScope.label,
          ...(workbenchScope.engine ? { engine: workbenchScope.engine } : {})
        }
      : {}),
    tabs: state.tabs.map((tab) => ({
      id: tab.id,
      kind: tab.kind,
      title: tab.title,
      connectionId: tab.connectionId,
      ...(tab.kind === 'query'
        ? { sql: tab.sql, schema: tab.schema }
        : { schema: tab.schema, table: tab.table, offset: tab.offset, pageSize: tab.pageSize }),
      sort: tab.sort,
      filters: tab.filters
    })),
    activeTabId: state.activeTabId,
    rowLimit: state.rowLimit,
    ddlDialog: ddlMeta
  }
}

function persistNow(immediate = true): void {
  if (persist) persist(workbenchFile(), immediate)
  if (immediate) void flushSessionSave()
  else scheduleSessionSave()
}

function serializeTabsForSession(): CachedTabSnapshot[] {
  return state.tabs.map((tab) => {
    const base: CachedTabSnapshot = {
      id: tab.id,
      kind: tab.kind,
      title: tab.title,
      connectionId: tab.connectionId,
      result: tab.result,
      error: tab.error,
      sort: tab.sort,
      filters: tab.filters,
      selected: tab.selected
    }
    if (tab.kind === 'query') {
      return {
        ...base,
        sql: tab.sql,
        schema: tab.schema,
        schemas: tab.schemas,
        tables: tab.tables,
        // Avoid doubling IPC payload size when rawResult is identical to result.
        ...(tab.rawResult && tab.rawResult !== tab.result ? { rawResult: tab.rawResult } : {})
      }
    }
    return {
      ...base,
      schema: tab.schema,
      table: tab.table,
      columns: tab.columns,
      offset: tab.offset,
      offsetStack: tab.offsetStack,
      pageSize: tab.pageSize
    }
  })
}

function buildSessionPatch(): Partial<Omit<WorkspaceUiSnapshot, 'version' | 'workspaceId' | 'updatedAt'>> {
  if (IS_NAVIGATOR) {
    return {
      activeId: state.activeId,
      expanded: [...state.expanded],
      search: state.search,
      selectedTable: state.selectedTable
    }
  }
  const ddlDialog = state.dialog?.kind === 'ddl' && !state.dialog.loading
    ? {
        schema: state.dialog.schema,
        table: state.dialog.table,
        text: state.dialog.text,
        connectionId: state.dialog.connectionId
      }
    : null
  return {
    activeId: state.activeId,
    tabs: serializeTabsForSession(),
    activeTabId: state.activeTabId,
    rowLimit: state.rowLimit,
    selectedTable: state.selectedTable,
    sidebarCollapsed: state.sidebarCollapsed,
    splitSidebar: state.splitSidebar,
    splitPane: state.splitPane,
    ddlDialog
  }
}

function scheduleSessionSave(): void {
  if (!uiReady) return
  pendingSessionWorkspaceId = frameWorkspaceId
  pendingSessionWorkbenchKey = IS_NAVIGATOR ? '' : activeWorkbenchKey()
  if (sessionSaveTimer) window.clearTimeout(sessionSaveTimer)
  sessionSaveTimer = window.setTimeout(() => {
    sessionSaveTimer = 0
    const ws = pendingSessionWorkspaceId || frameWorkspaceId
    const wbKey = pendingSessionWorkbenchKey || (IS_NAVIGATOR ? '' : activeWorkbenchKey())
    pendingSessionWorkspaceId = ''
    pendingSessionWorkbenchKey = ''
    void request('db.session.save', {
      ...(ws ? { workspaceId: ws } : {}),
      ...(wbKey ? { workbenchKey: wbKey } : {}),
      surface: IS_NAVIGATOR ? 'navigator' : 'workbench',
      patch: buildSessionPatch()
    }).catch(() => {})
  }, 120)
}

async function flushSessionSave(workspaceIdOverride?: string, workbenchKeyOverride?: string): Promise<void> {
  if (sessionSaveTimer) {
    window.clearTimeout(sessionSaveTimer)
    sessionSaveTimer = 0
  }
  if (!uiReady) return
  const ws = workspaceIdOverride || pendingSessionWorkspaceId || frameWorkspaceId
  const wbKey = IS_NAVIGATOR ? '' : (workbenchKeyOverride || pendingSessionWorkbenchKey || activeWorkbenchKey())
  pendingSessionWorkspaceId = ''
  pendingSessionWorkbenchKey = ''
  try {
    await request('db.session.save', {
      ...(ws ? { workspaceId: ws } : {}),
      ...(wbKey ? { workbenchKey: wbKey } : {}),
      surface: IS_NAVIGATOR ? 'navigator' : 'workbench',
      patch: buildSessionPatch()
    })
  } catch { /* best-effort */ }
}

/** Cancels any pending debounced save and immediately flushes workbench metadata to plugin storage. */
async function flushWorkbenchSave(workspaceIdOverride?: string, workbenchKeyOverride?: string): Promise<void> {
  if (saveTimer) {
    window.clearTimeout(saveTimer)
    saveTimer = 0
  }
  if (IS_NAVIGATOR || !persist) return
  const targetWs = workspaceIdOverride || pendingWorkbenchWorkspaceId || frameWorkspaceId
  const targetWbKey = workbenchKeyOverride || pendingWorkbenchKey || activeWorkbenchKey()
  const snapshot = pendingWorkbench ?? (uiReady && state.tabs.length > 0 ? workbenchFile() : null)
  pendingWorkbench = null
  pendingWorkbenchWorkspaceId = ''
  pendingWorkbenchKey = ''
  if (!snapshot) return
  try {
    await request('db.workbench.save', {
      file: snapshot as unknown,
      ...(targetWs ? { workspaceId: targetWs } : {}),
      ...(targetWbKey ? { workbenchKey: targetWbKey } : {})
    })
  } catch { /* best-effort flush */ }
}

function applyHydratedSchemasAndDetails(hydrated: SessionHydrateResponse): void {
  const nextSchemas: Record<string, ConnSchemaState> = {}
  for (const [connId, snap] of Object.entries(hydrated.schemasByConn ?? {})) {
    nextSchemas[connId] = {
      schemas: [...snap.schemas],
      activeSchema: snap.activeSchema,
      tables: [...snap.tables],
      objects: snap.objects ? { ...snap.objects } : { ...EMPTY_OBJECTS },
      loading: false
    }
  }
  state.schemasByConn = nextSchemas
  state.tableDetails = { ...(hydrated.tableDetails ?? {}) }
  state.tableDetailsErrors = {}
}

function applyCachedTabs(cachedTabs: CachedTabSnapshot[], activeTabId?: string | null): void {
  for (const handle of editors.values()) handle.destroy()
  editors.clear()
  state.tabs = cachedTabs.map((saved) => {
    const connId = saved.connectionId ?? state.activeId
    const connSchema = schemaStateFor(connId)
    const base: BaseTab = {
      id: saved.id,
      title: saved.title,
      connectionId: connId,
      result: saved.result ?? null,
      error: saved.error ?? null,
      sort: saved.sort ?? [],
      filters: saved.filters ?? {},
      running: false,
      loadId: 0,
      selected: saved.selected ?? null
    }
    if (saved.kind === 'query') {
      const schema = saved.schema ?? connSchema.activeSchema ?? ''
      const schemas = saved.schemas?.length ? [...saved.schemas] : [...connSchema.schemas]
      const tables = saved.tables?.length
        ? [...saved.tables]
        : (schema && schema === connSchema.activeSchema ? [...connSchema.tables] : [])
      return {
        ...base,
        kind: 'query',
        sql: saved.sql ?? 'SELECT 1;',
        schema,
        schemas,
        tables,
        rawResult: saved.rawResult ?? saved.result ?? null
      }
    }
    const schema = saved.schema ?? ''
    const table = saved.table ?? ''
    const info = connSchema.tables.find((item) => item.schema === schema && item.name === table)
    return {
      ...base,
      kind: 'table',
      schema,
      table,
      columns: saved.columns?.length ? [...saved.columns] : (info?.columns ?? []),
      offset: saved.offset ?? 0,
      offsetStack: saved.offsetStack ? [...saved.offsetStack] : [],
      pageSize: saved.pageSize ?? 100,
      drafts: new Map(),
      deleted: new Set(),
      nextTemp: 1
    }
  })
  state.activeTabId = activeTabId && state.tabs.some((tab) => tab.id === activeTabId)
    ? activeTabId
    : (state.tabs[0]?.id ?? null)
}

function ensureDefaultExpandedForConnection(connectionId: string | null): void {
  if (!connectionId) return
  const conn = state.connections.find((c) => c.id === connectionId)
  const connSchema = state.schemasByConn[connectionId]
  if (!conn) return
  state.expanded.add(`g:${conn.group || '默认分组'}`)
  state.expanded.add(`c:${conn.id}`)
  if (connSchema?.activeSchema) {
    state.expanded.add(`s:${conn.id}:${connSchema.activeSchema}`)
    const tableCount = connSchema.tables.filter((table) => table.kind === 'table').length
    const viewCount = connSchema.tables.filter((table) => table.kind === 'view').length
    if (tableCount <= 50) state.expanded.add(`dc:${conn.id}:${connSchema.activeSchema}:tables`)
    if (viewCount > 0 && viewCount <= 20) state.expanded.add(`dc:${conn.id}:${connSchema.activeSchema}:views`)
  }
}

// ---------------------------------------------------------------- boot & workspace sync ----------------------------------------------------------------

async function readWorkspaceId(): Promise<string> {
  try {
    const context = await orca.host.call('workspace.readContext', undefined)
    if (context?.workspaceId) return context.workspaceId
  } catch { /* fall through */ }
  return ''
}

async function readEditorDocumentRaw(): Promise<Record<string, unknown> | null> {
  const editorDocument = orca.document ?? null
  if (!editorDocument || typeof editorDocument.get !== 'function') return null
  try {
    const doc = await editorDocument.get()
    if (doc.content.kind === 'text') {
      return safeParseRaw(doc.content.text)
    }
  } catch { /* no document content */ }
  return null
}

function scopeFromWorkbenchFile(doc: WorkbenchFile | null): WorkbenchScope | null {
  if (!doc || typeof doc.workbenchKey !== 'string' || !doc.workbenchKey.trim()) return null
  if (!doc.connectionId || typeof doc.connectionId !== 'string') return null
  return {
    workbenchKey: doc.workbenchKey.trim(),
    connectionId: doc.connectionId,
    schema: typeof doc.schema === 'string' ? doc.schema : '',
    label: typeof doc.label === 'string' && doc.label.trim() ? doc.label.trim() : (doc.schema || doc.connectionId),
    ...(doc.engine ? { engine: doc.engine } : {})
  }
}

async function resolveDocumentWorkbenchScope(
  rawDoc: Record<string, unknown> | null
): Promise<{
  scope: WorkbenchScope | null
  doc: WorkbenchFile
  handoffError?: string
  fromHandoff?: boolean
}> {
  const extracted = extractCCloudHandoffFromDocument(rawDoc)
  if (extracted.present) {
    if (!extracted.ok) {
      return { scope: null, doc: emptyFile(), handoffError: extracted.error, fromHandoff: true }
    }
    try {
      const answer = await request('db.ccloud.handoff', {
        handoff: extracted.handoff,
        ...(extracted.dbKey ? { dbKey: extracted.dbKey } : {}),
        ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
      })
      if (!answer.ok) {
        return { scope: null, doc: emptyFile(), handoffError: answer.error, fromHandoff: true }
      }
      return {
        scope: {
          workbenchKey: answer.workbenchKey,
          connectionId: answer.connection.id,
          schema: answer.schema,
          label: answer.label,
          engine: answer.connection.engine
        },
        doc: normalizeWorkbench(rawDoc),
        fromHandoff: true
      }
    } catch (error) {
      return { scope: null, doc: emptyFile(), handoffError: message(error), fromHandoff: true }
    }
  }
  const normalized = normalizeWorkbench(rawDoc)
  return { scope: scopeFromWorkbenchFile(normalized), doc: normalized }
}

/** Guarantees no open table tab is ever left blank ("无数据") after warm or cold remount. */
function ensureOpenTabsHydrated(): void {
  for (const tab of state.tabs) {
    if (tab.kind === 'table' && !tab.result && !tab.error && !tab.running) {
      if (tab.connectionId && state.connections.some((c) => c.id === tab.connectionId)) {
        void loadTable(tab, tab.offset)
      }
    } else if (tab.kind === 'query' && tab.connectionId) {
      const connSchema = schemaStateFor(tab.connectionId)
      if (!tab.tables?.length && connSchema.tables.length && (!tab.schema || tab.schema === connSchema.activeSchema)) {
        tab.tables = [...connSchema.tables]
        tab.schemas = [...connSchema.schemas]
      } else if (!tab.tables?.length && tab.id === state.activeTabId) {
        void loadQueryTabContext(tab, tab.schema || connSchema.activeSchema || undefined)
      }
    }
  }
}

function scheduleWorkspaceSwitch(nextId: string): void {
  // Per-DB workbench tabs are bound strictly to their database — never switch or clear them on git workspace switch!
  if (!IS_NAVIGATOR && workbenchScope) return
  if (!nextId || nextId === frameWorkspaceId) return
  if (workspaceSwitchTimer) window.clearTimeout(workspaceSwitchTimer)
  workspaceSwitchTimer = window.setTimeout(() => {
    workspaceSwitchTimer = 0
    void switchWorkspace(nextId)
  }, 100)
}

/** Auto-refresh workspace-bound connection, sidebar view and legacy workbench tabs on real project switch (reusing worker cache when warm). */
async function switchWorkspace(nextId: string): Promise<void> {
  if (!IS_NAVIGATOR && workbenchScope) return
  if (!nextId || nextId === frameWorkspaceId) return
  const prevWorkspaceId = frameWorkspaceId
  const prevWbKey = IS_NAVIGATOR ? '' : activeWorkbenchKey()
  if (uiReady) {
    await flushSessionSave(prevWorkspaceId, prevWbKey)
    if (!IS_NAVIGATOR) await flushWorkbenchSave(prevWorkspaceId, prevWbKey)
  }
  frameWorkspaceId = nextId
  const token = ++workspaceLoadToken
  const scope = { workspaceId: nextId }
  try {
    const hydrated = await request('db.session.hydrate', {
      workspaceId: nextId,
      ...(!IS_NAVIGATOR ? { workbenchKey: activeWorkbenchKey() } : {}),
      surface: IS_NAVIGATOR ? 'navigator' : 'workbench'
    })
    if (token !== workspaceLoadToken) return
    state.connections = hydrated.connections
    state.rowLimit = hydrated.rowLimit
    state.pinnedDatabases = new Set(hydrated.pinnedDatabases)
    state.history = hydrated.history
    state.activeId = hydrated.activeId
    applyHydratedSchemasAndDetails(hydrated)

    if (hydrated.ui?.expanded) {
      state.expanded = new Set(hydrated.ui.expanded)
    } else {
      ensureDefaultExpandedForConnection(state.activeId)
    }
    if (hydrated.ui?.search !== undefined) {
      state.search = hydrated.ui.search
      const searchEl = document.getElementById('tree-search') as HTMLInputElement | null
      if (searchEl) searchEl.value = state.search
    }
    state.selectedTable = hydrated.ui?.selectedTable ?? null

    if (uiReady && state.activeId && !state.schemasByConn[state.activeId]?.schemas.length) {
      void loadSchemaForConnection(state.activeId)
    }

    const dialog = state.dialog
    if (dialog?.kind === 'connection' && dialog.draft.engine === 'ccloud') {
      const snapshot = await request('db.workspace.state', scope)
      if (token !== workspaceLoadToken || state.dialog !== dialog) return
      dialog.ccloudProjects = snapshot.ccloudProjects
      if (!dialog.userPickedProject) {
        const defaultId = defaultCCloudProjectId(nextId, snapshot.ccloudProjects)
        dialog.draft.ccloudProject = defaultId
        dialog.draft.ccloudEnv = 'non-pro'
        dialog.draft.ccloudDbFilter = ''
        dialog.draft.ccloudResource = ''
        dialog.ccloudConfig = defaultId ? snapshot.ccloudConfig : undefined
        dialog.workspaceNotice = undefined
      } else if (snapshot.ccloudConfig.path) {
        const nextProject = snapshot.ccloudProjects.find((p) => p.id === nextId || p.path === snapshot.ccloudConfig.path)
        if (nextProject && nextProject.id !== dialog.draft.ccloudProject) {
          dialog.workspaceNotice = { workspaceId: nextProject.id, name: nextProject.name, path: nextProject.path }
        } else {
          dialog.workspaceNotice = undefined
        }
      }
    }

    if (!IS_NAVIGATOR && uiReady) {
      if (hydrated.ui?.tabs && hydrated.ui.tabs.length > 0) {
        applyCachedTabs(hydrated.ui.tabs, hydrated.ui.activeTabId)
        if (hydrated.ui.ddlDialog) {
          state.dialog = { kind: 'ddl', ...hydrated.ui.ddlDialog, loading: false }
        } else if (state.dialog?.kind === 'ddl') {
          state.dialog = null
        }
        ensureOpenTabsHydrated()
      } else {
        applyWorkbenchFile(hydrated.workbenchFile ? normalizeWorkbench(hydrated.workbenchFile) : emptyFile())
        if (state.tabs.length === 0) newQuery()
        else ensureOpenTabsHydrated()
      }
    }
    renderAll()
  } catch { /* best-effort */ }
}

async function boot(): Promise<void> {
  watchOrcaTypography()
  renderShell()
  bindEvents()
  state.editorMode = Boolean(orca.document)
  if (!IS_NAVIGATOR && window.innerWidth < 620) state.sidebarCollapsed = true
  applyLayout()

  // Resolve frameWorkspaceId AND customEditor document identity BEFORE hydrating or subscribing
  // so every per-DB .dbstudio tab (including CCloud Hub handoffs) hydrates its exact isolated database immediately!
  const [wsId, initialRawDoc] = await Promise.all([
    readWorkspaceId(),
    IS_NAVIGATOR ? Promise.resolve(null) : readEditorDocumentRaw()
  ])
  frameWorkspaceId = wsId
  let initialDoc: WorkbenchFile | null = null
  let initialHandoffError: string | undefined
  if (!IS_NAVIGATOR) {
    const resolvedDoc = await resolveDocumentWorkbenchScope(initialRawDoc)
    workbenchScope = resolvedDoc.scope
    initialDoc = resolvedDoc.doc
    initialHandoffError = resolvedDoc.handoffError
  } else {
    workbenchScope = null
  }

  orca.on('theme', () => {
    void syncOrcaTypography()
    q('app').dataset.theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light'
    renderAll()
  })
  orca.plugin.on('db.changed', ({ connections, activeId, reason }) => {
    const prevActive = state.activeId
    const prevIds = new Set(state.connections.map((c) => c.id))
    state.connections = connections
    const ids = new Set(connections.map((c) => c.id))
    if (reason === 'save') {
      for (const conn of connections) {
        if (!prevIds.has(conn.id)) {
          state.expanded.add(`g:${conn.group || '默认分组'}`)
        }
      }
    }
    // Prune schema/detail caches for deleted connections.
    for (const key of Object.keys(state.schemasByConn)) {
      if (!ids.has(key)) delete state.schemasByConn[key]
    }
    for (const key of Object.keys(state.tableDetails)) {
      const connId = key.split(':')[0] ?? ''
      if (connId && !ids.has(connId)) delete state.tableDetails[key]
    }
    if (state.selectedTable?.connectionId && !ids.has(state.selectedTable.connectionId)) {
      state.selectedTable = null
    }
    // Scoped per-DB workbench stays pinned strictly to its own database (never switched by another DB!).
    if (!IS_NAVIGATOR && workbenchScope) {
      state.activeId = ids.has(workbenchScope.connectionId) ? workbenchScope.connectionId : null
      if (uiReady) renderAll()
      return
    }
    const activeChanged = activeId !== prevActive
    state.activeId = activeId
    // Bind unattached empty query tabs when a new connection is saved/activated.
    if (reason !== 'delete' && activeId) {
      for (const tab of state.tabs) {
        if (tab.kind === 'query' && !tab.connectionId) {
          tab.connectionId = activeId
        }
      }
    }
    // Deleting a connection MUST NEVER auto-load/query another database!
    if (reason === 'delete') {
      if (uiReady) {
        renderAll()
        scheduleSessionSave()
      }
      return
    }
    if (uiReady && activeId && (activeChanged || !state.schemasByConn[activeId]?.schemas.length)) {
      void loadSchemaForConnection(activeId)
    } else if (uiReady) {
      renderAll()
    }
    if (uiReady) scheduleSessionSave()
  })
  orca.plugin.on('db.pinnedDatabases', ({ keys }) => {
    state.pinnedDatabases = new Set(keys)
    renderSidebar()
  })

  // Listen to BOTH worker broadcasts AND direct host frame events (strictly deduplicated by workspaceId).
  orca.plugin.on('db.workspaceChanged', (event) => {
    const nextId = event.workspaceId ?? ''
    if (nextId && nextId !== frameWorkspaceId) scheduleWorkspaceSwitch(nextId)
  })
  try {
    orca.on('workspace.changed', (payload) => {
      const nextId = payload?.context?.workspaceId ?? ''
      if (nextId && nextId !== frameWorkspaceId) scheduleWorkspaceSwitch(nextId)
    })
  } catch { /* older host or capability unavailable */ }

  // If Orca reuses an editor frame for a different .dbstudio document (or replays a CCloud handoff),
  // follow cleanly while preserving open tabs/drafts/results on idempotent same-DB handoffs!
  if (!IS_NAVIGATOR && orca.document && typeof orca.document.onDidChange === 'function') {
    orca.document.onDidChange((doc) => {
      if (!uiReady || doc.content.kind !== 'text') return
      const nextRaw = safeParseRaw(doc.content.text)
      void (async () => {
        const resolvedNext = await resolveDocumentWorkbenchScope(nextRaw)
        if (resolvedNext.handoffError) {
          toast(resolvedNext.handoffError, 'error')
          return
        }
        const nextDoc = resolvedNext.doc
        const nextScope = resolvedNext.scope
        const nextKey = nextScope?.workbenchKey ?? (frameWorkspaceId ? `legacy:${frameWorkspaceId}` : 'legacy:default')
        if (nextKey === activeWorkbenchKey()) {
          if (resolvedNext.fromHandoff && nextScope) {
            workbenchScope = nextScope
            state.activeId = nextScope.connectionId
            if (!state.schemasByConn[nextScope.connectionId]?.schemas.length) {
              void loadSchemaForConnection(nextScope.connectionId, nextScope.schema || undefined)
            }
            renderAll()
          }
          return
        }
        await flushSessionSave()
        await flushWorkbenchSave()
        workbenchScope = nextScope
        const rehydrated = await request('db.session.hydrate', {
          ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}),
          workbenchKey: activeWorkbenchKey(),
          ...(workbenchScope ? { connectionId: workbenchScope.connectionId, ...(workbenchScope.schema ? { schema: workbenchScope.schema } : {}) } : {}),
          surface: 'workbench'
        })
        state.connections = rehydrated.connections
        state.activeId = workbenchScope
          ? (rehydrated.connections.some((c) => c.id === workbenchScope!.connectionId) ? workbenchScope.connectionId : null)
          : rehydrated.activeId
        applyHydratedSchemasAndDetails(rehydrated)
        ensureDefaultExpandedForConnection(state.activeId)
        if (rehydrated.ui?.tabs && rehydrated.ui.tabs.length > 0) {
          applyCachedTabs(rehydrated.ui.tabs, rehydrated.ui.activeTabId)
          state.dialog = rehydrated.ui.ddlDialog ? { kind: 'ddl', ...rehydrated.ui.ddlDialog, loading: false } : null
        } else {
          const savedFile = rehydrated.workbenchFile ? normalizeWorkbench(rehydrated.workbenchFile) : nextDoc
          applyWorkbenchFile(savedFile)
          if (state.tabs.length === 0) newQuery()
        }
        if (state.activeId && !state.schemasByConn[state.activeId]?.schemas.length) {
          void loadSchemaForConnection(state.activeId, workbenchScope?.schema || undefined)
        }
        ensureOpenTabsHydrated()
        renderAll()
      })()
    })
  }

  orca.plugin.on('db.openIntent', (intent) => {
    if (IS_NAVIGATOR || !intent?.id) return
    const myKey = activeWorkbenchKey()
    if (intent.workbenchKey) {
      if (intent.workbenchKey !== myKey) return
    } else if (intent.workspaceId && frameWorkspaceId && intent.workspaceId !== frameWorkspaceId) {
      return
    }
    if (!uiReady) {
      queuedIntents.push(intent)
      state.bootLoading = intentLoadingLabel(intent)
      renderPane()
      return
    }
    void applyOpenIntent(intent)
    void request('db.ackOpenIntent', {
      id: intent.id,
      workbenchKey: myKey,
      ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
    })
  })

  // Single fast IPC to hydrate from long-lived worker memory (0 DB/CLI queries, 0 loading flash!).
  const hydrated = await request('db.session.hydrate', {
    ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}),
    ...(!IS_NAVIGATOR ? { workbenchKey: activeWorkbenchKey() } : {}),
    ...(workbenchScope
      ? { connectionId: workbenchScope.connectionId, ...(workbenchScope.schema ? { schema: workbenchScope.schema } : {}) }
      : {}),
    surface: IS_NAVIGATOR ? 'navigator' : 'workbench'
  })
  if (!frameWorkspaceId && hydrated.workspaceId) frameWorkspaceId = hydrated.workspaceId

  state.connections = hydrated.connections
  state.activeId = (!IS_NAVIGATOR && workbenchScope)
    ? (hydrated.connections.some((c) => c.id === workbenchScope!.connectionId) ? workbenchScope.connectionId : null)
    : hydrated.activeId
  state.rowLimit = hydrated.rowLimit
  state.pinnedDatabases = new Set(hydrated.pinnedDatabases)
  state.history = hydrated.history
  applyHydratedSchemasAndDetails(hydrated)

  if (hydrated.ui?.expanded) {
    state.expanded = new Set(hydrated.ui.expanded)
  } else {
    // Expand groups by default on first mount so connections are immediately visible.
    for (const conn of state.connections) {
      state.expanded.add(`g:${conn.group || '默认分组'}`)
    }
    ensureDefaultExpandedForConnection(state.activeId)
  }
  if (hydrated.ui?.search !== undefined) {
    state.search = hydrated.ui.search
    const searchEl = document.getElementById('tree-search') as HTMLInputElement | null
    if (searchEl) searchEl.value = state.search
  }
  state.selectedTable = hydrated.ui?.selectedTable ?? null
  if (!IS_NAVIGATOR && hydrated.ui) {
    if (typeof hydrated.ui.sidebarCollapsed === 'boolean') state.sidebarCollapsed = hydrated.ui.sidebarCollapsed
    if (typeof hydrated.ui.splitSidebar === 'number') state.splitSidebar = hydrated.ui.splitSidebar
    if (typeof hydrated.ui.splitPane === 'number') state.splitPane = hydrated.ui.splitPane
    applyLayout()
  }

  // Persist live UI snapshot immediately before frame hide/unmount; never reload on focus/visible!
  window.addEventListener('pagehide', () => {
    void flushSessionSave()
    void flushWorkbenchSave()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void flushSessionSave()
      void flushWorkbenchSave()
    }
  })

  if (IS_NAVIGATOR) {
    state.bootLoading = null
    state.busy = false
    uiReady = true
    renderAll()
    // Only load schema when activeId is explicitly selected AND not already cached in worker memory.
    if (state.activeId && !state.schemasByConn[state.activeId]?.schemas.length) {
      void loadSchemaForConnection(state.activeId)
    }
    return
  }

  persist = (value, immediate = false) => {
    pendingWorkbench = value
    pendingWorkbenchWorkspaceId = frameWorkspaceId
    pendingWorkbenchKey = activeWorkbenchKey()
    if (saveTimer) {
      window.clearTimeout(saveTimer)
      saveTimer = 0
    }
    const send = () => {
      saveTimer = 0
      const next = pendingWorkbench
      const ws = pendingWorkbenchWorkspaceId
      const wbKey = pendingWorkbenchKey
      pendingWorkbench = null
      pendingWorkbenchWorkspaceId = ''
      pendingWorkbenchKey = ''
      if (next) {
        void request('db.workbench.save', {
          file: next as unknown,
          ...(ws ? { workspaceId: ws } : {}),
          ...(wbKey ? { workbenchKey: wbKey } : {})
        }).catch(() => {})
      }
    }
    if (immediate) send()
    else saveTimer = window.setTimeout(send, 150)
  }

  const myKey = activeWorkbenchKey()
  let bootIntent: WorkbenchOpenIntent | null = null
  try {
    bootIntent = await request('db.takeOpenIntent', {
      workbenchKey: myKey,
      ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
    })
  } catch { /* intent is best-effort */ }

  const hasLiveTabs = Boolean(hydrated.ui?.tabs && hydrated.ui.tabs.length > 0)
  if (hasLiveTabs) {
    // Instant zero-query hydration from worker memory: tabs, results, SQL drafts, pagination, filters, DDL dialog!
    applyCachedTabs(hydrated.ui!.tabs!, hydrated.ui!.activeTabId)
    if (hydrated.ui!.ddlDialog && !bootIntent) {
      state.dialog = { kind: 'ddl', ...hydrated.ui!.ddlDialog, loading: false }
    }
    if (state.activeId && !state.schemasByConn[state.activeId]?.schemas.length) {
      void loadSchemaForConnection(state.activeId, workbenchScope?.schema || undefined)
    }
    // Safety net: if any table tab was interrupted mid-load before switching away, auto-load it (never show blank "无数据").
    ensureOpenTabsHydrated()
  } else {
    let savedFile: WorkbenchFile | null = hydrated.workbenchFile ? normalizeWorkbench(hydrated.workbenchFile) : null
    if ((!savedFile || savedFile.tabs.length === 0) && initialDoc && initialDoc.tabs.length > 0) {
      savedFile = initialDoc
    }
    applyWorkbenchFile(savedFile ?? emptyFile())
    if (state.activeId && !state.schemasByConn[state.activeId]?.schemas.length) {
      void loadSchemaForConnection(state.activeId, workbenchScope?.schema || undefined)
    }
    ensureOpenTabsHydrated()
    // Cold worker fallback: restore an open DDL dialog if metadata was persisted.
    if (savedFile?.ddlDialog && !bootIntent) {
      const d = savedFile.ddlDialog
      if (!d.connectionId || state.connections.some((c) => c.id === d.connectionId)) {
        openDdlDialog(d.connectionId, d.schema, d.table)
      }
    }
  }

  uiReady = true
  state.bootLoading = null
  state.busy = false
  if (initialHandoffError) toast(initialHandoffError, 'error')
  if (bootIntent) await applyOpenIntent(bootIntent)
  for (const intent of queuedIntents.splice(0)) {
    await applyOpenIntent(intent)
    void request('db.ackOpenIntent', {
      id: intent.id,
      workbenchKey: myKey,
      ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
    })
  }
  if (state.tabs.length === 0 && (!workbenchScope || state.activeId)) newQuery()
  renderAll()
  void flushSessionSave()
}

function openInWorkbench(intent: WorkbenchIntent): void {
  request('db.openWorkbench', {
    intent,
    ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}),
    ...(intent.connectionId ? { connectionId: intent.connectionId } : {}),
    ...('schema' in intent && intent.schema ? { schema: intent.schema } : {})
  })
    .then((answer) => {
      if (!answer.ok) toast(answer.error, 'error')
    })
    .catch((error) => toast(message(error), 'error'))
}

async function applyOpenIntent(intent: WorkbenchOpenIntent): Promise<void> {
  if (uiReady && intent.id === lastIntentId) return
  lastIntentId = intent.id
  try {
    await handleOpenIntent(intent)
  } catch (error) {
    toast(message(error), 'error')
  }
}

async function handleOpenIntent(intent: WorkbenchOpenIntent): Promise<void> {
  const targetConnection = workbenchScope?.connectionId ?? intent.connectionId ?? state.activeId
  if (intent.kind === 'database') {
    if (state.tabs.length === 0 && targetConnection) {
      newQuery('SELECT 1;', intent.schema || workbenchScope?.schema)
    } else {
      ensureOpenTabsHydrated()
      renderAll()
    }
    return
  }
  if (intent.kind === 'table') {
    const existing = state.tabs.find((t): t is TableTab =>
      t.kind === 'table' && t.connectionId === targetConnection && t.schema === intent.schema && t.table === intent.table
    )
    if (existing) {
      selectTab(existing.id)
      if (!existing.result && !existing.running) void loadIntentTable(existing)
      return
    }
    const tab = openTable(intent.schema, intent.table, targetConnection, false)
    void loadIntentTable(tab)
    return
  }
  if (!workbenchScope && intent.connectionId && intent.connectionId !== state.activeId) {
    state.activeId = intent.connectionId
    await request('db.connections.active', { id: intent.connectionId, ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}) })
    await loadConnections()
  }
  if (intent.kind === 'query') {
    const tab = newQuery(intent.sql || 'SELECT 1;', intent.schema || workbenchScope?.schema)
    if (intent.sql) { tab.title = '查询'; renderTabs(); renderPane() }
    return
  }
  if (intent.kind === 'ddl') {
    openDdlDialog(targetConnection, intent.schema, intent.table)
  }
}

async function loadIntentTable(tab: TableTab): Promise<void> {
  tab.running = true
  tab.error = null
  renderPane()
  try {
    if (!workbenchScope && tab.connectionId && tab.connectionId !== state.activeId) {
      state.activeId = tab.connectionId
      await request('db.connections.active', { id: tab.connectionId, ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}) })
    }
    const connId = tab.connectionId ?? state.activeId
    const conn = state.connections.find((c) => c.id === connId)
    if (connId && conn?.engine !== 'ccloud') {
      const connSchema = schemaStateFor(connId)
      const info = connSchema.tables.find((item) => item.schema === tab.schema && item.name === tab.table)
      if (!info) {
        await loadSchemaForConnection(connId, tab.schema)
        const next = schemaStateFor(connId).tables.find((item) => item.schema === tab.schema && item.name === tab.table)
        if (next) tab.columns = next.columns
      }
    }
    await loadTable(tab, tab.offset)
  } catch (error) {
    tab.error = message(error)
    tab.running = false
    renderPane()
    renderStatus()
    toast(message(error), 'error')
  }
}

function openDdlDialog(connectionId: string | null, schema: string, table: string, refresh = false): void {
  state.dialog = { kind: 'ddl', schema, table, connectionId, text: '', loading: true }
  renderDialog()
  persistNow(true)
  void request('db.ddl', {
    schema,
    table,
    connectionId,
    ...(refresh ? { refresh: true } : {}),
    ...(!IS_NAVIGATOR ? { workbenchKey: activeWorkbenchKey() } : {})
  })
    .then((answer) => {
      if (state.dialog?.kind !== 'ddl') return
      state.dialog = answer.ok
        ? { ...state.dialog, text: answer.ddl, loading: false }
        : { ...state.dialog, text: answer.error, loading: false }
      renderDialog()
      void flushSessionSave()
    })
    .catch((error) => {
      if (state.dialog?.kind !== 'ddl') return
      state.dialog = { ...state.dialog, text: message(error), loading: false }
      renderDialog()
    })
}

function emptyFile(): WorkbenchFile {
  return { version: 1, tabs: [], activeTabId: null }
}

function safeParseRaw(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch { /* a fresh .dbstudio file may be empty */ }
  return null
}

function safeParse(text: string): WorkbenchFile {
  const raw = safeParseRaw(text)
  return normalizeWorkbench(raw)
}

function normalizeWorkbench(value: unknown): WorkbenchFile {
  if (value && typeof value === 'object' && Array.isArray((value as WorkbenchFile).tabs)) {
    return value as WorkbenchFile
  }
  return emptyFile()
}

function applyWorkbenchFile(file: WorkbenchFile): void {
  for (const handle of editors.values()) handle.destroy()
  editors.clear()
  state.tabs = file.tabs.map((saved) => {
    const connId = saved.connectionId ?? state.activeId
    const connSchema = schemaStateFor(connId)
    const base: BaseTab = {
      id: saved.id,
      title: saved.title,
      connectionId: connId,
      result: null,
      error: null,
      sort: saved.sort ?? [],
      filters: saved.filters ?? {},
      running: false,
      loadId: 0,
      selected: null
    }
    if (saved.kind === 'query') {
      const schema = saved.schema ?? connSchema.activeSchema ?? ''
      const tables = schema && schema === connSchema.activeSchema ? [...connSchema.tables] : []
      return {
        ...base,
        kind: 'query',
        sql: saved.sql ?? 'SELECT 1;',
        schema,
        schemas: [...connSchema.schemas],
        tables,
        rawResult: null
      }
    }
    const schema = saved.schema ?? workbenchScope?.schema ?? ''
    const table = saved.table ?? ''
    const info = connSchema.tables.find((item) => item.schema === schema && item.name === table)
    return {
      ...base, kind: 'table', schema, table,
      columns: info?.columns ?? [],
      offset: typeof saved.offset === 'number' && saved.offset >= 0 ? Math.floor(saved.offset) : 0,
      offsetStack: [],
      pageSize: typeof saved.pageSize === 'number' && saved.pageSize > 0 ? Math.floor(saved.pageSize) : 100,
      drafts: new Map(), deleted: new Set(), nextTemp: 1
    }
  })
  state.activeTabId = file.activeTabId && state.tabs.some((tab) => tab.id === file.activeTabId)
    ? file.activeTabId
    : (state.tabs[0]?.id ?? null)
  if (file.rowLimit) state.rowLimit = file.rowLimit
}

// ---------------------------------------------------------------- data loading ----------------------------------------------------------------

async function loadConnections(schema?: string, refresh = false): Promise<void> {
  state.busy = true
  renderToolbar()
  try {
    const list = await request('db.connections.list')
    state.connections = list.connections
    state.rowLimit = list.rowLimit
    const activeId = list.activeId && list.connections.some((item) => item.id === list.activeId)
      ? list.activeId
      : null
    state.activeId = activeId
    if (activeId) {
      await loadSchemaForConnection(activeId, schema, refresh)
    } else {
      state.busy = false
      renderAll()
    }
  } catch (error) {
    toast(message(error), 'error')
    state.busy = false
    renderToolbar()
  }
}

/** Loads schemas/tables/objects for a specific connectionId into its isolated `schemasByConn[connectionId]` slot. */
async function loadSchemaForConnection(connectionId: string | null, schema?: string, refresh = false): Promise<void> {
  if (!connectionId) {
    state.busy = false
    renderAll()
    return
  }
  const dedupeKey = `${connectionId}:${schema ?? ''}:${refresh ? '1' : '0'}`
  const existingFlight = inFlightSchemaLoads.get(dedupeKey)
  if (existingFlight) return existingFlight

  const run = (async () => {
    const token = (schemaLoadTokens.get(connectionId) ?? 0) + 1
    schemaLoadTokens.set(connectionId, token)
    const existing = state.schemasByConn[connectionId] ?? emptySchemaState()
    state.schemasByConn[connectionId] = { ...existing, loading: true, error: undefined }
    if (connectionId === state.activeId) {
      state.busy = true
      renderToolbar()
    }
    renderSidebar()
    try {
      const answer = await request('db.schema', {
        connectionId,
        ...(schema !== undefined ? { schema } : {}),
        ...(refresh ? { refresh: true } : {})
      })
      if (schemaLoadTokens.get(connectionId) !== token) return
      if (!answer.ok) {
        state.schemasByConn[connectionId] = { ...existing, loading: false, error: answer.error }
        toast(answer.error, 'error')
        if (connectionId === state.activeId) state.busy = false
        renderAll()
        return
      }
      state.schemasByConn[connectionId] = {
        schemas: answer.schemas,
        activeSchema: answer.activeSchema,
        tables: answer.tables,
        objects: answer.objects ?? { ...EMPTY_OBJECTS },
        loading: false
      }
      if (refresh) {
        for (const k of Object.keys(state.tableDetails)) {
          if (k.startsWith(`${connectionId}:`)) delete state.tableDetails[k]
        }
        for (const k of Object.keys(state.tableDetailsErrors)) {
          if (k.startsWith(`${connectionId}:`)) delete state.tableDetailsErrors[k]
        }
      }

      ensureDefaultExpandedForConnection(connectionId)
      if (connectionId === state.activeId) state.busy = false

      const conn = state.connections.find((c) => c.id === connectionId)
      for (const tab of state.tabs) {
        if (tab.connectionId !== connectionId) continue
        if (tab.kind === 'query') {
          tab.schemas = [...answer.schemas]
          if (!tab.schema) tab.schema = answer.activeSchema
          if (tab.schema === answer.activeSchema) {
            tab.tables = [...answer.tables]
            const handle = editors.get(tab.id)
            if (handle && conn) handle.setContext(conn.engine, tablesToNamespace(tab.tables, conn), conn.ccloud?.resourceType)
          }
        } else {
          const info = answer.tables.find((table) => table.schema === tab.schema && table.name === tab.table)
          if (info && info.columns.length) tab.columns = info.columns
          if (refresh && connectionId === state.activeId) void loadTable(tab, tab.offset)
        }
      }
      renderAll()
      scheduleSessionSave()
    } catch (error) {
      if (schemaLoadTokens.get(connectionId) !== token) return
      state.schemasByConn[connectionId] = { ...existing, loading: false, error: message(error) }
      toast(message(error), 'error')
      if (connectionId === state.activeId) state.busy = false
      renderAll()
    }
  })()

  inFlightSchemaLoads.set(dedupeKey, run)
  try {
    await run
  } finally {
    if (inFlightSchemaLoads.get(dedupeKey) === run) inFlightSchemaLoads.delete(dedupeKey)
  }
}

/** Updates a table's columns in the per-connection sidebar cache AND pushes them to CodeMirror SQL autocomplete. */
function syncDiscoveredColumns(connectionId: string | null, schema: string, table: string, columns: ColumnInfo[]): void {
  if (!connectionId || !columns.length) return
  const entry = state.schemasByConn[connectionId]
  if (entry) {
    let changed = false
    entry.tables = entry.tables.map((t) => {
      if (t.name === table && (!schema || !t.schema || t.schema === schema)) {
        changed = true
        return { ...t, columns: mergeColumnInfoLists(columns, t.columns) }
      }
      return t
    })
    if (changed) renderSidebar()
  }
  const detailKey = tableDetailKey(connectionId, schema, table)
  if (state.tableDetails[detailKey]) {
    state.tableDetails[detailKey] = {
      ...state.tableDetails[detailKey],
      columns: mergeColumnInfoLists(columns, state.tableDetails[detailKey].columns)
    }
  }
  const conn = state.connections.find((c) => c.id === connectionId)
  for (const tab of state.tabs) {
    if (tab.connectionId !== connectionId) continue
    if (tab.kind === 'query' && (!tab.schema || tab.schema === schema)) {
      const idx = tab.tables.findIndex((t) => t.name === table)
      if (idx >= 0) tab.tables[idx] = { ...tab.tables[idx], columns: mergeColumnInfoLists(columns, tab.tables[idx].columns) }
      else tab.tables.push({ schema, name: table, kind: 'table', columns })
      const handle = editors.get(tab.id)
      if (handle && conn) handle.setContext(conn.engine, tablesToNamespace(tab.tables, conn), conn.ccloud?.resourceType)
    } else if (tab.kind === 'table' && tab.schema === schema && tab.table === table) {
      tab.columns = mergeColumnInfoLists(columns, tab.columns)
    }
  }
}

async function loadPinnedDatabases(): Promise<void> {
  try {
    const answer = await request('db.pinnedDatabases.list')
    state.pinnedDatabases = new Set(answer.keys)
  } catch { /* best-effort */ }
}

function updateCCloudObserveStatus(dialog: Extract<Dialog, { kind: 'connection' }>): void {
  const el = document.getElementById('ccloud-observe-status')
  if (!el) return
  if (dialog.ccloudObserving) {
    el.textContent = ' · 正在查询运行态依赖…'
  } else if (dialog.ccloudObserveNote) {
    el.textContent = ` · ${dialog.ccloudObserveNote}`
  } else {
    el.textContent = ''
  }
}

async function loadCCloudObserveForProject(
  dialog: Extract<Dialog, { kind: 'connection' }>,
  project: CCloudProject,
  token: number,
  env: string,
  refresh = false
): Promise<void> {
  dialog.ccloudObserving = true
  dialog.ccloudObserveNote = undefined
  updateCCloudObserveStatus(dialog)
  try {
    const enriched = await request('db.ccloud.observe', {
      workspaceId: project.id,
      path: project.path,
      env,
      ...(refresh ? { refresh: true } : {})
    })
    if (state.dialog !== dialog || dialog.configLoadToken !== token || dialog.draft.ccloudProject !== project.id) return
    dialog.ccloudObserving = false
    if (!enriched.error) {
      dialog.ccloudConfig = enriched
      const meta = enriched.observeMeta
      if (meta && meta.matchedCount > 0) {
        dialog.ccloudObserveNote = `运行态依赖精准命中 ${meta.matchedCount} 个库`
      } else if (meta && meta.queriedApps > 0) {
        dialog.ccloudObserveNote = '运行态暂无活跃 SQL 依赖，已按本地配置/名称排序'
      } else {
        dialog.ccloudObserveNote = undefined
      }
      renderCCloudDatabaseList(dialog)
    }
    updateCCloudObserveStatus(dialog)
  } catch {
    if (state.dialog !== dialog || dialog.configLoadToken !== token || dialog.draft.ccloudProject !== project.id) return
    dialog.ccloudObserving = false
    dialog.ccloudObserveNote = undefined
    updateCCloudObserveStatus(dialog)
  }
}

async function loadCCloudConfigForProject(
  dialog: Extract<Dialog, { kind: 'connection' }>,
  projectId: string,
  refresh = false
): Promise<void> {
  const token = (dialog.configLoadToken ?? 0) + 1
  dialog.configLoadToken = token
  const project = dialog.ccloudProjects?.find((item) => item.id === projectId)
  dialog.draft.ccloudProject = projectId
  dialog.draft.ccloudEnv = 'non-pro'
  dialog.draft.ccloudDbFilter = ''
  dialog.draft.ccloudResource = ''
  dialog.ccloudConfig = undefined
  dialog.ccloudObserving = false
  dialog.ccloudObserveNote = undefined
  if (!project) {
    dialog.ccloudLoading = false
    renderDialog()
    return
  }
  dialog.ccloudLoading = true
  renderDialog()
  try {
    const config = await request('db.ccloud.config', { workspaceId: project.id, path: project.path, ...(refresh ? { refresh: true } : {}) })
    if (state.dialog !== dialog || dialog.configLoadToken !== token || dialog.draft.ccloudProject !== projectId) return
    dialog.ccloudConfig = config
    dialog.ccloudLoading = false
    renderDialog()
    // Non-blocking background APM runtime dependency enrichment (silently falls back to L0~L3 on cold env).
    if (!config.error && config.resources.length > 0) {
      void loadCCloudObserveForProject(dialog, project, token, dialog.draft.ccloudEnv || 'non-pro', refresh)
    }
    return
  } catch (error) {
    if (state.dialog !== dialog || dialog.configLoadToken !== token || dialog.draft.ccloudProject !== projectId) return
    dialog.ccloudConfig = { path: project.path, name: project.name, resources: [], envs: [], error: message(error) }
  } finally {
    // Only clear loading flag if this request is still the latest one for this dialog.
    if (state.dialog === dialog && dialog.configLoadToken === token && dialog.ccloudLoading) {
      dialog.ccloudLoading = false
      renderDialog()
    }
  }
}

async function loadCCloudConfigForDialog(dialog: Extract<Dialog, { kind: 'connection' }>, refresh = false): Promise<void> {
  dialog.ccloudLoading = true
  renderDialog()
  try {
    const scope = { ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}), ...(refresh ? { refresh: true } : {}) }
    const answer = await request('db.ccloud.projects', Object.keys(scope).length ? scope : undefined)
    if (state.dialog !== dialog) return
    dialog.ccloudProjects = answer.projects
    const targetId = dialog.userPickedProject && dialog.draft.ccloudProject
      && answer.projects.some((p) => p.id === dialog.draft.ccloudProject)
      ? dialog.draft.ccloudProject
      : defaultCCloudProjectId(frameWorkspaceId, answer.projects)
    await loadCCloudConfigForProject(dialog, targetId, refresh)
  } catch (error) {
    if (state.dialog !== dialog) return
    dialog.ccloudConfig = { path: '', name: '', resources: [], envs: [], error: message(error) }
    dialog.ccloudLoading = false
    renderDialog()
  }
}

async function loadHistory(): Promise<void> {
  try {
    const answer = await request('db.history')
    state.history = answer.entries
    if (state.dialog?.kind === 'history') renderDialog()
  } catch { /* history is best-effort */ }
}

function filtersFor(tab: Tab): FilterSpec[] {
  return Object.entries(tab.filters)
    .map(([column, value]) => parseFilter(value, column))
    .filter((filter): filter is FilterSpec => filter !== null)
}

async function loadTable(tab: TableTab, offset = tab.offset): Promise<void> {
  const loadId = ++tab.loadId
  tab.offset = offset
  tab.running = true
  renderPane()
  try {
    const answer = await request('db.table', {
      connectionId: tab.connectionId,
      schema: tab.schema,
      table: tab.table,
      limit: tab.pageSize,
      offset,
      sort: tab.sort,
      filters: filtersFor(tab),
      ...(!IS_NAVIGATOR ? { workbenchKey: activeWorkbenchKey(), tabId: tab.id } : {})
    })
    if (tab.loadId !== loadId) return
    if (answer.ok) {
      tab.result = answer.result
      tab.error = null
      if (answer.result.columnInfos?.length) {
        tab.columns = answer.result.columnInfos
        syncDiscoveredColumns(tab.connectionId, tab.schema, tab.table, answer.result.columnInfos)
      } else if (answer.result.columnTypes?.length) {
        tab.columns = tab.columns.map((column, index) => ({
          ...column,
          ...(answer.result.columnTypes?.[index] ? { type: answer.result.columnTypes[index] } : {})
        }))
      }
    } else {
      tab.error = answer.error
    }
  } catch (error) {
    if (tab.loadId !== loadId) return
    tab.error = message(error)
  }
  tab.running = false
  renderPane()
  renderStatus()
  persistNow(true)
}

function tablesToNamespace(tables: TableInfo[], conn?: ConnectionMeta | null): Record<string, string[]> {
  const isCCloudMysql = conn?.engine === 'ccloud' && (conn.ccloud?.resourceType ?? '').toLowerCase() !== 'postgresql'
  const namespace: Record<string, string[]> = {}
  const add = (key: string, table: TableInfo) => {
    if (key && !(key in namespace)) namespace[key] = table.columns.map((column) => column.name)
  }
  for (const table of tables) {
    add(table.name, table)
    if (!isCCloudMysql) add(`${table.schema}.${table.name}`, table)
  }
  return namespace
}

async function loadQueryTabContext(tab: QueryTab, schema?: string): Promise<void> {
  if (!tab.connectionId) return
  try {
    const answer = await request('db.schema', schema === undefined
      ? { connectionId: tab.connectionId }
      : { connectionId: tab.connectionId, schema })
    if (!answer.ok) { toast(answer.error, 'error'); return }
    tab.schemas = answer.schemas.length ? answer.schemas : tab.schemas
    if (schema === undefined) tab.schema = answer.activeSchema || tab.schema || ''
    else tab.schema = schema
    tab.tables = answer.tables
    persistNow()
    const conn = connectionFor(tab)
    const handle = editors.get(tab.id)
    if (handle) handle.setContext(conn?.engine ?? 'sqlite', tablesToNamespace(tab.tables, conn), conn?.ccloud?.resourceType)
    renderPane()
    renderTabs()
  } catch (error) {
    toast(message(error), 'error')
  }
}

function ensureCCloudDbChangeState(tab: QueryTab, _conn?: ConnectionMeta | null): CCloudDbChangeState {
  if (!tab.dbChange) {
    tab.dbChange = {
      expanded: false,
      sql: '',
      needDbaApproval: false,
      needVerify: false,
      verifyStep: '',
      auditing: false,
      auditResult: null,
      submitting: false,
      submitResult: null,
      uncertainLocked: false,
      checkedAfterLock: false,
      loadingPipelines: false,
      pipelines: [],
      pipelinesError: null,
      pipelinesLoaded: false,
      routingMeta: null
    }
  }
  return tab.dbChange
}

function ccloudDialectFor(conn: ConnectionMeta | null): 'ccloud' | 'postgres' {
  return (conn?.ccloud?.resourceType ?? '').toLowerCase() === 'postgresql' ? 'postgres' : 'ccloud'
}

function getEditorEffectiveSql(tab: QueryTab): string {
  const handle = editors.get(tab.id)
  if (handle) {
    const { from, to } = handle.getSelection()
    if (from !== to) return tab.sql.slice(from, to)
  }
  return tab.sql
}

function ccloudTargetDisplay(conn: ConnectionMeta, routingMeta?: CCloudDbChangeRoutingMeta | null) {
  const info = conn.ccloud
  const env = routingMeta?.env ?? info?.env ?? (conn.production ? 'pro' : 'unknown')
  const envLabel = env && env !== 'unknown' ? env.toUpperCase() : ''
  const isPro = routingMeta?.isPro ?? isCCloudProEnvironment({ env, isPro: info?.isPro, production: conn.production })
  const clusterId = routingMeta?.clusterId ?? info?.clusterId ?? 0
  const resourceId = routingMeta?.resourceId ?? info?.resourceId ?? 0
  const hasRequiredRouting =
    Number.isInteger(clusterId) && clusterId > 0 && Number.isInteger(resourceId) && resourceId > 0
  const appLabel = routingMeta?.appName
    || info?.appName
    || routingMeta?.appId
    || info?.appId
    || info?.repoName
    || ''
  const database = routingMeta?.database || info?.database || conn.database || conn.name
  const engine = routingMeta?.engine || info?.engine || info?.resourceType || ''
  const host = conn.host?.trim() ?? ''
  const hostPort = host
    ? (conn.port && !host.includes(':') ? `${host}:${conn.port}` : host)
    : ''
  const connectTarget = hostPort
    ? (database ? `${hostPort}/${database}` : hostPort)
    : ''
  const targetDbLabel = engine ? `${engine} · ${database}` : database
  const resourceParts = [
    envLabel,
    appLabel,
    clusterId > 0 ? `集群 ${clusterId}` : ''
  ].filter(Boolean)
  const resourceSummary = [...new Set(resourceParts)].join(' · ') || '—'
  const summary = resourceSummary !== '—' ? `${resourceSummary} · ${database}` : database
  return {
    env,
    envLabel: envLabel || 'UNKNOWN',
    isPro,
    clusterId,
    resourceId,
    hasRequiredRouting,
    appLabel,
    database,
    engine,
    connectTarget,
    targetDbLabel,
    resourceSummary,
    summary
  }
}

function renderCCloudWriteBannerHtml(tab: QueryTab, conn: ConnectionMeta | null): string {
  if (conn?.engine !== 'ccloud') return ''
  const detected = detectWriteSqlStatement(tab.sql, ccloudDialectFor(conn))
  if (!detected.isWrite) return ''
  const isEligible = isEligibleDbChangeEngine(conn.ccloud?.engine ?? conn.ccloud?.resourceType)
  return `
    <div class="ccloud-write-banner" role="status">
      <span class="ccloud-write-banner-text">
        <b>只读拦截</b>：检测到写语句（<code>${esc(detected.keyword ?? 'WRITE')}</code>），CCloud 上方查询保持严格只读，请通过下方「数据库变更」提交。
      </span>
      ${isEligible
        ? '<button type="button" class="ccloud-btn ccloud-carry-btn" data-act="ccloud-carry-write-sql">带入下方数据库变更</button>'
        : '<span class="ccloud-write-banner-note">当前引擎暂不支持数据库变更流水线</span>'}
    </div>`
}

function updateCCloudWriteBannerInPlace(tab: QueryTab): void {
  const host = document.getElementById('ccloud-write-banner-host')
  if (!host) return
  host.innerHTML = renderCCloudWriteBannerHtml(tab, connectionFor(tab))
}

function carryQuerySqlToDbChange(tab: QueryTab): void {
  const conn = connectionFor(tab)
  if (!conn || conn.engine !== 'ccloud') return
  const dc = ensureCCloudDbChangeState(tab, conn)
  if (dc.uncertainLocked) {
    toast('当前提交处于不确定态，已禁止编辑/重试，请先点击「查询流水线状态」只读确认。', 'error')
    return
  }
  const sql = getEditorEffectiveSql(tab).trim()
  if (!sql) {
    toast('上方 SQL 查询区为空，暂无可带入的 SQL。', 'info')
    return
  }
  dc.sql = sql
  dc.expanded = true
  dc.auditResult = null
  tab.error = null
  renderPane()
  const textarea = document.getElementById('ccloud-change-sql-input') as HTMLTextAreaElement | null
  if (textarea) {
    textarea.focus()
    textarea.scrollIntoView({ block: 'nearest' })
  }
}

function openExternalSafe(rawUrl: string): void {
  const safe = sanitizeExternalUrl(rawUrl)
  if (!safe) {
    toast('无效的外部链接（仅允许 http/https）。', 'error')
    return
  }
  if (orca.shell?.openExternal) {
    void orca.shell.openExternal(safe).catch((error) => toast(message(error), 'error'))
    return
  }
  window.open(safe, '_blank', 'noopener,noreferrer')
}

async function runCCloudAuditAction(tab: QueryTab): Promise<void> {
  const conn = connectionFor(tab)
  if (!conn || conn.engine !== 'ccloud') {
    toast('仅 CCloud 来源连接支持 SQL 预审。', 'error')
    return
  }
  const dc = ensureCCloudDbChangeState(tab, conn)
  const sql = dc.sql.trim()
  if (!sql) {
    toast('请先填写或从上方带入变更 SQL。', 'error')
    return
  }
  if (dc.needVerify && !dc.verifyStep.trim()) {
    toast('勾选「执行后验证」时必须填写非空的验收步骤（verifyStep）。', 'error')
    return
  }
  dc.auditing = true
  dc.auditResult = null
  renderPane()
  try {
    const res = await request('db.ccloud.sqlAudit', {
      connectionId: conn.id,
      sql,
      ...(dc.needDbaApproval ? { needDbaApproval: true } : {}),
      ...(dc.needVerify ? { needVerify: true, verifyStep: dc.verifyStep.trim() } : {})
    })
    dc.auditResult = res
    if (res.routingMeta) dc.routingMeta = res.routingMeta
    if (res.authRequired) toast('ccloud-cli 未登录，请先执行 ccloud-cli auth login', 'error')
    else if (res.cliMissing) toast('未检测到本地 ccloud-cli', 'error')
    else if (res.ok && res.passed === true) toast('SQL 预审通过', 'success')
    else if (!res.ok) toast(res.error || res.summary, 'error')
  } catch (error) {
    const msg = message(error)
    dc.auditResult = {
      ok: false,
      passed: false,
      summary: 'SQL 预审失败',
      warnings: [msg],
      details: [],
      localNotices: containsCreateIndexStatement(sql) ? [CREATE_INDEX_REMINDER] : [],
      hasCreateIndexWarning: containsCreateIndexStatement(sql),
      error: msg
    }
    toast(msg, 'error')
  } finally {
    dc.auditing = false
    renderPane()
  }
}

function openCCloudDbChangeConfirm(tab: QueryTab): void {
  const conn = connectionFor(tab)
  if (!conn || conn.engine !== 'ccloud' || !conn.ccloud) {
    toast('仅 CCloud 来源连接支持发起数据库变更流水线。', 'error')
    return
  }
  const dc = ensureCCloudDbChangeState(tab, conn)
  if (dc.uncertainLocked) {
    toast('上次发起结果不确定，已锁定重试，请点击「查询流水线状态」只读确认。', 'error')
    return
  }
  const target = ccloudTargetDisplay(conn, dc.routingMeta)
  const check = validateDbChangeSubmission({
    sql: dc.sql,
    confirmed: true,
    clusterId: conn.ccloud.clusterId,
    resourceId: conn.ccloud.resourceId,
    engine: target.engine,
    isPro: target.isPro,
    ...(dc.needDbaApproval ? { needDbaApproval: true } : {}),
    ...(dc.needVerify ? { needVerify: true, verifyStep: dc.verifyStep } : {})
  })
  if (!check.ok) {
    toast(check.error, 'error')
    return
  }
  state.dialog = {
    kind: 'ccloud-db-change-confirm',
    tabId: tab.id,
    connectionId: conn.id,
    targetSummary: `${target.targetDbLabel} · ${target.resourceSummary}`,
    isPro: target.isPro,
    sql: check.sql,
    needDbaApproval: check.needDbaApproval === true,
    needVerify: check.needVerify === true,
    verifyStep: check.verifyStep ?? '',
    auditSummary: dc.auditResult ? dc.auditResult.summary : null,
    auditPassed: dc.auditResult ? dc.auditResult.passed : null,
    acknowledged: false
  }
  renderDialog()
}

async function submitCCloudDbChangeConfirmed(
  dlg: Extract<Dialog, { kind: 'ccloud-db-change-confirm' }>
): Promise<void> {
  if (!dlg.acknowledged) {
    toast('请先勾选二次确认复选框。', 'error')
    return
  }
  const tab = state.tabs.find((t): t is QueryTab => t.kind === 'query' && t.id === dlg.tabId)
  const conn = tab ? connectionFor(tab) : null
  if (!tab || !conn || conn.engine !== 'ccloud') {
    state.dialog = null
    renderDialog()
    return
  }
  const dc = ensureCCloudDbChangeState(tab, conn)
  if (dc.uncertainLocked || dc.submitting) {
    state.dialog = null
    renderDialog()
    return
  }
  state.dialog = null
  renderDialog()
  dc.submitting = true
  dc.submitResult = null
  renderPane()
  try {
    const res = await request('db.ccloud.submitDbChange', {
      connectionId: conn.id,
      sql: dlg.sql,
      confirmed: true,
      ...(dlg.needDbaApproval ? { needDbaApproval: true } : {}),
      ...(dlg.needVerify ? { needVerify: true, verifyStep: dlg.verifyStep } : {})
    })
    dc.submitResult = res
    if (res.routingMeta) dc.routingMeta = res.routingMeta
    if (res.outcome === 'started_unconfirmed' || res.outcome === 'outcome_unknown' || res.retryBlocked) {
      dc.uncertainLocked = true
      dc.checkedAfterLock = false
      toast('发起结果不确定，已禁止重试，请点击「查询流水线状态」只读确认。', 'error')
    } else if (res.ok && res.outcome === 'started_confirmed') {
      toast(res.message, 'success')
    } else {
      toast(res.message, 'error')
    }
  } catch (error) {
    const msg = message(error)
    dc.submitResult = {
      ok: false,
      outcome: 'outcome_unknown',
      psdcloudId: null,
      pipelineId: null,
      pipelineState: null,
      templateCode: null,
      pipelineUrl: null,
      currentSeq: null,
      warning: `调用异常（${msg}），后端可能已受理，已禁止重试，请点击「查询流水线状态」只读核验。`,
      message: '变更发起异常（状态未知，已禁止重试）',
      retryBlocked: true
    }
    dc.uncertainLocked = true
    dc.checkedAfterLock = false
    toast('发起异常，已锁定重试，请只读查询流水线状态。', 'error')
  } finally {
    dc.submitting = false
    renderPane()
  }
}

async function listCCloudDbChangePipelinesAction(tab: QueryTab): Promise<void> {
  const conn = connectionFor(tab)
  if (!conn || conn.engine !== 'ccloud') {
    toast('仅 CCloud 来源连接支持查询数据库变更流水线。', 'error')
    return
  }
  const dc = ensureCCloudDbChangeState(tab, conn)
  dc.loadingPipelines = true
  dc.pipelinesError = null
  renderPane()
  try {
    const res = await request('db.ccloud.listDbChangePipelines', {
      connectionId: conn.id,
      ...(dc.submitResult?.pipelineId ? { pipelineId: dc.submitResult.pipelineId } : {}),
      ...(dc.submitResult?.psdcloudId ? { psdcloudId: dc.submitResult.psdcloudId } : {}),
      size: 10
    })
    if (res.routingMeta) dc.routingMeta = res.routingMeta
    dc.pipelinesLoaded = true
    if (dc.uncertainLocked) dc.checkedAfterLock = true
    if (res.ok) {
      dc.pipelines = res.pipelines
      dc.pipelinesError = null
      toast(res.pipelines.length ? `已查询到 ${res.pipelines.length} 条数据库变更流水线` : '暂无匹配的数据库变更流水线', 'info')
    } else {
      dc.pipelines = res.pipelines ?? []
      dc.pipelinesError = res.error ?? '查询数据库变更流水线失败'
      toast(dc.pipelinesError, 'error')
    }
  } catch (error) {
    dc.pipelinesError = message(error)
    toast(dc.pipelinesError, 'error')
  } finally {
    dc.loadingPipelines = false
    renderPane()
  }
}

function renderCCloudDbChangeSectionHtml(tab: QueryTab, conn: ConnectionMeta | null): string {
  if (!conn || conn.engine !== 'ccloud' || !conn.ccloud) return ''
  const dc = ensureCCloudDbChangeState(tab, conn)
  const target = ccloudTargetDisplay(conn, dc.routingMeta)
  const envTone = ccloudEnvTone(target.env)
  const eligible = isEligibleDbChangeEngine(target.engine)
  const hasCreateIndex = containsCreateIndexStatement(dc.sql, ccloudDialectFor(conn))
  const submitDisabled = !eligible || !target.hasRequiredRouting || dc.submitting || dc.uncertainLocked || !dc.sql.trim()

  let auditHtml = ''
  if (dc.auditResult) {
    const a = dc.auditResult
    const toneClass = a.authRequired || a.cliMissing || !a.ok || a.passed === false
      ? 'error'
      : a.passed === true
        ? 'success'
        : ''
    const icon = toneClass === 'success' ? '✓' : toneClass === 'error' ? '⛔' : 'ℹ'
    const title = a.authRequired
      ? 'ccloud-cli 未登录'
      : a.cliMissing
        ? '未检测到 ccloud-cli'
        : a.passed === true
          ? 'SQL 预审通过'
          : a.passed === false
            ? 'SQL 预审未通过'
            : 'SQL 预审完成'
    auditHtml = `
      <div class="ccloud-notice ${toneClass}">
        <span class="ccloud-notice-icon" aria-hidden="true">${icon}</span>
        <div class="ccloud-notice-body">
          <strong>${esc(title)}</strong>
          <span>${esc(a.summary)}</span>
          ${a.authRequired ? '<div class="ccloud-notice-meta">请在终端运行 <code>ccloud-cli auth login</code> 后重试。</div>' : ''}
          ${a.localNotices.map((item) => `<div class="ccloud-notice-meta">⚠ ${esc(item)}</div>`).join('')}
          ${a.warnings.map((item) => `<div class="ccloud-notice-meta">⚠ ${esc(item)}</div>`).join('')}
          ${a.details.map((item) => `<div class="ccloud-notice-meta">${esc(item)}</div>`).join('')}
        </div>
      </div>`
  }

  let submitHtml = ''
  if (dc.submitResult) {
    const s = dc.submitResult
    const safeUrl = sanitizeExternalUrl(s.pipelineUrl)
    const isUncertain = s.outcome === 'started_unconfirmed' || s.outcome === 'outcome_unknown'
    const toneClass = s.outcome === 'started_confirmed'
      ? 'success'
      : isUncertain
        ? ''
        : 'error'
    const icon = toneClass === 'success' ? '✓' : toneClass === 'error' ? '⛔' : '⚠'
    const outcomeTitle = s.outcome === 'started_confirmed'
      ? '数据库变更流水线已创建'
      : s.outcome === 'started_unconfirmed'
        ? '提交结果待确认（started_unconfirmed）'
        : s.outcome === 'outcome_unknown'
          ? '提交结果未知（outcome_unknown）'
          : '数据库变更提交失败'
    submitHtml = `
      <div class="ccloud-notice ${toneClass}">
        <span class="ccloud-notice-icon" aria-hidden="true">${icon}</span>
        <div class="ccloud-notice-body">
          <strong>${esc(outcomeTitle)}</strong>
          <span>${esc(s.message)}${s.warning ? ` · ${esc(s.warning)}` : ''}</span>
          ${s.pipelineId ? `<div class="ccloud-notice-meta mono">流水线 #${s.pipelineId}${s.pipelineState ? ` · ${esc(s.pipelineState)}` : ''}${s.currentSeq !== null ? ` · 第 ${s.currentSeq} 次` : ''}</div>` : ''}
          ${s.authRequired ? '<div class="ccloud-notice-meta">请在终端运行 <code>ccloud-cli auth login</code> 后重试。</div>' : ''}
          ${(safeUrl || dc.uncertainLocked) ? `
            <div class="ccloud-notice-actions">
              ${safeUrl ? `<button type="button" class="ccloud-btn" data-act="ccloud-open-external" data-url="${attr(safeUrl)}">打开流水线 ↗</button>` : ''}
              ${dc.uncertainLocked ? `<button type="button" class="ccloud-btn" data-act="ccloud-list-pipelines" ${dc.loadingPipelines ? 'disabled' : ''}>${dc.loadingPipelines ? '查询中…' : '查询历史变更流水线（只读）'}</button>` : ''}
              ${dc.uncertainLocked && dc.checkedAfterLock ? '<button type="button" class="ccloud-btn" data-act="ccloud-unlock-after-check">已核实状态，编写新变更</button>' : ''}
            </div>` : ''}
        </div>
      </div>`
  }

  let pipelinesHtml = ''
  if (dc.pipelinesError) {
    pipelinesHtml = `
      <div class="ccloud-notice error">
        <span class="ccloud-notice-icon" aria-hidden="true">⛔</span>
        <div class="ccloud-notice-body">
          <strong>只读状态查询失败</strong>
          <span>${esc(dc.pipelinesError)}</span>
        </div>
      </div>`
  } else if (dc.pipelines.length > 0) {
    pipelinesHtml = `
      <div class="ccloud-pipeline-list">
        ${dc.pipelines.map((item) => {
          const safeUrl = sanitizeExternalUrl(item.pipelineUrl)
          return `
            <div class="ccloud-pipeline-row">
              <div class="ccloud-pipeline-main">
                <div class="ccloud-pipeline-top">
                  <span class="ccloud-pipeline-name">${esc(item.name)}</span>
                  <span class="ccloud-status-pill info">${esc(item.state)}</span>
                </div>
                <div class="ccloud-pipeline-meta">
                  <span>#${item.pipelineId}</span>
                  ${item.currentNode ? `<span>节点：${esc(item.currentNode.title)}${item.currentNode.state ? `（${esc(item.currentNode.state)}）` : ''}</span>` : ''}
                  ${item.updateTime ? `<span>更新：${esc(item.updateTime)}</span>` : ''}
                </div>
              </div>
              ${safeUrl ? `<button type="button" class="ccloud-btn" data-act="ccloud-open-external" data-url="${attr(safeUrl)}">打开流水线 ↗</button>` : ''}
            </div>`
        }).join('')}
      </div>`
  } else if (dc.pipelinesLoaded) {
    pipelinesHtml = '<div class="ccloud-change-empty">暂无匹配的数据库变更流水线记录。</div>'
  }

  return `
    <section class="ccloud-db-change ${dc.expanded ? 'expanded' : 'collapsed'}" id="ccloud-db-change-panel">
      <div class="ccloud-db-change-header" data-act="ccloud-toggle-db-change" role="button" tabindex="0" aria-expanded="${dc.expanded ? 'true' : 'false'}">
        <span class="ccloud-db-change-twisty">${dc.expanded ? '▾' : '▸'}</span>
        <span class="ccloud-db-change-title">数据库变更</span>
        <span class="conn-tag env-${attr(envTone)}">${esc(target.envLabel)}</span>
        <span class="ccloud-db-change-summary" title="${attr(target.database)}">${esc(target.database)}</span>
        ${dc.uncertainLocked ? '<span class="ccloud-status-pill warn">状态待确认 · 禁止重试</span>' : ''}
        <span class="pane-spacer"></span>
        <span class="ccloud-db-change-hint">${dc.expanded ? '收起' : '展开'}</span>
      </div>
      ${dc.expanded ? `
        <div class="ccloud-db-change-body">
          <div class="ccloud-kv">
            <span>目标数据库</span>
            <b class="ccloud-kv-val">${esc(target.targetDbLabel)}</b>
            ${target.connectTarget ? `<span>连接目标</span><b class="ccloud-kv-val mono" title="${attr(target.connectTarget)}">${esc(target.connectTarget)}</b>` : ''}
            <span>资源</span>
            <b class="ccloud-kv-val">${esc(target.resourceSummary)}</b>
          </div>
          ${!target.hasRequiredRouting ? '<div class="ccloud-notice"><span class="ccloud-notice-icon" aria-hidden="true">⚠</span><div class="ccloud-notice-body"><strong>缺少路由标识</strong><span>当前连接缺少 clusterId 或 resourceId，请从 CCloud Hub 或 .ccloud.yml 重新导入。</span></div></div>' : ''}
          ${!eligible ? `<div class="ccloud-notice"><span class="ccloud-notice-icon" aria-hidden="true">⚠</span><div class="ccloud-notice-body"><strong>暂不支持的数据库引擎</strong><span>仅支持 MySQL / Oceanbase / PolarDB，当前引擎（${esc(target.engine || '未知')}）无法提交变更。</span></div></div>` : ''}
          ${target.isPro ? '<div class="ccloud-notice error ccloud-pro-alert" role="alert"><span class="ccloud-notice-icon" aria-hidden="true">⛔</span><div class="ccloud-notice-body"><strong>PRO 环境数据库变更（高危）</strong><span>变更将提交至生产库变更流水线，提交前请仔细核对 SQL 与影响范围。</span></div></div>' : ''}
          ${dc.uncertainLocked ? '<div class="ccloud-notice"><span class="ccloud-notice-icon" aria-hidden="true">🔒</span><div class="ccloud-notice-body"><strong>不确定态锁定，禁止重复提交</strong><span>上次提交处于 started_unconfirmed / outcome_unknown 状态，请使用下方「只读状态检查」核验。</span></div></div>' : ''}
          <div class="ccloud-change-form">
            <div class="ccloud-sql-head">
              <label for="ccloud-change-sql-input">SQL 语句</label>
              <button type="button" class="ccloud-btn" data-act="ccloud-copy-from-query" ${dc.uncertainLocked || dc.submitting ? 'disabled' : ''}>从上方查询带入</button>
            </div>
            <textarea id="ccloud-change-sql-input" class="ccloud-change-textarea" rows="4"
              data-act="ccloud-change-sql"
              placeholder="输入待预审 SQL，例如 ALTER TABLE ..."
              ${dc.uncertainLocked || dc.submitting ? 'disabled' : ''}>${esc(dc.sql)}</textarea>
            <div id="ccloud-create-index-alert">${hasCreateIndex ? `<div class="ccloud-notice"><span class="ccloud-notice-icon" aria-hidden="true">⚠</span><div class="ccloud-notice-body"><strong>检测到 CREATE INDEX 语句</strong><span>${esc(CREATE_INDEX_REMINDER)}</span></div></div>` : ''}</div>
            <div class="ccloud-controls-col">
              <label class="ccloud-check">
                <input type="checkbox" data-act="ccloud-toggle-dba" ${dc.needDbaApproval ? 'checked' : ''} ${dc.uncertainLocked || dc.submitting ? 'disabled' : ''}>
                <span>需要 DBA 审批</span>
              </label>
              <label class="ccloud-check">
                <input type="checkbox" data-act="ccloud-toggle-verify" ${dc.needVerify ? 'checked' : ''} ${dc.uncertainLocked || dc.submitting ? 'disabled' : ''}>
                <span>执行后验证</span>
              </label>
            </div>
            ${dc.needVerify ? `
              <div class="ccloud-verify-row">
                <label for="ccloud-verify-step-input">验收步骤</label>
                <input id="ccloud-verify-step-input" type="text" class="ccloud-verify-input"
                  data-act="ccloud-verify-step"
                  value="${attr(dc.verifyStep)}"
                  placeholder="例如：验证新表结构与数据行数"
                  ${dc.uncertainLocked || dc.submitting ? 'disabled' : ''}>
              </div>` : ''}
            ${auditHtml}
            <div class="ccloud-form-actions">
              <button type="button" class="ccloud-btn" data-act="ccloud-sql-audit" ${!eligible || !target.hasRequiredRouting || dc.auditing || dc.submitting || !dc.sql.trim() ? 'disabled' : ''}>
                ${dc.auditing ? '预审中…' : 'SQL 预审'}
              </button>
              <button type="button" class="ccloud-btn ${target.isPro ? 'danger-solid-btn' : 'primary'}" id="ccloud-submit-trigger-btn"
                data-act="ccloud-open-submit-confirm" ${submitDisabled ? 'disabled' : ''}
                title="${dc.uncertainLocked ? '不确定态已锁定重试，请先只读查询流水线状态' : '打开二次确认弹窗提交数据库变更'}">
                ${dc.submitting ? '提交中…' : '提交数据库变更…'}
              </button>
            </div>
          </div>
          ${submitHtml}
          <div class="ccloud-readonly-section">
            <div class="ccloud-section-title">只读状态检查</div>
            <div class="ccloud-readonly-actions">
              <button type="button" class="ccloud-btn" data-act="ccloud-list-pipelines" ${dc.loadingPipelines ? 'disabled' : ''}>
                ${dc.loadingPipelines ? '查询中…' : '查询历史变更流水线（只读）'}
              </button>
            </div>
            ${pipelinesHtml}
          </div>
        </div>` : ''}
    </section>`
}

async function runQuery(tab: QueryTab, allowProduction = false): Promise<void> {
  if (!tab.connectionId) { toast('请先选择或新建连接', 'error'); return }
  const sql = getEditorEffectiveSql(tab)
  if (!sql.trim()) { toast('请输入 SQL 语句', 'error'); return }
  const conn = connectionFor(tab)
  if (conn?.engine === 'ccloud') {
    const detected = detectWriteSqlStatement(sql, ccloudDialectFor(conn))
    if (detected.isWrite) {
      tab.error = `CCloud 上方查询严格只读，已拦截 ${detected.keyword ?? '写入'} 语句。请点击「带入下方数据库变更」提交变更。`
      renderPane()
      renderStatus()
      return
    }
  }
  const loadId = ++tab.loadId
  tab.running = true
  tab.error = null
  renderPane()
  try {
    const connSchema = schemaStateFor(tab.connectionId)
    const querySchema = tab.schema || connSchema.activeSchema
    const answer = await request('db.query', {
      connectionId: tab.connectionId,
      sql,
      ...(querySchema ? { schema: querySchema } : {}),
      limit: state.rowLimit,
      ...(allowProduction ? { allowProduction: true } : {}),
      ...(!IS_NAVIGATOR ? { workbenchKey: activeWorkbenchKey(), tabId: tab.id } : {})
    })
    if (tab.loadId !== loadId) return
    if (answer.ok) {
      tab.rawResult = answer.result
      tab.result = shapeResult(answer.result, tab.sort, filtersFor(tab))
      tab.error = null
    } else if (answer.needsProductionConfirm) {
      tab.running = false
      renderPane()
      state.dialog = {
        kind: 'confirm',
        title: '生产连接写入确认',
        message: '当前连接已开启生产保护，即将执行非只读 SQL，请确认是否继续：',
        sql: [sql],
        confirmText: '确认执行'
      }
      confirmAction = () => {
        state.dialog = null
        renderDialog()
        void runQuery(tab, true)
      }
      renderDialog()
      return
    } else {
      tab.rawResult = null
      tab.result = null
      tab.error = answer.error
    }
    await loadHistory()
  } catch (error) {
    if (tab.loadId !== loadId) return
    tab.error = message(error)
  }
  tab.running = false
  renderPane()
  renderStatus()
  persistNow(true)
}

// ---------------------------------------------------------------- tabs ----------------------------------------------------------------

function newQuery(sql = 'SELECT 1;', schemaOverride?: string): QueryTab {
  const connId = workbenchScope?.connectionId ?? state.activeId
  const connection = state.connections.find((c) => c.id === connId) ?? activeConnection()
  const connSchema = schemaStateFor(connId)
  const schema = schemaOverride || workbenchScope?.schema || connSchema.activeSchema || connection?.database || ''
  const tab: QueryTab = {
    id: uid('q'), kind: 'query', title: '查询', connectionId: connId,
    sql, schema, schemas: [...connSchema.schemas], tables: schema === connSchema.activeSchema ? [...connSchema.tables] : [],
    rawResult: null, result: null, error: null, sort: [], filters: {}, running: false, loadId: 0, selected: null
  }
  state.tabs.push(tab)
  state.activeTabId = tab.id
  persistNow(true)
  renderAll()
  focusEditor(tab.id)
  return tab
}

function openTable(schema: string, name: string, connectionId: string | null = workbenchScope?.connectionId ?? state.activeId, startLoad = true): TableTab {
  const effectiveConnId = workbenchScope?.connectionId ?? connectionId
  const existing = state.tabs.find((t): t is TableTab =>
    t.kind === 'table' && t.connectionId === effectiveConnId && t.schema === schema && t.table === name
  )
  if (existing) {
    state.selectedTable = { schema, table: name, connectionId: effectiveConnId }
    selectTab(existing.id)
    if (startLoad && !existing.result && !existing.running) void loadTable(existing, existing.offset)
    return existing
  }
  const connSchema = schemaStateFor(effectiveConnId)
  const info = connSchema.tables.find((table) => table.schema === schema && table.name === name)
  state.selectedTable = { schema, table: name, connectionId: effectiveConnId }
  const table: TableTab = {
    id: uid('t'), kind: 'table', title: name, connectionId: effectiveConnId,
    schema, table: name, columns: info?.columns ?? [], result: null, error: null,
    sort: [], filters: {}, offset: 0, offsetStack: [], pageSize: 100,
    drafts: new Map(), deleted: new Set(), nextTemp: 1,
    running: startLoad, loadId: 0, selected: null
  }
  state.tabs.push(table)
  state.activeTabId = table.id
  persistNow(true)
  collapseDrawerIfNarrow()
  renderAll()
  if (startLoad) void loadTable(table, 0)
  return table
}

function collapseDrawerIfNarrow(): void {
  if (window.innerWidth < 620) {
    state.sidebarCollapsed = true
    applyLayout()
  }
}

function closeTab(id: string): void {
  const handle = editors.get(id)
  if (handle) { handle.destroy(); editors.delete(id) }
  state.tabs = state.tabs.filter((tab) => tab.id !== id)
  if (state.activeTabId === id) state.activeTabId = state.tabs[state.tabs.length - 1]?.id ?? null
  persistNow()
  renderAll()
}

function selectTab(id: string): void {
  state.activeTabId = id
  persistNow()
  renderPane()
  renderStatus()
  renderTabs()
  focusEditor(id)
}

function focusEditor(id: string): void {
  const handle = editors.get(id)
  if (handle) window.setTimeout(() => handle.focus(), 0)
}

/** Switches the active connection in the sidebar & workspace binding without overwriting existing tabs' connectionId. */
function setConnection(id: string): void {
  state.activeId = id || null
  void request('db.connections.active', {
    id: state.activeId,
    ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
  })
  if (state.activeId) void loadSchemaForConnection(state.activeId)
  persistNow()
  collapseDrawerIfNarrow()
  renderAll()
}

// ---------------------------------------------------------------- grid editing ----------------------------------------------------------------

function rowTempId(tab: TableTab, rowIndex: number): string {
  return `r${tab.offset + rowIndex}`
}

function columnMap(tab: TableTab, cells: Cell[]): Record<string, Cell> {
  const record: Record<string, Cell> = {}
  tab.columns.forEach((column, index) => { record[column.name] = cells[index] ?? null })
  return record
}

function pkColumns(tab: TableTab): string[] {
  return tab.columns.filter((column) => column.key === 'PK').map((column) => column.name)
}

function editable(tab: Tab): boolean {
  if (tab.kind !== 'table') return false
  const connection = connectionFor(tab)
  return !connection?.readOnly && tab.columns.some((column) => column.key === 'PK')
}

function sameCellValue(a: Cell | undefined, b: Cell | undefined): boolean {
  const left = a === undefined ? null : a
  const right = b === undefined ? null : b
  if (left === null || right === null) return left === right
  return String(left) === String(right)
}

function editCell(tab: TableTab, rowIndex: number, column: number, value: Cell): void {
  const name = tab.columns[column]?.name
  if (!name) return
  const tempId = rowTempId(tab, rowIndex)
  const resultRows = tab.result?.rows ?? []
  const original = resultRows[rowIndex] ?? []
  const originalValues = columnMap(tab, original)
  const existing = tab.drafts.get(tempId)
  const current: Record<string, Cell> = { ...originalValues, ...(existing?.values ?? {}) }
  current[name] = value
  const diff: Record<string, Cell> = {}
  for (const columnName of Object.keys(originalValues)) {
    if (!sameCellValue(originalValues[columnName], current[columnName])) diff[columnName] = current[columnName]
  }
  if (Object.keys(diff).length === 0) {
    tab.drafts.delete(tempId)
    renderStatus()
    return
  }
  const key: Record<string, Cell> = {}
  for (const pk of pkColumns(tab)) key[pk] = originalValues[pk] ?? null
  tab.drafts.set(tempId, { tempId, kind: 'update', key, values: diff })
  renderStatus()
}

function addRow(tab: TableTab): void {
  const tempId = `new${tab.nextTemp++}`
  const values: Record<string, Cell> = {}
  for (const column of tab.columns) values[column.name] = null
  tab.drafts.set(tempId, { tempId, kind: 'insert', key: {}, values })
  renderPane()
  renderStatus()
}

function deleteRow(tab: TableTab, rowIndex: number): void {
  const tempId = rowTempId(tab, rowIndex)
  if (tab.drafts.get(tempId)?.kind === 'insert') {
    tab.drafts.delete(tempId)
  } else {
    const values = columnMap(tab, tab.result?.rows[rowIndex] ?? [])
    const key: Record<string, Cell> = {}
    for (const pk of pkColumns(tab)) key[pk] = values[pk] ?? null
    tab.deleted.add(tempId)
    tab.drafts.set(tempId, { tempId, kind: 'update', key, values })
  }
  renderPane()
  renderStatus()
}

function pendingEdits(tab: TableTab): RowEdit[] {
  const edits: RowEdit[] = []
  for (const draft of tab.drafts.values()) {
    if (tab.deleted.has(draft.tempId)) {
      edits.push({ kind: 'delete', tempId: draft.tempId, key: draft.key })
    } else if (draft.kind === 'insert') {
      edits.push({ kind: 'insert', tempId: draft.tempId, values: draft.values })
    } else {
      edits.push({ kind: 'update', tempId: draft.tempId, key: draft.key, values: draft.values })
    }
  }
  return edits
}

async function commitEdits(tab: TableTab): Promise<void> {
  const edits = pendingEdits(tab)
  if (!edits.length) { toast('没有待提交的更改', 'info'); return }
  const connection = connectionFor(tab)
  try {
    const preview = await request('db.edits', {
      connectionId: tab.connectionId, schema: tab.schema, table: tab.table, edits, mode: 'preview'
    })
    if (!preview.ok) { toast(preview.error, 'error'); return }
    state.dialog = {
      kind: 'confirm',
      title: '确认写入',
      message: `即将对 ${tab.schema}.${tab.table} 执行 ${edits.length} 条更改${connection?.production ? '（生产连接）' : ''}。`,
      sql: preview.sql,
      confirmText: '提交'
    }
    confirmAction = () => void doCommit(tab, edits, Boolean(connection?.production))
    renderDialog()
  } catch (error) {
    toast(message(error), 'error')
  }
}

async function doCommit(tab: TableTab, edits: RowEdit[], production: boolean): Promise<void> {
  try {
    const answer = await request('db.edits', {
      connectionId: tab.connectionId, schema: tab.schema, table: tab.table,
      edits, mode: 'commit', ...(production ? { allowProduction: true } : {})
    })
    if (!answer.ok) { toast(answer.error, 'error'); return }
    tab.drafts.clear()
    tab.deleted.clear()
    state.dialog = null
    confirmAction = null
    toast(`已提交 ${answer.rowsAffected} 行`, 'success')
    tab.offsetStack = []
    await loadTable(tab, 0)
  } catch (error) {
    toast(message(error), 'error')
  }
}

function rollbackEdits(tab: TableTab): void {
  tab.drafts.clear()
  tab.deleted.clear()
  toast('已回滚本地更改', 'success')
  void loadTable(tab, tab.offset)
}

// ---------------------------------------------------------------- shell rendering ----------------------------------------------------------------

function renderShell(): void {
  q('app').innerHTML = `
    <div class="wb ${IS_NAVIGATOR ? 'navigator' : ''}">
      <header class="toolbar" id="toolbar"></header>
      <div class="body" id="body">
        <aside class="sidebar" id="sidebar">
          <div class="sidebar-head">
            <input id="tree-search" class="search" type="search" placeholder="搜索连接 / 表 / 列" autocomplete="off">
            <button class="icon-btn" data-act="toggle-sidebar" title="折叠侧栏">‹</button>
          </div>
          <div class="tree" id="tree"></div>
        </aside>
        <div class="splitter-v" id="splitter-v" title="拖动调整宽度"></div>
        <div class="sidebar-backdrop" id="sidebar-backdrop" data-act="toggle-sidebar" title="关闭连接树"></div>
        <button class="sidebar-reopen" id="sidebar-reopen" data-act="toggle-sidebar" title="展开连接树">›</button>
        <main class="main">
          <div class="tabbar" id="tabbar"></div>
          <div class="panes" id="panes"></div>
          <div class="statusbar" id="statusbar"></div>
        </main>
      </div>
      <div class="dialog-layer" id="dialog-layer"></div>
      <div class="toast" id="toast"></div>
      <div class="tree-tooltip" id="tree-tooltip" hidden></div>
    </div>`
  applyLayout()
}

function applyLayout(): void {
  if (IS_NAVIGATOR) {
    q('body').classList.remove('sidebar-collapsed')
    return
  }
  q('sidebar').style.width = `${state.splitSidebar}px`
  q('body').classList.toggle('sidebar-collapsed', state.sidebarCollapsed)
}

function renderToolbar(): void {
  const active = activeConnection()
  const options = [
    '<option value="">— 选择连接 —</option>',
    ...state.connections.map((connection) => `
      <option value="${attr(connection.id)}" ${connection.id === state.activeId ? 'selected' : ''}>
        ${esc(connection.name)}${connection.readOnly ? ' (只读)' : ''}${connection.production ? ' (生产)' : ''}
      </option>`)
  ].join('')
  if (IS_NAVIGATOR) {
    q('toolbar').innerHTML = `
      <div class="brand"><span class="brand-mark">DB</span><span class="brand-name">DB Studio</span></div>
      <select class="conn-select" data-act="set-connection" title="当前连接">${options}</select>
      <button class="primary-btn new-conn-btn" data-act="new-connection" title="新建数据库连接（MySQL / PostgreSQL / SQLite / CCloud）">＋ 新建连接</button>
      <button class="icon-btn toolbar-icon-btn" data-act="refresh" title="刷新数据库信息" aria-label="刷新">↻</button>
      ${state.busy ? '<span class="busy-dot" title="正在加载"></span>' : ''}`
    return
  }
  const scopeBadgeHtml = workbenchScope
    ? (active
        ? `<div class="wb-scope-pill" title="${attr(workbenchScope.label)}">
             ${treeIcon('database', 'node-icon db-icon')}
             <span class="wb-scope-name">${esc(workbenchScope.label)}</span>
             ${active.ccloud?.env ? `<span class="conn-tag env-${attr(ccloudEnvTone(active.ccloud.env))}">${esc(active.ccloud.env)}</span>` : ''}
             ${active.readOnly ? '<span class="badge ro">只读</span>' : ''}
             ${active.production ? `<span class="badge ${active.engine === 'ccloud' ? 'env-pro' : 'prod'}">生产</span>` : ''}
           </div>`
        : `<div class="wb-scope-pill wb-scope-missing" title="该数据库连接已被移除">
             <span class="wb-scope-name">${esc(workbenchScope.label)}（已移除）</span>
           </div>`)
    : `<select class="conn-select" data-act="set-connection" title="当前连接">${options}</select>`
  q('toolbar').innerHTML = `
    <div class="brand"><span class="brand-mark">DB</span><span class="brand-name">DB Studio</span></div>
    ${scopeBadgeHtml}
    <span class="toolbar-sep"></span>
    ${workbenchScope ? '' : '<button class="tool-btn new-conn-btn" data-act="new-connection" title="新建连接（MySQL / PostgreSQL / SQLite / CCloud）">＋ 新建连接</button>'}
    <button class="tool-btn" data-act="new-query" title="新建查询标签 (Ctrl+T)" ${workbenchScope && !active ? 'disabled' : ''}>新建查询</button>
    <button class="tool-btn" data-act="refresh" title="刷新架构和数据" ${workbenchScope && !active ? 'disabled' : ''}>刷新</button>
    <button class="tool-btn secondary" data-act="export" title="导出当前结果">导出</button>
    <button class="tool-btn secondary" data-act="history" title="查询历史">历史</button>
    <button class="tool-btn secondary" data-act="transfer" title="表到表数据传输">数据传输</button>
    <button class="tool-btn secondary" data-act="import" title="导入 CSV / JSON 文件">导入</button>
    <button class="tool-btn secondary is-disabled" title="驱动已内置：MySQL / PostgreSQL / SQLite，无需单独管理">驱动管理</button>
    <div class="toolbar-spacer"></div>
    <div class="more-wrap">
      <button class="tool-btn" data-act="more" title="更多操作">更多 ▾</button>
      <div class="more-menu" id="more-menu" hidden>
        <button class="secondary" data-act="export">导出结果</button>
        <button class="secondary" data-act="history">查询历史</button>
        <button class="secondary" data-act="transfer">数据传输</button>
        <button class="secondary" data-act="import">导入文件</button>
        <button class="secondary is-disabled" title="驱动已内置">驱动管理</button>
        <button data-act="open-ddl">查看表 DDL</button>
        <button data-act="set-limit">行上限：${state.rowLimit}</button>
        <button data-act="about">关于</button>
      </div>
    </div>
    ${state.busy ? '<span class="busy-dot" title="正在加载"></span>' : ''}
    ${!workbenchScope ? (active ? `<span class="toolbar-conn ${active.readOnly ? 'ro' : ''}">${esc(active.name)}</span>` : '<span class="toolbar-conn muted">未连接</span>') : ''}`
}

const CCLOUD_ENV_LABEL: Record<string, string> = {
  pro: '生产 pro', uat: '预发 uat', test: '测试 test', dev: '开发 dev', stress: '压测 stress', unknown: '其他'
}

function renderSidebar(): void {
  const term = state.search.trim().toLowerCase()
  const groups = new Map<string, ConnectionMeta[]>()
  const ordered = [...state.connections].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  for (const connection of ordered) {
    const group = connection.group || '默认分组'
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(connection)
  }
  const html: string[] = []
  for (const [group, connections] of groups) {
    const groupKey = `g:${group}`
    const open = state.expanded.has(groupKey)
    const rendered = open ? connections.map((connection) => renderConnection(connection, term, group)).join('') : ''
    let groupTone = ccloudGroupEnvTone(group)
    if (!groupTone && connections.length > 0 && connections.every((c) => c.engine === 'ccloud')) {
      const tones = new Set(
        connections
          .map((c) => ccloudEnvTone(c.ccloud?.env || (c.production ? 'pro' : '')))
          .filter((tone) => tone !== 'neutral')
      )
      if (tones.size === 1) groupTone = [...tones][0]
    }
    html.push(`
      <div class="tree-group">
        <div class="tree-row group-row ${groupTone ? `env-group env-${attr(groupTone)}` : ''}" data-act="toggle-group" data-key="${attr(groupKey)}">
          <span class="twisty">${open ? '▾' : '▸'}</span>
          ${groupTone ? `<span class="env-dot env-${attr(groupTone)}" aria-hidden="true"></span>` : ''}
          <span class="group-name">${esc(group)}</span>
          <span class="count">${connections.length}</span>
        </div>
        ${open ? `<div class="tree-children group-children">${rendered}</div>` : ''}
      </div>`)
  }
  q('tree').innerHTML = html.length ? html.join('') : `
    <div class="tree-empty">
      <div class="tree-empty-icon">▤</div>
      <div>尚无数据库连接</div>
      <div class="tree-empty-sub">支持 MySQL、PostgreSQL、SQLite 与 CCloud CLI</div>
      <button class="primary-btn" data-act="new-connection">＋ 新建连接</button>
    </div>`
}

function tableDetailKey(connectionId: string, schema: string, table: string): string {
  return `${connectionId}:${schema}:${table}`
}

function ensureTableDetails(connectionId: string | null, schema: string, table: string): void {
  if (!connectionId) return
  const key = tableDetailKey(connectionId, schema, table)
  if (state.tableDetails[key] || state.tableDetailsLoading.has(key)) return
  state.tableDetailsLoading.add(key)
  renderSidebar()
  request('db.tableMeta', { connectionId, schema, table })
    .then((answer) => {
      state.tableDetailsLoading.delete(key)
      if (answer.ok) {
        state.tableDetails[key] = answer.details
        delete state.tableDetailsErrors[key]
        if (answer.details.columns?.length) {
          syncDiscoveredColumns(connectionId, schema, table, answer.details.columns)
        }
      } else {
        state.tableDetailsErrors[key] = answer.error
      }
      renderSidebar()
    })
    .catch((error) => {
      state.tableDetailsLoading.delete(key)
      state.tableDetailsErrors[key] = message(error)
      renderSidebar()
    })
}

function tableMatches(table: TableInfo, term: string): boolean {
  if (!term) return true
  return table.name.toLowerCase().includes(term) ||
    table.columns.some((column) => column.name.toLowerCase().includes(term))
}

function treeIcon(name: string, cls = ''): string {
  const paths: Record<string, string> = {
    connection: '<path d="M1.4 8.5c1.7-3.1 5.4-3.9 8.1-2.1l3.2-2.1-.9 3.4 1.7 2.6-3.4-.7c-2.5 2.1-6.4 2.4-8.7-1.1z"/><circle cx="4.6" cy="7.4" r=".7" fill="currentColor" stroke="none"/>',
    database: '<ellipse cx="8" cy="3.6" rx="5" ry="2"/><path d="M3 3.6v8.8c0 1.1 2.2 2 5 2s5-.9 5-2V3.6"/><path d="M3 8c0 1.1 2.2 2 5 2s5-.9 5-2"/>',
    table: '<rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.2"/><path d="M2.2 6.2h11.6M2.2 9.8h11.6M6 2.8v10.4M10 2.8v10.4"/>',
    view: '<path d="M1.5 8s2.4-3.8 6.5-3.8S14.5 8 14.5 8s-2.4 3.8-6.5 3.8S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="1.7"/>',
    procedure: '<path d="M4.2 2.2h6.6a1.2 1.2 0 011.2 1.2v9.2a1.2 1.2 0 01-1.2 1.2H4.8a1.6 1.6 0 01-1.6-1.6V3.2a1 1 0 011-1z"/><path d="M5.6 5h5M5.6 7.6h5M5.6 10.2h3.2"/>',
    function: '<path d="M6.2 2.3c-1.6 0-2 .8-2 2v1.3c0 .8-.4 1.4-1.4 2 .9.6 1.4 1.2 1.4 2v1.3c0 1.3.4 2.1 2 2.1M9.8 2.3c1.6 0 2 .8 2 2v1.3c0 .8.5 1.4 1.4 2-.9.6-1.4 1.2-1.4 2v1.3c0 1.3-.4 2.1-2 2.1"/>',
    trigger: '<path d="M9.2 1.4L3.7 9h4l-1.2 5.6L12.3 7H8.2z" fill="currentColor" stroke="none"/>',
    event: '<circle cx="8" cy="8" r="5.6"/><path d="M8 4.7V8l2.4 1.5"/>',
    query: '<path d="M2 4.4a1 1 0 011-1h3.1l1.5 1.5H13a1 1 0 011 1V12a1 1 0 01-1 1H3a1 1 0 01-1-1z"/>',
    fields: '<circle cx="2.9" cy="4.2" r=".8" fill="currentColor" stroke="none"/><circle cx="2.9" cy="8" r=".8" fill="currentColor" stroke="none"/><circle cx="2.9" cy="11.8" r=".8" fill="currentColor" stroke="none"/><path d="M5.6 4.2H13M5.6 8H13M5.6 11.8H13"/>',
    key: '<circle cx="5.3" cy="6" r="2.4"/><path d="M7.2 7.8l5.2 5.2M10.1 10.7l1.6-1.6"/>',
    link: '<path d="M6.2 10a3 3 0 010-4.2l1.8-1.8a3 3 0 014.2 4.2l-.9.9"/><path d="M9.8 6a3 3 0 010 4.2l-1.8 1.8a3 3 0 01-4.2-4.2l.9-.9"/>',
    partition: '<rect x="2.4" y="3" width="11.2" height="10" rx="1"/><path d="M2.4 8h11.2M8 3v10"/>',
    hash: '<path d="M6 2.5L5 13.5M11 2.5L10 13.5M2.8 6h10.4M2.2 10h10.4"/>',
    column: '<rect x="3" y="2.5" width="10" height="11" rx="1"/><path d="M5.5 6h5M5.5 9h5"/>',
    pin: '<path d="M5.2 1.8h5.6l-.9 4 1.9 1.8H4.2l1.9-1.8z"/><path d="M8 7.6V14"/>'
  }
  return `<span class="tree-icon ${cls}" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">${paths[name] ?? ''}</svg></span>`
}

function indexKindInfo(idx: TableIndexInfo): { short: string; full: string; cls: string } {
  const rawType = (idx.type ?? '').toUpperCase()
  if (idx.primary) return { short: '主键', full: '主键索引', cls: 'pk' }
  if (rawType === 'FULLTEXT') return { short: '全文', full: '全文索引', cls: 'ft' }
  if (rawType === 'SPATIAL') return { short: '空间', full: '空间索引', cls: 'ft' }
  if (idx.unique) return { short: '唯一', full: '唯一索引', cls: 'uq' }
  return { short: '普通', full: '普通索引', cls: '' }
}

function formatIndexColumns(idx: TableIndexInfo): string {
  return idx.columns
    .map((col) => {
      const part = idx.columnParts?.[col]
      return part ? `${col}(${part})` : col
    })
    .join(', ')
}

function positionTreeTooltip(tip: HTMLElement, target: HTMLElement): void {
  tip.style.left = '0px'
  tip.style.top = '0px'
  tip.hidden = false
  const rect = target.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const margin = 8
  // Place tooltip cleanly BELOW the hovered row (or ABOVE if near the bottom) so it NEVER obscures the row text!
  let top = rect.bottom + 4
  if (top + tipRect.height > window.innerHeight - margin) {
    const above = rect.top - tipRect.height - 4
    top = above >= margin ? above : Math.max(margin, window.innerHeight - tipRect.height - margin)
  }
  const maxLeft = Math.max(margin, window.innerWidth - tipRect.width - margin)
  const left = Math.max(margin, Math.min(rect.left + 8, maxLeft))
  tip.style.left = `${left}px`
  tip.style.top = `${top}px`
}

function onTreeMouseOver(event: MouseEvent): void {
  const el = event.target instanceof Element ? event.target : null
  const colTarget = el?.closest('.column-row') as HTMLElement | null
  const idxTarget = !colTarget ? (el?.closest('.index-row') as HTMLElement | null) : null
  const target = colTarget ?? idxTarget
  if (!target) return
  const tip = document.getElementById('tree-tooltip')
  if (!tip) return
  const d = target.dataset
  const items: Array<{ key: string; value: string; cls?: string }> = []
  if (colTarget) {
    items.push({ key: '名称', value: d.colName ?? '' })
    if (d.colType) items.push({ key: '类型', value: d.colType })
    items.push({ key: '可为空', value: d.colNullable === '1' ? '可为空' : '非空' })
    items.push({ key: '默认值', value: d.colHasDefault === '1' ? (d.colDefault === '' ? "'' (空字符串)" : (d.colDefault ?? '')) : '无' })
    items.push({ key: '索引/主键', value: d.colKey || '无' })
    if (d.colAuto === '1') items.push({ key: '自增', value: '是' })
    if (d.colCollation) items.push({ key: '排序规则', value: d.colCollation })
    const remark = (d.colComment ?? '').trim()
    items.push({ key: '备注', value: remark || '无', cls: remark ? 'tt-comment' : 'tt-muted' })
  } else if (idxTarget) {
    items.push({ key: '索引名', value: d.idxName ?? '' })
    items.push({ key: '类型', value: d.idxKind || '普通索引' })
    items.push({ key: '包含字段', value: d.idxCols || '无' })
    if (d.idxMethod) items.push({ key: '方法', value: d.idxMethod })
    if (d.idxComment) items.push({ key: '备注', value: d.idxComment, cls: 'tt-comment' })
  }
  tip.innerHTML = items.map(({ key, value, cls }) =>
    `<div class="tt-row${cls ? ` ${cls}` : ''}"><span class="tt-key">${esc(key)}</span><span class="tt-val">${esc(value)}</span></div>`
  ).join('')
  positionTreeTooltip(tip, target)
}

function onTreeMouseOut(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target.closest('.column-row, .index-row') : null
  if (!target) return
  const related = event.relatedTarget as Node | null
  if (related && target.contains(related)) return
  hideTreeTooltip()
}

function hideTreeTooltip(): void {
  const tip = document.getElementById('tree-tooltip')
  if (tip) tip.hidden = true
}

function columnKeyInfo(column: ColumnInfo, details: TableDetails | undefined): { cls: string; icon: string; labels: string[] } {
  const includesColumn = (columns: string[]) => columns.includes(column.name)
  const primary = column.key === 'PK' || Boolean(details?.indexes.some((idx) => Boolean(idx.primary) && includesColumn(idx.columns)))
  const unique = column.key === 'UNI' || Boolean(details?.indexes.some((idx) => idx.unique && !idx.primary && includesColumn(idx.columns)))
  const foreignKey = Boolean(details?.foreignKeys.some((fk) => includesColumn(fk.columns)))
  const ordinaryIndex = Boolean(details?.indexes.some((idx) => !idx.unique && !idx.primary && includesColumn(idx.columns)))
  const labels: string[] = []
  if (primary) labels.push('主键索引')
  if (unique) labels.push('唯一索引')
  if (foreignKey) labels.push('外键')
  if (ordinaryIndex) labels.push('普通索引')
  if (primary) return { cls: 'pk', icon: 'key', labels }
  if (unique) return { cls: 'uq', icon: 'hash', labels }
  if (foreignKey) return { cls: 'fk', icon: 'link', labels }
  if (ordinaryIndex || column.key) {
    if (!labels.length) labels.push(column.key === 'UNI' ? '唯一索引' : '普通索引')
    return { cls: 'ix', icon: 'hash', labels }
  }
  return { cls: 'plain', icon: 'column', labels }
}

function renderTableNode(table: TableInfo, connection: ConnectionMeta, term: string): string {
  const tableKeyId = `t:${connection.id}:${table.schema}:${table.name}`
  const tableOpen = state.expanded.has(tableKeyId)
  const tableSelected = state.selectedTable?.connectionId === connection.id
    && state.selectedTable?.schema === table.schema
    && state.selectedTable?.table === table.name
  const detailKey = tableDetailKey(connection.id, table.schema, table.name)
  const details = state.tableDetails[detailKey]
  const effectiveCols = mergeColumnInfoLists(table.columns, details?.columns)
  const columns = effectiveCols.filter((column) => !term || table.name.toLowerCase().includes(term) || column.name.toLowerCase().includes(term))
  const loading = state.tableDetailsLoading.has(detailKey)
  const error = state.tableDetailsErrors[detailKey]
  const catKey = (name: string): string => `tc:${connection.id}:${table.schema}:${table.name}:${name}`
  const category = (name: string, label: string, icon: string, cls: string, count: number | undefined, content: string): string => {
    const key = catKey(name)
    const open = state.expanded.has(key)
    const countText = count === undefined ? (loading ? '…' : '') : String(count)
    return `
      <div class="tree-row cat-row" data-act="toggle-table-cat" data-key="${attr(key)}"
           data-schema="${attr(table.schema)}" data-table="${attr(table.name)}" data-connection="${attr(connection.id)}" data-cat="${name}">
        <span class="twisty">${open ? '▾' : '▸'}</span>
        ${treeIcon(icon, `cat-icon ${cls}`)}
        <span class="node-label">${label}</span>
        <span class="cat-count">${countText}</span>
      </div>
      ${open ? `<div class="tree-children leaf-children">${content}</div>` : ''}`
  }
  const metaRow = (icon: string, cls: string, label: string, sub: string, tag = '', tagCls = '', extraClass = '', dataAttrs = ''): string => `
    <div class="tree-row meta-row ${extraClass}" ${extraClass.includes('index-row') ? '' : `title="${attr(label)}${sub ? ` ${attr(sub)}` : ''}"`} ${dataAttrs}>
      <span class="twisty blank"></span>
      ${treeIcon(icon, `cat-icon small ${cls}`)}
      <span class="meta-main">
        <span class="meta-name">${esc(label)}</span>
        ${tag ? `<span class="meta-tag ${tagCls}">${esc(tag)}</span>` : ''}
        ${sub ? `<span class="meta-sub">${esc(sub)}</span>` : ''}
      </span>
    </div>`
  const emptyRow = (text: string): string => `<div class="tree-row muted-row">${text}</div>`
  const pending = loading ? emptyRow('加载元数据…') : error ? emptyRow(`加载失败：${esc(error)}`) : emptyRow('— 暂无数据 —')
  const fieldsContent = columns.length
    ? columns.map((column) => {
        const info = columnKeyInfo(column, details)
        const keyLabel = info.labels.join('、') || '无'
        const hasDefault = column.defaultValue !== undefined && column.defaultValue !== null
        return `
        <div class="tree-row column-row" data-col-name="${attr(column.name)}" data-col-type="${attr(column.type)}"
             data-col-nullable="${column.nullable ? '1' : '0'}" data-col-key="${attr(keyLabel)}"
             data-col-has-default="${hasDefault ? '1' : '0'}" data-col-default="${attr(hasDefault ? String(column.defaultValue) : '')}"
             data-col-auto="${column.autoIncrement ? '1' : '0'}" data-col-collation="${attr(column.collation ?? '')}"
             data-col-comment="${attr(column.comment ?? '')}">
          <span class="twisty blank"></span>
          ${treeIcon(info.icon, `col-marker ${info.cls}`)}
          <span class="col-main"><span class="col-name-text">${esc(column.name)}</span><span class="col-type-text"> ${esc(column.type ? `(${column.type})` : '')}</span></span>
          ${column.nullable ? '<span class="col-null">可为空</span>' : '<span class="col-notnull">非空</span>'}
          ${column.comment ? `<span class="col-comment-text">${esc(column.comment)}</span>` : ''}
        </div>`
      }).join('')
    : (loading ? emptyRow('加载字段…') : emptyRow('无字段'))
  const indexesContent = details
    ? (details.indexes.length ? details.indexes.map((idx) => {
        const kind = indexKindInfo(idx)
        const colsText = formatIndexColumns(idx)
        const dataAttrs = `data-idx-name="${attr(idx.name)}" data-idx-kind="${attr(kind.full)}" data-idx-cols="${attr(colsText)}" data-idx-method="${attr(idx.type ?? '')}" data-idx-comment="${attr(idx.comment ?? '')}"`
        return metaRow('key', 'cat-indexes', idx.name, colsText ? `(${colsText})` : '', kind.short, kind.cls, 'index-row', dataAttrs)
      }).join('') : emptyRow('无索引'))
    : pending
  const fkContent = details
    ? (details.foreignKeys.length ? details.foreignKeys.map((fk) =>
        metaRow('link', 'cat-fks', fk.name, `${fk.columns.join(', ')} → ${fk.refTable}(${fk.refColumns.join(', ')})`)).join('') : emptyRow('无外键'))
    : pending
  const triggerContent = details
    ? (details.triggers.length ? details.triggers.map((tr) =>
        metaRow('trigger', 'cat-triggers', tr.name, [tr.timing, tr.event].filter(Boolean).join(' '))).join('') : emptyRow('无触发器'))
    : pending
  const partitionContent = details
    ? (details.partitions.length ? details.partitions.map((part) =>
        metaRow('partition', 'cat-partitions', part.name, [part.method, part.expression ? `(${part.expression})` : '', part.rows !== undefined ? `${part.rows} 行` : ''].filter(Boolean).join(' '))).join('') : emptyRow('无分区'))
    : pending
  return `
    <div class="tree-row table-row ${tableSelected ? 'selected' : ''}" data-act="toggle-table" data-key="${attr(tableKeyId)}"
         data-connection="${attr(connection.id)}" data-schema="${attr(table.schema)}" data-name="${attr(table.name)}"
         title="单击展开索引 / 字段等，点「数据」按钮查看前 100 行">
      <span class="twisty">${tableOpen ? '▾' : '▸'}</span>
      ${treeIcon(table.kind === 'view' ? 'view' : 'table', `node-icon ${table.kind}`)}
      <span class="node-label">${esc(table.name)}</span>
      ${table.comment ? `<span class="table-comment" title="${attr(table.comment)}">${esc(table.comment)}</span>` : ''}
      ${table.kind === 'view' ? '<span class="badge">VIEW</span>' : ''}
      <button class="row-btn ddl-btn" data-act="open-table" data-connection="${attr(connection.id)}" data-schema="${attr(table.schema)}" data-name="${attr(table.name)}" title="查看前 100 行数据">数据</button>
      <button class="row-btn ddl-btn" data-act="open-ddl" data-schema="${attr(table.schema)}" data-table="${attr(table.name)}" data-connection="${attr(connection.id)}" title="查看表 DDL">DDL</button>
    </div>
    ${tableOpen ? `
      <div class="tree-children table-children">
        ${category('fields', '字段', 'fields', 'cat-fields', effectiveCols.length || (loading ? undefined : 0), fieldsContent)}
        ${category('indexes', '索引', 'key', 'cat-indexes', details?.indexes.length, indexesContent)}
        ${category('fks', '外键', 'link', 'cat-fks', details?.foreignKeys.length, fkContent)}
        ${category('triggers', '触发器', 'trigger', 'cat-triggers', details?.triggers.length, triggerContent)}
        ${category('partitions', '分区', 'partition', 'cat-partitions', details?.partitions.length, partitionContent)}
      </div>
    ` : ''}`
}

function renderSchemaNode(connection: ConnectionMeta, connSchema: ConnSchemaState, schema: string, term: string): string {
  const active = schema === connSchema.activeSchema
  const schemaKey = `s:${connection.id}:${schema}`
  const schemaOpen = state.expanded.has(schemaKey)
  const pinKey = `${connection.id}:${schema}`
  const pinned = state.pinnedDatabases.has(pinKey)
  const openDbButton = IS_NAVIGATOR
    ? `<button class="row-btn wb-open-btn" data-act="open-database" data-connection="${attr(connection.id)}" data-schema="${attr(schema)}" title="打开该数据库的独立工作台页面" aria-label="打开该数据库的独立工作台页面">工作台</button>`
    : ''
  const pinButton = `<button class="row-btn pin-btn ${pinned ? 'pinned always-visible' : ''}" data-act="toggle-db-pin" data-connection="${attr(connection.id)}" data-schema="${attr(schema)}" title="${pinned ? '取消置顶数据库' : '置顶数据库'}">${treeIcon('pin')}</button>`
  if (!active) {
    if (term && !schema.toLowerCase().includes(term)) return ''
    return `
      <div class="tree-row schema-row" data-act="toggle-schema" data-key="${attr(schemaKey)}" data-connection="${attr(connection.id)}" data-schema="${attr(schema)}" title="点击展开并打开该数据库的独立工作台">
        <span class="twisty">${schemaOpen ? '▾' : '▸'}</span>${treeIcon('database', 'node-icon db-icon')}
        <span class="node-label">${esc(schema)}</span>
        <span class="row-actions">${openDbButton}${pinButton}</span>
      </div>`
  }
  const tableList = connSchema.tables.filter((table) => table.kind === 'table' && tableMatches(table, term))
  const viewList = connSchema.tables.filter((table) => table.kind === 'view' && tableMatches(table, term))
  const allTables = connSchema.tables.filter((table) => table.kind === 'table').length
  const allViews = connSchema.tables.filter((table) => table.kind === 'view').length
  const objects = connSchema.objects
  const catKey = (name: string): string => `dc:${connection.id}:${schema}:${name}`
  const category = (name: string, label: string, icon: string, cls: string, count: number | undefined, content: string, forceOpen = false): string => {
    const key = catKey(name)
    const open = forceOpen || state.expanded.has(key)
    return `
      <div class="tree-row cat-row" data-act="toggle-db-cat" data-key="${attr(key)}" data-schema="${attr(schema)}" data-connection="${attr(connection.id)}">
        <span class="twisty">${open ? '▾' : '▸'}</span>
        ${treeIcon(icon, `cat-icon ${cls}`)}
        <span class="node-label">${label}</span>
        ${count === undefined ? '' : `<span class="cat-count">${count}</span>`}
      </div>
      ${open ? `<div class="tree-children cat-children">${content}</div>` : ''}`
  }
  const objRows = (items: SchemaObjects['procedures'], icon: string, cls: string): string => items.length
    ? items.map((item) => `
        <div class="tree-row meta-row" title="${attr(item.name)} ${attr(item.detail ?? '')}">
          <span class="twisty blank"></span>
          ${treeIcon(icon, `cat-icon small ${cls}`)}
          <span class="meta-main">
            <span class="meta-name">${esc(item.name)}</span>
            ${item.detail ? `<span class="meta-sub">${esc(item.detail)}</span>` : ''}
          </span>
        </div>`).join('')
    : `<div class="tree-row muted-row">— 暂无 —</div>`
  const tableContent = tableList.length ? tableList.map((table) => renderTableNode(table, connection, term)).join('') : `<div class="tree-row muted-row">— 无匹配表 —</div>`
  const viewContent = viewList.length ? viewList.map((table) => renderTableNode(table, connection, term)).join('') : `<div class="tree-row muted-row">— 无匹配视图 —</div>`
  return `
    <div class="tree-row schema-row ${active ? 'active' : ''}" data-act="toggle-schema" data-key="${attr(schemaKey)}" data-connection="${attr(connection.id)}" data-schema="${attr(schema)}" title="数据库：${attr(schema)}（点击打开独立工作台，点箭头收起）">
      <span class="twisty">${schemaOpen ? '▾' : '▸'}</span>${treeIcon('database', 'node-icon db-icon')}
      <span class="node-label">${esc(schema)}</span>
      <span class="row-actions">${openDbButton}${pinButton}</span>
    </div>
    ${active && schemaOpen ? `
      <div class="tree-children schema-children">
        ${category('tables', '表', 'table', 'cat-tables', allTables, tableContent, Boolean(term))}
        ${category('views', '视图', 'view', 'cat-views', allViews, viewContent, Boolean(term))}
        ${category('procedures', '存储过程', 'procedure', 'cat-procs', objects.procedures.length, objRows(objects.procedures, 'procedure', 'cat-procs'))}
        ${category('functions', '函数', 'function', 'cat-funcs', objects.functions.length, objRows(objects.functions, 'function', 'cat-funcs'))}
        ${category('triggers', '触发器', 'trigger', 'cat-triggers', objects.triggers.length, objRows(objects.triggers, 'trigger', 'cat-triggers'))}
        ${category('events', '事件', 'event', 'cat-events', objects.events.length, objRows(objects.events, 'event', 'cat-events'))}
        <div class="tree-row action-row" data-act="new-query" data-connection="${attr(connection.id)}" data-schema="${attr(schema)}" title="新建查询">
          <span class="twisty blank"></span>${treeIcon('query', 'cat-icon cat-query')}
          <span class="node-label">查询</span>
        </div>
      </div>
    ` : ''}`
}

/**
 * Decluttered connection row indicators: suppresses redundant CCloud / 只读 / 生产 pills
 * when the parent group header (e.g. `CCloud · pro` / `CCloud · test`) already conveys them.
 */
function connectionIndicators(connection: ConnectionMeta, groupName: string): { html: string; title: string } {
  const groupLower = groupName.toLowerCase()
  const groupHasCCloud = groupLower.includes('ccloud')
  const parts: string[] = []
  const metaNotes: string[] = [connection.name]
  if (connection.engine === 'ccloud') {
    const envRaw = connection.ccloud?.env || (connection.production ? 'pro' : 'unknown')
    const tone = ccloudEnvTone(envRaw)
    const envLabel = CCLOUD_ENV_LABEL[envRaw] ?? envRaw
    metaNotes.push(`CCloud (${envRaw}) · 只读`)
    if (connection.production) metaNotes.push('生产环境')
    if (!groupHasCCloud) {
      parts.push(`<span class="conn-tag env-${attr(tone)}">CCloud · ${esc(envRaw)}</span>`)
    } else if (tone !== 'neutral') {
      parts.push(`<span class="env-dot env-${attr(tone)}" title="${attr(`${envLabel} · 只读`)}"></span>`)
    }
  } else {
    metaNotes.push(connection.engine.toUpperCase())
    if (connection.production) {
      metaNotes.push('生产保护')
      parts.push('<span class="conn-tag prod">生产</span>')
    }
    if (connection.readOnly) {
      metaNotes.push('只读')
      parts.push('<span class="conn-tag muted">只读</span>')
    }
  }
  return { html: parts.join(''), title: metaNotes.join(' · ') }
}

/** Each connection renders ONLY its own `schemasByConn[connection.id]` — never the active connection's tables. */
function renderConnection(connection: ConnectionMeta, term: string, groupName = ''): string {
  const key = `c:${connection.id}`
  const open = state.expanded.has(key)
  const active = connection.id === state.activeId
  const connSchema = schemaStateFor(connection.id)
  const hasMatch = connSchema.schemas.some((schema) => {
    if (schema === connSchema.activeSchema) return !term || connSchema.tables.some((table) => tableMatches(table, term))
    return schema.toLowerCase().includes(term)
  })
  const matched = !term || connection.name.toLowerCase().includes(term) || hasMatch
  if (!matched) return ''
  const orderedSchemas = [...connSchema.schemas].sort((a, b) => {
    const pa = state.pinnedDatabases.has(`${connection.id}:${a}`)
    const pb = state.pinnedDatabases.has(`${connection.id}:${b}`)
    if (pa !== pb) return pa ? -1 : 1
    return 0
  })
  const bodyHtml = connSchema.loading && orderedSchemas.length === 0
    ? '<div class="tree-row muted-row">正在加载数据库…</div>'
    : connSchema.error && orderedSchemas.length === 0
      ? `<div class="tree-row muted-row">加载失败：${esc(connSchema.error)}</div>`
      : orderedSchemas.length
        ? orderedSchemas.map((schema) => renderSchemaNode(connection, connSchema, schema, term)).join('')
        : '<div class="tree-row muted-row">点击展开加载数据库</div>'
  const indicator = connectionIndicators(connection, groupName || connection.group || '')
  const connColor = connection.engine === 'ccloud'
    ? ccloudEnvColorToken(connection.ccloud?.env || (connection.production ? 'pro' : ''))
    : (connection.color || 'accent')
  return `
    <div class="tree-connection" data-conn-id="${attr(connection.id)}">
      <div class="tree-row conn-row ${active ? 'active' : ''}" data-act="toggle-connection" data-key="${attr(key)}" data-id="${attr(connection.id)}" title="${attr(indicator.title)}">
        <span class="twisty">${open ? '▾' : '▸'}</span>
        ${treeIcon('connection', `node-icon conn-icon c-${connColor}`)}
        <span class="node-label">${esc(connection.name)}</span>
        ${indicator.html}
        <span class="row-actions ${connection.pinned ? 'has-pinned' : ''}">
          ${IS_NAVIGATOR && isSingleDbMeta(connection) ? `<button class="row-btn wb-open-btn" data-act="open-database" data-connection="${attr(connection.id)}" data-schema="${attr(connSchema.activeSchema || connection.database || '')}" title="打开该数据库的独立工作台页面" aria-label="打开该数据库的独立工作台页面">工作台</button>` : ''}
          <button class="row-btn pin-star ${connection.pinned ? 'pinned always-visible' : ''}" data-act="toggle-pin" data-id="${attr(connection.id)}" title="${connection.pinned ? '取消置顶' : '置顶连接'}">${connection.pinned ? '★' : '☆'}</button>
          ${connection.engine === 'ccloud' ? '' : `<button class="row-btn" data-act="edit-connection" data-id="${attr(connection.id)}" title="编辑连接">✎</button>`}
          <button class="row-btn danger-btn" data-act="remove-connection" data-id="${attr(connection.id)}" title="从列表移除连接">×</button>
        </span>
      </div>
      ${open ? `<div class="tree-children conn-children">${bodyHtml}</div>` : ''}
    </div>`
}

function renderTabs(): void {
  q('tabbar').innerHTML = `
    <div class="tabs">${state.tabs.map((tab) => `
      <div class="tab ${tab.id === state.activeTabId ? 'active' : ''}" data-act="select-tab" data-id="${attr(tab.id)}">
        <span class="tab-icon">${tab.kind === 'query' ? '⌘' : '▤'}</span>
        <span class="tab-title">${esc(tab.title)}</span>
        ${tab.kind === 'table' && (tab.drafts.size > 0) ? '<span class="dirty-dot" title="有未提交更改"></span>' : ''}
        <button class="tab-close" data-act="close-tab" data-id="${attr(tab.id)}" title="关闭">×</button>
      </div>`).join('')}</div>
    <button class="tab-plus" data-act="new-query" title="新建查询">＋</button>`
}

function renderPane(): void {
  const pane = q('panes')
  if (!IS_NAVIGATOR && workbenchScope && !state.connections.some((c) => c.id === workbenchScope!.connectionId)) {
    pane.innerHTML = `
      <div class="welcome">
        <div class="welcome-title">${esc(workbenchScope.label)}</div>
        <div class="welcome-sub">该数据库连接已从列表移除。可关闭此工作台标签页，或在右侧 DB Studio 面板重新添加连接。</div>
      </div>`
    renderStatus()
    return
  }
  const tab = activeTab()
  if (!tab) {
    if (state.bootLoading) {
      pane.innerHTML = loadingHtml(state.bootLoading)
      renderStatus()
      return
    }
    pane.innerHTML = `
      <div class="welcome">
        <div class="welcome-title">${workbenchScope ? esc(workbenchScope.label) : 'DB Studio 工作台'}</div>
        <div class="welcome-sub">新建查询编写 SQL，或从 DB Studio 连接树点击表的数据按钮开始浏览数据。</div>
        <div class="welcome-actions">
          <button class="primary-btn" data-act="new-query">＋ 新建查询</button>
          ${workbenchScope ? '' : '<button class="tool-btn" data-act="new-connection">新建连接</button>'}
        </div>
      </div>`
    renderStatus()
    return
  }

  if (tab.kind === 'query') {
    const connection = connectionFor(tab)
    const connSchema = schemaStateFor(tab.connectionId)
    const querySchemas = tab.schemas?.length ? tab.schemas : connSchema.schemas
    const selectedSchema = tab.schema || workbenchScope?.schema || connSchema.activeSchema
    const queryConnHtml = workbenchScope
      ? `<span class="pane-target">${esc(connection?.name ?? workbenchScope.label)}${selectedSchema && selectedSchema !== connection?.name ? ` · ${esc(selectedSchema)}` : ''}</span>`
      : `<select class="mini-select query-conn-select" data-act="set-query-connection" title="查询连接">
           ${state.connections.map((item) => `<option value="${attr(item.id)}" ${item.id === tab.connectionId ? 'selected' : ''}>${esc(item.name)}</option>`).join('')}
           ${!connection ? '<option value="" selected>未连接</option>' : ''}
         </select>
         <select class="mini-select query-schema-select" data-act="set-query-schema" title="查询数据库 / Schema">
           ${querySchemas.map((name) => `<option value="${attr(name)}" ${name === selectedSchema ? 'selected' : ''}>${esc(name)}</option>`).join('')}
         </select>`
    pane.innerHTML = `
      <div class="pane query-pane" data-tab="${attr(tab.id)}">
        <div class="editor-section" style="height:${Math.round(state.splitPane * 100)}%">
          <div class="pane-bar">
            <button class="primary-btn" data-act="execute" ${tab.running ? 'disabled' : ''}>▶ 执行</button>
            <span class="pane-hint">选中部分执行 · Ctrl/Cmd+Enter</span>
            <span class="pane-spacer"></span>
            ${queryConnHtml}
            <select class="mini-select" data-act="set-row-limit" title="行上限">
              ${[50, 200, 500, 1000].map((limit) => `<option value="${limit}" ${limit === state.rowLimit ? 'selected' : ''}>${limit} 行</option>`).join('')}
            </select>
          </div>
          <div class="cm-host" id="cm-host"></div>
          <div id="ccloud-write-banner-host">${renderCCloudWriteBannerHtml(tab, connection)}</div>
          ${tab.error ? `<div class="inline-error">${esc(tab.error)}</div>` : ''}
        </div>
        <div class="splitter-h" id="splitter-h" title="拖动调整结果区高度"></div>
        <div class="result-section">
          <div class="result-bar">
            <span class="result-label">结果</span>
            ${tab.result ? `<span class="result-meta">${tab.result.rowCount} 行 · ${tab.result.columns.length} 列 · ${tab.result.durationMs} ms${tab.result.truncated ? ' · 已截断' : ''}</span>` : ''}
            <span class="pane-spacer"></span>
            <button class="mini-btn" data-act="export">导出</button>
          </div>
          ${tab.running ? loadingHtml(tabLoadingLabel(tab)) : tab.result ? gridHtml(tab, false) : '<div class="grid-empty">运行查询以查看结果</div>'}
        </div>
        ${renderCCloudDbChangeSectionHtml(tab, connection)}
      </div>`
    mountEditor(tab)
    renderStatus()
    return
  }

  const connection = connectionFor(tab)
  const canEdit = editable(tab)
  const pk = pkColumns(tab)
  const pageNumber = tab.offsetStack.length + 1
  pane.innerHTML = `
    <div class="pane table-pane" data-tab="${attr(tab.id)}">
      <div class="pane-bar">
        <span class="table-title">${esc(tab.schema)}.${esc(tab.table)}</span>
        ${connection?.ccloud?.env ? `<span class="badge env-${attr(ccloudEnvTone(connection.ccloud.env))}">${esc(connection.ccloud.env)}</span>` : ''}
        ${connection?.readOnly ? '<span class="badge ro">只读连接</span>' : ''}
        ${connection?.production ? `<span class="badge ${connection.engine === 'ccloud' ? 'env-pro' : 'prod'}">生产</span>` : ''}
        ${canEdit ? '<span class="pane-hint">双击单元格编辑</span>' : ''}
        <span class="pane-spacer"></span>
        <button class="mini-btn" data-act="refresh-table">刷新</button>
        <button class="mini-btn" data-act="open-ddl">DDL</button>
        <button class="mini-btn" data-act="export">导出</button>
      </div>
      ${!canEdit ? `<div class="notice-bar">${connection?.readOnly ? '只读连接：已禁用编辑。' : pk.length ? '' : '该表没有主键，已禁用编辑以避免误写。'}</div>` : ''}
      <div class="result-section table-result">
        ${gridHtml(tab, canEdit)}
      </div>
      <div class="table-actions">
        <button class="mini-btn" data-act="add-row" ${canEdit ? '' : 'disabled'}>＋ 新增行</button>
        <button class="mini-btn" data-act="delete-row" ${canEdit ? '' : 'disabled'}>删除行</button>
        <button class="mini-btn" data-act="commit-edits" ${canEdit ? '' : 'disabled'}>提交</button>
        <button class="mini-btn" data-act="rollback-edits" ${canEdit ? '' : 'disabled'}>回滚</button>
        <span class="pane-spacer"></span>
        <button class="mini-btn" data-act="prev-page" ${tab.offset === 0 ? 'disabled' : ''}>‹ 上一页</button>
        <span class="page-label">第 ${pageNumber} 页（偏移 ${tab.offset}）</span>
        <button class="mini-btn" data-act="next-page" ${tab.result?.truncated ? '' : 'disabled'}>下一页 ›</button>
        <label class="page-size">每页
          <select data-act="set-page-size" title="每页行数">
            ${[50, 100, 200, 500].map((size) => `<option value="${size}" ${size === tab.pageSize ? 'selected' : ''}>${size}</option>`).join('')}
          </select> 行
        </label>
      </div>
    </div>`
  renderStatus()
}

function mountEditor(tab: QueryTab): void {
  const host = q('cm-host')
  const conn = connectionFor(tab)
  const engine = conn?.engine ?? 'sqlite'
  const connSchema = schemaStateFor(tab.connectionId)
  const tables = tab.tables?.length ? tab.tables : (tab.schema === connSchema.activeSchema ? connSchema.tables : [])
  const namespace = tablesToNamespace(tables, conn)
  let handle = editors.get(tab.id)
  if (!handle) {
    handle = createEditor(host, tab.sql, engine,
      (sql) => {
        tab.sql = sql
        updateCCloudWriteBannerInPlace(tab)
        persistNow(false)
      },
      () => void runQuery(tab),
      namespace,
      conn?.ccloud?.resourceType)
    editors.set(tab.id, handle)
  } else {
    host.appendChild(handle.view.dom)
  }
  if (handle.getSql() !== tab.sql) handle.setSql(tab.sql)
  handle.setContext(engine, namespace, conn?.ccloud?.resourceType)
}

function gridHtml(tab: Tab, _canEdit: boolean): string {
  const result = tab.result
  if (!result) {
    if (tab.running) return loadingHtml(tabLoadingLabel(tab))
    if (tab.error) return `<div class="grid-empty grid-error">${esc(tab.error)}</div>`
    return '<div class="grid-empty">无数据</div>'
  }
  const types = result.columnTypes ?? []
  const columnInfos = new Map(tab.kind === 'table' ? tab.columns.map((column) => [column.name, column]) : [])
  const baseRow = tab.kind === 'table' ? tab.offset : 0
  const header = result.columns.map((name, index) => {
    const info = columnInfos.get(name)
    const type = info?.type ?? types[index] ?? ''
    const key = info?.key === 'PK' ? '<span class="col-pk">PK</span>' : ''
    const comment = info?.comment ? `<span class="col-comment" title="备注：${attr(info.comment)}">${esc(info.comment)}</span>` : ''
    const titleParts = [name, type, info?.comment ? `备注：${info.comment}` : ''].filter(Boolean).join(' · ')
    return `
      <th data-act="sort-column" data-col="${attr(name)}" title="${attr(titleParts)}">
        <span class="col-head-top"><span class="col-name">${esc(name)}</span>${key}<span class="sort-ind">${sortIndicator(tab.sort, name)}</span></span>
        <span class="col-head-sub"><span class="col-type">${esc(type)}</span>${comment}</span>
      </th>`
  }).join('')
  const filterRow = `<tr class="filter-row">
    <td class="row-num"></td>
    ${result.columns.map((name) => `<td><input data-act="filter-input" data-col="${attr(name)}"
      value="${attr(tab.filters[name] ?? '')}" placeholder="筛选…" title="支持 >10 / =x / NULL / 文本包含"></td>`).join('')}
  </tr>`
  const rows = result.rows.map((cells, rowIndex) => {
    const tempId = tab.kind === 'table' ? rowTempId(tab, rowIndex) : String(rowIndex)
    const dirty = tab.kind === 'table' && tab.drafts.has(tempId)
    const deleted = tab.kind === 'table' && tab.deleted.has(tempId)
    const rowDraft = tab.kind === 'table' && !deleted ? tab.drafts.get(tempId) : undefined
    const cellHtml = cells.map((originalCell, colIndex) => {
      const colName = tab.kind === 'table' ? (tab.columns[colIndex]?.name ?? result.columns[colIndex] ?? '') : (result.columns[colIndex] ?? '')
      const cell = rowDraft && Object.prototype.hasOwnProperty.call(rowDraft.values, colName) ? rowDraft.values[colName] : originalCell
      const isNull = cell === null
      const text = isNull ? 'NULL' : String(cell)
      const selected = tab.selected?.row === rowIndex && tab.selected?.col === colIndex
      const long = text.length > 60
      return `<td class="cell ${isNull ? 'is-null' : ''} ${selected ? 'selected' : ''}"
        data-act="cell-click" data-row="${rowIndex}" data-col="${colIndex}" data-tab="${attr(tab.id)}"
        data-null="${isNull ? '1' : '0'}" data-value="${attr(isNull ? '' : text)}" title="${attr(text)}">
        <span class="cell-text">${long ? esc(text.slice(0, 60)) + '…' : esc(text)}</span>
        ${long ? `<span class="cell-expand" data-act="cell-expand" data-value="${attr(text)}" title="查看完整值">⤢</span>` : ''}
      </td>`
    }).join('')
    return `<tr class="${dirty ? 'dirty' : ''} ${deleted ? 'deleted' : ''}" data-row="${rowIndex}"><td class="row-num">${baseRow + rowIndex + 1}</td>${cellHtml}</tr>`
  })
  const draftRows = tab.kind === 'table'
    ? [...tab.drafts.values()].filter((draft) => draft.kind === 'insert').map((draft) => `
        <tr class="draft-row" data-row="-1">
          <td class="row-num">+</td>
          ${result.columns.map((name) => {
            const value = draft.values[name]
            const isNull = value === null
            return `<td class="cell ${isNull ? 'is-null' : ''}" data-act="draft-cell"
              data-draft="${attr(draft.tempId)}" data-col="${attr(name)}" data-null="${isNull ? '1' : '0'}" data-value="${attr(value ?? '')}">
              <span class="cell-text">${isNull ? 'NULL' : esc(String(value))}</span></td>`
          }).join('')}
        </tr>`).join('')
    : ''
  return `
    <div class="grid-wrap">
      <table class="grid">
        <thead><tr><th class="row-head">#</th>${header}</tr>${filterRow}</thead>
        <tbody>${rows.join('')}${draftRows}</tbody>
      </table>
      ${result.truncated ? '<div class="grid-notice">结果已截断以保持响应体积，请缩小筛选范围或增加分页。</div>' : ''}
      ${result.notice ? `<div class="grid-notice">${esc(result.notice)}</div>` : ''}
    </div>`
}

function renderStatus(): void {
  const tab = activeTab()
  const connection = tab ? connectionFor(tab) : activeConnection()
  const result = tab?.result
  const parts = [
    `<span class="status-item">连接：<b>${esc(connection?.name ?? '未连接')}</b></span>`,
    tab ? `<span class="status-item">${tab.kind === 'query' ? 'SQL 查询' : '表数据'}</span>` : '',
    result ? `<span class="status-item">${result.rowCount} 行 × ${result.columns.length} 列</span>` : '',
    result ? `<span class="status-item">${result.durationMs} ms</span>` : '',
    tab?.kind === 'table' ? `<span class="status-item">页大小 ${tab.pageSize}</span>` : '',
    tab?.kind === 'table' ? `<span class="status-item">待提交 ${tab.drafts.size}</span>` : '',
    tab?.kind === 'table' ? `<span class="status-item status-sql" title="当前表查询">SELECT * FROM ${esc(tab.schema)}.${esc(tab.table)} LIMIT ${tab.pageSize}</span>` : '',
    `<span class="status-spacer"></span>`,
    `<button class="status-action" data-act="export">导出 CSV/JSON/SQL</button>`
  ]
  q('statusbar').innerHTML = parts.join('')
}

function renderDialog(): void {
  const host = q('dialog-layer')
  const dialog = state.dialog
  if (!dialog) { host.innerHTML = ''; host.classList.remove('open'); return }
  host.classList.add('open')
  let body = ''
  switch (dialog.kind) {
    case 'connection':
      body = connectionDialog(dialog)
      break
    case 'history':
      body = `<div class="dialog-head"><h3>查询历史（最近 50 条）</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body history-list">${state.history.length ? state.history.map((entry) => `
          <button class="history-item" data-act="history-restore" data-id="${attr(entry.id)}">
            <span class="history-sql">${esc(entry.sql.replace(/\s+/g, ' ').slice(0, 120))}</span>
            <span class="history-meta ${entry.ok ? 'ok' : 'bad'}">${esc(entry.connectionName)} · ${entry.ok ? `${entry.durationMs} ms` : '失败'}</span>
          </button>`).join('') : '<div class="empty">还没有执行过查询</div>'}</div>`
      break
    case 'ddl':
      body = `<div class="dialog-head"><h3>DDL · ${esc(dialog.schema)}.${esc(dialog.table)}</h3>
        <span class="pane-spacer"></span>
        <button class="mini-btn" data-act="refresh-ddl" ${dialog.loading ? 'disabled' : ''}>刷新</button>
        <button class="mini-btn" data-act="copy-ddl">复制</button>
        <button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body"><pre class="code-block ddl-code">${dialog.loading ? '加载中…' : esc(dialog.text)}</pre></div>`
      break
    case 'export':
      body = `<div class="dialog-head"><h3>导出结果</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body">
          <p class="dialog-note">导出当前标签的结果集（最多已加载的行）。</p>
          <div class="export-grid">
            <button class="export-card" data-act="export-do" data-format="csv"><b>CSV</b><span>逗号分隔，可用 Excel 打开</span></button>
            <button class="export-card" data-act="export-do" data-format="json"><b>JSON</b><span>逐行对象数组</span></button>
            <button class="export-card" data-act="export-do" data-format="sql"><b>SQL</b><span>INSERT 语句</span></button>
          </div>
        </div>`
      break
    case 'import':
      body = `<div class="dialog-head"><h3>导入文件到当前表</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body">
          <input type="file" id="import-file" accept=".csv,.json,text/csv,application/json">
          <p class="dialog-note">支持 CSV（首行为列名）和 JSON（对象数组）。解析后预览，再写入当前表。</p>
          ${dialog.message ? `<div class="notice-bar">${esc(dialog.message)}</div>` : ''}
          ${dialog.columns.length ? `<div class="preview-stat">已解析 ${dialog.rows.length} 行 · ${dialog.columns.length} 列：${esc(dialog.columns.join(', '))}</div>` : ''}
          <div class="dialog-actions">
            <button class="mini-btn" data-act="import-apply" ${dialog.rows.length ? '' : 'disabled'}>导入 ${dialog.rows.length} 行</button>
          </div>
        </div>`
      break
    case 'transfer':
      body = `<div class="dialog-head"><h3>数据传输（表 → 表）</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body">
          <p class="dialog-note">将当前表的已加载行写入目标表。按列名相同匹配，目标表需存在且可写。</p>
          <label class="field-label">目标连接</label>
          <select id="transfer-conn" data-act="transfer-conn">${state.connections.map((connection) => `
            <option value="${attr(connection.id)}" ${connection.id === dialog.target ? 'selected' : ''}>${esc(connection.name)}</option>`).join('')}</select>
          <label class="field-label">目标表</label>
          <select id="transfer-table" data-act="transfer-table" ${dialog.loading ? 'disabled' : ''}>
            ${dialog.loading
              ? '<option value="">加载目标连接表列表…</option>'
              : dialog.targetTables.length
                ? dialog.targetTables.map((table) => `<option value="${attr(tableKey(table.schema, table.name))}" ${tableKey(table.schema, table.name) === dialog.targetTable ? 'selected' : ''}>${esc(tableKey(table.schema, table.name))}</option>`).join('')
                : '<option value="">目标连接暂无可写表</option>'}
          </select>
          ${dialog.message ? `<div class="notice-bar">${esc(dialog.message)}</div>` : ''}
          <div class="dialog-actions"><button class="primary-btn" data-act="transfer-run" ${dialog.loading || !dialog.targetTable ? 'disabled' : ''}>开始传输</button></div>
        </div>`
      break
    case 'confirm':
      body = `<div class="dialog-head"><h3>${esc(dialog.title)}</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body">
          <p>${esc(dialog.message)}</p>
          ${dialog.sql?.length ? `<pre class="code-block">${esc(dialog.sql.join('\n'))}</pre>` : ''}
          <div class="dialog-actions">
            <button class="mini-btn" data-act="close-dialog">取消</button>
            <button class="primary-btn" data-act="confirm-yes">${esc(dialog.confirmText)}</button>
          </div>
        </div>`
      break
    case 'ccloud-db-change-confirm':
      body = `<div class="dialog-head"><h3>${dialog.isPro ? 'PRO 环境数据库变更二次确认' : '确认提交数据库变更'}</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body">
          ${dialog.isPro ? '<div class="ccloud-notice error ccloud-pro-alert" role="alert"><span class="ccloud-notice-icon" aria-hidden="true">⛔</span><div class="ccloud-notice-body"><strong>PRO 环境数据库变更（高危）</strong><span>变更将提交至生产库变更流水线，提交前请仔细核对 SQL 与影响范围。</span></div></div>' : ''}
          <div class="ccloud-kv ccloud-confirm-kv">
            <span>目标库</span><b class="ccloud-kv-val">${esc(dialog.targetSummary)}</b>
            <span>DBA 审批</span><b class="ccloud-kv-val">${dialog.needDbaApproval ? '需要' : '未指定（按默认策略）'}</b>
            ${dialog.needVerify ? `<span>验收步骤</span><b class="ccloud-kv-val">${esc(dialog.verifyStep)}</b>` : ''}
            <span>SQL 预审</span><b class="ccloud-kv-val">${dialog.auditSummary ? esc(dialog.auditSummary) : '尚未执行本地预审（建议先执行 SQL 预审）'}</b>
          </div>
          <pre class="code-block">${esc(dialog.sql)}</pre>
          <label class="ccloud-confirm-ack">
            <input type="checkbox" data-act="ccloud-confirm-check" ${dialog.acknowledged ? 'checked' : ''}>
            <span>我已核对目标环境与变更 SQL，确认通过 CCloud 流水线提交本次数据库变更（不自动重试）。</span>
          </label>
          <div class="dialog-actions">
            <button class="ccloud-btn" data-act="close-dialog">取消</button>
            <button class="ccloud-btn ${dialog.isPro ? 'danger-solid-btn' : 'primary'}" data-act="ccloud-confirm-submit" ${dialog.acknowledged ? '' : 'disabled'}>
              ${dialog.isPro ? '确认提交 PRO 变更' : '确认提交数据库变更'}
            </button>
          </div>
        </div>`
      break
    case 'value':
      body = `<div class="dialog-head"><h3>${esc(dialog.title)}</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body"><pre class="code-block">${esc(dialog.value)}</pre>
          <div class="dialog-actions"><button class="mini-btn" data-act="copy-value">复制完整值</button></div></div>`
      break
    case 'about':
      body = `<div class="dialog-head"><h3>关于 DB Studio</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
        <div class="dialog-body"><p>原生 Orca 数据库工作台。支持 SQLite / PostgreSQL / MySQL 与 CCloud CLI（只读）。</p>
          <p>所有数据库访问都经 trusted-worker 完成；密码只保存在 orca.secrets。</p>
          <p class="dialog-note">快捷键：Ctrl/Cmd+Enter 执行，Ctrl/Cmd+T 新建查询，Esc 关闭对话框。</p></div>`
      break
  }
  host.innerHTML = `<div class="dialog-backdrop" data-act="close-dialog"></div><div class="dialog">${body}</div>`
}

const ENGINE_LABELS: Record<Engine, string> = {
  sqlite: 'SQLite', postgres: 'PostgreSQL', mysql: 'MySQL', ccloud: 'CCloud CLI（只读）'
}

function ccloudResourceCard(entry: CCloudRankedResource, selectedKey: string): string {
  const { item, tier, reasons } = entry
  const key = ccloudResourceKey(item)
  const selected = key === selectedKey
  const envLabel = CCLOUD_ENV_LABEL[item.env] ?? item.env
  const envTone = ccloudEnvTone(item.env)
  const pills = (reasons ?? []).map((reason) =>
    `<span class="ccloud-pill tier-${attr(tier ?? 'other')}">${esc(reason)}</span>`
  ).join('')
  const subParts = [
    ...(item.identity && item.identity !== item.name ? [`库: ${item.identity}`] : []),
    item.masterHost || `cluster:${item.clusterId} #${item.resourceId}`,
    ...(item.desc ? [item.desc] : [])
  ]
  return `
    <button type="button" class="ccloud-card ${selected ? 'selected' : ''}"
      data-act="ccloud-select-resource" data-key="${attr(key)}">
      <div class="ccloud-card-top">
        <span class="ccloud-card-name">${esc(item.name)}</span>
        <span class="ccloud-pill env-${attr(item.env)} env-tone-${attr(envTone)}">${esc(envLabel)}</span>
        <span class="ccloud-pill">${esc(item.resourceType)}</span>
        ${item.production ? '<span class="ccloud-pill env-pro env-tone-pro">生产只读</span>' : ''}
      </div>
      <div class="ccloud-card-sub">${esc(subParts.join(' · '))}</div>
      ${pills ? `<div class="ccloud-card-reasons">${pills}</div>` : ''}
    </button>`
}

function ccloudResourceListHtml(draft: FormDraft, config: CCloudConfigResponse | null): string {
  if (!config) return '<div class="field-note">请选择包含 .ccloud.yml 的项目</div>'
  const { recommended, others } = ccloudTieredForDraft(draft, config)
  const selected = ccloudSelectedResource(draft, config)
  const selectedKey = selected ? ccloudResourceKey(selected) : ''
  if (recommended.length === 0 && others.length === 0) {
    return '<div class="field-note">当前环境 / 搜索条件下无可用 SQL 数据库，可切换「全部环境」或清空关键词。</div>'
  }
  const hasSearch = Boolean(draft.ccloudDbFilter.trim())
  const openOthers = recommended.length === 0 || (hasSearch && others.length > 0)
  return `
    ${recommended.length ? `
      <div class="ccloud-section">
        <div class="ccloud-section-title">推荐：本项目相关库（${recommended.length}）</div>
        ${recommended.map((entry) => ccloudResourceCard(entry, selectedKey)).join('')}
      </div>` : ''}
    ${others.length ? `
      <details class="ccloud-others-details" ${openOthers ? 'open' : ''}>
        <summary>同团队 / 集群其他可见库（${others.length}）</summary>
        ${others.map((entry) => ccloudResourceCard(entry, selectedKey)).join('')}
      </details>` : ''}`
}

function ccloudDatabaseCount(draft: FormDraft, config: CCloudConfigResponse | null): string {
  const { recommended, others, totalInEnv } = ccloudTieredForDraft(draft, config)
  const visible = recommended.length + others.length
  return `匹配 ${visible} 个库（推荐 ${recommended.length} · 其他 ${others.length}${visible !== totalInEnv ? ` / 当前环境共 ${totalInEnv} 个` : ''}）`
}

/** Updates the tiered database list and count in place so the search input keeps focus. */
function renderCCloudDatabaseList(dialog: Extract<Dialog, { kind: 'connection' }>): void {
  const listEl = document.getElementById('ccloud-resource-list')
  if (listEl) listEl.innerHTML = ccloudResourceListHtml(dialog.draft, dialog.ccloudConfig ?? null)
  const count = document.getElementById('ccloud-db-count')
  if (count) count.textContent = ccloudDatabaseCount(dialog.draft, dialog.ccloudConfig ?? null)
}

function ccloudDialogFields(dialog: Extract<Dialog, { kind: 'connection' }>): string {
  const d = dialog.draft
  const config = dialog.ccloudConfig ?? null
  const selected = ccloudSelectedResource(d, config)
  const envOptions = [
    `<option value="non-pro" ${d.ccloudEnv === 'non-pro' ? 'selected' : ''}>全部非生产（自动排除 pro，test 优先）</option>`,
    `<option value="all" ${d.ccloudEnv === 'all' ? 'selected' : ''}>全部环境（含生产只读）</option>`,
    ...(config?.envs ?? []).map((item) =>
      `<option value="${attr(item)}" ${d.ccloudEnv === item ? 'selected' : ''}>仅 ${esc(CCLOUD_ENV_LABEL[item] ?? item)}</option>`)
  ].join('')
  const projects = dialog.ccloudProjects ?? []
  const projectOptions = [
    '<option value="">请选择项目</option>',
    ...projects.map((item) =>
      `<option value="${attr(item.id)}" ${d.ccloudProject === item.id ? 'selected' : ''}>${esc(item.name)}${esc(ccloudProjectHint(item))}</option>`)
  ].join('')
  const banner = dialog.workspaceNotice ? `
    <div class="ccloud-ws-banner">
      <span>工作区已切换到 <b>${esc(dialog.workspaceNotice.name)}</b></span>
      <button type="button" class="mini-btn" data-act="ccloud-follow-workspace">切换至此项目</button>
    </div>` : ''
  return `
    ${banner}
    <label class="field"><span>项目</span>
      <select data-field="ccloudProject" ${dialog.ccloudLoading ? 'disabled' : ''}>${projectOptions}</select>
    </label>
    ${config?.path ? `<div class="field-note" title="${attr(config.path)}">项目路径：${esc(config.path)}</div>` : ''}
    <div class="field-row">
      <label class="field"><span>环境筛选</span><select data-field="ccloudEnv" ${config ? '' : 'disabled'}>${envOptions}</select></label>
      <label class="field"><span>搜索数据库（名称 / 主机 / 依据）</span>
        <input id="ccloud-db-filter" type="text" data-field="ccloudDbFilter" value="${attr(d.ccloudDbFilter)}"
          placeholder="实时穿透推荐与其他库" ${config ? '' : 'disabled'}></label>
    </div>
    <div class="ccloud-resource-list" id="ccloud-resource-list">
      ${dialog.ccloudLoading ? '<div class="field-note">正在读取本地 .ccloud.yml…</div>' : ccloudResourceListHtml(d, config)}
    </div>
    ${config ? `<div class="field-note"><span id="ccloud-db-count">${esc(ccloudDatabaseCount(d, config))}</span><span id="ccloud-observe-status">${dialog.ccloudObserving ? ' · 正在查询运行态依赖…' : dialog.ccloudObserveNote ? ` · ${esc(dialog.ccloudObserveNote)}` : ''}</span></div>` : ''}
    <div class="ccloud-dialog-actions">
      <button type="button" class="mini-btn" data-act="ccloud-refresh" ${dialog.ccloudLoading ? 'disabled' : ''}>
        ${dialog.ccloudLoading ? '读取中…' : '刷新 .ccloud.yml'}
      </button>
      <button type="button" class="mini-btn" data-act="ccloud-init" ${dialog.ccloudLoading ? 'disabled' : ''}>
        初始化 .ccloud.yml
      </button>
      <button type="button" class="mini-btn" data-act="ccloud-probe" ${!config || dialog.ccloudLoading || dialog.ccloudProbing ? 'disabled' : ''}>
        ${dialog.ccloudProbing ? '探测中…' : '智能探测（表名核验）'}
      </button>
    </div>
    <div class="field-note">「刷新」仅只读重读本地 .ccloud.yml；「初始化」会运行 ccloud-cli config init 写入配置；「智能探测」仅对非生产候选库执行只读表名核验。</div>
    ${config?.error ? `<div class="notice-bar bad">${esc(config.error)}</div>` : ''}
    ${selected?.production ? '<div class="notice-bar">已选生产环境数据库，严格只读查询</div>' : ''}`
}

function connectionDialog(dialog: Extract<Dialog, { kind: 'connection' }>): string {
  const d = dialog.draft
  const field = (name: keyof FormDraft, label: string, type = 'text', placeholder = '') => `
    <label class="field"><span>${label}</span><input type="${type}" data-field="${name}"
      value="${attr(d[name])}" placeholder="${attr(placeholder)}"></label>`
  return `<div class="dialog-head"><h3>${dialog.id ? '编辑连接' : '新建连接'}</h3><button class="icon-btn" data-act="close-dialog">×</button></div>
    <div class="dialog-body">
      <label class="field"><span>数据库类型</span><select data-field="engine">
        ${(['sqlite', 'postgres', 'mysql', 'ccloud'] as Engine[]).map((engine) => `<option value="${engine}" ${engine === d.engine ? 'selected' : ''}>${ENGINE_LABELS[engine]}</option>`).join('')}
      </select></label>
      ${field('name', '名称', 'text', d.engine === 'ccloud' ? '可选，默认使用数据库名' : '本地开发库')}
      <div class="field-row">
        ${field('group', '分组', 'text', d.engine === 'ccloud' ? '可选，默认 CCloud · 环境' : '可选')}
        <label class="field"><span>颜色</span><select data-field="color">
          ${['accent', 'success', 'warning', 'danger', 'neutral'].map((color) => `<option value="${color}" ${color === d.color ? 'selected' : ''}>${color}</option>`).join('')}
        </select></label>
      </div>
      ${d.engine === 'ccloud'
        ? ccloudDialogFields(dialog)
        : d.engine === 'sqlite'
          ? field('sqlitePath', 'SQLite 文件路径', 'text', '/path/to/app.db 或 :memory:')
          : `${field('host', '主机', 'text', 'localhost')}
             <div class="field-row">${field('port', '端口', 'text', d.engine === 'postgres' ? '5432' : '3306')}${field('database', '数据库', 'text', 'app_db')}</div>
             <div class="field-row">${field('username', '用户名', 'text', 'postgres')}${field('password', '密码', 'password', dialog.id ? '留空保持原密码' : '仅保存在 secrets')}</div>`}
      <div class="checks">
        ${d.engine !== 'ccloud' ? `<label><input type="checkbox" data-field="readOnly" ${d.readOnly ? 'checked' : ''}> 只读连接</label>` : ''}
        <label><input type="checkbox" data-field="pinned" ${d.pinned ? 'checked' : ''}> 置顶</label>
        ${d.engine !== 'ccloud' ? `<label><input type="checkbox" data-field="production" ${d.production ? 'checked' : ''}> 生产保护（写入需确认）</label>` : ''}
      </div>
      ${dialog.notice ? `<div class="notice-bar ${dialog.notice.startsWith('已连接') ? 'ok' : 'bad'}">${esc(dialog.notice)}</div>` : ''}
      <div class="dialog-actions">
        <button class="mini-btn" data-act="test-connection">测试连接</button>
        <button class="mini-btn" data-act="close-dialog">取消</button>
        <button class="primary-btn" data-act="save-connection">保存</button>
        ${dialog.id ? `<button class="mini-btn danger" data-act="delete-connection" data-id="${attr(dialog.id)}">删除</button>` : ''}
      </div>
    </div>`
}

function renderAll(): void {
  if (IS_NAVIGATOR) {
    renderToolbar()
    renderSidebar()
    renderDialog()
    return
  }
  renderToolbar()
  renderSidebar()
  renderTabs()
  renderPane()
  renderStatus()
  renderDialog()
}

// ---------------------------------------------------------------- events ----------------------------------------------------------------

function bindEvents(): void {
  const root = q('app')
  if (!IS_NAVIGATOR) {
    let wasNarrow = window.innerWidth < 620
    window.addEventListener('resize', () => {
      const narrow = window.innerWidth < 620
      if (narrow !== wasNarrow) {
        wasNarrow = narrow
        state.sidebarCollapsed = narrow
        applyLayout()
      }
    })
  }
  root.addEventListener('click', onClick)
  root.addEventListener('dblclick', onDblClick)
  root.addEventListener('change', onChange)
  root.addEventListener('input', onInput)
  root.addEventListener('keydown', onKeyDown)
  root.addEventListener('mousedown', onMouseDown)
  root.addEventListener('blur', onBlur, true)
  root.addEventListener('mouseover', onTreeMouseOver)
  root.addEventListener('mouseout', onTreeMouseOut)
  root.addEventListener('scroll', hideTreeTooltip, true)
  const search = document.getElementById('tree-search')
  search?.addEventListener('input', (event) => {
    state.search = (event.target as HTMLInputElement).value
    renderSidebar()
    scheduleSessionSave()
  })
}

function actionOf(target: EventTarget | null): HTMLElement | null {
  if (!(target instanceof Element)) return null
  return target.closest('[data-act]') as HTMLElement | null
}

async function loadTransferTables(dialog: Extract<Dialog, { kind: 'transfer' }>, targetConnId: string): Promise<void> {
  dialog.target = targetConnId
  dialog.loading = true
  dialog.targetTables = []
  dialog.targetTable = ''
  dialog.message = ''
  renderDialog()
  if (!targetConnId) {
    dialog.loading = false
    renderDialog()
    return
  }
  try {
    const answer = await request('db.schema', { connectionId: targetConnId })
    if (state.dialog !== dialog || dialog.target !== targetConnId) return
    if (!answer.ok) {
      dialog.message = answer.error
      dialog.loading = false
      renderDialog()
      return
    }
    const writable = answer.tables.filter((t) => t.kind === 'table')
    dialog.targetTables = writable
    dialog.targetTable = writable[0] ? tableKey(writable[0].schema, writable[0].name) : ''
    dialog.loading = false
    renderDialog()
  } catch (error) {
    if (state.dialog !== dialog || dialog.target !== targetConnId) return
    dialog.message = message(error)
    dialog.loading = false
    renderDialog()
  }
}

function onClick(event: MouseEvent): void {
  const element = actionOf(event.target)
  if (!element) return
  const act = element.dataset.act
  if (element.closest('.more-menu')) {
    const menu = document.getElementById('more-menu')
    if (menu) menu.hidden = true
  }
  const id = element.dataset.id ?? ''
  const tab = activeTab()
  const tableTab = tab?.kind === 'table' ? tab : null
  switch (act) {
    case 'toggle-sidebar':
      state.sidebarCollapsed = !state.sidebarCollapsed
      applyLayout()
      break
    case 'ccloud-select-resource': {
      if (state.dialog?.kind !== 'connection') break
      const key = element.dataset.key ?? ''
      state.dialog.draft.ccloudResource = key
      renderCCloudDatabaseList(state.dialog)
      break
    }
    case 'ccloud-follow-workspace': {
      if (state.dialog?.kind !== 'connection' || !state.dialog.workspaceNotice) break
      const targetId = state.dialog.workspaceNotice.workspaceId
      state.dialog.userPickedProject = false
      state.dialog.workspaceNotice = undefined
      void loadCCloudConfigForProject(state.dialog, targetId)
      break
    }
    case 'ccloud-refresh': {
      if (state.dialog?.kind !== 'connection') break
      void loadCCloudConfigForDialog(state.dialog, true)
      break
    }
    case 'ccloud-init': {
      if (state.dialog?.kind !== 'connection') break
      const dialog = state.dialog
      const selected = dialog.ccloudProjects?.find((item) => item.id === dialog.draft.ccloudProject)
      const target = {
        ...(selected?.id || frameWorkspaceId ? { workspaceId: selected?.id || frameWorkspaceId } : {}),
        ...(selected?.path ? { path: selected.path } : {})
      }
      dialog.ccloudLoading = true
      dialog.ccloudConfig = undefined
      renderDialog()
      void request('db.ccloud.init', Object.keys(target).length ? target : undefined)
        .then(async (answer) => {
          if (state.dialog !== dialog) return
          dialog.ccloudLoading = false
          if (answer.error) toast(answer.error, 'error')
          else toast('已初始化 .ccloud.yml', 'success')
          const scope = { ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {}), refresh: true }
          const projects = await request('db.ccloud.projects', scope)
            .then((res) => res.projects)
            .catch(() => dialog.ccloudProjects ?? [])
          if (state.dialog !== dialog) return
          dialog.ccloudProjects = projects
          const match = projects.find((item) => item.id === selected?.id)
            ?? projects.find((item) => item.path === answer.path)
          await loadCCloudConfigForProject(dialog, match?.id ?? '', true)
        })
        .catch((error) => {
          if (state.dialog !== dialog) return
          dialog.ccloudLoading = false
          dialog.ccloudConfig = { path: '', name: '', resources: [], envs: [], error: message(error) }
          toast(message(error), 'error')
          renderDialog()
        })
      break
    }
    case 'ccloud-probe': {
      if (state.dialog?.kind !== 'connection') break
      const dialog = state.dialog
      const selected = dialog.ccloudProjects?.find((item) => item.id === dialog.draft.ccloudProject)
      if (!selected) break
      dialog.ccloudProbing = true
      renderDialog()
      void request('db.ccloud.probe', {
        workspaceId: selected.id,
        path: selected.path,
        env: dialog.draft.ccloudEnv
      }).then(async (res) => {
        if (state.dialog !== dialog) return
        dialog.ccloudProbing = false
        if (!res.ok) {
          toast(res.error ?? '智能探测失败', 'error')
        } else if (res.matches.length > 0) {
          const top = res.matches[0]
          toast(`核验命中 ${top.name}（匹配 ${top.matchedTables.length} 张表）`, 'success')
          await loadCCloudConfigForProject(dialog, selected.id)
          return
        } else {
          toast(res.error ?? `已探测 ${res.probed} 个候选库，未发现表名重叠`, 'info')
        }
        renderDialog()
      }).catch((error) => {
        if (state.dialog !== dialog) return
        dialog.ccloudProbing = false
        toast(message(error), 'error')
        renderDialog()
      })
      break
    }
    case 'new-connection':
      state.dialog = { kind: 'connection', draft: { ...DEFAULT_DRAFT }, userPickedProject: false }
      renderDialog()
      break
    case 'edit-connection': {
      const meta = state.connections.find((connection) => connection.id === id)
      if (meta) { state.dialog = { kind: 'connection', id, draft: draftFrom(meta) }; renderDialog() }
      break
    }
    case 'remove-connection': {
      const meta = state.connections.find((connection) => connection.id === id)
      if (!meta) break
      state.dialog = {
        kind: 'confirm',
        title: '移除连接',
        message: meta.engine === 'ccloud'
          ? `确定将 CCloud 连接「${meta.name}」从列表中移除吗？（不会影响远端数据库或 .ccloud.yml，可随时重新添加）`
          : `确定删除连接「${meta.name}」吗？（保存的密码也会一并清除）`,
        confirmText: '确认移除'
      }
      confirmAction = () => {
        state.dialog = null
        renderDialog()
        void deleteConnection(meta.id)
      }
      renderDialog()
      break
    }
    case 'new-query': {
      const connId = element.dataset.connection || workbenchScope?.connectionId || state.activeId
      const schema = element.dataset.schema || workbenchScope?.schema || undefined
      if (IS_NAVIGATOR) openInWorkbench({ kind: 'query', connectionId: connId, ...(schema ? { schema } : {}) })
      else {
        const qTab = newQuery('SELECT 1;', schema)
        if (!workbenchScope && connId && connId !== qTab.connectionId) {
          qTab.connectionId = connId
          void loadQueryTabContext(qTab, schema)
        }
      }
      break
    }
    case 'open-database': {
      const connId = element.dataset.connection || state.activeId
      const schema = element.dataset.schema || undefined
      if (IS_NAVIGATOR && connId) {
        openInWorkbench({ kind: 'database', connectionId: connId, ...(schema ? { schema } : {}) })
      }
      break
    }
    case 'close-tab': closeTab(id); break
    case 'select-tab': selectTab(id); break
    case 'refresh': {
      if (!IS_NAVIGATOR && workbenchScope) {
        void loadSchemaForConnection(workbenchScope.connectionId, workbenchScope.schema || undefined, true)
      } else {
        void loadConnections(activeSchemaState().activeSchema || undefined, true)
      }
      break
    }
    case 'refresh-ddl':
      if (state.dialog?.kind === 'ddl') {
        openDdlDialog(state.dialog.connectionId, state.dialog.schema, state.dialog.table, true)
      }
      break
    case 'refresh-table':
      if (tableTab) {
        tableTab.offsetStack = []
        void loadTable(tableTab, 0)
      }
      break
    case 'open-table': {
      const schema = element.dataset.schema
      const name = element.dataset.name
      const connId = element.dataset.connection || state.activeId
      if (schema && name) {
        state.selectedTable = { schema, table: name, connectionId: connId }
        if (IS_NAVIGATOR) openInWorkbench({ kind: 'table', connectionId: connId, schema, table: name })
        else openTable(schema, name, connId)
      }
      break
    }
    case 'toggle-schema': {
      const connId = element.dataset.connection || state.activeId
      const schema = element.dataset.schema ?? ''
      const key = element.dataset.key ?? ''
      const clickedTwisty = event.target instanceof Element && Boolean(event.target.closest('.twisty'))
      const opening = !state.expanded.has(key)
      if (opening || clickedTwisty) {
        if (opening) state.expanded.add(key)
        else state.expanded.delete(key)
      }
      const connSchema = schemaStateFor(connId)
      if (connId && schema && schema !== connSchema.activeSchema) {
        void loadSchemaForConnection(connId, schema).then(() => {
          state.expanded.add(key)
          renderSidebar()
          scheduleSessionSave()
        })
      } else {
        renderSidebar()
        scheduleSessionSave()
      }
      // Clicking a database row in Navigator (outside the twisty) opens/focuses that DB's independent workbench!
      if (IS_NAVIGATOR && !clickedTwisty && connId && schema) {
        openInWorkbench({ kind: 'database', connectionId: connId, schema })
      }
      break
    }
    case 'toggle-db-pin': {
      const connectionId = element.dataset.connection || state.activeId
      const schema = element.dataset.schema ?? ''
      if (connectionId && schema) {
        const key = `${connectionId}:${schema}`
        void request('db.pinnedDatabases.toggle', { key }).then((answer) => {
          state.pinnedDatabases = new Set(answer.keys)
          renderSidebar()
        }).catch((error) => toast(message(error), 'error'))
      }
      break
    }
    case 'toggle-db-cat': {
      const key = element.dataset.key ?? ''
      if (state.expanded.has(key)) state.expanded.delete(key)
      else state.expanded.add(key)
      renderSidebar()
      scheduleSessionSave()
      break
    }
    case 'toggle-table-cat': {
      const key = element.dataset.key ?? ''
      const opening = !state.expanded.has(key)
      if (opening) state.expanded.add(key)
      else state.expanded.delete(key)
      const connId = element.dataset.connection || state.activeId
      const schema = element.dataset.schema
      const tableName = element.dataset.table
      if (opening && schema && tableName) {
        const tableInfo = schemaStateFor(connId).tables.find((t) => t.schema === schema && t.name === tableName)
        if (element.dataset.cat !== 'fields' || !tableInfo?.columns.length) {
          ensureTableDetails(connId, schema, tableName)
        }
      }
      renderSidebar()
      scheduleSessionSave()
      break
    }
    case 'toggle-group': {
      const key = element.dataset.key ?? ''
      if (state.expanded.has(key)) state.expanded.delete(key)
      else state.expanded.add(key)
      renderSidebar()
      scheduleSessionSave()
      break
    }
    case 'toggle-connection': {
      const key = element.dataset.key ?? ''
      const connId = element.dataset.id ?? ''
      const opening = !state.expanded.has(key)
      if (opening) state.expanded.add(key)
      else state.expanded.delete(key)
      if (opening && connId && !state.schemasByConn[connId]?.schemas.length && !state.schemasByConn[connId]?.loading) {
        void loadSchemaForConnection(connId)
      }
      renderSidebar()
      scheduleSessionSave()
      break
    }
    case 'toggle-table': {
      const connId = element.dataset.connection || state.activeId
      if (element.dataset.schema && element.dataset.name) {
        state.selectedTable = {
          schema: element.dataset.schema,
          table: element.dataset.name,
          connectionId: connId
        }
      }
      const key = element.dataset.key ?? ''
      const opening = !state.expanded.has(key)
      if (opening) state.expanded.add(key)
      else state.expanded.delete(key)
      if (opening && element.dataset.schema && element.dataset.name) {
        ensureTableDetails(connId, element.dataset.schema, element.dataset.name)
      }
      renderSidebar()
      scheduleSessionSave()
      break
    }
    case 'toggle-pin': {
      const meta = state.connections.find((connection) => connection.id === id)
      if (!meta) break
      void request('db.connections.save', {
        id, connection: { ...meta, pinned: !meta.pinned }
      }).then((res) => {
        if (!res.ok) {
          toast(`置顶失败：${res.error}`, 'error')
          return
        }
        if (res.connections) state.connections = res.connections
        renderAll()
        scheduleSessionSave()
      }).catch((error) => toast(`置顶失败：${message(error)}`, 'error'))
      break
    }
    case 'execute': if (tab?.kind === 'query') void runQuery(tab); break
    case 'ccloud-carry-write-sql':
    case 'ccloud-copy-from-query':
      if (tab?.kind === 'query') carryQuerySqlToDbChange(tab)
      break
    case 'ccloud-toggle-db-change':
      if (tab?.kind === 'query') {
        const dc = ensureCCloudDbChangeState(tab, connectionFor(tab))
        dc.expanded = !dc.expanded
        renderPane()
      }
      break
    case 'ccloud-sql-audit':
      if (tab?.kind === 'query') void runCCloudAuditAction(tab)
      break
    case 'ccloud-open-submit-confirm':
      if (tab?.kind === 'query') openCCloudDbChangeConfirm(tab)
      break
    case 'ccloud-confirm-submit':
      if (state.dialog?.kind === 'ccloud-db-change-confirm') {
        void submitCCloudDbChangeConfirmed(state.dialog)
      }
      break
    case 'ccloud-list-pipelines':
      if (tab?.kind === 'query') void listCCloudDbChangePipelinesAction(tab)
      break
    case 'ccloud-unlock-after-check':
      if (tab?.kind === 'query') {
        const dc = ensureCCloudDbChangeState(tab, connectionFor(tab))
        dc.uncertainLocked = false
        dc.checkedAfterLock = false
        dc.submitResult = null
        dc.auditResult = null
        renderPane()
      }
      break
    case 'ccloud-open-external': {
      const url = element.dataset.url ?? ''
      if (url) openExternalSafe(url)
      break
    }
    case 'export':
      if (tab) { state.dialog = { kind: 'export', tabId: tab.id, format: 'csv' }; renderDialog() }
      else toast('请先打开一个标签', 'error')
      break
    case 'history': void loadHistory().then(() => {
      state.dialog = { kind: 'history' }; renderDialog()
    }); break
    case 'import':
      if (tableTab) { state.dialog = { kind: 'import', tabId: tableTab.id, text: '', columns: [], rows: [], message: '' }; renderDialog() }
      else toast('请先打开一个表数据标签', 'error')
      break
    case 'transfer':
      if (tableTab) {
        const initialTarget = state.activeId ?? state.connections[0]?.id ?? ''
        const dlg: Extract<Dialog, { kind: 'transfer' }> = {
          kind: 'transfer', tabId: tableTab.id, target: initialTarget, targetTable: '',
          targetTables: [], loading: true, message: ''
        }
        state.dialog = dlg
        renderDialog()
        void loadTransferTables(dlg, initialTarget)
      } else toast('请先打开一个表数据标签', 'error')
      break
    case 'more': {
      const menu = document.getElementById('more-menu')
      if (menu) menu.hidden = !menu.hidden
      break
    }
    case 'open-ddl': {
      const target = element.dataset.table && element.dataset.schema
        ? { schema: element.dataset.schema, table: element.dataset.table, connectionId: element.dataset.connection || state.activeId }
        : tableTab
          ? { schema: tableTab.schema, table: tableTab.table, connectionId: tableTab.connectionId }
          : state.selectedTable
      if (target) {
        if (IS_NAVIGATOR) openInWorkbench({ kind: 'ddl', connectionId: target.connectionId, schema: target.schema, table: target.table })
        else openDdlDialog(target.connectionId, target.schema, target.table)
      } else toast('请先在连接树中点击某张表的 DDL 按钮', 'error')
      break
    }
    case 'set-limit': {
      const current = state.rowLimit
      const next = current === 200 ? 500 : current === 500 ? 1000 : 200
      void request('db.limit.set', { limit: next }).then((answer) => {
        state.rowLimit = answer.rowLimit
        renderToolbar()
      })
      break
    }
    case 'about': state.dialog = { kind: 'about' }; renderDialog(); break
    case 'sort-column': {
      const column = element.dataset.col ?? ''
      const current = tab?.sort.find((item) => item.column === column)
      const next: SortSpec[] = !current
        ? [{ column, dir: 'asc' }]
        : current.dir === 'asc' ? [{ column, dir: 'desc' }] : []
      if (tab) {
        tab.sort = next
        persistNow()
        if (tab.kind === 'table') {
          tab.offsetStack = []
          void loadTable(tab, 0)
        } else {
          const base = tab.rawResult ?? tab.result ?? emptyResult()
          tab.result = shapeResult(base, tab.sort, filtersFor(tab))
          renderPane()
        }
      }
      break
    }
    case 'cell-click': {
      const row = Number(element.dataset.row)
      const col = Number(element.dataset.col)
      if (tab) {
        tab.selected = { row, col }
        const pane = q('panes')
        pane.querySelectorAll('.cell.selected').forEach((cell) => cell.classList.remove('selected'))
        element.classList.add('selected')
      }
      break
    }
    case 'cell-expand':
    case 'cell-view': {
      const value = element.dataset.value ?? element.parentElement?.dataset.value ?? ''
      state.dialog = { kind: 'value', title: '完整单元格值', value }
      renderDialog()
      break
    }
    case 'cell-set-null': {
      const wrap = element.closest('.cell-edit-wrap')
      const input = wrap?.querySelector('.cell-input') as HTMLInputElement | null
      if (input) finishCellEdit(input, false, true)
      break
    }
    case 'add-row': if (tableTab) addRow(tableTab); break
    case 'delete-row':
      if (tableTab && tab?.selected) { deleteRow(tableTab, tab.selected.row); tab.selected = null }
      else toast('请先选择一个单元格', 'info')
      break
    case 'commit-edits': if (tableTab) void commitEdits(tableTab); break
    case 'rollback-edits': if (tableTab) rollbackEdits(tableTab); break
    case 'prev-page':
      if (tableTab) {
        const prevOffset = tableTab.offsetStack.length
          ? tableTab.offsetStack.pop()!
          : Math.max(0, tableTab.offset - tableTab.pageSize)
        void loadTable(tableTab, prevOffset)
      }
      break
    case 'next-page':
      if (tableTab) {
        // Advance by actual returned rowCount so 650KB-truncated pages never skip rows!
        const step = Math.max(1, tableTab.result?.rowCount || tableTab.pageSize)
        tableTab.offsetStack.push(tableTab.offset)
        void loadTable(tableTab, tableTab.offset + step)
      }
      break
    case 'close-dialog':
      state.dialog = null
      confirmAction = null
      renderDialog()
      persistNow(true)
      break
    case 'confirm-yes': {
      const action = confirmAction
      confirmAction = null
      if (action) action()
      break
    }
    case 'history-restore': {
      const entry = state.history.find((item) => item.id === id)
      if (entry) {
        let query = state.tabs.find((item): item is QueryTab => item.kind === 'query' && item.id === state.activeTabId)
        if (!query) query = state.tabs.find((item): item is QueryTab => item.kind === 'query')
        if (!query) query = newQuery(entry.sql)
        query.sql = entry.sql
        query.connectionId = entry.connectionId
        const handle = editors.get(query.id)
        if (handle) handle.setSql(entry.sql)
        state.activeTabId = query.id
        state.dialog = null
        persistNow()
        renderAll()
      }
      break
    }
    case 'copy-ddl':
      if (state.dialog?.kind === 'ddl') void copyText(state.dialog.text)
      break
    case 'copy-value':
      if (state.dialog?.kind === 'value') void copyText(state.dialog.value)
      break
    case 'export-do': {
      const format = element.dataset.format as 'csv' | 'json' | 'sql'
      if (state.dialog?.kind !== 'export') break
      const target = state.tabs.find((item) => item.id === (state.dialog as { tabId: string }).tabId) ?? tab
      if (!target?.result) { toast('当前标签没有结果', 'error'); break }
      const name = `${target.title.replace(/[^\w\u4e00-\u9fa5-]/g, '_')}.${format}`
      const content = format === 'csv'
        ? toCsv(target.result.columns, target.result.rows)
        : format === 'json'
          ? toJson(target.result.columns, target.result.rows)
          : toSqlInserts(target.title, target.result.columns, target.result.rows)
      void saveFile(name, content, format === 'csv' ? 'text/csv' : format === 'json' ? 'application/json' : 'text/sql')
      break
    }
    case 'import-apply':
      if (state.dialog?.kind === 'import' && tableTab) void applyImport(tableTab, state.dialog)
      break
    case 'transfer-run':
      if (state.dialog?.kind === 'transfer' && tableTab) void runTransfer(tableTab, state.dialog)
      break
    case 'test-connection':
      if (state.dialog?.kind === 'connection') void testConnection(state.dialog)
      break
    case 'save-connection':
      if (state.dialog?.kind === 'connection') void saveConnection(state.dialog)
      break
    case 'delete-connection': {
      const targetId = id || (state.dialog?.kind === 'connection' ? state.dialog.id : '')
      if (targetId) void deleteConnection(targetId)
      break
    }
  }
}

function emptyResult(): QueryResult {
  return { kind: 'rows', columns: [], rows: [], rowCount: 0, durationMs: 0 }
}

function onDblClick(event: MouseEvent): void {
  const element = actionOf(event.target)
  if (!element) return
  if (element.dataset.act === 'toggle-table') {
    const schema = element.dataset.schema
    const name = element.dataset.name
    const connId = element.dataset.connection || state.activeId
    if (schema && name) {
      state.selectedTable = { schema, table: name, connectionId: connId }
      if (IS_NAVIGATOR) openInWorkbench({ kind: 'table', connectionId: connId, schema, table: name })
      else openTable(schema, name, connId)
    }
    return
  }
  if (element.dataset.act === 'cell-click') {
    const isNull = element.dataset.null === '1'
    const value = element.dataset.value ?? ''
    const tab = activeTab()
    const row = Number(element.dataset.row)
    const col = Number(element.dataset.col)
    if (tab?.kind === 'table' && editable(tab) && row >= 0) {
      let editValue = isNull ? '' : value
      let originallyNull = isNull
      const columnName = tab.columns[col]?.name
      const draft = columnName ? tab.drafts.get(rowTempId(tab, row)) : undefined
      if (draft && columnName && Object.prototype.hasOwnProperty.call(draft.values, columnName)) {
        const draftValue = draft.values[columnName]
        originallyNull = draftValue === null
        editValue = draftValue === null ? '' : String(draftValue)
      }
      startCellEdit(element, editValue, originallyNull, { row, col })
      return
    }
    if (value.length > 60) {
      state.dialog = { kind: 'value', title: '完整单元格值', value }
      renderDialog()
    }
  }
  if (element.dataset.act === 'draft-cell') {
    const tab = activeTab()
    if (tab?.kind !== 'table' || !editable(tab)) return
    const draft = tab.drafts.get(element.dataset.draft ?? '')
    const column = element.dataset.col ?? ''
    if (!draft) return
    const val = draft.values[column]
    startCellEdit(element, val === null ? '' : String(val ?? ''), val === null, { draft: draft.tempId, column })
  }
}

function startCellEdit(
  td: HTMLElement,
  value: string,
  originallyNull: boolean,
  target: { row: number; col: number } | { draft: string; column: string }
): void {
  td.innerHTML = `<div class="cell-edit-wrap"><input class="cell-input" value="${attr(value)}"><button type="button" class="cell-null-btn" data-act="cell-set-null" title="设为 NULL">NULL</button></div>`
  const input = td.querySelector('input') as HTMLInputElement
  input.dataset.origNull = originallyNull ? '1' : '0'
  input.dataset.touched = '0'
  if ('row' in target) {
    input.dataset.row = String(target.row)
    input.dataset.col = String(target.col)
  } else {
    input.dataset.draft = target.draft
    input.dataset.column = target.column
  }
  input.focus()
  input.select()
}

function finishCellEdit(input: HTMLInputElement, cancel: boolean, forceNull = false): void {
  if (!input.isConnected) return
  const tab = activeTab()
  if (tab?.kind !== 'table') { renderPane(); return }
  if (cancel) { renderPane(); return }
  // Preserve empty string `''` when user explicitly types/clears; keep `null` if NULL button pressed or untouched NULL.
  const nextValue: Cell = forceNull
    ? null
    : (input.dataset.origNull === '1' && input.dataset.touched !== '1' && input.value === '')
      ? null
      : input.value
  if (input.dataset.draft !== undefined) {
    const draft = tab.drafts.get(input.dataset.draft)
    const column = input.dataset.column ?? ''
    if (draft) draft.values[column] = nextValue
  } else {
    editCell(tab, Number(input.dataset.row), Number(input.dataset.col), nextValue)
  }
  renderPane()
}

function onBlur(event: Event): void {
  const input = event.target
  if (input instanceof HTMLInputElement && input.classList.contains('cell-input')) {
    finishCellEdit(input, false)
  }
}

function onChange(event: Event): void {
  const element = event.target
  if (!(element instanceof HTMLSelectElement) && !(element instanceof HTMLInputElement)) return
  const act = element.dataset.act
  if (act === 'ccloud-toggle-dba' && element instanceof HTMLInputElement) {
    const query = activeTab()
    if (query?.kind === 'query') {
      const dc = ensureCCloudDbChangeState(query, connectionFor(query))
      dc.needDbaApproval = element.checked
      renderPane()
    }
    return
  }
  if (act === 'ccloud-toggle-verify' && element instanceof HTMLInputElement) {
    const query = activeTab()
    if (query?.kind === 'query') {
      const dc = ensureCCloudDbChangeState(query, connectionFor(query))
      dc.needVerify = element.checked
      renderPane()
    }
    return
  }
  if (act === 'ccloud-confirm-check' && element instanceof HTMLInputElement) {
    if (state.dialog?.kind === 'ccloud-db-change-confirm') {
      state.dialog.acknowledged = element.checked
      renderDialog()
    }
    return
  }
  if (act === 'set-connection') {
    setConnection(element.value)
    return
  }
  if (act === 'set-query-connection') {
    const query = activeTab()
    if (query?.kind === 'query') {
      query.connectionId = element.value
      query.dbChange = undefined
      persistNow()
      void loadQueryTabContext(query)
    }
    return
  }
  if (act === 'set-query-schema') {
    const query = activeTab()
    if (query?.kind === 'query') {
      void loadQueryTabContext(query, element.value)
    }
    return
  }
  if (act === 'set-page-size') {
    const tab = activeTab()
    if (tab?.kind === 'table') {
      tab.pageSize = Math.max(1, Math.min(1000, Number(element.value) || 100))
      tab.offsetStack = []
      void loadTable(tab, 0)
    }
    return
  }
  if (act === 'set-row-limit') {
    void request('db.limit.set', { limit: Number(element.value) }).then((answer) => {
      state.rowLimit = answer.rowLimit
      renderToolbar()
    })
    return
  }
  if (act === 'filter-input') {
    const tab = activeTab()
    const column = element.dataset.col ?? ''
    if (!tab) return
    if (element.value.trim()) tab.filters[column] = element.value
    else delete tab.filters[column]
    persistNow()
    if (tab.kind === 'table') {
      tab.offsetStack = []
      void loadTable(tab, 0)
    } else {
      const base = tab.rawResult ?? tab.result ?? emptyResult()
      tab.result = shapeResult(base, tab.sort, filtersFor(tab))
      renderPane()
    }
    return
  }
  if (element instanceof HTMLInputElement && element.type === 'file' && element.id === 'import-file') {
    const file = element.files?.[0]
    if (!file) return
    void file.text().then((text) => {
      if (state.dialog?.kind !== 'import') return
      try {
        const parsed = file.name.toLowerCase().endsWith('.json') ? parseJsonRows(text) : parseCsv(text)
        state.dialog = { ...state.dialog, text, columns: parsed.columns, rows: parsed.rows, message: '' }
      } catch (error) {
        state.dialog = { ...state.dialog, message: `解析失败：${message(error)}` }
      }
      renderDialog()
    })
    return
  }
  if (element instanceof HTMLSelectElement && element.dataset.act === 'transfer-conn') {
    if (state.dialog?.kind === 'transfer') {
      void loadTransferTables(state.dialog, element.value)
    }
    return
  }
  if (element instanceof HTMLSelectElement && element.dataset.act === 'transfer-table') {
    if (state.dialog?.kind === 'transfer') {
      state.dialog = { ...state.dialog, targetTable: element.value }
      renderDialog()
    }
    return
  }
  if (element.dataset.field && state.dialog?.kind === 'connection') {
    const dialog = state.dialog
    const field = element.dataset.field as keyof FormDraft
    const value = element instanceof HTMLInputElement && element.type === 'checkbox'
      ? element.checked
      : element.value
    ;(dialog.draft as unknown as Record<string, unknown>)[field] = value
    if (field === 'engine') {
      dialog.draft.port = value === 'postgres' ? '5432' : '3306'
      if (value === 'ccloud') {
        dialog.draft.ccloudProject = ''
        dialog.draft.ccloudEnv = 'non-pro'
        dialog.draft.ccloudDbFilter = ''
        dialog.draft.ccloudResource = ''
        dialog.draft.readOnly = true
        dialog.userPickedProject = false
        dialog.workspaceNotice = undefined
        void loadCCloudConfigForDialog(dialog)
      }
      renderDialog()
    } else if (field === 'ccloudProject') {
      dialog.userPickedProject = true
      dialog.workspaceNotice = undefined
      void loadCCloudConfigForProject(dialog, String(value))
    } else if (field === 'ccloudEnv') {
      dialog.draft.ccloudResource = ''
      renderDialog()
      const project = dialog.ccloudProjects?.find((item) => item.id === dialog.draft.ccloudProject)
      if (project && dialog.ccloudConfig && !dialog.ccloudConfig.error && dialog.configLoadToken) {
        void loadCCloudObserveForProject(dialog, project, dialog.configLoadToken, String(value) || 'non-pro')
      }
    }
  }
}

function onInput(event: Event): void {
  const element = event.target
  if (element instanceof HTMLTextAreaElement && element.dataset.act === 'ccloud-change-sql') {
    const query = activeTab()
    if (query?.kind === 'query') {
      const conn = connectionFor(query)
      const dc = ensureCCloudDbChangeState(query, conn)
      dc.sql = element.value
      const alertHost = document.getElementById('ccloud-create-index-alert')
      if (alertHost) {
        alertHost.innerHTML = containsCreateIndexStatement(dc.sql, ccloudDialectFor(conn))
          ? `<div class="ccloud-notice"><span class="ccloud-notice-icon" aria-hidden="true">⚠</span><div class="ccloud-notice-body"><strong>检测到 CREATE INDEX 语句</strong><span>${esc(CREATE_INDEX_REMINDER)}</span></div></div>`
          : ''
      }
      const eligible = isEligibleDbChangeEngine(conn?.ccloud?.engine ?? conn?.ccloud?.resourceType)
      const hasRequiredRouting = Boolean(
        conn?.ccloud &&
        Number.isInteger(conn.ccloud.clusterId) &&
        conn.ccloud.clusterId > 0 &&
        Number.isInteger(conn.ccloud.resourceId) &&
        conn.ccloud.resourceId > 0
      )
      const auditBtn = document.querySelector<HTMLButtonElement>('[data-act="ccloud-sql-audit"]')
      if (auditBtn) auditBtn.disabled = !eligible || !hasRequiredRouting || dc.auditing || dc.submitting || !dc.sql.trim()
      const submitBtn = document.getElementById('ccloud-submit-trigger-btn') as HTMLButtonElement | null
      if (submitBtn) submitBtn.disabled = !eligible || !hasRequiredRouting || dc.submitting || dc.uncertainLocked || !dc.sql.trim()
    }
    return
  }
  if (!(element instanceof HTMLInputElement)) return
  if (element.dataset.act === 'ccloud-verify-step') {
    const query = activeTab()
    if (query?.kind === 'query') {
      const dc = ensureCCloudDbChangeState(query, connectionFor(query))
      dc.verifyStep = element.value
    }
    return
  }
  if (element.classList.contains('cell-input')) {
    element.dataset.touched = '1'
    return
  }
  if (element.dataset.act === 'filter-input') {
    const tab = activeTab()
    const column = element.dataset.col ?? ''
    if (!tab) return
    if (element.value.trim()) tab.filters[column] = element.value
    else delete tab.filters[column]
    if (tab.kind === 'query') {
      const base = tab.rawResult ?? tab.result ?? emptyResult()
      tab.result = shapeResult(base, tab.sort, filtersFor(tab))
      renderPane()
      // Restore focus and cursor in the filter input after re-render.
      const nextInput = document.querySelector<HTMLInputElement>(`input[data-act="filter-input"][data-col="${CSS.escape(column)}"]`)
      if (nextInput) {
        nextInput.focus()
        nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length)
      }
    }
  } else if (element.dataset.field === 'ccloudDbFilter' && state.dialog?.kind === 'connection') {
    state.dialog.draft.ccloudDbFilter = element.value
    state.dialog.draft.ccloudResource = ''
    renderCCloudDatabaseList(state.dialog)
  }
}

function onKeyDown(event: KeyboardEvent): void {
  if (event.target instanceof HTMLInputElement && event.target.classList.contains('cell-input')) {
    if (event.key === 'Enter') { event.preventDefault(); finishCellEdit(event.target, false) }
    else if (event.key === 'Escape') { event.preventDefault(); finishCellEdit(event.target, true) }
    return
  }
  if (event.key === 'Escape' && state.dialog) {
    state.dialog = null
    confirmAction = null
    renderDialog()
    return
  }
  if ((event.key === 'Enter' || event.key === ' ') &&
      event.target instanceof HTMLElement &&
      event.target.dataset.act === 'ccloud-toggle-db-change') {
    event.preventDefault()
    const query = activeTab()
    if (query?.kind === 'query') {
      const dc = ensureCCloudDbChangeState(query, connectionFor(query))
      dc.expanded = !dc.expanded
      renderPane()
    }
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 't') {
    event.preventDefault()
    newQuery()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
    const tab = activeTab()
    if (tab?.selected && tab.result && !(event.target instanceof HTMLInputElement) &&
        !(event.target instanceof HTMLTextAreaElement) &&
        !(event.target instanceof Element && event.target.closest('.cm-editor'))) {
      const cell = tab.result.rows[tab.selected.row]?.[tab.selected.col]
      if (cell !== null && cell !== undefined) {
        event.preventDefault()
        void copyText(String(cell))
      }
    }
    return
  }
  const tab = activeTab()
  if (!tab || !tab.selected || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
  if (event.target instanceof Element && event.target.closest('.cm-editor')) return
  const moves: Record<string, [number, number]> = {
    ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1]
  }
  const move = moves[event.key]
  if (!move) return
  event.preventDefault()
  const columns = tab.result?.columns.length ?? 0
  const rows = tab.result?.rows.length ?? 0
  const row = Math.max(0, Math.min(rows - 1, tab.selected.row + move[0]))
  const col = Math.max(0, Math.min(columns - 1, tab.selected.col + move[1]))
  tab.selected = { row, col }
  renderPane()
  const cell = document.querySelector(`td.cell[data-row="${row}"][data-col="${col}"]`)
  cell?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function onMouseDown(event: MouseEvent): void {
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  // Prevent the inline NULL button from blurring the cell input before its click handler runs.
  if (target.closest('[data-act="cell-set-null"]')) {
    event.preventDefault()
    return
  }
  if (target.id === 'splitter-v') {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = state.splitSidebar
    const move = (e: MouseEvent) => {
      state.splitSidebar = Math.max(180, Math.min(520, startWidth + e.clientX - startX))
      applyLayout()
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
  if (target.id === 'splitter-h') {
    event.preventDefault()
    const section = target.parentElement as HTMLElement
    const rect = section.getBoundingClientRect()
    const startY = event.clientY
    const start = state.splitPane
    const move = (e: MouseEvent) => {
      state.splitPane = Math.max(0.15, Math.min(0.85, start + (e.clientY - startY) / rect.height))
      const editor = section.querySelector('.editor-section') as HTMLElement | null
      if (editor) editor.style.height = `${Math.round(state.splitPane * 100)}%`
      editors.forEach((handle) => handle.view.requestMeasure())
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }
}

// ---------------------------------------------------------------- dialogs: connection / import / transfer ----------------------------------------------------------------

async function testConnection(dialog: Extract<Dialog, { kind: 'connection' }>): Promise<void> {
  const draft = dialog.draft
  state.busy = true
  renderDialog()
  try {
    const answer = await request('db.connections.test', {
      ...(dialog.id ? { id: dialog.id } : {}),
      connection: buildConnectionInput(draft, dialog.ccloudConfig ?? null),
      ...(draft.password ? { password: draft.password } : {})
    })
    dialog.notice = answer.ok
      ? `已连接成功（${answer.durationMs} ms）`
      : `连接失败：${answer.error ?? '未知错误'}`
  } catch (error) {
    dialog.notice = `连接失败：${message(error)}`
  }
  state.busy = false
  renderDialog()
}

async function saveConnection(dialog: Extract<Dialog, { kind: 'connection' }>): Promise<void> {
  const draft = dialog.draft
  try {
    const answer = await request('db.connections.save', {
      ...(dialog.id ? { id: dialog.id } : {}),
      connection: buildConnectionInput(draft, dialog.ccloudConfig ?? null),
      ...(draft.password ? { password: draft.password } : {}),
      ...(frameWorkspaceId ? { workspaceId: frameWorkspaceId } : {})
    })
    if (!answer.ok) { dialog.notice = `保存失败：${answer.error}`; renderDialog(); return }
    state.dialog = null
    if (answer.connections) {
      state.connections = answer.connections
      state.activeId = answer.activeId ?? answer.connection.id
      state.expanded.add(`g:${answer.connection.group || '默认分组'}`)
      for (const tab of state.tabs) {
        if (tab.kind === 'query' && !tab.connectionId && state.activeId) {
          tab.connectionId = state.activeId
        }
      }
      renderAll()
      if (state.activeId && (!state.schemasByConn[state.activeId]?.schemas.length || dialog.id)) {
        void loadSchemaForConnection(state.activeId)
      }
    } else {
      await loadConnections()
    }
    scheduleSessionSave()
    toast(answer.reused ? `已切换到已有连接：${answer.connection.name}` : '连接已保存', 'success')
  } catch (error) {
    dialog.notice = `保存失败：${message(error)}`
    renderDialog()
  }
}

async function deleteConnection(id: string): Promise<void> {
  try {
    const res = await request('db.connections.delete', { id })
    delete state.schemasByConn[id]
    for (const key of [...state.expanded]) {
      if (key === `c:${id}` || key.startsWith(`s:${id}:`) || key.startsWith(`dc:${id}:`) ||
          key.startsWith(`t:${id}:`) || key.startsWith(`tc:${id}:`)) {
        state.expanded.delete(key)
      }
    }
    for (const key of Object.keys(state.tableDetails)) {
      if (key.startsWith(`${id}:`)) delete state.tableDetails[key]
    }
    for (const key of Object.keys(state.tableDetailsErrors)) {
      if (key.startsWith(`${id}:`)) delete state.tableDetailsErrors[key]
    }
    if (state.selectedTable?.connectionId === id) state.selectedTable = null
    state.dialog = null
    // Passively update connections & activeId without auto-reloading/querying any remaining database!
    state.connections = res.connections
    state.activeId = res.activeId
    renderAll()
    scheduleSessionSave()
    toast('连接已移除', 'success')
  } catch (error) {
    toast(message(error), 'error')
  }
}

async function applyImport(tab: TableTab, dialog: Extract<Dialog, { kind: 'import' }>): Promise<void> {
  const columns = tab.columns.map((column) => column.name)
  const edits: RowEdit[] = dialog.rows.map((row, index): RowEdit => {
    const values: Record<string, Cell> = {}
    dialog.columns.forEach((name, i) => {
      if (columns.includes(name)) values[name] = row[i] ?? null
    })
    return { kind: 'insert', tempId: `import-${index}`, values }
  }).filter((edit) => 'values' in edit && Object.keys(edit.values).length > 0)
  if (!edits.length) { toast('没有可导入的列（列名需与目标表匹配）', 'error'); return }
  try {
    const answer = await request('db.edits', {
      connectionId: tab.connectionId, schema: tab.schema, table: tab.table, edits, mode: 'commit'
    })
    if (!answer.ok) { toast(answer.error, 'error'); return }
    state.dialog = null
    toast(`已导入 ${answer.rowsAffected} 行`, 'success')
    tab.offsetStack = []
    await loadTable(tab, 0)
  } catch (error) {
    toast(message(error), 'error')
  }
}

async function runTransfer(tab: TableTab, dialog: Extract<Dialog, { kind: 'transfer' }>): Promise<void> {
  if (!dialog.targetTable) { dialog.message = '请选择目标表'; renderDialog(); return }
  const dot = dialog.targetTable.indexOf('.')
  const targetSchema = dot >= 0 ? dialog.targetTable.slice(0, dot) : ''
  const targetName = dot >= 0 ? dialog.targetTable.slice(dot + 1) : dialog.targetTable
  const sourceRows = tab.result?.rows ?? []
  if (!sourceRows.length) { dialog.message = '当前表没有可传输的行'; renderDialog(); return }
  const edits: RowEdit[] = sourceRows.map((row, index) => {
    const values: Record<string, Cell> = {}
    tab.columns.forEach((column, i) => { values[column.name] = row[i] ?? null })
    return { kind: 'insert', tempId: `transfer-${index}`, values }
  })
  try {
    const answer = await request('db.edits', {
      connectionId: dialog.target, schema: targetSchema, table: targetName, edits, mode: 'commit'
    })
    if (!answer.ok) { dialog.message = answer.error; renderDialog(); return }
    state.dialog = null
    toast(`已传输 ${answer.rowsAffected} 行`, 'success')
  } catch (error) {
    dialog.message = message(error)
    renderDialog()
  }
}

boot().catch((error) => {
  state.busy = false
  state.bootLoading = null
  if (!IS_NAVIGATOR && state.tabs.length === 0) newQuery()
  renderAll()
  toast(`初始化失败：${message(error)}`, 'error')
})
