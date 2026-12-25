// Driver registry and connection pool with per-connection mutex to prevent concurrent connect leaks.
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
 * Keeps one live connection per saved connection id and serializes connect + work per id.
 * Serializing before `connect()` prevents concurrent cold calls from leaking duplicate sockets.
 */
export class DriverPool {
  private entries = new Map<string, PoolEntry>()
  private queues = new Map<string, Promise<void>>()

  async run<T>(config: DriverConfig, fn: (driver: DatabaseDriver) => Promise<T>): Promise<T> {
    const id = config.id ?? 'default'
    const key = configKey(config)
    // CCloudDriver is stateless (each query runs through ccloud-cli's priority concurrency scheduler),
    // so do not serialize concurrent CCloud queries behind a single-connection socket mutex.
    if (config.engine === 'ccloud') {
      let entry = this.entries.get(id)
      if (!entry || entry.key !== key) {
        const driver = createDriver('ccloud')
        await driver.connect(config)
        entry = { key, driver, timer: null }
        this.entries.set(id, entry)
      }
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      const current = entry
      try {
        return await fn(current.driver)
      } finally {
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

    const previous = this.queues.get(id) ?? Promise.resolve()
    let release!: () => void
    const nextGate = new Promise<void>((resolve) => { release = resolve })
    this.queues.set(id, nextGate)
    await previous

    try {
      let entry = this.entries.get(id)
      if (entry && entry.key !== key) {
        this.entries.delete(id)
        await this.closeEntry(entry)
        entry = undefined
      }
      if (!entry) {
        const driver = createDriver(config.engine)
        await driver.connect(config)
        entry = { key, driver, timer: null }
        this.entries.set(id, entry)
      }
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      const current = entry
      try {
        return await fn(current.driver)
      } catch (error) {
        const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
        if (/(connection lost|connection is closed|econnreset|epipe|not open|terminated|socket|已取消|aborted)/.test(message)) {
          if (this.entries.get(id) === current) {
            this.entries.delete(id)
            try { await current.driver.close() } catch { /* already closed */ }
          }
        }
        throw error
      } finally {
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
    } finally {
      release()
      if (this.queues.get(id) === nextGate) this.queues.delete(id)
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
