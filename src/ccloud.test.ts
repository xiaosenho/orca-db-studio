import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assertCCloudReadOnlyStatement,
  buildCCloudEnvironmentGroups,
  ccloudEnvs,
  ccloudQuery,
  deriveCCloudEnv,
  deriveCCloudEnvFromBranch,
  mapCCloudConfig,
  parseAsciiTable,
  selectDefaultCCloudEnv
} from './ccloud'
import { validateConnectionInput } from './connections'
import { CCloudDriver } from './drivers/ccloud'
import { loadBundle } from './bundle'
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

function asciiTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)))
  const sep = '+' + widths.map((width) => '-'.repeat(width + 2)).join('+') + '+'
  const line = (cells: string[]) =>
    '|' + cells.map((cell, index) => ` ${String(cell ?? '').padEnd(widths[index], ' ')} `).join('|') + '|'
  return [sep, line(headers), sep, ...rows.map(line), sep].join('\n')
}

test('parseAsciiTable parses real quick-query output, pads and NULL cells', () => {
  const ok = parseAsciiTable('+----+\n| ok |\n+----+\n| 1  |\n+----+')
  assert.deepEqual(ok, { columns: ['ok'], rows: [['1']] })

  const describe = parseAsciiTable(asciiTable(
    ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'],
    [
      ['c_id', 'bigint', 'NO', 'PRI', 'NULL', 'auto_increment'],
      ['c_note', 'varchar', 'YES', '', '', '']
    ]
  ))
  assert.equal(describe?.columns.length, 6)
  assert.deepEqual(describe?.rows[0], ['c_id', 'bigint', 'NO', 'PRI', null, 'auto_increment'])
  assert.deepEqual(describe?.rows[1], ['c_note', 'varchar', 'YES', '', '', ''])

  const tables = parseAsciiTable(asciiTable(
    ['Tables_in_demo'],
    [['t_area_room'], ['t_device_room']]
  ))
  assert.deepEqual(tables, {
    columns: ['Tables_in_demo'],
    rows: [['t_area_room'], ['t_device_room']]
  })

  assert.equal(parseAsciiTable(''), null)
  assert.equal(parseAsciiTable('not a table'), null)
})

test('assertCCloudReadOnlyStatement allows single reads and rejects writes or non-read keywords', () => {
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
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t INTO OUTFILE "/tmp/x"'
  ]) {
    assert.throws(() => assertCCloudReadOnlyStatement(sql), /Read-only|CCloud|single|not allowed|reject/i)
  }
})

test('mapCCloudConfig and deriveCCloudEnv map apps/clusters to SQL candidates', () => {
  assert.deepEqual(deriveCCloudEnv(sampleConfig, 50), { env: 'dev', clusterName: '内网集群', production: false })
  assert.deepEqual(deriveCCloudEnv(sampleConfig, 51), { env: 'test', clusterName: 'IT测试集群', production: false })
  assert.deepEqual(deriveCCloudEnv(sampleConfig, 101), { env: 'pro', clusterName: '阿里云新集群', production: true })
  assert.deepEqual(deriveCCloudEnv({ clusters: [{ id: 9, name: 'IT知识城制造专用生产集群' }] }, 9), {
    env: 'pro', clusterName: 'IT知识城制造专用生产集群', production: true
  })

  const candidates = mapCCloudConfig(sampleConfig, '/repos/demo', 'demo')
  assert.equal(candidates.length, 3)
  assert.deepEqual(candidates.map((c) => [c.name, c.env, c.production]), [
    ['demo_pro', 'pro', true],
    ['demo_fat', 'test', false],
    ['demo_dev', 'dev', false]
  ])
  assert.equal(candidates[0].psdcloudId, 77)
  assert.equal(candidates[0].clusterName, '阿里云新集群')
  assert.equal(candidates[2].masterHost, 'dev.mysql')
  assert.equal(candidates.some((c) => c.resourceType === 'Redis'), false)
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

test('CCloudDriver builds read-only paged table SQL with filter and sort', () => {
  const driver = new CCloudDriver()
  assert.equal(
    driver.tableSelectSql('demo', 't_area_room', 51, 2, {
      sort: [{ column: 'c_id', dir: 'desc' }],
      filters: [{ column: 'c_is_split', op: 'eq', value: '1' }]
    }),
    'SELECT * FROM `demo`.`t_area_room` WHERE `c_is_split` = 1 ORDER BY `c_id` DESC LIMIT 51 OFFSET 2'
  )
})

test('ccloudEnvs and selectDefaultCCloudEnv resolve auto to test, then dev, never pro', () => {
  const candidates = mapCCloudConfig(sampleConfig, '/repos/demo', 'demo')
  assert.deepEqual(ccloudEnvs(candidates), ['pro', 'test', 'dev'])
  assert.equal(selectDefaultCCloudEnv(candidates), 'test')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env !== 'test')), 'dev')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env !== 'test' && c.env !== 'dev')), 'unknown')
  assert.equal(selectDefaultCCloudEnv(candidates.filter((c) => c.env === 'pro')), 'unknown')
  assert.equal(selectDefaultCCloudEnv([]), 'unknown')
})

const emptyCCloudConfig: CCloudRepoConfig = {
  version: 1,
  apps: [],
  clusters: [{ id: 50, name: '内网集群' }],
  resources: {}
}

