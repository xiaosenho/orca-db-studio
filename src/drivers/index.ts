// Driver registry. To add an engine: implement DatabaseDriver, register it here,
// and extend the `Engine` union in src/protocol.ts (plus engine options in the panel).
import type { Engine } from '../protocol'
import { QueryError } from '../query'
import { MysqlDriver } from './mysql'
import { PostgresDriver } from './postgres'
import { SqliteDriver } from './sqlite'
import type { DatabaseDriver, DriverConfig, DriverConstructor, QueryDriverOptions } from './types'
import type { RawQueryResult } from '../query'

const registry = new Map<Engine, DriverConstructor>([
  ['sqlite', () => new SqliteDriver()],
  ['postgres', () => new PostgresDriver()],
  ['mysql', () => new MysqlDriver()]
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

export type { DatabaseDriver, DriverConfig, DriverConstructor, QueryDriverOptions, RawQueryResult }
