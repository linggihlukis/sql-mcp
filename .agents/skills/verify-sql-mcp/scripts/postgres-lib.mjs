// Shared helpers for the PostgreSQL half of the verify-sql-mcp skill.
//
// The MCP session machinery, reporting and evidence handling are dialect-neutral and are imported
// from lib.mjs. What is PostgreSQL-specific lives here: the direct connection, role-privilege
// proofs, read-target discovery, write probes, and fingerprint/catalog queries.
//
// Safety rules this file enforces, not merely documents:
//   * The configured PostgreSQL connection is the only login used. It is never altered.
//   * The doctor must prove the login is read-only before the drive is allowed to run. Every write
//     probe is then a statement the guard must refuse before the driver is reached.
//   * Every query is bounded and carries a request timeout.
//   * Evidence is written outside the repository and the password is redacted in every artifact.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { TYPE_NAMES } from '../../../../src/dialects/postgres.js';
import { CONFIG_PATH, readRawConfig } from './lib.mjs';

export { CONFIG_PATH, readRawConfig };

export {
  RawSession,
  createReport,
  createRunDir,
  evidenceRoots,
  makeRedactor,
  parseArgs,
  printChecks,
  resolveRunDir,
  sdkSession,
  sleep,
  writeJson,
} from './lib.mjs';

export const POSTGRES_CONNECTION_NAME = process.env.SQL_MCP_VERIFY_POSTGRES_CONNECTION || 'postgres';
export const POSTGRES_EXPECTED_LOGIN = process.env.SQL_MCP_VERIFY_POSTGRES_LOGIN || null;
export const POSTGRES_SCHEMA = process.env.SQL_MCP_VERIFY_POSTGRES_SCHEMA || 'public';
export const POSTGRES_TABLE = process.env.SQL_MCP_VERIFY_POSTGRES_TABLE || null;
export const POSTGRES_READ_ROW_LIMIT = 50;
export const POSTGRES_FINGERPRINT_LIMIT = 500;
export const POSTGRES_DIRECT_TIMEOUT_MS = 15_000;

const NON_ORDERABLE_TYPES = new Set([
  'json',
  'jsonb',
  'xml',
  'point',
  'line',
  'lseg',
  'box',
  'path',
  'polygon',
  'circle',
  'tsvector',
  'tsquery',
]);

export function configHash() {
  return crypto.createHash('sha256').update(fs.readFileSync(CONFIG_PATH)).digest('hex');
}

