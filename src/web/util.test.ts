import { assert, test } from 'orca/testing'
import { parseCsv, parseFilter, parseJsonRows, shapeResult, toCsv, toJson, toSqlInserts } from './util'
import type { QueryResult } from '../protocol'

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
