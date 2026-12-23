import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { loadBundle } from './bundle'
import { STORAGE_ACTIVE, STORAGE_CONNECTIONS, secretKey } from './connections'
import { createTempSqlite, fixtureConnection } from './test-helpers'
import type { ConnectionMeta } from './protocol'

function seed(path: string, readOnly = false) {
  const meta: ConnectionMeta = { ...fixtureConnection(path, readOnly), id: 'sqlite-1' }
  const host = mockHost({
    storage: { [STORAGE_CONNECTIONS]: [meta], [STORAGE_ACTIVE]: 'sqlite-1' }
  })
  return { host, meta }
}

test('worker serves connection list, schema browser and paged table rows', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path)
  const worker = await mountWorker(main, { host })
  try {
    const list = await worker.request('db.connections.list')
    assert.equal(list.connections.length, 1)
    assert.equal(list.activeId, 'sqlite-1')
    assert.equal(list.rowLimit, 200)

    const schema = await worker.request('db.schema')
    assert.equal(schema.ok, true)
    if (!schema.ok) return
    assert.deepEqual(schema.schemas, ['main'])
    assert.equal(schema.activeSchema, 'main')
    assert.deepEqual(schema.tables.map((t) => t.name), ['users', 'active_users'])
    const users = schema.tables.find((t) => t.name === 'users')!
    assert.equal(users.columns[0].key, 'PK')
    assert.equal(users.columns[2].nullable, true)

    const first = await worker.request('db.table', { schema: 'main', table: 'users', limit: 2, offset: 0 })
    assert.equal(first.ok, true)
    if (!first.ok) return
    assert.deepEqual(first.result.columns, ['id', 'name', 'email', 'active'])
    assert.equal(first.result.rowCount, 2)
    assert.equal(first.result.truncated, true)
    assert.deepEqual(first.result.rows[0], [1, 'Ada', 'ada@example.com', 1])

    const second = await worker.request('db.table', { schema: 'main', table: 'users', limit: 2, offset: 2 })
    assert.equal(second.ok, true)
    if (second.ok) {
      assert.equal(second.result.rowCount, 1)
      assert.deepEqual(second.result.rows[0], [3, 'Alan', null, 0])
    }
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('worker runs SELECT and writes, rejects writes on read-only connections and records history', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path)
  const worker = await mountWorker(main, { host })
  try {
    const select = await worker.request('db.query', { sql: 'SELECT id, name FROM users ORDER BY id', limit: 10 })
    assert.equal(select.ok, true)
    if (select.ok) {
      assert.equal(select.result.kind, 'rows')
      assert.equal(select.result.rowCount, 3)
      assert.deepEqual(select.result.columns, ['id', 'name'])
    }

    const syntaxError = await worker.request('db.query', { sql: 'SELECT * FROM missing_table' })
    assert.equal(syntaxError.ok, false)
    if (!syntaxError.ok) assert.match(syntaxError.error, /no such table/i)

    const write = await worker.request('db.query', { sql: "INSERT INTO users (id, name) VALUES (9, 'New')" })
    assert.equal(write.ok, true)
    if (write.ok) {
      assert.equal(write.result.kind, 'write')
      assert.equal(write.result.rowsAffected, 1)
    }

    const history = await worker.request('db.history')
    assert.equal(history.entries.length, 3)
    assert.equal(history.entries[0].ok, true)
    assert.equal(history.entries[1].ok, false)

    // Rejects stacked statements on any connection.
    const blocked = await worker.request('db.query', { sql: 'SELECT 1; DELETE FROM users' })
    assert.equal(blocked.ok, false)
    if (!blocked.ok) assert.match(blocked.error, /one SQL statement/i)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('read-only connection metadata rejects non-read SQL at the worker boundary', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path, true)
  const worker = await mountWorker(main, { host })
  try {
    for (const sql of ['UPDATE users SET name="x"', 'DROP TABLE users', 'WITH c AS (SELECT 1) DELETE FROM users']) {
      const answer = await worker.request('db.query', { sql })
      assert.equal(answer.ok, false, sql)
      if (!answer.ok) assert.match(answer.error, /Read-only/i)
    }
    const ok = await worker.request('db.query', { sql: 'SELECT COUNT(*) FROM users' })
    assert.equal(ok.ok, true)
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('connection CRUD tests before saving, stores password only in secrets and posts changes', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const host = mockHost({})
  const worker = await mountWorker(main, { host })
  try {
    const bad = await worker.request('db.connections.test', {
      connection: fixtureConnection('/nonexistent/path/nope.db'),
      password: 'never-log-me'
    })
    assert.equal(bad.ok, false)
    if (!bad.ok) assert.match(bad.error ?? '', /unable to open|no such file/i)

    const good = await worker.request('db.connections.test', {
      connection: fixtureConnection(fixture.path),
      password: 'never-log-me'
    })
    assert.equal(good.ok, true)

    const saved = await worker.request('db.connections.save', {
      connection: fixtureConnection(fixture.path),
      password: 'never-log-me'
    })
    assert.equal(saved.ok, true)
    if (!saved.ok) return
    assert.equal('password' in saved.connection, false)
    assert.equal(host.data().secrets[secretKey(saved.connection.id)], 'never-log-me')
    assert.equal(JSON.stringify(host.data().storage).includes('never-log-me'), false)
    assert.equal(worker.posts.length, 1)
    assert.equal(worker.posts[0].event, 'db.changed')
    assert.equal(JSON.stringify(worker.posts).includes('never-log-me'), false)
    assert.equal(JSON.stringify(worker.logs).includes('never-log-me'), false)

    const limit = await worker.request('db.limit.set', { limit: 25 })
    assert.equal(limit.rowLimit, 25)
    assert.equal((await worker.request('db.connections.list')).rowLimit, 25)

    const removal = await worker.request('db.connections.delete', { id: saved.connection.id })
    assert.equal(removal.connections.length, 0)
    assert.equal(removal.activeId, null)
    assert.equal(secretKey(saved.connection.id) in (host.data().secrets ?? {}), false)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('migrates v0.6.x per-workspace connection maps to global keys and preserves secrets', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const current: ConnectionMeta = { ...fixtureConnection(fixture.path), id: 'sqlite-current', name: 'Current' }
  const other: ConnectionMeta = { ...fixtureConnection(fixture.path), id: 'sqlite-other', name: 'Other' }
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'resource_center', branch: 'main', displayName: 'resource_center', terminals: [] }
    },
    storage: {
      'db-studio.connections.byWorkspace': { resource_center: [current], other_ws: [other] },
      'db-studio.active.byWorkspace': { resource_center: 'sqlite-current', other_ws: 'sqlite-other' },
      'db-studio.history.byWorkspace': { resource_center: [{ id: 'h1', connectionId: 'sqlite-current', connectionName: 'Current', sql: 'SELECT 1', at: 1, ok: true, durationMs: 1 }] },
      'db-studio.activeSchemas.byWorkspace': { resource_center: { 'sqlite-current': 'main' } },
      'db-studio.pinnedDatabases.byWorkspace': { resource_center: ['sqlite-current:main'] },
      'db-studio.workbench.byWorkspace': { resource_center: { version: 1, tabs: [] } }
    },
    secrets: { [secretKey('sqlite-current')]: 'encrypted-secret' }
  })
  const worker = await mountWorker(main, { host })
  try {
    const list = await worker.request('db.connections.list')
    assert.equal(list.connections.length, 1)
    assert.equal(list.connections[0].id, 'sqlite-current')
    assert.equal(list.activeId, 'sqlite-current')
    assert.equal((await worker.request('db.history')).entries.length, 1)
    assert.deepEqual((await worker.request('db.pinnedDatabases.list')).keys, ['sqlite-current:main'])
    const schema = await worker.request('db.schema')
    assert.equal(schema.ok, true)
    if (schema.ok) assert.equal(schema.activeSchema, 'main')

    const data = host.data()
    assert.equal(data.secrets[secretKey('sqlite-current')], 'encrypted-secret')
    assert.equal('db-studio.connections.byWorkspace' in data.storage, false)
    assert.equal('db-studio.active.byWorkspace' in data.storage, false)
    assert.equal('db-studio.activeSchemas.byWorkspace' in data.storage, false)
    assert.equal('db-studio.pinnedDatabases.byWorkspace' in data.storage, false)
    assert.deepEqual(data.storage['db-studio.connections'], [current])
    assert.ok('db-studio.workbench.byWorkspace' in data.storage)

    // Connection data is now global: it does not change when the focused workspace changes.
    host.respond('workspace.readContext', { workspaceId: 'other_ws', branch: 'main', displayName: 'other_ws', terminals: [] })
    const after = await worker.request('db.connections.list')
    assert.equal(after.activeId, 'sqlite-current')
    assert.deepEqual(after.connections.map((c) => c.id), ['sqlite-current'])
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('committed esbuild bundle loads and executes SQLite queries', async () => {
  const main = await loadBundle()
  const fixture = createTempSqlite()
  const { host } = seed(fixture.path)
  const worker = await mountWorker(main, { host })
  try {
    const answer = await worker.request('db.query', { sql: 'SELECT name FROM users ORDER BY id' })
    assert.equal(answer.ok, true)
    if (answer.ok) assert.deepEqual(answer.result.rows, [['Ada'], ['Grace'], ['Alan']])
  } finally {
    await worker.deactivate()
    fixture.cleanup()
  }
})
