// Unit & E2E tests for CCloud database change pipeline workflow:
// - Write SQL detection (upper read-only query intercept)
// - Routing metadata parsing & strict zero-credential stripping (.ccloud.yml & .dbstudio v2 ccloudHandoff)
// - CREATE INDEX reminder & dynamic http(s)-only external URL sanitization
// - Worker RPCs (db.ccloud.sqlAudit, db.ccloud.submitDbChange, db.ccloud.listDbChangePipelines)
// - Optional DBA approval & verifyStep contract (PRO & non-PRO), explicit two-step confirmation, uncertain-state retry lock,
//   [AUTH_REQUIRED], CLI missing, and strict non-CCloud rejection
// - Webview UI & CSS contracts (CCloud Hub restrained visual style, CCloud-only panel, --orca-* theme vars, layout order)
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadBundle } from './bundle'
import { mapCCloudConfig, resolveCCloudResourceMetadataFromConfig } from './ccloud'
import {
  buildDatabaseChangeCliArgs,
  parseDatabaseChangeOutput,
  parsePipelineSearchOutput,
  parseSqlAuditOutput,
  runCCloudListDbChangePipelines,
  runCCloudSqlAudit,
  runCCloudSubmitDbChange,
  type CCloudExecFileRunner
} from './ccloud-db-change'
import {
  CREATE_INDEX_REMINDER,
  containsCreateIndexStatement,
  detectWriteSqlStatement,
  isCCloudProEnvironment,
  isEligibleDbChangeEngine,
  sanitizeExternalUrl,
  validateDbChangeSubmission
} from './ccloud-sql'
import {
  extractCCloudHandoffFromDocument,
  secretKey,
  validateCCloudHandoff,
  validateCCloudInfo,
  validateConnectionInput
} from './connections'
import type { CCloudRepoConfig, ConnectionMeta } from './protocol'
import { createTempSqlite, fixtureConnection } from './test-helpers'

function makeCCloudMeta(overrides: Partial<ConnectionMeta> = {}): ConnectionMeta {
  return {
    id: 'conn-ccloud-1',
    engine: 'ccloud',
    name: 'orders_db (test)',
    group: 'CCloud · test',
    color: 'danger',
    readOnly: true,
    database: 'orders_db',
    ccloud: {
      repoPath: '/tmp/nonexistent-demo-repo',
      clusterId: 12,
      resourceId: 4001,
      resourceType: 'MySQL',
      engine: 'MySQL',
      env: 'test',
      isPro: false,
      appId: 'app-demo-01',
      appName: 'orders-service',
      clusterName: 'cluster-test-01',
      teamId: 'team-demo',
      database: 'orders_db'
    },
    ...overrides
  }
}

test('detectWriteSqlStatement catches write/DDL SQL and ignores comments, string literals and read-only queries', () => {
  const writeCases: Array<[string, string]> = [
    ['INSERT INTO orders (id) VALUES (1)', 'INSERT'],
    ['  update orders set status = 1 where id = 2;', 'UPDATE'],
    ['DELETE FROM orders WHERE id = 3', 'DELETE'],
    ['ALTER TABLE orders ADD COLUMN note VARCHAR(64)', 'ALTER'],
    ['CREATE TABLE audit_log (id INT PRIMARY KEY)', 'CREATE'],
    ['DROP TABLE temp_orders', 'DROP'],
    ['TRUNCATE TABLE staging_orders', 'TRUNCATE'],
    ['REPLACE INTO orders (id, status) VALUES (1, 2)', 'REPLACE'],
    ['WITH doomed AS (SELECT id FROM orders) DELETE FROM orders WHERE id IN (SELECT id FROM doomed)', 'DELETE'],
    ['SELECT 1; UPDATE orders SET status = 0', 'UPDATE'],
    ['SELECT /*!50000 UPDATE */ 1', 'UPDATE'],
    ['-- header comment\n/* block comment */\nUPDATE orders SET status = 2 WHERE id = 1', 'UPDATE']
  ]
  for (const [sql, expected] of writeCases) {
    const res = detectWriteSqlStatement(sql, 'ccloud')
    assert.equal(res.isWrite, true, `Expected write detection for: ${sql}`)
    assert.equal(res.keyword, expected)
  }

  const readCases = [
    '',
    '   ',
    'SELECT * FROM orders LIMIT 20;',
    "SELECT 'INSERT INTO fake' AS label, \"DELETE FROM fake\" AS other FROM orders",
    '-- UPDATE orders SET a = 1\nSELECT id FROM orders',
    '/* DROP TABLE orders */ SHOW CREATE TABLE orders',
    "SELECT REPLACE(name, 'a', 'b') FROM orders LIMIT 10",
    '# TRUNCATE TABLE orders\nEXPLAIN SELECT id FROM orders WHERE id = 1',
    'SHOW FULL COLUMNS FROM orders',
    'DESCRIBE orders'
  ]
  for (const sql of readCases) {
    const res = detectWriteSqlStatement(sql, 'ccloud')
    assert.equal(res.isWrite, false, `Expected read-only for: ${sql}`)
    assert.equal(res.keyword, null)
  }
})

test('containsCreateIndexStatement detects standalone CREATE INDEX variants and ignores comments/strings/ALTER TABLE', () => {
  assert.equal(containsCreateIndexStatement('CREATE INDEX idx_user ON orders(user_id);'), true)
  assert.equal(containsCreateIndexStatement('create unique index idx_code on orders(code)'), true)
  assert.equal(containsCreateIndexStatement('CREATE FULLTEXT INDEX idx_note ON orders(note)'), true)
  assert.equal(containsCreateIndexStatement('CREATE SPATIAL INDEX idx_geo ON orders(geo)'), true)
  assert.equal(containsCreateIndexStatement('-- create index idx_a on t(a)\nALTER TABLE orders ADD INDEX idx_user (user_id);'), false)
  assert.equal(containsCreateIndexStatement("SELECT 'CREATE INDEX idx_a ON t(a)' FROM dual"), false)
  assert.equal(containsCreateIndexStatement('ALTER TABLE orders ADD UNIQUE INDEX idx_code (code);'), false)
})

