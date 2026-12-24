import pg from 'pg';
import { AppError } from '../errors.js';
import { createReadOnlyGuard, extractTableReferences, splitQualifiedName } from './syntax.js';

const IDENTIFIER_PART = /^[A-Za-z_][A-Za-z0-9_$]*$/;
const DEFAULT_SCHEMA = 'public';
const OBJECT_RELKINDS = "('r', 'p', 'v', 'm', 'f')";

export const POSTGRES_CONFIG = Object.freeze({
  defaultPort: 5432,
  allowEmptyPassword: false,
  // The first PostgreSQL release is intentionally read-only. Remove this when write support has
  // its own guard, tests, and result contract.
  readOnlyOnly: true,
  optionKeys: Object.freeze(['ssl', 'application_name']),
  optionDefaults: Object.freeze({ application_name: 'sql-mcp' }),
});

const POSTGRES_SYNTAX = Object.freeze({
  lineComments: Object.freeze(['--']),
  blockComment: Object.freeze({ open: '/*', close: '*/', nested: true }),
  identifierQuotes: Object.freeze([Object.freeze({ open: '"', close: '"' })]),
  stringQuotes: Object.freeze([Object.freeze({ quote: "'", doubled: true })]),
  // E'...' and U&'...' use backslash escapes; ordinary '...' strings do not under PostgreSQL's
  // standard_conforming_strings default. Treating every string as backslash-escaped would let a
  // trailing quote hide a second statement.
  escapeStringPrefixes: Object.freeze([
    Object.freeze({ prefix: 'E', quote: "'", doubled: true, backslash: true }),
    Object.freeze({ prefix: 'U&', quote: "'", doubled: true, backslash: true }),
  ]),
  dollarQuotes: true,
  wordChars: /[A-Za-z0-9_$]/,
  wordStart: /[A-Za-z_]/,
  allowedFirstWords: Object.freeze(['SELECT', 'WITH', 'VALUES', 'TABLE', 'EXPLAIN', 'SHOW']),
  depthZeroBanned: Object.freeze(['INTO']),
  withBanned: Object.freeze([
    'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'COPY', 'CALL', 'DO',
    'CREATE', 'ALTER', 'DROP', 'GRANT', 'REVOKE', 'SET', 'RESET', 'VACUUM', 'ANALYZE',
    'REINDEX', 'CLUSTER', 'COMMENT',
  ]),
  // EXPLAIN ANALYZE runs the statement. It is refused so explain_query can promise not to execute
  // the caller's SQL on every dialect.
  firstWordBanned: Object.freeze({
    EXPLAIN: Object.freeze([
      'ANALYZE', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'COPY', 'CALL', 'DO',
      'CREATE', 'ALTER', 'DROP', 'GRANT', 'REVOKE', 'SET', 'RESET', 'VACUUM', 'REINDEX',
      'CLUSTER', 'COMMENT',
    ]),
  }),
  bannedSequences: Object.freeze([
    Object.freeze(['FOR', 'UPDATE']),
    Object.freeze(['FOR', 'NO', 'KEY', 'UPDATE']),
    Object.freeze(['FOR', 'SHARE']),
    Object.freeze(['FOR', 'KEY', 'SHARE']),
  ]),
});

export const assertReadOnlyQuery = createReadOnlyGuard(POSTGRES_SYNTAX);

const DRIVER_TYPE_NAMES = Object.freeze(
  Object.fromEntries(
    Object.entries(pg.types.builtins).map(([name, oid]) => [oid, name.toLowerCase()]),
  ),
);

// pg-types exposes the built-ins it parses; these are the common server types it does not name.
export const TYPE_NAMES = Object.freeze({
  ...DRIVER_TYPE_NAMES,
  600: 'point',
  601: 'lseg',
  603: 'box',
  628: 'line',
  705: 'unknown',
  4072: 'jsonpath',
});

function asBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    return ['t', 'true', '1', 'yes'].includes(value.toLowerCase());
  }
  return false;
}

function extractReferences(sqlText) {
  return extractTableReferences(sqlText, POSTGRES_SYNTAX);
}

export function classifyQueryError(message, sqlText) {
  if (typeof message !== 'string') return null;
  const missingColumn = /\bcolumn (.+?) does not exist\b/i.exec(message);
  if (missingColumn) {
    return {
      kind: 'invalid_column',
      missing: finalColumnSegment(missingColumn[1]),
      tables: extractReferences(sqlText),
    };
  }
  const missingRelation = /relation "([^"]+)" does not exist/i.exec(message);
  if (missingRelation) {
    return {
      kind: 'invalid_object',
      missing: missingRelation[1],
      ...splitQualifiedName(missingRelation[1]),
    };
  }
  return null;
}

/**
 * PostgreSQL reports a missing column as `u.bonus`, `public.users.bonus`, or `"Users"."bonus"`
 * depending on what the query qualified. Recovery needs the bare column name; the referenced table
 * comes from the SQL text instead.
 */
function finalColumnSegment(rawName) {
  const parts = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < rawName.length; index += 1) {
    const char = rawName[index];
    if (char === '"') {
      if (quoted && rawName[index + 1] === '"') {
        current += '"';
        index += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (char === '.' && !quoted) {
      parts.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  parts.push(current);
  const last = parts[parts.length - 1].trim();
  return last || rawName.trim();
}

export function quoteIdentifier(identifier, field = 'identifier') {
  if (typeof identifier !== 'string' || !IDENTIFIER_PART.test(identifier)) {
    throw new AppError(`Invalid ${field} "${identifier}".`, { code: 'INVALID_IDENTIFIER' });
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function buildPoolConfig(connection, database) {
  return {
    host: connection.host,
    port: connection.port,
    database: database || connection.database,
    user: connection.username,
    password: connection.password,
    connectionTimeoutMillis: connection.connection_timeout_ms,
    statement_timeout: connection.query_timeout_ms,
    query_timeout: connection.query_timeout_ms,
    max: 5,
    idleTimeoutMillis: 30_000,
    application_name: 'sql-mcp',
    ...connection.options,
  };
}

function columnType(field) {
  return TYPE_NAMES[field?.dataTypeID] ?? String(field?.dataTypeID ?? 'unknown');
}

function columnDescriptors(fields) {
  return (fields ?? []).map((field, index) => ({
    name: field?.name || `column_${index + 1}`,
    data_type: columnType(field),
    default_value: null,
    is_nullable: null,
    is_primary_key: false,
    is_foreign_key: false,
  }));
}

async function runQuery(pool, sqlText, { timeout } = {}) {
  const query = { text: sqlText, rowMode: 'array' };
  if (Number.isFinite(timeout) && timeout > 0) query.query_timeout = timeout;
  const result = await pool.query(query);
  const rows = Array.isArray(result.rows) ? result.rows : [];
  return {
    columns: columnDescriptors(result.fields),
    rows,
    totalRows: rows.length,
  };
}

async function runPlan(pool, { sql: text, values = [] } = {}, { timeout } = {}) {
  const query = { text, values, rowMode: 'object' };
  if (Number.isFinite(timeout) && timeout > 0) query.query_timeout = timeout;
  const result = await pool.query(query);
  return Array.isArray(result.rows) ? result.rows : [];
}

async function listDatabases(pool) {
  const result = await pool.query({
    text: 'SELECT datname AS name FROM pg_database WHERE datistemplate = false ORDER BY datname;',
  });
  return (result.rows ?? []).map((row) => row.name);
}

function objectsPlan(scope, { includeMetadata = false, limit } = {}) {
  const values = [scope.schema];
  const columns = includeMetadata
    ? `,
        NULLIF(c.reltuples, -1)::bigint AS row_estimate,
        obj_description(c.oid, 'pg_class') AS comment`
    : '';
  let sql = `
    SELECT
      n.nspname AS schema_name,
      c.relname AS object_name,
      CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type
      ${columns}
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = $1
      AND c.relkind IN ${OBJECT_RELKINDS}
    ORDER BY n.nspname, c.relname`;
  if (Number.isInteger(limit) && limit > 0) {
    values.push(limit);
    sql += ` LIMIT $${values.length}`;
  }
  return { sql: `${sql};`, values };
}

function summaryPlan(scope) {
  return {
    sql: `
      SELECT
        n.nspname AS schema_name,
        c.relname AS object_name,
        CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type,
        COUNT(a.attnum) AS column_count
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attnum > 0
       AND NOT a.attisdropped
      WHERE n.nspname = $1
        AND c.relkind IN ${OBJECT_RELKINDS}
      GROUP BY n.nspname, c.relname, c.relkind
      ORDER BY n.nspname, c.relname;
    `,
    values: [scope.schema],
  };
}

function catalogPlan(scope, { table, pattern, tables, limit } = {}) {
  const values = [scope.schema];
  let tableClause = '';
  if (table) {
    values.push(table);
    tableClause = `AND c.relname = $${values.length}`;
  }
  let patternClause = '';
  if (pattern) {
    values.push(`%${pattern}%`);
    patternClause = `AND a.attname ILIKE $${values.length}`;
  }
  let tableFilterClause = '';
  if (tables?.length) {
    const placeholders = tables.map((name) => {
      values.push(name);
      return `$${values.length}`;
    });
    tableFilterClause = `AND c.relname IN (${placeholders.join(', ')})`;
  }
  let limitClause = '';
  if (Number.isInteger(limit) && limit > 0) {
    values.push(limit);
    limitClause = `LIMIT $${values.length}`;
  }
  return {
    sql: `
      SELECT
        n.nspname AS schema_name,
        c.relname AS object_name,
        CASE WHEN c.relkind IN ('v', 'm') THEN 'VIEW' ELSE 'USER_TABLE' END AS object_type,
        a.attname AS column_name,
        format_type(a.atttypid, a.atttypmod) AS data_type,
        CASE
          WHEN a.atttypmod > 4 AND t.typname IN ('varchar', 'bpchar') THEN a.atttypmod - 4
          ELSE NULL
        END AS max_length,
        NOT a.attnotnull AS is_nullable,
        pg_get_expr(d.adbin, d.adrelid) AS default_definition,
        EXISTS (
          SELECT 1
          FROM pg_constraint p
          WHERE p.conrelid = c.oid
            AND p.contype = 'p'
            AND a.attnum = ANY (p.conkey)
        ) AS is_primary_key,
        (fk.referenced_schema_name IS NOT NULL) AS is_foreign_key,
        fk.referenced_schema_name,
        fk.referenced_object_name,
        fk.referenced_column_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attnum > 0
       AND NOT a.attisdropped
      LEFT JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d
        ON d.adrelid = a.attrelid
       AND d.adnum = a.attnum
      LEFT JOIN LATERAL (
        SELECT
          rn.nspname AS referenced_schema_name,
          rc.relname AS referenced_object_name,
          ra.attname AS referenced_column_name
        FROM pg_constraint con
        JOIN pg_class rc ON rc.oid = con.confrelid
        JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        JOIN unnest(con.conkey) WITH ORDINALITY AS src(attnum, ord) ON TRUE
        JOIN unnest(con.confkey) WITH ORDINALITY AS dst(attnum, ord) ON dst.ord = src.ord
        JOIN pg_attribute ra ON ra.attrelid = con.confrelid AND ra.attnum = dst.attnum
        WHERE con.conrelid = c.oid
          AND con.contype = 'f'
          AND src.attnum = a.attnum
        ORDER BY con.conname
        LIMIT 1
      ) fk ON TRUE
      WHERE n.nspname = $1
        AND c.relkind IN ${OBJECT_RELKINDS}
        ${tableClause}
        ${patternClause}
        ${tableFilterClause}
      ORDER BY n.nspname, c.relname, a.attnum
      ${limitClause};
    `,
    values,
  };
}

function previewPlan(scope, limit) {
  const safeSchema = quoteIdentifier(scope.schema, 'schema');
  const safeTable = quoteIdentifier(scope.table, 'table');
  const rowLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
  return { sql: `SELECT * FROM ${safeSchema}.${safeTable} LIMIT ${rowLimit};`, values: [] };
}

function mapCatalogRows(rows) {
  return rows.map((row) => ({
    schema_name: row.schema_name,
    object_name: row.object_name,
    object_type: row.object_type,
    column_name: row.column_name,
    data_type: row.data_type,
    max_length: row.max_length == null ? null : Number(row.max_length),
    is_nullable: asBoolean(row.is_nullable),
    default_definition: row.default_definition,
    is_primary_key: asBoolean(row.is_primary_key),
    is_foreign_key: asBoolean(row.is_foreign_key),
    referenced_schema_name: row.referenced_schema_name,
    referenced_object_name: row.referenced_object_name,
    referenced_column_name: row.referenced_column_name,
  }));
}

function checkDefinition(value) {
  if (value == null) return null;
  return String(value).replace(/^CHECK\s+/i, '');
}

async function describeTableMetadata(pool, scope, table) {
  const columnRows = await runPlan(pool, {
    sql: `
      SELECT
        a.attname AS column_name,
        format_type(a.atttypid, a.atttypmod) AS data_type,
        NOT a.attnotnull AS is_nullable,
        pg_get_expr(d.adbin, d.adrelid) AS default_definition,
        (a.attidentity <> '') AS is_identity,
        (a.attgenerated <> '') AS is_computed,
        EXISTS (
          SELECT 1
          FROM pg_constraint p
          WHERE p.conrelid = c.oid
            AND p.contype = 'p'
            AND a.attnum = ANY (p.conkey)
        ) AS is_primary_key,
        col_description(a.attrelid, a.attnum) AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a
        ON a.attrelid = c.oid
       AND a.attnum > 0
       AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d
        ON d.adrelid = a.attrelid
       AND d.adnum = a.attnum
      WHERE n.nspname = $1
        AND c.relname = $2
        AND c.relkind IN ${OBJECT_RELKINDS}
      ORDER BY a.attnum;
    `,
    values: [scope.schema, table],
  });
  const indexRows = await runPlan(pool, {
    sql: `
      SELECT
        ic.relname AS index_name,
        am.amname AS index_type,
        ix.indisunique AS is_unique,
        ix.indisprimary AS is_primary_key,
        COALESCE(a.attname, pg_get_indexdef(ix.indexrelid, k.ord::integer, true)) AS column_name,
        k.ord AS ordinal_position,
        (k.ord > ix.indnkeyatts) AS is_included
      FROM pg_index ix
      JOIN pg_class tc ON tc.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = tc.relnamespace
      JOIN pg_class ic ON ic.oid = ix.indexrelid
      JOIN pg_am am ON am.oid = ic.relam
      JOIN unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
      LEFT JOIN pg_attribute a
        ON a.attrelid = tc.oid
       AND a.attnum = k.attnum
       AND NOT a.attisdropped
      WHERE n.nspname = $1
        AND tc.relname = $2
      ORDER BY ic.relname, k.ord;
    `,
    values: [scope.schema, table],
  });
  const constraintRows = await runPlan(pool, {
    sql: `
      SELECT
        con.conname AS constraint_name,
        con.contype AS constraint_type,
        a.attname AS column_name,
        k.ord AS ordinal_position,
        rn.nspname AS referenced_schema,
        rc.relname AS referenced_table,
        ra.attname AS referenced_column,
        pg_get_constraintdef(con.oid) AS definition
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
      LEFT JOIN pg_attribute a
        ON a.attrelid = con.conrelid
       AND a.attnum = k.attnum
      LEFT JOIN pg_class rc ON rc.oid = con.confrelid
      LEFT JOIN pg_namespace rn ON rn.oid = rc.relnamespace
      LEFT JOIN unnest(con.confkey) WITH ORDINALITY AS fk(attnum, ord) ON fk.ord = k.ord
      LEFT JOIN pg_attribute ra
        ON ra.attrelid = con.confrelid
       AND ra.attnum = fk.attnum
      WHERE n.nspname = $1
        AND c.relname = $2
        AND con.contype IN ('p', 'u', 'f', 'c')
      ORDER BY con.conname, k.ord;
    `,
    values: [scope.schema, table],
  });
  const tableRows = await runPlan(pool, {
    sql: `
      SELECT
        c.relname AS table_name,
        CASE WHEN c.reltuples < 0 THEN NULL ELSE c.reltuples::bigint END AS row_estimate,
        obj_description(c.oid, 'pg_class') AS comment
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1
        AND c.relname = $2
        AND c.relkind IN ${OBJECT_RELKINDS};
    `,
    values: [scope.schema, table],
  });

  const indexes = new Map();
  for (const row of indexRows) {
    const index = indexes.get(row.index_name) || {
      name: row.index_name,
      type: String(row.index_type || 'unknown').toLowerCase(),
      unique: asBoolean(row.is_unique),
      primary_key: asBoolean(row.is_primary_key),
      key_columns: [],
      included_columns: [],
    };
    if (row.column_name) {
      if (asBoolean(row.is_included)) index.included_columns.push(row.column_name);
      else index.key_columns.push(row.column_name);
    }
    indexes.set(row.index_name, index);
  }

  const keyConstraints = new Map();
  const foreignKeys = new Map();
  const checks = new Map();
  for (const row of constraintRows) {
    if (row.constraint_type === 'p' || row.constraint_type === 'u') {
      const constraint = keyConstraints.get(row.constraint_name) || {
        name: row.constraint_name,
        type: row.constraint_type === 'p' ? 'primary_key' : 'unique',
        columns: [],
      };
      if (row.column_name) constraint.columns.push(row.column_name);
      keyConstraints.set(row.constraint_name, constraint);
    } else if (row.constraint_type === 'f') {
      const constraint = foreignKeys.get(row.constraint_name) || {
        name: row.constraint_name,
        type: 'foreign_key',
        columns: [],
      };
      if (row.column_name) {
        constraint.columns.push({
          column: row.column_name,
          referenced_schema: row.referenced_schema,
          referenced_table: row.referenced_table,
          referenced_column: row.referenced_column,
        });
      }
      foreignKeys.set(row.constraint_name, constraint);
    } else if (row.constraint_type === 'c' && !checks.has(row.constraint_name)) {
      checks.set(row.constraint_name, {
        name: row.constraint_name,
        type: 'check',
        definition: checkDefinition(row.definition),
      });
    }
  }

  const tableRow = tableRows[0] ?? {};
  return {
    columns: columnRows.map((row) => ({
      name: row.column_name,
      nullable: asBoolean(row.is_nullable),
      primary_key: asBoolean(row.is_primary_key),
      type: String(row.data_type || 'unknown').toLowerCase(),
      ...(row.default_definition != null ? { default: row.default_definition } : {}),
      identity: asBoolean(row.is_identity),
      computed: asBoolean(row.is_computed),
      ...(row.comment ? { comment: row.comment } : {}),
    })),
    indexes: [...indexes.values()],
    constraints: [
      ...keyConstraints.values(),
      ...foreignKeys.values(),
      ...checks.values(),
    ],
    row_estimate: tableRow.row_estimate == null ? null : Number(tableRow.row_estimate),
    comment: tableRow.comment || null,
  };
}

function planArray(value) {
  if (typeof value === 'string') {
    try {
      return planArray(JSON.parse(value));
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return [value];
  return [];
}

function numberOrNull(value) {
  if (value == null) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function flattenPlan(node, output) {
  if (!node || typeof node !== 'object') return;
  output.push(node);
  for (const child of node.Plans ?? []) flattenPlan(child, output);
}

async function explainPlan(pool, sqlText, { format = 'summary', timeout } = {}) {
  const rows = await runPlan(
    pool,
    { sql: `EXPLAIN (FORMAT JSON) ${sqlText}`, values: [] },
    { timeout },
  );
  const value = rows[0]?.['QUERY PLAN'] ?? rows[0]?.plan;
  return {
    dialect: 'postgres',
    format: format === 'raw' ? 'raw' : 'summary',
    plan: planArray(value),
  };
}

function mapExplainResult(raw, { format } = {}) {
  const effectiveFormat = format || raw.format || 'summary';
  const plan = planArray(raw.plan);
  if (effectiveFormat === 'raw') {
    return {
      dialect: 'postgres',
      format: 'raw',
      plan,
      plan_bytes: Buffer.byteLength(JSON.stringify(plan), 'utf8'),
    };
  }
  if (plan.length === 0) {
    throw new AppError('PostgreSQL EXPLAIN returned no plan.', { code: 'EXPLAIN_FAILED' });
  }
  const root = plan[0] ?? {};
  const rootPlan = root.Plan ?? {};
  const operations = [];
  flattenPlan(rootPlan, operations);
  const topOperations = [...operations]
    .sort((left, right) =>
      Number(right['Total Cost'] ?? 0) - Number(left['Total Cost'] ?? 0))
    .slice(0, 5)
    .map((node) => ({
      node_type: node['Node Type'] ?? null,
      relation_name: node['Relation Name'] ?? null,
      index_name: node['Index Name'] ?? null,
      startup_cost: numberOrNull(node['Startup Cost']),
      total_cost: numberOrNull(node['Total Cost']),
      plan_rows: numberOrNull(node['Plan Rows']),
      plan_width: numberOrNull(node['Plan Width']),
    }));
  const planningTime = numberOrNull(root['Planning Time']);
  return {
    dialect: 'postgres',
    format: 'summary',
    estimated_cost: numberOrNull(rootPlan['Total Cost']),
    ...(planningTime === null ? {} : { planning_time_ms: planningTime }),
    top_operations: topOperations,
    warnings: [],
  };
}

function resolveScope(connection, { database, schema } = {}) {
  return {
    database: database || connection.database,
    schema: schema || DEFAULT_SCHEMA,
  };
}

function defaultSchema() {
  return DEFAULT_SCHEMA;
}

export function createPostgresDialect({ driver = pg } = {}) {
  return {
    name: 'postgres',
    config: POSTGRES_CONFIG,
    serverDatabase: null,
    quoteIdentifier,
    assertReadOnly: assertReadOnlyQuery,
    classifyQueryError,
    extractTableReferences: extractReferences,
    buildPoolConfig,
    createPool: (poolConfig) => {
      const pool = new driver.Pool(poolConfig);
      if (typeof pool?.on === 'function') {
        pool.on('error', (error) => {
          process.stderr.write(`[sql-mcp] PostgreSQL pool error: ${error.message}\n`);
        });
      }
      return pool;
    },
    poolUsable: () => true,
    ready: (pool) => pool.query('SELECT 1'),
    closePool: (pool) => pool.end(),
    runQuery,
    runPlan,
    listDatabases,
    objectsPlan,
    summaryPlan,
    catalogPlan,
    previewPlan,
    mapCatalogRows,
    describeTableMetadata,
    explainPlan,
    mapExplainResult,
    resolveScope,
    defaultSchema,
  };
}
