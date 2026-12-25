import type { ColumnInfo, FilterSpec, SchemaObjects, SortSpec, TableDetails, TableInfo } from '../protocol'
import type { RawQueryResult } from '../query'

export type DriverConfig = import('../protocol').ConnectionMeta & { password?: string }
export type QueryDriverOptions = { rowLimit: number; signal?: AbortSignal }
export type TableQueryOptions = {
  sort?: SortSpec[]
  filters?: FilterSpec[]
  columns?: string[]
}
export type DdlDriverOptions = {
  /** Optional pre-cached column metadata to avoid redundant DESCRIBE during CCloud DDL fallback. */
  columns?: ColumnInfo[]
  /** Optional pre-cached table details (indexes) to avoid redundant SHOW INDEX during CCloud DDL fallback. */
  details?: TableDetails
  /** Optional callback invoked when fallback discovers fresh columns or details so worker caches can store them. */
  onDiscovered?: (discovered: { columns?: ColumnInfo[]; details?: TableDetails }) => void
}

/**
 * Driver contract. Add a new engine by implementing this interface and registering it in
 * `src/drivers/index.ts` — no worker or panel changes required beyond the engine enum.
 */
export interface DatabaseDriver {
  readonly engine: DriverConfig['engine']
  connect(config: DriverConfig): Promise<void>
  listSchemas(): Promise<string[]>
  listTables(schema: string): Promise<TableInfo[]>
  /** Optional lazy column discovery for drivers whose listTables omits columns. */
  describeTable?(schema: string, table: string): Promise<ColumnInfo[]>
  /** Optional indicator that the most recent describeTable result included full column metadata (e.g. Comment). */
  hasFullColumnMetadata?(schema: string, table: string): boolean
  /** Optional real database name resolved dynamically by single-DB drivers (e.g. CCloud MySQL). */
  resolvedDatabase?(): string | undefined
  /** Switches the session's default schema/database for unqualified queries. */
  useSchema(schema: string): Promise<void>
  /** Runs one SQL statement; `rowLimit` caps rows fetched (set truncated when more exist). */
  query(sql: string, options: QueryDriverOptions): Promise<RawQueryResult>
  /** Lightweight query used by "Test connection". */
  ping(): Promise<void>
  /** Dialect-specific paged SELECT for table browsing, with optional filter/sort. */
  tableSelectSql(
    schema: string,
    table: string,
    limit: number,
    offset: number,
    options?: TableQueryOptions
  ): string
  /** Runs a bound statement and returns the affected-row count (for grid edits). */
  execute(sql: string, params?: unknown[]): Promise<number>
  /** Transaction control used by atomic grid commits. */
  beginTransaction(): Promise<void>
  commit(): Promise<void>
  rollback(): Promise<void>
  /** Returns the CREATE statement for a table or view. */
  ddl(schema: string, table: string, options?: DdlDriverOptions): Promise<string>
  /** Indexes, foreign keys, triggers and partitions for the schema tree. */
  tableDetails(schema: string, table: string): Promise<TableDetails>
  /** Database-level stored procedures, functions, triggers and events. */
  schemaObjects(schema: string): Promise<SchemaObjects>
  /** Dialect-specific identifier quoting, used by the SQL preview. */
  quoteIdent(name: string): string
  close(): Promise<void>
}

export type DriverConstructor = () => DatabaseDriver
