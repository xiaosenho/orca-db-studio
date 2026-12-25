// Unit & E2E tests for:
// 1. `.dbstudio` v2 `ccloudHandoff` strict validation, secret stripping, idempotent upsert,
//    env normalization/coloring, `db.changed` broadcast, workbench binding, TTL cache reuse,
//    repeat-handoff tab/state preservation, invalid-handoff rejection, and non-handoff regression.
// 2. CCloud `SHOW CREATE TABLE` literal `\r\n`/`\n`/`\t` unescaping (quote-safe), clean multiline DDL copy,
//    and CSS anti-mid-word-wrap contracts (no `word-break: break-all` on DDL/code blocks).
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadBundle } from './bundle'
import {
  ccloudEnvColor,
  extractCCloudHandoffFromDocument,
  normalizeCCloudEnvName,
  secretKey,
  validateCCloudHandoff
} from './connections'
import { normalizeCCloudDdl } from './drivers/ccloud'
import { createTempSqlite, fixtureConnection } from './test-helpers'

const REAL_T_HOLIDAYS_ESCAPED_DDL =
  "CREATE TABLE `t_holidays` (\\n" +
  " `c_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT COMMENT '主键',\\n" +
  " `c_date` date NOT NULL COMMENT '日期',\\n" +
  " `c_lunar_calendar` varchar(50) NOT NULL DEFAULT '' COMMENT '阴历节日',\\n" +
  " `c_solar_Terms` varchar(50) NOT NULL DEFAULT '' COMMENT '阳历节日',\\n" +
  " `c_festival` varchar(50) NOT NULL DEFAULT '' COMMENT '节日的假期',\\n" +
  " `c_workday_status` tinyint(1) NOT NULL COMMENT '状态：1工作日，0非工作日',\\n" +
  " `c_create_time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT '创建时间',\\n" +
  " `c_update_time` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT '更新时间',\\n" +
  " `c_is_deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT '逻辑删除',\\n" +
  " PRIMARY KEY (`c_id`),\\n" +
  " KEY `idx_date` (`c_date`)\\n" +
  ") ENGINE=InnoDB AUTO_INCREMENT=1628323386614870024 DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC"

function installHandoffMockCli(logPath: string): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-handoff-cli-'))
  const binDir = path.join(dir, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const cliPath = path.join(binDir, 'ccloud-cli')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const sqlIdx = args.indexOf('--raw-command');
const sql = sqlIdx >= 0 ? args[sqlIdx + 1] : '';
const clusterIdx = args.indexOf('--cluster-id');
const resourceIdx = args.indexOf('--resource-id');
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  clusterId: clusterIdx >= 0 ? args[clusterIdx + 1] : '',
  resourceId: resourceIdx >= 0 ? args[resourceIdx + 1] : '',
  sql,
  at: Date.now()
}) + '\\n');

function table(headers, rows) {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';
  const row = (cells) => '|' + cells.map((c, i) => ' ' + String(c ?? '').padEnd(widths[i], ' ') + ' ').join('|') + '|';
  return [sep, row(headers), sep, ...rows.map(row), sep].join('\\n');
}

let result = table(['ok'], [['1']]);
if (/^SHOW\\s+FULL\\s+TABLES/i.test(sql)) {
  result = table(['Tables_in_resource_library', 'Table_type'], [['t_holidays', 'BASE TABLE'], ['t_resources', 'BASE TABLE']]);
} else if (/^SHOW\\s+CREATE\\s+TABLE/i.test(sql)) {
  result = table(['Table', 'Create Table'], [['t_holidays', ${JSON.stringify(REAL_T_HOLIDAYS_ESCAPED_DDL)}]]);
} else if (/^SELECT\\s+\\*\\s+FROM/i.test(sql)) {
  result = table(['c_id', 'c_date'], [['1', '2026-01-01']]);
}
process.stdout.write(JSON.stringify({ resource: 'resource', action: 'query', data: { querySuccess: true, message: 'success', result } }));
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

