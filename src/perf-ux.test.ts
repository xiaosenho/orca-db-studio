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
  } else if (/^SHOW\\s+FULL\\s+COLUMNS\\s+FROM\\s+/i.test(sql)) {
    result = table(
      ['Field', 'Type', 'Collation', 'Null', 'Key', 'Default', 'Extra', 'Privileges', 'Comment'],
      [
        ['id', 'bigint', 'NULL', 'NO', 'PRI', 'NULL', 'auto_increment', 'select', '订单主键ID'],
        ['title', 'varchar(128)', 'utf8mb4_general_ci', 'YES', 'MUL', 'untitled', '', 'select', '订单标题说明，支持多行展示'],
        ['c_sn_code', 'varchar(64)', 'utf8mb4_general_ci', 'NO', 'UNI', '', '', 'select', '设备序列号']
      ]
    );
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
      ['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Sub_part', 'Index_type', 'Index_comment'],
      [
        ['t_orders', '0', 'PRIMARY', '1', 'id', 'NULL', 'BTREE', ''],
        ['t_orders', '1', 'idx_title_sn', '2', 'c_sn_code', '16', 'BTREE', '组合检索索引'],
        ['t_orders', '1', 'idx_title_sn', '1', 'title', 'NULL', 'BTREE', '组合检索索引'],
        ['t_orders', '0', 'uk_sn_code', '1', 'c_sn_code', 'NULL', 'BTREE', '序列号唯一']
      ]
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

    // 2. Cold db.table (no sort/filters) runs SHOW FULL COLUMNS + SELECT * (2 calls, NO SHOW FULL TABLES); repeat db.table runs ONLY SELECT * (1 call)!
    const beforeTable = readCliCalls(logPath).length
    const t1 = await worker.request('db.table', { connectionId: connId, schema: 'demo_db', table: 't_orders', limit: 50, offset: 0 })
    assert.equal(t1.ok, true)
    const tableSqls = readCliCalls(logPath).slice(beforeTable).map((c) => c.sql)
    assert.equal(tableSqls.length, 2)
    assert.equal(tableSqls.some((s) => /^SHOW\s+FULL\s+TABLES/i.test(s)), false)
    assert.equal(tableSqls.some((s) => /^SHOW\s+FULL\s+COLUMNS/i.test(s)), true)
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

test('Per-DB workbench isolation: DB A vs DB B open separate git-ignored .dbstudio tabs, disambiguate collisions, and keep state/intents strictly isolated', async () => {
  const main = await loadBundle()
  const dbA = createTempSqlite()
  const dbB = createTempSqlite()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-perdb-'))
  const opened: Array<{ workspaceId: string; path: string }> = []
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-perdb', branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-perdb', kind: 'folder', name: 'demo', path: dir, branch: null, hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] },
      'editor.open': (params: unknown) => {
        opened.push(params as { workspaceId: string; path: string })
        return { opened: true }
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // Create two SQLite connections with IDENTICAL display names + a third distinct one, plus check filename disambiguation.
    const cA = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(dbA.path), name: 'orders_db', group: 'Test Group' }
    })
    const cB = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(dbB.path), name: 'orders_db', group: 'Staging Group' }
    })
    assert.equal(cA.ok && cB.ok, true)
    if (!cA.ok || !cB.ok) return

    const openA = await worker.request('db.openWorkbench', {
      workspaceId: 'ws-perdb',
      intent: { kind: 'table', connectionId: cA.connection.id, schema: 'main', table: 'users' }
    })
    const openB = await worker.request('db.openWorkbench', {
      workspaceId: 'ws-perdb',
      intent: { kind: 'query', connectionId: cB.connection.id, schema: 'main', sql: 'SELECT 42;' }
    })
    assert.equal(openA.ok && openB.ok, true)
    if (!openA.ok || !openB.ok) return

    // Distinct workbenchKeys & distinct human-readable disambiguated .dbstudio files!
    assert.notEqual(openA.workbenchKey, openB.workbenchKey)
    assert.notEqual(openA.relativePath, openB.relativePath)
    assert.match(openA.relativePath, /orders_db \(Test Group\)\.dbstudio$/)
    assert.match(openB.relativePath, /orders_db \(Staging Group\)\.dbstudio$/)

    // `.orca/db-studio/.gitignore` MUST exist with `*` so user git repos are never polluted!
    const gitignore = readFileSync(path.join(dir, '.orca', 'db-studio', '.gitignore'), 'utf8')
    assert.equal(gitignore.trim(), '*')

    // Written v2 `.dbstudio` descriptors contain canonical workbenchKey & connectionId!
    const docA = JSON.parse(readFileSync(openA.path, 'utf8')) as { version: number; workbenchKey: string; connectionId: string }
    const docB = JSON.parse(readFileSync(openB.path, 'utf8')) as { version: number; workbenchKey: string; connectionId: string }
    assert.equal(docA.version, 2)
    assert.equal(docA.workbenchKey, openA.workbenchKey)
    assert.equal(docA.connectionId, cA.connection.id)
    assert.equal(docB.version, 2)
    assert.equal(docB.workbenchKey, openB.workbenchKey)
    assert.equal(docB.connectionId, cB.connection.id)

    // Re-opening DB A reuses the EXACT same .dbstudio file!
    const reopenA = await worker.request('db.openWorkbench', {
      workspaceId: 'ws-perdb',
      intent: { kind: 'database', connectionId: cA.connection.id, schema: 'main' }
    })
    assert.equal(reopenA.ok, true)
    if (reopenA.ok) {
      assert.equal(reopenA.workbenchKey, openA.workbenchKey)
      assert.equal(reopenA.relativePath, openA.relativePath)
    }

    // Open intents are strictly isolated by workbenchKey!
    const intentB = await worker.request('db.takeOpenIntent', { workbenchKey: openB.workbenchKey })
    assert.ok(intentB)
    assert.equal(intentB?.kind, 'query')
    assert.equal(intentB?.workbenchKey, openB.workbenchKey)
    const intentA = await worker.request('db.takeOpenIntent', { workbenchKey: openA.workbenchKey })
    assert.ok(intentA)
    assert.equal(intentA?.kind, 'database')
    assert.equal(intentA?.workbenchKey, openA.workbenchKey)

    // Save isolated UI states for DB A and DB B — switching back and forth has zero cross-contamination!
    await worker.request('db.session.save', {
      workspaceId: 'ws-perdb',
      workbenchKey: openA.workbenchKey,
      surface: 'workbench',
      patch: {
        activeId: cA.connection.id,
        activeTabId: 't-a',
        tabs: [{ id: 't-a', kind: 'query', title: 'DB A SQL', connectionId: cA.connection.id, sql: 'SELECT * FROM users;' }]
      }
    })
    await worker.request('db.session.save', {
      workspaceId: 'ws-perdb',
      workbenchKey: openB.workbenchKey,
      surface: 'workbench',
      patch: {
        activeId: cB.connection.id,
        activeTabId: 't-b',
        tabs: [{ id: 't-b', kind: 'query', title: 'DB B SQL', connectionId: cB.connection.id, sql: 'SELECT 42;' }]
      }
    })

    const hydA = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-perdb', workbenchKey: openA.workbenchKey, connectionId: cA.connection.id, surface: 'workbench'
    })
    const hydB = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-perdb', workbenchKey: openB.workbenchKey, connectionId: cB.connection.id, surface: 'workbench'
    })
    assert.equal(hydA.activeId, cA.connection.id)
    assert.equal(hydA.ui?.tabs?.[0].sql, 'SELECT * FROM users;')
    assert.equal(hydB.activeId, cB.connection.id)
    assert.equal(hydB.ui?.tabs?.[0].sql, 'SELECT 42;')

    // Deleting DB B cleans up DB B without affecting DB A or auto-reloading DB A!
    await worker.request('db.connections.delete', { id: cB.connection.id })
    const hydAAfterDel = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-perdb', workbenchKey: openA.workbenchKey, connectionId: cA.connection.id, surface: 'workbench'
    })
    const hydBAfterDel = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-perdb', workbenchKey: openB.workbenchKey, connectionId: cB.connection.id, surface: 'workbench'
    })
    assert.equal(hydAAfterDel.activeId, cA.connection.id)
    assert.equal(hydAAfterDel.ui?.tabs?.[0].sql, 'SELECT * FROM users;')
    assert.equal(hydBAfterDel.activeId, null)
    assert.equal(hydBAfterDel.ui, null)

    // Pure helper checks: multi-schema Postgres & unsafe name sanitization.
    const workbenchFileNameFor = main.workbenchFileNameFor as typeof import('./worker').workbenchFileNameFor
    const pgConn = { id: 'pg-1', engine: 'postgres' as const, name: 'Core PG', readOnly: false }
    const pgPub = workbenchFileNameFor(pgConn, 'public', [pgConn], {})
    const pgBill = workbenchFileNameFor(pgConn, 'billing', [pgConn], { [pgPub.workbenchKey]: pgPub.fileName })
    assert.notEqual(pgPub.workbenchKey, pgBill.workbenchKey)
    assert.equal(pgPub.fileName, 'Core PG (public).dbstudio')
    assert.equal(pgBill.fileName, 'billing.dbstudio')

    const unsafeConn = { id: 'u-1', engine: 'sqlite' as const, name: '../prod:db?*\\bad', readOnly: true }
    const unsafeFile = workbenchFileNameFor(unsafeConn, 'main', [unsafeConn], {})
    assert.equal(unsafeFile.fileName.includes('..'), false)
    assert.equal(unsafeFile.fileName.includes('/'), false)
    assert.equal(unsafeFile.fileName.includes('\\'), false)
    assert.match(unsafeFile.fileName, /\.dbstudio$/)
  } finally {
    await worker.deactivate()
    dbA.cleanup()
    dbB.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Page-switch round-trip with abrupt teardown (NO pagehide, NO db.session.save) AND stale null-result race restores exact rows with 0 CLI queries', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-abrupt-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath, { truncateDdl: false })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-abrupt', branch: 'fat', displayName: 'demo', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-abrupt', kind: 'folder', name: 'demo', path: dir, branch: null, hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] },
      'editor.open': { opened: true }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'demo_db', 3142),
      workspaceId: 'ws-abrupt'
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id
    const wbKey = `db:${connId}`

    // Simulate opening table `t_orders` and running a SQL query & DDL dialog — then abrupt iframe unmount
    // WITHOUT firing pagehide or calling db.session.save after db.table/db.query completes!
    const tRes = await worker.request('db.table', {
      connectionId: connId,
      schema: 'demo_db',
      table: 't_orders',
      limit: 100,
      offset: 0,
      workbenchKey: wbKey,
      tabId: 'tab-orders'
    })
    assert.equal(tRes.ok, true)

    // Simulate a STALE in-flight db.session.save arriving from BEFORE loadTable finished (with result: null)!
    await worker.request('db.session.save', {
      workspaceId: 'ws-abrupt',
      workbenchKey: wbKey,
      surface: 'workbench',
      patch: {
        activeId: connId,
        activeTabId: 'tab-orders',
        tabs: [
          {
            id: 'tab-orders',
            kind: 'table',
            title: 't_orders',
            connectionId: connId,
            schema: 'demo_db',
            table: 't_orders',
            offset: 0,
            pageSize: 100,
            result: null,
            error: null,
            sort: [],
            filters: {}
          },
          {
            id: 'tab-sql',
            kind: 'query',
            title: 'Draft Query',
            connectionId: connId,
            sql: 'SELECT * FROM t_orders',
            schema: 'demo_db',
            result: null,
            error: null,
            sort: [],
            filters: {}
          }
        ]
      }
    })
    const qRes = await worker.request('db.query', {
      connectionId: connId,
      sql: 'SELECT * FROM t_orders',
      schema: 'demo_db',
      workbenchKey: wbKey,
      tabId: 'tab-sql'
    })
    assert.equal(qRes.ok, true)
    const ddlRes = await worker.request('db.ddl', {
      connectionId: connId,
      schema: 'demo_db',
      table: 't_orders',
      workbenchKey: wbKey
    })
    assert.equal(ddlRes.ok, true)

    // Now simulate remount after switching away & returning: MUST restore exact rows/columns/SQL/DDL with 0 CLI queries!
    const callsBeforeRemount = readCliCalls(logPath).length
    const hydrated = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-abrupt',
      workbenchKey: wbKey,
      connectionId: connId,
      surface: 'workbench'
    })
    assert.equal(readCliCalls(logPath).length - callsBeforeRemount, 0)
    assert.equal(hydrated.hydrated, true)
    const ordersTab = hydrated.ui?.tabs?.find((t) => t.id === 'tab-orders')
    const sqlTab = hydrated.ui?.tabs?.find((t) => t.id === 'tab-sql')
    assert.ok(ordersTab?.result, 'table tab result MUST survive abrupt unmount & stale null save')
    assert.equal(ordersTab?.result?.rowCount, 2)
    assert.deepEqual(ordersTab?.result?.columns, ['id', 'title'])
    assert.ok(sqlTab?.result, 'query tab result MUST survive abrupt unmount')
    assert.equal(sqlTab?.result?.rowCount, 2)
    assert.equal(hydrated.ui?.ddlDialog?.table, 't_orders')
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Cold/reaped worker fallback: persisted per-DB workbench metadata restores tabs/pagination/filters/DDL so remount auto-reloads without manual Refresh', async () => {
  const main = await loadBundle()
  const db = createTempSqlite()
  const host = mockHost({ results: {} })

  // Phase 1: Warm worker saves connection and persists per-DB workbench state with table offset/filters/sort + SQL draft + DDL dialog.
  const worker1 = await mountWorker(main, { host })
  let connId = ''
  let wbKey = ''
  try {
    const saved = await worker1.request('db.connections.save', {
      connection: { ...fixtureConnection(db.path), name: 'Cold Test DB' }
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    connId = saved.connection.id
    wbKey = `db:${connId}`

    await worker1.request('db.workbench.save', {
      workspaceId: 'ws-cold',
      workbenchKey: wbKey,
      file: {
        version: 2,
        workbenchKey: wbKey,
        connectionId: connId,
        schema: 'main',
        label: 'Cold Test DB',
        activeTabId: 'tab-users',
        rowLimit: 200,
        ddlDialog: { schema: 'main', table: 'users', connectionId: connId },
        tabs: [
          {
            id: 'tab-users',
            kind: 'table',
            title: 'users',
            connectionId: connId,
            schema: 'main',
            table: 'users',
            offset: 1,
            pageSize: 2,
            sort: [{ column: 'id', dir: 'asc' }],
            filters: { active: '=1' }
          },
          {
            id: 'tab-q',
            kind: 'query',
            title: 'Saved SQL',
            connectionId: connId,
            sql: 'SELECT name FROM users;',
            schema: 'main',
            sort: [],
            filters: {}
          }
        ]
      }
    })
  } finally {
    // Simulate Orca reaping/restarting the worker completely!
    await worker1.deactivate()
  }

  // Phase 2: Fresh cold worker mounts against the SAME persisted storage.
  const worker2 = await mountWorker(main, { host })
  try {
    const hydrated = await worker2.request('db.session.hydrate', {
      workspaceId: 'ws-cold',
      workbenchKey: wbKey,
      connectionId: connId,
      surface: 'workbench'
    })
    assert.equal(hydrated.ui, null, 'worker memory is cold')
    assert.equal(hydrated.activeId, connId)
    const persisted = hydrated.workbenchFile as import('./protocol').WorkbenchFileDocument | null
    assert.ok(persisted && persisted.tabs.length === 2)
    assert.equal(persisted?.activeTabId, 'tab-users')
    assert.equal(persisted?.tabs[0].offset, 1)
    assert.equal(persisted?.tabs[0].pageSize, 2)
    assert.deepEqual(persisted?.tabs[0].filters, { active: '=1' })
    assert.equal(persisted?.ddlDialog?.table, 'users')

    // Auto-reload of the persisted table tab succeeds immediately on the cold worker!
    const reloaded = await worker2.request('db.table', {
      connectionId: connId,
      schema: 'main',
      table: 'users',
      limit: 2,
      offset: 1,
      sort: [{ column: 'id', dir: 'asc' }],
      filters: [{ column: 'active', op: 'eq', value: '1' }],
      workbenchKey: wbKey,
      tabId: 'tab-users'
    })
    assert.equal(reloaded.ok, true)
    if (reloaded.ok) {
      assert.equal(reloaded.result.rowCount, 1)
      assert.equal(reloaded.result.rows[0][1], 'Grace')
    }
  } finally {
    await worker2.deactivate()
    db.cleanup()
  }
})

