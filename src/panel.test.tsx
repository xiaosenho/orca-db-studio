import { assert, mockHost, mount, mountWorker, test, type TestWorker } from 'orca/testing'
import * as panel from './panel'
import { loadBundle } from './bundle'
import { STORAGE_ACTIVE, STORAGE_CONNECTIONS, secretKey } from './connections'
import { createTempSqlite, fixtureConnection } from './test-helpers'
import type { ConnectionMeta } from './protocol'

/** Mounts the real worker on the same host the panel uses (exact plugin.request path). */
async function connectedHost(storage: Record<string, unknown> = {}): Promise<{ host: ReturnType<typeof mockHost>; worker: TestWorker }> {
  const host = mockHost({ storage: storage as never })
  const worker = await mountWorker(await loadBundle(), { host })
  return { host, worker }
}

test('panel and worker protocol: browse schema, execute SQL and show inline errors', async () => {
  const fixture = createTempSqlite()
  const meta: ConnectionMeta = { ...fixtureConnection(fixture.path, true), id: 'sqlite-1' }
  const { host, worker } = await connectedHost({
    [STORAGE_CONNECTIONS]: [meta],
    [STORAGE_ACTIVE]: meta.id
  })
  const view = await mount(panel, { host })
  try {
    assert.ok(view.find({ text: 'DB Studio' }))
    assert.ok(view.find({ text: 'users' }), 'schema tree shows the users table')
    const firstPage = view.find({ type: 'Table', label: 'Rows of users' })
    assert.ok(firstPage, 'first page of rows loaded')
    assert.equal(JSON.stringify(firstPage?.props.rows).includes('Ada'), true)

    await view.select({ label: 'DB Studio sections' }, 'sql')
    await view.type({ label: 'SQL' }, 'SELECT id, name FROM users ORDER BY id', { replace: true })
    await view.press({ text: 'Execute' })
    const results = view.find({ type: 'Table', label: 'Query results' })
    assert.ok(results)
    assert.equal(JSON.stringify(results?.props.rows).includes('Grace'), true)

    await view.type({ label: 'SQL' }, 'DELETE FROM users', { replace: true })
    await view.press({ text: 'Execute' })
    assert.match(view.summary().join('\n'), /Query failed/)
    assert.ok(view.find({ text: /Read-only connections reject DELETE/ }))

    await view.select({ label: 'DB Studio sections' }, 'history')
    assert.ok(view.find({ text: /SELECT id, name FROM users/ }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
    await worker.deactivate()
    fixture.cleanup()
  }
})

test('panel connection form tests and saves a connection via the worker', async () => {
  const fixture = createTempSqlite()
  const { host, worker } = await connectedHost()
  const view = await mount(panel, { host })
  try {
    await view.select({ label: 'DB Studio sections' }, 'connections')
    await view.press({ text: 'New' })
    await view.type({ label: 'Name' }, 'My SQLite')
    await view.type({ label: 'SQLite file path' }, fixture.path)
    await view.press({ text: 'Test connection' })
    assert.ok(view.find({ text: /Connected successfully/ }))

    await view.press({ text: 'Save' })
    const stored = await worker.request('db.connections.list')
    assert.equal(stored.connections.length, 1)
    assert.equal(stored.connections[0].name, 'My SQLite')
    assert.equal(stored.activeId, stored.connections[0].id)
    assert.equal(secretKey(stored.connections[0].id) in (host.data().secrets ?? {}), false)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    await view.unmount()
    await worker.deactivate()
    fixture.cleanup()
  }
})
