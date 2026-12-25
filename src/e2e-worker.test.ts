// Full end-to-end worker integration test: connection CRUD + pin -> real SQLite lifecycle ->
// local CCloud .ccloud.yml recognition & resolve -> multi-workspace switching & state isolation.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadBundle } from './bundle'
import { clearCCloudConfigCache } from './ccloud'
import { createTempSqlite, fixtureConnection } from './test-helpers'

test('full worker lifecycle: connections CRUD/pin, SQLite query/filter/edit/rollback/DDL, CCloud L1+L2/resolve and workspace isolation', async () => {
  const main = await loadBundle()
  const dbA = createTempSqlite()
  const dbB = createTempSqlite()
  const wsDirA = mkdtempSync(path.join(tmpdir(), 'db-studio-e2e-wsa-'))
  const wsDirB = mkdtempSync(path.join(tmpdir(), 'db-studio-e2e-wsb-'))

  // Seed wsDirA with a realistic mixed-cluster `.ccloud.yml` + Spring config clue.
  mkdirSync(path.join(wsDirA, 'src', 'main', 'resources'), { recursive: true })
  writeFileSync(path.join(wsDirA, 'src', 'main', 'resources', 'application-fat.yml'), [
    'spring:',
    '  datasource:',
    '    url: jdbc:mysql://sr-test-mysql-2.sr.cvte.cn:3306/e2e_orders_fat?useSSL=false'
  ].join('\n'), 'utf8')
  writeFileSync(path.join(wsDirA, '.ccloud.yml'), [
    'version: 1',
    'apps:',
    '  - clusterId: 50',
    '    envType: dev',
    '    appName: e2e-orders-server',
    '    projectName: e2e-orders',
    '    teamId: team-orders',
    '  - clusterId: 50',
    '    envType: fat',
    '    appName: e2e-orders-server',
    '    projectName: e2e-orders',
    '    teamId: team-orders',
    '  - clusterId: 101',
    '    envType: uat',
    '    appName: e2e-orders-server',
    '    projectName: e2e-orders',
    '    teamId: team-orders',
    '  - clusterId: 101',
    '    envType: pro',
    '    appName: e2e-orders-server',
    '    projectName: e2e-orders',
    '    teamId: team-orders',
    'clusters:',
    '  - id: 50',
    '    name: 内网集群',
    '  - id: 101',
    '    name: 阿里云集群',
    'resources:',
    '  MySQL:',
    '    - clusterId: 50',
    '      resourceId: 1001',
    '      resourceType: MySQL',
    '      name: e2e_orders_dev',
    '      masterHost: mysql8-dev-1.internal',
    '      teamId: team-orders',
    '    - clusterId: 50',
    '      resourceId: 1002',
    '      resourceType: MySQL',
    '      name: e2e_orders_fat',
    '      masterHost: sr-test-mysql-2.sr.cvte.cn',
    '      teamId: team-orders',
    '    - clusterId: 101',
    '      resourceId: 1003',
    '      resourceType: MySQL',
    '      name: e2e_orders_uat',
    '      masterHost: uat.rds.aliyuncs.com',
    '      teamId: team-orders',
    '    - clusterId: 101',
    '      resourceId: 1004',
    '      resourceType: MySQL',
    '      name: e2e_orders_pro',
    '      masterHost: prod.rds.aliyuncs.com',
    '      teamId: team-orders',
    ''
  ].join('\n'), 'utf8')
  clearCCloudConfigCache(wsDirA)

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-a', branch: 'feat/fat-orders', displayName: 'feat-branch', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-a', kind: 'worktree', name: 'feat-branch', branch: 'feat/fat-orders', path: wsDirA, projectId: 'proj-orders', hostId: 'local' },
          { id: 'ws-b', kind: 'worktree', name: 'main', branch: 'main', path: wsDirB, projectId: 'proj-other', hostId: 'local' }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [
          { id: 'proj-orders', name: 'seewo-e2e-orders', kind: 'git', hostId: 'local', path: wsDirA },
          { id: 'proj-other', name: 'seewo-other-app', kind: 'git', hostId: 'local', path: wsDirB }
        ]
      }
    }
  })

  const worker = await mountWorker(main, { host, events: ['workspace.changed', 'workspace.created', 'workspace.removed'] })
  try {
    // 1. Connection CRUD + Pin + Workspace active binding.
    const savedA = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(dbA.path), name: 'SQLite A' },
      workspaceId: 'ws-a'
    })
    assert.equal(savedA.ok, true)
    if (!savedA.ok) return

    const savedB = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(dbB.path), name: 'SQLite B' },
      workspaceId: 'ws-b'
    })
    assert.equal(savedB.ok, true)
    if (!savedB.ok) return

    // Pin SQLite A without error.
    const pinnedA = await worker.request('db.connections.save', {
      id: savedA.connection.id,
      connection: { ...savedA.connection, pinned: true }
    })
    assert.equal(pinnedA.ok, true)

    // 2. Real SQLite table creation, query, filter, edit preview/commit, rollback on failure, DDL.
    const created = await worker.request('db.query', {
      connectionId: savedA.connection.id,
      sql: 'CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT NOT NULL, note TEXT)'
    })
    assert.equal(created.ok, true)

    const preview = await worker.request('db.edits', {
      connectionId: savedA.connection.id,
      schema: 'main',
      table: 'orders',
      mode: 'preview',
      edits: [
        { kind: 'insert', tempId: 'n1', values: { id: 1, item: 'Keyboard', note: '' } },
        { kind: 'insert', tempId: 'n2', values: { id: 2, item: 'Mouse', note: null } }
      ]
    })
    assert.equal(preview.ok, true)

    const commit = await worker.request('db.edits', {
      connectionId: savedA.connection.id,
      schema: 'main',
      table: 'orders',
      mode: 'commit',
      edits: [
        { kind: 'insert', tempId: 'n1', values: { id: 1, item: 'Keyboard', note: '' } },
        { kind: 'insert', tempId: 'n2', values: { id: 2, item: 'Mouse', note: null } }
      ]
    })
    assert.equal(commit.ok, true)
    if (commit.ok) assert.equal(commit.rowsAffected, 2)

    // Verify empty string '' vs NULL distinction preserved!
    const tablePage = await worker.request('db.table', {
      connectionId: savedA.connection.id,
      schema: 'main',
      table: 'orders',
      limit: 10,
      sort: [{ column: 'id', dir: 'asc' }]
    })
    assert.equal(tablePage.ok, true)
    if (tablePage.ok) {
      assert.deepEqual(tablePage.result.rows, [
        [1, 'Keyboard', ''],
        [2, 'Mouse', null]
      ])
    }

    // Filtered page.
    const filtered = await worker.request('db.table', {
      connectionId: savedA.connection.id,
      schema: 'main',
      table: 'orders',
      filters: [{ column: 'note', op: 'isNull' }],
      limit: 10
    })
    assert.equal(filtered.ok, true)
    if (filtered.ok) assert.deepEqual(filtered.result.rows, [[2, 'Mouse', null]])

    // Failed edit rolls back transaction atomically.
    const rolledBack = await worker.request('db.edits', {
      connectionId: savedA.connection.id,
      schema: 'main',
      table: 'orders',
      mode: 'commit',
      edits: [
        { kind: 'insert', tempId: 'n3', values: { id: 3, item: 'Monitor', note: 'ok' } },
        { kind: 'insert', tempId: 'n4', values: { id: 1, item: 'DupPK', note: 'boom' } }
      ]
    })
    assert.equal(rolledBack.ok, false)
    const countCheck = await worker.request('db.query', {
      connectionId: savedA.connection.id,
      sql: 'SELECT COUNT(*) FROM orders'
    })
    if (countCheck.ok) assert.deepEqual(countCheck.result.rows, [[2]])

    // DDL retrieval.
    const ddl = await worker.request('db.ddl', { connectionId: savedA.connection.id, schema: 'main', table: 'orders' })
    assert.equal(ddl.ok, true)
    if (ddl.ok) assert.match(ddl.ddl, /CREATE TABLE orders/)

    // 3. CCloud local `.ccloud.yml` list/config/L1+L2/resolve.
    const ccloudProjects = await worker.request('db.ccloud.projects', { workspaceId: 'ws-a' })
    assert.equal(ccloudProjects.projects.length, 1)
    assert.equal(ccloudProjects.projects[0].name, 'seewo-e2e-orders')

    const ccloudCfg = await worker.request('db.ccloud.config', { workspaceId: 'ws-a' })
    assert.deepEqual(ccloudCfg.envs, ['test', 'dev', 'uat', 'pro'])
    assert.equal(ccloudCfg.recommended?.[0].item.name, 'e2e_orders_fat')
    assert.equal(ccloudCfg.recommended?.[0].tier, 'L1')

    const resolved = await worker.request('db.ccloud.resolve', { workspaceId: 'ws-a' })
    assert.equal(resolved.env, 'test')
    assert.equal(resolved.primaryDatabase?.item.name, 'e2e_orders_fat')
    assert.equal(resolved.primaryDatabase?.item.production, false)

    // 4. Consecutive workspace switches & per-workspace state isolation.
    await worker.request('db.workbench.save', {
      workspaceId: 'ws-a',
      file: { version: 1, tabs: [{ id: 'tab-a', kind: 'query', title: 'A', connectionId: savedA.connection.id, sql: 'SELECT * FROM orders;' }], activeTabId: 'tab-a' }
    })
    await worker.request('db.workbench.save', {
      workspaceId: 'ws-b',
      file: { version: 1, tabs: [{ id: 'tab-b', kind: 'query', title: 'B', connectionId: savedB.connection.id, sql: 'SELECT * FROM users;' }], activeTabId: 'tab-b' }
    })

    const stateA = await worker.request('db.workspace.state', { workspaceId: 'ws-a' })
    const stateB = await worker.request('db.workspace.state', { workspaceId: 'ws-b' })
    assert.equal(stateA.workspaceActiveConnectionId, savedA.connection.id)
    assert.equal(stateB.workspaceActiveConnectionId, savedB.connection.id)

    // Delete connection B and verify ws-b binding cleaned up.
    await worker.request('db.connections.delete', { id: savedB.connection.id })
    const stateBAfter = await worker.request('db.workspace.state', { workspaceId: 'ws-b' })
    assert.equal(stateBAfter.workspaceActiveConnectionId, null)
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    dbA.cleanup()
    dbB.cleanup()
    rmSync(wsDirA, { recursive: true, force: true })
    rmSync(wsDirB, { recursive: true, force: true })
  }
})
