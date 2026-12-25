import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assertCCloudReadOnlyStatement,
  buildCCloudEnvironmentGroups,
  ccloudEnvs,
  ccloudQuery,
  clearCCloudConfigCache,
  clearCCloudObserveCache,
  deriveCCloudEnv,
  deriveCCloudEnvFromBranch,
  discoverCCloudRuntimeDependencies,
  extractRepoTableNames,
  formatCCloudRawCommand,
  inferCCloudResourceEnv,
  mapCCloudConfig,
  normalizeHostName,
  parseAsciiTable,
  parseExplicitLimit,
  readCCloudConfig,
  scanLocalConfigClues,
  selectAppsForObserve,
  selectDefaultCCloudEnv,
  stringDisplayWidth
} from './ccloud'
import { validateConnectionInput } from './connections'
import { CCloudDriver, isDdlTruncated } from './drivers/ccloud'
import { loadBundle } from './bundle'
import { parseYaml } from './yaml'
import type { CCloudRepoConfig } from './protocol'

const sampleConfig: CCloudRepoConfig = {
  version: 1,
  apps: [
    { clusterId: 50, envType: 'dev', envName: 'dev' },
    { clusterId: 51, envType: 'fat', envName: 'fat' },
    { clusterId: 101, envType: 'pro', envName: 'pro' }
  ],
  clusters: [
    { id: 50, name: '内网集群' },
    { id: 51, name: 'IT测试集群' },
    { id: 101, name: '阿里云新集群' }
  ],
  resources: {
    MySQL: [
      { clusterId: 50, resourceId: 3395, resourceType: 'MySQL', name: 'demo_dev', masterHost: 'dev.mysql', identity: 'demo_dev' },
      { clusterId: 101, resourceId: 8801, resourceType: 'MySQL', name: 'demo_pro', masterHost: 'pro.mysql', psdcloudId: 77 }
    ],
    PolarDB: [
      { clusterId: 51, resourceId: 4400, resourceType: 'PolarDB', name: 'demo_fat', masterHost: 'fat.polardb' }
    ],
    Redis: [
      { clusterId: 50, resourceId: 9001, resourceType: 'Redis', name: 'demo_cache', masterHost: 'redis.internal' }
    ]
  }
}

function padDisplay(text: string, width: number): string {
  const pad = Math.max(0, width - stringDisplayWidth(text))
  return text + ' '.repeat(pad)
}

function asciiTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(stringDisplayWidth(header), ...rows.map((row) => stringDisplayWidth(row[index] ?? ''))))
  const sep = '+' + widths.map((width) => '-'.repeat(width + 2)).join('+') + '+'
  const line = (cells: string[]) =>
    '|' + cells.map((cell, index) => ` ${padDisplay(String(cell ?? ''), widths[index])} `).join('|') + '|'
  return [sep, line(headers), sep, ...rows.map(line), sep].join('\n')
}

function toYamlConfig(config: CCloudRepoConfig): string {
  return JSON.stringify(config, null, 2)
}

function writeCCloudConfigYaml(dir: string, config: CCloudRepoConfig): void {
  const lines: string[] = [`version: ${config.version ?? 1}`]
  if (config.apps?.length) {
    lines.push('apps:')
    for (const app of config.apps) {
      lines.push(`  - clusterId: ${app.clusterId ?? 0}`)
      if (app.appId) lines.push(`    appId: ${JSON.stringify(app.appId)}`)
      if (app.psdcloudId) lines.push(`    psdcloudId: ${app.psdcloudId}`)
      if (app.envType) lines.push(`    envType: ${JSON.stringify(app.envType)}`)
      if (app.envName) lines.push(`    envName: ${JSON.stringify(app.envName)}`)
      if (app.appName) lines.push(`    appName: ${JSON.stringify(app.appName)}`)
      if (app.projectName) lines.push(`    projectName: ${JSON.stringify(app.projectName)}`)
      if (app.displayName) lines.push(`    displayName: ${JSON.stringify(app.displayName)}`)
      if (app.teamId) lines.push(`    teamId: ${JSON.stringify(app.teamId)}`)
    }
  } else {
    lines.push('apps: []')
  }
  if (config.clusters?.length) {
    lines.push('clusters:')
    for (const cluster of config.clusters) {
      lines.push(`  - id: ${cluster.id}`)
      if (cluster.name) lines.push(`    name: ${JSON.stringify(cluster.name)}`)
    }
  }
  if (config.buildTemplates?.length) {
    lines.push('buildTemplates:')
    for (const tpl of config.buildTemplates) {
      lines.push(`  - name: ${JSON.stringify(tpl.name ?? '')}`)
    }
  }
  if (config.resources && Object.keys(config.resources).length) {
    lines.push('resources:')
    for (const [group, items] of Object.entries(config.resources)) {
      lines.push(`  ${group}:`)
      for (const r of items) {
        lines.push(`    - clusterId: ${r.clusterId ?? 0}`)
        lines.push(`      resourceId: ${r.resourceId ?? 0}`)
        if (r.resourceType) lines.push(`      resourceType: ${JSON.stringify(r.resourceType)}`)
        if (r.name) lines.push(`      name: ${JSON.stringify(r.name)}`)
        if (r.identity) lines.push(`      identity: ${JSON.stringify(r.identity)}`)
        if (r.masterHost) lines.push(`      masterHost: ${JSON.stringify(r.masterHost)}`)
        if (r.slaveHost) lines.push(`      slaveHost: ${JSON.stringify(r.slaveHost)}`)
        if (r.readHost) lines.push(`      readHost: ${JSON.stringify(r.readHost)}`)
        if (r.psdcloudId) lines.push(`      psdcloudId: ${r.psdcloudId}`)
        if (r.teamId) lines.push(`      teamId: ${JSON.stringify(r.teamId)}`)
        if (r.desc) lines.push(`      desc: ${JSON.stringify(r.desc)}`)
      }
    }
  } else {
    lines.push('resources: {}')
  }
  writeFileSync(path.join(dir, '.ccloud.yml'), lines.join('\n') + '\n', 'utf8')
  clearCCloudConfigCache(dir)
}

function writeCCloudYaml(dir: string, envs: string[]): void {
  const apps = envs.map((env, index) => `  - clusterId: ${50 + index}\n    envType: ${env}`).join('\n')
  const clusters = envs.map((env, index) => `  - id: ${50 + index}\n    name: ${env}-cluster`).join('\n')
  const resources = envs.map((env, index) =>
    `    - clusterId: ${50 + index}\n      resourceId: ${3395 + index}\n      resourceType: MySQL\n      name: demo_${env}\n      masterHost: ${env}.mysql`
  ).join('\n')
  writeFileSync(path.join(dir, '.ccloud.yml'), [
    'version: 1', 'apps:', apps, 'clusters:', clusters, 'resources:', '  MySQL:', resources, ''
  ].join('\n'), 'utf8')
  clearCCloudConfigCache(dir)
}

