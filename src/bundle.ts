// Loads the committed esbuild bundle so tests exercise the exact worker Orca runs
// (including bundled pg/mysql2/sqlite drivers) without bare imports in plugin sources.
import type * as WorkerSource from './worker'

const bundlePath = '../dist/worker.mjs'

export function loadBundle(): Promise<typeof WorkerSource> {
  return import(bundlePath) as Promise<typeof WorkerSource>
}
