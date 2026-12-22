import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { loadBundle } from './bundle'
import { STORAGE_ACTIVE, STORAGE_CONNECTIONS } from './connections'
import { createTempSqlite, fixtureConnection } from './test-helpers'
import type { ColumnInfo, RowEdit } from './protocol'
import { buildEditStatement, buildTableSelectSql, sqlString } from './sqlgen'

const columns: ColumnInfo[] = [
  { name: 'id', type: 'INTEGER', nullable: false, key: 'PK' },
  { name: 'name', type: 'TEXT', nullable: false, key: '' },
  { name: 'email', type: 'TEXT', nullable: true, key: '' }
]

function seed(path: string, overrides: Record<string, unknown> = {}) {
  const meta = { ...fixtureConnection(path), id: 'sqlite-1', ...overrides }
  const host = mockHost({
    storage: { [STORAGE_CONNECTIONS]: [meta], [STORAGE_ACTIVE]: 'sqlite-1' }
  })
  return { host, meta }
}

test('SQL builders quote identifiers, escape literals and bind edit values', () => {
  assert.equal(sqlString("O'Reilly", 'sqlite'), "'O''Reilly'")
  assert.equal(sqlString('a\\b', 'mysql'), "'a\\\\b'")

  const select = buildTableSelectSql('sqlite', 'main', 'users', {
    limit: 10,
    offset: 5,
    sort: [{ column: 'name', dir: 'desc' }],
    filters: [{ column: 'email', op: 'isNull' }],
    columns: columns.map((column) => column.name)
  })
  assert.equal(select, 'SELECT * FROM "main"."users" WHERE "email" IS NULL ORDER BY "name" DESC LIMIT 10 OFFSET 5')

  const insert = buildEditStatement('sqlite', 'main', 'users',
    { kind: 'insert', tempId: 'n1', values: { name: "O'Reilly", email: null } }, columns)
  assert.equal(insert.text, 'INSERT INTO "main"."users" ("email", "name") VALUES (?, ?)')
  assert.deepEqual(insert.params, [null, "O'Reilly"])
  assert.match(insert.preview, /O''Reilly/)

  const update = buildEditStatement('postgres', 'main', 'users',
    { kind: 'update', tempId: 'u1', key: { id: 1 }, values: { name: 'New', email: 'x@y.z' } }, columns)
  assert.equal(update.text, 'UPDATE "main"."users" SET "email" = $1, "name" = $2 WHERE "id" = $3')
  assert.deepEqual(update.params, ['x@y.z', 'New', 1])

  const remove = buildEditStatement('sqlite', 'main', 'users',
    { kind: 'delete', tempId: 'd1', key: { id: 1 } }, columns)
  assert.equal(remove.text, 'DELETE FROM "main"."users" WHERE "id" = ?')
  assert.deepEqual(remove.params, [1])

  const noPk: ColumnInfo[] = [{ name: 'name', type: 'TEXT', nullable: true, key: '' }]
  assert.throws(() => buildEditStatement('sqlite', 'main', 'users',
    { kind: 'delete', tempId: 'x', key: { name: 'a' } }, noPk), /no primary key/i)
  assert.throws(() => buildEditStatement('sqlite', 'main', 'users',
    { kind: 'insert', tempId: 'x', values: { unknown: 'a' } }, columns), /Unknown or unsafe column/i)
})