function readCliCalls(logPath: string): Array<{ clusterId: string; resourceId: string; sql: string }> {
  try {
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { clusterId: string; resourceId: string; sql: string })
  } catch {
    return []
  }
}

test('validateCCloudHandoff & extractCCloudHandoffFromDocument enforce strict contract and strip secrets/unexpected fields', () => {
  const validDoc = {
    version: 2,
    dbKey: 'ccloud:50:3142:resource_library',
    ccloudHandoff: {
      version: 1,
      source: 'ccloud-hub',
      clusterId: 50,
      resourceId: 3142,
      resourceType: 'MySQL',
      database: 'resource_library',
      name: 'resource_library (fat)',
      env: 'fat',
      host: 'host.internal',
      port: 3306,
      appName: 'encloud-cbank-api',
      instanceId: '57731',
      requestedAt: 1798199000000,
      // Unexpected & secret-like fields MUST be stripped!
      password: 'super-secret-password',
      username: 'root',
      token: 'eyJ.secret.token',
      credentials: { user: 'admin', pass: '123456' },
      evilExtra: true
    }
  }

  const extracted = extractCCloudHandoffFromDocument(validDoc)
  assert.equal(extracted.present, true)
  if (!extracted.present || !extracted.ok) return
  assert.equal(extracted.dbKey, 'ccloud:50:3142:resource_library')
  assert.deepEqual(extracted.handoff, {
    version: 1,
    source: 'ccloud-hub',
    clusterId: 50,
    resourceId: 3142,
    resourceType: 'MySQL',
    database: 'resource_library',
    name: 'resource_library (fat)',
    env: 'fat',
    host: 'host.internal',
    port: 3306,
    appName: 'encloud-cbank-api',
    instanceId: '57731',
    requestedAt: 1798199000000
  })
  assert.equal('password' in (extracted.handoff as Record<string, unknown>), false)
  assert.equal('username' in (extracted.handoff as Record<string, unknown>), false)
  assert.equal('token' in (extracted.handoff as Record<string, unknown>), false)
  assert.equal('credentials' in (extracted.handoff as Record<string, unknown>), false)
  assert.equal('evilExtra' in (extracted.handoff as Record<string, unknown>), false)

  // All five allowed SQL types pass.
  for (const resourceType of ['MySQL', 'PolarDB', 'Oceanbase', 'EdgeMySQL', 'PostgreSQL']) {
    const res = validateCCloudHandoff({
      version: 1,
      source: 'ccloud-hub',
      clusterId: 50,
      resourceId: 3142,
      resourceType,
      database: 'demo_db'
    })
    assert.equal(res.ok, true, `Expected ${resourceType} to be accepted`)
  }

  // Non-handoff documents return present: false.
  assert.deepEqual(extractCCloudHandoffFromDocument({ version: 1, tabs: [], activeTabId: null }), { present: false })
  assert.deepEqual(extractCCloudHandoffFromDocument({ version: 2, workbenchKey: 'db:c1', connectionId: 'c1', tabs: [] }), { present: false })
  assert.deepEqual(extractCCloudHandoffFromDocument(null), { present: false })

  // Invalid handoff payloads are strictly rejected.
  const invalidPayloads: unknown[] = [
    null,
    'not-an-object',
    [],
    { version: 2, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: '1', source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'other-plugin', clusterId: 50, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 0, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: -1, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 1.5, resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: '50', resourceId: 3142, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 0, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: -9, resourceType: 'MySQL', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'Redis', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'RocketMQ', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'mysql', database: 'db' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'MySQL', database: '   ' },
    { version: 1, source: 'ccloud-hub', clusterId: 50, resourceId: 3142, resourceType: 'MySQL', database: 'bad\0db' }
  ]
  for (const payload of invalidPayloads) {
    const res = validateCCloudHandoff(payload)
    assert.equal(res.ok, false, `Expected invalid payload to fail: ${JSON.stringify(payload)}`)
    const docRes = extractCCloudHandoffFromDocument({ version: 2, ccloudHandoff: payload })
    assert.equal(docRes.present, true)
    if (docRes.present) assert.equal(docRes.ok, false)
  }

  // Env normalization & color mapping contracts.
  assert.equal(normalizeCCloudEnvName('dev'), 'dev')
  assert.equal(ccloudEnvColor('dev'), 'success')
  assert.equal(normalizeCCloudEnvName('fat'), 'test')
  assert.equal(normalizeCCloudEnvName('fatone'), 'test')
  assert.equal(normalizeCCloudEnvName('test'), 'test')
  assert.equal(ccloudEnvColor('fat'), 'danger')
  assert.equal(ccloudEnvColor('fatone'), 'danger')
  assert.equal(ccloudEnvColor('uat'), 'danger')
  assert.equal(normalizeCCloudEnvName('pro'), 'pro')
  assert.equal(normalizeCCloudEnvName('prod'), 'pro')
  assert.equal(ccloudEnvColor('pro'), 'accent')
  assert.equal(ccloudEnvColor('prod'), 'accent')
})