test('local YAML parser parses .ccloud.yml with mtime cache and rejects invalid YAML', async () => {
  const parsed = parseYaml([
    '# header comment',
    'version: 1',
    'apps:',
    '  - appName: "希沃智图-后端"',
    '    clusterId: 50',
    '    envType: dev',
    'resources:',
    '  MySQL:',
    '    - clusterId: 50',
    '      resourceId: 123',
    '      name: mf_easygraph',
    '      desc: "核心业务库: 含冒号"',
    ''
  ].join('\n')) as CCloudRepoConfig
  assert.equal(parsed.version, 1)
  assert.equal(parsed.apps?.[0].appName, '希沃智图-后端')
  assert.equal(parsed.resources?.MySQL?.[0].desc, '核心业务库: 含冒号')

  // Also handles JSON-syntax YAML seamlessly.
  assert.deepEqual(parseYaml(toYamlConfig(sampleConfig)), sampleConfig)

  // mtime cache returns cached object without re-reading until file changes.
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-yaml-'))
  try {
    writeCCloudConfigYaml(dir, sampleConfig)
    const first = await readCCloudConfig(dir)
    const second = await readCCloudConfig(dir)
    assert.equal(first, second)

    // Invalid YAML throws instead of silently returning null.
    writeFileSync(path.join(dir, '.ccloud.yml'), 'resources:\n\tbad_tab: true\n', 'utf8')
    clearCCloudConfigCache(dir)
    await assert.rejects(() => readCCloudConfig(dir), /YAML parse error/)
  } finally {
    clearCCloudConfigCache(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseAsciiTable handles ASCII, CJK wide characters without column shift, NULL cells and multiline rows', () => {
  const ok = parseAsciiTable('+----+\n| ok |\n+----+\n| 1  |\n+----+')
  assert.deepEqual(ok, { columns: ['ok'], rows: [['1']] })

  // CJK fullwidth characters take 2 display columns in CLI output — must NOT misalign subsequent columns!
  const cjk = parseAsciiTable(asciiTable(
    ['id', '名称', '备注', 'status'],
    [
      ['1', '希沃智图', '包含中文和English', 'active'],
      ['2', '教室管理', 'NULL', 'inactive']
    ]
  ))
  assert.deepEqual(cjk, {
    columns: ['id', '名称', '备注', 'status'],
    rows: [
      ['1', '希沃智图', '包含中文和English', 'active'],
      ['2', '教室管理', null, 'inactive']
    ]
  })

  // Multiline row separated by +---+ borders (e.g. SHOW CREATE TABLE).
  const multiline = [
    '+-------+--------------------------------+',
    '| Table | Create Table                   |',
    '+-------+--------------------------------+',
    '| users | CREATE TABLE `users` (         |',
    '|       |   `id` bigint PRIMARY KEY      |',
    '|       | ) ENGINE=InnoDB                |',
    '+-------+--------------------------------+'
  ].join('\n')
  const parsedMulti = parseAsciiTable(multiline)
  assert.equal(parsedMulti?.columns[1], 'Create Table')
  assert.equal(parsedMulti?.rows.length, 3)

  assert.equal(parseAsciiTable(''), null)
  assert.equal(parseAsciiTable('not a table'), null)
})

test('assertCCloudReadOnlyStatement blocks P0 bypasses including /*!*/, EXPLAIN writes, --1 and PG locks', () => {
  for (const sql of [
    'SELECT 1 AS ok',
    'SHOW DATABASES',
    'SHOW FULL TABLES FROM demo',
    'DESCRIBE t_area_room',
    'EXPLAIN SELECT * FROM t_area_room',
    'WITH c AS (SELECT 1) SELECT * FROM c',
    "SELECT 'delete' AS word"
  ]) {
    assertCCloudReadOnlyStatement(sql)
  }
  for (const sql of [
    'INSERT INTO t VALUES (1)',
    'UPDATE t SET a = 1',
    'DELETE FROM t',
    'DROP TABLE t',
    'PRAGMA table_info(t)',
    'VALUES (1)',
    'WITH c AS (SELECT 1) DELETE FROM t',
    'SELECT 1; SELECT 2',
    'SELECT 1--1; DROP TABLE t',
    'SELECT /*!50000 1; DROP TABLE t */',
    'EXPLAIN DELETE FROM t',
    'EXPLAIN ANALYZE UPDATE t SET a = 1',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM t FOR KEY SHARE',
    'SELECT * FROM t INTO OUTFILE "/tmp/x"'
  ]) {
    assert.throws(() => assertCCloudReadOnlyStatement(sql), /Read-only|CCloud|single|not allowed|reject|EXPLAIN|Locking|conditional/i)
  }
})

test('formatCCloudRawCommand prevents -- / -h flag hijacking and parseExplicitLimit detects LIMIT > 1000', () => {
  assert.equal(formatCCloudRawCommand('-- comment\nSELECT 1'), ' -- comment\nSELECT 1')
  assert.equal(formatCCloudRawCommand('-h'), ' -h')
  assert.equal(formatCCloudRawCommand('--help'), ' --help')
  assert.equal(formatCCloudRawCommand('SELECT 1'), 'SELECT 1')

  assert.equal(parseExplicitLimit('SELECT * FROM t'), null)
  assert.equal(parseExplicitLimit('SELECT * FROM t LIMIT 50'), 50)
  assert.equal(parseExplicitLimit('SELECT * FROM t LIMIT 5000'), 5000)
  assert.equal(parseExplicitLimit('SELECT * FROM t LIMIT 100, 2500'), 2500)
  assert.equal(parseExplicitLimit("SELECT 'LIMIT 5' FROM t"), null)
})

test('isDdlTruncated accepts wide >= 60-col CREATE TABLE and rejects truncated DDL', () => {
  const wideValidDdl =
    'CREATE TABLE `t_very_long_enterprise_table_name_for_testing_width_over_60_columns` (\n' +
    '  `id` bigint NOT NULL AUTO_INCREMENT COMMENT \'主键ID，长度超过六十个字符测试\',\n' +
    '  `name` varchar(255) DEFAULT NULL,\n' +
    '  PRIMARY KEY (`id`)\n' +
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;'
  assert.equal(isDdlTruncated(wideValidDdl), false)
  assert.equal(isDdlTruncated('CREATE TABLE `users` (`id` bigint...'), true)
  assert.equal(isDdlTruncated('CREATE TABLE `users` (`id` bigint'), true)
  assert.equal(isDdlTruncated(''), true)
})

test('inferCCloudResourceEnv resolves mixed clusters (cluster 50 dev/fat, cluster 101 uat/pro) at resource level', () => {
  const mixedClusterConfig: CCloudRepoConfig = {
    version: 1,
    apps: [
      { clusterId: 50, envType: 'dev', teamId: 't1' },
      { clusterId: 50, envType: 'fat', teamId: 't1' },
      { clusterId: 101, envType: 'uat', teamId: 't1' },
      { clusterId: 101, envType: 'pro', teamId: 't1' }
    ],
    clusters: [
      { id: 50, name: '内网混合集群' },
      { id: 101, name: '阿里云集群' }
    ],
    resources: {
      MySQL: [
        { clusterId: 50, resourceId: 1, resourceType: 'MySQL', name: 'order_dev', masterHost: 'mysql8-dev-1.internal' },
        { clusterId: 50, resourceId: 2, resourceType: 'MySQL', name: 'order_fat', masterHost: 'mysql8-test-1.internal' },
        { clusterId: 50, resourceId: 3, resourceType: 'MySQL', name: 'order_core', masterHost: 'sr-test-mysql-1.sr.cvte.cn' },
        { clusterId: 101, resourceId: 4, resourceType: 'MySQL', name: 'order_uat', masterHost: 'seewo-uat.rds.aliyuncs.com' },
        { clusterId: 101, resourceId: 5, resourceType: 'PolarDB', name: 'order_center', masterHost: 'seewo-order.rwlb.rds.aliyuncs.com' },
        // Same clusterId + resourceId but different psdcloudId must NOT be deduped away!
        { clusterId: 101, resourceId: 5, psdcloudId: 88, resourceType: 'PolarDB', name: 'order_center_edge', masterHost: 'edge-pro.rds.aliyuncs.com' }
      ]
    }
  }

  const candidates = mapCCloudConfig(mixedClusterConfig, '/repos/order', 'order')
  assert.equal(candidates.length, 6)
  const byId = new Map(candidates.map((c) => [`${c.resourceId}:${c.psdcloudId ?? ''}`, c]))
  assert.equal(byId.get('1:')?.env, 'dev')
  assert.equal(byId.get('1:')?.envSource, 'name')
  assert.equal(byId.get('1:')?.production, false)

  assert.equal(byId.get('2:')?.env, 'test')
  assert.equal(byId.get('2:')?.envSource, 'name')

  assert.equal(byId.get('3:')?.env, 'test')
  assert.equal(byId.get('3:')?.envSource, 'host')

  // Cluster 101 uat resource MUST be labeled uat (NOT pro!)
  assert.equal(byId.get('4:')?.env, 'uat')
  assert.equal(byId.get('4:')?.production, false)

  // Cluster 101 rds.aliyuncs.com without non-pro cue is labeled pro.
  assert.equal(byId.get('5:')?.env, 'pro')
  assert.equal(byId.get('5:')?.production, true)
  assert.equal(byId.get('5:88')?.name, 'order_center_edge')

  // Direct helper checks.
  assert.equal(
    inferCCloudResourceEnv(mixedClusterConfig, { clusterId: 50, name: 'svc_stress', masterHost: 'h1' }).env,
    'stress'
  )
  assert.deepEqual(deriveCCloudEnv({ clusters: [{ id: 9, name: 'IT知识城制造专用生产集群' }] }, 9), {
    env: 'pro', clusterName: 'IT知识城制造专用生产集群', production: true
  })
})

test('CCloud connection validation forces read-only and strips passwords', () => {
  const result = validateConnectionInput({
    engine: 'ccloud',
    name: 'Demo dev',
    host: 'dev.mysql',
    database: 'demo_dev',
    password: 'must-never-be-stored',
    readOnly: false,
    ccloud: { repoPath: '/repos/demo', clusterId: 50, resourceId: 3395, resourceType: 'MySQL', env: 'dev', repoName: 'demo' }
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.connection.readOnly, true)
  assert.equal('password' in result.connection, false)
  assert.equal(result.connection.ccloud?.clusterId, 50)
  assert.equal(result.connection.ccloud?.resourceId, 3395)
  assert.equal(validateConnectionInput({ engine: 'ccloud', name: 'Bad' }).ok, false)
})

test('CCloudDriver supports both MySQL (unqualified anti-cross-DB) and PostgreSQL dialects for SQL quoting', async () => {
  const mysqlDriver = new CCloudDriver()
  assert.equal(
    mysqlDriver.tableSelectSql('demo', 't_area_room', 51, 2, {
      sort: [{ column: 'c_id', dir: 'desc' }],
      filters: [{ column: 'c_is_split', op: 'eq', value: '1' }]
    }),
    'SELECT * FROM `t_area_room` WHERE `c_is_split` = 1 ORDER BY `c_id` DESC LIMIT 51 OFFSET 2'
  )

  const pgDriver = new CCloudDriver()
  await pgDriver.connect({
    id: 'pg-ccloud',
    engine: 'ccloud',
    name: 'PG CCloud',
    readOnly: true,
    database: 'public',
    ccloud: { repoPath: '/repos/demo', clusterId: 50, resourceId: 99, resourceType: 'PostgreSQL', env: 'dev' }
  })
  assert.equal(
    pgDriver.tableSelectSql('public', 'orders', 50, 0, { sort: [{ column: 'id', dir: 'asc' }] }),
    'SELECT * FROM "public"."orders" ORDER BY "id" ASC LIMIT 50 OFFSET 0'
  )
  assert.equal(pgDriver.quoteIdent('my_col'), '"my_col"')
})

test('ccloudEnvs orders non-pro first and selectDefaultCCloudEnv never picks pro', () => {
  const candidates = mapCCloudConfig(sampleConfig, '/repos/demo', 'demo')
  assert.deepEqual(ccloudEnvs(candidates), ['test', 'dev', 'pro'])
  assert.equal(selectDefaultCCloudEnv(candidates), 'test')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env !== 'test')), 'dev')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env !== 'test' && c.env !== 'dev')), 'unknown')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env === 'pro')), 'unknown')
  assert.equal(selectDefaultCCloudEnv([]), 'unknown')
})

