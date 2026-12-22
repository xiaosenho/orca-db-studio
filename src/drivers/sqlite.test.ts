import { assert, test } from 'orca/testing'
import { loadBundle } from '../bundle'
import { createTempSqlite, fixtureConnection } from '../test-helpers'

test('SqliteDriver inspects schemas, tables, views and columns', async () => {
  const { SqliteDriver } = await loadBundle()
  const fixture = createTempSqlite()
  const driver = new SqliteDriver()
  try {
    await driver.connect(fixtureConnection(fixture.path))
    assert.deepEqual(await driver.listSchemas(), ['main'])
    const tables = await driver.listTables('main')
    assert.deepEqual(tables.map((t) => [t.name, t.kind]), [['users', 'table'], ['active_users', 'view']])
    const users = tables.find((t) => t.name === 'users')!
    assert.deepEqual(users.columns.map((c) => [c.name, c.type, c.key, c.nullable]), [
      ['id', 'INTEGER', 'PK', false],
      ['name', 'TEXT', '', false],
      ['email', 'TEXT', '', true],
      ['active', 'INTEGER', '', true]
    ])
    const rows = await driver.query('SELECT id, name, email FROM users ORDER BY id', { rowLimit: 2 })
    assert.equal(rows.kind, 'rows')
    assert.deepEqual(rows.columns, ['id', 'name', 'email'])
    assert.equal(rows.rows.length, 2)
    assert.equal(rows.truncated, true)
    assert.deepEqual(rows.rows[0], [1, 'Ada', 'ada@example.com'])
    assert.equal(driver.tableSelectSql('main', 'users', 50, 0), 'SELECT * FROM "main"."users" LIMIT 50 OFFSET 0')
  } finally {
    await driver.close()
    fixture.cleanup()
  }
})

test('SqliteDriver executes writes and reports affected rows', async () => {
  const { withDriver } = await loadBundle()
  const fixture = createTempSqlite()
  try {
    await withDriver(fixtureConnection(fixture.path), async (driver) => {
      const inserted = await driver.query("INSERT INTO users (id, name) VALUES (4, 'Lin')", { rowLimit: 200 })
      assert.equal(inserted.kind, 'write')
      assert.equal(inserted.rowsAffected, 1)
      const updated = await driver.query("UPDATE users SET name = 'Lin2' WHERE id = 4", { rowLimit: 200 })
      assert.equal(updated.rowsAffected, 1)
      const rows = await driver.query('SELECT name FROM users WHERE id = 4', { rowLimit: 200 })
      assert.deepEqual(rows.rows, [['Lin2']])
    })
  } finally {
    fixture.cleanup()
  }
})

test('read-only SQLite connections reject writes at driver and database level', async () => {
  const { withDriver } = await loadBundle()
  const fixture = createTempSqlite()
  try {
    await withDriver(fixtureConnection(fixture.path, true), async (driver) => {
      const read = await driver.query('SELECT COUNT(*) FROM users', { rowLimit: 200 })
      assert.deepEqual(read.rows, [[3]])
      let threw = false
      try {
        // Bypassing the worker guard still cannot write to a read-only DatabaseSync.
        await driver.query('DELETE FROM users', { rowLimit: 200 })
      } catch (error) {
        threw = true
        assert.match(String(error), /readonly|read-only/i)
      }
      assert.equal(threw, true)
    })
  } finally {
    fixture.cleanup()
  }
})
