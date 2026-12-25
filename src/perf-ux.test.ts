// Comprehensive unit & E2E tests for Tasks 1–5:
// 1. CCloud perf optimizations (env flags, priority concurrency, 5-min TTL caches, DDL fallback guard, parallel table open)
// 2. Sidebar `+ 新建连接` entry & zero duplicate reload loops on save
// 3. Instant worker-memory hydration on unmount/remount & page-switch round-trip (0 CLI/DB queries)
// 4. Sidebar tree hierarchy indentation/guide lines & pill decluttering
// 5. Deleting an unselected or active connection NEVER reloads/queries the first remaining database
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadBundle } from './bundle'
import { clearCCloudConfigCache, enqueueCCloudQuery } from './ccloud'
import { createTempSqlite, fixtureConnection } from './test-helpers'
import type { ConnectionInput } from './protocol'

function installInstrumentedCCloudCli(
  logPath: string,
  options: { truncateDdl?: boolean; delayMs?: number } = {}
): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-perf-cli-'))
  const binDir = path.join(dir, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const cliPath = path.join(binDir, 'ccloud-cli')
  const truncateDdl = options.truncateDdl ?? false
  const delayMs = options.delayMs ?? 0
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const sqlIdx = args.indexOf('--raw-command');
const sql = sqlIdx >= 0 ? args[sqlIdx + 1] : '';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  sql,
  at: Date.now(),
  disableUpdateCheck: process.env.CCLOUD_DISABLE_UPDATE_CHECK || '',
  ci: process.env.CI || ''
}) + '\\n');

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  const row = (cells) => '|' + cells.map((c, i) => ' ' + String(c ?? '').padEnd(widths[i], ' ') + ' ').join('|') + '|';
  return [sep, row(headers), sep, ...rows.map(row), sep].join('\\n');
}

