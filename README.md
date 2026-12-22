# DB Studio

A native Orca sidebar plugin for MySQL, PostgreSQL and SQLite. The components panel
(`src/panel.tsx`) has no database or network access: it talks to a Node worker
(`dist/worker.mjs`, built from `src/worker.ts`) with `plugin.request` /
`orca.panels.handle`, typed once in `src/protocol.ts`.

## Features

- Connection manager: add / edit / delete / switch connections, group and color tags,
  read-only flag, test-before-save, encrypted passwords via `orca.secrets`
  (metadata in `orca.storage` never contains passwords).
- Schema browser: schemas/databases, tables and views, column name, type, PK/UNI and
  nullability; refresh and select a table.
- SQL editor: Execute, configurable row limit (default 200, max 1000), result grid,
  rows affected + duration for writes, inline query errors, and last 50 queries in history.
- Table data: first page of rows with limit, pagination and refresh.
- Read-only enforcement: SQL guard in `src/query.ts` plus driver-level enforcement
  (`node:sqlite` readOnly file, `BEGIN TRANSACTION READ ONLY` for Postgres,
  `SET SESSION TRANSACTION READ ONLY` for MySQL).
- Compact JSON responses (arrays + column metadata, per-cell truncation, ~650 KiB row
  budget) stay well below Orca's 1 MiB handler response cap.

## Build and verify

The worker's npm dependencies (`pg`, `mysql2`) are bundled into the committed
`dist/worker.mjs` with esbuild; `orca-plugin.json` points `main` at it. No
`node_modules/` is committed.

```sh
npm install
npm run build          # rebuild dist/worker.mjs after editing src/worker.ts or src/drivers/*
orca plugin types .    # refresh .orca/types/ typings
npx tsc -p .
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json
```

`src/panel.check.ts` supplies `orca plugin check` scenarios (`empty`, `connected`,
`sql_result`, `query_error`). Tests in `src/*.test.ts(x)` exercise SQLite queries and
schema inspection, read-only rejection, metadata/secret separation, and the full
panel <-> worker protocol against the committed bundle.

## Expanding to more engines

All engines implement `DatabaseDriver` in `src/drivers/types.ts`
(`connect`, `ping`, `listSchemas`, `listTables`, `query`, `tableSelectSql`, `close`):

1. Add the engine name to `Engine` in `src/protocol.ts` and add its option fields to
   `ConnectionInput`, `validateConnectionInput` (`src/connections.ts`) and the
   connection form in `src/panel.tsx`.
2. Implement the driver in `src/drivers/<engine>.ts` and register it in
   `src/drivers/index.ts` via `registerDriver` (or the `registry` map).
3. Add the npm package to `dependencies` in `package.json`, rebuild `dist/worker.mjs`,
   and add tests.

For non-SQL engines (Redis, ClickHouse, SQL Server, MongoDB): SQL Server and
ClickHouse fit the same row/column `query` model (e.g. `mssql` / `@clickhouse/client`);
Redis or MongoDB would benefit from adding a `kind: 'keyvalue' | 'document'` branch to
`ConnectionMeta` and extra protocol requests alongside `db.query`, without changing
the existing SQL drivers or connection storage.

## Limitations

- MySQL and PostgreSQL drivers are implemented and bundled but have not been tested
  against live servers; only SQLite is covered by end-to-end tests.
- `node:sqlite` requires Node 22.5+ with SQLite support (and `iterate()` / `columns()`
  from 22.13+ / 22.16+). Orca's worker must run on a compatible Node runtime.
- Only one SQL statement per execution is allowed (stacked statements are rejected).
- Large `SELECT` results are capped and marked `truncated`; for Postgres/MySQL a
  `LIMIT` is appended only to simple `SELECT` statements, so complex `UNION`/CTE
  queries may still buffer more rows before being truncated.

Orca names the publisher after where the plugin is installed from: the GitHub or
GitLab owner of its repository, or `local` for a folder. See
https://github.com/stablyai/orca/blob/main/docs/reference/plugin-authoring.md.
