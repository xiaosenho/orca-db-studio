import type { ConnectionMeta, TableInfo } from '../protocol'
import type { RawQueryResult } from '../query'

export type DriverConfig = ConnectionMeta & { password?: string }
export type QueryDriverOptions = { rowLimit: number; signal?: AbortSignal }

/**
 * Driver contract. Add a new engine by implementing this interface and registering it in
 * `src/drivers/index.ts` — no worker or panel changes required beyond the engine enum.
 */
export interface DatabaseDriver {
  readonly engine: DriverConfig['engine']
  connect(config: DriverConfig): Promise<void>
  listSchemas(): Promise<string[]>
  listTables(schema: string): Promise<TableInfo[]>
  /** Runs one SQL statement; `rowLimit` caps rows fetched (set truncated when more exist). */
  query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult>
  /** Lightweight query used by "Test connection". */
  ping(): Promise<void>
  /** Dialect-specific paged SELECT for table browsing. */
  tableSelectSql(schema: string, table: string, limit: number, offset: number): string
  close(): Promise<void>
}

export type DriverConstructor = () => DatabaseDriver
