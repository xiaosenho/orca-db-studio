// Small helpers for the workbench: escaping, exports, client-side result shaping and host bridge.
import type {
  CCloudConfigResponse, CCloudProject, CCloudRankedResource, Cell, ColumnInfo, FilterSpec, QueryResult, SortSpec
} from '../protocol'

export type CCloudEnvTone = 'dev' | 'test' | 'pro' | 'neutral'
export type ConnectionColorToken = 'accent' | 'success' | 'warning' | 'danger' | 'neutral'

/**
 * Unified CCloud environment color mapping:
 * - dev / develop / development -> 'dev' (green)
 * - test / fat / fatone / uat / pre / qa / sit / gray / grey / staging -> 'test' (red)
 * - pro / prod / production -> 'pro' (blue)
 */
export function ccloudEnvTone(env?: string | null): CCloudEnvTone {
  const raw = (env ?? '').trim().toLowerCase()
  if (!raw) return 'neutral'
  if (raw === 'dev' || raw === 'develop' || raw === 'development' || /^dev[\d_-]*$/.test(raw)) return 'dev'
  if (
    raw === 'test' || raw === 'testing' || raw === 'fat' || raw === 'fatone' || /^fat[a-z0-9_-]*$/.test(raw) ||
    raw === 'uat' || raw === 'pre' || raw === 'qa' || raw === 'sit' || raw === 'gray' || raw === 'grey' ||
    raw === 'staging' || raw === 'stage'
  ) {
    return 'test'
  }
  if (raw === 'pro' || raw === 'prod' || raw === 'production' || /^pro(?:d)?[\d_-]*$/.test(raw)) return 'pro'
  return 'neutral'
}

/** Maps a CCloud environment name to its connection icon/accent color token. */
export function ccloudEnvColorToken(env?: string | null): ConnectionColorToken {
  const tone = ccloudEnvTone(env)
  if (tone === 'dev') return 'success'
  if (tone === 'test') return 'danger'
  if (tone === 'pro') return 'accent'
  return 'neutral'
}

/** Extracts the CCloud environment tone from a sidebar group name such as `CCloud · dev` / `CCloud · fat` / `CCloud · pro`. */
export function ccloudGroupEnvTone(groupName?: string | null): CCloudEnvTone | null {
  const raw = (groupName ?? '').trim().toLowerCase()
  if (!raw.includes('ccloud')) return null
  const match = /(?:^|[\s·:/_-])(dev(?:elop(?:ment)?)?|fatone|fat[a-z0-9_-]*|test(?:ing)?|uat|pre|qa|sit|pro(?:d|duction)?)(?:$|[\s·:/_-])/i.exec(raw)
  if (!match?.[1]) return null
  const tone = ccloudEnvTone(match[1])
  return tone === 'neutral' ? null : tone
}

/** Merges two column lists by name so comments/collation/defaults from detailed metadata are never masked. */
export function mergeColumnInfoLists(primary: ColumnInfo[], secondary?: ColumnInfo[]): ColumnInfo[] {
  if (!primary.length) return secondary?.length ? [...secondary] : []
  if (!secondary?.length) return primary
  const byName = new Map(secondary.map((col) => [col.name, col]))
  return primary.map((col) => {
    const extra = byName.get(col.name)
    if (!extra) return col
    return {
      ...extra,
      ...col,
      ...(col.comment || extra.comment ? { comment: col.comment || extra.comment } : {}),
      ...(col.collation || extra.collation ? { collation: col.collation || extra.collation } : {}),
      defaultValue: col.defaultValue !== undefined && col.defaultValue !== null ? col.defaultValue : extra.defaultValue,
      key: col.key || extra.key
    }
  })
}

/** Only default to the focused workspace; never auto-select an arbitrary first CCloud project. */
export function defaultCCloudProjectId(frameWorkspaceId: string, projects: CCloudProject[]): string {
  return frameWorkspaceId && projects.some((item) => item.id === frameWorkspaceId) ? frameWorkspaceId : ''
}