test('sanitizeExternalUrl allows only clean http/https URLs and never fabricates fallback URLs', () => {
  assert.equal(
    sanitizeExternalUrl('https://ccloud.example.invalid/pipelines/1001?tab=log'),
    'https://ccloud.example.invalid/pipelines/1001?tab=log'
  )
  assert.equal(
    sanitizeExternalUrl('http://ccloud.example.invalid:8080/pipelines/1002'),
    'http://ccloud.example.invalid:8080/pipelines/1002'
  )
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null)
  assert.equal(sanitizeExternalUrl('file:///etc/passwd'), null)
  assert.equal(sanitizeExternalUrl('data:text/html,<h1>x</h1>'), null)
  assert.equal(sanitizeExternalUrl('https://user:pass@ccloud.example.invalid/p/1'), null)
  assert.equal(sanitizeExternalUrl('https://ccloud.example.invalid/p/1\nInjected'), null)
  assert.equal(sanitizeExternalUrl('/relative/path'), null)
  assert.equal(sanitizeExternalUrl(''), null)
  assert.equal(sanitizeExternalUrl(null), null)

  // Missing pipelineUrl in CLI output stays null (never hardcoded/synthesized).
  const parsedNoUrl = parseDatabaseChangeOutput(JSON.stringify({
    data: { psdcloudId: 12, pipelineId: 8801, pipelineState: 'RUNNING' }
  }))
  assert.equal(parsedNoUrl.ok, true)
  assert.equal(parsedNoUrl.pipelineId, 8801)
  assert.equal(parsedNoUrl.pipelineUrl, null)
})

test('routing metadata parsing (.ccloud.yml + .dbstudio v2 ccloudHandoff + connection validation) keeps full metadata and strips all credentials', () => {
  const repoConfig: CCloudRepoConfig = {
    version: 1,
    clusters: [
      { id: 12, name: 'cluster-test-01' },
      { id: 21, name: 'cluster-pro-01' }
    ],
    apps: [
      { appId: 'app-demo-test', appName: 'orders-api', clusterId: 12, envType: 'fat', teamId: 'team-orders' },
      { appId: 'app-demo-pro', appName: 'orders-api', clusterId: 21, envType: 'pro', teamId: 'team-orders' }
    ],
    resources: {
      MySQL: [
        {
          resourceType: 'MySQL',
          clusterId: 12,
          resourceId: 4001,
          name: 'orders_fat',
          identity: 'orders_db',
          masterHost: 'db-test.example.invalid',
          teamId: 'team-orders',
          psdcloudId: 12
        }
      ],
      PolarDB: [
        {
          resourceType: 'PolarDB',
          clusterId: 21,
          resourceId: 4002,
          name: 'orders_pro',
          identity: 'orders_db',
          masterHost: 'db-pro.example.invalid',
          teamId: 'team-orders',
          psdcloudId: 21
        }
      ]
    }
  }

  const mapped = mapCCloudConfig(repoConfig, '/tmp/demo-repo', 'demo-repo')
  assert.equal(mapped.length, 2)
  const testRes = mapped.find((item) => item.resourceId === 4001)
  const proRes = mapped.find((item) => item.resourceId === 4002)
  assert.equal(testRes?.appId, 'app-demo-test')
  assert.equal(testRes?.appName, 'orders-api')
  assert.equal(testRes?.clusterName, 'cluster-test-01')
  assert.equal(proRes?.appId, 'app-demo-pro')
  assert.equal(proRes?.clusterName, 'cluster-pro-01')
  assert.equal(proRes?.production, true)

  const resolved = resolveCCloudResourceMetadataFromConfig(repoConfig, { clusterId: 21, resourceId: 4002 })
  assert.equal(resolved.appId, 'app-demo-pro')
  assert.equal(resolved.appName, 'orders-api')
  assert.equal(resolved.clusterName, 'cluster-pro-01')
  assert.equal(resolved.env, 'pro')
  assert.equal(resolved.isPro, true)
  assert.equal(resolved.database, 'orders_db')
  assert.equal(resolved.engine, 'PolarDB')

  // v2 `.dbstudio` handoff retains routing fields and strictly strips credential-like fields.
  const handoffValidated = validateCCloudHandoff({
    version: 1,
    source: 'ccloud-hub',
    clusterId: 21,
    resourceId: 4002,
    resourceType: 'PolarDB',
    engine: 'PolarDB',
    database: 'orders_db',
    env: 'pro',
    isPro: true,
    appId: 'app-demo-pro',
    appName: 'orders-api',
    clusterName: 'cluster-pro-01',
    teamId: 'team-orders',
    psdcloudId: 21,
    password: 'secret-value-must-strip',
    username: 'admin',
    token: 'tok-secret',
    accessKey: 'ak-secret'
  })
  assert.equal(handoffValidated.ok, true)
  if (handoffValidated.ok) {
    assert.equal(handoffValidated.handoff.appId, 'app-demo-pro')
    assert.equal(handoffValidated.handoff.clusterName, 'cluster-pro-01')
    assert.equal(handoffValidated.handoff.isPro, true)
    assert.equal(handoffValidated.handoff.engine, 'PolarDB')
    assert.equal(handoffValidated.handoff.teamId, 'team-orders')
    assert.equal('password' in (handoffValidated.handoff as Record<string, unknown>), false)
    assert.equal('username' in (handoffValidated.handoff as Record<string, unknown>), false)
    assert.equal('token' in (handoffValidated.handoff as Record<string, unknown>), false)
    assert.equal('accessKey' in (handoffValidated.handoff as Record<string, unknown>), false)
  }

  const docRes = extractCCloudHandoffFromDocument({ version: 2, dbKey: 'ccloud:21:4002:orders_db', ccloudHandoff: handoffValidated.ok ? handoffValidated.handoff : null })
  assert.equal(docRes.present && docRes.ok, true)

  const infoRes = validateCCloudInfo({
    repoPath: '/tmp/demo-repo',
    clusterId: 21,
    resourceId: 4002,
    resourceType: 'PolarDB',
    env: 'prod',
    appId: 'app-demo-pro',
    appName: 'orders-api',
    clusterName: 'cluster-pro-01',
    database: 'orders_db',
    password: 'strip-me',
    secret: 'strip-me-too'
  })
  assert.equal(infoRes.ok, true)
  if (infoRes.ok) {
    assert.equal(infoRes.ccloud.isPro, true)
    assert.equal(infoRes.ccloud.engine, 'PolarDB')
    assert.equal('password' in (infoRes.ccloud as Record<string, unknown>), false)
    assert.equal('secret' in (infoRes.ccloud as Record<string, unknown>), false)
  }

  const connRes = validateConnectionInput({
    engine: 'ccloud',
    name: 'orders_pro',
    readOnly: false,
    password: 'strip-password',
    username: 'strip-user',
    ccloud: infoRes.ok ? infoRes.ccloud : undefined
  })
  assert.equal(connRes.ok, true)
  if (connRes.ok) {
    assert.equal(connRes.connection.readOnly, true)
    assert.equal(connRes.connection.production, true)
    assert.equal(connRes.connection.username, undefined)
    assert.equal('password' in (connRes.connection as Record<string, unknown>), false)
  }
})

