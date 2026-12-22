import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadBundle } from './bundle'

test('db.openWorkbench creates the .dbstudio file, opens it with a relative path and queues the intent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-studio-open-'))
  const calls: unknown[] = []
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'Project', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'Project', path: dir, branch: null, hostId: null }],
        truncated: false
      },
      'editor.open': (params: unknown) => {
        calls.push(params)
        return { opened: true }
      }
    }
  })
  const main = await loadBundle()
  const worker = await mountWorker(main, { host })
  try {
    const answer = await worker.request('db.openWorkbench', { intent: { kind: 'table', schema: 'main', table: 'users' } })
    assert.equal(answer.ok, true)
    if (answer.ok) {
      assert.equal(answer.path, join(dir, '.orca', 'db-studio', 'workbench.dbstudio'))
      assert.ok(existsSync(answer.path))
    }
    assert.deepEqual(calls, [{ workspaceId: 'w1', path: join('.orca', 'db-studio', 'workbench.dbstudio') }])
    const pending = await worker.request('db.takeOpenIntent')
    assert.ok(pending)
    if (pending) {
      assert.equal(pending.kind, 'table')
      assert.equal(pending.table, 'users')
      assert.equal(await worker.request('db.takeOpenIntent'), null)
    }
  } finally {
    await worker.deactivate()
    rmSync(dir, { recursive: true, force: true })
  }
})