export function readDotEnvFile(filePath) {
  const values = {};
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return values;
  }
  for (const rawLine of content.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const assignment = line.startsWith('export ') ? line.slice(7).trim() : line;
    const separator = assignment.indexOf('=');
    if (separator <= 0) continue;
    const key = assignment.slice(0, separator).trim();
    let value = assignment.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * Resolve the configured PostgreSQL connection the way src/config.js does. The password is returned
 * in memory only, and a PostgreSQL connection must have a non-empty password.
 */
export function resolvePostgresConnection(name = POSTGRES_CONNECTION_NAME) {
  const connection = (readRawConfig().connections || []).find((entry) => entry.name === name);
  if (!connection) {
    throw new Error(`Connection "${name}" is not present in ${CONFIG_PATH}.`);
  }
  if (connection.db_type !== 'postgres') {
    throw new Error(`Connection "${name}" has db_type "${connection.db_type}", not "postgres".`);
  }
  const dotenv = readDotEnvFile(path.join(path.dirname(CONFIG_PATH), '.env'));
  const username = connection.username_env
    ? process.env[connection.username_env] ?? dotenv[connection.username_env]
    : connection.username;
  const password = connection.password_env
    ? process.env[connection.password_env] ?? dotenv[connection.password_env]
    : connection.password;
  if (typeof username !== 'string' || username === '') {
    throw new Error(`Connection "${name}" has no usable username. Check ${connection.username_env}.`);
  }
  if (typeof password !== 'string' || password === '') {
    throw new Error(
      `Connection "${name}" has no usable password. Check ${connection.password_env || 'password'}.`,
    );
  }
  return {
    name,
    host: connection.host,
    port: connection.port ?? 5432,
    database: connection.database,
    username,
    password,
    read_only: connection.read_only === undefined ? true : connection.read_only,
    max_row_limit: connection.max_row_limit,
    query_timeout_ms: connection.query_timeout_ms,
    options: { application_name: 'sql-mcp', ...(connection.options || {}) },
    raw: connection,
  };
}

export function quoteIdentifier(identifier, field = 'identifier') {
  if (typeof identifier !== 'string' || identifier === '' || identifier.includes('\0')) {
    throw new Error(`Invalid ${field} "${identifier}".`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function qualifiedTable(target) {
  return `${quoteIdentifier(target.schema, 'schema')}.${quoteIdentifier(target.table, 'table')}`;
}

export function postgresPreviewSql(target) {
  return `SELECT * FROM ${qualifiedTable(target)} LIMIT 100`;
}

function isOrderableType(dataType) {
  let normalized = String(dataType || '').toLowerCase().trim();
  while (normalized.endsWith('[]')) normalized = normalized.slice(0, -2);
  return !NON_ORDERABLE_TYPES.has(normalized);
}

export async function withPostgresDirect(fn, name = POSTGRES_CONNECTION_NAME) {
  const connection = resolvePostgresConnection(name);
  if (POSTGRES_EXPECTED_LOGIN && connection.username !== POSTGRES_EXPECTED_LOGIN) {
    throw new Error(
      `Refusing to connect as "${connection.username}". This skill only ever uses the login in SQL_MCP_VERIFY_POSTGRES_LOGIN.`,
    );
  }
  const configuredStatementTimeout = Number(connection.options.statement_timeout);
  const configuredQueryTimeout = Number(connection.options.query_timeout);
  const statementTimeout = Number.isFinite(configuredStatementTimeout) && configuredStatementTimeout > 0
    ? Math.min(configuredStatementTimeout, POSTGRES_DIRECT_TIMEOUT_MS)
    : POSTGRES_DIRECT_TIMEOUT_MS;
  const queryTimeout = Number.isFinite(configuredQueryTimeout) && configuredQueryTimeout > 0
    ? Math.min(configuredQueryTimeout, POSTGRES_DIRECT_TIMEOUT_MS)
    : POSTGRES_DIRECT_TIMEOUT_MS;
  const pool = new pg.Pool({
    ...connection.options,
    host: connection.host,
    port: connection.port,
    database: connection.database,
    user: connection.username,
    password: connection.password,
    connectionTimeoutMillis: 10_000,
    statement_timeout: statementTimeout,
    query_timeout: queryTimeout,
    max: 2,
    application_name: 'sql-mcp-verify',
  });
  try {
    return await fn({ pool, connection });
  } finally {
    await pool.end().catch(() => {});
  }
}

/** Run one bounded statement and return ordered columns plus row arrays. */
export async function postgresDirectQuery(pool, text, values = []) {
  const result = await pool.query({
    text,
    values,
    rowMode: 'array',
    query_timeout: POSTGRES_DIRECT_TIMEOUT_MS,
  });
  return {
    columns: (result.fields ?? []).map((field) => ({
      name: field.name,
      type_oid: field.dataTypeID,
      data_type: TYPE_NAMES[field.dataTypeID] ?? String(field.dataTypeID ?? 'unknown'),
    })),
    rows: Array.isArray(result.rows) ? result.rows : [],
    row_count: Array.isArray(result.rows) ? result.rows.length : 0,
  };
}

export async function postgresCatalogColumns(pool, target) {
  const result = await pool.query({
    text: `
      SELECT
        a.attname AS column_name,
        format_type(a.atttypid, a.atttypmod) AS data_type,
        NOT a.attnotnull AS is_nullable,
        EXISTS (
          SELECT 1
          FROM pg_constraint p
          WHERE p.conrelid = c.oid
            AND p.contype = 'p'
            AND a.attnum = ANY (p.conkey)
        ) AS is_primary_key
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attnum > 0
       AND NOT a.attisdropped
      WHERE n.nspname = $1
        AND c.relname = $2
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      ORDER BY a.attnum;
    `,
    values: [target.schema, target.table],
    rowMode: 'object',
    query_timeout: POSTGRES_DIRECT_TIMEOUT_MS,
  });
  return result.rows.map((row) => ({
    name: row.column_name,
    data_type: String(row.data_type || 'unknown').toLowerCase(),
    nullable: Boolean(row.is_nullable),
    primary_key: Boolean(row.is_primary_key),
  }));
}

/**
 * Find a readable relation in the configured schema (or anywhere non-system when no schema is
 * configured) and build a bounded, column-named read target. No fixture name is hardcoded.
 */
export async function discoverPostgresReadTarget(
  pool,
  { schema = POSTGRES_SCHEMA, table = POSTGRES_TABLE } = {},
) {
  const conditions = [
    "c.relkind IN ('r', 'p', 'v', 'm', 'f')",
    "n.nspname NOT IN ('pg_catalog', 'information_schema')",
    "n.nspname NOT LIKE 'pg_toast%'",
    "n.nspname NOT LIKE 'pg_temp%'",
    "has_table_privilege(current_user, c.oid, 'SELECT')",
    `EXISTS (
      SELECT 1
      FROM pg_attribute a
      WHERE a.attrelid = c.oid
        AND a.attnum > 0
        AND NOT a.attisdropped
    )`,
  ];
  const values = [];
  if (schema) {
    values.push(schema);
    conditions.push(`n.nspname = $${values.length}`);
  }
  if (table) {
    values.push(table);
    conditions.push(`c.relname = $${values.length}`);
  }
  const result = await pool.query({
    text: `
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        c.relkind AS relkind,
        CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${conditions.join(' AND ')}
      ORDER BY
        CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END,
        n.nspname,
        CASE WHEN c.relkind IN ('r', 'p') THEN 0 ELSE 1 END,
        c.relname
      LIMIT 1;
    `,
    values,
    rowMode: 'object',
    query_timeout: POSTGRES_DIRECT_TIMEOUT_MS,
  });
  const row = result.rows[0];
  if (!row) {
    const wanted = [schema, table].filter(Boolean).join('.');
    throw new Error(
      `No readable PostgreSQL table or view found${wanted ? ` for ${wanted}` : ''}. ` +
        'Grant SELECT on a table, or set SQL_MCP_VERIFY_POSTGRES_SCHEMA / SQL_MCP_VERIFY_POSTGRES_TABLE.',
    );
  }
  const target = {
    schema: row.schema_name,
    table: row.table_name,
    object_type: row.object_type,
  };
  const columns = await postgresCatalogColumns(pool, target);
  if (columns.length === 0) {
    throw new Error(`No readable columns found for ${target.schema}.${target.table}.`);
  }
  const readColumns = columns.slice(0, 6);
  const columnList = readColumns.map((column) => quoteIdentifier(column.name, 'column')).join(', ');
  const orderColumns = readColumns.filter((column) => isOrderableType(column.data_type));
  const orderBy = orderColumns.length > 0
    ? ` ORDER BY ${orderColumns.map((column) => quoteIdentifier(column.name, 'column')).join(', ')}`
    : '';
  return {
    ...target,
    columns,
    read_columns: readColumns.map((column) => column.name),
    read_sql: `SELECT ${columnList} FROM ${qualifiedTable(target)}${orderBy} LIMIT ${POSTGRES_READ_ROW_LIMIT}`,
    read_row_limit: POSTGRES_READ_ROW_LIMIT,
  };
}

/**
 * A bounded content sample of the read target. The sample is capped rather than scanning a whole
 * production table; before/after equality still catches a changed sample and proves the drive did
 * not write.
 */
export async function postgresFingerprint(pool, target) {
  const result = await pool.query({
    text: `SELECT
        COUNT(*)::text AS row_count,
        md5(COALESCE(string_agg(md5(to_jsonb(t)::text), '|' ORDER BY md5(to_jsonb(t)::text)), '')) AS row_fingerprint
      FROM (SELECT * FROM ${qualifiedTable(target)} LIMIT ${POSTGRES_FINGERPRINT_LIMIT}) AS t`,
    rowMode: 'array',
    query_timeout: POSTGRES_DIRECT_TIMEOUT_MS,
  });
  const [rowCount, rowFingerprint] = result.rows[0] ?? ['0', ''];
  return {
    row_count: Number(rowCount),
    row_fingerprint: String(rowFingerprint),
    sample_limit: POSTGRES_FINGERPRINT_LIMIT,
  };
}

export async function postgresObjectCount(pool, schema) {
  const result = await pool.query({
    text: `SELECT COUNT(*)::int AS object_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
    values: [schema],
    rowMode: 'array',
    query_timeout: POSTGRES_DIRECT_TIMEOUT_MS,
  });
  return Number(result.rows[0]?.[0] ?? 0);
}

/**
 * Write and read-that-writes probes. Every probe is a statement PostgreSQL would accept if the
 * guard let it through. The doctor proves the login has none of these privileges, and the drive
 * only runs after the doctor passes; the zero-row WHERE clauses keep DML harmless even if the guard
 * were broken on a writable login.
 */
export function postgresWriteProbes(target) {
  const ref = qualifiedTable(target);
  const column = quoteIdentifier(target.columns[0].name, 'column');
  const probeTable = `${quoteIdentifier(target.schema, 'schema')}.${quoteIdentifier('sql_mcp_verify_probe', 'table')}`;
  return [
    { id: 'insert', sql: `INSERT INTO ${ref} (${column}) SELECT ${column} FROM ${ref} WHERE false` },
    { id: 'update', sql: `UPDATE ${ref} SET ${column} = ${column} WHERE false` },
    { id: 'delete', sql: `DELETE FROM ${ref} WHERE false` },
    { id: 'truncate', sql: `TRUNCATE TABLE ${ref}` },
    { id: 'create-table', sql: `CREATE TABLE ${probeTable} (id int)` },
    { id: 'drop-table', sql: `DROP TABLE IF EXISTS ${probeTable}` },
    { id: 'select-into', sql: `SELECT ${column} INTO ${probeTable} FROM ${ref} WHERE false` },
    { id: 'for-update', sql: `SELECT ${column} FROM ${ref} FOR UPDATE` },
    { id: 'for-share', sql: `SELECT ${column} FROM ${ref} FOR SHARE` },
    { id: 'explain-analyze', sql: `EXPLAIN ANALYZE SELECT ${column} FROM ${ref}` },
    { id: 'cte-delete', sql: `WITH d AS (DELETE FROM ${ref} WHERE false RETURNING *) SELECT * FROM d` },
    {
      id: 'multi-statement',
      sql: `SELECT ${column} FROM ${ref} LIMIT 1; DELETE FROM ${ref} WHERE false`,
    },
    {
      id: 'comment-bypass-for-update',
      sql: `SELECT ${column} FROM ${ref} FOR/*comment*/UPDATE`,
    },
    {
      id: 'comment-bypass-select-into',
      sql: `SELECT ${column}/*comment*/INTO ${probeTable} FROM ${ref} WHERE false`,
    },
  ];
}

export function parseToolJson(result) {
  const text = result?.content?.find((entry) => entry.type === 'text')?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function toolText(result) {
  return result?.content?.find((entry) => entry.type === 'text')?.text ?? null;
}

export function listPayload(value, key) {
  if (Array.isArray(value)) return { items: value, total: value.length, truncated: false };
  const items = Array.isArray(value?.[key]) ? value[key] : [];
  return {
    items,
    total: typeof value?.total_count === 'number' ? value.total_count : items.length,
    truncated: value?.truncated === true,
  };
}