function respond() {
  let result = table(['ok'], [['1']]);
  if (/^SHOW\\s+FULL\\s+TABLES/i.test(sql)) {
    result = table(['Tables_in_demo_db', 'Table_type'], [['t_orders', 'BASE TABLE'], ['t_items', 'BASE TABLE']]);
  } else if (/^DESCRIBE\\s+/i.test(sql)) {
    result = table(
      ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'],
      [
        ['id', 'bigint', 'NO', 'PRI', 'NULL', 'auto_increment'],
        ['title', 'varchar(128)', 'YES', '', 'NULL', '']
      ]
    );
  } else if (/^SHOW\\s+INDEX\\s+FROM/i.test(sql)) {
    result = table(
      ['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Index_type'],
      [['t_orders', '0', 'PRIMARY', '1', 'id', 'BTREE']]
    );
  } else if (/^SHOW\\s+CREATE\\s+TABLE/i.test(sql)) {
    const ddl = ${truncateDdl}
      ? 'CREATE TABLE \`t_orders\` (\\\\n  \`id\` bigint unsigned'
      : 'CREATE TABLE \`t_orders\` (\\\\n  \`id\` bigint NOT NULL AUTO_INCREMENT,\\\\n  \`title\` varchar(128) DEFAULT NULL,\\\\n  PRIMARY KEY (\`id\`)\\\\n) ENGINE=InnoDB';
    result = table(['Table', 'Create Table'], [['t_orders', ddl]]);
  } else if (/^SELECT\\s+\\*\\s+FROM/i.test(sql)) {
    result = table(['id', 'title'], [['1', 'Order A'], ['2', 'Order B']]);
  }
  process.stdout.write(JSON.stringify({ resource: 'resource', action: 'query', data: { querySuccess: true, message: 'success', result } }));
}
if (${delayMs} > 0) setTimeout(respond, ${delayMs});
else respond();
`
  writeFileSync(cliPath, script, 'utf8')
  chmodSync(cliPath, 0o755)
  const prevHome = process.env.HOME
  process.env.HOME = dir
  return () => {
    process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
}

type CliCallRecord = { args: string[]; sql: string; at: number; disableUpdateCheck: string; ci: string }
function readCliCalls(logPath: string): CliCallRecord[] {
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CliCallRecord)
  } catch {
    return []
  }
}

function ccloudInput(repoPath: string, name: string, resourceId: number): ConnectionInput {
  return {
    engine: 'ccloud',
    name,
    group: 'CCloud · test',
    readOnly: true,
    database: name,
    ccloud: {
      repoPath,
      clusterId: 50,
      resourceId,
      resourceType: 'MySQL',
      env: 'test',
      repoName: 'demo-repo'
    }
  }
}

test('Task 1: priority concurrency queue lets foreground high-priority queries bypass queued background low-priority tasks', async () => {
  const order: string[] = []
  let releaseBlocker!: () => void
  const blocker = new Promise<void>((resolve) => { releaseBlocker = resolve })

  // Saturate concurrency with 2 high-priority tasks + 1 active low-priority task, then enqueue another low + high.
  const t1 = enqueueCCloudQuery(async () => { await blocker; order.push('high-1') }, { priority: 'high' })
  const t2 = enqueueCCloudQuery(async () => { await blocker; order.push('high-2') }, { priority: 'high' })
  const t3 = enqueueCCloudQuery(async () => { await blocker; order.push('high-3') }, { priority: 'high' })

  const lowQueued = enqueueCCloudQuery(async () => { order.push('low-queued') }, { priority: 'low' })
  const highQueued = enqueueCCloudQuery(async () => { order.push('high-jumped') }, { priority: 'high' })

  releaseBlocker()
  await Promise.all([t1, t2, t3, lowQueued, highQueued])
  // High-priority queued task MUST execute before the earlier-queued low-priority task!
  assert.ok(order.indexOf('high-jumped') < order.indexOf('low-queued'), `expected high-jumped before low-queued, got ${JSON.stringify(order)}`)
})

test('Task 1: CCloud env flags, 5-min TTL caches, lazy DDL fallback guard, parallel cold table open, and manual refresh invalidation', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-perf-t1-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath, { truncateDdl: false })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-t1', branch: 'fat', displayName: 'demo', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-t1', kind: 'worktree', name: 'fat', project: 'demo', path: dir, branch: 'fat', hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'demo_db', 3142),
      workspaceId: 'ws-t1'
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    // Verify CCLOUD_DISABLE_UPDATE_CHECK=1 and CI=1 are injected into every ccloud-cli invocation.
    const pingCalls = readCliCalls(logPath)
    assert.equal(pingCalls.length, 1)
    assert.equal(pingCalls[0].disableUpdateCheck, '1')
    assert.equal(pingCalls[0].ci, '1')

    // 1. Cold db.schema -> 1 CLI call (SHOW FULL TABLES). Repeat db.schema -> 0 CLI calls (TTL cache hit)!
    const beforeSchema = readCliCalls(logPath).length
    const s1 = await worker.request('db.schema', { connectionId: connId })
    assert.equal(s1.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeSchema, 1)

    const beforeRepeatSchema = readCliCalls(logPath).length
    const s2 = await worker.request('db.schema', { connectionId: connId })
    assert.equal(s2.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeRepeatSchema, 0)

    // 2. Cold db.table (no sort/filters) runs DESCRIBE + SELECT * (2 calls, NO SHOW FULL TABLES); repeat db.table runs ONLY SELECT * (1 call)!
    const beforeTable = readCliCalls(logPath).length
    const t1 = await worker.request('db.table', { connectionId: connId, schema: 'demo_db', table: 't_orders', limit: 50, offset: 0 })
    assert.equal(t1.ok, true)
    const tableSqls = readCliCalls(logPath).slice(beforeTable).map((c) => c.sql)
    assert.equal(tableSqls.length, 2)
    assert.equal(tableSqls.some((s) => /^SHOW\s+FULL\s+TABLES/i.test(s)), false)
    assert.equal(tableSqls.some((s) => /^DESCRIBE/i.test(s)), true)
    assert.equal(tableSqls.some((s) => /^SELECT\s+\*/i.test(s)), true)

    const beforePage2 = readCliCalls(logPath).length
    const t2 = await worker.request('db.table', { connectionId: connId, schema: 'demo_db', table: 't_orders', limit: 50, offset: 50 })
    assert.equal(t2.ok, true)
    const page2Sqls = readCliCalls(logPath).slice(beforePage2).map((c) => c.sql)
    assert.equal(page2Sqls.length, 1)
    assert.match(page2Sqls[0], /^SELECT\s+\*/i)

    // 3. Complete (non-truncated) SHOW CREATE TABLE executes ONLY 1 CLI call (NO DESCRIBE / SHOW INDEX fallback)!
    const beforeDdl = readCliCalls(logPath).length
    const ddl1 = await worker.request('db.ddl', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(ddl1.ok, true)
    if (ddl1.ok) assert.match(ddl1.ddl, /CREATE TABLE `t_orders`/)
    const ddlSqls = readCliCalls(logPath).slice(beforeDdl).map((c) => c.sql)
    assert.equal(ddlSqls.length, 1)
    assert.match(ddlSqls[0], /^SHOW\s+CREATE\s+TABLE/i)

    // 4. Repeat db.ddl hits 5-minute TTL cache -> 0 CLI calls!
    const beforeRepeatDdl = readCliCalls(logPath).length
    const ddl2 = await worker.request('db.ddl', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(ddl2.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeRepeatDdl, 0)

    // 5. Explicit manual refresh invalidates TTL caches (schema + ddl)!
    const beforeManualRefresh = readCliCalls(logPath).length
    const sRefreshed = await worker.request('db.schema', { connectionId: connId, refresh: true })
    assert.equal(sRefreshed.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeManualRefresh, 1)

    const beforeDdlAfterRefresh = readCliCalls(logPath).length
    const ddlAfterRefresh = await worker.request('db.ddl', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(ddlAfterRefresh.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeDdlAfterRefresh, 1)
  } finally {
    await worker.deactivate()
    restoreCli()
    clearCCloudConfigCache(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Task 1: truncated CCloud DDL reuses cached columns/details to avoid redundant DESCRIBE & SHOW INDEX calls', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-perf-trunc-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath, { truncateDdl: true })
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'demo_db', 3142)
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    // Warm columns & index metadata via db.tableMeta (runs SHOW INDEX + DESCRIBE in parallel).
    const meta = await worker.request('db.tableMeta', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(meta.ok, true)

    // Now request DDL: SHOW CREATE TABLE is truncated, but because columns & details are ALREADY cached,
    // reconstruction executes ONLY 1 CLI call (SHOW CREATE TABLE) and 0 extra DESCRIBE / SHOW INDEX calls!
    const beforeDdl = readCliCalls(logPath).length
    const ddl = await worker.request('db.ddl', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(ddl.ok, true)
    if (ddl.ok) {
      assert.match(ddl.ddl, /CREATE TABLE `t_orders`/)
      assert.match(ddl.ddl, /PRIMARY KEY \(`id`\)/)
    }
    const calls = readCliCalls(logPath).slice(beforeDdl).map((c) => c.sql)
    assert.equal(calls.length, 1)
    assert.match(calls[0], /^SHOW\s+CREATE\s+TABLE/i)

    // Second DDL call hits ddlCache -> 0 CLI calls!
    const beforeRepeat = readCliCalls(logPath).length
    const ddl2 = await worker.request('db.ddl', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(ddl2.ok, true)
    assert.equal(readCliCalls(logPath).length - beforeRepeat, 0)
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Task 3: panel unmount + remount and workspace round-trip hydrate instantly from worker memory with 0 CLI/DB queries', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-hydrate-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath, { truncateDdl: false })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-alpha', branch: 'fat', displayName: 'alpha', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-alpha', kind: 'worktree', name: 'fat', project: 'alpha', path: dir, branch: 'fat', hostId: 'local' },
          { id: 'ws-beta', kind: 'worktree', name: 'dev', project: 'beta', path: dir, branch: 'dev', hostId: 'local' }
        ]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const worker = await mountWorker(main, { host, events: ['workspace.changed', 'workspace.created', 'workspace.removed'] })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'demo_db', 3142),
      workspaceId: 'ws-alpha'
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    // Warm schema & table data in worker caches.
    const schema = await worker.request('db.schema', { connectionId: connId })
    assert.equal(schema.ok, true)
    const tableRes = await worker.request('db.table', { connectionId: connId, schema: 'demo_db', table: 't_orders', limit: 100, offset: 0 })
    assert.equal(tableRes.ok, true)
    if (!tableRes.ok) return

    // Simulate Navigator saving expanded nodes & search, and Workbench saving tabs/SQL draft/results/DDL dialog.
    await worker.request('db.session.save', {
      workspaceId: 'ws-alpha',
      surface: 'navigator',
      patch: {
        activeId: connId,
        expanded: ['g:CCloud · test', `c:${connId}`, `s:${connId}:demo_db`],
        search: 'orders',
        selectedTable: { schema: 'demo_db', table: 't_orders', connectionId: connId }
      }
    })
    await worker.request('db.session.save', {
      workspaceId: 'ws-alpha',
      surface: 'workbench',
      patch: {
        activeId: connId,
        activeTabId: 'tab-q1',
        tabs: [
          {
            id: 'tab-q1',
            kind: 'query',
            title: 'Unsaved Draft',
            connectionId: connId,
            sql: 'SELECT id, title FROM t_orders WHERE id = 1;',
            schema: 'demo_db',
            result: tableRes.result,
            rawResult: tableRes.result,
            sort: [],
            filters: { title: 'Order' }
          },
          {
            id: 'tab-t1',
            kind: 'table',
            title: 't_orders',
            connectionId: connId,
            schema: 'demo_db',
            table: 't_orders',
            result: tableRes.result,
            offset: 100,
            offsetStack: [0],
            pageSize: 100,
            sort: [{ column: 'id', dir: 'desc' }],
            filters: {}
          }
        ],
        ddlDialog: { schema: 'demo_db', table: 't_orders', text: 'CREATE TABLE `t_orders` (...)', connectionId: connId }
      }
    })

    // Simulate switching away and remounting BOTH Navigator and Workbench on ws-alpha!
    const cliCallsBeforeRemount = readCliCalls(logPath).length
    const hydratedWb = await worker.request('db.session.hydrate', { workspaceId: 'ws-alpha', surface: 'workbench' })
    const hydratedNav = await worker.request('db.session.hydrate', { workspaceId: 'ws-alpha', surface: 'navigator' })
    const cliCallsAfterRemount = readCliCalls(logPath).length

    // STRICT ASSERTION: 0 CLI calls during page-switch remount hydration!
    assert.equal(cliCallsAfterRemount - cliCallsBeforeRemount, 0)
    assert.equal(hydratedWb.hydrated, true)
    assert.equal(hydratedWb.activeId, connId)
    assert.equal(hydratedWb.schemasByConn[connId]?.tables.length, 2)
    assert.equal(hydratedWb.ui?.activeTabId, 'tab-q1')
    assert.equal(hydratedWb.ui?.tabs?.[0].sql, 'SELECT id, title FROM t_orders WHERE id = 1;')
    assert.equal(hydratedWb.ui?.tabs?.[0].result?.rowCount, 2)
    assert.equal(hydratedWb.ui?.tabs?.[1].offset, 100)
    assert.deepEqual(hydratedWb.ui?.tabs?.[1].sort, [{ column: 'id', dir: 'desc' }])
    assert.equal(hydratedWb.ui?.ddlDialog?.table, 't_orders')
    // Navigator fields were NOT clobbered by Workbench save!
    assert.deepEqual(hydratedNav.ui?.expanded, ['g:CCloud · test', `c:${connId}`, `s:${connId}:demo_db`])
    assert.equal(hydratedNav.ui?.search, 'orders')
    assert.equal(hydratedNav.ui?.selectedTable?.table, 't_orders')

    // Switching to ws-beta and back to ws-alpha still preserves ws-alpha with 0 CLI calls!
    await worker.request('db.session.save', {
      workspaceId: 'ws-beta',
      surface: 'workbench',
      patch: { activeTabId: 'tab-b1', tabs: [{ id: 'tab-b1', kind: 'query', title: 'Beta', connectionId: null, sql: 'SELECT 2;' }] }
    })
    const cliCallsBeforeSwitchBack = readCliCalls(logPath).length
    const backToAlpha = await worker.request('db.session.hydrate', { workspaceId: 'ws-alpha', surface: 'workbench' })
    assert.equal(readCliCalls(logPath).length - cliCallsBeforeSwitchBack, 0)
    assert.equal(backToAlpha.ui?.tabs?.[0].sql, 'SELECT id, title FROM t_orders WHERE id = 1;')
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Task 5: deleting an unselected or active connection NEVER selects or reloads the first remaining database', async () => {
  const main = await loadBundle()
  const db1 = createTempSqlite()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-del-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath)
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  try {
    // Save 3 connections: conn1 (CCloud first), conn2 (SQLite second), conn3 (CCloud third).
    const c1 = await worker.request('db.connections.save', { connection: ccloudInput(dir, 'first_ccloud_db', 1001) })
    const c2 = await worker.request('db.connections.save', { connection: { ...fixtureConnection(db1.path), name: 'Second SQLite' } })
    const c3 = await worker.request('db.connections.save', { connection: ccloudInput(dir, 'third_ccloud_db', 1003) })
    assert.equal(c1.ok && c2.ok && c3.ok, true)
    if (!c1.ok || !c2.ok || !c3.ok) return

    // Select conn2 (Second SQLite) as active.
    await worker.request('db.connections.active', { id: c2.connection.id })
    const cliBeforeDeleteUnselected = readCliCalls(logPath).length

    // Case A: Delete UNSELECTED connection (conn3) -> activeId MUST stay conn2, 0 CLI queries fired!
    const delUnselected = await worker.request('db.connections.delete', { id: c3.connection.id })
    assert.equal(delUnselected.connections.length, 2)
    assert.equal(delUnselected.activeId, c2.connection.id)
    assert.equal(readCliCalls(logPath).length - cliBeforeDeleteUnselected, 0)
    const lastPostA = worker.posts[worker.posts.length - 1]
    assert.equal(lastPostA.event, 'db.changed')
    assert.equal((lastPostA.payload as { reason?: string; activeId?: string | null }).reason, 'delete')
    assert.equal((lastPostA.payload as { activeId?: string | null }).activeId, c2.connection.id)

    // Case B: Delete ACTIVE connection (conn2) -> activeId MUST be cleared to null (NOT auto-switched to conn1!), 0 CLI queries fired!
    const cliBeforeDeleteActive = readCliCalls(logPath).length
    const delActive = await worker.request('db.connections.delete', { id: c2.connection.id })
    assert.equal(delActive.connections.length, 1)
    assert.equal(delActive.connections[0].id, c1.connection.id)
    assert.equal(delActive.activeId, null)
    assert.equal(readCliCalls(logPath).length - cliBeforeDeleteActive, 0)
    const lastPostB = worker.posts[worker.posts.length - 1]
    assert.equal(lastPostB.event, 'db.changed')
    assert.equal((lastPostB.payload as { reason?: string; activeId?: string | null }).reason, 'delete')
    assert.equal((lastPostB.payload as { activeId?: string | null }).activeId, null)

    // Hydrating after deleting active connection keeps activeId = null (still 0 CLI calls on first remaining DB!).
    const hydratedAfterDelete = await worker.request('db.session.hydrate', { surface: 'navigator' })
    assert.equal(hydratedAfterDelete.activeId, null)
    assert.equal(readCliCalls(logPath).length - cliBeforeDeleteActive, 0)
  } finally {
    await worker.deactivate()
    restoreCli()
    db1.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Tasks 2, 4 & 5 UI contracts: sidebar + 新建连接 always visible, tree hierarchy & decluttered pills, delete never reloads', () => {
  const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
  const cssSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8')

  // Task 2: Navigator top toolbar AND empty state both provide `+ 新建连接` supporting all 4 engines.
  assert.match(appSrc, /class="primary-btn new-conn-btn" data-act="new-connection"[^>]*>＋ 新建连接<\/button>/)
  assert.match(appSrc, /class="tree-empty"[\s\S]*?data-act="new-connection">＋ 新建连接<\/button>/)
  assert.match(appSrc, /\['sqlite', 'postgres', 'mysql', 'ccloud'\]/)
  // Narrow viewport media query MUST NOT hide `[data-act="new-connection"]`.
  assert.equal(/\[data-act="new-connection"\]\s*\{\s*display:\s*none/.test(cssSrc), false)

  // Task 4: Nested tree hierarchy wrappers with vertical guide lines + hover-revealed row actions + pill decluttering.
  assert.match(appSrc, /class="tree-children group-children"/)
  assert.match(appSrc, /class="tree-children conn-children"/)
  assert.match(appSrc, /class="tree-children schema-children"/)
  assert.match(appSrc, /function connectionIndicators\(/)
  assert.match(cssSrc, /\.tree-children\s*\{[\s\S]*?border-left:\s*1px solid/)
  assert.match(cssSrc, /\.row-actions \.row-btn:not\(\.always-visible\)\s*\{[\s\S]*?opacity:\s*0/)
  assert.match(cssSrc, /\.tree-row:hover \.row-actions \.row-btn/)

  // Task 5: deleteConnection and db.changed(reason === 'delete') never trigger loadConnections() or loadSchemaForConnection().
  const deleteFnMatch = appSrc.match(/async function deleteConnection[\s\S]*?\n\}/)
  assert.ok(deleteFnMatch, 'deleteConnection function found')
  assert.equal(/loadConnections\(|loadSchemaForConnection\(/.test(deleteFnMatch![0]), false)
  assert.match(appSrc, /if \(reason === 'delete'\)[\s\S]{0,120}return/)
})
