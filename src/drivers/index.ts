// Driver registry. To add an engine: implement DatabaseDriver, register it here,
// and extend the `Engine` union in src/protocol.ts (plus engine options in the panel).
import type { Engine } from '../protocol'
import { QueryError } from '../query'
import { CCloudDriver } from './ccloud'
import { MysqlDriver } from './mysql'
import { PostgresDriver } from './postgres'
import { SqliteDriver } from './sqlite'
import type { DatabaseDriver, DriverConfig, DriverConstructor, QueryDriverOptions } from './types'
import type { RawQueryResult } from '../query'

const registry = new Map<Engine, DriverConstructor>([
  ['sqlite', () => new SqliteDriver()],
  ['postgres', () => new PostgresDriver()],
  ['mysql', () => new MysqlDriver()],
  ['ccloud', () => new CCloudDriver()]
])

export function registerDriver(engine: Engine, create: DriverConstructor): void {
  registry.set(engine, create)
}

export function supportedEngines(): Engine[] {
  return [...registry.keys()]
}

export function createDriver(engine: Engine): DatabaseDriver {
  const create = registry.get(engine)
  if (!create) throw new QueryError(`Unsupported database engine: ${String(engine)}`)
  return create()
}

/** Opens a driver, runs `fn`, and always closes it so no connection is leaked. */
export async function withDriver<T>(
  config: DriverConfig,
  fn: (driver: DatabaseDriver) => Promise<T>
): Promise<T> {
  const driver = createDriver(config.engine)
  await driver.connect(config)
  try {
    return await fn(driver)
  } finally {
    await driver.close()
  }
}

type PoolEntry = {
  key: string
  driver: DatabaseDriver
  chain: Promise<void>
  timer: NodeJS.Timeout | null
}

function configKey(config: DriverConfig): string {
  return JSON.stringify([
    config.engine, config.host ?? '', config.port ?? '', config.database ?? '',
    config.username ?? '', config.password ?? '', config.sqlitePath ?? '', Boolean(config.readOnly),
    config.ccloud ?? null
  ])
}

/**
 * Keeps one live connection per saved connection id and serializes work on it.
 * Without this every table page / query paid a fresh TCP + auth round trip.
 */
export class DriverPool {
  private entries = new Map<string, PoolEntry>()

  async run<T>(config: DriverConfig, fn: (driver: DatabaseDriver) => Promise<T>): Promise<T> {
    const id = config.id ?? 'default'
    const key = configKey(config)
    let entry = this.entries.get(id)
    if (entry && entry.key !== key) {
      await this.closeEntry(entry)
      this.entries.delete(id)
      entry = undefined
    }
    if (!entry) {
      const driver = createDriver(config.engine)
      await driver.connect(config)
      entry = { key, driver, chain: Promise.resolve(), timer: null }
      this.entries.set(id, entry)
    }
    const current = entry
    const previous = current.chain
    let release!: () => void
    current.chain = new Promise<void>((resolve) => { release = resolve })
    await previous
    try {
      return await fn(current.driver)
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
      if (/(connection lost|connection is closed|econnreset|epipe|not open|terminated|socket)/.test(message)) {
        if (this.entries.get(id) === current) {
          this.entries.delete(id)
          try { await current.driver.close() } catch { /* already closed */ }
        }
      }
      throw error
    } finally {
      release()
      if (this.entries.get(id) === current) {
        if (current.timer) clearTimeout(current.timer)
        current.timer = setTimeout(() => {
          if (this.entries.get(id) === current) {
            this.entries.delete(id)
            void current.driver.close().catch(() => {})
          }
        }, 180_000)
        if (typeof current.timer.unref === 'function') current.timer.unref()
      }
    }
  }

  async evict(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    await this.closeEntry(entry)
  }

  async closeAll(): Promise<void> {
    const entries = [...this.entries.values()]
    this.entries.clear()
    await Promise.all(entries.map((entry) => this.closeEntry(entry)))
  }

  private async closeEntry(entry: PoolEntry): Promise<void> {
    if (entry.timer) clearTimeout(entry.timer)
    try { await entry.driver.close() } catch { /* already closed */ }
  }
}

export type { DatabaseDriver, DriverConfig, DriverConstructor, QueryDriverOptions, RawQueryResult }
