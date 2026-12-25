import { assert, test } from 'orca/testing'
import {
  assertReadOnlyStatement,
  boundedSql,
  hasExecutableComment,
  hasMultipleStatements,
  isReadOnlyStatement,
  normalizeResult,
  quoteTable,
  sanitizeErrorMessage,
  sanitizeSql,
  sanitizeSqlForHistory
} from './query'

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

test('P0 SQL sanitizer handles dialect backslash escapes, PG dollar quotes, --/comment bypasses, /*!*/, EXPLAIN writes and lock clauses', () => {
  // PG/SQLite standard strings do NOT treat backslash as escape: `\'` ends the string and exposes `; DROP TABLE`!
  for (const dialect of ['postgres', 'sqlite', 'standard'] as const) {
    assert.equal(hasMultipleStatements("SELECT 'a\\'; DROP TABLE users -- '", dialect), true)
    assert.throws(
      () => assertReadOnlyStatement("SELECT 'a\\'; DROP TABLE users -- '", true, dialect),
      /single|Read-only/i
    )
  }
  // Postgres E'...' escape string literal IS respected.
  assertReadOnlyStatement("SELECT E'it\\'s safe' AS msg", true, 'postgres')
  // MySQL backslash escape inside strings IS respected for normal strings.
  assertReadOnlyStatement("SELECT 'it\\'s safe' AS msg", true, 'mysql')

  // PostgreSQL tagged dollar-quoted strings ($tag$...$tag$ and $$...$$).
  assertReadOnlyStatement('SELECT $body$DELETE FROM users; DROP TABLE t$body$ AS txt', true, 'postgres')
  assert.throws(
    () => assertReadOnlyStatement('SELECT $tag$ok$tag$; DROP TABLE users', true, 'postgres'),
    /single|Read-only/i
  )

  // `--` only starts a comment when followed by whitespace or EOF (fixes `SELECT 1--1; DROP TABLE t` bypass!).
  assert.throws(() => assertReadOnlyStatement('SELECT 1--1; DROP TABLE users', true, 'mysql'), /single|Read-only/i)
  assert.throws(() => assertReadOnlyStatement('SELECT 1--1; DROP TABLE users', true, 'postgres'), /single|Read-only/i)
  assertReadOnlyStatement('SELECT 1 -- valid comment', true, 'mysql')
  assertReadOnlyStatement('SELECT 1--', true, 'mysql')

  // MySQL `#` line comments.
  assertReadOnlyStatement('SELECT 1 # mysql comment', true, 'mysql')
  assert.throws(() => assertReadOnlyStatement('SELECT 1 # comment\n; DROP TABLE users', true, 'mysql'), /single|Read-only/i)

  // MySQL executable conditional comments /*!...*/ must NEVER be silently stripped!
  assert.equal(hasExecutableComment('SELECT /*!50000 1 */', 'mysql'), true)
  assert.match(sanitizeSql('SELECT /*!50000 1; DROP TABLE t */', 'mysql'), /DROP\s+TABLE/i)
  for (const sql of [
    'SELECT /*!50000 1; DROP TABLE users */',
    '/*!50000 DELETE FROM users */',
    'SELECT 1 /*! UNION SELECT 2 */'
  ]) {
    assert.throws(() => assertReadOnlyStatement(sql, true, 'mysql'), /conditional comments|Read-only|reject/i)
  }

  // EXPLAIN write/DDL & EXPLAIN ANALYZE write rejection.
  assertReadOnlyStatement('EXPLAIN SELECT * FROM users', true, 'postgres')
  assertReadOnlyStatement('EXPLAIN ANALYZE SELECT * FROM users', true, 'postgres')
  assertReadOnlyStatement('EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM users', true, 'postgres')
  for (const sql of [
    'EXPLAIN DELETE FROM users',
    'EXPLAIN UPDATE users SET name = \'x\'',
    'EXPLAIN INSERT INTO users VALUES (1)',
    'EXPLAIN ANALYZE DELETE FROM users',
    'EXPLAIN (ANALYZE) UPDATE users SET name = \'x\'',
    'EXPLAIN DROP TABLE users',
    'EXPLAIN SELECT * FROM users FOR UPDATE'
  ]) {
    assert.throws(() => assertReadOnlyStatement(sql, true, 'postgres'), /Read-only|EXPLAIN|Locking|reject/i)
  }

  // PostgreSQL row locking clauses: FOR NO KEY UPDATE / FOR KEY SHARE / FOR UPDATE / FOR SHARE.
  for (const sql of [
    'SELECT * FROM users FOR NO KEY UPDATE',
    'SELECT * FROM users FOR KEY SHARE',
    'SELECT * FROM users FOR UPDATE',
    'SELECT * FROM users FOR SHARE',
    'SELECT * FROM users LOCK IN SHARE MODE'
  ]) {
    assert.throws(() => assertReadOnlyStatement(sql, true, 'postgres'), /Locking|not allowed/i)
  }

  assert.equal(isReadOnlyStatement('SELECT 1', 'sqlite'), true)
  assert.equal(isReadOnlyStatement('DELETE FROM users', 'sqlite'), false)
})