const CCLOUD_STOP_TOKENS = new Set([
  'seewo', 'server', 'service', 'services', 'app', 'apps', 'api', 'backend', 'admin',
  'web', 'client', 'system', 'dev', 'test', 'fat', 'pro', 'prod', 'uat',
  '服务', '系统', '平台', '应用', '管理', '测试', '开发', '生产'
])

function ccloudNormalize(text: string): string {
  return text.toLowerCase().replace(/seewo[\s_-]*/g, '').replace(/[^a-z0-9\u4e00-\u9fff]/g, '')
}

function ccloudTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/seewo[\s_-]*/g, ' ')
    .split(/[^a-z0-9\u4e00-\u9fff]+/u)
    .filter((token) => token.length >= (/[\u4e00-\u9fff]/.test(token) ? 2 : 3) && !CCLOUD_STOP_TOKENS.has(token))
}

/** Filters by DB name/identity/host and ranks project-related resources to the top. */
export function rankCCloudResources<T extends { name: string; identity?: string; masterHost?: string; desc?: string }>(
  resources: T[],
  projectName: string,
  appNames: string[] = [],
  filter = ''
): { item: T; related: boolean }[] {
  const tokens = [...new Set([projectName, ...appNames].flatMap(ccloudTokens))]
  const query = filter.trim().toLowerCase()
  return resources
    .map((item, index) => {
      const haystack = ccloudNormalize(`${item.name} ${item.identity ?? ''} ${item.desc ?? ''}`)
      const score = tokens.reduce((sum, token) => sum + (haystack.includes(token) ? 1 : 0), 0)
      return { item, index, related: score > 0, score }
    })
    .filter(({ item }) => !query || [item.name, item.identity ?? '', item.masterHost ?? '', item.desc ?? '']
      .some((field) => field.toLowerCase().includes(query)))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ item, related }) => ({ item, related }))
}

function matchesCCloudEnvFilter(entry: CCloudRankedResource, envFilter: string): boolean {
  if (!envFilter || envFilter === 'all') return true
  if (envFilter === 'non-pro') return !entry.item.production && entry.item.env !== 'pro'
  return entry.item.env === envFilter
}

function matchesCCloudSearch(entry: CCloudRankedResource, query: string): boolean {
  if (!query) return true
  const { item, reasons } = entry
  return [
    item.name, item.identity ?? '', item.masterHost ?? '', item.slaveHost ?? '', item.readHost ?? '',
    item.desc ?? '', item.env, ...(reasons ?? [])
  ].some((field) => field.toLowerCase().includes(query))
}

/**
 * Splits worker-ranked resources into `recommended` (L0~L3) and `others` for the selected env filter
 * (`'non-pro'` | `'all'` | specific env like `'test'` / `'dev'` / `'uat'` / `'pro'`).
 */
export function ccloudTieredResources(
  config: CCloudConfigResponse | null,
  envFilter: string,
  projectName = '',
  appNames: string[] = [],
  filter = ''
): { recommended: CCloudRankedResource[]; others: CCloudRankedResource[]; totalInEnv: number } {
  if (!config) return { recommended: [], others: [], totalInEnv: 0 }
  const resolvedEnv = envFilter === 'auto' ? (config.env ?? 'non-pro') : envFilter
  const query = filter.trim().toLowerCase()

  let allRecommended: CCloudRankedResource[] = []
  let allOthers: CCloudRankedResource[] = []
  if (config.recommended || config.others) {
    allRecommended = (config.recommended ?? []).filter((e) => matchesCCloudEnvFilter(e, resolvedEnv))
    allOthers = (config.others ?? []).filter((e) => matchesCCloudEnvFilter(e, resolvedEnv))
  } else if (config.environments?.length) {
    const groups = config.environments.filter((g) =>
      resolvedEnv === 'all' ? true : resolvedEnv === 'non-pro' ? g.env !== 'pro' : g.env === resolvedEnv
    )
    allRecommended = groups.flatMap((g) => g.projectDatabases)
    allOthers = groups.flatMap((g) => g.otherResources)
  } else {
    const base = (config.resources ?? []).filter((item) =>
      resolvedEnv === 'all' ? true : resolvedEnv === 'non-pro' ? !item.production && item.env !== 'pro' : item.env === resolvedEnv
    )
    const ranked = rankCCloudResources(base, projectName, appNames)
      .map(({ item, related }, index) => ({ item, related, score: -index }))
    allRecommended = ranked.filter((e) => e.related)
    allOthers = ranked.filter((e) => !e.related)
  }

  const totalInEnv = allRecommended.length + allOthers.length
  return {
    recommended: allRecommended.filter((e) => matchesCCloudSearch(e, query)),
    others: allOthers.filter((e) => matchesCCloudSearch(e, query)),
    totalInEnv
  }
}