test('E2E ccloudHandoff: first-time create + db.changed + schema load, idempotent repeat preserving tabs/cache, invalid rejection & non-handoff regression', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'db-studio-handoff-ws-'))
  const logPath = path.join(wsDir, 'cli.log')
  const restoreCli = installHandoffMockCli(logPath)
  const sqliteFixture = createTempSqlite()
  const editorOpens: unknown[] = []

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-handoff', branch: 'main', displayName: 'cbank', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-handoff', kind: 'folder', name: 'cbank', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'editor.open': (params: unknown) => {
        editorOpens.push(params)
        return { opened: true }
      }
    }
  })

  const main = await loadBundle()
  const worker = await mountWorker(main, { host })
  try {
    // 1. Invalid handoff BEFORE any connection exists: rejected cleanly, zero crash, zero mutation, zero db.changed!
    const badRes = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 3142,
        resourceType: 'Redis',
        database: 'cache_0'
      }
    })
    assert.equal(badRes.ok, false)
    assert.equal((await worker.request('db.connections.list')).connections.length, 0)
    assert.equal(worker.posts.filter((m) => m.event === 'db.changed').length, 0)

    // 2. First-time valid handoff (with dirty secret fields that MUST be stripped):
    const first = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      dbKey: 'ccloud:50:3142:resource_library',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 3142,
        resourceType: 'MySQL',
        database: 'resource_library',
        name: 'resource_library (fat)',
        env: 'fat',
        host: 'host.internal',
        port: 3306,
        appName: 'encloud-cbank-api',
        instanceId: '57731',
        requestedAt: 1798199000000,
        password: 'leaked-password-must-strip',
        username: 'leaked-user',
        token: 'leaked-token'
      }
    })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(first.reused, false)
    assert.equal(first.connection.engine, 'ccloud')
    assert.equal(first.connection.readOnly, true)
    assert.equal(first.connection.name, 'resource_library (fat)')
    assert.equal(first.connection.group, 'CCloud · test')
    assert.equal(first.connection.color, 'danger')
    assert.equal(first.connection.host, 'host.internal')
    assert.equal(first.connection.port, 3306)
    assert.equal(first.connection.database, 'resource_library')
    assert.equal(first.connection.username, undefined)
    assert.equal(first.connection.ccloud?.clusterId, 50)
    assert.equal(first.connection.ccloud?.resourceId, 3142)
    assert.equal(first.connection.ccloud?.resourceType, 'MySQL')
    assert.equal(first.connection.ccloud?.env, 'test')
    assert.equal(first.connection.ccloud?.appName, 'encloud-cbank-api')
    assert.equal(first.connection.ccloud?.instanceId, '57731')
    assert.equal(first.schema, 'resource_library')
    assert.equal(first.workbenchKey, `db:${first.connection.id}`)
    assert.equal(host.data().secrets[secretKey(first.connection.id)], undefined)
    assert.equal('password' in (first.connection as Record<string, unknown>), false)

    // Verify db.changed was broadcast so DB Studio's sidebar updates immediately.
    const changedAfterFirst = worker.posts.filter((m) => m.event === 'db.changed')
    assert.equal(changedAfterFirst.length, 1)
    assert.equal((changedAfterFirst[0].payload as { connections: unknown[] }).connections.length, 1)

    // Verify table list loads immediately and populates 5-min TTL cache (1 CLI call; 2nd call = 0 CLI calls).
    const schema1 = await worker.request('db.schema', { connectionId: first.connection.id, schema: first.schema })
    assert.equal(schema1.ok, true)
    if (schema1.ok) {
      assert.equal(schema1.activeSchema, 'resource_library')
      assert.deepEqual(schema1.tables.map((t) => t.name), ['t_holidays', 't_resources'])
    }
    assert.equal(readCliCalls(logPath).length, 1)

    // Simulate user working in the bound workbench: SQL draft + open table tab + query result!
    await worker.request('db.session.save', {
      workspaceId: 'ws-handoff',
      workbenchKey: first.workbenchKey,
      surface: 'workbench',
      patch: {
        activeId: first.connection.id,
        activeTabId: 'q-draft-1',
        tabs: [
          {
            id: 'q-draft-1',
            kind: 'query',
            title: '草稿查询',
            connectionId: first.connection.id,
            schema: 'resource_library',
            sql: 'SELECT * FROM t_holidays WHERE c_is_deleted = 0 LIMIT 20;',
            result: { kind: 'rows', columns: ['c_id'], rows: [['1']], rowCount: 1, durationMs: 12 },
            error: null,
            sort: [],
            filters: {}
          }
        ]
      }
    })

    // 3. Repeat handoff (new requestedAt): 100% idempotent, zero duplicate connections, zero cache eviction, tabs preserved!
    const repeat = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      dbKey: 'ccloud:50:3142:resource_library',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 3142,
        resourceType: 'MySQL',
        database: 'resource_library',
        name: 'resource_library (fat)',
        env: 'fat',
        host: 'host.internal',
        port: 3306,
        appName: 'encloud-cbank-api',
        instanceId: '57731',
        requestedAt: 1798199099999
      }
    })
    assert.equal(repeat.ok, true)
    if (!repeat.ok) return
    assert.equal(repeat.reused, true)
    assert.equal(repeat.connection.id, first.connection.id)
    assert.equal(repeat.workbenchKey, first.workbenchKey)
    assert.equal((await worker.request('db.connections.list')).connections.length, 1)

    // Hydrate the bound workbench on repeat open -> restores open SQL draft & cached table list with 0 CLI calls!
    const hydrated = await worker.request('db.session.hydrate', {
      workspaceId: 'ws-handoff',
      workbenchKey: repeat.workbenchKey,
      connectionId: repeat.connection.id,
      schema: repeat.schema,
      surface: 'workbench'
    })
    assert.equal(hydrated.activeId, first.connection.id)
    assert.equal(hydrated.ui?.activeTabId, 'q-draft-1')
    assert.equal(hydrated.ui?.tabs?.[0]?.sql, 'SELECT * FROM t_holidays WHERE c_is_deleted = 0 LIMIT 20;')
    assert.deepEqual(hydrated.ui?.tabs?.[0]?.result?.rows, [['1']])
    assert.deepEqual(hydrated.schemasByConn[first.connection.id]?.tables.map((t) => t.name), ['t_holidays', 't_resources'])
    assert.equal(readCliCalls(logPath).length, 1, 'Repeat handoff hydration must use 5-min TTL cache with 0 CLI queries')

    // 4. Verify env coloring for dev (green) & pro (blue + production) & PostgreSQL multi-DB scoping!
    const devPg = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 4001,
        resourceType: 'PostgreSQL',
        database: 'analytics_dev',
        env: 'dev',
        host: 'pg-dev.internal',
        port: 5432
      }
    })
    assert.equal(devPg.ok, true)
    if (devPg.ok) {
      assert.equal(devPg.connection.group, 'CCloud · dev')
      assert.equal(devPg.connection.color, 'success')
      assert.equal(devPg.connection.production, undefined)
      assert.equal(devPg.workbenchKey, `db:${devPg.connection.id}::analytics_dev`)
    }

    const proMysql = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 101,
        resourceId: 9001,
        resourceType: 'PolarDB',
        database: 'billing_pro',
        env: 'prod'
      }
    })
    assert.equal(proMysql.ok, true)
    if (proMysql.ok) {
      assert.equal(proMysql.connection.group, 'CCloud · pro')
      assert.equal(proMysql.connection.color, 'accent')
      assert.equal(proMysql.connection.production, true)
    }

    // 5. Invalid handoff after valid connections exist must NOT mutate ConnectionStore.
    const countBeforeBad = (await worker.request('db.connections.list')).connections.length
    const badAfter = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-handoff',
      handoff: { version: 99, source: 'evil', clusterId: -1, resourceId: 0, resourceType: 'MySQL', database: '' }
    })
    assert.equal(badAfter.ok, false)
    assert.equal((await worker.request('db.connections.list')).connections.length, countBeforeBad)

    // 6. Non-handoff `.dbstudio` workbench regression (normal SQLite connection + db.openWorkbench).
    const savedSqlite = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(sqliteFixture.path), name: 'Local SQLite' },
      workspaceId: 'ws-handoff'
    })
    assert.equal(savedSqlite.ok, true)
    if (savedSqlite.ok) {
      const opened = await worker.request('db.openWorkbench', {
        workspaceId: 'ws-handoff',
        connectionId: savedSqlite.connection.id,
        schema: 'main',
        intent: { kind: 'database', connectionId: savedSqlite.connection.id, schema: 'main' }
      })
      assert.equal(opened.ok, true)
      if (opened.ok) {
        assert.equal(opened.relativePath, path.join('.orca', 'db-studio', 'Local SQLite.dbstudio'))
        assert.deepEqual(editorOpens[editorOpens.length - 1], {
          workspaceId: 'ws-handoff',
          path: path.join('.orca', 'db-studio', 'Local SQLite.dbstudio')
        })
      }
    }

    // 7. Delete-no-reload contract preserved when deleting the active connection!
    await worker.request('db.connections.active', { id: first.connection.id, workspaceId: 'ws-handoff' })
    const deleted = await worker.request('db.connections.delete', { id: first.connection.id })
    assert.equal(deleted.activeId, null)
    const lastChanged = worker.posts.filter((m) => m.event === 'db.changed').pop()
    assert.equal((lastChanged?.payload as { reason?: string })?.reason, 'delete')
    assert.equal((lastChanged?.payload as { activeId?: string | null })?.activeId, null)

    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    sqliteFixture.cleanup()
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('Task 2: normalizeCCloudDdl unescapes structural \\r\\n/\\n/\\t safely, preserves SQL string comments, E2E db.ddl returns multiline SQL, and CSS forbids break-all', async () => {
  // 1. Unit test on verbatim `t_holidays` escaped DDL from CCloud CLI.
  const formatted = normalizeCCloudDdl(REAL_T_HOLIDAYS_ESCAPED_DDL)
  assert.equal(formatted.includes('\\n'), false, 'Structural literal \\n must be converted to real newlines')
  const lines = formatted.split('\n')
  assert.equal(lines.length, 13)
  assert.equal(lines[0], 'CREATE TABLE `t_holidays` (')
  assert.equal(lines[1], "  `c_id` bigint(20) unsigned NOT NULL AUTO_INCREMENT COMMENT '主键',")
  assert.equal(lines[3], "  `c_lunar_calendar` varchar(50) NOT NULL DEFAULT '' COMMENT '阴历节日',")
  assert.equal(lines[10], '  PRIMARY KEY (`c_id`),')
  assert.equal(lines[11], '  KEY `idx_date` (`c_date`)')
  assert.equal(lines[12], ') ENGINE=InnoDB AUTO_INCREMENT=1628323386614870024 DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC')
  // Idempotent on already-formatted multiline DDL.
  assert.equal(normalizeCCloudDdl(formatted), formatted)

  // 2. Quote-safety: `\n`, `\t`, `\'`, `''`, `\\` inside SQL string literals remain intact valid SQL!
  const quotedEscaped =
    "CREATE TABLE `t_notes` (\\r\\n" +
    "\\t`c_id` bigint NOT NULL COMMENT 'line1\\nline2\\ttab',\\r\\n" +
    "\\t`c_msg` varchar(64) DEFAULT 'it\\'s ok' COMMENT 'don''t break C:\\\\dir\\\\',\\r\\n" +
    "\\tPRIMARY KEY (`c_id`)\\r\\n" +
    ") ENGINE=InnoDB"
  const formattedQuoted = normalizeCCloudDdl(quotedEscaped)
  assert.equal(
    formattedQuoted,
    [
      'CREATE TABLE `t_notes` (',
      "  `c_id` bigint NOT NULL COMMENT 'line1\\nline2\\ttab',",
      "  `c_msg` varchar(64) DEFAULT 'it\\'s ok' COMMENT 'don''t break C:\\\\dir\\\\',",
      '  PRIMARY KEY (`c_id`)',
      ') ENGINE=InnoDB'
    ].join('\n')
  )

  // 3. E2E worker `db.ddl` against instrumented mock CCloud CLI returning escaped `\n` `t_holidays`.
  const wsDir = mkdtempSync(path.join(tmpdir(), 'db-studio-ddl-e2e-'))
  const logPath = path.join(wsDir, 'cli.log')
  const restoreCli = installHandoffMockCli(logPath)
  const host = mockHost({
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws-ddl', kind: 'folder', name: 'ddl', path: wsDir, branch: 'main', hostId: 'local' }],
        truncated: false
      }
    }
  })
  const main = await loadBundle()
  const worker = await mountWorker(main, { host })
  try {
    const handoff = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-ddl',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 50,
        resourceId: 3142,
        resourceType: 'MySQL',
        database: 'resource_library',
        env: 'fat'
      }
    })
    assert.equal(handoff.ok, true)
    if (!handoff.ok) return

    const ddl = await worker.request('db.ddl', {
      connectionId: handoff.connection.id,
      schema: 'resource_library',
      table: 't_holidays'
    })
    assert.equal(ddl.ok, true)
    if (ddl.ok) {
      assert.equal(ddl.ddl, formatted)
      assert.equal(ddl.ddl.includes('\\n'), false)
      assert.match(ddl.ddl, /`c_lunar_calendar` varchar\(50\) NOT NULL DEFAULT '' COMMENT '阴历节日',/)
      assert.match(ddl.ddl, /\n\) ENGINE=InnoDB .* ROW_FORMAT=DYNAMIC$/)
    }
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(wsDir, { recursive: true, force: true })
  }

  // 4. CSS & web UI contracts: no `word-break: break-all` on `.code-block` or `.ddl-code`, crisp `pre` + `overflow-x: auto`.
  const cssSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8')
  const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
  const codeBlockMatch = /\.code-block\s*\{[^}]*\}/.exec(cssSrc)
  assert.ok(codeBlockMatch, 'Expected .code-block rule in styles.css')
  assert.equal(/word-break:\s*break-all/.test(codeBlockMatch[0]), false, '.code-block must NOT use word-break: break-all')
  assert.match(codeBlockMatch[0], /word-break:\s*normal/)
  const ddlCodeMatch = /\.code-block\.ddl-code\s*\{[^}]*\}/.exec(cssSrc)
  assert.ok(ddlCodeMatch, 'Expected .code-block.ddl-code rule in styles.css')
  assert.match(ddlCodeMatch[0], /white-space:\s*pre\b/)
  assert.match(ddlCodeMatch[0], /overflow-x:\s*auto/)
  assert.match(appSrc, /<pre class="code-block ddl-code">/)
  assert.match(appSrc, /case 'copy-ddl':[\s\S]*?copyText\(state\.dialog\.text\)/)
  assert.match(appSrc, /extractCCloudHandoffFromDocument/)
  assert.match(appSrc, /request\('db\.ccloud\.handoff'/)
})