const redisOnlyCCloudConfig: CCloudRepoConfig = {
  version: 1,
  apps: [{ clusterId: 50, envType: 'fat', envName: 'fat' }],
  clusters: [{ id: 50, name: 'IT测试集群' }],
  resources: {
    Redis: [{ clusterId: 50, resourceId: 9001, resourceType: 'Redis', name: 'demo_cache', masterHost: 'redis.internal' }]
  }
}

/** Overrides the fake CLI's `config show` answer for a specific directory. */
function writeCCloudCliConfig(dir: string, config: CCloudRepoConfig): void {
  writeFileSync(path.join(dir, '.ccloud-cli-config.json'), JSON.stringify(config), 'utf8')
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
}

test('db.ccloud.config reads only the opened project, returns auto test env and saves a normal read-only connection', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-'))
  const otherDir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-other-'))
  writeFileSync(path.join(dir, '.ccloud.yml'), [
    'version: 1',
    'apps:',
    '  - clusterId: 50',
    '    envType: fat',
    '    appName: seewo-demo-server',
    '  - clusterId: 51',
    '    envType: dev',
    '  - clusterId: 101',
    '    envType: pro',
    'clusters:',
    '  - id: 50',
    '    name: IT测试集群',
    '  - id: 51',
    '    name: 内网集群',
    '  - id: 101',
    '    name: 阿里云新集群',
    'resources:',
    '  MySQL:',
    '    - clusterId: 50',
    '      resourceId: 3395',
    '      resourceType: MySQL',
    '      name: demo_fat',
    '      masterHost: fat.mysql',
    '    - clusterId: 51',
    '      resourceId: 4400',
    '      resourceType: MySQL',
    '      name: demo_dev',
    '      masterHost: dev.mysql',
    '    - clusterId: 101',
    '      resourceId: 8801',
    '      resourceType: MySQL',
    '      name: demo_pro',
    '      masterHost: pro.mysql',
    '      psdcloudId: 77',
    '  Redis:',
    '    - clusterId: 50',
    '      resourceId: 9001',
    '      resourceType: Redis',
    '      name: demo_cache',
    '      masterHost: redis.internal',
    ''
  ].join('\n'))
  writeCCloudYaml(otherDir, ['dev'])
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-focus', branch: 'main', displayName: 'demo', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-focus', kind: 'worktree', name: 'demo', path: dir, branch: 'main', hostId: 'local' },
          { id: 'ws-other', kind: 'worktree', name: 'other', path: otherDir, branch: 'main', hostId: null },
          { id: 'ws-remote', kind: 'worktree', name: 'remote', path: '/tmp/remote', branch: 'main', hostId: 'ssh:srv' }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const config = await worker.request('db.ccloud.config', { workspaceId: 'ws-focus' })
    assert.equal(config.path, path.resolve(dir))
    assert.equal(config.name, 'demo')
    assert.equal(config.error, undefined)
    assert.equal(config.env, 'test')
    assert.deepEqual(config.envs, ['pro', 'test', 'dev'])
    assert.deepEqual(config.appNames, ['seewo-demo-server'])
    assert.deepEqual(config.resources.map((c) => [c.name, c.env, c.production]), [
      ['demo_pro', 'pro', true],
      ['demo_fat', 'test', false],
      ['demo_dev', 'dev', false]
    ])
    assert.equal(config.resources[1].resourceType, 'MySQL')
    assert.equal(config.resources[0].psdcloudId, 77)
    assert.equal(config.resources.some((c) => c.resourceType === 'Redis'), false)
    // Only the focused local project's config was read; project.list supplies its real name.
    assert.equal(host.callsOf('project.list').length, 1)
    assert.equal(host.callsOf('workspace.list').length, 1)

    const testResource = config.resources.find((c) => c.env === config.env)!
    const saved = await worker.request('db.connections.save', {
      connection: {
        engine: 'ccloud',
        name: testResource.name,
        group: 'CCloud · test',
        color: 'accent',
        readOnly: true,
        host: testResource.masterHost,
        database: testResource.name,
        ccloud: {
          repoPath: config.path,
          clusterId: testResource.clusterId,
          resourceId: testResource.resourceId,
          resourceType: testResource.resourceType,
          env: config.env,
          repoName: config.name
        }
      }
    })
    assert.equal(saved.ok, true)
    if (saved.ok) {
      assert.equal(saved.connection.engine, 'ccloud')
      assert.equal(saved.connection.readOnly, true)
      assert.equal('password' in saved.connection, false)
      assert.equal(saved.connection.ccloud?.env, 'test')
      assert.equal(saved.connection.ccloud?.clusterId, 50)
      assert.equal(saved.connection.ccloud?.resourceId, 3395)
      const list = await worker.request('db.connections.list')
      assert.equal(list.activeId, saved.connection.id)
    }

    const rejected = await worker.request('db.query', { sql: 'DELETE FROM t_area_room' })
    assert.equal(rejected.ok, false)
    if (!rejected.ok) assert.match(rejected.error, /Read-only/i)

    // Missing .ccloud.yml reports the explicit init hint.
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'db-studio-ccloud-empty-'))
    host.respond('workspace.readContext', { workspaceId: 'ws-empty', branch: 'main', displayName: 'empty', terminals: [] })
    host.respond('workspace.list', {
      truncated: false,
      workspaces: [
        { id: 'ws-focus', kind: 'worktree', name: 'demo', path: dir, branch: 'main', hostId: 'local' },
        { id: 'ws-other', kind: 'worktree', name: 'other', path: otherDir, branch: 'main', hostId: null },
        { id: 'ws-empty', kind: 'worktree', name: 'empty', path: emptyDir, branch: 'main', hostId: 'local' }
      ]
    })
    const missing = await worker.request('db.ccloud.config', { workspaceId: 'ws-empty' })
    assert.equal(missing.path, path.resolve(emptyDir))
    assert.deepEqual(missing.resources, [])
    assert.deepEqual(missing.envs, [])
    assert.match(missing.error ?? '', /\.ccloud\.yml/)
    rmSync(emptyDir, { recursive: true, force: true })

    // Auto falls back to dev when no test resources exist.
    writeCCloudYaml(otherDir, ['dev', 'pro'])
    host.respond('workspace.readContext', { workspaceId: 'ws-other', branch: 'main', displayName: 'other', terminals: [] })
    const devOnly = await worker.request('db.ccloud.config', { workspaceId: 'ws-other' })
    assert.equal(devOnly.path, path.resolve(otherDir))
    assert.equal(devOnly.env, 'dev')
    assert.deepEqual(devOnly.envs, ['pro', 'dev'])

    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    rmSync(dir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
  }
})

