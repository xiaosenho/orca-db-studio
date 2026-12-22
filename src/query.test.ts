import { assert, test } from 'orca/testing'
import { assertReadOnlyStatement, boundedSql, hasMultipleStatements, normalizeResult, quoteTable } from './query'

test('read-only guard allows reads and rejects writes, CTE writes and stacked statements', () => {
  assertReadOnlyStatement('SELECT * FROM users;', true)
  assertReadOnlyStatement('-- comment\nWITH c AS (SELECT 1) SELECT * FROM c', true)
  assertReadOnlyStatement('SHOW TABLES', true)
  assertReadOnlyStatement('PRAGMA table_info(users)', true)
  assertReadOnlyStatement('SELECT "delete" FROM users', true)
  assertReadOnlyStatement('DELETE FROM users', false)

  for (const sql of [
    'INSERT INTO users VALUES (1)',
    'UPDATE users SET name = "x"',
    'DELETE FROM users',
    'DROP TABLE users',
    'PRAGMA journal_mode=WAL',
    'WITH c AS (SELECT 1) DELETE FROM users',
    'SELECT * FROM users; DROP TABLE users',
    'SELECT * FROM users FOR UPDATE',
    'SELECT * FROM users INTO OUTFILE "/tmp/x"'
  ]) {
    assert.throws(() => assertReadOnlyStatement(sql, true), /Read-only|reject|not allowed|single/i)
  }
  assert.equal(hasMultipleStatements('SELECT 1; SELECT 2'), true)
  assert.equal(hasMultipleStatements("SELECT ';';"), false)
})

test('boundedSql and quoteTable produce safe dialect SQL', () => {
  assert.equal(boundedSql('SELECT * FROM users;', 201), 'SELECT * FROM users LIMIT 201')
  assert.equal(boundedSql('SELECT * FROM users LIMIT 5', 201), 'SELECT * FROM users LIMIT 5')
  assert.equal(boundedSql('SELECT 1 UNION SELECT 2', 201), 'SELECT 1 UNION SELECT 2')
  assert.equal(boundedSql('DELETE FROM users', 201), 'DELETE FROM users')
  assert.equal(quoteTable('my"schema', 'us`ers', 'mysql'), '`my"schema`.`us``ers`')
  assert.equal(quoteTable('my"schema', 'users', 'postgres'), '"my""schema"."users"')
})

test('normalizeResult caps output well below the 1 MiB protocol limit', () => {
  const big = 'x'.repeat(5000)
  const result = normalizeResult({
    kind: 'rows',
    columns: ['id', 'payload'],
    rows: Array.from({ length: 1500 }, (_, i) => [i, big]),
    truncated: false
  }, 12, { limit: 200 })
  assert.equal(result.truncated, true)
  assert.equal(result.kind, 'rows')
  assert.ok(JSON.stringify(result).length < 1024 * 1024)
  assert.ok(result.rowCount < 1500)
  assert.equal(typeof result.rows[0][1], 'string')
  assert.equal(String(result.rows[0][1]).length, 1001)

  const mixed = normalizeResult({
    kind: 'rows',
    columns: ['bigint', 'blob', 'date', 'obj'],
    rows: [[BigInt(42), new Uint8Array([1, 2, 3]), new Date('2026-01-01T00:00:00Z'), { a: 1 }]]
  }, 1)
  assert.deepEqual(mixed.rows[0], ['42', '<binary 3 bytes>', '2026-01-01T00:00:00.000Z', '{"a":1}'])
})