test('Task 3: SHOW FULL COLUMNS parses comments/defaults/collation in 1 CLI call, SHOW INDEX sorts Seq_in_index + Sub_part + Index_comment, and UI layout/popovers are complete & non-clipping', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-meta-'))
  const logPath = path.join(dir, 'cli.log')
  const restoreCli = installInstrumentedCCloudCli(logPath, { truncateDdl: false })
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'demo_db', 3142)
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    const beforeMeta = readCliCalls(logPath).length
    const meta = await worker.request('db.tableMeta', { connectionId: connId, schema: 'demo_db', table: 't_orders' })
    assert.equal(meta.ok, true)
    if (!meta.ok) return

    // Exactly 2 CLI calls (SHOW INDEX + SHOW FULL COLUMNS in parallel — 0 extra calls!).
    const sqls = readCliCalls(logPath).slice(beforeMeta).map((c) => c.sql)
    assert.equal(sqls.length, 2)
    assert.equal(sqls.some((s) => /^SHOW\s+FULL\s+COLUMNS/i.test(s)), true)
    assert.equal(sqls.some((s) => /^SHOW\s+INDEX/i.test(s)), true)

    // Complete column metadata: comment, defaultValue, collation, key, autoIncrement!
    const cols = meta.details.columns ?? []
    assert.equal(cols.length, 3)
    const idCol = cols.find((c) => c.name === 'id')!
    assert.equal(idCol.key, 'PK')
    assert.equal(idCol.autoIncrement, true)
    assert.equal(idCol.comment, '订单主键ID')
    assert.equal(idCol.defaultValue, null)

    const titleCol = cols.find((c) => c.name === 'title')!
    assert.equal(titleCol.comment, '订单标题说明，支持多行展示')
    assert.equal(titleCol.defaultValue, 'untitled')
    assert.equal(titleCol.collation, 'utf8mb4_general_ci')

    const snCol = cols.find((c) => c.name === 'c_sn_code')!
    assert.equal(snCol.key, 'UNI')
    assert.equal(snCol.defaultValue, '')
    assert.equal(snCol.comment, '设备序列号')

    // Complete index metadata: Seq_in_index ordering (title BEFORE c_sn_code despite reversed input!), Sub_part, Index_type, Index_comment!
    const composite = meta.details.indexes.find((idx) => idx.name === 'idx_title_sn')!
    assert.deepEqual(composite.columns, ['title', 'c_sn_code'])
    assert.deepEqual(composite.columnParts, { c_sn_code: 16 })
    assert.equal(composite.type, 'BTREE')
    assert.equal(composite.comment, '组合检索索引')
    assert.equal(composite.unique, false)

    const uniqueIdx = meta.details.indexes.find((idx) => idx.name === 'uk_sn_code')!
    assert.equal(uniqueIdx.unique, true)
    assert.equal(uniqueIdx.comment, '序列号唯一')

    // UI & CSS contracts: no horizontal overflow/clipping, compact inline index layout, complete field+index popovers, non-obscuring positioning, and boot auto-hydration!
    const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
    const cssSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8')
    const mysqlSrc = readFileSync(path.join(process.cwd(), 'src', 'drivers', 'mysql.ts'), 'utf8')
    assert.match(mysqlSrc, /COLLATION_NAME/)
    assert.match(mysqlSrc, /SUB_PART,\s*INDEX_TYPE,\s*INDEX_COMMENT/)
    assert.match(cssSrc, /\.tree\s*\{[^}]*overflow-x:\s*hidden/)
    assert.match(cssSrc, /\.tree-row\s*\{[^}]*min-width:\s*0/)
    assert.match(cssSrc, /\.meta-main\s*\{[^}]*min-width:\s*0/)
    assert.match(cssSrc, /\.tree-tooltip \.tt-val\s*\{[^}]*white-space:\s*pre-wrap/)
    assert.match(appSrc, /function positionTreeTooltip\(/)
    assert.match(appSrc, /rect\.bottom \+ 4/)
    assert.match(appSrc, /key:\s*'索引名'/)
    assert.match(appSrc, /key:\s*'包含字段'/)
    assert.match(appSrc, /key:\s*'排序规则'/)
    assert.match(appSrc, /key:\s*'备注'/)
    assert.match(appSrc, /ensureOpenTabsHydrated\(\)/)
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Real CCloud SHOW FULL COLUMNS Chinese comments: db.table -> db.schema -> db.tableMeta cache reuse, non-poisoning DESCRIBE fallback & env color scheme contracts', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-real-comments-'))
  const logPath = path.join(dir, 'cli.log')
  const failFlagPath = path.join(dir, 'fail-full-cols.flag')

  // Install mock ccloud-cli emitting verbatim real CCloud SHOW FULL COLUMNS output (from resource_library.t_cb_res_info)
  // plus pipe/multiline comment edge cases, and controllable transient SHOW FULL COLUMNS failure to test non-poisoning!
  const binDir = path.join(dir, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const cliPath = path.join(binDir, 'ccloud-cli')
  const realShowFullCols = [
    '+------------------+--------------+-----------------+------+-----+-------------------+-----------------------------------------------+------------+-----------------------------------------+',
    '| Field            | Type         | Collation       | Null | Key | Default           | Extra                                         | Privileges | Comment                                 |',
    '+------------------+--------------+-----------------+------+-----+-------------------+-----------------------------------------------+------------+-----------------------------------------+',
    '| id               | int unsigned | NULL            | NO   | PRI | NULL              | auto_increment                                | select     | 主键id                                  |',
    '| c_price          | int          | NULL            | NO   |     | -1                |                                               | select     | 价格。单位：分。-1表示未定价，0表示免费 |',
    '| c_online_state   | tinyint      | NULL            | NO   |     | 0                 |                                               | select     | 上架状态：0|待上架 1|已上架 2|已下架    |',
    '|                  |              |                 |      |     |                   |                                               |            | 第二行备注说明                          |',
    '| c_update_time    | datetime     | NULL            | YES  |     | CURRENT_TIMESTAMP | DEFAULT_GENERATED on update CURRENT_TIMESTAMP | select     | 更新时间                                |',
    '+------------------+--------------+-----------------+------+-----+-------------------+-----------------------------------------------+------------+-----------------------------------------+'
  ].join('\n')

  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const sql = args[args.indexOf('--raw-command') + 1] || '';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ sql }) + '\\n');
