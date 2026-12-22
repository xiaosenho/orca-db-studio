// Orca components panel: narrow, theme-aware UI backed entirely by plugin.request to the worker.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  IconButton,
  Input,
  List,
  ListItem,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Table,
  Tabs,
  Text,
  Textarea,
  Tree,
  update,
  type PanelContext,
  type TableColumn,
  type TableRow,
  type TreeItem
} from 'orca'
import type {
  ConnectionInput,
  ConnectionMeta,
  Engine,
  QueryHistoryEntry,
  QueryResult,
  TableInfo
} from './protocol'

type TabId = 'browser' | 'sql' | 'history' | 'connections'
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
  readOnly: boolean
}
type ViewState = {
  connections: ConnectionMeta[]
  activeId: string | null
  rowLimit: number
  schemas: string[]
  activeSchema: string
  tables: TableInfo[]
  selectedTableKey: string | null
  tableResult: QueryResult | null
  tableOffset: number
  tablePageSize: number
  sqlResult: QueryResult | null
  sqlError: string | null
  history: QueryHistoryEntry[]
  busy: boolean
  error: string | null
  notice: string | null
  formOpen: boolean
  formId: string | null
  form: FormDraft
  testNotice: string | null
}

const DEFAULT_DRAFT: FormDraft = {
  engine: 'sqlite',
  name: '',
  group: '',
  color: 'neutral',
  host: 'localhost',
  port: '3306',
  database: '',
  username: '',
  password: '',
  sqlitePath: '',
  readOnly: false
}

const tab = atom<TabId>('db.tab', 'browser', { persist: 'plugin' })
const sqlDraft = atom('db.sql', 'SELECT 1;', { persist: 'plugin' })
const view = atom<ViewState>({
  connections: [],
  activeId: null,
  rowLimit: 200,
  schemas: [],
  activeSchema: '',
  tables: [],
  selectedTableKey: null,
  tableResult: null,
  tableOffset: 0,
  tablePageSize: 50,
  sqlResult: null,
  sqlError: null,
  history: [],
  busy: true,
  error: null,
  notice: null,
  formOpen: false,
  formId: null,
  form: DEFAULT_DRAFT,
  testNotice: null
})