test('db-change guard allows optional DBA approval & verify on PRO, requires non-empty verifyStep only when needVerify === true, and enforces confirmation & eligible engines', () => {
  assert.equal(isEligibleDbChangeEngine('MySQL'), true)
  assert.equal(isEligibleDbChangeEngine('Oceanbase'), true)
  assert.equal(isEligibleDbChangeEngine('PolarDB'), true)
  assert.equal(isEligibleDbChangeEngine('EdgeMySQL'), false)
  assert.equal(isEligibleDbChangeEngine('PostgreSQL'), false)
  assert.equal(isCCloudProEnvironment({ env: 'pro' }), true)
  assert.equal(isCCloudProEnvironment({ env: 'dev', isPro: true }), true)
  assert.equal(isCCloudProEnvironment({ env: 'fat', isPro: false, production: false }), false)

  // Missing confirmed
  assert.equal(
    validateDbChangeSubmission({
      sql: 'UPDATE t SET a = 1 WHERE id = 1;',
      confirmed: false,
      clusterId: 12,
      resourceId: 4001,
      engine: 'MySQL',
      isPro: false
    }).ok,
    false
  )
  // Empty SQL
  assert.equal(
    validateDbChangeSubmission({
      sql: '   ',
      confirmed: true,
      clusterId: 12,
      resourceId: 4001,
      engine: 'MySQL',
      isPro: false
    }).ok,
    false
  )
  // PRO without needDbaApproval / needVerify passes and omits optional fields
  const proMinimal = validateDbChangeSubmission({
    sql: 'ALTER TABLE orders ADD COLUMN tag VARCHAR(32);',
    confirmed: true,
    clusterId: 21,
    resourceId: 4002,
    engine: 'PolarDB',
    isPro: true
  })
  assert.equal(proMinimal.ok, true)
  if (proMinimal.ok) {
    assert.equal(proMinimal.needDbaApproval, undefined)
    assert.equal(proMinimal.needVerify, undefined)
    assert.equal(proMinimal.verifyStep, undefined)
  }

  // Unchecked needVerify ignores stray verifyStep and omits both fields
  const uncheckedVerify = validateDbChangeSubmission({
    sql: 'ALTER TABLE orders ADD COLUMN tag VARCHAR(32);',
    confirmed: true,
    clusterId: 21,
    resourceId: 4002,
    engine: 'PolarDB',
    isPro: true,
    needDbaApproval: false,
    needVerify: false,
    verifyStep: 'leftover text'
  })
  assert.equal(uncheckedVerify.ok, true)
  if (uncheckedVerify.ok) {
    assert.equal(uncheckedVerify.needDbaApproval, undefined)
    assert.equal(uncheckedVerify.needVerify, undefined)
    assert.equal(uncheckedVerify.verifyStep, undefined)
  }

  // needVerify === true with empty/whitespace verifyStep is blocked on PRO and non-PRO
  const proEmptyVerify = validateDbChangeSubmission({
    sql: 'ALTER TABLE orders ADD COLUMN tag VARCHAR(32);',
    confirmed: true,
    clusterId: 21,
    resourceId: 4002,
    engine: 'PolarDB',
    isPro: true,
    needVerify: true,
    verifyStep: '   '
  })
  assert.equal(proEmptyVerify.ok, false)
  if (!proEmptyVerify.ok) assert.match(proEmptyVerify.error, /verifyStep/)

  const nonProEmptyVerify = validateDbChangeSubmission({
    sql: 'ALTER TABLE orders ADD COLUMN tag VARCHAR(32);',
    confirmed: true,
    clusterId: 12,
    resourceId: 4001,
    engine: 'MySQL',
    isPro: false,
    needVerify: true
  })
  assert.equal(nonProEmptyVerify.ok, false)
  if (!nonProEmptyVerify.ok) assert.match(nonProEmptyVerify.error, /verifyStep/)

  // PRO with explicit optional flags passes cleanly
  const proWithOptions = validateDbChangeSubmission({
    sql: 'ALTER TABLE orders ADD COLUMN tag VARCHAR(32);',
    confirmed: true,
    clusterId: 21,
    resourceId: 4002,
    engine: 'PolarDB',
    isPro: true,
    needDbaApproval: true,
    needVerify: true,
    verifyStep: 'Verify column exists via SHOW FULL COLUMNS'
  })
  assert.equal(proWithOptions.ok, true)
  if (proWithOptions.ok) {
    assert.equal(proWithOptions.needDbaApproval, true)
    assert.equal(proWithOptions.needVerify, true)
    assert.equal(proWithOptions.verifyStep, 'Verify column exists via SHOW FULL COLUMNS')
  }
})