let result = '+----+\\n| 1  |\\n+----+\\n| 1  |\\n+----+';
if (/^SHOW\\s+FULL\\s+TABLES/i.test(sql)) {
  result = '+----------------------------+------------+\\n| Tables_in_resource_library | Table_type |\\n+----------------------------+------------+\\n| t_cb_res_info              | BASE TABLE |\\n| t_cb_special               | BASE TABLE |\\n+----------------------------+------------+';
} else if (/^SHOW\\s+FULL\\s+COLUMNS\\s+FROM/i.test(sql)) {
  if (fs.existsSync(${JSON.stringify(failFlagPath)})) {
    process.stdout.write(JSON.stringify({ resource: 'resource', action: 'query', data: { querySuccess: false, message: 'transient full columns error' } }));
    process.exit(0);
  }
  result = ${JSON.stringify(realShowFullCols)};
} else if (/^DESCRIBE\\s+/i.test(sql)) {
  result = '+----------------+--------------+------+-----+-------------------+----------------+\\n| Field          | Type         | Null | Key | Default           | Extra          |\\n+----------------+--------------+------+-----+-------------------+----------------+\\n| id             | int unsigned | NO   | PRI | NULL              | auto_increment |\\n| c_price        | int          | NO   |     | -1                |                |\\n| c_online_state | tinyint      | NO   |     | 0                 |                |\\n| c_update_time  | datetime     | YES  |     | CURRENT_TIMESTAMP |                |\\n+----------------+--------------+------+-----+-------------------+----------------+';
} else if (/^SHOW\\s+INDEX\\s+FROM/i.test(sql)) {
  result = '+---------------+------------+----------+--------------+-------------+----------+------------+---------------+\\n| Table         | Non_unique | Key_name | Seq_in_index | Column_name | Sub_part | Index_type | Index_comment |\\n+---------------+------------+----------+--------------+-------------+----------+------------+---------------+\\n| t_cb_res_info | 0          | PRIMARY  | 1            | id          | NULL     | BTREE      |               |\\n+---------------+------------+----------+--------------+-------------+----------+------------+---------------+';
} else if (/^SELECT\\s+\\*\\s+FROM/i.test(sql)) {
  result = '+----+---------+----------------+---------------------+\\n| id | c_price | c_online_state | c_update_time       |\\n+----+---------+----------------+---------------------+\\n| 1  | 0       | 1              | 2026-12-25 10:00:00 |\\n+----+---------+----------------+---------------------+';
}
process.stdout.write(JSON.stringify({ resource: 'resource', action: 'query', data: { querySuccess: true, message: 'success', result } }));
`
  writeFileSync(cliPath, script, 'utf8')
  chmodSync(cliPath, 0o755)
  const prevHome = process.env.HOME
  process.env.HOME = dir
  const host = mockHost({ results: {} })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudInput(dir, 'resource_library', 3142)
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    // Case A: Cold db.table runs BEFORE db.schema & db.tableMeta!
    const tRes = await worker.request('db.table', {
      connectionId: connId,
      schema: 'resource_library',
      table: 't_cb_res_info',
      limit: 50,
      offset: 0
    })
    assert.equal(tRes.ok, true)
    if (!tRes.ok) return
    const tCols = tRes.result.columnInfos ?? []
    assert.equal(tCols.length, 4)
    assert.equal(tCols.find((c) => c.name === 'id')?.comment, '主键id')
    assert.equal(tCols.find((c) => c.name === 'c_price')?.comment, '价格。单位：分。-1表示未定价，0表示免费')
    // Pipe `|` inside comment AND multiline continuation row MUST survive intact!
    assert.equal(
      tCols.find((c) => c.name === 'c_online_state')?.comment,
      '上架状态：0|待上架 1|已上架 2|已下架\n第二行备注说明'
    )

    // db.schema after cold db.table MUST still return ALL 2 tables (not poisoned by 1-table column cache) AND preserve comments!
    const schemaRes = await worker.request('db.schema', { connectionId: connId })
    assert.equal(schemaRes.ok, true)
    if (!schemaRes.ok) return
    assert.equal(schemaRes.tables.length, 2)
    const schemaTable = schemaRes.tables.find((t) => t.name === 't_cb_res_info')!
    assert.equal(schemaTable.columns.find((c) => c.name === 'c_price')?.comment, '价格。单位：分。-1表示未定价，0表示免费')

    // db.tableMeta MUST reuse cached commented columns from db.table with ONLY 1 CLI call (SHOW INDEX, 0 extra SHOW FULL COLUMNS)!
    const beforeMeta = readCliCalls(logPath).length
    const metaRes = await worker.request('db.tableMeta', {
      connectionId: connId,
      schema: 'resource_library',
      table: 't_cb_res_info'
    })
    assert.equal(metaRes.ok, true)
    if (!metaRes.ok) return
    const metaSqls = readCliCalls(logPath).slice(beforeMeta).map((c) => c.sql)
    assert.equal(metaSqls.length, 1)
    assert.match(metaSqls[0], /^SHOW\s+INDEX/i)
    assert.equal(metaRes.details.columns?.find((c) => c.name === 'c_price')?.comment, '价格。单位：分。-1表示未定价，0表示免费')

    // db.session.hydrate MUST preserve Chinese comments in both schemasByConn and tableDetails!
    const hydrated = await worker.request('db.session.hydrate', { surface: 'navigator' })
    const hydCols = hydrated.tableDetails[`${connId}:resource_library:t_cb_res_info`]?.columns ?? []
    assert.equal(hydCols.find((c) => c.name === 'c_price')?.comment, '价格。单位：分。-1表示未定价，0表示免费')

    // Case B: Transient SHOW FULL COLUMNS failure during db.table (falls back to DESCRIBE without comments)
    // MUST NOT poison cache for db.tableMeta!
    writeFileSync(failFlagPath, '1', 'utf8')
    const degradedTable = await worker.request('db.table', {
      connectionId: connId,
      schema: 'resource_library',
      table: 't_cb_special',
      limit: 50,
      offset: 0
    })
    assert.equal(degradedTable.ok, true)
    if (degradedTable.ok) {
      assert.equal(degradedTable.result.columnInfos?.some((c) => Boolean(c.comment)), false)
    }
    // Now SHOW FULL COLUMNS recovers: db.tableMeta MUST re-run SHOW FULL COLUMNS and populate Chinese comments!
    rmSync(failFlagPath, { force: true })
    const recoveredMeta = await worker.request('db.tableMeta', {
      connectionId: connId,
      schema: 'resource_library',
      table: 't_cb_special'
    })
    assert.equal(recoveredMeta.ok, true)
    if (recoveredMeta.ok) {
      assert.equal(recoveredMeta.details.columns?.find((c) => c.name === 'c_price')?.comment, '价格。单位：分。-1表示未定价，0表示免费')
    }

    // Verify Task 2 CSS & UI env color scheme contracts: dev=green (#16a34a), test/fat/fatone/uat=red (#dc2626), pro/prod=blue (#2563eb).
    const cssSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8')
    const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
    assert.match(cssSrc, /\.env-dot\.env-dev\s*\{\s*background:\s*#16a34a/)
    assert.match(cssSrc, /\.env-dot\.env-test,[\s\S]*?\.env-dot\.env-fat,[\s\S]*?\.env-dot\.env-fatone,[\s\S]*?\.env-dot\.env-uat\s*\{\s*background:\s*#dc2626/)
    assert.match(cssSrc, /\.env-dot\.env-pro,[\s\S]*?\.env-dot\.env-prod,[\s\S]*?\.env-dot\.prod\s*\{\s*background:\s*#2563eb/)
    assert.match(cssSrc, /\.ccloud-pill\.env-dev,[\s\S]*?color:\s*#16a34a/)
    assert.match(cssSrc, /\.ccloud-pill\.env-test,[\s\S]*?\.ccloud-pill\.env-fat,[\s\S]*?\.ccloud-pill\.env-fatone,[\s\S]*?\.ccloud-pill\.env-uat,[\s\S]*?color:\s*#dc2626/)
    assert.match(cssSrc, /\.ccloud-pill\.env-pro,[\s\S]*?\.ccloud-pill\.env-prod,[\s\S]*?color:\s*#2563eb/)
    assert.match(cssSrc, /\.group-row\.env-group\.env-dev \.group-name\s*\{\s*color:\s*#16a34a/)
    assert.match(cssSrc, /\.group-row\.env-group\.env-test \.group-name,[\s\S]*?color:\s*#dc2626/)
    assert.match(cssSrc, /\.group-row\.env-group\.env-pro \.group-name,[\s\S]*?color:\s*#2563eb/)
    assert.match(appSrc, /ccloudEnvColorToken\(/)
    assert.match(appSrc, /ccloudGroupEnvTone\(/)
  } finally {
    await worker.deactivate()
    process.env.HOME = prevHome
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Sidebar workbench open button (.wb-open-btn) expands cleanly without flex-basis clipping and includes aria-label', () => {
  const cssFiles = [
    path.join(process.cwd(), 'src', 'web', 'styles.css'),
    path.join(process.cwd(), 'dist', 'web', 'app.css')
  ]
  for (const cssFile of cssFiles) {
    const css = readFileSync(cssFile, 'utf8')
    assert.match(
      css,
      /\.row-actions\s+\.row-btn:not\(\.always-visible\)\s*\{[^}]*width:\s*0;[^}]*flex-basis:\s*0;/,
      `${path.basename(cssFile)} hidden row-btn rule must collapse flex-basis to 0`
    )
    assert.match(
      css,
      /\.tree-row:hover\s+\.row-actions\s+\.row-btn,\s*\.tree-row:focus-within\s+\.row-actions\s+\.row-btn\s*\{[^}]*width:\s*18px;[^}]*flex-basis:\s*18px;/,
      `${path.basename(cssFile)} hovered/focused icon row-btn rule must restore flex-basis to 18px`
    )
    assert.match(
      css,
      /\.tree-row:hover\s+\.row-actions\s+\.row-btn\.wb-open-btn,\s*\.tree-row:focus-within\s+\.row-actions\s+\.row-btn\.wb-open-btn\s*\{[^}]*width:\s*auto;[^}]*flex:\s*0\s+0\s+auto;[^}]*white-space:\s*nowrap;/,
      `${path.basename(cssFile)} expanded .wb-open-btn rule must set width: auto, flex: 0 0 auto, and white-space: nowrap`
    )
    assert.match(
      css,
      /\.table-row\s+\.ddl-btn\s*\{[^}]*width:\s*auto;[^}]*flex:\s*0\s+0\s+auto;[^}]*white-space:\s*nowrap;/,
      `${path.basename(cssFile)} .ddl-btn rule must keep width: auto, flex: 0 0 auto, and white-space: nowrap`
    )
  }

  const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
  const wbBtnMatches = appSrc.match(
    /<button class="row-btn wb-open-btn"[^>]*title="打开该数据库的独立工作台页面"[^>]*aria-label="打开该数据库的独立工作台页面">工作台<\/button>/g
  ) ?? []
  assert.equal(wbBtnMatches.length, 2, 'both database and single-db connection rows must render .wb-open-btn with aria-label')
})
