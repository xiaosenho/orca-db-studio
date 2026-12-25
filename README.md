# DB Studio

A native Orca database workbench for MySQL, PostgreSQL and SQLite. It ships on two surfaces
that run the **same** HTML/JS app:

1. `db-studio` sidebar panel (`ui: "html"`, `whenHidden: "keep"`), usable down to 360 px.
2. A full-window `.dbstudio` custom editor (`contributes.customEditors` + `contributes.newFiles`),
   where tab/SQL state is persisted in the document via `orca.document.session()`.

## Install

From the Orca plugin library (or directly from GitHub):

```sh
orca plugin install xiaosenho/orca-db-studio
```

Or install a checkout folder for local development:

```sh
orca plugin install /path/to/orca-db-studio --approve <fingerprint>
```

The plugin is a `trusted-worker`: it requests `storage:own` (connection metadata/history) and
`secrets:own` (database passwords, encrypted by Orca), and contributes a sidebar panel, a custom
editor and a new-file entry. Orca asks for your approval before enabling it.

The panel/editor has no database access. Everything goes through the trusted worker
(`dist/worker.mjs`, built from `src/worker.ts`) via `orca.plugin.request` / `orca.panels.handle`,
typed once in `src/protocol.ts`. Credentials live only in `orca.secrets`; metadata and history in
`orca.storage`. The UI uses Orca `--orca-*` theme variables and follows light/dark changes live.

## UI structure

```
┌─ toolbar: connection selector · 新建连接 · 新建查询 · 刷新 · 导出 · 历史 · 数据传输 · 导入 · 驱动管理(disabled) · 更多
├─ sidebar: search · groups · pinned/color connections → schema → tables/views → columns
├─ tab bar: multiple query / table tabs, per-tab connection + state, ＋ to add, × to close
├─ main: editor (CodeMirror 6 SQL) + resizable result grid, or editable table grid
└─ status bar: connection · SQL summary · rows × columns · duration · page size · export
```

- **Connection tree**: grouping, pin toggle (★), colors, read-only/production badges, expand/collapse,
  search across tables and columns. Double-click a table opens a data tab; views open read-only.
- **SQL editor**: CodeMirror 6 (state / view / language / lang-sql / commands / autocomplete) bundled
  locally in `dist/web/app.js`. Syntax highlighting, line numbers, bracket matching, completion,
  selection execution, Cmd/Ctrl+Enter, inline errors, query history (last 50), row limit 50–1000.
- **Result grid**: column name + type headers, click-to-sort, compact filter row
  (`>10`, `<=5`, `=x`, `!=x`, `NULL`, `!NULL`, plain text = contains), keyboard cell navigation,
  NULL rendering, long-value viewer, CSV/JSON/SQL export.
- **Table data tabs**: paged, filtered and sorted in the worker; inline cell editing, 新增行 / 删除行,
  dirty rows, 提交 (parameterized SQL preview + confirmation, one DB transaction, auto rollback on
  error) and 回滚 (discard local edits and reload). Writes require a primary key; read-only and
  production connections are guarded. DDL viewer per table.
- **Dialogs**: connection add/edit/test/delete, history restore, DDL, export, CSV/JSON import with
  preview, table→table transfer, write confirmation, full-value viewer.

## Responsive layout

- Below 900 px the secondary toolbar actions (导出 / 历史 / 数据传输 / 导入 / 驱动管理) move into
  the 更多 overflow menu; at 360–476 px only the connection selector, 新建查询, 刷新 and 更多 stay
  in the toolbar, with 新建连接 available from the connection-tree footer.
- Below 700 px the connection tree becomes a collapsible overlay drawer with a backdrop instead of
  shrinking the editor. Tabs scroll horizontally, result/status bars wrap or ellipsize, dialogs fit
  the viewport, and the grid scrolls horizontally inside its own container (never the page).
- At 1024 px and above the sidebar and result pane stay drag-resizable, the grid is dense and the
  editor fills the available height. Short viewports reduce minimum pane heights.

## Worker protocol

`db.connections.list|test|save|delete|active`, `db.limit.set`, `db.schema`, `db.query`, `db.table`,
`db.ddl`, `db.edits`, `db.history`, `db.ccloud.projects|config|init|resolve`, `db.workspace.state`.
`db.ccloud.resolve` is a stable read-only lookup returning the focused workspace's project,
branch-derived environment and primary non-production database. `contributes.events` subscribes to
`workspace.changed` / `created` / `removed`; focus changes post `db.workspaceChanged` so the panel
refreshes CCloud config/projects, the active connection view and the workbench file path.

`db.table` accepts `sort` and `filters`; the worker builds `WHERE` / `ORDER BY` from an identifier
whitelist taken from the driver's column metadata. `db.edits` accepts a batch of insert/update/delete
row edits; `src/sqlgen.ts` builds parameterized statements (bound values, quoted identifiers) and a
safely escaped SQL preview. `mode: "preview"` never writes; `mode: "commit"` wraps all statements in
one transaction and rolls back on any failure. Production connections need `allowProduction: true`,
which the UI only sends after an explicit confirmation dialog.

Responses stay under Orca's 1 MiB cap (`normalizeResult` caps rows/bytes and marks `truncated`);
posts stay under 256 KiB. No password is ever written to storage, logs, posts or errors.

## Build and verify

```sh
npm install
npm run build          # dist/worker.mjs + dist/web/{app.js,app.css,workbench.html}
orca plugin types .    # refresh .orca/types/ typings
npx tsc -p .
orca plugin test . --json
orca plugin validate . --json
orca plugin check . --json
```

All committed assets are under `dist/`; `node_modules/` is never committed.

Tests in `src/*.test.ts` cover SQLite end-to-end: schema/columns, SELECT, table paging with
filter/sort, DDL, grid insert/update/delete with commit and transaction rollback, read-only and
production rejection, SQL-injection-safe identifier handling, result capping, metadata/secret
separation, and the full panel/worker protocol against the committed bundle.

## Verification

- `npx tsc -p .` — exit 0.
- `orca plugin test . --json` — 44 tests pass.
- `orca plugin validate . --json` — `valid: true`, exit 0.
- `orca plugin check . --json` — 1 editor checked, 0 issues, 0 warnings.
- Visual QA at 360, 476, 768, 1024 and 1400 px viewports; page-level `scrollWidth` equals the
  viewport width at every size.

- MySQL and PostgreSQL drivers are implemented and bundled but were not tested against live
  servers; only SQLite is covered end-to-end. PostgreSQL DDL is reconstructed from
  `information_schema` (no built-in CREATE TABLE printer).
- Transaction rollback is per commit: a failed batch rolls the whole transaction back; the 回滚
  button discards *local* pending edits (no database change was made yet).
- Table writes require a primary key; views and keyless tables are read-only by design.
- CSV/JSON import matches columns by name and inserts rows; SQL-file import is not implemented.
  Data transfer copies the currently loaded rows of the source table by matching column names.
- `node:sqlite` needs Node 22.5+ with SQLite support (`iterate()` / `columns()` from 22.13+/22.16+).
- One SQL statement per execution; complex CTE/UNION SELECTs may still buffer more rows before the
  client-side truncation.

## License

MIT — see [LICENSE](LICENSE).
