import { assert, test } from 'orca/testing'
import {
  ccloudEnvColorToken, ccloudEnvTone, ccloudGroupEnvTone, ccloudProjectHint, ccloudRankedForEnv, ccloudTieredResources,
  defaultCCloudProjectId, mergeColumnInfoLists, parseCsv, parseFilter, parseJsonRows, rankCCloudResources, shapeResult,
  toCsv, toJson, toSqlInserts
} from './util'
import type { CCloudConfigResponse, QueryResult } from '../protocol'

const result: QueryResult = {
  kind: 'rows',
  columns: ['id', 'name', 'email'],
  rows: [[1, 'Ada', 'a@x.com'], [2, 'Grace', null], [3, 'Alan', 'a@y.com']],
  rowCount: 3,
  durationMs: 1
}

test('parseFilter supports compact operators', () => {
  assert.deepEqual(parseFilter('', 'name'), null)
  assert.deepEqual(parseFilter('Ada', 'name'), { column: 'name', op: 'contains', value: 'Ada' })
  assert.deepEqual(parseFilter('>10', 'id'), { column: 'id', op: 'gt', value: '10' })
  assert.deepEqual(parseFilter('<=5', 'id'), { column: 'id', op: 'lte', value: '5' })
  assert.deepEqual(parseFilter('=Grace', 'name'), { column: 'name', op: 'eq', value: 'Grace' })
  assert.deepEqual(parseFilter('NULL', 'email'), { column: 'email', op: 'isNull' })
  assert.deepEqual(parseFilter('!NULL', 'email'), { column: 'email', op: 'notNull' })
})

test('shapeResult filters and sorts query results client-side including numeric strings', () => {
  const nulls = shapeResult(result, [], [{ column: 'email', op: 'isNull' }])
  assert.deepEqual(nulls.rows, [[2, 'Grace', null]])

  const descending = shapeResult(result, [{ column: 'id', dir: 'desc' }], [])
  assert.deepEqual(descending.rows.map((row) => row[0]), [3, 2, 1])

  const contains = shapeResult(result, [], [{ column: 'name', op: 'contains', value: 'ace' }])
  assert.deepEqual(contains.rows, [[2, 'Grace', null]])

  // CCloud ASCII tables return numbers as strings: sorting must be numeric (2 < 10 < 100), not lexicographic.
  const asciiNumbers: QueryResult = {
    kind: 'rows',
    columns: ['id', 'val'],
    rows: [['10', 'a'], ['2', 'b'], ['100', 'c'], ['-5', 'd']],
    rowCount: 4,
    durationMs: 1
  }
  const asc = shapeResult(asciiNumbers, [{ column: 'id', dir: 'asc' }], [])
  assert.deepEqual(asc.rows.map((r) => r[0]), ['-5', '2', '10', '100'])
})

test('defaultCCloudProjectId never auto-selects an arbitrary first project', () => {
  const projects = [
    { id: 'ws-sql', name: 'encloud', path: '/repos/encloud' },
    { id: 'project:proj-sql', name: 'seewo-ifpd-basic-services', path: '/repos/seewo-ifpd-basic-services' }
  ]
  assert.equal(defaultCCloudProjectId('ws-sql', projects), 'ws-sql')
  assert.equal(defaultCCloudProjectId('ws-focus-empty', projects), '')
  assert.equal(defaultCCloudProjectId('missing-ws', projects), '')
  assert.equal(defaultCCloudProjectId('', projects), '')
  assert.equal(defaultCCloudProjectId('ws-sql', []), '')
})

test('rankCCloudResources filters by name/identity/host and ranks project-related DBs first', () => {
  const resources = [
    { name: 'seewo_admin', identity: 'seewo_admin', masterHost: 'mysql-dev-6.paas.cvtecs.com' },
    { name: 'ai_trouble_shot', identity: 'ai_trouble_shot', masterHost: 'mysql8-dev-6-mysql-master-3497.ot1.gz.paas.cvtecs.com' },
    { name: 'seewo_earthquake_monitor', identity: 'seewo_earthquake_monitor', masterHost: 'sr-test-mysql-master-2.sr.cvte.cn' },
    { name: 'seewo_eew_server', identity: 'seewo_eew_server', masterHost: 'sr-test-mysql-master-2.sr.cvte.cn' }
  ]
  const ranked = rankCCloudResources(
    resources,
    'seewo-earthquake-earlywarning-server',
    ['eew-admin', 'seewo-eew-server']
  )
  assert.deepEqual(ranked.map(({ item, related }) => [item.name, related]), [
    ['seewo_earthquake_monitor', true],
    ['seewo_eew_server', true],
    ['seewo_admin', false],
    ['ai_trouble_shot', false]
  ])

  const filtered = rankCCloudResources(resources, '', [], 'SR-TEST')
  assert.deepEqual(filtered.map(({ item }) => item.name), [
    'seewo_earthquake_monitor', 'seewo_eew_server'
  ])
  const byHost = rankCCloudResources(resources, '', [], '3497')
  assert.deepEqual(byHost.map(({ item }) => item.name), ['ai_trouble_shot'])
  assert.deepEqual(rankCCloudResources(resources, '', [], 'no-match'), [])
})