test('unit mocked CLI: sqlAudit, submitDbChange (PRO/non-PRO/started_unconfirmed/outcome_unknown/AUTH_REQUIRED), listDbChangePipelines, and non-CCloud rejection', async () => {
  const nonCCloud: ConnectionMeta = {
    id: 'conn-mysql',
    engine: 'mysql',
    name: 'Local MySQL',
    host: '127.0.0.1',
    port: 3306,
    username: 'root',
    readOnly: false
  }
  let calls = 0
  const spyRunner: CCloudExecFileRunner = async () => {
    calls++
    return { stdout: '{}', stderr: '', exitCode: 0 }
  }

  // Non-CCloud connections are hard-rejected with 0 CLI calls.
  assert.equal((await runCCloudSqlAudit({ meta: nonCCloud, sql: 'UPDATE t SET a=1', execFileRunner: spyRunner })).ok, false)
  assert.equal((await runCCloudSubmitDbChange({ meta: nonCCloud, sql: 'UPDATE t SET a=1', confirmed: true, execFileRunner: spyRunner })).ok, false)
  assert.equal((await runCCloudListDbChangePipelines({ meta: nonCCloud, execFileRunner: spyRunner })).ok, false)
  assert.equal(calls, 0, 'Non-CCloud connections must never invoke ccloud-cli')

  // 1. sqlAudit with CREATE INDEX reminder & structured output
  const capturedAuditArgs: string[][] = []
  const auditRunner: CCloudExecFileRunner = async (_file, args) => {
    capturedAuditArgs.push([...args])
    const sqlFileIdx = args.indexOf('--sql-file')
    assert.ok(sqlFileIdx >= 0)
    const sqlText = readFileSync(args[sqlFileIdx + 1], 'utf8')
    assert.match(sqlText, /CREATE INDEX idx_uid/)
    return {
      stdout: JSON.stringify({
        data: {
          passed: false,
          summary: '请改用 ALTER TABLE ADD INDEX',
          warnings: [{ level: 'WARN', message: '不建议使用独立 CREATE INDEX' }],
          templateCode: 'DATABASE_CHANGE',
          estimateAffectedRows: 0,
          needDbaApproval: true
        }
      }),
      stderr: '',
      exitCode: 0
    }
  }
  const auditRes = await runCCloudSqlAudit({
    meta: makeCCloudMeta(),
    sql: 'CREATE INDEX idx_uid ON orders(user_id);',
    cliPath: '/mock/ccloud-cli',
    execFileRunner: auditRunner
  })
  assert.equal(auditRes.ok, true)
  assert.equal(auditRes.passed, false)
  assert.equal(auditRes.hasCreateIndexWarning, true)
  assert.deepEqual(auditRes.localNotices, [CREATE_INDEX_REMINDER])
  assert.equal(auditRes.warnings[0], '[WARN] 不建议使用独立 CREATE INDEX')
  assert.equal(capturedAuditArgs.length, 1)
  assert.equal(capturedAuditArgs[0][0], 'pipeline')
  assert.equal(capturedAuditArgs[0][1], 'sql-audit')
  assert.equal(capturedAuditArgs[0].includes('--yes'), false)

  // 2. sqlAudit [AUTH_REQUIRED] and CLI missing
  const authAudit = await runCCloudSqlAudit({
    meta: makeCCloudMeta(),
    sql: 'ALTER TABLE orders ADD COLUMN note VARCHAR(64);',
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => ({
      stdout: '',
      stderr: '[AUTH_REQUIRED] 请先执行 ccloud-cli auth login',
      exitCode: 1
    })
  })
  assert.equal(authAudit.ok, false)
  assert.equal(authAudit.authRequired, true)

  const missingCliAudit = await runCCloudSqlAudit({
    meta: makeCCloudMeta(),
    sql: 'ALTER TABLE orders ADD COLUMN note VARCHAR(64);',
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => ({
      stdout: '',
      stderr: '',
      exitCode: 127,
      notFound: true,
      errorMessage: 'ENOENT'
    })
  })
  assert.equal(missingCliAudit.ok, false)
  assert.equal(missingCliAudit.cliMissing, true)

  // 3. submitDbChange PRO works without optional flags (omits them from CLI), blocks needVerify without verifyStep,
  //    and passes optional flags only when explicitly enabled.
  const proMeta = makeCCloudMeta({
    name: 'orders_db (pro)',
    production: true,
    ccloud: {
      repoPath: '/tmp/nonexistent-demo-repo',
      clusterId: 21,
      resourceId: 4002,
      resourceType: 'PolarDB',
      engine: 'PolarDB',
      env: 'pro',
      isPro: true,
      appId: 'app-demo-pro',
      appName: 'orders-service',
      clusterName: 'cluster-pro-01',
      teamId: 'team-demo',
      database: 'orders_db'
    }
  })

  const proMinimalArgs: string[][] = []
  const proMinimalRes = await runCCloudSubmitDbChange({
    meta: proMeta,
    sql: 'ALTER TABLE orders ADD COLUMN note VARCHAR(64);',
    confirmed: true,
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async (_file, args) => {
      proMinimalArgs.push([...args])
      return {
        stdout: JSON.stringify({
          data: {
            psdcloudId: 21,
            pipelineId: 9000,
            pipelineState: 'RUNNING',
            templateCode: 'ALIYUN_DATABASE_CHANGE',
            pipelineUrl: 'https://ccloud.example.invalid/pipelines/9000',
            currentSeq: 1
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
  })
  assert.equal(proMinimalRes.ok, true)
  assert.equal(proMinimalRes.outcome, 'started_confirmed')
  assert.equal(proMinimalRes.pipelineId, 9000)
  assert.equal(proMinimalArgs.length, 1)
  assert.equal(proMinimalArgs[0].includes('--need-dba-approval'), false)
  assert.equal(proMinimalArgs[0].includes('--no-need-dba-approval'), false)
  assert.equal(proMinimalArgs[0].includes('--need-verify'), false)
  assert.equal(proMinimalArgs[0].includes('--no-need-verify'), false)
  assert.equal(proMinimalArgs[0].includes('--verify-step'), false)
  assert.ok(proMinimalArgs[0].includes('--yes'))

  let blockedVerifyCalls = 0
  const proMissingVerifyRes = await runCCloudSubmitDbChange({
    meta: proMeta,
    sql: 'ALTER TABLE orders ADD COLUMN note VARCHAR(64);',
    confirmed: true,
    needVerify: true,
    verifyStep: '   ',
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => {
      blockedVerifyCalls++
      return { stdout: '{}', stderr: '', exitCode: 0 }
    }
  })
  assert.equal(proMissingVerifyRes.ok, false)
  assert.match(proMissingVerifyRes.message, /verifyStep/)
  assert.equal(blockedVerifyCalls, 0)

  const proArgs: string[][] = []
  const proConfirmed = await runCCloudSubmitDbChange({
    meta: proMeta,
    sql: 'ALTER TABLE orders ADD COLUMN note VARCHAR(64);',
    confirmed: true,
    needDbaApproval: true,
    needVerify: true,
    verifyStep: 'Check schema via SHOW FULL COLUMNS',
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async (_file, args) => {
      proArgs.push([...args])
      return {
        stdout: JSON.stringify({
          data: {
            psdcloudId: 21,
            pipelineId: 9001,
            pipelineState: 'RUNNING',
            templateCode: 'ALIYUN_DATABASE_CHANGE',
            pipelineUrl: 'https://ccloud.example.invalid/pipelines/9001',
            currentSeq: 1
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
  })
  assert.equal(proConfirmed.ok, true)
  assert.equal(proConfirmed.outcome, 'started_confirmed')
  assert.equal(proConfirmed.retryBlocked, false)
  assert.equal(proConfirmed.pipelineId, 9001)
  assert.equal(proConfirmed.pipelineUrl, 'https://ccloud.example.invalid/pipelines/9001')
  assert.equal(proArgs.length, 1)
  assert.ok(proArgs[0].includes('--need-dba-approval'))
  assert.ok(proArgs[0].includes('--need-verify'))
  assert.ok(proArgs[0].includes('--verify-step'))
  assert.ok(proArgs[0].includes('--yes'))

  // 4. started_unconfirmed locks retry and executes strictly ONCE
  let unconfirmedCalls = 0
  const unconfirmedRes = await runCCloudSubmitDbChange({
    meta: makeCCloudMeta(),
    sql: 'UPDATE orders SET status = 1 WHERE id = 10;',
    confirmed: true,
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => {
      unconfirmedCalls++
      return {
        stdout: JSON.stringify({
          data: {
            resultState: 'STARTED_UNCONFIRMED',
            psdcloudId: 12,
            pipelineId: 9002,
            pipelineUrl: 'https://ccloud.example.invalid/pipelines/9002'
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
  })
  assert.equal(unconfirmedCalls, 1)
  assert.equal(unconfirmedRes.ok, true)
  assert.equal(unconfirmedRes.outcome, 'started_unconfirmed')
  assert.equal(unconfirmedRes.retryBlocked, true)
  assert.equal(unconfirmedRes.pipelineId, 9002)
  assert.equal(unconfirmedRes.pipelineUrl, 'https://ccloud.example.invalid/pipelines/9002')

  // 5. outcome_unknown (marker + timeout) locks retry and executes strictly ONCE
  let unknownCalls = 0
  const unknownRes = await runCCloudSubmitDbChange({
    meta: makeCCloudMeta(),
    sql: 'UPDATE orders SET status = 1 WHERE id = 11;',
    confirmed: true,
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => {
      unknownCalls++
      return {
        stdout: '',
        stderr: 'DATABASE_CHANGE_START_OUTCOME_UNKNOWN: gateway timeout after submit',
        exitCode: 1
      }
    }
  })
  assert.equal(unknownCalls, 1)
  assert.equal(unknownRes.ok, false)
  assert.equal(unknownRes.outcome, 'outcome_unknown')
  assert.equal(unknownRes.retryBlocked, true)

  let timeoutCalls = 0
  const timeoutRes = await runCCloudSubmitDbChange({
    meta: makeCCloudMeta(),
    sql: 'UPDATE orders SET status = 1 WHERE id = 12;',
    confirmed: true,
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async () => {
      timeoutCalls++
      return { stdout: '', stderr: '', exitCode: 1, timedOut: true }
    }
  })
  assert.equal(timeoutCalls, 1)
  assert.equal(timeoutRes.ok, false)
  assert.equal(timeoutRes.outcome, 'outcome_unknown')
  assert.equal(timeoutRes.retryBlocked, true)

  // 6. listDbChangePipelines merges summary + search, deduplicates, and rejects unsafe javascript: URLs
  const listRes = await runCCloudListDbChangePipelines({
    meta: makeCCloudMeta(),
    pipelineId: 9002,
    psdcloudId: 12,
    cliPath: '/mock/ccloud-cli',
    execFileRunner: async (_file, args) => {
      if (args[1] === 'summary') {
        return {
          stdout: JSON.stringify({
            data: {
              psdcloudId: 12,
              pipelineId: 9002,
              name: 'orders_db change #9002',
              state: 'RUNNING',
              currentNode: { title: 'DBA 审批', state: 'WAITING', nodeId: 3 },
              pipelineUrl: 'https://ccloud.example.invalid/pipelines/9002'
            }
          }),
          stderr: '',
          exitCode: 0
        }
      }
      return {
        stdout: JSON.stringify({
          data: {
            count: 2,
            data: [
              {
                psdcloudId: 12,
                pipelineId: 9002,
                name: 'duplicate should dedupe',
                state: 'RUNNING',
                pipelineUrl: 'https://ccloud.example.invalid/pipelines/9002'
              },
              {
                psdcloudId: 12,
                pipelineId: 9003,
                name: 'orders_db change #9003',
                state: 'SUCCESS',
                pipelineUrl: 'javascript:alert(1)'
              }
            ]
          }
        }),
        stderr: '',
        exitCode: 0
      }
    }
  })
  assert.equal(listRes.ok, true)
  assert.equal(listRes.pipelines.length, 2)
  assert.equal(listRes.pipelines[0].pipelineId, 9002)
  assert.equal(listRes.pipelines[0].source, 'summary')
  assert.equal(listRes.pipelines[0].pipelineUrl, 'https://ccloud.example.invalid/pipelines/9002')
  assert.equal(listRes.pipelines[1].pipelineId, 9003)
  assert.equal(listRes.pipelines[1].pipelineUrl, null, 'Non-http(s) URLs must be stripped to null')

  // Verify buildDatabaseChangeCliArgs does not fabricate optional flags
  const plainArgs = buildDatabaseChangeCliArgs('database-change', {
    clusterId: 12,
    resourceId: 4001,
    sqlFilePath: '/tmp/change.sql'
  })
  assert.equal(plainArgs.includes('--need-dba-approval'), false)
  assert.equal(plainArgs.includes('--need-verify'), false)
  assert.equal(plainArgs.includes('--yes'), true)

  // Verify parseSqlAuditOutput & parsePipelineSearchOutput edge cases
  assert.equal(parseSqlAuditOutput('not-json', 'ALTER TABLE t ADD COLUMN c INT;').ok, true)
  assert.deepEqual(parsePipelineSearchOutput('not-json'), { count: 0, items: [] })
})

function installDbChangeMockCli(logPath: string): () => void {
  const dir = mkdtempSync(path.join(tmpdir(), 'db-studio-dbchange-cli-'))
  const binDir = path.join(dir, '.local', 'bin')
  mkdirSync(binDir, { recursive: true })
  const cliPath = path.join(binDir, 'ccloud-cli')
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const sqlFileIdx = args.indexOf('--sql-file');
const sqlText = sqlFileIdx >= 0 ? fs.readFileSync(args[sqlFileIdx + 1], 'utf8') : '';
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, sqlText }) + '\\n');

if (sqlText.includes('TRIGGER_AUTH_ERR')) {
  process.stderr.write('[AUTH_REQUIRED] 请先执行 ccloud-cli auth login');
  process.exit(1);
}
if (sqlText.includes('TRIGGER_UNCONFIRMED')) {
  process.stdout.write(JSON.stringify({
    data: {
      resultState: 'STARTED_UNCONFIRMED',
      psdcloudId: 12,
      pipelineId: 7701,
      pipelineUrl: 'https://ccloud.example.invalid/pipelines/7701'
    }
  }));
  process.exit(0);
}
if (sqlText.includes('TRIGGER_UNKNOWN')) {
  process.stderr.write('DATABASE_CHANGE_START_OUTCOME_UNKNOWN');
  process.exit(1);
}
if (args[0] === 'pipeline' && args[1] === 'sql-audit') {
  process.stdout.write(JSON.stringify({
    data: {
      passed: true,
      summary: 'SQL 预审通过',
      templateCode: 'DATABASE_CHANGE',
      warnings: [],
      details: ['语句校验通过']
    }
  }));
  process.exit(0);
}
if (args[0] === 'pipeline' && args[1] === 'database-change') {
  process.stdout.write(JSON.stringify({
    data: {
      psdcloudId: Number(args[args.indexOf('--cluster-id') + 1] || 12),
      pipelineId: 7702,
      pipelineState: 'RUNNING',
      templateCode: 'DATABASE_CHANGE',
      pipelineUrl: 'https://ccloud.example.invalid/pipelines/7702',
      currentSeq: 1
    }
  }));
  process.exit(0);
}
if (args[0] === 'pipeline' && args[1] === 'search') {
  process.stdout.write(JSON.stringify({
    data: {
      count: 1,
      data: [{
        psdcloudId: 12,
        pipelineId: 7702,
        name: 'orders_db pipeline #7702',
        state: 'RUNNING',
        currentNode: { title: 'SQL 执行', state: 'RUNNING', nodeId: 2 },
        updateTime: '2026-12-28 15:00:00',
        pipelineUrl: 'https://ccloud.example.invalid/pipelines/7702'
      }]
    }
  }));
  process.exit(0);
}
if (args[0] === 'pipeline' && args[1] === 'summary') {
  process.stdout.write(JSON.stringify({
    data: {
      psdcloudId: 12,
      pipelineId: 7701,
      name: 'orders_db pipeline #7701',
      state: 'WAITING_APPROVAL',
      pipelineUrl: 'https://ccloud.example.invalid/pipelines/7701'
    }
  }));
  process.exit(0);
}
process.stdout.write(JSON.stringify({ data: {} }));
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

test('E2E bundled worker: 3 CCloud DB-change RPCs, legacy .ccloud.yml enrichment, read-only db.query guard, and non-CCloud hard rejection', async () => {
  const wsDir = mkdtempSync(path.join(tmpdir(), 'db-studio-dbchange-ws-'))
  const logPath = path.join(wsDir, 'cli.log')
  const restoreCli = installDbChangeMockCli(logPath)
  const sqlite = createTempSqlite()

  writeFileSync(
    path.join(wsDir, '.ccloud.yml'),
    [
      'version: 1',
      'clusters:',
      '  - id: 12',
      '    name: cluster-test-demo',
      '  - id: 21',
      '    name: cluster-pro-demo',
      'apps:',
      '  - appId: app-demo-test',
      '    appName: orders-service',
      '    clusterId: 12',
      '    envType: fat',
      '    teamId: team-orders',
      '  - appId: app-demo-pro',
      '    appName: orders-service',
      '    clusterId: 21',
      '    envType: pro',
      '    teamId: team-orders',
      'resources:',
      '  MySQL:',
      '    - resourceType: MySQL',
      '      clusterId: 12',
      '      resourceId: 4001',
      '      name: orders_test',
      '      identity: orders_db',
      '      masterHost: db-test.example.invalid',
      '      teamId: team-orders',
      '  PolarDB:',
      '    - resourceType: PolarDB',
      '      clusterId: 21',
      '      resourceId: 4002',
      '      name: orders_pro',
      '      identity: orders_db',
      '      masterHost: db-pro.example.invalid',
      '      teamId: team-orders'
    ].join('\n'),
    'utf8'
  )

  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'ws-dbchange', branch: 'feat/test', displayName: 'orders', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-dbchange', kind: 'folder', name: 'orders', path: wsDir, branch: 'feat/test', hostId: 'local' }],
        truncated: false
      }
    }
  })

  const main = await loadBundle()
  const worker = await mountWorker(main, { host })
  try {
    // 1. Save a non-CCloud SQLite connection and confirm all 3 RPCs hard-reject it with 0 CLI calls.
    const savedSqlite = await worker.request('db.connections.save', {
      connection: { ...fixtureConnection(sqlite.path), name: 'Local SQLite' },
      workspaceId: 'ws-dbchange'
    })
    assert.equal(savedSqlite.ok, true)
    if (!savedSqlite.ok) return

    const sqliteAudit = await worker.request('db.ccloud.sqlAudit', {
      connectionId: savedSqlite.connection.id,
      sql: 'UPDATE users SET active = 1 WHERE id = 1;'
    })
    assert.equal(sqliteAudit.ok, false)
    assert.match(sqliteAudit.error ?? '', /仅 CCloud/)

    const sqliteSubmit = await worker.request('db.ccloud.submitDbChange', {
      connectionId: savedSqlite.connection.id,
      sql: 'UPDATE users SET active = 1 WHERE id = 1;',
      confirmed: true
    })
    assert.equal(sqliteSubmit.ok, false)
    assert.equal(sqliteSubmit.outcome, 'failed')

    const sqliteList = await worker.request('db.ccloud.listDbChangePipelines', {
      connectionId: savedSqlite.connection.id
    })
    assert.equal(sqliteList.ok, false)

    // 2. Handoff minimal CCloud connection (missing appId/clusterName/teamId) -> smoothly enriched from .ccloud.yml!
    const handoffTest = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-dbchange',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 12,
        resourceId: 4001,
        resourceType: 'MySQL',
        database: 'orders_db',
        env: 'fat',
        password: 'must-be-stripped-everywhere'
      }
    })
    assert.equal(handoffTest.ok, true)
    if (!handoffTest.ok) return
    assert.equal(handoffTest.connection.ccloud?.appId, 'app-demo-test')
    assert.equal(handoffTest.connection.ccloud?.appName, 'orders-service')
    assert.equal(handoffTest.connection.ccloud?.clusterName, 'cluster-test-demo')
    assert.equal(handoffTest.connection.ccloud?.teamId, 'team-orders')
    assert.equal(host.data().secrets[secretKey(handoffTest.connection.id)], undefined)

    // Upper db.query remains strictly read-only for CCloud!
    const writeQueryBlocked = await worker.request('db.query', {
      connectionId: handoffTest.connection.id,
      sql: 'UPDATE orders SET status = 1 WHERE id = 1;'
    })
    assert.equal(writeQueryBlocked.ok, false)

    // 3. db.ccloud.sqlAudit succeeds and attaches local CREATE INDEX reminder.
    const audit = await worker.request('db.ccloud.sqlAudit', {
      connectionId: handoffTest.connection.id,
      sql: 'CREATE INDEX idx_order_no ON orders(order_no);'
    })
    assert.equal(audit.ok, true)
    assert.equal(audit.passed, true)
    assert.equal(audit.hasCreateIndexWarning, true)
    assert.equal(audit.routingMeta?.clusterName, 'cluster-test-demo')

    // 4. db.ccloud.submitDbChange: confirmed:false rejected, confirmed:true succeeds, uncertain states lock retry.
    const unconfirmedFlag = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffTest.connection.id,
      sql: 'ALTER TABLE orders ADD COLUMN memo VARCHAR(64);',
      confirmed: false
    })
    assert.equal(unconfirmedFlag.ok, false)

    const submitted = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffTest.connection.id,
      sql: 'ALTER TABLE orders ADD COLUMN memo VARCHAR(64);',
      confirmed: true
    })
    assert.equal(submitted.ok, true)
    assert.equal(submitted.outcome, 'started_confirmed')
    assert.equal(submitted.pipelineId, 7702)
    assert.equal(submitted.pipelineUrl, 'https://ccloud.example.invalid/pipelines/7702')

    const startedUnconfirmed = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffTest.connection.id,
      sql: '-- TRIGGER_UNCONFIRMED\nUPDATE orders SET memo = "a" WHERE id = 1;',
      confirmed: true
    })
    assert.equal(startedUnconfirmed.outcome, 'started_unconfirmed')
    assert.equal(startedUnconfirmed.retryBlocked, true)

    const outcomeUnknown = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffTest.connection.id,
      sql: '-- TRIGGER_UNKNOWN\nUPDATE orders SET memo = "b" WHERE id = 2;',
      confirmed: true
    })
    assert.equal(outcomeUnknown.ok, false)
    assert.equal(outcomeUnknown.outcome, 'outcome_unknown')
    assert.equal(outcomeUnknown.retryBlocked, true)

    // 5. AUTH_REQUIRED propagation
    const authRes = await worker.request('db.ccloud.sqlAudit', {
      connectionId: handoffTest.connection.id,
      sql: '-- TRIGGER_AUTH_ERR\nUPDATE orders SET memo = "c" WHERE id = 3;'
    })
    assert.equal(authRes.ok, false)
    assert.equal(authRes.authRequired, true)

    // 6. PRO handoff allows confirmed submission without optional flags (omitting them from CLI),
    //    and blocks needVerify === true when verifyStep is empty.
    const handoffPro = await worker.request('db.ccloud.handoff', {
      workspaceId: 'ws-dbchange',
      handoff: {
        version: 1,
        source: 'ccloud-hub',
        clusterId: 21,
        resourceId: 4002,
        resourceType: 'PolarDB',
        database: 'orders_db',
        env: 'pro',
        isPro: true
      }
    })
    assert.equal(handoffPro.ok, true)
    if (!handoffPro.ok) return

    const proMinimalAllowed = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffPro.connection.id,
      sql: 'ALTER TABLE orders ADD COLUMN memo_minimal VARCHAR(64);',
      confirmed: true
    })
    assert.equal(proMinimalAllowed.ok, true)
    assert.equal(proMinimalAllowed.outcome, 'started_confirmed')
    const loggedCalls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { args: string[]; sqlText: string })
    const minimalCliCall = loggedCalls.find((entry) => entry.sqlText.includes('memo_minimal'))
    assert.ok(minimalCliCall, 'Expected PRO minimal submit to invoke ccloud-cli')
    assert.equal(minimalCliCall.args.includes('--need-dba-approval'), false)
    assert.equal(minimalCliCall.args.includes('--no-need-dba-approval'), false)
    assert.equal(minimalCliCall.args.includes('--need-verify'), false)
    assert.equal(minimalCliCall.args.includes('--no-need-verify'), false)
    assert.equal(minimalCliCall.args.includes('--verify-step'), false)

    const proEmptyVerifyBlocked = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffPro.connection.id,
      sql: 'ALTER TABLE orders ADD COLUMN memo_bad_verify VARCHAR(64);',
      confirmed: true,
      needVerify: true,
      verifyStep: '   '
    })
    assert.equal(proEmptyVerifyBlocked.ok, false)
    assert.match(proEmptyVerifyBlocked.message, /verifyStep/)

    const proAllowed = await worker.request('db.ccloud.submitDbChange', {
      connectionId: handoffPro.connection.id,
      sql: 'ALTER TABLE orders ADD COLUMN memo VARCHAR(64);',
      confirmed: true,
      needDbaApproval: true,
      needVerify: true,
      verifyStep: 'SELECT COUNT(*) FROM orders'
    })
    assert.equal(proAllowed.ok, true)
    assert.equal(proAllowed.outcome, 'started_confirmed')

    // 7. db.ccloud.listDbChangePipelines returns merged summary + search items with validated URLs
    const listed = await worker.request('db.ccloud.listDbChangePipelines', {
      connectionId: handoffTest.connection.id,
      pipelineId: 7701,
      psdcloudId: 12
    })
    assert.equal(listed.ok, true)
    assert.equal(listed.pipelines.length, 2)
    assert.equal(listed.pipelines[0].pipelineId, 7701)
    assert.equal(listed.pipelines[1].pipelineId, 7702)

    assert.deepEqual(worker.refusals, [])
    assert.deepEqual(host.refusals, [])
  } finally {
    await worker.deactivate()
    restoreCli()
    sqlite.cleanup()
    rmSync(wsDir, { recursive: true, force: true })
  }
})