test('worker returns DDL and applies sorted/filtered table pages', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path)
  const worker = await mountWorker(main, { host })
  try {
    const ddl = await worker.request('db.ddl', { schema: 'main', table: 'users' })
    assert.equal(ddl.ok, true)
    if (ddl.ok) {
      assert.match(ddl.ddl, /CREATE TABLE users/)
      assert.match(ddl.ddl, /id INTEGER PRIMARY KEY/)
    }

    const sorted = await worker.request('db.table', {
      schema: 'main', table: 'users',
      sort: [{ column: 'name', dir: 'desc' }],
      filters: [{ column: 'active', op: 'eq', value: '1' }],
      limit: 10
    })
    assert.equal(sorted.ok, true)
    if (sorted.ok) {
      assert.deepEqual(sorted.result.rows.map((row) => row[1]), ['Grace', 'Ada'])
      assert.deepEqual(sorted.result.columnTypes, ['INTEGER', 'TEXT', 'TEXT', 'INTEGER'])
    }

    const nullFilter = await worker.request('db.table', {
      schema: 'main', table: 'users',
      filters: [{ column: 'email', op: 'isNull' }], limit: 10
    })
    assert.equal(nullFilter.ok, true)
    if (nullFilter.ok) assert.equal(nullFilter.result.rowCount, 1)

    const blocked = await worker.request('db.table', {
      schema: 'main', table: 'users',
      filters: [{ column: 'email; DROP TABLE users', op: 'eq', value: 'x' }], limit: 10
    })
    assert.equal(blocked.ok, false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('worker previews then commits grid inserts/updates/deletes in one transaction', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path)
  const worker = await mountWorker(main, { host })
  try {
    const insert: RowEdit = { kind: 'insert', tempId: 'n1', values: { id: 10, name: 'Lin', email: 'lin@example.com' } }
    const preview = await worker.request('db.edits', { schema: 'main', table: 'users', edits: [insert], mode: 'preview' })
    assert.equal(preview.ok, true)
    if (preview.ok) {
      assert.equal(preview.mode, 'preview')
      assert.match(preview.sql[0], /INSERT INTO "main"\."users"/)
    }
    // Nothing was actually written in preview mode.
    const before = await worker.request('db.query', { sql: 'SELECT COUNT(*) FROM users' })
    if (before.ok) assert.deepEqual(before.result.rows, [[3]])

    const commit = await worker.request('db.edits', {
      schema: 'main', table: 'users',
      edits: [
        insert,
        { kind: 'update', tempId: 'u1', key: { id: 2 }, values: { name: 'Grace2' } },
        { kind: 'delete', tempId: 'd1', key: { id: 3 } }
      ]
    })
    assert.equal(commit.ok, true)
    if (commit.ok) {
      assert.equal(commit.mode, 'commit')
      assert.equal(commit.sql.length, 3)
      assert.equal(commit.rowsAffected, 3)
    }

    const after = await worker.request('db.query', { sql: 'SELECT id, name FROM users ORDER BY id' })
    if (after.ok) {
      assert.deepEqual(after.result.rows, [[1, 'Ada'], [2, 'Grace2'], [10, 'Lin']])
    }

    // A failing batch rolls the whole transaction back.
    const failed = await worker.request('db.edits', {
      schema: 'main', table: 'users',
      edits: [
        { kind: 'insert', tempId: 'n2', values: { id: 20, name: 'Temp' } },
        { kind: 'insert', tempId: 'n3', values: { id: 1, name: 'Duplicate PK' } }
      ]
    })
    assert.equal(failed.ok, false)
    const unchanged = await worker.request('db.query', { sql: 'SELECT COUNT(*) FROM users' })
    if (unchanged.ok) assert.deepEqual(unchanged.result.rows, [[3]])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('worker rejects grid edits on read-only and production connections', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const edits: RowEdit[] = [{ kind: 'insert', tempId: 'n1', values: { id: 5, name: 'Blocked' } }]

  const ro = seed(fixture.path, { readOnly: true })
  const roWorker = await mountWorker(main, { host: ro.host })
  try {
    const answer = await roWorker.request('db.edits', { schema: 'main', table: 'users', edits })
    assert.equal(answer.ok, false)
    if (!answer.ok) assert.match(answer.error, /read-only/i)
  } finally {
    await roWorker.deactivate()
  }

  const prod = seed(fixture.path, { production: true })
  const prodWorker = await mountWorker(main, { host: prod.host })
  try {
    const denied = await prodWorker.request('db.edits', { schema: 'main', table: 'users', edits })
    assert.equal(denied.ok, false)
    if (!denied.ok) assert.match(denied.error, /production/i)
    const allowed = await prodWorker.request('db.edits', {
      schema: 'main', table: 'users', edits, allowProduction: true
    })
    assert.equal(allowed.ok, true)
  } finally {
    await prodWorker.deactivate()
    fixture.cleanup()
  }
})