/** Uses the worker's project -> environment -> databases mapping when present; keeps client-side filtering. */
export function ccloudRankedForEnv(
  config: CCloudConfigResponse | null,
  env: string,
  projectName: string,
  appNames: string[],
  filter = ''
): CCloudRankedResource[] {
  const { recommended, others } = ccloudTieredResources(config, env, projectName, appNames, filter)
  return [...recommended, ...others]
}

/** Secondary hint for a project dropdown entry; never replaces the real project name. */
export function ccloudProjectHint(project: CCloudProject): string {
  const branches = project.branches?.length ? project.branches : project.branch ? [project.branch] : []
  const errTag = project.error ? ' [配置解析失败]' : ''
  return `${branches.length ? ` [${branches.join(', ')}]` : ''}${errTag} · ${project.path}`
}

/** Compact filter syntax: `>10`, `<=5`, `=x`, `!=x`, `NULL`, `!NULL`, plain text = contains. */
export function parseFilter(input: string, column: string): FilterSpec | null {
  const text = input.trim()
  if (!text) return null
  if (/^null$/i.test(text)) return { column, op: 'isNull' }
  if (/^!null$/i.test(text)) return { column, op: 'notNull' }
  const match = text.match(/^(>=|<=|!=|>|<|=)\s*(.*)$/)
  const ops: Record<string, FilterSpec['op']> = {
    '>': 'gt', '>=': 'gte', '<': 'lt', '<=': 'lte', '=': 'eq', '!=': 'neq'
  }
  if (match) return { column, op: ops[match[1]], value: match[2] }
  return { column, op: 'contains', value: text }
}