test('ccloudTieredResources and ccloudRankedForEnv support non-pro default, search across tiers and project hints', () => {
  const config: CCloudConfigResponse = {
    path: '/repos/seewo-easygraph',
    name: 'seewo-easygraph',
    envs: ['test', 'dev', 'pro'],
    env: 'test',
    resources: [],
    recommended: [
      { item: { clusterId: 50, resourceId: 1, resourceType: 'MySQL', name: 'mf_easygraph_fat', masterHost: 'fat.mysql', env: 'test', production: false }, related: true, score: 220, tier: 'L1', reasons: ['配置命中 application-fat.yml'] },
      { item: { clusterId: 50, resourceId: 2, resourceType: 'MySQL', name: 'mf_easygraph_dev', masterHost: 'dev.mysql', env: 'dev', production: false }, related: true, score: 150, tier: 'L2', reasons: ['名称匹配: easygraph'] },
      { item: { clusterId: 101, resourceId: 3, resourceType: 'MySQL', name: 'mf_easygraph_pro', masterHost: 'pro.mysql', env: 'pro', production: true }, related: true, score: 120, tier: 'L2', reasons: ['名称匹配: easygraph'] }
    ],
    others: [
      { item: { clusterId: 50, resourceId: 4, resourceType: 'MySQL', name: 'ai_devops_dev', masterHost: 'other.mysql', env: 'dev', production: false }, related: false, score: 0, tier: 'other' }
    ]
  }

  // 'non-pro' excludes pro automatically while showing test & dev together.
  const nonPro = ccloudTieredResources(config, 'non-pro', '', [], '')
  assert.deepEqual(nonPro.recommended.map((e) => e.item.name), ['mf_easygraph_fat', 'mf_easygraph_dev'])
  assert.deepEqual(nonPro.others.map((e) => e.item.name), ['ai_devops_dev'])

  // 'all' includes pro.
  const all = ccloudTieredResources(config, 'all', '', [], '')
  assert.equal(all.recommended.length, 3)

  // Search penetrates both recommended and others.
  const searchOther = ccloudTieredResources(config, 'non-pro', '', [], 'OTHER')
  assert.equal(searchOther.recommended.length, 0)
  assert.deepEqual(searchOther.others.map((e) => e.item.name), ['ai_devops_dev'])

  assert.deepEqual(
    ccloudRankedForEnv(config, 'dev', '', [], '').map(({ item, related }) => [item.name, related]),
    [['mf_easygraph_dev', true], ['ai_devops_dev', false]]
  )
  assert.equal(
    ccloudProjectHint({ id: 'ws-a', name: 'orca-db-studio', path: '/repos/orca-db-studio', branch: 'xiaosenho/razorbill', branches: ['main', 'xiaosenho/razorbill'] }),
    ' [main, xiaosenho/razorbill] · /repos/orca-db-studio'
  )
  assert.match(
    ccloudProjectHint({ id: 'ws-err', name: 'broken', path: '/repos/broken', error: 'YAML parse error' }),
    /配置解析失败/
  )
})

test('CCloud environment color mapping unifies dev=green, test/fat/fatone/uat=red, pro/prod=blue', () => {
  // dev -> green ('dev' / 'success')
  for (const env of ['dev', 'DEV', 'develop', 'development']) {
    assert.equal(ccloudEnvTone(env), 'dev')
    assert.equal(ccloudEnvColorToken(env), 'success')
  }
  // test / fat / fatone / uat -> red ('test' / 'danger')
  for (const env of ['test', 'TEST', 'fat', 'FAT', 'fatone', 'uat', 'pre', 'qa', 'sit']) {
    assert.equal(ccloudEnvTone(env), 'test')
    assert.equal(ccloudEnvColorToken(env), 'danger')
  }
  // pro / prod -> blue ('pro' / 'accent')
  for (const env of ['pro', 'PRO', 'prod', 'production']) {
    assert.equal(ccloudEnvTone(env), 'pro')
    assert.equal(ccloudEnvColorToken(env), 'accent')
  }
  assert.equal(ccloudEnvTone('stress'), 'neutral')
  assert.equal(ccloudEnvColorToken('unknown'), 'neutral')

  // Group header tone detection
  assert.equal(ccloudGroupEnvTone('CCloud · dev'), 'dev')
  assert.equal(ccloudGroupEnvTone('CCloud · test'), 'test')
  assert.equal(ccloudGroupEnvTone('CCloud · fat'), 'test')
  assert.equal(ccloudGroupEnvTone('CCloud · fatone'), 'test')
  assert.equal(ccloudGroupEnvTone('CCloud · uat'), 'test')
  assert.equal(ccloudGroupEnvTone('CCloud · pro'), 'pro')
  assert.equal(ccloudGroupEnvTone('CCloud · prod'), 'pro')
  assert.equal(ccloudGroupEnvTone('本地开发'), null)

  // mergeColumnInfoLists preserves comments when primary lacks them
  const merged = mergeColumnInfoLists(
    [{ name: 'c_price', type: 'int', nullable: false, key: '' }],
    [{ name: 'c_price', type: 'int', nullable: false, key: '', comment: '价格。单位：分', defaultValue: '-1' }]
  )
  assert.equal(merged[0].comment, '价格。单位：分')
  assert.equal(merged[0].defaultValue, '-1')
})

test('export builders and parsers round-trip CSV and JSON', () => {
  const csv = toCsv(result.columns, result.rows)
  assert.equal(csv.split('\r\n')[0], 'id,name,email')
  const parsed = parseCsv(csv)
  assert.deepEqual(parsed.columns, result.columns)
  assert.deepEqual(parsed.rows, result.rows.map((row) => row.map((cell) => cell === null ? '' : String(cell))))

  const json = toJson(result.columns, result.rows)
  assert.deepEqual(parseJsonRows(json), { columns: result.columns, rows: result.rows })
  assert.match(toSqlInserts('users', result.columns, result.rows), /INSERT INTO "users"/)
  assert.match(toSqlInserts('users', result.columns, result.rows), /'a@x\.com'/)
})