type CliCall = { args: string[]; cwd: string; at: number }

/** Installs a fake `ccloud-cli` via HOME so tests never touch the real CLI or its config. */
function installFakeCCloudCli(logPath: string, extra?: {
  bigLimitRows?: number
  failSchema?: string
  rejectCrossDb?: boolean
  truncateDdl?: boolean
  realDbName?: string
  observeByAppId?: Record<string, { dependencies?: unknown[]; fail?: boolean; delayMs?: number }>
}): () => void {
  const home = mkdtempSync(path.join(tmpdir(), 'db-studio-cli-home-'))
  const binDir = path.join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const script = path.join(binDir, 'ccloud-cli')
  const lines = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(process.env.CCLOUD_CLI_LOG, JSON.stringify({ args, cwd: process.cwd(), at: Date.now() }) + '\\n');",
    'const ascii = (headers, rows) => {',
    "  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));",
    "  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';",
    "  const line = (cells) => '|' + cells.map((c, i) => ' ' + String(c ?? '').padEnd(widths[i], ' ') + ' ').join('|') + '|';",
    "  return [sep, line(headers), sep, ...rows.map(line), sep].join('\\n');",
    '};',
    "if (args[0] === 'resource' && args[1] === 'query') {",
    "  const idx = args.indexOf('--raw-command');",
    "  const rawCmd = idx >= 0 ? args[idx + 1] : '';",
    // Simulate real ccloud-cli rejecting `--raw-command` values starting with `-`!
    "  if (rawCmd.startsWith('-')) { process.stderr.write('INVALID_ARGUMENT: unexpected flag ' + rawCmd); process.exit(2); }",
    '  const sql = rawCmd.trim();',
    `  const failSchema = ${JSON.stringify(extra?.failSchema ?? '')};`,
    `  const bigLimitRows = ${Number(extra?.bigLimitRows ?? 0)};`,
    `  const rejectCrossDb = ${Boolean(extra?.rejectCrossDb)};`,
    `  const truncateDdl = ${Boolean(extra?.truncateDdl)};`,
    `  const realDbName = ${JSON.stringify(extra?.realDbName ?? 'demo')};`,
    '  let result;',
    "  if (failSchema && sql.includes('`' + failSchema + '`')) {",
    "    process.stdout.write(JSON.stringify({ data: { querySuccess: false, message: 'Unknown database ' + failSchema } })); process.exit(0);",
    '  }',
    "  const resourceId = args[args.indexOf('--resource-id') + 1] || '';",
    '  const isPgResource = resourceId === "3396";',
    '  if (rejectCrossDb && !isPgResource && (/`[^`]+`\\.`[^`]+`/.test(sql) || /\\bINFORMATION_SCHEMA\\b/i.test(sql) || /^SHOW\\s+(?:FULL\\s+)?TABLES\\s+FROM\\b/i.test(sql))) {',
    "    process.stdout.write(JSON.stringify({ data: { querySuccess: false, message: '禁止跨库查询' } })); process.exit(0);",
    '  }',
    "  if (/^SELECT\\s+DATABASE\\(\\)/i.test(sql)) result = ascii(['DATABASE()'], [[realDbName]]);",
    "  else if (/^SHOW FULL TABLES/i.test(sql)) result = ascii(['Tables_in_' + realDbName, 'Table_type'], [['', 'BASE TABLE'], ['t_a', 'BASE TABLE'], ['v_summary', 'VIEW'], ['t_fail', 'BASE TABLE']]);",
    "  else if (/^SHOW TABLES/i.test(sql)) result = ascii(['Tables_in_' + realDbName], [['t_order_item'], ['t_payment_log']]);",
    "  else if (/^SHOW CREATE TABLE/i.test(sql)) {",
    "    const ddlText = truncateDdl ? 'CREATE TABLE `t_a` (\\\\n `id` bigint NOT NULL AUTO_INC' : 'CREATE TABLE `t_a` (`id` bigint NOT NULL PRIMARY KEY, `long_column_description_exceeds_sixty_characters` varchar(255)) ENGINE=InnoDB;';",
    "    result = ascii(['Table', 'Create Table'], [['t_a', ddlText]]);",
    '  }',
    "  else if (/^SHOW INDEX FROM/i.test(sql)) result = ascii(['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name', 'Sub_part', 'Index_type', 'Index_comment'], [['t_a', '0', 'PRIMARY', '1', 'id', 'NULL', 'BTREE', ''], ['t_a', '0', 'uk_name', '1', 'name', '32', 'BTREE', '唯一名称索引']]);",
    "  else if (/^(?:SHOW\\s+FULL\\s+COLUMNS\\s+FROM|DESCRIBE)\\s+/i.test(sql)) {",
    "    if (/t_fail/.test(sql)) { process.stdout.write(JSON.stringify({ data: { querySuccess: false, message: 'describe failed' } })); process.exit(0); }",
    "    result = ascii(['Field', 'Type', 'Collation', 'Null', 'Key', 'Default', 'Extra', 'Privileges', 'Comment'], [['id', 'bigint', 'NULL', 'NO', 'PRI', 'NULL', 'auto_increment', 'select', '主键ID'], ['name', 'varchar(64)', 'utf8mb4_general_ci', 'YES', 'UNI', '', '', 'select', '用户名称']]);",
    "  } else if (/FROM information_schema\\.schemata/i.test(sql)) result = ascii(['schema_name'], [['public'], ['analytics']]);",
    "  else if (/FROM information_schema\\.tables/i.test(sql)) result = ascii(['table_name', 'table_type'], [['orders', 'BASE TABLE'], ['v_orders', 'VIEW']]);",
    "  else if (/FROM information_schema\\.columns/i.test(sql)) result = ascii(['column_name', 'udt_name', 'data_type', 'is_nullable', 'column_default'], [['id', 'int8', 'bigint', 'NO', null]]);",
    "  else if (/FROM pg_index\\b/i.test(sql)) result = ascii(['column_name'], [['id']]);",
    "  else if (/FROM pg_indexes\\b/i.test(sql)) result = ascii(['indexname', 'indexdef'], [['orders_pkey', 'CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id)']]);",
    "  else if (/FROM pg_tables/i.test(sql)) result = ascii(['tablename'], [['t_order_item']]);",
    "  else if (bigLimitRows > 0 && /LIMIT 5000/i.test(sql)) {",
    "    const rows = Array.from({ length: bigLimitRows }, (_, i) => [String(i + 1)]);",
    "    result = ascii(['id'], rows);",
    "  } else if (/^(--|\\s*--)?[\\s\\S]*SELECT 1/i.test(sql)) result = ascii(['1'], [['1']]);",
    "  else result = ascii(['id', 'name'], [['1', 'Ada']]);",
    "  process.stdout.write(JSON.stringify({ data: { querySuccess: true, result } }));",
    '  process.exit(0);',
    '}',
    "if (args[0] === 'observe' && args[1] === 'dependencies') {",
    `  const observeMap = ${JSON.stringify(extra?.observeByAppId ?? {})};`,
    "  const appId = args[args.indexOf('--app-id') + 1] || '';",
    "  const clusterId = Number(args[args.indexOf('--cluster-id') + 1] || 0);",
    '  const spec = observeMap[appId] || { dependencies: [] };',
    '  const finish = () => {',
    '    if (spec.fail) { process.stderr.write("observe failed for " + appId); process.exit(1); }',
    '    process.stdout.write(JSON.stringify({ resource: "observe", action: "dependencies", data: { appId, clusterId, dependencies: spec.dependencies || [] } }));',
    '    process.exit(0);',
    '  };',
    '  if (spec.delayMs) setTimeout(finish, spec.delayMs); else finish();',
    '  return;',
    '}',
    "if (args[0] === 'config' && args[1] === 'init') {",
    "  process.stdout.write('ok'); process.exit(0);",
    '}',
    "process.stderr.write('unexpected cli args: ' + args.join(' '));",
    'process.exit(1);',
    ''
  ]
  writeFileSync(script, lines.join('\n'), 'utf8')
  chmodSync(script, 0o755)
  const prevHome = process.env.HOME
  const prevLog = process.env.CCLOUD_CLI_LOG
  process.env.HOME = home
  process.env.CCLOUD_CLI_LOG = logPath
  return () => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevLog === undefined) delete process.env.CCLOUD_CLI_LOG
    else process.env.CCLOUD_CLI_LOG = prevLog
    rmSync(home, { recursive: true, force: true })
  }
}

