import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  assertCCloudReadOnlyStatement,
  ccloudEnvs,
  deriveCCloudEnv,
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
    assert.deepEqual(config.resources.map((c) => [c.name, c.env, c.production]), [
      ['demo_pro', 'pro', true],
      ['demo_fat', 'test', false],
      ['demo_dev', 'dev', false]
    ])
    assert.equal(config.resources[1].resourceType, 'MySQL')
    assert.equal(config.resources[0].psdcloudId, 77)
    assert.equal(config.resources.some((c) => c.resourceType === 'Redis'), false)
    // Only the focused local project's config was read; no project.list / global scan.
    assert.equal(host.callsOf('project.list').length, 0)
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