function patch(partial: Partial<ViewState>): void {
  update(view, (s) => ({ ...s, ...partial }))
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function tableKey(schema: string, name: string): string {
  return `t:${schema}:${name}`
}

function findSelectedTable(s: ViewState): TableInfo | null {
  return s.tables.find((t) => tableKey(t.schema, t.name) === s.selectedTableKey) ?? null
}

function buildInput(draft: FormDraft): ConnectionInput {
  const port = draft.port.trim() === '' ? undefined : Number(draft.port)
  return {
    engine: draft.engine,
    name: draft.name,
    color: draft.color,
    readOnly: draft.readOnly,
    ...(draft.group.trim() ? { group: draft.group } : {}),
    ...(draft.engine === 'sqlite'
      ? { sqlitePath: draft.sqlitePath }
      : { host: draft.host, ...(port !== undefined ? { port } : {}), database: draft.database, username: draft.username })
  }
}

function draftFromConnection(meta: ConnectionMeta): FormDraft {
  return {
    engine: meta.engine,
    name: meta.name,
    group: meta.group ?? '',
    color: meta.color ?? 'neutral',
    host: meta.host ?? 'localhost',
    port: String(meta.port ?? (meta.engine === 'postgres' ? 5432 : 3306)),
    database: meta.database ?? '',
    username: meta.username ?? '',
    password: '',
    sqlitePath: meta.sqlitePath ?? '',
    readOnly: meta.readOnly
  }
}

function activeConnection(s: ViewState): ConnectionMeta | null {
  return s.connections.find((c) => c.id === s.activeId) ?? null
}

async function refreshAll(): Promise<void> {
  patch({ busy: true, error: null })
  try {
    const [list, history] = await Promise.all([
      plugin.request('db.connections.list'),
      plugin.request('db.history')
    ])
    const current = read(view)
    const activeId = list.activeId && list.connections.some((c) => c.id === list.activeId)
      ? list.activeId
      : (list.connections[0]?.id ?? null)
    patch({ connections: list.connections, activeId, rowLimit: list.rowLimit, history: history.entries })
    if (activeId && activeId !== current.activeId) {
      await plugin.request('db.connections.active', { id: activeId })
    }
    await loadSchema()
  } catch (error) {
    patch({ busy: false, error: message(error) })
  }
}

async function loadSchema(schema?: string): Promise<void> {
  const s = read(view)
  if (!s.activeId) {
    patch({ busy: false, schemas: [], activeSchema: '', tables: [], selectedTableKey: null, tableResult: null })
    return
  }
  patch({ busy: true, error: null })
  try {
    const answer = await plugin.request('db.schema', schema === undefined
      ? { connectionId: s.activeId }
      : { connectionId: s.activeId, schema })
    if (!answer.ok) {
      patch({ busy: false, error: answer.error })
      return
    }
    const selected = s.selectedTableKey && answer.tables.some((t) => tableKey(t.schema, t.name) === s.selectedTableKey)
      ? s.selectedTableKey
      : (answer.tables[0] ? tableKey(answer.tables[0].schema, answer.tables[0].name) : null)
    const target = answer.tables.find((t) => tableKey(t.schema, t.name) === selected) ?? null
    patch({
      busy: false,
      schemas: answer.schemas,
      activeSchema: answer.activeSchema,
      tables: answer.tables,
      selectedTableKey: selected
    })
    if (target) await loadTable(target.schema, target.name, 0)
    else patch({ tableResult: null, tableOffset: 0 })
  } catch (error) {
    patch({ busy: false, error: message(error) })
  }
}

async function loadTable(schema: string, name: string, offset: number): Promise<void> {
  const s = read(view)
  patch({ busy: true, error: null, selectedTableKey: tableKey(schema, name), tableOffset: offset })
  try {
    const answer = await plugin.request('db.table', {
      connectionId: s.activeId,
      schema,
      table: name,
      limit: s.tablePageSize,
      offset
    })
    if (answer.ok) patch({ busy: false, tableResult: answer.result })
    else patch({ busy: false, error: answer.error, tableResult: null })
  } catch (error) {
    patch({ busy: false, error: message(error) })
  }
}

async function runSql(): Promise<void> {
  const s = read(view)
  if (!s.activeId) { patch({ error: 'Select or add a connection first.' }); return }
  patch({ busy: true, error: null, sqlError: null })
  try {
    const answer = await plugin.request('db.query', { connectionId: s.activeId, sql: read(sqlDraft), limit: s.rowLimit })
    const history = await plugin.request('db.history')
    if (answer.ok) patch({ busy: false, sqlResult: answer.result, sqlError: null, history: history.entries })
    else patch({ busy: false, sqlResult: null, sqlError: answer.error, history: history.entries })
  } catch (error) {
    patch({ busy: false, sqlError: message(error) })
  }
}

async function setActive(id: string): Promise<void> {
  if (!id) return
  patch({ busy: true, error: null, selectedTableKey: null, tableResult: null, sqlResult: null, sqlError: null })
  try {
    await plugin.request('db.connections.active', { id })
    await loadSchema()
  } catch (error) {
    patch({ busy: false, error: message(error) })
  }
}

async function saveConnection(): Promise<void> {
  const s = read(view)
  const input = buildInput(s.form)
  patch({ busy: true, error: null, testNotice: null })
  try {
    const answer = await plugin.request('db.connections.save', {
      ...(s.formId ? { id: s.formId } : {}),
      connection: input,
      ...(s.form.password ? { password: s.form.password } : {})
    })
    if (!answer.ok) {
      patch({ busy: false, testNotice: answer.error })
      return
    }
    patch({ busy: false, formOpen: false, formId: null, form: DEFAULT_DRAFT, testNotice: null })
    await refreshAll()
  } catch (error) {
    patch({ busy: false, testNotice: message(error) })
  }
}

async function testConnection(): Promise<void> {
  const s = read(view)
  patch({ busy: true, testNotice: 'Testing connection…' })
  try {
    const answer = await plugin.request('db.connections.test', {
      connection: buildInput(s.form),
      ...(s.form.password ? { password: s.form.password } : {})
    })
    patch({
      busy: false,
      testNotice: answer.ok
        ? `Connected successfully (${answer.durationMs} ms)`
        : `Connection failed: ${answer.error ?? 'unknown error'}`
    })
  } catch (error) {
    patch({ busy: false, testNotice: message(error) })
  }
}

async function deleteConnection(id: string): Promise<void> {
  patch({ busy: true, error: null })
  try {
    await plugin.request('db.connections.delete', { id })
    patch({ selectedTableKey: null, tableResult: null, sqlResult: null, sqlError: null })
    await refreshAll()
  } catch (error) {
    patch({ busy: false, error: message(error) })
  }
}

async function setRowLimit(limit: string): Promise<void> {
  try {
    const answer = await plugin.request('db.limit.set', { limit: Number(limit) })
    patch({ rowLimit: answer.rowLimit })
  } catch (error) {
    patch({ error: message(error) })
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('db.changed', ({ connections, activeId }) => {
    patch({ connections, activeId })
    void loadSchema()
  }))
  void refreshAll()
}

function resultTable(result: QueryResult, label: string) {
  const columns: TableColumn[] = result.columns.map((name, i) => ({
    key: name,
    label: name,
    minWidth: 'xs',
    ...(i >= 3 ? { hideBelow: 'md' as const } : {})
  }))
  const rows: TableRow[] = result.rows.map((cells, i) => {
    const entry: Record<string, string | number | boolean> = {}
    result.columns.forEach((name, j) => {
      const cell = cells[j]
      entry[name] = cell === null ? 'NULL' : typeof cell === 'string' && cell.length > 200 ? cell.slice(0, 200) + '…' : cell
    })
    return { key: String((result.offset ?? 0) + i), cells: entry }
  })
  return (
    <Stack gap="xs">
      <Row justify="between" wrap>
        <Text muted size="xs">
          {result.rowCount} row{result.rowCount === 1 ? '' : 's'} · {result.durationMs} ms
          {result.truncated ? ' · truncated' : ''}
        </Text>
      </Row>
      {result.notice ? <Text muted size="xs">{result.notice}</Text> : null}
      <Table label={label} columns={columns} rows={rows} maxHeight="md" emptyText="No rows returned" />
    </Stack>
  )
}

function connectionForm(draft: FormDraft, testNotice: string | null) {
  const setField = (partial: Partial<FormDraft>) => patch({ form: { ...read(view).form, ...partial } })
  const changeEngine = (engine: string) => {
    const port = engine === 'postgres' ? '5432' : '3306'
    setField({ engine: engine as Engine, port })
  }
  return (
    <Card title={read(view).formId ? 'Edit connection' : 'New connection'}>
      <Stack gap="sm">
        <Select
          label="Engine"
          value={draft.engine}
          options={[
            { value: 'sqlite', label: 'SQLite' },
            { value: 'postgres', label: 'PostgreSQL' },
            { value: 'mysql', label: 'MySQL' }
          ]}
          onChange={changeEngine}
        />
        <Input label="Name" value={draft.name} placeholder="Local dev" onChange={(v) => setField({ name: v })} />
        <Row gap="xs" wrap>
          <Input label="Group" value={draft.group} placeholder="optional" onChange={(v) => setField({ group: v })} />
          <Select
            label="Color"
            value={draft.color}
            options={[
              { value: 'neutral', label: 'Neutral' },
              { value: 'accent', label: 'Accent' },
              { value: 'success', label: 'Success' },
              { value: 'warning', label: 'Warning' },
              { value: 'danger', label: 'Danger' }
            ]}
            onChange={(v) => setField({ color: v })}
          />
        </Row>
        {draft.engine === 'sqlite' ? (
          <Input
            label="SQLite file path"
            value={draft.sqlitePath}
            placeholder="/path/to/app.db or :memory:"
            onChange={(v) => setField({ sqlitePath: v })}
          />
        ) : (
          <Stack gap="sm">
            <Row gap="xs" wrap>
              <Input label="Host" value={draft.host} placeholder="localhost" onChange={(v) => setField({ host: v })} />
              <Input label="Port" value={draft.port} placeholder="5432" onChange={(v) => setField({ port: v })} />
            </Row>
            <Input label="Database" value={draft.database} placeholder="app_db" onChange={(v) => setField({ database: v })} />
            <Input label="Username" value={draft.username} placeholder="postgres" onChange={(v) => setField({ username: v })} />
            <Input
              label="Password"
              type="password"
              value={draft.password}
              placeholder="Stored encrypted"
              onChange={(v) => setField({ password: v })}
            />
          </Stack>
        )}
        <Switch label="Read-only connection" checked={draft.readOnly} onChange={(v) => setField({ readOnly: v })} />
        {testNotice ? <Text size="xs" tone={testNotice.startsWith('Connected') ? 'success' : 'danger'}>{testNotice}</Text> : null}
        <Row gap="xs" wrap>
          <Button onPress={() => void testConnection()}>Test connection</Button>
          <Button variant="solid" onPress={() => void saveConnection()}>Save</Button>
          <Button variant="ghost" onPress={() => patch({ formOpen: false, formId: null, form: DEFAULT_DRAFT, testNotice: null })}>
            Cancel
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function browserTab(s: ViewState) {
  const selected = findSelectedTable(s)
  const items: TreeItem[] = s.tables.map((t) => ({
    key: tableKey(t.schema, t.name),
    label: t.name,
    description: t.kind === 'view' ? 'view' : `${t.columns.length} cols`,
    icon: t.kind === 'view' ? 'file-text' : 'database',
    children: t.columns.map((c) => ({
      key: `c:${t.schema}:${t.name}:${c.name}`,
      label: `${c.name} · ${c.type}`,
      description: [c.key || null, c.nullable ? 'NULL' : 'NOT NULL'].filter(Boolean).join(' · '),
      icon: c.key ? 'check' : 'file'
    }))
  }))
  return (
    <Stack gap="sm">
      {s.schemas.length > 0 ? (
        <Row gap="xs" align="center">
          <Select
            label="Schema"
            labelHidden
            value={s.activeSchema}
            options={s.schemas.map((name) => ({ value: name, label: name }))}
            onChange={(name) => void loadSchema(name)}
          />
          <IconButton icon="refresh" label="Refresh schema" onPress={() => void loadSchema()} />
        </Row>
      ) : null}
      {items.length > 0 ? (
        <Tree
          label="Tables and views"
          items={items}
          selected={s.selectedTableKey ?? undefined}
          maxHeight="sm"
          onSelect={({ key }) => {
            const found = s.tables.find((t) => tableKey(t.schema, t.name) === key)
            if (found) void loadTable(found.schema, found.name, 0)
          }}
        />
      ) : (
        <EmptyState title="No tables" description="Add a connection or refresh to load its schema." icon="database" />
      )}
      <Separator />
      {selected ? (
        <Stack gap="xs">
          <Row justify="between" wrap>
            <Heading level={3}>{selected.name}</Heading>
            <Row gap="xs">
              <Badge>{selected.schema}</Badge>
              <IconButton
                icon="refresh"
                label="Refresh rows"
                onPress={() => void loadTable(selected.schema, selected.name, s.tableOffset)}
              />
            </Row>
          </Row>
          {s.tableResult ? resultTable(s.tableResult, `Rows of ${selected.name}`) : null}
          <Row justify="between" wrap>
            <Button
              size="xs"
              variant="ghost"
              disabled={s.tableOffset === 0}
              onPress={() => void loadTable(selected.schema, selected.name, Math.max(0, s.tableOffset - s.tablePageSize))}
            >
              Prev
            </Button>
            <Text muted size="xs">Page {Math.floor(s.tableOffset / s.tablePageSize) + 1}</Text>
            <Button
              size="xs"
              variant="ghost"
              disabled={!s.tableResult?.truncated}
              onPress={() => void loadTable(selected.schema, selected.name, s.tableOffset + s.tablePageSize)}
            >
              Next
            </Button>
          </Row>
        </Stack>
      ) : null}
    </Stack>
  )
}

function sqlTab(s: ViewState) {
  const active = activeConnection(s)
  return (
    <Stack gap="sm">
      <Row justify="between" wrap>
        <Text muted size="xs">{active ? `Target: ${active.name}` : 'No active connection'}</Text>
        {active?.readOnly ? <Badge tone="warning">Read-only</Badge> : null}
      </Row>
      <Textarea
        label="SQL"
        labelHidden
        value={read(sqlDraft)}
        rows={7}
        placeholder="SELECT * FROM table;"
        onChange={(v) => set(sqlDraft, v)}
        onSubmit={() => void runSql()}
      />
      <Row gap="xs" wrap align="center">
        <Button icon="play" onPress={() => void runSql()}>Execute</Button>
        <Select
          label="Row limit"
          labelHidden
          value={String(s.rowLimit)}
          options={[
            { value: '50', label: '50 rows' },
            { value: '200', label: '200 rows' },
            { value: '500', label: '500 rows' },
            { value: '1000', label: '1000 rows' }
          ]}
          onChange={(v) => void setRowLimit(v)}
        />
      </Row>
      <Separator />
      {s.sqlError ? <Callout tone="danger" title="Query failed">{s.sqlError}</Callout> : null}
      {s.sqlResult ? (
        s.sqlResult.kind === 'rows'
          ? resultTable(s.sqlResult, 'Query results')
          : <Text size="sm">
              {s.sqlResult.rowsAffected ?? 0} row{(s.sqlResult.rowsAffected ?? 0) === 1 ? '' : 's'} affected
              {' · '}{s.sqlResult.durationMs} ms
            </Text>
      ) : null}
    </Stack>
  )
}

function historyTab(s: ViewState) {
  if (s.history.length === 0) {
    return <EmptyState title="No queries yet" description="Executed SQL appears here." icon="code" />
  }
  return (
    <List label="Query history">
      {s.history.map((entry) => (
        <ListItem
          key={entry.id}
          title={entry.sql.replace(/\s+/g, ' ').slice(0, 90)}
          description={`${entry.connectionName} · ${entry.ok ? `${entry.durationMs} ms` : 'error'}`}
          icon={entry.ok ? 'check' : 'error'}
          onPress={() => {
            set(sqlDraft, entry.sql)
            set(tab, 'sql')
          }}
        />
      ))}
    </List>
  )
}

function connectionsTab(s: ViewState) {
  return (
    <Stack gap="sm">
      <Row justify="between" wrap>
        <Heading level={3}>Saved connections</Heading>
        <Row gap="xs">
          <Button
            size="xs"
            icon="add"
            onPress={() => patch({
              formOpen: true,
              formId: null,
              form: DEFAULT_DRAFT,
              testNotice: null
            })}
          >
            New
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={!s.activeId}
            onPress={() => {
              const active = activeConnection(s)
              if (active) patch({ formOpen: true, formId: active.id, form: draftFromConnection(active), testNotice: null })
            }}
          >
            Edit active
          </Button>
        </Row>
      </Row>
      {s.connections.length === 0 ? (
        <EmptyState title="No connections" description="Add a SQLite, PostgreSQL or MySQL connection to begin." icon="plug" />
      ) : (
        <List label="Connections">
          {s.connections.map((c) => (
            <ListItem
              key={c.id}
              title={`${c.name}${c.readOnly ? ' (read-only)' : ''}`}
              description={`${c.engine} · ${c.engine === 'sqlite' ? c.sqlitePath : `${c.host}:${c.port}${c.database ? '/' + c.database : ''}`}`}
              icon="database"
              current={c.id === s.activeId}
              onPress={() => void setActive(c.id)}
            />
          ))}
        </List>
      )}
      {s.activeId ? (
        <Button
          size="xs"
          variant="ghost"
          tone="danger"
          icon="delete"
          onPress={() => void deleteConnection(s.activeId!)}
        >
          Delete active connection
        </Button>
      ) : null}
      {s.formOpen ? connectionForm(s.form, s.testNotice) : null}
    </Stack>
  )
}

export default function Panel() {
  const s = read(view)
  const active = activeConnection(s)
  return (
    <Stack gap="sm">
      <Row justify="between" align="center">
        <Heading>DB Studio</Heading>
        <IconButton icon="refresh" label="Reload connections" onPress={() => void refreshAll()} />
      </Row>
      <Select
        label="Connection"
        labelHidden
        value={s.activeId ?? '__none__'}
        options={[
          { value: '__none__', label: 'No connection' },
          ...s.connections.map((c) => ({
            value: c.id,
            label: `${c.name} · ${c.engine}${c.readOnly ? ' (RO)' : ''}`
          }))
        ]}
        onChange={(id) => void setActive(id === '__none__' ? '' : id)}
      />
      {active?.group ? <Text muted size="xs">Group: {active.group}</Text> : null}
      {s.busy ? <Spinner label="Working" /> : null}
      {s.error ? <Callout tone="danger" title="Error">{s.error}</Callout> : null}
      {s.notice ? <Text muted size="xs">{s.notice}</Text> : null}
      <Tabs label="DB Studio sections" value={read(tab)} onChange={(v) => set(tab, v as TabId)}>
        <Tab value="browser" label="Browse">{browserTab(s)}</Tab>
        <Tab value="sql" label="SQL">{sqlTab(s)}</Tab>
        <Tab value="history" label="History">{historyTab(s)}</Tab>
        <Tab value="connections" label="Connections">{connectionsTab(s)}</Tab>
      </Tabs>
    </Stack>
  )
}