test('boundedSql handles comments, string literals and quoteTable produces safe dialect SQL', () => {
  assert.equal(boundedSql('SELECT * FROM users;', 201), 'SELECT * FROM users LIMIT 201')
  assert.equal(boundedSql('SELECT * FROM users LIMIT 5', 201), 'SELECT * FROM users LIMIT 5')
  assert.equal(boundedSql('SELECT 1 UNION SELECT 2', 201), 'SELECT 1 UNION SELECT 2')
  assert.equal(boundedSql('DELETE FROM users', 201), 'DELETE FROM users')
  // String literal containing 'limit' or comment containing 'limit' must NOT prevent LIMIT wrapping.
  assert.equal(boundedSql("SELECT 'limit' AS word FROM users", 50, 'postgres'), "SELECT 'limit' AS word FROM users LIMIT 50")
  assert.equal(boundedSql('SELECT * FROM users /* limit */', 50, 'postgres'), 'SELECT * FROM users /* limit */ LIMIT 50')
  // Trailing line comment gets a newline before LIMIT so LIMIT isn't commented out.
  assert.equal(boundedSql('SELECT * FROM users -- trailing', 50, 'postgres'), 'SELECT * FROM users -- trailing\nLIMIT 50')
  assert.equal(boundedSql('SELECT * FROM users # trailing', 50, 'mysql'), 'SELECT * FROM users # trailing\nLIMIT 50')

  assert.equal(quoteTable('my"schema', 'us`ers', 'mysql'), '`my"schema`.`us``ers`')
  assert.equal(quoteTable('my"schema', 'users', 'postgres'), '"my""schema"."users"')
})

test('sanitizeErrorMessage and sanitizeSqlForHistory redact passwords and tokens', () => {
  const err = sanitizeErrorMessage(
    new Error('connect mysql://root:s3cr3tPass@db.internal:3306/app failed password=mysecret Bearer eyJhbGciOiJIUzI1NiJ9'),
    ['customSecret99']
  )
  assert.equal(err.includes('s3cr3tPass'), false)
  assert.equal(err.includes('mysecret'), false)
  assert.equal(err.includes('eyJhbGciOiJIUzI1NiJ9'), false)
  assert.match(err, /mysql:\/\/root:\*\*\*@db\.internal/)

  const err2 = sanitizeErrorMessage('Error with customSecret99 inside', ['customSecret99'])
  assert.equal(err2.includes('customSecret99'), false)

  const histSql = sanitizeSqlForHistory("ALTER USER 'app'@'%' IDENTIFIED BY 'topSecret123'")
  assert.equal(histSql.includes('topSecret123'), false)
  assert.match(histSql, /IDENTIFIED BY '\*\*\*'/)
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