function cliCalls(logPath: string): CliCall[] {
  let text = ''
  try { text = readFileSync(logPath, 'utf8').trim() } catch { return [] }
  return text ? text.split('\n').map((line) => JSON.parse(line) as CliCall) : []
}

function callSql(call: CliCall): string {
  const idx = call.args.indexOf('--raw-command')
  return idx >= 0 ? (call.args[idx + 1] ?? '').trim() : ''
}

function ccloudConnectionInput(repoPath: string, overrides: Record<string, unknown> = {}) {
  return {
    engine: 'ccloud' as const,
    name: 'demo_fat',
    color: 'accent',
    readOnly: true,
    host: 'fat.mysql',
    database: 'demo',
    ccloud: {
      repoPath,
      clusterId: 51,
      resourceId: 4400,
      resourceType: 'PolarDB',
      env: 'test',
      repoName: 'demo'
    },
    ...overrides
  }
}

test('ccloudQuery handles leading -- comments safely and sets backendTruncated for LIMIT 5000', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-cmd-'))
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, { bigLimitRows: 1000 })
  try {
    // Leading `--` SQL comment must not fail CLI arg parsing!
    const commented = await ccloudQuery({
      repoPath: dir, clusterId: 50, resourceId: 3395, sql: '-- leading comment\nSELECT 1'
    })
    assert.deepEqual(commented.rows, [['1']])

    // LIMIT 5000 returning 1000 rows (backend cap) MUST report backendTruncated = true!
    const big = await ccloudQuery({
      repoPath: dir, clusterId: 50, resourceId: 3395, sql: 'SELECT id FROM t LIMIT 5000'
    })
    assert.equal(big.rows.length, 1000)
    assert.equal(big.backendTruncated, true)
  } finally {
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CCloudDriver handles wide DDL, PG dialect, empty-row listTables alignment and unqualified anti-cross-DB SQL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-drv-'))
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, { rejectCrossDb: true, realDbName: 'encloud' })
  try {
    const mysqlDrv = new CCloudDriver()
    await mysqlDrv.connect({
      id: 'c1', engine: 'ccloud', name: 'EN5主服务', readOnly: true, database: 'EN5主服务',
      ccloud: { repoPath: dir, clusterId: 50, resourceId: 54, resourceType: 'MySQL', env: 'test' }
    })
    // listTables uses unqualified SHOW FULL TABLES, resolves real DB from Tables_in_encloud, and preserves row alignment!
    const tables = await mysqlDrv.listTables('EN5主服务')
    assert.deepEqual(tables.map((t) => [t.schema, t.name, t.kind]), [
      ['encloud', 't_a', 'table'], ['encloud', 'v_summary', 'view'], ['encloud', 't_fail', 'table']
    ])
    assert.equal(mysqlDrv.resolvedDatabase(), 'encloud')
    assert.deepEqual(await mysqlDrv.listSchemas(), ['encloud'])
    // Describe, tableDetails, tableSelectSql, and ddl NEVER emit `schema`.`table` so CCloud never rejects with 禁止跨库查询!
    const cols = await mysqlDrv.describeTable('encloud', 't_a')
    assert.deepEqual(cols.map((c) => c.name), ['id', 'name'])
    const details = await mysqlDrv.tableDetails('encloud', 't_a')
    assert.equal(details.indexes[0].name, 'PRIMARY')
    const ddl = await mysqlDrv.ddl('encloud', 't_a')
    assert.match(ddl, /CREATE TABLE `t_a`/)

    // PostgreSQL CCloudDriver dialect end-to-end.
    const pgDrv = new CCloudDriver()
    await pgDrv.connect({
      id: 'c2', engine: 'ccloud', name: 'PG CCloud', readOnly: true, database: 'public',
      ccloud: { repoPath: dir, clusterId: 50, resourceId: 3396, resourceType: 'PostgreSQL', env: 'dev' }
    })
    assert.deepEqual(await pgDrv.listSchemas(), ['public', 'analytics'])
    assert.deepEqual((await pgDrv.listTables('public')).map((t) => [t.name, t.kind]), [
      ['orders', 'table'], ['v_orders', 'view']
    ])
    const pgCols = await pgDrv.describeTable('public', 'orders')
    assert.equal(pgCols[0].name, 'id')
    assert.equal(pgCols[0].key, 'PK')
    const pgDetails = await pgDrv.tableDetails('public', 'orders')
    assert.equal(pgDetails.indexes[0].name, 'orders_pkey')
    assert.equal(pgDetails.indexes[0].primary, true)
    assert.match(await pgDrv.ddl('public', 'orders'), /CREATE TABLE "public"\."orders"/)
  } finally {
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('L0/L1/L2/L3 smart recognition pipeline: config clues (no passwords), team cardinality and probe', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-smart-'))
  try {
    mkdirSync(path.join(dir, 'src', 'main', 'resources'), { recursive: true })
    mkdirSync(path.join(dir, 'src', 'main', 'java'), { recursive: true })
    writeFileSync(path.join(dir, 'src', 'main', 'resources', 'application-test.yml'), [
      'spring:',
      '  datasource:',
      '    url: jdbc:mysql://user:secret_pwd_do_not_leak@sr-test-mysql-9.sr.cvte.cn:3306/billing_core_fat?useSSL=false',
      '    password: another_secret_value'
    ].join('\n'), 'utf8')
    writeFileSync(path.join(dir, 'src', 'main', 'java', 'OrderEntity.java'), [
      '@TableName("t_order_item")',
      'public class OrderEntity {}'
    ].join('\n'), 'utf8')

    // L1 config clues extract ONLY host & database, NEVER password!
    const clues = await scanLocalConfigClues(dir)
    assert.equal(clues.length, 1)
    assert.deepEqual(clues[0].hosts, ['sr-test-mysql-9.sr.cvte.cn'])
    assert.deepEqual(clues[0].databases, ['billing_core_fat'])
    assert.equal(JSON.stringify(clues).includes('secret_pwd_do_not_leak'), false)
    assert.equal(JSON.stringify(clues).includes('another_secret_value'), false)

    // L3 repo table extraction finds @TableName
    const repoTables = await extractRepoTableNames(dir)
    assert.deepEqual(repoTables, ['t_order_item'])

    // L2 team cardinality: 40 DBs in huge public team should NOT flood recommended!
    const hugeTeamDbs = Array.from({ length: 40 }, (_, i) => ({
      clusterId: 50, resourceId: 2000 + i, resourceType: 'MySQL',
      name: `unrelated_svc_${i}_dev`, masterHost: `mysql-dev-${i}.internal`, teamId: 'huge-public-team'
    }))
    const cfg: CCloudRepoConfig = {
      version: 1,
      apps: [{ appName: 'billing-service', projectName: 'billing', clusterId: 50, envType: 'fat', teamId: 'huge-public-team' }],
      buildTemplates: [{ name: 'billing-invoice-build' }],
      clusters: [{ id: 50, name: '测试集群' }],
      resources: {
        MySQL: [
          ...hugeTeamDbs,
          { clusterId: 50, resourceId: 101, resourceType: 'MySQL', name: 'billing_core_fat', masterHost: 'sr-test-mysql-9.sr.cvte.cn', teamId: 'huge-public-team' },
          { clusterId: 50, resourceId: 102, resourceType: 'MySQL', name: 'invoice_ledger_dev', desc: '账单系统核心库', masterHost: 'mysql-dev-1.internal', teamId: 'huge-public-team' },
          { clusterId: 50, resourceId: 103, resourceType: 'MySQL', name: 'legacy_prev_fat', masterHost: 'mysql-test-2.internal', teamId: 'huge-public-team' }
        ]
      }
    }

    const result = buildCCloudEnvironmentGroups(cfg, 'billing-service', dir, {
      configClues: clues,
      history: [{ clusterId: 50, resourceId: 103, name: 'legacy_prev_fat', env: 'test', at: Date.now() }]
    })
    // Only the 3 genuinely linked DBs (L0 history, L1 config clue, L2 name/template match) are recommended; 40 public-team DBs stay in others!
    assert.deepEqual(result.recommended.map((r) => [r.item.name, r.tier]), [
      ['legacy_prev_fat', 'L0'],
      ['billing_core_fat', 'L1'],
      ['invoice_ledger_dev', 'L2']
    ])
    assert.equal(result.others.length, 40)
    assert.match((result.recommended[0].reasons ?? []).join(' '), /上次使用/)
    assert.match((result.recommended[1].reasons ?? []).join(' '), /配置命中/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('path security boundary rejects explicit paths outside workspace.list / project.list', async () => {
  const main = await loadBundle()
  const allowedDir = mkdtempSync(path.join(tmpdir(), 'db-studio-allowed-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'db-studio-outside-'))
  writeCCloudConfigYaml(allowedDir, sampleConfig)
  writeCCloudConfigYaml(outsideDir, sampleConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-1', branch: 'main', displayName: 'allowed', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'main', project: 'allowed-repo', path: allowedDir, branch: 'main', hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const okCfg = await worker.request('db.ccloud.config', { path: allowedDir })
    assert.equal(okCfg.error, undefined)
    assert.equal(okCfg.name, 'allowed-repo')

    for (const method of ['db.ccloud.config', 'db.ccloud.init', 'db.ccloud.resolve', 'db.ccloud.probe'] as const) {
      const res = await worker.request(method, { path: outsideDir })
      assert.match(res.error ?? '', /拒绝访问/)
    }
  } finally {
    await worker.deactivate()
    rmSync(allowedDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('db.ccloud.projects parses local .ccloud.yml with 0 CLI spawns, surfaces parse errors, merges worktrees and preserves user edits on dedupe', async () => {
  const main = await loadBundle()
  const mainDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-main-'))
  const wtOne = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-wt1-'))
  const wtTwo = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-wt2-'))
  const brokenDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-broken-'))
  for (const dir of [mainDir, wtOne, wtTwo]) writeCCloudConfigYaml(dir, sampleConfig)
  writeFileSync(path.join(brokenDir, '.ccloud.yml'), 'apps:\n\tbad_tab: 1\n', 'utf8')

  const logPath = path.join(mainDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-one', branch: 'xiaosenho/razorbill', displayName: 'razorbill', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-one', kind: 'worktree', name: 'razorbill', branch: 'xiaosenho/razorbill', path: wtOne, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-two', kind: 'worktree', name: 'review-db-studio', branch: 'xiaosenho/review-db-studio', path: wtTwo, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-main', kind: 'worktree', name: 'main', branch: 'main', path: mainDir, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-broken', kind: 'worktree', name: 'feat', branch: 'feat', project: 'broken-repo', path: brokenDir, hostId: 'local' }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [{ id: 'proj-orca', name: 'orca-db-studio', kind: 'git', hostId: 'local', path: mainDir }]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const answer = await worker.request('db.ccloud.projects')
    // Zero subprocess spawns when listing projects!
    assert.equal(cliCalls(logPath).length, 0)
    assert.equal(answer.projects.length, 2)

    const merged = answer.projects[0]
    assert.equal(merged.id, 'ws-one')
    assert.equal(merged.name, 'orca-db-studio')
    assert.equal(merged.branch, 'xiaosenho/razorbill')
    assert.deepEqual(merged.branches?.sort(), ['main', 'xiaosenho/razorbill', 'xiaosenho/review-db-studio'])

    // Broken `.ccloud.yml` is surfaced with an explicit error instead of silently vanishing.
    const broken = answer.projects[1]
    assert.equal(broken.name, 'broken-repo')
    assert.match(broken.error ?? '', /YAML parse error/)

    // CCloud connection save + dedupe reuse preserves user's name/group/color/pinned!
    const first = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(wtOne, { name: 'Initial Name', pinned: false }),
      workspaceId: 'ws-one'
    })
    assert.equal(first.ok, true)
    if (!first.ok) return
    const before = cliCalls(logPath).length
    const reused = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(wtOne, { name: 'Custom Alias', group: 'My Group', color: 'success', pinned: true }),
      workspaceId: 'ws-one'
    })
    assert.equal(reused.ok, true)
    if (reused.ok) {
      assert.equal(reused.reused, true)
      assert.equal(reused.connection.id, first.connection.id)
      assert.equal(reused.connection.name, 'Custom Alias')
      assert.equal(reused.connection.group, 'My Group')
      assert.equal(reused.connection.color, 'success')
      assert.equal(reused.connection.pinned, true)
    }
    assert.equal(cliCalls(logPath).length, before) // no extra ping on reuse
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    for (const dir of [mainDir, wtOne, wtTwo, brokenDir]) rmSync(dir, { recursive: true, force: true })
  }
})

test('CCloud lazy table describe populates both db.table and db.tableMeta columns, and db.ccloud.probe verifies tables', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-lazy-'))
  writeCCloudConfigYaml(dir, sampleConfig)
  mkdirSync(path.join(dir, 'src'), { recursive: true })
  writeFileSync(path.join(dir, 'src', 'schema.sql'), 'CREATE TABLE t_order_item (id BIGINT PRIMARY KEY);', 'utf8')
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-lazy', branch: 'dev', displayName: 'demo', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-lazy', kind: 'worktree', name: 'dev', project: 'demo', path: dir, branch: 'dev', hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(dir, { database: 'demo' })
    })
    assert.equal(saved.ok, true)
    const before = cliCalls(logPath).length

    const schema = await worker.request('db.schema')
    assert.equal(schema.ok, true)
    if (!schema.ok) return
    assert.deepEqual(schema.tables.map((t) => t.name), ['t_a', 'v_summary', 't_fail'])
    assert.equal(schema.tables.every((t) => t.columns.length === 0), true)
    assert.equal(cliCalls(logPath).slice(before).map(callSql).some((sql) => /^DESCRIBE/i.test(sql)), false)

    // db.tableMeta lazily fetches columns for CCloud so sidebar "字段" & SQL autocomplete populate!
    const meta = await worker.request('db.tableMeta', { schema: 'demo', table: 't_a' })
    assert.equal(meta.ok, true)
    if (meta.ok) {
      assert.equal(meta.details.indexes[0].name, 'PRIMARY')
      assert.deepEqual(meta.details.columns?.map((c) => c.name), ['id', 'name'])
    }

    // Subsequent db.table reuses cached columns without extra DESCRIBE call.
    const describeBefore = cliCalls(logPath).map(callSql).filter((sql) => /^DESCRIBE/i.test(sql)).length
    const rows = await worker.request('db.table', { schema: 'demo', table: 't_a', limit: 10 })
    assert.equal(rows.ok, true)
    if (rows.ok) assert.deepEqual(rows.result.columnInfos?.map((c) => c.name), ['id', 'name'])
    const describeAfter = cliCalls(logPath).map(callSql).filter((sql) => /^DESCRIBE/i.test(sql)).length
    assert.equal(describeAfter, describeBefore)

    // L3 on-demand read-only probe matches repo table `t_order_item` against non-pro candidates!
    const probe = await worker.request('db.ccloud.probe', { workspaceId: 'ws-lazy', env: 'non-pro', maxCandidates: 2 })
    assert.equal(probe.ok, true)
    assert.ok(probe.probed > 0)
    assert.equal(probe.matches[0].matchedTables.includes('t_order_item'), true)

    // Subsequent config load reflects the L3 match & L0 history!
    const refreshed = await worker.request('db.ccloud.config', { workspaceId: 'ws-lazy' })
    assert.equal(refreshed.recommended?.[0].tier, 'L0')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace.changed deduplicates same-workspace terminal events, debounces switches and isolates workbench state', async () => {
  const main = await loadBundle()
  const firstDir = mkdtempSync(path.join(tmpdir(), 'db-studio-switch-a-'))
  const secondDir = mkdtempSync(path.join(tmpdir(), 'db-studio-switch-b-'))
  writeCCloudYaml(firstDir, ['dev', 'pro'])
  writeCCloudConfigYaml(secondDir, {
    version: 1,
    apps: [
      { clusterId: 50, envType: 'fat', projectName: 'second-project', appName: 'second-server' },
      { clusterId: 101, envType: 'pro', projectName: 'second-project', appName: 'second-server' }
    ],
    clusters: [{ id: 50, name: 'IT测试集群' }, { id: 101, name: '阿里云新集群' }],
    resources: {
      MySQL: [
        { clusterId: 50, resourceId: 5510, resourceType: 'MySQL', name: 'second_fat', masterHost: 'second.fat.mysql' },
        { clusterId: 101, resourceId: 5511, resourceType: 'MySQL', name: 'second_pro', masterHost: 'second.pro.mysql' }
      ]
    }
  })

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-a', branch: 'xiaosenho/dev', displayName: 'dev-branch', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-a', kind: 'worktree', name: 'dev-branch', branch: 'xiaosenho/dev', path: firstDir, projectId: 'p-a', hostId: 'local' },
          { id: 'ws-b', kind: 'worktree', name: 'fat-branch', branch: 'xiaosenho/fat', path: secondDir, projectId: 'p-b', hostId: null }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [
          { id: 'p-a', name: 'first-project', kind: 'git', hostId: 'local', path: firstDir },
          { id: 'p-b', name: 'second-project', kind: 'git', hostId: 'local', path: secondDir }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host, events: ['workspace.changed', 'workspace.created', 'workspace.removed'] })
  try {
    // 1. Initial context subscription does NOT emit db.workspaceChanged.
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-a', branch: 'xiaosenho/dev', displayName: 'dev-branch', terminals: [{ id: 't1' }] }
    })
    // 2. Repeated terminal updates in the SAME workspace are deduplicated completely (0 posts, 0 host calls!).
    const callsBefore = host.calls.length
    for (let i = 0; i < 10; i++) {
      await worker.emit('workspace.changed', {
        context: { workspaceId: 'ws-a', branch: 'xiaosenho/dev', displayName: 'dev-branch', terminals: [{ id: `t${i}` }] }
      })
    }
    await new Promise((r) => setTimeout(r, 120))
    assert.equal(worker.posts.length, 0)
    assert.equal(host.calls.length, callsBefore)

    // 3. Real switch to ws-b emits ONE debounced db.workspaceChanged without writing .dbstudio on disk.
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-b', branch: 'xiaosenho/fat', displayName: 'fat-branch', terminals: [] }
    })
    await new Promise((r) => setTimeout(r, 120))
    const posts = worker.posts.filter((item) => item.event === 'db.workspaceChanged')
    assert.equal(posts.length, 1)
    assert.equal((posts[0].payload as { workspaceId?: string }).workspaceId, 'ws-b')

    // 4. db.workspace.state returns fast local-parsed config with minimal host calls.
    const state = await worker.request('db.workspace.state', { workspaceId: 'ws-b' })
    assert.equal(state.workspaceId, 'ws-b')
    assert.equal(state.ccloudConfig.name, 'second-project')
    assert.equal(state.ccloudConfig.env, 'test')
    assert.equal(state.ccloudConfig.resources.some((r) => r.name === 'second_fat'), true)

    // 5. Workbench tabs are isolated per workspaceId.
    await worker.request('db.workbench.save', {
      workspaceId: 'ws-a',
      file: { version: 1, tabs: [{ id: 'q1', kind: 'query', title: 'A', connectionId: null, sql: 'SELECT 111;' }], activeTabId: 'q1' }
    })
    await worker.request('db.workbench.save', {
      workspaceId: 'ws-b',
      file: { version: 1, tabs: [{ id: 'q2', kind: 'query', title: 'B', connectionId: null, sql: 'SELECT 222;' }], activeTabId: 'q2' }
    })
    const loadedA = await worker.request('db.workbench.load', { workspaceId: 'ws-a' })
    const loadedB = await worker.request('db.workbench.load', { workspaceId: 'ws-b' })
    assert.equal((loadedA.file as { tabs: Array<{ sql: string }> }).tabs[0].sql, 'SELECT 111;')
    assert.equal((loadedB.file as { tabs: Array<{ sql: string }> }).tabs[0].sql, 'SELECT 222;')
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    for (const dir of [firstDir, secondDir]) rmSync(dir, { recursive: true, force: true })
  }
})