test('Webview UI & CSS contracts: CCloud Hub restrained style, optional PRO checkboxes, layout below SQL query/result, and theme tokens', () => {
  const appSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'app.ts'), 'utf8')
  const cssSrc = readFileSync(path.join(process.cwd(), 'src', 'web', 'styles.css'), 'utf8')

  // CCloud-only guard so normal direct connections have zero UI interference.
  assert.match(appSrc, /if \(!conn \|\| conn\.engine !== 'ccloud' \|\| !conn\.ccloud\) return ''/)
  assert.match(appSrc, /带入下方数据库变更/)
  assert.match(appSrc, /从上方查询带入/)
  assert.match(appSrc, /数据库变更/)
  assert.match(appSrc, /SQL 预审/)
  assert.match(appSrc, /提交数据库变更…/)
  assert.match(appSrc, /只读状态检查/)
  assert.match(appSrc, /查询历史变更流水线（只读）/)
  assert.match(appSrc, /需要 DBA 审批/)
  assert.match(appSrc, /执行后验证/)
  assert.match(appSrc, /PRO 环境数据库变更（高危）/)
  assert.match(appSrc, /ccloud-db-change-confirm/)
  assert.match(appSrc, /danger-solid-btn/)
  assert.match(appSrc, /ccloud-kv/)
  assert.match(appSrc, /ccloud-readonly-section/)
  assert.match(appSrc, /request\('db\.ccloud\.sqlAudit'/)
  assert.match(appSrc, /request\('db\.ccloud\.submitDbChange'/)
  assert.match(appSrc, /request\('db\.ccloud\.listDbChangePipelines'/)
  assert.match(appSrc, /sanitizeExternalUrl/)
  assert.match(appSrc, /started_unconfirmed/)
  assert.match(appSrc, /outcome_unknown/)

  // Both optional switches default to false in all environments (including PRO),
  // with zero raw CLI flags or noisy PRO-mandatory / locked banners in UI templates.
  assert.match(appSrc, /needDbaApproval:\s*false,\s*\n\s*needVerify:\s*false,/)
  assert.equal(appSrc.includes('PRO 必选'), false)
  assert.equal(appSrc.includes('PRO 必填'), false)
  assert.equal(appSrc.includes('--need-dba-approval'), false)
  assert.equal(appSrc.includes('--need-verify'), false)
  assert.equal(appSrc.includes('部分展示元信息缺失'), false)
  assert.equal(appSrc.includes('🔒 目标锁定'), false)

  // Layout order: DB-change panel renders strictly AFTER SQL editor & result toolbar in query pane.
  const queryPaneStart = appSrc.indexOf('<div class="pane query-pane"')
  const editorIdx = appSrc.indexOf('<div class="editor-section"', queryPaneStart)
  const resultBarIdx = appSrc.indexOf('<div class="result-bar">', queryPaneStart)
  const dbChangeIdx = appSrc.indexOf('${renderCCloudDbChangeSectionHtml(tab, connection)}', queryPaneStart)
  assert.ok(queryPaneStart >= 0 && editorIdx > queryPaneStart && resultBarIdx > editorIdx && dbChangeIdx > resultBarIdx)

  // CSS follows --orca-* theme tokens, CCloud Hub borderless KV, neutral left-bar notice, and PRO solid danger button.
  assert.match(cssSrc, /\.ccloud-db-change\s*\{[^}]*var\(--orca-card\)/)
  assert.match(cssSrc, /\.ccloud-kv\s*\{[^}]*grid-template-columns:\s*max-content\s+minmax\(0,\s*1fr\)/)
  assert.match(cssSrc, /\.ccloud-notice\s*\{[^}]*border-left:\s*3px\s+solid/)
  assert.match(cssSrc, /\.ccloud-pro-alert\s*\{/)
  assert.match(cssSrc, /\.danger-solid-btn/)
})