export function esc(value: unknown): string {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function attr(value: unknown): string {
  return esc(value)
}

export function uid(prefix = 'id'): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 9)}-${Date.now().toString(36)}`
}

export function request<K extends keyof import('orca').PluginRequests>(
  name: K,
  ...args: import('orca').PluginRequestArgs<K>
): Promise<import('orca').PluginRequestOutput<K>> {
  return orca.plugin.request(name, ...args)
}

export function toast(message: string, tone: 'info' | 'success' | 'error' = 'info'): void {
  const host = document.getElementById('toast')
  if (!host) return
  host.textContent = message
  host.className = `toast show ${tone}`
  window.setTimeout(() => { host.className = 'toast' }, 3200)
}

export function csvCell(value: Cell): string {
  if (value === null) return ''
  const text = String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(columns: string[], rows: Cell[][]): string {
  return [columns.map(csvCell).join(','), ...rows.map((row) => row.map(csvCell).join(','))].join('\r\n')
}

export function toJson(columns: string[], rows: Cell[][]): string {
  return JSON.stringify(rows.map((row) => {
    const record: Record<string, Cell> = {}
    columns.forEach((column, index) => { record[column] = row[index] ?? null })
    return record
  }), null, 2)
}

export function toSqlInserts(table: string, columns: string[], rows: Cell[][]): string {
  const quoted = columns.map((column) => `"${column.replace(/"/g, '""')}"`).join(', ')
  const values = rows.map((row) =>
    `  (${row.map((cell) => {
      if (cell === null) return 'NULL'
      if (typeof cell === 'number' || typeof cell === 'boolean') return String(cell)
      return `'${String(cell).replace(/'/g, "''")}'`
    }).join(', ')})`
  )
  return values.length
    ? `INSERT INTO "${table}" (${quoted}) VALUES\n${values.join(',\n')};`
    : `-- No rows to export from ${table}`
}

/** Saves through Orca's dialog when available, otherwise a browser download. */
export async function saveFile(name: string, content: string, mime: string): Promise<void> {
  if (orca.files?.saveAs) {
    const answer = await orca.files.saveAs({ suggestedName: name, mimeType: mime, data: content })
    if (answer.status === 'saved') toast(`已保存 ${name}`, 'success')
    return
  }
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  URL.revokeObjectURL(url)
  toast(`已下载 ${name}`, 'success')
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制到剪贴板', 'success')
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    document.body.appendChild(area)
    area.select()
    document.execCommand('copy')
    area.remove()
    toast('已复制到剪贴板', 'success')
  }
}

function matches(value: Cell, filter: FilterSpec): boolean {
  const text = value === null ? '' : String(value)
  const needle = filter.value ?? ''
  switch (filter.op) {
    case 'isNull': return value === null
    case 'notNull': return value !== null
    case 'eq': return text === needle
    case 'neq': return text !== needle
    case 'contains': return text.toLowerCase().includes(needle.toLowerCase())
    case 'startsWith': return text.toLowerCase().startsWith(needle.toLowerCase())
    case 'gt': return Number(text) > Number(needle)
    case 'gte': return Number(text) >= Number(needle)
    case 'lt': return Number(text) < Number(needle)
    case 'lte': return Number(text) <= Number(needle)
    default: return true
  }
}

const NUMERIC_TEXT = /^-?\d+(?:\.\d+)?$/

function toComparableNumber(value: Cell): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (NUMERIC_TEXT.test(trimmed)) {
      const n = Number(trimmed)
      if (Number.isFinite(n)) return n
    }
  }
  return null
}

/** Client-side sort/filter for query-result tabs (numeric-string aware so CCloud ASCII results sort numerically). */
export function shapeResult(result: QueryResult, sort: SortSpec[], filters: FilterSpec[]): QueryResult {
  const index = new Map(result.columns.map((column, i) => [column, i]))
  let rows = result.rows.filter((row) => filters.every((filter) => {
    const at = index.get(filter.column)
    return at === undefined || matches(row[at] ?? null, filter)
  }))
  if (sort.length) {
    rows = [...rows].sort((a, b) => {
      for (const spec of sort) {
        const at = index.get(spec.column)
        if (at === undefined) continue
        const left = a[at]
        const right = b[at]
        let order = 0
        if (left === null && right !== null) order = -1
        else if (left !== null && right === null) order = 1
        else if (left !== right) {
          const leftNum = toComparableNumber(left)
          const rightNum = toComparableNumber(right)
          order = leftNum !== null && rightNum !== null
            ? leftNum - rightNum
            : String(left).localeCompare(String(right))
        }
        if (order) return spec.dir === 'desc' ? -order : order
      }
      return 0
    })
  }
  return { ...result, rows, rowCount: rows.length }
}

export function parseCsv(text: string): { columns: string[]; rows: Cell[][] } {
  const lines: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ }
        else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === ',') { row.push(field); field = ''; continue }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field); lines.push(row); row = []; field = ''
      continue
    }
    field += ch
  }
  if (field || row.length) { row.push(field); lines.push(row) }
  const clean = lines.filter((line) => line.some((cell) => cell !== ''))
  if (clean.length === 0) return { columns: [], rows: [] }
  const columns = clean[0].map((cell, i) => cell.trim() || `column_${i + 1}`)
  return { columns, rows: clean.slice(1).map((line) => columns.map((_, i) => line[i] ?? '')) }
}

export function parseJsonRows(text: string): { columns: string[]; rows: Cell[][] } {
  const value: unknown = JSON.parse(text)
  const records = Array.isArray(value) ? value : [value]
  const objects = records.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
  const columns = [...new Set(objects.flatMap((item) => Object.keys(item)))]
  const rows = objects.map((item) => columns.map((column) => {
    const cell = item[column]
    return cell === null || cell === undefined || typeof cell === 'string' || typeof cell === 'number' || typeof cell === 'boolean'
      ? (cell ?? null)
      : JSON.stringify(cell)
  }))
  return { columns, rows }
}