test('db.ccloud.resolve reuses smart recognition engine and never auto-selects production', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-resolve-'))
  writeCCloudConfigYaml(dir, {
    version: 1,
    apps: [
      { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-dev', clusterId: 50, envType: 'dev' },
      { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-fat', clusterId: 51, envType: 'fat' },
      { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-pro', clusterId: 101, envType: 'pro' }
    ],
    clusters: [{ id: 50, name: '内网集群' }, { id: 51, name: 'IT测试集群' }, { id: 101, name: '阿里云新集群' }],
    resources: {
      MySQL: [
        { clusterId: 50, resourceId: 4895, resourceType: 'MySQL', name: 'mf_easygraph', masterHost: 'mysql-dev-6.paas.cvtecs.com', teamId: 'team-dev' },
        { clusterId: 50, resourceId: 4713, resourceType: 'MySQL', name: 'ai_devops', masterHost: 'sr-dev-mysql8-master-2.sr.cvte.cn', teamId: 'team-dev' },
        { clusterId: 51, resourceId: 5510, resourceType: 'MySQL', name: 'mf_easygraph', masterHost: 'mysql-fat-6.paas.cvtecs.com', teamId: 'team-fat' },
        { clusterId: 101, resourceId: 16918, resourceType: 'PolarDB', name: 'mf_easygraph', masterHost: 'seewo-dataverse-org-rwsplit.rwlb.rds.aliyuncs.com', teamId: 'team-pro' }
      ]
    }
  })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-easygraph', branch: 'xiaosenho/dev', displayName: 'dev', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-easygraph', kind: 'worktree', name: 'dev', branch: 'xiaosenho/dev', path: dir, projectId: 'p-easygraph', hostId: 'local' }]
      },
      'project.list': {
        truncated: false,
        projects: [{ id: 'p-easygraph', name: 'seewo-easygraph', kind: 'git', hostId: 'local', path: dir }]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const dev = await worker.request('db.ccloud.resolve')
    assert.equal(dev.name, 'seewo-easygraph')
    assert.equal(dev.env, 'dev')
    assert.equal(dev.primaryDatabase?.item.name, 'mf_easygraph')
    assert.equal(dev.primaryDatabase?.item.resourceId, 4895)
    assert.equal(dev.primaryDatabase?.item.production, false)

    host.respond('workspace.readContext', { workspaceId: 'ws-easygraph', branch: 'xiaosenho/fat', displayName: 'fat', terminals: [] })
    const fat = await worker.request('db.ccloud.resolve')
    assert.equal(fat.env, 'test')
    assert.equal(fat.primaryDatabase?.item.resourceId, 5510)

    host.respond('workspace.readContext', { workspaceId: 'ws-easygraph', branch: 'main', displayName: 'main', terminals: [] })
    const mainBranch = await worker.request('db.ccloud.resolve')
    assert.notEqual(mainBranch.env, 'pro')
    assert.equal(mainBranch.primaryDatabase?.item.production, false)

    // Only production resources exist -> primaryDatabase MUST be null!
    writeCCloudConfigYaml(dir, {
      version: 1,
      apps: [{ clusterId: 101, envType: 'pro', projectName: '希沃智图', appName: '希沃智图-后端' }],
      clusters: [{ id: 101, name: '阿里云新集群' }],
      resources: { MySQL: [{ clusterId: 101, resourceId: 16918, resourceType: 'MySQL', name: 'mf_easygraph_pro' }] }
    })
    const proOnly = await worker.request('db.ccloud.resolve')
    assert.equal(proOnly.primaryDatabase, null)
    assert.equal(proOnly.envs.includes('pro'), true)
  } finally {
    await worker.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deriveCCloudEnvFromBranch covers dev/test/uat/pro branches safely', () => {
  assert.equal(deriveCCloudEnvFromBranch('xiaosenho/dev'), 'dev')
  assert.equal(deriveCCloudEnvFromBranch('xiaosenho/fat'), 'test')
  assert.equal(deriveCCloudEnvFromBranch('release/uat'), 'uat')
  assert.equal(deriveCCloudEnvFromBranch('main'), 'pro')
  assert.equal(deriveCCloudEnvFromBranch('feature/unknown'), undefined)
})

