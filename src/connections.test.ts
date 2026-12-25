import { assert, test } from 'orca/testing'
import { ConnectionStore } from './connections-store'
import { STORAGE_ACTIVE, STORAGE_CONNECTIONS, STORAGE_HISTORY, secretKey, validateConnectionInput } from './connections'

test('validateConnectionInput strips passwords and fills default ports', () => {
  const result = validateConnectionInput({
    engine: 'postgres',
    name: '  Prod  ',
    host: 'db.example.com',
    username: 'app',
    database: 'app_db',
    password: 'super-secret',
    readOnly: true,
    extra: 'ignored'
  })
  assert.equal(result.ok, true)
  if (!result.ok) return
  assert.equal(result.connection.name, 'Prod')
  assert.equal(result.connection.port, 5432)
  assert.equal(result.connection.readOnly, true)
  assert.equal('password' in result.connection, false)
  assert.equal('extra' in result.connection, false)

  const mysql = validateConnectionInput({ engine: 'mysql', name: 'Local', host: '127.0.0.1', username: 'root' })
  assert.equal(mysql.ok, true)
  if (mysql.ok) assert.equal(mysql.connection.port, 3306)
})

test('validateConnectionInput rejects invalid engines and missing fields', () => {
  assert.equal(validateConnectionInput({ engine: 'redis', name: 'x' }).ok, false)
  assert.equal(validateConnectionInput({ engine: 'sqlite', name: 'x', sqlitePath: '' }).ok, false)
  assert.equal(validateConnectionInput({ engine: 'postgres', name: 'x', username: 'u' }).ok, false)
  assert.equal(validateConnectionInput({ engine: 'mysql', name: 'x', host: 'h', username: 'u', port: 99999 }).ok, false)
})

test('ConnectionStore keeps passwords only in secrets, cleans CCloud passwords and sanitizes history', async () => {
  const storage: Record<string, unknown> = {}
  const secrets: Record<string, string> = {}
  const services = {
    storage: {
      async get(key: string) { return storage[key] ?? null },
      async set(key: string, value: unknown) { storage[key] = value },
      async delete(key: string) { delete storage[key] }
    },
    secrets: {
      async get(key: string) { return secrets[key] ?? null },
      async set(key: string, value: string) { secrets[key] = value },
      async delete(key: string) { delete secrets[key] }
    }
  }
  const store = new ConnectionStore(services)
  let idCounter = 0
  const makeId = () => `conn-${++idCounter}`

  const meta = await store.save({
    connection: { engine: 'postgres', name: 'PG', host: 'localhost', username: 'app', readOnly: false },
    password: 's3cr3t'
  }, makeId)

  assert.equal(meta.id, 'conn-1')
  assert.equal(await store.activeId(), 'conn-1')
  assert.equal(await store.passwordFor(meta.id), 's3cr3t')
  assert.equal(secrets[secretKey(meta.id)], 's3cr3t')
  const serialized = JSON.stringify(storage)
  assert.equal(serialized.includes('s3cr3t'), false)
  assert.equal(serialized.includes('password'), false)
  assert.deepEqual(await store.list(), [meta])
  assert.equal(await store.rowLimit(), 200)

  // Editing without a password keeps the existing secret; clearPassword removes it.
  await store.save({ id: meta.id, connection: { ...meta, name: 'PG renamed' } }, makeId)
  assert.equal(await store.passwordFor(meta.id), 's3cr3t')
  await store.save({ id: meta.id, connection: { ...meta, name: 'PG' }, clearPassword: true }, makeId)
  assert.equal(await store.passwordFor(meta.id), undefined)
  assert.equal(secretKey(meta.id) in secrets, false)

  // CCloud connections ignore any supplied password and actively clean any stale secret.
  secrets[secretKey('conn-2')] = 'stale-secret'
  const ccloudMeta = await store.save({
    connection: {
      engine: 'ccloud',
      name: 'CCloud DB',
      readOnly: true,
      ccloud: { repoPath: '/repos/demo', clusterId: 50, resourceId: 100, resourceType: 'MySQL', env: 'dev' }
    },
    password: 'must-not-be-saved'
  }, makeId)
  assert.equal(ccloudMeta.id, 'conn-2')
  assert.equal(await store.passwordFor(ccloudMeta.id), undefined)
  assert.equal(secretKey(ccloudMeta.id) in secrets, false)

  // Workspace active connection binding & cleanup on delete.
  await store.setWorkspaceActiveId('ws-1', ccloudMeta.id)
  assert.equal(await store.workspaceActiveId('ws-1'), ccloudMeta.id)

  // History redacts inline passwords.
  await store.addHistory({
    id: 'h-pass',
    connectionId: meta.id,
    connectionName: 'PG',
    sql: "ALTER USER app WITH PASSWORD 'supersecret'",
    at: Date.now(),
    ok: true,
    durationMs: 2
  })
  const hist = await store.history()
  assert.equal(hist[0].sql.includes('supersecret'), false)

  const deleted = await store.delete(ccloudMeta.id)
  assert.equal(deleted.connections.length, 1)
  assert.equal(await store.workspaceActiveId('ws-1'), null)

  // Storage containing a stray password field is ignored on read.
  storage[STORAGE_CONNECTIONS] = [meta, { ...meta, password: 'leaked' }]
  storage[STORAGE_ACTIVE] = 'conn-1'
  storage[STORAGE_HISTORY] = [{ id: 'h1', sql: 'SELECT 1', at: 1, ok: true, durationMs: 1 }]
  assert.equal((await store.list()).length, 1)
  assert.equal((await store.history()).length, 1)
})