type CliCall = { args: string[]; cwd: string; at: number }

/** Installs a fake `ccloud-cli` via HOME so tests never touch the real CLI or its config. */
function installFakeCCloudCli(logPath: string, config: CCloudRepoConfig): () => void {
  const home = mkdtempSync(path.join(tmpdir(), 'db-studio-cli-home-'))
  const binDir = path.join(home, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const script = path.join(binDir, 'ccloud-cli')
  const lines = [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    "fs.appendFileSync(process.env.CCLOUD_CLI_LOG, JSON.stringify({ args, cwd: process.cwd(), at: Date.now() }) + '\\n');",
    `const config = ${JSON.stringify(config)};`,
    'const ascii = (headers, rows) => {',
    "  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));",
    "  const sep = '+' + widths.map((w) => '-'.repeat(w + 2)).join('+') + '+';",
    "  const line = (cells) => '|' + cells.map((c, i) => ' ' + String(c ?? '').padEnd(widths[i], ' ') + ' ').join('|') + '|';",
    "  return [sep, line(headers), sep, ...rows.map(line), sep].join('\\n');",
    '};',
    "if (args[0] === 'config' && args[1] === 'show') {",
    "  const perDir = require('node:path').join(process.cwd(), '.ccloud-cli-config.json');",
    "  const shown = fs.existsSync(perDir) ? JSON.parse(fs.readFileSync(perDir, 'utf8')) : config;",
    "  process.stdout.write(JSON.stringify(shown)); process.exit(0);",
    "}",
    "if (args[0] === 'resource' && args[1] === 'query') {",
    "  const idx = args.indexOf('--raw-command');",
    "  const sql = idx >= 0 ? args[idx + 1] : '';",
    '  let result;',
    "  if (/^SHOW (FULL )?TABLES/i.test(sql)) result = ascii(['Tables_in_demo'], [['t_a'], ['t_b'], ['t_fail']]);",
    "  else if (/^DESCRIBE /i.test(sql)) {",
    "    if (/t_fail/.test(sql)) { process.stdout.write(JSON.stringify({ data: { querySuccess: false, message: 'describe failed' } })); process.exit(0); }",
    "    result = ascii(['Field', 'Type', 'Null', 'Key', 'Default', 'Extra'], [['id', 'bigint', 'NO', 'PRI', 'NULL', ''], ['name', 'varchar(64)', 'YES', '', '', '']]);",
    "  } else if (/^SELECT 1/i.test(sql)) result = ascii(['1'], [['1']]);",
    "  else result = ascii(['id', 'name'], [['1', 'Ada']]);",
    "  process.stdout.write(JSON.stringify({ data: { querySuccess: true, result } }));",
    '  process.exit(0);',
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
  return idx >= 0 ? call.args[idx + 1] ?? '' : ''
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

test('resolveOpenedProject never falls back to local[0] when context is empty or unmatched', async () => {
  const main = await loadBundle()
  const wrongDir = mkdtempSync(path.join(tmpdir(), 'db-studio-wrong-'))
  const focusedDir = mkdtempSync(path.join(tmpdir(), 'db-studio-focused-'))
  writeFileSync(path.join(wrongDir, '.ccloud.yml'), 'version: 1\n', 'utf8')
  writeCCloudCliConfig(wrongDir, emptyCCloudConfig)
  const logPath = path.join(wrongDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, emptyCCloudConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'missing-ws', branch: 'main', displayName: 'missing', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-wrong', kind: 'worktree', name: 'encloud-cbank', path: wrongDir, branch: 'main', hostId: 'local' },
          { id: 'ws-focused', kind: 'worktree', name: 'focused', path: focusedDir, branch: 'main', hostId: null }
        ]
      },
      'project.list': { projects: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const unmatched = await worker.request('db.ccloud.config', undefined)
    assert.equal(unmatched.path, '')
    assert.match(unmatched.error ?? '', /未找到当前打开的本地项目/)
    assert.deepEqual(unmatched.resources, [])

    host.respond('workspace.readContext', { workspaceId: '', branch: 'main', displayName: '', terminals: [] })
    const empty = await worker.request('db.ccloud.config', {})
    assert.equal(empty.path, '')
    assert.match(empty.error ?? '', /未找到当前打开的本地项目/)

    // Empty `.ccloud.yml` (apps: [], resources: {}) is excluded from the projects list.
    const projects = await worker.request('db.ccloud.projects', undefined)
    assert.deepEqual(projects.projects, [])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(wrongDir, { recursive: true, force: true })
    rmSync(focusedDir, { recursive: true, force: true })
  }
})

test('db.ccloud.projects lists focused project first with SQL resources and db.ccloud.config loads the chosen path only', async () => {
  const main = await loadBundle()
  const focusDir = mkdtempSync(path.join(tmpdir(), 'db-studio-focus-'))
  const otherDir = mkdtempSync(path.join(tmpdir(), 'db-studio-other-'))
  const emptyDir = mkdtempSync(path.join(tmpdir(), 'db-studio-empty-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'db-studio-outside-'))
  writeCCloudYaml(focusDir, ['fat', 'pro'])
  writeCCloudYaml(otherDir, ['dev', 'pro'])
  writeCCloudYaml(outsideDir, ['fat', 'pro'])
  writeFileSync(path.join(emptyDir, '.ccloud.yml'), 'version: 1\napps: []\nresources: {}\n', 'utf8')
  writeCCloudCliConfig(emptyDir, emptyCCloudConfig)
  const logPath = path.join(focusDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-focus', branch: 'main', displayName: 'focus', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-other', kind: 'worktree', name: 'other', path: otherDir, branch: 'main', hostId: null },
          { id: 'ws-focus', kind: 'worktree', name: 'focus', path: focusDir, branch: 'main', hostId: 'local' },
          { id: 'ws-empty', kind: 'worktree', name: 'empty', path: emptyDir, branch: 'main', hostId: 'local' },
          { id: 'ws-remote', kind: 'worktree', name: 'remote', path: '/tmp/remote', branch: 'main', hostId: 'ssh:srv' }
        ]
      },
      'project.list': { projects: [], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const projects = await worker.request('db.ccloud.projects', { workspaceId: 'ws-focus' })
    assert.deepEqual(projects.projects.map((item) => item.id), ['ws-focus', 'ws-other'])
    assert.equal(projects.projects[0].path, path.resolve(focusDir))
    assert.equal(projects.projects[0].name, 'focus') // focused workspace displayName
    assert.equal(projects.projects[1].name, path.basename(otherDir)) // never the branch name 'other'
    // Listing projects reads `.ccloud.yml` of each local project with a config, skipping empty ones.
    const listingCalls = cliCalls(logPath)
    assert.equal(listingCalls.length, 3)
    assert.deepEqual(new Set(listingCalls.map((call) => call.cwd)), new Set([
      realpathSync(focusDir), realpathSync(otherDir), realpathSync(emptyDir)
    ]))
    assert.equal(listingCalls.every((call) => call.args.join(' ') === 'config show'), true)

    const before = cliCalls(logPath).length
    const chosen = await worker.request('db.ccloud.config', { workspaceId: 'ws-other', path: otherDir })
    assert.equal(chosen.path, path.resolve(otherDir))
    assert.equal(chosen.name, path.basename(otherDir))
    assert.equal(chosen.env, 'test') // sampleConfig has a fat/test resource; auto never picks pro
    assert.equal(chosen.envs.includes('pro'), true)
    assert.equal(chosen.resources.filter((item) => item.env === chosen.env).length, 1)
    const calls = cliCalls(logPath).slice(before)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].args, ['config', 'show'])
    assert.equal(calls[0].cwd, realpathSync(otherDir))

    // Explicit path outside workspace.list still resolves with its basename.
    const byPath = await worker.request('db.ccloud.config', { path: outsideDir })
    assert.equal(byPath.name, path.basename(outsideDir))
    assert.equal(cliCalls(logPath).length, before + 2)
    assert.equal(cliCalls(logPath)[before + 1].cwd, realpathSync(outsideDir))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(focusDir, { recursive: true, force: true })
    rmSync(otherDir, { recursive: true, force: true })
    rmSync(emptyDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})

test('db.ccloud.projects gathers local project.list paths, dedupes and filters empty or non-SQL configs', async () => {
  const main = await loadBundle()
  const focusDir = mkdtempSync(path.join(tmpdir(), 'db-studio-focus-empty-'))
  const wsSqlDir = mkdtempSync(path.join(tmpdir(), 'db-studio-ws-sql-'))
  const projSqlDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-sql-'))
  const projEmptyDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-empty-'))
  const projRedisDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-redis-'))
  const projUndefinedHostDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-undef-'))
  const projRemoteDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-remote-'))
  const projNoYamlDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-noyaml-'))

  const yaml = 'version: 1\napps: []\nresources: {}\n'
  for (const dir of [focusDir, wsSqlDir, projSqlDir, projEmptyDir, projRedisDir, projUndefinedHostDir, projRemoteDir, projNoYamlDir]) {
    writeFileSync(path.join(dir, '.ccloud.yml'), yaml, 'utf8')
  }
  rmSync(path.join(projNoYamlDir, '.ccloud.yml'))
  writeCCloudCliConfig(focusDir, emptyCCloudConfig)
  writeCCloudCliConfig(wsSqlDir, sampleConfig)
  writeCCloudCliConfig(projSqlDir, sampleConfig)
  writeCCloudCliConfig(projEmptyDir, emptyCCloudConfig)
  writeCCloudCliConfig(projRedisDir, redisOnlyCCloudConfig)
  writeCCloudCliConfig(projUndefinedHostDir, sampleConfig)
  writeCCloudCliConfig(projRemoteDir, sampleConfig)
  writeCCloudCliConfig(projNoYamlDir, sampleConfig)

  const logPath = path.join(wsSqlDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, emptyCCloudConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-focus', branch: 'main', displayName: 'empty-cbank', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-focus', kind: 'worktree', name: 'encloud-cbank', path: focusDir, branch: 'main', hostId: 'local' },
          { id: 'ws-sql', kind: 'worktree', name: 'sql-workspace', path: wsSqlDir, branch: 'main', hostId: null }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [
          { id: 'proj-sql', name: 'seewo-ifpd-basic-services', kind: 'git', hostId: 'local', path: projSqlDir },
          { id: 'proj-dupe', name: 'duplicate-workspace', kind: 'git', hostId: 'local', path: `${wsSqlDir}/.` },
          { id: 'proj-empty', name: 'zhike', kind: 'git', hostId: 'local', path: projEmptyDir },
          { id: 'proj-redis', name: 'redis-only', kind: 'git', hostId: 'local', path: projRedisDir },
          { id: 'proj-undef', name: 'seewo-easygraph', kind: 'git', hostId: null, path: projUndefinedHostDir },
          { id: 'proj-remote', name: 'remote-repo', kind: 'git', hostId: 'ssh:srv', path: projRemoteDir },
          { id: 'proj-noyaml', name: 'no-yaml', kind: 'git', hostId: 'local', path: projNoYamlDir }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const projects = await worker.request('db.ccloud.projects', { workspaceId: 'ws-focus' })
    assert.deepEqual(projects.projects.map((item) => item.id), [
      'project:proj-dupe', 'project:proj-sql', 'project:proj-undef'
    ])
    assert.equal(projects.projects[0].name, 'duplicate-workspace') // real project name from project.list
    assert.equal(projects.projects[0].branch, 'main') // branch is only a secondary hint
    assert.equal(projects.projects[1].name, 'seewo-ifpd-basic-services')
    assert.equal(projects.projects[1].path, path.resolve(projSqlDir))

    const calls = cliCalls(logPath)
    assert.equal(calls.every((call) => call.args.join(' ') === 'config show'), true)
    const readDirs = new Set(calls.map((call) => call.cwd))
    assert.equal(readDirs.has(realpathSync(projRemoteDir)), false)
    assert.equal(readDirs.has(realpathSync(projNoYamlDir)), false)
    for (const dir of [focusDir, wsSqlDir, projSqlDir, projEmptyDir, projRedisDir, projUndefinedHostDir]) {
      assert.equal(readDirs.has(realpathSync(dir)), true, `expected config show in ${dir}`)
    }

    // A project known only via project.list can be opened from the chosen path.
    const chosen = await worker.request('db.ccloud.config', {
      workspaceId: projects.projects[1].id, path: projects.projects[1].path
    })
    assert.equal(chosen.path, path.resolve(projSqlDir))
    assert.equal(chosen.name, 'seewo-ifpd-basic-services')
    assert.equal(chosen.env, 'test')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    for (const dir of [focusDir, wsSqlDir, projSqlDir, projEmptyDir, projRedisDir, projUndefinedHostDir, projRemoteDir, projNoYamlDir]) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('db.connections.save reuses an existing CCloud connection without duplicates or a CLI ping', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-dedupe-'))
  writeCCloudYaml(dir, ['fat', 'pro'])
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  try {
    const first = await worker.request('db.connections.save', { connection: ccloudConnectionInput(dir) })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.equal(first.reused, undefined)
    assert.equal(cliCalls(logPath).length, 1)
    assert.equal(callSql(cliCalls(logPath)[0]), 'SELECT 1')

    const second = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(`${dir}/.`, { name: 'renamed-demo' })
    })
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.equal(second.reused, true)
    assert.equal(second.connection.id, first.connection.id)
    assert.equal(cliCalls(logPath).length, 1) // no SELECT 1 ping on reuse

    const list = await worker.request('db.connections.list')
    assert.equal(list.connections.length, 1)
    assert.equal(list.activeId, first.connection.id)
    assert.equal(worker.posts.length, 2)
    assert.equal(worker.posts[1].event, 'db.changed')

    const different = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(dir, { ccloud: { ...ccloudConnectionInput(dir).ccloud, resourceId: 4401 } })
    })
    assert.equal(different.ok, true)
    if (different.ok) assert.equal(different.reused, undefined)
    assert.equal((await worker.request('db.connections.list')).connections.length, 2)
    assert.equal(cliCalls(logPath).length, 2)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CCloud schema load lists tables without DESCRIBE and db.table describes only the clicked table', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-lazy-'))
  writeCCloudYaml(dir, ['fat', 'pro'])
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  try {
    const saved = await worker.request('db.connections.save', {
      connection: ccloudConnectionInput(dir, { database: 'demo' })
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    const before = cliCalls(logPath).length // includes the initial SELECT 1 ping

    const schema = await worker.request('db.schema')
    assert.equal(schema.ok, true)
    if (!schema.ok) return
    assert.deepEqual(schema.tables.map((item) => item.name), ['t_a', 't_b', 't_fail'])
    assert.equal(schema.tables.every((item) => item.columns.length === 0), true)
    const schemaCalls = cliCalls(logPath).slice(before).map(callSql)
    assert.equal(schemaCalls.some((call) => /^DESCRIBE/.test(call)), false)
    assert.equal(schemaCalls.some((call) => /^SHOW (FULL )?TABLES/.test(call)), true)

    const first = await worker.request('db.table', { schema: 'demo', table: 't_a', limit: 10 })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.deepEqual(first.result.columnTypes, ['bigint', 'varchar(64)'])
    const describeCalls = () => cliCalls(logPath).map(callSql).filter((call) => /^DESCRIBE/.test(call))
    assert.deepEqual(describeCalls(), ['DESCRIBE `demo`.`t_a`'])

    // Second click reuses the cached columns; no extra DESCRIBE call.
    const again = await worker.request('db.table', { schema: 'demo', table: 't_a', limit: 10 })
    assert.equal(again.ok, true)
    assert.deepEqual(describeCalls(), ['DESCRIBE `demo`.`t_a`'])

    // Failed DESCRIBE for another table is best-effort: data still loads.
    const failedDescribe = await worker.request('db.table', { schema: 'demo', table: 't_fail', limit: 10 })
    assert.equal(failedDescribe.ok, true)
    if (failedDescribe.ok) assert.equal(failedDescribe.result.columnTypes?.length ?? 0, 0)

    const other = await worker.request('db.table', { schema: 'demo', table: 't_b', limit: 10 })
    assert.equal(other.ok, true)
    assert.equal(describeCalls().length, 3) // t_a, t_fail, t_b; one each
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ccloudQuery serializes CLI invocations with spacing to avoid bursts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-queue-'))
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  try {
    await Promise.all([1, 2, 3].map((n) => ccloudQuery({
      repoPath: dir, clusterId: 51, resourceId: 4400, sql: `SELECT ${n}`
    })))
    const calls = cliCalls(logPath)
    assert.equal(calls.length, 3)
    assert.ok(calls[1].at - calls[0].at >= 120, `gap ${calls[1].at - calls[0].at}ms`)
    assert.ok(calls[2].at - calls[1].at >= 120, `gap ${calls[2].at - calls[1].at}ms`)
  } finally {
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('project naming uses project.list/displayName/basename and merges worktrees with branch hints', async () => {
  const main = await loadBundle()
  const mainDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-main-'))
  const wtOne = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-wt1-'))
  const wtTwo = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-wt2-'))
  const plainDir = mkdtempSync(path.join(tmpdir(), 'db-studio-proj-plain-'))
  for (const dir of [mainDir, wtOne, wtTwo, plainDir]) {
    writeCCloudYaml(dir, ['dev', 'fat', 'pro'])
    writeCCloudCliConfig(dir, sampleConfig)
  }
  const logPath = path.join(mainDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-one', branch: 'xiaosenho/razorbill', displayName: 'razorbill', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-one', kind: 'worktree', name: 'razorbill', branch: 'xiaosenho/razorbill', path: wtOne, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-two', kind: 'worktree', name: 'review-db-studio', branch: 'xiaosenho/review-db-studio', path: wtTwo, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-main', kind: 'worktree', name: 'main', branch: 'main', path: mainDir, projectId: 'proj-orca', hostId: 'local' },
          { id: 'ws-plain', kind: 'worktree', name: 'feature-x', branch: 'feature-x', path: plainDir, hostId: null }
        ]
      },
      'project.list': {
        truncated: false,
        projects: [
          { id: 'proj-orca', name: 'orca-db-studio', kind: 'git', hostId: 'local', path: mainDir }
        ]
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const answer = await worker.request('db.ccloud.projects')
    assert.equal(answer.projects.length, 2)
    const merged = answer.projects[0]
    assert.equal(merged.id, 'ws-one') // focused worktree stays default-selectable
    assert.equal(merged.name, 'orca-db-studio') // real project name wins over branch/displayName
    assert.equal(merged.path, path.resolve(wtOne))
    assert.equal(merged.projectId, 'proj-orca')
    assert.equal(merged.branch, 'xiaosenho/razorbill')
    assert.deepEqual(merged.branches?.sort(), ['main', 'xiaosenho/razorbill', 'xiaosenho/review-db-studio'])
    assert.equal(merged.name.includes('razorbill'), false)
    assert.equal(answer.projects[1].name, path.basename(plainDir)) // basename fallback, never branch 'feature-x'

    // resolveOpenedProject uses the same naming chain.
    const config = await worker.request('db.ccloud.config', { workspaceId: 'ws-one' })
    assert.equal(config.name, 'orca-db-studio')
    const byPath = await worker.request('db.ccloud.config', { workspaceId: 'ws-plain', path: plainDir })
    assert.equal(byPath.name, path.basename(plainDir))
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    for (const dir of [mainDir, wtOne, wtTwo, plainDir]) rmSync(dir, { recursive: true, force: true })
  }
})

test('workspace.changed auto-refreshes CCloud config/projects, active view and workbench path', async () => {
  const main = await loadBundle()
  const firstDir = mkdtempSync(path.join(tmpdir(), 'db-studio-switch-a-'))
  const secondDir = mkdtempSync(path.join(tmpdir(), 'db-studio-switch-b-'))
  writeCCloudYaml(firstDir, ['dev', 'pro'])
  writeCCloudYaml(secondDir, ['fat', 'pro'])
  writeCCloudCliConfig(firstDir, sampleConfig)
  writeCCloudCliConfig(secondDir, {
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
  const logPath = path.join(firstDir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, sampleConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-a', branch: 'xiaosenho/dev', displayName: 'dev-branch-name', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-a', kind: 'worktree', name: 'dev-branch-name', branch: 'xiaosenho/dev', path: firstDir, projectId: 'p-a', hostId: 'local' },
          { id: 'ws-b', kind: 'worktree', name: 'fat-branch-name', branch: 'xiaosenho/fat', path: secondDir, projectId: 'p-b', hostId: null }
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
    // Initial context subscription does not post a spurious change.
    assert.equal(worker.posts.length, 0)
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-b', branch: 'xiaosenho/fat', displayName: 'fat-branch-name', terminals: [] }
    })
    const post = worker.posts.find((item) => item.event === 'db.workspaceChanged')
    assert.ok(post, 'expected db.workspaceChanged post')
    assert.equal((post.payload as { workspaceId?: string }).workspaceId, 'ws-b')
    assert.equal((post.payload as { branch?: string }).branch, 'xiaosenho/fat')
    const workbenchPath = (post.payload as { workbenchPath?: string }).workbenchPath
    assert.ok(workbenchPath?.endsWith(path.join('.orca', 'db-studio', 'workbench.dbstudio')))
    assert.equal(readFileSync(workbenchPath!, 'utf8').includes('"tabs"'), true)
    assert.equal(workbenchPath!.startsWith(path.resolve(secondDir)), true)

    const state = await worker.request('db.workspace.state', { workspaceId: 'ws-b' })
    assert.equal(state.workspaceId, 'ws-b')
    assert.equal(state.ccloudConfig.path, path.resolve(secondDir))
    assert.equal(state.ccloudConfig.name, 'second-project')
    assert.equal(state.ccloudConfig.env, 'test') // fat branch -> test env
    assert.equal(state.ccloudConfig.resources.some((item) => item.name === 'second_fat'), true)
    assert.equal(state.ccloudProjects.some((item) => item.name === 'second-project'), true)
    assert.equal(state.ccloudProjects.some((item) => item.name === 'first-project'), true)

    // Bounded CLI usage: config show is called at most once per distinct project path during the switch.
    const calls = cliCalls(logPath)
    assert.equal(calls.every((call) => call.args.join(' ') === 'config show'), true)
    assert.ok(new Set(calls.map((call) => call.cwd)).size <= 2)
    assert.equal(calls.filter((call) => call.cwd === realpathSync(secondDir)).length, 1)

    // workspace.created / workspace.removed invalidate the cached state.
    const before = cliCalls(logPath).length
    await worker.emit('workspace.created', { workspaceId: 'ws-new', workspaceListId: 'ws-new', kind: 'worktree', path: secondDir, branch: 'xiaosenho/fat' })
    await worker.request('db.workspace.state', { workspaceId: 'ws-b' })
    assert.ok(cliCalls(logPath).length > before)
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    for (const dir of [firstDir, secondDir]) rmSync(dir, { recursive: true, force: true })
  }
})

const teamConfig: CCloudRepoConfig = {
  version: 1,
  apps: [
    { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-dev', clusterId: 50, envType: 'dev', envName: 'dev' },
    { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-fat', clusterId: 51, envType: 'fat', envName: 'fat' },
    { appName: '希沃智图-后端', projectName: '希沃智图', teamId: 'team-pro', clusterId: 101, envType: 'pro', envName: 'pro' },
    { appName: '别的团队-后端', projectName: '别的团队', teamId: 'team-dev', clusterId: 50, envType: 'dev', envName: 'dev' }
  ],
  clusters: [
    { id: 50, name: '内网集群' },
    { id: 51, name: 'IT测试集群' },
    { id: 101, name: '阿里云新集群' }
  ],
  resources: {
    MySQL: [
      { clusterId: 50, resourceId: 4895, resourceType: 'MySQL', name: 'mf_easygraph', identity: 'mf_easygraph', masterHost: 'mysql-dev-6.paas.cvtecs.com', teamId: 'team-dev' },
      { clusterId: 50, resourceId: 4713, resourceType: 'MySQL', name: 'ai_devops', identity: 'ai_devops', masterHost: 'sr-dev-mysql8-master-2.sr.cvte.cn', teamId: 'team-dev' },
      { clusterId: 51, resourceId: 5510, resourceType: 'MySQL', name: 'mf_easygraph', identity: 'mf_easygraph', masterHost: 'mysql-fat-6.paas.cvtecs.com', teamId: 'team-fat' },
      { clusterId: 51, resourceId: 5511, resourceType: 'MySQL', name: 'other_team_fat', identity: 'other_team_fat', masterHost: 'fat-other.mysql', teamId: 'team-fat' },
      { clusterId: 101, resourceId: 16918, resourceType: 'PolarDB', name: 'mf_easygraph', identity: 'mf_easygraph', masterHost: 'seewo-dataverse-org-rwsplit.rwlb.rds.aliyuncs.com', teamId: 'team-pro' }
    ]
  }
}

test('deriveCCloudEnvFromBranch and selectDefaultCCloudEnv never auto-select production', () => {
  assert.equal(deriveCCloudEnvFromBranch('xiaosenho/dev'), 'dev')
  assert.equal(deriveCCloudEnvFromBranch('feature/dev-login'), 'dev')
  assert.equal(deriveCCloudEnvFromBranch('xiaosenho/fat'), 'test')
  assert.equal(deriveCCloudEnvFromBranch('test/foo'), 'test')
  assert.equal(deriveCCloudEnvFromBranch('main'), 'pro')
  assert.equal(deriveCCloudEnvFromBranch('release/pro'), 'pro')
  assert.equal(deriveCCloudEnvFromBranch('feature/unknown'), undefined)

  const resources = mapCCloudConfig(teamConfig, '/repos/seewo-easygraph', 'seewo-easygraph')
  assert.equal(selectDefaultCCloudEnv(resources, 'xiaosenho/dev'), 'dev')
  assert.equal(selectDefaultCCloudEnv(resources, 'xiaosenho/fat'), 'test')
  assert.equal(selectDefaultCCloudEnv(resources, 'main'), 'test') // never pro
  assert.equal(selectDefaultCCloudEnv(resources, 'release/pro'), 'test') // never pro
  assert.equal(selectDefaultCCloudEnv(resources.filter((r) => r.env === 'pro'), 'main'), 'unknown')
})

test('buildCCloudEnvironmentGroups links resources by (teamId, clusterId) and name similarity', () => {
  const { environments, resources } = buildCCloudEnvironmentGroups(teamConfig, 'seewo-easygraph', '/repos/seewo-easygraph')
  assert.deepEqual(environments.map((group) => group.env), ['pro', 'test', 'dev'])
  const dev = environments.find((group) => group.env === 'dev')!
  assert.deepEqual(dev.projectDatabases.map((entry) => entry.item.name), ['mf_easygraph'])
  assert.deepEqual(dev.otherResources.map((entry) => entry.item.name), ['ai_devops'])
  assert.equal(dev.projectDatabases[0].related, true)
  assert.equal(dev.otherResources[0].related, false)
  const test = environments.find((group) => group.env === 'test')!
  assert.deepEqual(test.projectDatabases.map((entry) => entry.item.name), ['mf_easygraph'])
  assert.deepEqual(test.otherResources.map((entry) => entry.item.name), ['other_team_fat'])
  const pro = environments.find((group) => group.env === 'pro')!
  assert.deepEqual(pro.projectDatabases.map((entry) => entry.item.name), ['mf_easygraph'])
  assert.equal(pro.projectDatabases[0].item.production, true)
  assert.equal(resources.length, 5)
})

test('db.ccloud.resolve returns branch-derived project/env/primary database for agents', async () => {
  const main = await loadBundle()
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-resolve-'))
  writeCCloudYaml(dir, ['dev', 'fat', 'pro'])
  writeCCloudCliConfig(dir, teamConfig)
  const logPath = path.join(dir, 'cli-calls.log')
  const restoreCli = installFakeCCloudCli(logPath, teamConfig)
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-easygraph', branch: 'xiaosenho/dev', displayName: 'dev', terminals: [] },
      'workspace.list': {
        truncated: false,
        workspaces: [
          { id: 'ws-easygraph', kind: 'worktree', name: 'dev', branch: 'xiaosenho/dev', path: dir, projectId: 'p-easygraph', hostId: 'local' }
        ]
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
    assert.equal(dev.path, path.resolve(dir))
    assert.equal(dev.name, 'seewo-easygraph')
    assert.equal(dev.branch, 'xiaosenho/dev')
    assert.equal(dev.env, 'dev')
    assert.equal(dev.envSource, 'branch')
    assert.deepEqual(dev.envs, ['pro', 'test', 'dev'])
    assert.equal(dev.primaryDatabase?.related, true)
    assert.equal(dev.primaryDatabase?.item.name, 'mf_easygraph')
    assert.equal(dev.primaryDatabase?.item.resourceId, 4895)
    assert.equal(dev.primaryDatabase?.item.production, false)
    assert.deepEqual(dev.projectDatabases.map((entry) => entry.item.name), ['mf_easygraph'])
    assert.deepEqual(dev.otherResources.map((entry) => entry.item.name), ['ai_devops'])
    assert.equal(dev.environments.find((group) => group.env === 'pro')?.projectDatabases[0].item.production, true)

    host.respond('workspace.readContext', { workspaceId: 'ws-easygraph', branch: 'xiaosenho/fat', displayName: 'fat', terminals: [] })
    const fat = await worker.request('db.ccloud.resolve')
    assert.equal(fat.env, 'test')
    assert.equal(fat.primaryDatabase?.item.name, 'mf_easygraph')
    assert.equal(fat.primaryDatabase?.item.resourceId, 5510)

    host.respond('workspace.readContext', { workspaceId: 'ws-easygraph', branch: 'main', displayName: 'main', terminals: [] })
    const mainBranch = await worker.request('db.ccloud.resolve')
    assert.notEqual(mainBranch.env, 'pro')
    assert.equal(mainBranch.primaryDatabase?.item.production, false)

    // Only production resources exist: never auto-select a production DB.
    writeCCloudCliConfig(dir, {
      version: 1,
      apps: [{ clusterId: 101, envType: 'pro', projectName: '希沃智图', appName: '希沃智图-后端' }],
      clusters: [{ id: 101, name: '阿里云新集群' }],
      resources: { MySQL: [{ clusterId: 101, resourceId: 16918, resourceType: 'MySQL', name: 'mf_easygraph' }] }
    })
    const proOnly = await worker.request('db.ccloud.resolve')
    assert.equal(proOnly.primaryDatabase, null)
    assert.equal(proOnly.envs.includes('pro'), true)

    // Bounded: only `config show` calls, never global project list / search resource sweeps.
    const calls = cliCalls(logPath)
    assert.ok(calls.length > 0)
    assert.equal(calls.every((call) => call.args.join(' ') === 'config show'), true)
    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    rmSync(dir, { recursive: true, force: true })
  }
})
