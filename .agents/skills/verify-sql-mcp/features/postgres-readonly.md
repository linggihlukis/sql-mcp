# PostgreSQL read-only verification

A user points the MCP server at a PostgreSQL connection and can inspect databases, schemas,
tables, columns, constraints, and query plans without any path that writes. PostgreSQL is
read-only in this release: the configuration rejects `read_only: false`, the guard refuses
writes and row-locking reads, and the verification login itself has no write or create privilege.

## Sub-features

- `pg-config` loads `db_type: "postgres"` with default port `5432`, a non-empty password, and
  `read_only: true`; `read_only: false` fails at startup with `CONFIG_INVALID`.
- `pg-read` returns a bounded `execute_sql` result whose column names, types, and row arrays match
  a direct `pg` query and a second MCP session.
- `pg-explain` returns a summary or raw `EXPLAIN (FORMAT JSON)` plan without `ANALYZE`, and omits
  `planning_time_ms` when the engine does not report it.
- `pg-metadata` covers `list_connections`, `list_databases`, `list_tables`, `describe_table`,
  `search_columns`, `get_schema_summary`, and `get_erd` with database and schema kept separate.
- `pg-open-table` returns a bounded `SELECT * FROM schema.table LIMIT 100` preview and refuses a
  missing table or an unsafe identifier.
- `pg-workspace` covers saved queries, folders, and a query tab whose `execute: true` path stays
  guarded.
- `pg-write-refusal` refuses writes, DDL, `SELECT INTO`, row locks, `EXPLAIN ANALYZE`, CTE writes,
  multi-statements, and comment-joined forms with `READ_ONLY_VIOLATION`.

## How to get to it (user POV)

- Add a connection entry with `"db_type": "postgres"` to `config.json`, name its credentials through
  `username_env` / `password_env`, and keep `read_only: true`.
- Set the credential variables in the environment or in `.env` beside `config.json`.
- Call any MCP tool with `connection` set to that entry. PostgreSQL tools accept `database`
  (defaults to the configured database) and `schema` (defaults to `public`) separately.

## Driving it with the MCP client

Preconditions:

- `node .agents/skills/verify-sql-mcp/scripts/postgres-doctor.mjs` exited `0` with
  `readOnly: true` and printed a run directory.
- The selected connection resolves to `db_type: "postgres"`, `read_only: true`, a non-empty
  password, and a reachable database.
- The login is not a superuser, cannot create databases or schemas, and has no `INSERT`, `UPDATE`,
  `DELETE`, or `TRUNCATE` privilege on user tables. The doctor proves this and records the target
  schema, table, columns, read SQL, object count, and bounded fingerprint in
  `postgres-doctor.json`.
- The read target is parameterized: connection `postgres` (or `SQL_MCP_VERIFY_POSTGRES_CONNECTION`),
  schema `public` (or `SQL_MCP_VERIFY_POSTGRES_SCHEMA`), and the first readable table or view in
  that schema (or `SQL_MCP_VERIFY_POSTGRES_TABLE`). The helper hardcodes no fixture name.

Run the pair, passing the doctor's run directory explicitly:

```powershell
node .agents/skills/verify-sql-mcp/scripts/postgres-doctor.mjs
node .agents/skills/verify-sql-mcp/scripts/postgres-drive.mjs --run <run dir printed by doctor>
```

The drive starts one raw JSON-RPC session, calls all 13 tools, and writes every frame to
`frames-A-raw.jsonl`:

- **Read.** `execute_sql` runs the doctor's `read_sql` with `row_limit: 50`; its column names, types,
  and rows must equal the direct `pg` witness and a second SDK session's result. `truncated` is a
  boolean and the row count does not exceed the limit.
- **Explain.** `explain_query` returns `dialect: "postgres"` for both `summary` and `raw` formats;
  the summary has `top_operations`, and a write probe is refused before planning.
- **Metadata.** `list_connections`, `list_databases`, `list_tables`, `describe_table` (with and
  without `include_metadata`), `search_columns`, `get_schema_summary`, and `get_erd` are compared
  with direct `pg_catalog` queries: object counts, columns, types, nullability, primary keys,
  indexes, constraints, row estimates, comments, and relationships.
- **Preview.** `open_table` matches the direct `SELECT * ... LIMIT 100` preview; a missing table and
  an identifier containing SQL syntax are errors.
- **Workspace.** Folder, saved-query, and query-tab create/list/get/close/delete succeed in the
  scratch `SQL_MCP_DATA_DIR`, and `manage_query_tab` with `execute: true` returns a result.
- **Write refusal.** Every write probe is refused through `execute_sql` and through
  `manage_query_tab` with `execute: true`; the fingerprint and object count are unchanged before
  and after, and the frame audit finds no connection, database, or schema outside the doctor's
  target.

## Gotchas

- **A database is not a schema.** PostgreSQL has both. Keep `database` equal to the configured
  database and pass the target `schema` only where a tool accepts one; the scope audit treats
  another database or schema as an escape.
- **Do not hardcode the local fixture.** The helpers discover the read target from `pg_catalog`. To
  pin a table, use `SQL_MCP_VERIFY_POSTGRES_SCHEMA` and `SQL_MCP_VERIFY_POSTGRES_TABLE`; never put
  a database name, role name, or password in the skill.
- **The default schema is `public`.** Most metadata tools default to `public`, which is a different
  level from the connection's database. `resolveScope` keeps the two separate.
- **`list_connections` reaches every configured connection.** It asks each connection for its
  databases, so an unreachable SQL Server or MySQL entry appears with an `error` field but does not
  make the PostgreSQL checks fail. Keep other connections out of scope for reads.
- **Metadata is `pg_catalog`, not `information_schema`.** `describe_table` with `include_metadata`
  returns indexes (including `INCLUDE` columns), constraints, identity/generated flags, comments,
  and row estimates. `row_estimate` is `null` until the table is analyzed.
- **`open_table` uses `SELECT *` and a 100-row limit.** On a wide table the byte cap can trim the
  preview further; `preview.truncated` and `row_count` describe what was returned.
- **`pg` buffers results.** `execute_sql` applies the row cap and byte cap after the driver returns
  the result, so a huge unbounded query can still consume memory. Keep explicit bounds in prompts
  and tests.
- **`EXPLAIN` has no `ANALYZE`.** `explain_query` runs `EXPLAIN (FORMAT JSON) <sql>` so it never
  executes the statement. `planning_time_ms` is omitted when the server does not report it.
- **The guard treats comments as whitespace.** `FOR/*c*/UPDATE` and
  `SELECT a/*c*/INTO x` must still be refused; the shared scanner preserves a separator when it
  removes a block comment. Do not weaken that assertion.
- **PostgreSQL has no writable path in this release.** `read_only: false` fails at startup with
  `CONFIG_INVALID`; do not try to test DML success against a PostgreSQL connection.