test('CCloud worker resolves Chinese display names (EN5主服务 -> encloud), avoids 禁止跨库查询, reconstructs truncated DDL and cleanly deletes CCloud connections', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-strict-'))
  const logPath = path.join(dir, 'cli-calls.log')
  writeCCloudYaml(dir, ['test'])
  const restoreCli = installFakeCCloudCli(logPath, {
    rejectCrossDb: true,
    truncateDdl: true,
    realDbName: 'encloud'
  })
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-strict', branch: 'feat/test', displayName: 'test', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [{ id: 'ws-strict', kind: 'worktree', name: 'test', project: 'encloud-cbank', path: dir, branch: 'feat/test', hostId: 'local' }]
      },
      'project.list': { truncated: false, projects: [] }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    // Save a legacy/display-named CCloud connection whose database field was set to "EN5主服务"
    const saved = await worker.request('db.connections.save', {
      workspaceId: 'ws-strict',
      connection: ccloudConnectionInput(dir, { name: 'EN5主服务', database: 'EN5主服务' })
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const connId = saved.connection.id

    // db.schema resolves real bound DB "encloud" instead of failing with Unknown database 'EN5主服务'!
    const schema = await worker.request('db.schema', { connectionId: connId })
    assert.equal(schema.ok, true)
    if (!schema.ok) return
    assert.deepEqual(schema.schemas, ['encloud'])
    assert.equal(schema.activeSchema, 'encloud')
    assert.equal(schema.tables[0].schema, 'encloud')

    // db.tableMeta, db.table, and db.ddl ALL succeed under strict anti-cross-DB CCloud gateway!
    const meta = await worker.request('db.tableMeta', { connectionId: connId, schema: 'encloud', table: 't_a' })
    assert.equal(meta.ok, true)
    if (meta.ok) {
      assert.deepEqual(meta.details.columns?.map((c) => c.name), ['id', 'name'])
      assert.deepEqual(meta.details.indexes.map((i) => i.name), ['PRIMARY', 'uk_name'])
    }

    const tableRes = await worker.request('db.table', { connectionId: connId, schema: 'encloud', table: 't_a', limit: 5 })
    assert.equal(tableRes.ok, true)
    if (tableRes.ok) assert.deepEqual(tableRes.result.rows, [['1', 'Ada']])

    // When SHOW CREATE TABLE is truncated by CCloud CLI, ddl() reconstructs full CREATE TABLE via DESCRIBE + SHOW INDEX!
    const ddl = await worker.request('db.ddl', { connectionId: connId, schema: 'encloud', table: 't_a' })
    assert.equal(ddl.ok, true)
    if (ddl.ok) {
      assert.match(ddl.ddl, /CREATE TABLE `t_a`/)
      assert.match(ddl.ddl, /`id` bigint NOT NULL AUTO_INCREMENT/)
      assert.match(ddl.ddl, /PRIMARY KEY \(`id`\)/)
      assert.match(ddl.ddl, /UNIQUE KEY `uk_name` \(`name`\)/)
    }

    // Manual cross-DB SQL from user gets clear hint preserving "禁止跨库查询"
    const crossErr = await worker.request('db.query', { connectionId: connId, sql: 'SELECT * FROM `other_db`.`t_a` LIMIT 1' })
    assert.equal(crossErr.ok, false)
    if (!crossErr.ok) {
      assert.match(crossErr.error, /禁止跨库查询/)
      assert.match(crossErr.error, /请勿加库名前缀/)
    }

    // Pin a DB, then delete the CCloud connection: must be gone from list, workspace state & pinned DBs, and NEVER resurrected!
    await worker.request('db.pinnedDatabases.toggle', { key: `${connId}:encloud` })
    const deleted = await worker.request('db.connections.delete', { id: connId })
    assert.equal(deleted.connections.length, 0)
    assert.equal(deleted.activeId, null)

    const wsState = await worker.request('db.workspace.state', { workspaceId: 'ws-strict' })
    assert.equal(wsState.connections.length, 0)
    assert.equal(wsState.workspaceActiveConnectionId, null)
    const pinnedAfter = await worker.request('db.pinnedDatabases.list')
    assert.equal(pinnedAfter.keys.length, 0)

    // Sidebar UI exposes remove-connection button for CCloud rows as well!
    const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
    assert.match(appSrc, /data-act="remove-connection"/)
    assert.equal(/connection\.engine === 'ccloud' \? '' : .*remove-connection/.test(appSrc), false)
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('APM observe dependencies: host+db precision match, shared-host isolation, mixed-cluster env calibration, TTL cache, abort & cold fallback', async () => {
  // 1. Host normalization & app selection unit checks
  assert.equal(normalizeHostName('MYSQL://Encloud-Test.CVTE.CN:3472/resource_library'), 'encloud-test.cvte.cn')
  assert.equal(normalizeHostName('encloud-test.cvte.cn:3306'), 'encloud-test.cvte.cn')

  const sampleApps = [
    { appId: 'a-pro', appName: 'cbank-provider', clusterId: 101, envType: 'pro', envName: 'pro' },
    { appId: 'a-fatone', appName: 'cbank-provider-test', clusterId: 50, envType: 'fat', envName: 'fatone' },
    { appId: 'a-fat', appName: 'cbank-provider-test', clusterId: 50, envType: 'fat', envName: 'fat' },
    { appId: 'a-api', appName: 'cbank-api-test', clusterId: 50, envType: 'fat', envName: 'fat' },
    { appId: 'a-dev', appName: 'cbank-provider-test', clusterId: 50, envType: 'dev', envName: 'dev' }
  ]
  const nonProSelected = selectAppsForObserve(sampleApps, 'non-pro', 3)
  assert.equal(nonProSelected.some((a) => a.appId === 'a-pro'), false)
  // Canonical `fat` provider beats `fatone` and appears before api/dev
  assert.equal(nonProSelected[0].appId, 'a-fat')
  assert.equal(selectAppsForObserve(sampleApps, 'all', 10).some((a) => a.appId === 'a-pro'), true)

  // 2. Exact host+db matching vs shared host sibling isolation & mixed-cluster env calibration
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-observe-'))
  const logPath = path.join(dir, 'cli-calls.log')
  const cbankLikeConfig: CCloudRepoConfig = {
    version: 1,
    apps: [
      { appId: 'app-fat-provider', appName: 'encloud-courseware-bank-dubbo-provider-test', clusterId: 50, envType: 'fat', envName: 'fat', projectName: 'EN-cloud-cbank', teamId: 't-shared' },
      { appId: 'app-pro-provider', appName: 'encloud-courseware-bank-dubbo-provider', clusterId: 101, envType: 'pro', envName: 'pro', projectName: 'EN-CBank', teamId: 't-pro' },
      { appId: 'app-cold-api', appName: 'encloud-courseware-bank-api_test', clusterId: 50, envType: 'fat', envName: 'fat', projectName: 'EN-cloud-cbank', teamId: 't-shared' },
      { appId: 'app-broken', appName: 'encloud-edge-broken', clusterId: 50, psdcloudId: 9, envType: 'dev', envName: 'dev', projectName: 'EN-cloud-cbank', teamId: 't-shared' }
    ],
    clusters: [
      { id: 50, name: '内网混合集群' },
      { id: 101, name: '阿里云集群' }
    ],
    resources: {
      MySQL: [
        // Sibling DB on the EXACT SAME masterHost must NOT falsely match when dep.db === 'resource_library'!
        { clusterId: 50, resourceId: 2140, resourceType: 'MySQL', name: 'en_cw_test', identity: 'en_cw_test', masterHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com', teamId: 't-shared' },
        // Target FAT DB on shared host (with ambiguous env before runtime calibration)
        { clusterId: 50, resourceId: 3142, resourceType: 'MySQL', name: 'resource_library', identity: 'resource_library', masterHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com', slaveHost: 'encloud-test-mysql-ap-5472.ot1.gz.paas.cvtecs.com', teamId: 't-shared' },
        // Target PRO DB on cluster 101 whose hostname lacks rds.aliyuncs.com (env calibrated to pro by runtime dep!)
        { clusterId: 101, resourceId: 3680, resourceType: 'MySQL', name: 'resource_library', identity: 'resource_library', masterHost: 'encloud-resource-library-mysql-master-3561.op2.hz.paas.cvtecs.com', teamId: 't-pro' },
        // Host-only slaveHost match candidate (when dep.db is omitted)
        { clusterId: 50, resourceId: 9999, resourceType: 'MySQL', name: 'aux_read_db', masterHost: 'aux-master.internal', readHost: 'aux-ro.internal', teamId: 't-shared' }
      ]
    }
  }
  writeCCloudConfigYaml(dir, cbankLikeConfig)

  const restoreCli = installFakeCCloudCli(logPath, {
    observeByAppId: {
      'app-fat-provider': {
        dependencies: [
          { callTypeName: 'DUBBO', calleeHost: 'some-dubbo-uid', db: null },
          { callTypeName: 'REDIS', calleeHost: 'encloud-test-mysql-master-3472.ot1.gz.paas.cvtecs.com', db: 'resource_library' },
          {
            callTypeName: 'MYSQL',
            calleeHost: 'ENCLOUD-TEST-MYSQL-MASTER-3472.OT1.GZ.PAAS.CVTECS.COM:3472',
            db: 'resource_library',
            calleeMetadata: { port: 3472, db: 'resource_library', clusterId: 50 }
          },
          {
            callTypeName: 'MYSQL',
            calleeHost: 'aux-ro.internal',
            db: ''
          }
        ]
      },
      'app-pro-provider': {
        dependencies: [
          {
            callTypeName: 'MYSQL',
            calleeHost: 'encloud-resource-library-mysql-master-3561.op2.hz.paas.cvtecs.com',
            db: 'resource_library',
            calleeMetadata: { port: 3561, db: 'resource_library', clusterId: 101 }
          }
        ]
      },
      'app-cold-api': { dependencies: [] },
      'app-broken': { fail: true }
    }
  })

  try {
    clearCCloudObserveCache(dir)
    const first = await discoverCCloudRuntimeDependencies(dir, cbankLikeConfig, { env: 'all', concurrency: 2 })
    assert.equal(first.queriedApps, 4)
    assert.equal(first.fromCache, false)
    assert.equal(first.dependencies.length, 3)

    // Verify psdcloudId was forwarded for app-broken and broken/cold apps did NOT throw!
    const brokenCall = cliCalls(logPath).find((c) => c.args.includes('app-broken'))
    assert.ok(brokenCall?.args.includes('--psdcloud-id'))

    // Second call within TTL hits cache with ZERO new CLI calls!
    const callsBeforeCache = cliCalls(logPath).length
    const second = await discoverCCloudRuntimeDependencies(dir, cbankLikeConfig, { env: 'all' })
    assert.equal(second.fromCache, true)
    assert.equal(cliCalls(logPath).length, callsBeforeCache)

    // Ranking puts resource_library (3142) at #1 non-pro with tier=runtime; sibling en_cw_test is NOT tier=runtime!
    const grouped = buildCCloudEnvironmentGroups(cbankLikeConfig, 'encloud-cbank', dir, { runtimeDeps: first.dependencies })
    assert.equal(grouped.recommended[0].item.resourceId, 3142)
    assert.equal(grouped.recommended[0].tier, 'runtime')
    assert.equal(grouped.recommended[0].item.env, 'test')
    assert.equal(grouped.recommended[0].item.envSource, 'runtime')
    assert.match(grouped.recommended[0].reasons?.[0] ?? '', /运行态依赖 · encloud-courseware-bank-dubbo-provider-test \(fat\) · resource_library/)

    // Sibling en_cw_test on SAME masterHost MUST NOT be matched as runtime!
    const sibling = [...grouped.recommended, ...grouped.others].find((r) => r.item.resourceId === 2140)
    assert.notEqual(sibling?.tier, 'runtime')

    // Host-only readHost match works when dep.db is empty
    const aux = grouped.recommended.find((r) => r.item.resourceId === 9999)
    assert.equal(aux?.tier, 'runtime')

    // PRO resource_library (3680) calibrated to production=true, env=pro!
    const proLib = grouped.recommended.find((r) => r.item.resourceId === 3680)
    assert.equal(proLib?.tier, 'runtime')
    assert.equal(proLib?.item.env, 'pro')
    assert.equal(proLib?.item.production, true)
    assert.equal(proLib?.item.envSource, 'runtime')

    // AbortSignal stops observe cleanly without spawning more calls
    const ac = new AbortController()
    ac.abort()
    clearCCloudObserveCache(dir)
    const callsBeforeAbort = cliCalls(logPath).length
    const aborted = await discoverCCloudRuntimeDependencies(dir, cbankLikeConfig, { env: 'non-pro', signal: ac.signal })
    assert.equal(aborted.dependencies.length, 0)
    assert.equal(cliCalls(logPath).length, callsBeforeAbort)

    // End-to-end worker test: db.ccloud.config does 0 CLI calls; db.ccloud.observe enriches and caches!
    const main = await loadBundle()
    const host = mockHost({
      results: {
        'workspace.readContext': { workspaceId: 'ws-obs', branch: 'feat/cbank', displayName: 'cbank', terminals: [] },
        'workspace.list': {
          truncated: false,
          workspaces: [{ id: 'ws-obs', kind: 'worktree', name: 'cbank', project: 'encloud-cbank', path: dir, branch: 'feat/cbank', hostId: 'local' }]
        },
        'project.list': { truncated: false, projects: [] }
      }
    })
    const worker = await mountWorker(main, { host })
    try {
      const cliBeforeConfig = cliCalls(logPath).length
      const fastCfg = await worker.request('db.ccloud.config', { workspaceId: 'ws-obs', path: dir })
      assert.equal(cliCalls(logPath).length, cliBeforeConfig)
      assert.equal(fastCfg.error, undefined)

      const observed = await worker.request('db.ccloud.observe', { workspaceId: 'ws-obs', path: dir, env: 'non-pro' })
      assert.equal(observed.error, undefined)
      assert.equal(observed.recommended?.[0].item.name, 'resource_library')
      assert.equal(observed.recommended?.[0].tier, 'runtime')
      assert.ok((observed.observeMeta?.matchedCount ?? 0) >= 1)
    } finally {
      await worker.deactivate()
    }
  } finally {
    clearCCloudObserveCache(dir)
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})
