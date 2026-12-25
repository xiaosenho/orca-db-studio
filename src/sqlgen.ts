// Pure SQL builders shared by the worker (execution) and the web workbench (preview).
// No host APIs, no database calls. Identifiers are always quoted and checked against
// a whitelist from the driver's column metadata; values are bound as parameters.
import type { Cell, ColumnInfo, Engine, FilterSpec, RowEdit, SortSpec } from './protocol'
import { QueryError, quoteIdent, quoteTable } from './query'

export type SqlStatement = { text: string; params: unknown[]; preview: string }

const NUMERIC = /^-?\d+(?:\.\d+)?$/

/** Escapes a string literal for display/preview. Execution always uses bound parameters. */
export function sqlString(value: string, engine: Engine): string {
  const escaped = value.replace(/'/g, "''")
  return engine === 'mysql' ? "'" + escaped.replace(/\\/g, '\\\\') + "'" : "'" + escaped + "'"
}

export function sqlValue(value: Cell, engine: Engine): string {
  if (value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  return sqlString(value, engine)
}

function placeholder(engine: Engine, index: number): string {
  return engine === 'postgres' ? `$${index + 1}` : '?'
}

function whitelist(columns: ColumnInfo[]): Set<string> {
  return new Set(columns.map((column) => column.name))
}

function checkColumn(name: string, allowed: Set<string>): void {
  if (!allowed.has(name)) throw new QueryError(`Unknown or unsafe column: ${name}`)
}

function pkColumns(columns: ColumnInfo[]): ColumnInfo[] {
  return columns.filter((column) => column.key === 'PK')
}

/** Builds a WHERE clause from a primary-key row. Returns SQL and bound values. */
export function buildKeyWhere(
  engine: Engine,
  key: Record<string, Cell>,
  columns: ColumnInfo[]
): { text: string; params: unknown[]; preview: string } {
  const allowed = whitelist(columns)
  const parts: string[] = []
  const params: unknown[] = []
  const previews: string[] = []
  for (const name of Object.keys(key).sort()) {
    checkColumn(name, allowed)
    const value = key[name]
    const quoted = quoteIdent(name, engine)
    if (value === null) {
      parts.push(`${quoted} IS NULL`)
      previews.push(`${quoted} IS NULL`)
    } else {
      parts.push(`${quoted} = ${placeholder(engine, params.length)}`)
      params.push(value)
      previews.push(`${quoted} = ${sqlValue(value, engine)}`)
    }
  }
  if (parts.length === 0) throw new QueryError('A primary key is required to edit this row.')
  return { text: parts.join(' AND '), params, preview: previews.join(' AND ') }
}

/** Builds one parameterized statement for a grid edit. */
export function buildEditStatement(
  engine: Engine,
  schema: string,
  table: string,
  edit: RowEdit,
  columns: ColumnInfo[]
): SqlStatement {
  const target = quoteTable(schema, table, engine)
  const allowed = whitelist(columns)
  const keys = pkColumns(columns)

  if (edit.kind === 'insert') {
    const names = Object.keys(edit.values).sort()
    for (const name of names) checkColumn(name, allowed)
    if (names.length === 0) throw new QueryError('Nothing to insert.')
    const holes = names.map((_, i) => placeholder(engine, i))
    return {
      text: `INSERT INTO ${target} (${names.map((n) => quoteIdent(n, engine)).join(', ')}) VALUES (${holes.join(', ')})`,
      params: names.map((name) => edit.values[name]),
      preview: `INSERT INTO ${target} (${names.map((n) => quoteIdent(n, engine)).join(', ')}) VALUES (${names.map((n) => sqlValue(edit.values[n], engine)).join(', ')})`
    }
  }

  if (keys.length === 0) {
    throw new QueryError('This table has no primary key; edits are disabled to protect against ambiguous writes.')
  }

  const where = buildKeyWhere(engine, edit.key, columns)
  // Key values must be bound after the SET values (Postgres placeholders are positional).
  const keyNames = Object.keys(edit.key).sort()

  if (edit.kind === 'update') {
    const names = Object.keys(edit.values).sort().filter((name) => !keyNames.includes(name))
    for (const name of names) checkColumn(name, allowed)
    if (names.length === 0) throw new QueryError('No changed columns to update.')
    const sets = names.map((name, i) => `${quoteIdent(name, engine)} = ${placeholder(engine, i)}`)
    const setPreview = names.map((name) => `${quoteIdent(name, engine)} = ${sqlValue(edit.values[name], engine)}`)
    const offset = names.length
    const whereText = keyNames.map((name, i) => {
      const value = edit.key[name]
      return value === null
        ? `${quoteIdent(name, engine)} IS NULL`
        : `${quoteIdent(name, engine)} = ${placeholder(engine, offset + paramsBefore(keyNames, i, edit.key))}`
    }).join(' AND ')
    const params: unknown[] = names.map((name) => edit.values[name])
    params.push(...where.params)
    const preview = `UPDATE ${target} SET ${setPreview.join(', ')} WHERE ${where.preview}`
    return { text: `UPDATE ${target} SET ${sets.join(', ')} WHERE ${whereText}`, params, preview }
  }

  // delete
  const whereText = keyNames.map((name, i) => {
    const value = edit.key[name]
    return value === null
      ? `${quoteIdent(name, engine)} IS NULL`
      : `${quoteIdent(name, engine)} = ${placeholder(engine, paramsBefore(keyNames, i, edit.key))}`
  }).join(' AND ')
  return {
    text: `DELETE FROM ${target} WHERE ${whereText}`,
    params: where.params,
    preview: `DELETE FROM ${target} WHERE ${where.preview}`
  }
}

function paramsBefore(names: string[], index: number, key: Record<string, Cell>): number {
  let count = 0
  for (let i = 0; i < index; i++) if (key[names[i]] !== null) count++
  return count
}

function filterValue(value: string, engine: Engine): string {
  return NUMERIC.test(value) ? value : sqlString(value, engine)
}

/** Builds WHERE / ORDER BY for table browsing. Filters are escaped literals; identifiers whitelisted. */
export function buildTableSelectSql(
  engine: Engine,
  schema: string,
  table: string,
  options: {
    limit: number
    offset: number
    sort?: SortSpec[]
    filters?: FilterSpec[]
    columns?: string[]
  }
): string {
  const allowed = new Set<string>(options.columns ?? [])
  const conditions: string[] = []
  for (const filter of options.filters ?? []) {
    if (options.columns && options.columns.length > 0) checkColumn(filter.column, allowed)
    const column = quoteIdent(filter.column, engine)
    const value = filter.value ?? ''
    switch (filter.op) {
      case 'isNull': conditions.push(`${column} IS NULL`); break
      case 'notNull': conditions.push(`${column} IS NOT NULL`); break
      case 'eq': conditions.push(`${column} = ${filterValue(value, engine)}`); break
      case 'neq': conditions.push(`${column} <> ${filterValue(value, engine)}`); break
      case 'gt': conditions.push(`${column} > ${filterValue(value, engine)}`); break
      case 'gte': conditions.push(`${column} >= ${filterValue(value, engine)}`); break
      case 'lt': conditions.push(`${column} < ${filterValue(value, engine)}`); break
      case 'lte': conditions.push(`${column} <= ${filterValue(value, engine)}`); break
      case 'contains': conditions.push(`${column} LIKE ${sqlString(`%${value}%`, engine)}`); break
      case 'startsWith': conditions.push(`${column} LIKE ${sqlString(`${value}%`, engine)}`); break
    }
  }
  const order: string[] = []
  for (const sort of options.sort ?? []) {
    if (options.columns && options.columns.length > 0) checkColumn(sort.column, allowed)
    order.push(`${quoteIdent(sort.column, engine)} ${sort.dir === 'desc' ? 'DESC' : 'ASC'}`)
  }
  const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''
  const orderBy = order.length ? ` ORDER BY ${order.join(', ')}` : ''
  const target = schema ? quoteTable(schema, table, engine) : quoteIdent(table, engine)
  return `SELECT * FROM ${target}${where}${orderBy} LIMIT ${Math.max(1, Math.floor(options.limit))} OFFSET ${Math.max(0, Math.floor(options.offset))}`
}
