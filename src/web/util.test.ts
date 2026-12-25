import { assert, test } from 'orca/testing'
import {
  ccloudProjectHint, ccloudRankedForEnv, defaultCCloudProjectId, parseCsv, parseFilter, parseJsonRows,
  rankCCloudResources, shapeResult, toCsv, toJson, toSqlInserts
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

test('shapeResult filters and sorts query results client-side', () => {
  const nulls = shapeResult(result, [], [{ column: 'email', op: 'isNull' }])
  assert.deepEqual(nulls.rows, [[2, 'Grace', null]])

  const descending = shapeResult(result, [{ column: 'id', dir: 'desc' }], [])
  assert.deepEqual(descending.rows.map((row) => row[0]), [3, 2, 1])

  const contains = shapeResult(result, [], [{ column: 'name', op: 'contains', value: 'ace' }])
  assert.deepEqual(contains.rows, [[2, 'Grace', null]])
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

  const ifpd = [
    { name: 'seewo_ifpd_basic_service', identity: 'seewo_ifpd_basic_service', masterHost: 'h1' },
    { name: 'seewo_admin', identity: 'seewo_admin', masterHost: 'h2' },
    { name: 'seewo_ifpd_basic_service_uat', identity: 'seewo_ifpd_basic_service_uat', masterHost: 'h3' }
  ]
  assert.deepEqual(
    rankCCloudResources(ifpd, 'seewo-ifpd-basic-services', ['seewo-ifpd-basic-service-web'])
      .map(({ item, related }) => [item.name, related]),
    [
      ['seewo_ifpd_basic_service', true],
      ['seewo_ifpd_basic_service_uat', true],
      ['seewo_admin', false]
    ]
  )

  const filtered = rankCCloudResources(resources, '', [], 'SR-TEST')
  assert.deepEqual(filtered.map(({ item }) => item.name), [
    'seewo_earthquake_monitor', 'seewo_eew_server'
  ])
  const byHost = rankCCloudResources(resources, '', [], '3497')
  assert.deepEqual(byHost.map(({ item }) => item.name), ['ai_trouble_shot'])
  assert.deepEqual(rankCCloudResources(resources, '', [], 'no-match'), [])
})

test('ccloudRankedForEnv preserves worker project/other grouping and applies search, ccloudProjectHint shows branch only as a hint', () => {
  const config: CCloudConfigResponse = {
    path: '/repos/seewo-easygraph',
    name: 'seewo-easygraph',
    envs: ['dev'],
    env: 'dev',
    resources: [],
    environments: [{
      env: 'dev',
      projectDatabases: [
        { item: { clusterId: 50, resourceId: 1, resourceType: 'MySQL', name: 'mf_easygraph', masterHost: 'dev.mysql', env: 'dev', production: false }, related: true, score: 110 },
        { item: { clusterId: 101, resourceId: 2, resourceType: 'MySQL', name: 'mf_easygraph_pro', masterHost: 'pro.mysql', env: 'dev', production: true }, related: true, score: 90 }
      ],
      otherResources: [
        { item: { clusterId: 50, resourceId: 3, resourceType: 'MySQL', name: 'ai_devops', masterHost: 'other.mysql', env: 'dev', production: false }, related: false, score: 0 }
      ]
    }]
  }
  assert.deepEqual(
    ccloudRankedForEnv(config, 'dev', '', [], '').map(({ item, related }) => [item.name, related]),
    [['mf_easygraph', true], ['mf_easygraph_pro', true], ['ai_devops', false]]
  )
  assert.deepEqual(
    ccloudRankedForEnv(config, 'dev', '', [], 'OTHER').map(({ item }) => item.name),
    ['ai_devops']
  )
  assert.deepEqual(
    ccloudRankedForEnv(null, 'dev', 'seewo-easygraph', []).map(({ item }) => item.name),
    []
  )
  assert.equal(
    ccloudProjectHint({ id: 'ws-a', name: 'orca-db-studio', path: '/repos/orca-db-studio', branch: 'xiaosenho/razorbill', branches: ['main', 'xiaosenho/razorbill'] }),
    ' [main, xiaosenho/razorbill] · /repos/orca-db-studio'
  )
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
